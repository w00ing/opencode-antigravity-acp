import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import { randomBytes } from 'node:crypto'
import {
  DIAG_ENV, DIAG_DIR_ENV, DIAG_MAX_BYTES, getDiagStatus, hashSessionId, appendDiagLine, readDiagJsonl,
  type Check, allowed, bounded, isCount as count, isBool as bool, isDuration as duration,
  isIsoUtc, isAttemptId, isSessionHash, snapshotRecord, matches, arrayValues, countOrZero, formatCounts as counts, formatStatus,
} from './diag-store.js'
export { hashSessionId, resolveDiagDir as resolveNotifyDiagDir, isDiagEnabled as isNotifyDiagEnabled, setDiagFlagFile as setNotifyDiagFlagFile } from './diag-store.js'
import { AcpProtocolError, AcpTransportClosedError, AgyNotFoundError, isStructuredQuotaError } from './acp-client.js'
import { GuidanceError } from './harness-persona.js'
import { isLocalStatusMessage } from './history-sanitizer.js'

export const NOTIFY_DIAG_SCHEMA_VERSION = 1 as const
export const NOTIFY_DIAG_ENV = DIAG_ENV
export const NOTIFY_DIAG_DIR_ENV = DIAG_DIR_ENV
export const NOTIFY_DIAG_DEFAULT_DEADLINE_MS = 30_000
export const NOTIFY_DIAG_SUSPECTED_TIMEOUT_MS = 28_000
export const NOTIFY_DIAG_MAX_BYTES = DIAG_MAX_BYTES

const triggers = ['succeeded', 'failed', 'interrupted'] as const
const modes = ['fork', 'replay', 'none'] as const
const fallbacks = [
  'none', 'disposed', 'missing_session_id', 'invalid_auxiliary', 'no_session', 'proc_unavailable',
  'fork_unsupported', 'http_mcp_unsupported', 'session_busy', 'pending_handoff', 'sync_unavailable',
  'guidance_unavailable', 'context_unavailable', 'profile_mismatch', 'context_invalid', 'context_mismatch',
  'stage_mismatch', 'history_mismatch', 'suffix_empty', 'fork_setup_unsupported', 'fork_setup_invalid', 'fork_setup_failed',
] as const
const stageMismatchReasons = [
  'none', 'missing_token', 'sentinel', 'evicted_token',
  'kind_or_agent', 'row_count', 'final_role', 'row_fingerprint',
] as const
const stages = [
  'pre_start', 'preflight', 'fork_relay', 'fork_spawn', 'fork_init', 'fork_auth', 'fork_session', 'fork_model',
  'fork_prompt', 'replay_workspace', 'replay_spawn', 'replay_init', 'replay_auth', 'replay_session', 'replay_model',
  'replay_prompt', 'completed',
] as const
const reportStages = [...stages, 'pending'] as const
const reportStageCheck = allowed(reportStages)
const outcomes = ['started', 'generated', 'failed', 'aborted', 'consumer_cancelled'] as const
const failures = [
  'none', 'abort_timeout', 'aborted', 'consumer_cancelled', 'acp_timeout', 'quota_429', 'permission_403',
  'protocol_error', 'transport_closed', 'cli_not_found', 'preflight_error', 'invalid_auxiliary', 'worker_stopped',
  'invalid_tool_activity', 'invalid_config_change', 'stop_max_tokens', 'stop_max_turn_requests', 'stop_refusal',
  'stop_cancelled', 'stop_other', 'empty_reply', 'auxiliary_error',
] as const
const formats = ['not_applicable', 'valid_notification', 'notify_false', 'no_json_object', 'invalid_json', 'non_object_json', 'missing_fields', 'empty_fields'] as const
const inferred = ['none', 'verified_timeout', 'suspected_consumer_timeout'] as const
const statuses = [403, 422, 429, 502, 503] as const
export type NotifyTriggerStatus = typeof triggers[number]
export type NotifyExecutionMode = typeof modes[number]
export type NotifyForkFallbackReason = typeof fallbacks[number]
export type NotifyStageMismatchReason = typeof stageMismatchReasons[number]
export type NotifyStage = typeof stages[number]
export type NotifyReportStage = typeof reportStages[number]
export type NotifyOutcome = typeof outcomes[number]
export type NotifyFailureReason = typeof failures[number]
export type NotifyReplyFormat = typeof formats[number]
export type NotifyInferredReason = typeof inferred[number]
export type NotifyHttpStatus = typeof statuses[number]

export interface DetectedMobileNotificationPrompt {
  readonly triggerStatus: NotifyTriggerStatus
  readonly decideMode: boolean
  readonly titleLimit: number
  readonly bodyLimit: number
}
interface AttemptFields {
  readonly v: 1
  readonly ts: string
  readonly attemptId: string
  readonly sessionHash: string
  readonly triggerStatus: NotifyTriggerStatus
  readonly decideMode: boolean
  readonly fallbackReason: NotifyForkFallbackReason
  readonly stageMismatchReason?: NotifyStageMismatchReason
}
export interface NotifyDiagStartEvent extends AttemptFields {
  readonly event: 'start'
  readonly plannedMode: 'fork' | 'replay'
  readonly promptRows: number
}
export interface NotifyDiagFinishEvent extends AttemptFields {
  readonly event: 'finish'
  readonly mode: NotifyExecutionMode
  readonly forkAttempted: boolean
  readonly stage: NotifyStage
  readonly outcome: NotifyOutcome
  readonly failureReason: NotifyFailureReason
  readonly inferredReason: NotifyInferredReason
  readonly replyFormat: NotifyReplyFormat
  readonly hadSurroundingText: boolean
  readonly httpStatus: NotifyHttpStatus | null
  readonly elapsedMs: number
  readonly forkSetupMs: number | null
  readonly promptMs: number | null
  readonly chunkCount: number
  readonly replyChars: number
}
export type NotifyDiagEvent = NotifyDiagStartEvent | NotifyDiagFinishEvent
export interface NotifyDiagOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly now?: () => number
  readonly monotonicNow?: () => number
  readonly maxBytes?: number
  readonly suspectedTimeoutMs?: number
}
export interface NotifyAttemptTracker {
  recordStart(): void
  setStage(stage: NotifyStage): void
  noteForkAttemptStart(): void
  noteForkFallback(reason: NotifyForkFallbackReason): void
  notePromptStart(mode: 'fork' | 'replay', chunkCount: number): void
  noteInvalidActivity(reason: 'invalid_tool_activity' | 'invalid_config_change'): void
  finishSuccess(answer: string): void
  finishIncomplete(stopReason: string | undefined, answerEmpty: boolean): void
  finishFailure(err: unknown, classifiedStatus?: number, explicitReason?: NotifyFailureReason): void
  finishAborted(reason: unknown): void
  finishConsumerCancelled(): void
}

export function detectMobileNotificationPrompt(prompt: readonly LanguageModelV3Prompt[number][]): DetectedMobileNotificationPrompt | undefined {
  try { return detectPrompt(prompt) } catch { return undefined }
}

function detectPrompt(prompt: readonly LanguageModelV3Prompt[number][]): DetectedMobileNotificationPrompt | undefined {
  const row = prompt.findLast(r => r.role !== 'system' && !isLocalStatusMessage(r))
  if (row?.role !== 'user' || !row.content.length || !row.content.every(p => p.type === 'text')) return
  const lines = row.content.map(p => p.text).join('\n').split(/\r?\n/)
  if (lines[0] !== 'The user is away from their computer. The agent in this conversation just') return
  const triggerStatus = lines[1]?.startsWith('finished its work.') ? 'succeeded'
    : lines[1]?.startsWith('stopped because of an error.') ? 'failed'
    : lines[1]?.startsWith('was stopped before it finished.') ? 'interrupted' : undefined
  const decideMode = lines.includes('{"notify": true, "title": "...", "body": "..."}')
  if (!triggerStatus || (!decideMode && !lines.includes('{"title": "...", "body": "..."}')) ||
      !lines.includes('Write the iOS push notification they will see on their lock screen.') ||
      !lines.includes('Reply with only a JSON object and nothing else, no code fence:') ||
      !lines.includes('- Do not call any tools and do not take any actions.')) return
  const title = /^- title: at most (\d+) characters\. Name the task or its outcome\. No trailing period\.$/
  const body = /^- body: at most (\d+) characters\. Say what happened and anything the user must do next\.$/
  const t = lines.findLast(line => title.test(line))?.match(title)
  const b = lines.findLast(line => body.test(line))?.match(body)
  if (!t || !b) return
  return { triggerStatus, decideMode, titleLimit: bounded(Number(t[1]), 80, 40), bodyLimit: bounded(Number(b[1]), 300, 140) }
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const chars = Array.from(flat)
  if (chars.length <= max) return flat
  const cut = chars.slice(0, max - 1).join('')
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s.,;:!?-]+$/, '')}…`
}

type Reply = { readonly replyFormat: Exclude<NotifyReplyFormat, 'not_applicable'>; readonly hadSurroundingText: boolean }
export function classifyMobileNotificationReply(text: string, limits: { readonly title: number; readonly body: number }): Reply {
  const start = text.indexOf('{'), end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return { replyFormat: 'no_json_object', hadSurroundingText: false }
  const hadSurroundingText = start > 0 || end < text.length - 1
  let value: unknown
  try { value = JSON.parse(text.slice(start, end + 1)) } catch { return { replyFormat: 'invalid_json', hadSurroundingText } }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { replyFormat: 'non_object_json', hadSurroundingText }
  const { title, body, notify } = value as Record<string, unknown>
  if (notify === false) return { replyFormat: 'notify_false', hadSurroundingText }
  if (typeof title !== 'string' || typeof body !== 'string') return { replyFormat: 'missing_fields', hadSurroundingText }
  const cleanTitle = clip(title, limits.title), cleanBody = clip(body, limits.body)
  return { replyFormat: cleanTitle && cleanBody ? 'valid_notification' : 'empty_fields', hadSurroundingText }
}

export function getNotifyDiagStatus(env: NodeJS.ProcessEnv = process.env) {
  const { steerLogFile: _, ...status } = getDiagStatus(env)
  return status
}

const stream = { file: 'events.jsonl', archive: 'events.1.jsonl' }
const commonChecks = {
  v: allowed([NOTIFY_DIAG_SCHEMA_VERSION]),
  ts: isIsoUtc, attemptId: isAttemptId, sessionHash: isSessionHash,
  triggerStatus: allowed(triggers), decideMode: bool, fallbackReason: allowed(fallbacks),
  stageMismatchReason: allowed(stageMismatchReasons),
}
const startChecks = {
  ...commonChecks, event: allowed(['start']), plannedMode: allowed(['fork', 'replay']), promptRows: count,
} satisfies Record<keyof NotifyDiagStartEvent, Check>
const finishChecks = {
  ...commonChecks, event: allowed(['finish']), mode: allowed(modes), forkAttempted: bool,
  stage: allowed(stages), outcome: allowed(outcomes), failureReason: allowed(failures), inferredReason: allowed(inferred),
  replyFormat: allowed(formats), hadSurroundingText: bool, httpStatus: allowed([...statuses, null]),
  elapsedMs: count, forkSetupMs: duration, promptMs: duration, chunkCount: count, replyChars: count,
} satisfies Record<keyof NotifyDiagFinishEvent, Check>

// Snapshot own fields once. Never serialize an input object's getters or toJSON hook.
function validated(value: unknown): NotifyDiagEvent | undefined {
  const copy = snapshotRecord(value)
  if (!copy) return
  if (!Object.hasOwn(copy, 'stageMismatchReason')) copy.stageMismatchReason = 'none'
  const checks = copy.event === 'start' ? startChecks : finishChecks
  if (matches(copy, checks)) return copy as unknown as NotifyDiagEvent
}

export function writeNotifyDiagEvent(event: NotifyDiagEvent, options: NotifyDiagOptions = {}): boolean {
  try {
    const clean = validated(event)
    return !!clean && appendDiagLine(stream, JSON.stringify(clean) + '\n', options)
  } catch { return false }
}

export function readNotifyDiagEvents(options: NotifyDiagOptions = {}) {
  return { ...readDiagJsonl(stream, validated, options) }
}

export function classifyNotifyAbortReason(reason: unknown): 'abort_timeout' | 'aborted' {
  try {
    const e = reason as { name?: unknown; acpTimeout?: unknown } | null
    return e?.name === 'TimeoutError' || e?.acpTimeout ? 'abort_timeout' : 'aborted'
  } catch { return 'aborted' }
}
function allowlistedStatus(status?: number): NotifyHttpStatus | null {
  return statuses.find(s => s === status) ?? null
}
export function classifyNotifyFailure(err: unknown, classifiedStatus?: number): { readonly failureReason: NotifyFailureReason; readonly httpStatus: NotifyHttpStatus | null } {
  try {
    const e = err as { acpCode?: unknown; acpData?: { code?: unknown; status?: unknown }; acpTimeout?: unknown; name?: unknown; code?: unknown } | null
    const codes = [classifiedStatus, e?.acpCode, e?.acpData?.code]
    if (codes.includes(403) || e?.acpData?.status === 'PERMISSION_DENIED') return { failureReason: 'permission_403', httpStatus: 403 }
    if (codes.includes(429) || isStructuredQuotaError(err)) return { failureReason: 'quota_429', httpStatus: 429 }
    if (e?.acpTimeout) return { failureReason: 'acp_timeout', httpStatus: 503 }
    if (err instanceof AcpProtocolError || e?.name === 'AcpProtocolError') return { failureReason: 'protocol_error', httpStatus: 502 }
    if (err instanceof AcpTransportClosedError || e?.name === 'AcpTransportClosedError') return { failureReason: 'transport_closed', httpStatus: 502 }
    if (err instanceof AgyNotFoundError || e?.name === 'AgyNotFoundError' || e?.code === 'ENOENT') return { failureReason: 'cli_not_found', httpStatus: 503 }
    if (err instanceof GuidanceError || e?.name === 'GuidanceError' || e?.constructor?.name === 'AcpPreflightError') return { failureReason: 'preflight_error', httpStatus: 422 }
  } catch { /* Unreadable errors have no reliable structured evidence. */ }
  return { failureReason: 'auxiliary_error', httpStatus: allowlistedStatus(classifiedStatus) }
}

function incompleteReason(stop: string | undefined, empty: boolean): NotifyFailureReason {
  if (!stop || stop === 'end_turn') return empty ? 'empty_reply' : 'auxiliary_error'
  switch (stop) {
    case 'max_tokens': return 'stop_max_tokens'
    case 'max_turn_requests': return 'stop_max_turn_requests'
    case 'refusal': return 'stop_refusal'
    case 'cancelled': return 'stop_cancelled'
    default: return 'stop_other'
  }
}

interface AttemptInput {
  readonly detected: DetectedMobileNotificationPrompt
  readonly sessionID?: string
  readonly plannedMode: 'fork' | 'replay'
  readonly fallbackReason: NotifyForkFallbackReason
  readonly stageMismatchReason?: NotifyStageMismatchReason
  readonly promptRows: number
}
export function createNotifyAttemptTracker(input: AttemptInput, options: NotifyDiagOptions = {}): NotifyAttemptTracker {
  let tracker: NotifyAttemptTracker | undefined
  try { tracker = createTracker(input, options) } catch { /* Disable this attempt only. */ }
  function guard<Args extends unknown[]>(method?: (...args: Args) => void) {
    return (...args: Args) => {
      try { method?.(...args) } catch { /* Diagnostics must not interrupt notification generation. */ }
    }
  }
  return {
    recordStart: guard(tracker?.recordStart),
    setStage: guard(tracker?.setStage),
    noteForkAttemptStart: guard(tracker?.noteForkAttemptStart),
    noteForkFallback: guard(tracker?.noteForkFallback),
    notePromptStart: guard(tracker?.notePromptStart),
    noteInvalidActivity: guard(tracker?.noteInvalidActivity),
    finishSuccess: guard(tracker?.finishSuccess),
    finishIncomplete: guard(tracker?.finishIncomplete),
    finishFailure: guard(tracker?.finishFailure),
    finishAborted: guard(tracker?.finishAborted),
    finishConsumerCancelled: guard(tracker?.finishConsumerCancelled),
  }
}

function createTracker(input: AttemptInput, options: NotifyDiagOptions): NotifyAttemptTracker {
  const clock = options.monotonicNow ?? (() => performance.now())
  const now = options.now ?? Date.now
  const begin = clock()
  const elapsed = (time: number, since: number) => Math.max(0, Math.round(time - since))
  const { detected, plannedMode, promptRows } = input
  const common = {
    v: NOTIFY_DIAG_SCHEMA_VERSION, attemptId: randomBytes(4).toString('hex'), sessionHash: hashSessionId(input.sessionID),
    triggerStatus: detected.triggerStatus, decideMode: detected.decideMode,
  }
  let started = false, finished = false
  let stage: NotifyStage = 'pre_start', mode: NotifyExecutionMode = 'none'
  let fallbackReason = input.fallbackReason
  let stageMismatchReason: NotifyStageMismatchReason = input.fallbackReason === 'stage_mismatch' &&
    input.stageMismatchReason !== undefined && stageMismatchReasons.includes(input.stageMismatchReason)
    ? input.stageMismatchReason : 'none'
  let forkStart: number | undefined, promptStart: number | undefined
  let forkSetupMs: number | null = null
  let chunkCount = 0
  let invalidReason: NotifyFailureReason | undefined

  function finish(outcome: NotifyOutcome, failureReason: NotifyFailureReason, httpStatus: NotifyHttpStatus | null, answer?: string) {
    if (finished) return
    finished = true
    const end = clock(), elapsedMs = elapsed(end, begin)
    const cancelled = outcome === 'aborted' || outcome === 'consumer_cancelled'
    const verified = failureReason === 'acp_timeout' || (outcome === 'aborted' && failureReason === 'abort_timeout')
    const suspected = cancelled && elapsedMs >= (options.suspectedTimeoutMs ?? NOTIFY_DIAG_SUSPECTED_TIMEOUT_MS)
    const reply = answer !== undefined ? classifyMobileNotificationReply(answer, { title: detected.titleLimit, body: detected.bodyLimit }) : undefined
    writeNotifyDiagEvent({
      ...common, event: 'finish', ts: new Date(now()).toISOString(), mode, forkAttempted: forkStart !== undefined,
      fallbackReason, stageMismatchReason, stage, outcome, failureReason, httpStatus, elapsedMs, chunkCount,
      inferredReason: verified ? 'verified_timeout' : suspected ? 'suspected_consumer_timeout' : 'none',
      forkSetupMs: forkSetupMs ?? (forkStart === undefined ? null : elapsed(end, forkStart)),
      promptMs: promptStart === undefined ? null : elapsed(end, promptStart),
      replyFormat: reply?.replyFormat ?? 'not_applicable', hadSurroundingText: reply?.hadSurroundingText ?? false,
      replyChars: answer?.length ?? 0,
    }, options)
  }
  return {
    recordStart() {
      if (started || finished) return
      started = true
      writeNotifyDiagEvent({ ...common, event: 'start', ts: new Date(now()).toISOString(), plannedMode, promptRows, fallbackReason, stageMismatchReason }, options)
    },
    setStage(next) {
      stage = next
      if (mode === 'none' && next.startsWith('fork_')) mode = 'fork'
      if (mode === 'none' && next.startsWith('replay_')) mode = 'replay'
    },
    noteForkAttemptStart() { forkStart = clock(); mode = 'fork' },
    noteForkFallback(reason) {
      fallbackReason = reason
      if (reason !== 'stage_mismatch') stageMismatchReason = 'none'
      if (forkStart !== undefined) forkSetupMs = elapsed(clock(), forkStart)
      mode = 'replay'
      promptStart = invalidReason = undefined
      chunkCount = 0
    },
    notePromptStart(next, chunks) {
      mode = next
      promptStart = clock()
      chunkCount = chunks
      if (next === 'fork' && forkStart !== undefined) forkSetupMs = elapsed(promptStart, forkStart)
    },
    noteInvalidActivity(reason) { invalidReason = reason },
    finishSuccess(answer) { stage = 'completed'; finish('generated', 'none', null, answer) },
    finishIncomplete(stop, empty) { finish('failed', invalidReason ?? incompleteReason(stop, empty), 422) },
    finishFailure(err, status, explicit) {
      const failure = explicit ? { failureReason: explicit, httpStatus: allowlistedStatus(status) } : classifyNotifyFailure(err, status)
      finish('failed', failure.failureReason, failure.httpStatus)
    },
    finishAborted(reason) { finish('aborted', classifyNotifyAbortReason(reason), null) },
    finishConsumerCancelled() { finish('consumer_cancelled', 'consumer_cancelled', null) },
  }
}

function summarize(event: NotifyDiagEvent) {
  const { ts, sessionHash, attemptId, triggerStatus, fallbackReason } = event
  const finish = event.event === 'finish' ? event : undefined
  return {
    ts, sessionHash, attemptId, triggerStatus, fallbackReason,
    stageMismatchReason: event.stageMismatchReason ?? 'none',
    mode: event.event === 'start' ? event.plannedMode : event.mode,
    stage: (finish?.stage ?? 'pending') as NotifyReportStage, outcome: finish?.outcome ?? 'started',
    replyFormat: finish?.replyFormat ?? 'not_applicable', failureReason: finish?.failureReason ?? 'none',
    inferredReason: finish?.inferredReason ?? 'none', elapsedMs: finish?.elapsedMs ?? null,
    forkSetupMs: finish?.forkSetupMs ?? null, promptMs: finish?.promptMs ?? null, chunkCount: finish?.chunkCount ?? 0,
  }
}
type Summary = ReturnType<typeof summarize>

/** Counts include every attempt; recent is newest first by first appearance in chronological logs. */
export function buildNotifyDiagReport(events: readonly NotifyDiagEvent[], options: { limit?: number; skippedMalformedLines?: number } = {}) {
  const opts = snapshotRecord(options)
  let skippedMalformedLines = countOrZero(opts?.skippedMalformedLines)
  const attempts = new Map<string, Summary>()
  for (const input of arrayValues(events)) {
    const event = validated(input)
    if (!event) { skippedMalformedLines++; continue }
    if (event.event === 'finish' || !attempts.has(event.attemptId)) attempts.set(event.attemptId, summarize(event))
  }
  const rows = [...attempts.values()]
  function counts(key: 'outcome' | 'mode' | 'replyFormat' | 'failureReason' | 'fallbackReason' | 'stageMismatchReason' | 'inferredReason') {
    const result: Record<string, number> = {}
    for (const row of rows) result[row[key]] = Object.hasOwn(result, row[key]) ? result[row[key]] + 1 : 1
    return result
  }
  return {
    totalAttempts: rows.length, skippedMalformedLines,
    countsByOutcome: counts('outcome'), countsByMode: counts('mode'), countsByReplyFormat: counts('replyFormat'),
    countsByFailureReason: counts('failureReason'), countsByFallbackReason: counts('fallbackReason'), countsByInferredReason: counts('inferredReason'),
    countsByStageMismatchReason: counts('stageMismatchReason'),
    recent: rows.reverse().slice(0, bounded(opts?.limit as number, 200, 20)),
  }
}

export function formatNotifyDiagReport(input: ReturnType<typeof buildNotifyDiagReport>, status: Pick<ReturnType<typeof getNotifyDiagStatus>, 'enabled' | 'source'>): string {
  const report = snapshotRecord(input) ?? Object.create(null)
  const rows = arrayValues(report.recent, 200).map(snapshotRecord).filter((r): r is Record<string, unknown> => !!r &&
    commonChecks.ts(r.ts) && commonChecks.sessionHash(r.sessionHash) && commonChecks.attemptId(r.attemptId) &&
    commonChecks.triggerStatus(r.triggerStatus) && commonChecks.fallbackReason(r.fallbackReason) &&
    commonChecks.stageMismatchReason(r.stageMismatchReason) &&
    finishChecks.mode(r.mode) && reportStageCheck(r.stage) && finishChecks.outcome(r.outcome) &&
    finishChecks.replyFormat(r.replyFormat) && finishChecks.failureReason(r.failureReason) &&
    finishChecks.inferredReason(r.inferredReason) && duration(r.elapsedMs) && duration(r.forkSetupMs) &&
    duration(r.promptMs) && count(r.chunkCount))
  return [
    `알림 진단: ${formatStatus(status)}`,
    `전체 시도: ${countOrZero(report.totalAttempts)}  건너뛴 줄: ${countOrZero(report.skippedMalformedLines)}`,
    `결과: ${counts(report.countsByOutcome, outcomes)}`, `모드: ${counts(report.countsByMode, modes)}`,
    `응답 형식: ${counts(report.countsByReplyFormat, formats)}`, `대체 실행 사유: ${counts(report.countsByFallbackReason, fallbacks)}`,
    `스테이지 불일치 사유: ${counts(report.countsByStageMismatchReason, stageMismatchReasons)}`,
    `실패 사유: ${counts(report.countsByFailureReason, failures)}`, `추정 사유: ${counts(report.countsByInferredReason, inferred)}`,
    '최근 시도 (최신순)',
    'ts sessionHash attemptId triggerStatus mode fallbackReason stageMismatchReason stage outcome replyFormat failureReason inferredReason elapsedMs forkSetupMs promptMs chunks',
    ...rows.map(r => [r.ts, r.sessionHash, r.attemptId, r.triggerStatus, r.mode, r.fallbackReason, r.stageMismatchReason, r.stage, r.outcome,
      r.replyFormat, r.failureReason, r.inferredReason, r.elapsedMs ?? '-', r.forkSetupMs ?? '-', r.promptMs ?? '-', r.chunkCount].join(' ')),
    'generated/valid_notification은 ACP 생성 결과이며 iOS 실제 푸시 전달(delivery)을 의미하지 않습니다. Generation does not confirm delivery.',
    'consumer_cancelled + suspected_consumer_timeout은 30초 마감 부근 취소 추정이며 확정 타임아웃이 아닙니다. Cancellation near 30s is not a verified timeout.',
  ].join('\n')
}
