import { afterEach, beforeEach, expect, test } from 'bun:test'
import fs from 'node:fs'
import { join } from 'node:path'
import * as d from '../src/steer-diag.js'
import * as store from '../src/diag-store.js'
import * as n from '../src/notify-diag.js'
import { runNotifyDiagCli } from '../src/notify-diag-cli.js'

const secret = 'PRIVATE-CANARY'
const ts = '2026-01-01T00:00:00.000Z'
const dispatch: d.SteerDiagDispatchEvent = {
  v: 1, ts, event: 'dispatch', attemptId: 'abc12345', itemIndex: 0, batchSize: 1, sessionHash: 'none',
  origin: 'user', human: true, freshOwner: false, hadHeldStep: true, hasAttachment: false,
}
const start: n.NotifyDiagStartEvent = {
  v: 1, ts, event: 'start', attemptId: 'abc12345', sessionHash: 'none', triggerStatus: 'failed',
  decideMode: true, plannedMode: 'fork', fallbackReason: 'none', promptRows: 1,
}
let root: string, dir: string, log: string, archive: string, env: NodeJS.ProcessEnv, tick: number
beforeEach(() => {
  root = fs.mkdtempSync(join(process.cwd(), '.steer-test-'))
  dir = join(root, 'diag')
  log = join(dir, d.STEER_DIAG_LOG_FILE)
  archive = join(dir, d.STEER_DIAG_ARCHIVE_FILE)
  env = { HOME: root, [store.DIAG_DIR_ENV]: dir }
  tick = 0
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))
const write = (event: d.SteerDiagEvent = dispatch) => d.writeSteerDiagEvent(event, { env, maxBytes: 1024 })
const read = () => d.readSteerDiagEvents({ env }).events
const last = () => read().at(-1) as d.SteerDiagFinishEvent
function batch(size = 1) {
  return d.createSteerBatchTracker({
    sessionID: secret, freshOwner: true, hadHeldStep: false,
    items: Array.from({ length: size }, (_, i) => ({ origin: i === 0 ? 'user' : 'system', human: i === 0, hasAttachment: i === 1 })),
  }, { env, monotonicNow: () => tick, now: () => 0 })
}
function sent() {
  const t = batch().item(0)
  t.recordDispatch()
  return t
}
const active = { turnActive: true, settlingActive: true }

test('strict snapshots reject invalid fields, extra keys, getters and serialization hooks', () => {
  const t = sent()
  t.noteWriteConfirmed()
  t.noteReplyRejected({ acpCode: -32603 }, active)
  for (const event of read()) for (const field of Object.keys(event)) {
    expect(write({ ...event, [field]: secret })).toBeFalse()
  }
  let invoked = false
  for (const value of [
    null, [], { ...dispatch, ts: '2026-02-30T00:00:00.000Z' }, { ...dispatch, attemptId: 'ABC12345' },
    { ...dispatch, itemIndex: 1 }, { ...dispatch, batchSize: 0 }, { ...dispatch, itemIndex: -1 },
    { ...dispatch, sessionHash: 'abcdef' }, { ...dispatch, origin: 'constructor' }, { ...dispatch, extra: secret },
    { ...dispatch, ['__proto__']: secret }, { ...dispatch, [Symbol()]: 1 }, Object.create(dispatch),
    { ...dispatch, get human() { invoked = true; return true } }, { ...dispatch, toJSON() { invoked = true; return secret } },
    Object.defineProperty({ ...dispatch }, 'toJSON', { value: () => secret }),
    { ...last(), writeMs: -1 }, { ...last(), peerRpcCode: 123 }, { ...last(), failureStage: 'toString' },
  ]) {
    expect(write(value as d.SteerDiagEvent)).toBeFalse()
    expect(d.buildSteerDiagReport([value as d.SteerDiagEvent]).skippedMalformedLines).toBe(1)
  }
  expect(invoked).toBeFalse()
  expect(fs.readFileSync(log, 'utf8')).not.toContain(secret)
})

test('structured codes only; rejection classification matches prompt handling without inspecting text', () => {
  for (const code of [-32700, -32600, -32601, -32602, -32603, -32000, -32002, 403, 429]) {
    expect(d.allowlistedPeerRpcCode({ acpCode: code, acpData: { code: 403 } })).toBe(code)
    expect(d.allowlistedPeerRpcCode({ acpCode: 1, acpData: { code } })).toBe(code)
  }
  for (const code of [0, -32001, 502, '429', secret, null]) expect(d.allowlistedPeerRpcCode({ acpCode: code })).toBeNull()
  for (const [err, failureReason, peerRpcCode, steerUnconfirmed] of [
    [{ acpCode: -32603 }, 'peer_rpc_error', -32603, true],
    [new Error(`${secret} 429 403`), 'untyped_rejection', null, true],
    [{ name: 'AcpProtocolError', acpCode: 429 }, 'protocol_error', 429, false],
    [{ name: 'AcpTransportClosedError', acpCode: 403 }, 'transport_closed', null, false],
    [{ acpData: { status: 'PERMISSION_DENIED' }, acpCode: 429 }, 'permission_403', 403, false],
    [{ acpData: { status: 'RESOURCE_EXHAUSTED' } }, 'quota_429', 429, false],
    [{ name: 'GuidanceError' }, 'preflight_error', null, false],
    [new class AcpPreflightError {}, 'preflight_error', null, false],
    [new class AcpResumeFailedError {}, 'resume_failed', null, false],
    [new class AcpRefreshFailedError {}, 'refresh_failed', null, false],
    [{ code: 'ENOENT' }, 'cli_not_found', null, false],
    [{ acpTimeout: 1 }, 'acp_timeout', null, false],
  ] as const) {
    const expected = { failureReason, peerRpcCode, steerUnconfirmed }
    expect(d.classifySteerReplyError(err)).toEqual(expected)
    sent().noteReplyRejected(err, active)
    expect(last()).toMatchObject({ ...expected, failureStage: 'reply_rejected', replyState: 'rejected' })
  }
  expect(fs.readFileSync(log, 'utf8')).not.toContain(secret)
  expect(JSON.stringify(d.buildSteerDiagReport(read()))).not.toContain(secret)
  expect(d.classifySteerStopReason(undefined)).toBe('missing')
  for (const stop of [null, 'missing', 'none', secret]) expect(d.classifySteerStopReason(stop)).toBe('invalid')
})

test('reject indirect symlinks before creating any descendants in either stream', () => {
  const target = join(root, 'target'), link = join(root, 'link'), other = join(root, 'other')
  fs.mkdirSync(target, 0o700)
  fs.mkdirSync(join(other, '.local'), { recursive: true })
  for (const p of [link, join(root, '.local'), join(other, '.local/state')]) fs.symlinkSync(target, p)
  for (const e of [
    { [store.DIAG_DIR_ENV]: join(link, 'sub/diag') }, { HOME: root }, { HOME: other }, { XDG_STATE_HOME: link }, { HOME: link },
  ]) {
    expect(store.setDiagFlagFile(true, e).ok).toBeFalse()
    expect(store.isDiagEnabled(e)).toBeFalse()
    expect(n.writeNotifyDiagEvent(start, { env: e })).toBeFalse()
    expect(d.writeSteerDiagEvent(dispatch, { env: e })).toBeFalse()
    expect(fs.readdirSync(target)).toEqual([])
  }
  expect(store.setDiagFlagFile(false, env).ok).toBeTrue()
  expect(fs.existsSync(dir)).toBeFalse()
})
test('read-only and public directories fail open; unsafe logs cannot be read, appended or rotated', () => {
  fs.mkdirSync(dir, 0o700)
  try {
    fs.chmodSync(dir, 0o500)
    if (process.getuid?.() !== 0) expect(write()).toBeFalse()
    fs.chmodSync(dir, 0o755)
    expect(write()).toBeFalse()
    sent().noteFinalReplyCancelled()
  } finally { fs.chmodSync(dir, 0o700) }
  const target = join(root, 'target'), data = JSON.stringify(dispatch)
  fs.writeFileSync(target, data, { mode: 0o600 })
  for (const link of [fs.symlinkSync, fs.linkSync, null]) {
    for (const file of [log, archive]) {
      if (link) link(target, file)
      else { fs.writeFileSync(file, data); fs.chmodSync(file, 0o644) }
    }
    expect(write()).toBeFalse()
    expect(read()).toEqual([])
    fs.unlinkSync(log)
    fs.writeFileSync(log, 'x'.repeat(1024), { mode: 0o600 })
    expect(write()).toBeFalse()
    for (const file of [log, archive]) fs.unlinkSync(file)
    expect(fs.readFileSync(target, 'utf8')).toBe(data)
  }
})
test('bounded isolated rotation and malformed line accounting', () => {
  for (let i = 0; i < 25; i++) expect(write({ ...dispatch, batchSize: 25, itemIndex: i })).toBeTrue()
  expect(fs.readdirSync(dir).sort()).toEqual(['steer-events.1.jsonl', 'steer-events.jsonl'])
  for (const file of [archive, log]) {
    expect(fs.statSync(file).size).toBeLessThanOrEqual(1024)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  }
  fs.appendFileSync(log, `bad\n${JSON.stringify(start)}\n`)
  const { events, skippedMalformedLines } = d.readSteerDiagEvents({ env })
  expect(skippedMalformedLines).toBe(2)
  expect(events.map(e => e.itemIndex)).toEqual(Array.from({ length: events.length }, (_, i) => 25 - events.length + i))
  expect(d.readSteerDiagEvents({ env, maxBytes: 10 }).events).toEqual([])
})

test('early reply and later write receipt both survive without a finish event', () => {
  const t = sent()
  tick = 3; t.noteReplyAccepted('end_turn')
  tick = 7; t.noteWriteConfirmed()
  for (const events of [read(), read().reverse()]) {
    expect(d.buildSteerDiagReport(events).recent[0]).toMatchObject({
      outcome: 'reply_received', writeState: 'confirmed', writeMs: 7,
      replyState: 'ok', replyMs: 3, stopReason: 'end_turn', elapsedMs: null,
    })
  }
})
test('one terminal event, monotonic timing, precedence and batch counts across limited report', () => {
  const b = batch(3), t = b.item(0)
  t.recordDispatch(); t.recordDispatch()
  tick = 4; t.noteWriteConfirmed()
  expect(d.buildSteerDiagReport(read()).recent[0].outcome).toBe('write_confirmed')
  tick = 9; t.noteReplyAccepted('end_turn')
  expect(t.finished).toBeFalse()
  expect(d.buildSteerDiagReport(read().reverse()).recent[0].outcome).toBe('reply_received')
  tick = 20; t.noteFinalized({ ok: true })
  t.noteLateCallback(); t.noteReplyRejected({}, active); t.noteFinalReplyCancelled(); t.noteWriteFailed({ missingReceipt: true, turnActive: true })
  expect(t.finished).toBeTrue()
  expect(read()).toHaveLength(4)
  expect(last()).toMatchObject({ outcome: 'completed', stopReason: 'end_turn', writeMs: 4, replyMs: 9, elapsedMs: 20 })
  expect(d.buildSteerDiagReport(read().reverse()).recent[0].outcome).toBe('completed')
  b.item(1).finishNotDispatched('preflight_refusal', 'preflight_image_unsupported')
  b.item(2).finishNotDispatched('mid_batch_aborted', 'turn_inactive')
  const report = d.buildSteerDiagReport(read(), { limit: 1 })
  expect(report).toMatchObject({
    totalItems: 3, totalBatches: 1, humanItems: 1, nonHumanItems: 2, steerUnconfirmedCount: 0,
    countsByOrigin: { user: 1, system: 2 }, countsByOutcome: { completed: 1, refused: 1, not_sent: 1 },
    countsByWriteState: { confirmed: 1, not_sent: 2 }, countsByReplyState: { ok: 1, not_sent: 2 },
  })
  expect(report.recent).toHaveLength(1)
  expect(report.recent[0].itemIndex).toBe(2)
})
test('supersession, invalid or cancelled final replies and prior prompt errors', () => {
  const t = sent()
  t.noteSupersededByNewDispatch()
  expect(t.finished).toBeFalse()
  t.noteReplyAccepted('end_turn'); t.noteSupersededByNewDispatch()
  expect(last()).toMatchObject({ outcome: 'superseded', replyState: 'superseded_ok' })
  sent().noteReplySuperseded('cancelled')
  expect(last()).toMatchObject({ replyState: 'superseded_cancelled', steerUnconfirmed: false })
  sent().noteFinalReplyCancelled()
  expect(last()).toMatchObject({ replyState: 'cancelled_final', failureStage: 'final_reply_cancelled', steerUnconfirmed: true })
  for (const stopReason of [undefined, secret]) {
    const failureReason = stopReason === undefined ? 'stop_missing' : 'stop_invalid'
    sent().noteReplyInvalidStop(stopReason, true)
    expect(last()).toMatchObject({ failureStage: 'reply_invalid_stop', failureReason, steerUnconfirmed: true })
    sent().noteFinalized({ ok: false, stopReason })
    expect(last()).toMatchObject({ failureStage: 'finalize_invalid_stop', failureReason, steerUnconfirmed: true })
  }
  sent().noteFinalized({ ok: false, hadPromptError: true })
  expect(last()).toMatchObject({ failureStage: 'finalize_prior_error', failureReason: 'prior_prompt_error', steerUnconfirmed: true })
})
test('missing receipts and write failures preserve only structured evidence', () => {
  const t = sent()
  t.markMissingWriteReceipt(true)
  expect(read()).toHaveLength(1)
  t.noteReplyRejected({ acpCode: -32000 }, active)
  expect(last()).toMatchObject({ failureStage: 'missing_write_receipt', failureReason: 'prompt_sync_throw', peerRpcCode: -32000, steerUnconfirmed: true })
  sent().noteWriteFailed({ missingReceipt: true, turnActive: true })
  expect(last()).toMatchObject({ failureReason: 'missing_write_receipt', writeState: 'missing_receipt', steerUnconfirmed: true })
  for (const [name, failureReason] of [['AcpTransportClosedError', 'transport_closed'], ['AcpProtocolError', 'protocol_error'], [secret, 'write_error']]) {
    sent().noteWriteFailed({ err: { name, acpCode: -32600 }, missingReceipt: false, turnActive: true })
    expect(last()).toMatchObject({ failureStage: 'write_failed', failureReason, peerRpcCode: -32600, steerUnconfirmed: true })
  }
})
test('late callbacks do not create false failures; inactive but settling requests can still be stopped', () => {
  const inactive = { ...active, turnActive: false }
  for (const err of [{ acpCode: 403 }, { acpCode: 429 }, { name: 'AcpProtocolError' }]) {
    sent().noteReplyRejected(err, inactive)
    expect(last()).toMatchObject({ outcome: 'failed', steerUnconfirmed: false })
  }
  sent().noteReplyRejected({ acpCode: 429 }, { ...active, settlingActive: false })
  sent().noteReplyRejected({ name: 'AcpTransportClosedError' }, inactive)
  sent().noteReplyRejected({}, inactive)
  sent().noteReplyInvalidStop(secret, false)
  sent().noteWriteFailed({ missingReceipt: true, turnActive: false })
  const report = d.buildSteerDiagReport(read())
  expect(report.countsByOutcome).toEqual({ failed: 3, late_callback: 5 })
  expect(report.steerUnconfirmedCount).toBe(0)
  expect(report.countsByPeerRpcCode).toEqual({ 403: 1, 429: 1 })
})

test('reports never trust tampered objects, inherited counts, non-arrays or malformed rows', () => {
  const report = d.buildSteerDiagReport([dispatch])
  for (const value of [undefined, null, -1, NaN, secret, {}, { get source() { throw new Error(secret) } }]) {
    for (const build of [d.buildSteerDiagReport, n.buildNotifyDiagReport]) {
      const r = build(value as never, { skippedMalformedLines: value as never })
      expect(r.skippedMalformedLines).toBe(0)
      expect(JSON.stringify(r)).not.toContain(secret)
    }
    expect(d.formatSteerDiagReport(value as never, value as never)).not.toContain(secret)
    const corrupt = {
      ...report, countsByOrigin: Object.create({ user: 999 }), countsByWriteState: value, countsByOutcome: { completed: secret },
      recent: [null, value, { ...report.recent[0], origin: secret }, { ...report.recent[0], peerRpcCode: secret }],
    }
    const text = d.formatSteerDiagReport(corrupt as never, { source: secret, enabled: true } as never)
    expect(text).not.toContain(secret)
    expect(text).not.toContain('user=999')
  }
})
function cli(...args: string[]) {
  let output = ''
  const original = console.log
  console.log = line => { output += line }
  try {
    const code = runNotifyDiagCli(args, env)
    expect(output).not.toContain(secret)
    expect(output).not.toContain(root)
    return { code, output }
  } finally { console.log = original }
}
test('CLI default compatibility, stream selection, limits, status and help', () => {
  expect(cli('--status').output).toBe('enabled=false source=default_off')
  expect(cli('--enable').code).toBe(0)
  expect(d.isSteerDiagEnabled(env)).toBeTrue()
  expect(n.writeNotifyDiagEvent(start, { env })).toBeTrue()
  sent().noteReplyRejected(new Error(secret), active)
  sent().noteWriteConfirmed()
  const status = { enabled: true, source: 'flag_file' }
  const notify = n.buildNotifyDiagReport([start]), steer = d.buildSteerDiagReport(read(), { limit: 1 })
  expect(JSON.parse(cli('--json').output)).toEqual({ status, report: notify })
  expect(JSON.parse(cli('--steer', '--limit', '1', '--json').output)).toEqual({ status, report: steer })
  expect(JSON.parse(cli('--all', '--json', '--limit', '1').output)).toEqual({ status, notify, steer })
  const text = cli('--steer').output
  expect(cli('--all').output).toBe(`${cli().output}\n\n${text}`)
  for (const term of ['write_confirmed ≠ completed', 'origin=user', 'superseded_cancelled', 'untyped_rejection']) expect(text).toContain(term)
  for (const flag of ['--steer', '--all', 'peerRpcCode']) expect(cli('--help').output).toContain(flag)
  expect(cli('--steer', '--all').code).toBe(2)
  expect(cli('--disable').output).toBe('enabled=false source=default_off')
})
