import { randomBytes } from 'node:crypto'
import { AcpProtocolError, AcpTransportClosedError, AgyNotFoundError, isStructuredQuotaError } from './acp-client.js'
import { GuidanceError } from './harness-persona.js'
import { STEER_INPUT_ORIGINS, type SteerInputOrigin } from './steering.js'
import {
  type Check, type getDiagStatus, allowed, appendDiagLine, arrayValues, bounded, countOrZero, formatCounts,
  formatStatus, hashSessionId, isAttemptId, isBool, isCount, isDiagEnabled, isDuration, isIsoUtc, isSessionHash,
  matches, readDiagJsonl, snapshotRecord,
} from './diag-store.js'

export const STEER_DIAG_SCHEMA_VERSION = 1 as const
export const STEER_DIAG_LOG_FILE = 'steer-events.jsonl' as const
export const STEER_DIAG_ARCHIVE_FILE = 'steer-events.1.jsonl' as const

export const STEER_WRITE_STATES = ['not_sent', 'pending', 'confirmed', 'missing_receipt', 'failed'] as const
export const STEER_REPLY_STATES = [
  'not_sent', 'pending', 'ok', 'superseded_ok', 'superseded_cancelled',
  'cancelled_final', 'invalid_stop', 'rejected', 'late_callback',
] as const
export const STEER_STOP_REASONS = [
  'none', 'end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled', 'missing', 'invalid',
] as const
export const STEER_FAILURE_STAGES = [
  'none', 'preflight_refusal', 'mid_batch_aborted', 'mid_batch_config_changed',
  'missing_write_receipt', 'write_failed', 'reply_rejected', 'reply_invalid_stop',
  'final_reply_cancelled', 'finalize_invalid_stop', 'finalize_prior_error',
] as const
export const STEER_FAILURE_REASONS = [
  'none',
  'preflight_skill_error', 'preflight_image_unsupported', 'preflight_config_changed', 'preflight_transport_lost',
  'turn_inactive', 'missing_write_receipt', 'prompt_sync_throw', 'write_error',
  'transport_closed', 'protocol_error', 'quota_429', 'permission_403', 'acp_timeout',
  'cli_not_found', 'preflight_error', 'resume_failed', 'refresh_failed',
  'peer_rpc_error', 'untyped_rejection', 'stop_missing', 'stop_invalid', 'stop_cancelled', 'prior_prompt_error',
] as const
export const STEER_OUTCOMES = [
  'dispatched', 'write_confirmed', 'reply_received', 'completed',
  'superseded', 'refused', 'not_sent', 'failed', 'late_callback',
] as const
export const STEER_PEER_RPC_CODES = [-32700, -32600, -32601, -32602, -32603, -32000, -32002, 403, 429] as const

export type SteerWriteState = typeof STEER_WRITE_STATES[number]
export type SteerReplyState = typeof STEER_REPLY_STATES[number]
export type SteerStopReason = typeof STEER_STOP_REASONS[number]
export type SteerFailureStage = typeof STEER_FAILURE_STAGES[number]
export type SteerFailureReason = typeof STEER_FAILURE_REASONS[number]
export type SteerOutcome = typeof STEER_OUTCOMES[number]
export type SteerPeerRpcCode = typeof STEER_PEER_RPC_CODES[number]

interface SteerDiagCommon {
  readonly v: 1
  readonly ts: string
  readonly attemptId: string
  readonly itemIndex: number
  readonly batchSize: number
  readonly sessionHash: string
  readonly origin: SteerInputOrigin
  readonly human: boolean
  readonly freshOwner: boolean
  readonly hadHeldStep: boolean
  readonly hasAttachment: boolean
}
export interface SteerDiagDispatchEvent extends SteerDiagCommon {
  readonly event: 'dispatch'
}
interface States {
  readonly writeState: SteerWriteState
  readonly replyState: SteerReplyState
  readonly stopReason: SteerStopReason
  readonly writeMs: number | null
  readonly replyMs: number | null
}
export interface SteerDiagProgressEvent extends SteerDiagCommon, States {
  readonly event: 'write_confirmed' | 'reply_received'
}
export interface SteerDiagFinishEvent extends SteerDiagCommon, States {
  readonly event: 'finish'
  readonly outcome: SteerOutcome
  readonly failureStage: SteerFailureStage
  readonly failureReason: SteerFailureReason
  readonly peerRpcCode: SteerPeerRpcCode | null
  readonly steerUnconfirmed: boolean
  readonly elapsedMs: number
}
export type SteerDiagEvent = SteerDiagDispatchEvent | SteerDiagProgressEvent | SteerDiagFinishEvent
export interface SteerDiagOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly monotonicNow?: () => number
  readonly maxBytes?: number
}

export function isSteerDiagEnabled(env?: NodeJS.ProcessEnv): boolean { return isDiagEnabled(env) }

interface ErrorFields {
  name?: unknown
  code?: unknown
  acpCode?: unknown
  acpData?: { code?: unknown; status?: unknown }
  acpTimeout?: unknown
}
export function allowlistedPeerRpcCode(err: unknown): SteerPeerRpcCode | null {
  try {
    const e = err as ErrorFields | null
    const code = e?.acpCode
    if (typeof code === 'number' && STEER_PEER_RPC_CODES.includes(code as SteerPeerRpcCode)) return code as SteerPeerRpcCode
    const nested = e?.acpData?.code
    return STEER_PEER_RPC_CODES.find(n => n === nested) ?? null
  } catch { return null }
}

export function classifySteerStopReason(stopReason: unknown): SteerStopReason {
  switch (stopReason) {
    case undefined: return 'missing'
    case 'end_turn': case 'max_tokens': case 'max_turn_requests': case 'refusal': case 'cancelled': return stopReason
    default: return 'invalid'
  }
}

function transportFailure(err: unknown) {
  const e = err as ErrorFields | null
  if (err instanceof AcpProtocolError || e?.name === 'AcpProtocolError') return 'protocol_error'
  if (err instanceof AcpTransportClosedError || e?.name === 'AcpTransportClosedError') return 'transport_closed'
}

export function classifySteerReplyError(err: unknown): {
  readonly failureReason: SteerFailureReason
  readonly peerRpcCode: SteerPeerRpcCode | null
  readonly steerUnconfirmed: boolean
} {
  const code = allowlistedPeerRpcCode(err)
  const known = (failureReason: SteerFailureReason, peerRpcCode = code) => ({ failureReason, peerRpcCode, steerUnconfirmed: false })
  try {
    const e = err as ErrorFields | null
    const transport = transportFailure(err)
    if (transport) return known(transport, transport === 'transport_closed' ? null : code)
    if (e?.acpCode === 403 || e?.acpData?.code === 403 || e?.acpData?.status === 'PERMISSION_DENIED') return known('permission_403', 403)
    if (e?.acpCode === 429 || e?.acpData?.code === 429 || isStructuredQuotaError(err)) return known('quota_429', 429)
    if (err instanceof GuidanceError || e?.name === 'GuidanceError' || e?.constructor?.name === 'AcpPreflightError') return known('preflight_error')
    if (e?.constructor?.name === 'AcpResumeFailedError') return known('resume_failed')
    if (e?.constructor?.name === 'AcpRefreshFailedError') return known('refresh_failed')
    if (err instanceof AgyNotFoundError || e?.name === 'AgyNotFoundError' || e?.code === 'ENOENT') return known('cli_not_found')
    if (e?.acpTimeout) return known('acp_timeout')
  } catch { /* Unreadable structured fields are untyped. */ }
  return { failureReason: code === null ? 'untyped_rejection' : 'peer_rpc_error', peerRpcCode: code, steerUnconfirmed: true }
}

const stream = { file: STEER_DIAG_LOG_FILE, archive: STEER_DIAG_ARCHIVE_FILE }
const commonChecks = {
  v: allowed([STEER_DIAG_SCHEMA_VERSION]), ts: isIsoUtc, attemptId: isAttemptId, itemIndex: isCount,
  batchSize: isCount, sessionHash: isSessionHash, origin: allowed(STEER_INPUT_ORIGINS),
  human: isBool, freshOwner: isBool, hadHeldStep: isBool, hasAttachment: isBool,
} satisfies Record<keyof SteerDiagCommon, Check>
const dispatchChecks = { ...commonChecks, event: allowed(['dispatch']) }
const progressChecks = {
  ...commonChecks, event: allowed(['write_confirmed', 'reply_received']), writeState: allowed(STEER_WRITE_STATES),
  replyState: allowed(STEER_REPLY_STATES), stopReason: allowed(STEER_STOP_REASONS), writeMs: isDuration, replyMs: isDuration,
} satisfies Record<keyof SteerDiagProgressEvent, Check>
const finishChecks = {
  ...progressChecks, event: allowed(['finish']), outcome: allowed(STEER_OUTCOMES), failureStage: allowed(STEER_FAILURE_STAGES),
  failureReason: allowed(STEER_FAILURE_REASONS), peerRpcCode: allowed([...STEER_PEER_RPC_CODES, null]),
  steerUnconfirmed: isBool, elapsedMs: isCount,
} satisfies Record<keyof SteerDiagFinishEvent, Check>

function validItem(copy: Record<string, unknown>) {
  return isCount(copy.itemIndex) && isCount(copy.batchSize) && copy.itemIndex < copy.batchSize &&
    copy.human === (copy.origin === 'user')
}
function validated(value: unknown): SteerDiagEvent | undefined {
  const copy = snapshotRecord(value)
  if (!copy || !validItem(copy)) return
  const checks = copy.event === 'dispatch' ? dispatchChecks : copy.event === 'finish' ? finishChecks : progressChecks
  if (matches(copy, checks)) return copy as unknown as SteerDiagEvent
}
export function writeSteerDiagEvent(event: SteerDiagEvent, options: SteerDiagOptions = {}): boolean {
  try {
    const clean = validated(event)
    return !!clean && appendDiagLine(stream, JSON.stringify(clean) + '\n', options)
  } catch { return false }
}
export function readSteerDiagEvents(options: SteerDiagOptions = {}) {
  return readDiagJsonl(stream, validated, options)
}

export interface SteerItemTracker {
  readonly attemptId: string
  readonly itemIndex: number
  readonly origin: SteerInputOrigin
  readonly human: boolean
  readonly finished: boolean
  recordDispatch(): void
  markMissingWriteReceipt(syncThrow?: boolean): void
  finishNotDispatched(
    stage: 'preflight_refusal' | 'mid_batch_aborted' | 'mid_batch_config_changed',
    reason: 'preflight_skill_error' | 'preflight_image_unsupported' | 'preflight_config_changed' | 'preflight_transport_lost' | 'turn_inactive',
  ): void
  noteWriteConfirmed(): void
  noteWriteFailed(input: {
    readonly missingReceipt: boolean
    readonly syncThrow?: boolean
    readonly err?: unknown
    readonly turnActive: boolean
  }): void
  noteReplyAccepted(stopReason: string): void
  noteReplySuperseded(stopReason: string): void
  noteSupersededByNewDispatch(): void
  noteReplyInvalidStop(stopReason: unknown, turnActive: boolean): void
  noteFinalReplyCancelled(): void
  noteReplyRejected(err: unknown, input: { readonly turnActive: boolean; readonly settlingActive: boolean }): void
  noteLateCallback(): void
  noteFinalized(input: { readonly ok: boolean; readonly stopReason?: unknown; readonly hadPromptError?: boolean }): void
}
export interface SteerBatchTracker {
  readonly attemptId: string
  readonly batchSize: number
  item(index: number): SteerItemTracker
}
export interface CreateSteerBatchInput {
  readonly sessionID?: string
  readonly items: readonly {
    readonly origin: SteerInputOrigin
    readonly human: boolean
    readonly hasAttachment: boolean
  }[]
  readonly freshOwner: boolean
  readonly hadHeldStep: boolean
}

export function createSteerBatchTracker(input: CreateSteerBatchInput, options: SteerDiagOptions = {}): SteerBatchTracker {
  const attemptId = randomBytes(4).toString('hex'), batchSize = input.items.length
  const sessionHash = hashSessionId(input.sessionID)
  const { freshOwner, hadHeldStep } = input
  const trackers = input.items.map(({ origin, human, hasAttachment }, itemIndex) => createItem({
    v: STEER_DIAG_SCHEMA_VERSION, attemptId, batchSize, sessionHash, freshOwner, hadHeldStep, origin, human, hasAttachment, itemIndex,
  }, options))
  return { attemptId, batchSize, item: index => trackers[index] }
}

function createItem(common: Omit<SteerDiagCommon, 'ts'>, options: SteerDiagOptions): SteerItemTracker {
  const { attemptId, itemIndex, origin, human } = common
  let finished = false, missingReceipt = false, syncThrow = false
  let dispatchStart: number | undefined
  let writeMs: number | null = null, replyMs: number | null = null
  let writeState: SteerWriteState = 'not_sent', replyState: SteerReplyState = 'not_sent', stopReason: SteerStopReason = 'none'
  function clock() {
    try { return options.monotonicNow?.() ?? performance.now() } catch { return 0 }
  }
  function elapsed() { return dispatchStart === undefined ? 0 : Math.max(0, Math.round(clock() - dispatchStart)) }
  function fields() {
    let ts: string
    try { ts = new Date(options.now?.() ?? Date.now()).toISOString() } catch { ts = new Date().toISOString() }
    return { ...common, ts }
  }
  function states() { return { writeState, replyState, stopReason, writeMs, replyMs } }
  function finish(outcome: SteerOutcome, failureStage: SteerFailureStage = 'none', failureReason: SteerFailureReason = 'none',
                  steerUnconfirmed = false, peerRpcCode: SteerPeerRpcCode | null = null) {
    if (finished) return
    finished = true
    writeSteerDiagEvent({
      ...fields(), ...states(), event: 'finish', outcome, failureStage, failureReason, steerUnconfirmed, peerRpcCode, elapsedMs: elapsed(),
    }, options)
  }
  function noteLateCallback() {
    if (finished) return
    if (replyState === 'pending') replyState = 'late_callback'
    finish('late_callback')
  }
  return {
    attemptId, itemIndex, origin, human, get finished() { return finished },
    recordDispatch() {
      if (finished || dispatchStart !== undefined) return
      dispatchStart = clock()
      writeState = replyState = 'pending'
      writeSteerDiagEvent({ ...fields(), event: 'dispatch' }, options)
    },
    markMissingWriteReceipt(sync) {
      if (finished) return
      missingReceipt = true
      syncThrow = !!sync
      writeState = 'missing_receipt'
    },
    finishNotDispatched(stage, reason) {
      if (finished) return
      writeState = replyState = 'not_sent'
      stopReason = 'none'
      finish(stage === 'mid_batch_aborted' ? 'not_sent' : 'refused', stage, reason)
    },
    noteWriteConfirmed() {
      if (finished) return
      writeState = 'confirmed'
      writeMs = elapsed()
      writeSteerDiagEvent({ ...fields(), ...states(), event: 'write_confirmed' }, options)
    },
    noteWriteFailed(input) {
      if (finished) return
      writeState = input.missingReceipt ? 'missing_receipt' : 'failed'
      writeMs = elapsed()
      if (!input.turnActive) return finish('late_callback')
      if (input.missingReceipt) return finish('failed', 'missing_write_receipt', input.syncThrow ? 'prompt_sync_throw' : 'missing_write_receipt', true)
      let reason: SteerFailureReason = 'write_error'
      try { reason = transportFailure(input.err) ?? reason } catch { /* Keep generic write error. */ }
      finish('failed', 'write_failed', reason, true, allowlistedPeerRpcCode(input.err))
    },
    noteReplyAccepted(stop) {
      if (finished) return
      replyState = 'ok'
      stopReason = classifySteerStopReason(stop)
      replyMs = elapsed()
      writeSteerDiagEvent({ ...fields(), ...states(), event: 'reply_received' }, options)
    },
    noteReplySuperseded(stop) {
      if (finished) return
      stopReason = classifySteerStopReason(stop)
      replyState = stopReason === 'cancelled' ? 'superseded_cancelled' : 'superseded_ok'
      replyMs = elapsed()
      finish('superseded')
    },
    noteSupersededByNewDispatch() {
      if (finished || replyState !== 'ok') return
      replyState = 'superseded_ok'
      finish('superseded')
    },
    noteReplyInvalidStop(stop, turnActive) {
      if (finished) return
      stopReason = classifySteerStopReason(stop)
      replyMs = elapsed()
      replyState = turnActive ? 'invalid_stop' : 'late_callback'
      if (!turnActive) return finish('late_callback')
      finish('failed', 'reply_invalid_stop', stopReason === 'missing' ? 'stop_missing' : 'stop_invalid', true)
    },
    noteFinalReplyCancelled() {
      if (finished) return
      replyMs = elapsed()
      replyState = 'cancelled_final'
      stopReason = 'cancelled'
      finish('failed', 'final_reply_cancelled', 'stop_cancelled', true)
    },
    noteReplyRejected(err, input) {
      if (finished) return
      replyMs = elapsed()
      if (!input.settlingActive) return noteLateCallback()
      const { failureReason, peerRpcCode, steerUnconfirmed } = classifySteerReplyError(err)
      // These three rejections still retire or stop the request after the turn is inactive.
      if (!input.turnActive && !['protocol_error', 'quota_429', 'permission_403'].includes(failureReason)) return noteLateCallback()
      replyState = 'rejected'
      if (missingReceipt && syncThrow && steerUnconfirmed) {
        writeState = 'missing_receipt'
        return finish('failed', 'missing_write_receipt', 'prompt_sync_throw', true, peerRpcCode)
      }
      finish('failed', 'reply_rejected', failureReason, steerUnconfirmed, peerRpcCode)
    },
    noteLateCallback,
    noteFinalized(input) {
      if (finished) return
      if (input.stopReason !== undefined || !input.ok) stopReason = classifySteerStopReason(input.stopReason)
      if (input.ok) return finish('completed')
      if (input.hadPromptError) return finish('failed', 'finalize_prior_error', 'prior_prompt_error', true)
      finish('failed', 'finalize_invalid_stop', stopReason === 'missing' ? 'stop_missing' : 'stop_invalid', true)
    },
  }
}

const precedence = { dispatch: 0, write_confirmed: 1, reply_received: 2, finish: 3 }
function summarize(event: SteerDiagEvent) {
  const { event: kind, v: _, ...fields } = event
  const finish = event.event === 'finish' ? event : undefined
  const progress = event.event === 'dispatch' ? undefined : event
  const outcome: SteerOutcome = event.event === 'finish' ? event.outcome : kind === 'dispatch' ? 'dispatched' : event.event
  return {
    ...fields, outcome,
    writeState: progress?.writeState ?? 'pending', replyState: progress?.replyState ?? 'pending',
    stopReason: progress?.stopReason ?? 'none', writeMs: progress?.writeMs ?? null, replyMs: progress?.replyMs ?? null,
    failureStage: finish?.failureStage ?? 'none', failureReason: finish?.failureReason ?? 'none',
    peerRpcCode: finish?.peerRpcCode ?? null, steerUnconfirmed: finish?.steerUnconfirmed ?? false, elapsedMs: finish?.elapsedMs ?? null,
  }
}
type Summary = ReturnType<typeof summarize>
const { event: _event, v: _version, ...summaryFields } = finishChecks
const summaryChecks = { ...summaryFields, elapsedMs: isDuration } satisfies Record<keyof Summary, Check>

export function buildSteerDiagReport(events: readonly SteerDiagEvent[], options: { limit?: number; skippedMalformedLines?: number } = {}) {
  const opts = snapshotRecord(options)
  let skippedMalformedLines = countOrZero(opts?.skippedMalformedLines)
  const items = new Map<string, SteerDiagEvent>()
  for (const value of arrayValues(events)) {
    const event = validated(value)
    if (!event) { skippedMalformedLines++; continue }
    const key = `${event.attemptId}:${event.itemIndex}`
    const prior = items.get(key)
    if ((prior?.event === 'reply_received' && event.event === 'write_confirmed') ||
        (prior?.event === 'write_confirmed' && event.event === 'reply_received')) {
      // Each callback owns its state, even when the reply arrives before the write receipt.
      const write = event.event === 'write_confirmed' ? event : prior
      const reply = event.event === 'reply_received' ? event : prior
      items.set(key, {
        ...reply, writeState: write.writeState, writeMs: write.writeMs ?? reply.writeMs,
        replyMs: reply.replyMs ?? write.replyMs, stopReason: reply.stopReason === 'none' ? write.stopReason : reply.stopReason,
      })
    } else if (!prior || precedence[event.event] >= precedence[prior.event]) items.set(key, event)
  }
  const rows = [...items.values()].map(summarize)
  const humanItems = rows.filter(r => r.human).length
  function counts(key: 'origin' | 'outcome' | 'writeState' | 'replyState' | 'failureStage' | 'failureReason' | 'peerRpcCode') {
    const result: Record<string, number> = {}
    for (const row of rows) {
      const k = row[key]
      if (k !== null) result[k] = Object.hasOwn(result, k) ? result[k] + 1 : 1
    }
    return result
  }
  return {
    totalItems: rows.length, totalBatches: new Set(rows.map(r => r.attemptId)).size, humanItems, nonHumanItems: rows.length - humanItems,
    steerUnconfirmedCount: rows.filter(r => r.steerUnconfirmed).length, skippedMalformedLines,
    countsByOrigin: counts('origin'), countsByOutcome: counts('outcome'), countsByWriteState: counts('writeState'),
    countsByReplyState: counts('replyState'), countsByFailureStage: counts('failureStage'),
    countsByFailureReason: counts('failureReason'), countsByPeerRpcCode: counts('peerRpcCode'),
    recent: rows.reverse().slice(0, bounded(opts?.limit as number, 200, 20)),
  }
}

export function formatSteerDiagReport(input: ReturnType<typeof buildSteerDiagReport>, status: Pick<ReturnType<typeof getDiagStatus>, 'enabled' | 'source'>): string {
  const report = snapshotRecord(input) ?? Object.create(null)
  const rows = arrayValues(report.recent, 200).map(snapshotRecord).filter((r): r is Record<string, unknown> =>
    !!r && validItem(r) && matches(r, summaryChecks))
  const columns = [
    'ts', 'sessionHash', 'attemptId', 'itemIndex', 'batchSize', 'origin', 'human', 'freshOwner', 'hadHeldStep', 'hasAttachment',
    'outcome', 'writeState', 'replyState', 'stopReason', 'failureStage', 'failureReason', 'peerRpcCode', 'steerUnconfirmed',
    'writeMs', 'replyMs', 'elapsedMs',
  ] satisfies (keyof Summary)[]
  return [
    `후속 입력 진단 (steering): ${formatStatus(status)}`,
    `전체 항목: ${countOrZero(report.totalItems)}  배치: ${countOrZero(report.totalBatches)}  사용자: ${countOrZero(report.humanItems)}  자동 생성: ${countOrZero(report.nonHumanItems)}`,
    `STEER_UNCONFIRMED: ${countOrZero(report.steerUnconfirmedCount)}  건너뛴 줄: ${countOrZero(report.skippedMalformedLines)}`,
    `출처: ${formatCounts(report.countsByOrigin, STEER_INPUT_ORIGINS)}`,
    `결과: ${formatCounts(report.countsByOutcome, STEER_OUTCOMES)}`,
    `전송 상태: ${formatCounts(report.countsByWriteState, STEER_WRITE_STATES)}`,
    `응답 상태: ${formatCounts(report.countsByReplyState, STEER_REPLY_STATES)}`,
    `실패 단계: ${formatCounts(report.countsByFailureStage, STEER_FAILURE_STAGES)}`,
    `실패 사유: ${formatCounts(report.countsByFailureReason, STEER_FAILURE_REASONS)}`,
    `상대 RPC 코드: ${formatCounts(report.countsByPeerRpcCode, STEER_PEER_RPC_CODES)}`,
    '최근 후속 입력 (최신순)', columns.join(' '),
    ...rows.map(r => columns.map(k => r[k] ?? '-').join(' ')),
    'write_confirmed ≠ completed: 전송 확인은 처리 완료를 뜻하지 않습니다. Transport acceptance does not confirm completion.',
    'origin=user만 사용자 입력입니다. Only origin=user is human; all other origins are host-generated/non-human.',
    'superseded_cancelled는 후속 입력으로 대체된 이전 요청의 취소입니다. An earlier superseded cancellation is not a failure.',
  ].join('\n')
}
