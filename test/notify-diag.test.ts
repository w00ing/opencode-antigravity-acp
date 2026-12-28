import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import type { LanguageModelV3Prompt } from '@ai-sdk/provider'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import * as d from '../src/notify-diag.js'
import { getDiagStatus } from '../src/diag-store.js'
import { runNotifyDiagCli } from '../src/notify-diag-cli.js'
import { GuidanceError } from '../src/harness-persona.js'

let root: string, dir: string, log: string, archive: string, flag: string, env: NodeJS.ProcessEnv
beforeEach(() => {
  root = fs.mkdtempSync(join(process.cwd(), '.notify-test-'))
  dir = join(root, 'diag')
  log = join(dir, 'events.jsonl')
  archive = join(dir, 'events.1.jsonl')
  flag = join(dir, 'enabled')
  env = { HOME: root, [d.NOTIFY_DIAG_DIR_ENV]: dir }
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

const lines = [
  'The user is away from their computer. The agent in this conversation just',
  'finished its work.',
  'Write the iOS push notification they will see on their lock screen.',
  'Reply with only a JSON object and nothing else, no code fence:',
  '{"notify": true, "title": "...", "body": "..."}',
  '- title: at most 36 characters. Name the task or its outcome. No trailing period.',
  '- body: at most 120 characters. Say what happened and anything the user must do next.',
  '- Do not call any tools and do not take any actions.',
]
const user = (parts = lines): LanguageModelV3Prompt[number] => ({ role: 'user', content: parts.map(text => ({ type: 'text', text })) })
const detected = { triggerStatus: 'succeeded', decideMode: true, titleLimit: 36, bodyLimit: 120 } as const
const secret = 'PRIVATE-CONTENT'
test('only final meaningful user row, exact template, no error capture', () => {
  const detect = d.detectMobileNotificationPrompt
  expect(detect([user(), { role: 'system', content: 'x' }, { role: 'assistant', content: [], providerOptions: { 'antigravity-acp': { localStatus: true } } }])).toEqual(detected)
  for (const [status, triggerStatus] of [['stopped because of an error.', 'failed'], ['was stopped before it finished.', 'interrupted']]) {
    const text = lines.join('\n').replace(lines[1], `${status} The error was: ${secret}\n${secret}`).replace(lines[4], '{"title": "...", "body": "..."}')
    expect(detect([user([text])])).toEqual({ ...detected, triggerStatus, decideMode: false })
  }
  for (const i of lines.keys()) expect(detect([user(lines.with(i, 'invalid'))])).toBeUndefined()
  for (const last of [user([]), user(['generate']), { role: 'assistant', content: [] }, { role: 'user', content: [{ type: 'text', text: lines.join('\n') }, { type: 'file' }] }]) {
    expect(detect([user(), last as LanguageModelV3Prompt[number]])).toBeUndefined()
  }
  expect(detect([user([lines.join('\n').replace('36', '0').replace('120', '999')])])).toMatchObject({ titleLimit: 1, bodyLimit: 300 })
})
test('first/last braces, clipping, whitespace, notify false priority', () => {
  for (const [text, replyFormat, hadSurroundingText] of [
    ['', 'no_json_object', false], ['}{', 'no_json_object', false], ['{}{}', 'invalid_json', false], [' {x}', 'invalid_json', true],
    ['{"notify":false}', 'notify_false', false], ['{"title":1,"body":"a"}', 'missing_fields', false], ['{}', 'missing_fields', false],
    ['{"title":"  ","body":"a"}', 'empty_fields', false], ['{"title":"a","body":"\\n"}', 'empty_fields', false],
    ['```{"title":"😀😀😀","body":"a b c d"}```', 'valid_notification', true], ['{"title":"a","body":"b"}', 'valid_notification', false],
  ] as const) expect(d.classifyMobileNotificationReply(text, { title: 1, body: 3 })).toEqual({ replyFormat, hadSurroundingText })
})
test('salted hash and safe state paths', () => {
  for (const id of [undefined, '', '  ']) expect(d.hashSessionId(id)).toBe('none')
  expect(d.hashSessionId(secret)).toBe(createHash('sha256').update('antigravity-acp:notify-diag:v1:' + secret).digest('hex').slice(0, 12))
  expect(d.resolveNotifyDiagDir({ XDG_STATE_HOME: root })).toBe(join(root, 'opencode/antigravity-acp-notify-diag'))
  for (const bad of ['relative', `${root}/../x`, `${root}\\..\\x`, `${root}\0`]) {
    const invalid = { ...env, [d.NOTIFY_DIAG_DIR_ENV]: bad, [d.NOTIFY_DIAG_ENV]: '1' }
    expect(d.resolveNotifyDiagDir(invalid)).toBeUndefined()
    expect(d.isNotifyDiagEnabled(invalid)).toBeFalse()
    expect(d.writeNotifyDiagEvent(start, { env: invalid })).toBeFalse()
    expect(d.resolveNotifyDiagDir({ HOME: root, XDG_STATE_HOME: bad })).toBe(join(root, '.local/state/opencode/antigravity-acp-notify-diag'))
  }
})
const start: d.NotifyDiagStartEvent = {
  v: 1, event: 'start', ts: '2026-01-01T00:00:00.000Z', attemptId: 'abc12345', sessionHash: 'none',
  triggerStatus: 'failed', decideMode: true, plannedMode: 'fork', fallbackReason: 'none', stageMismatchReason: 'none', promptRows: 2,
}
const write = (event: d.NotifyDiagEvent = start) => d.writeNotifyDiagEvent(event, { env, maxBytes: 1 })
test('owner-only flag and env precedence', () => {
  expect(d.getNotifyDiagStatus(env)).toEqual({ enabled: false, source: 'default_off', dir, flagFile: flag, logFile: log })
  expect(fs.existsSync(dir)).toBeFalse()
  expect(d.setNotifyDiagFlagFile(true, env).ok).toBeTrue()
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  expect(fs.statSync(flag).mode & 0o777).toBe(0o600)
  expect(fs.readFileSync(flag, 'utf8')).toBe('1\n')
  expect(d.getNotifyDiagStatus(env).source).toBe('flag_file')
  expect(d.getNotifyDiagStatus({ ...env, [d.NOTIFY_DIAG_ENV]: '0' })).toMatchObject({ enabled: false, source: 'env_off' })
  fs.chmodSync(flag, 0o644)
  expect(d.isNotifyDiagEnabled(env)).toBeFalse()
  expect(d.setNotifyDiagFlagFile(true, env).ok).toBeFalse()
  expect(d.setNotifyDiagFlagFile(false, env).ok).toBeTrue()
  expect(d.setNotifyDiagFlagFile(false, env).ok).toBeTrue()
  expect(d.getNotifyDiagStatus({ ...env, [d.NOTIFY_DIAG_ENV]: '1' })).toMatchObject({ enabled: true, source: 'env_on' })
})
test('reject symlinked leaf, default parent and public directory', () => {
  fs.symlinkSync(root, dir)
  fs.symlinkSync(root, join(root, 'opencode'))
  for (const e of [env, { XDG_STATE_HOME: root }]) {
    expect(d.setNotifyDiagFlagFile(true, e).ok).toBeFalse()
    expect(d.writeNotifyDiagEvent(start, { env: e })).toBeFalse()
    expect(d.isNotifyDiagEnabled(e)).toBeFalse()
  }
  fs.unlinkSync(dir)
  fs.mkdirSync(dir, 0o755)
  fs.chmodSync(dir, 0o755)
  expect(write()).toBeFalse()
})
test('reject unsafe files for flag, logs, rotation and reading', () => {
  fs.mkdirSync(dir, 0o700)
  const target = join(root, 'target')
  fs.writeFileSync(target, JSON.stringify(start), { mode: 0o600 })
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    for (const file of [flag, log, archive]) link(target, file)
    expect(d.isNotifyDiagEnabled(env)).toBeFalse()
    expect(d.setNotifyDiagFlagFile(true, env).ok).toBeFalse()
    if (link === fs.symlinkSync) expect(d.setNotifyDiagFlagFile(false, env)).toMatchObject({ ok: false, reason: 'unsafe_flag_path' })
    expect(write()).toBeFalse()
    expect(d.readNotifyDiagEvents({ env }).events).toEqual([])
    fs.unlinkSync(log)
    fs.writeFileSync(log, 'x'.repeat(1024), { mode: 0o600 })
    expect(write()).toBeFalse()
    for (const file of [flag, log, archive]) fs.unlinkSync(file)
  }
  expect(fs.readFileSync(target, 'utf8')).toBe(JSON.stringify(start))
  fs.writeFileSync(log, JSON.stringify(start), { mode: 0o644 })
  fs.chmodSync(log, 0o644)
  expect(write()).toBeFalse()
  expect(d.readNotifyDiagEvents({ env }).events).toEqual([])
})
test('indirect symlink cannot cause recursive directory creation', () => {
  const target = join(root, 'target')
  fs.mkdirSync(target, 0o700)
  fs.symlinkSync(target, dir)
  env[d.NOTIFY_DIAG_DIR_ENV] = join(dir, 'sub', 'diag')
  expect(write()).toBeFalse()
  expect(d.setNotifyDiagFlagFile(true, env).ok).toBeFalse()
  expect(fs.readdirSync(target)).toEqual([])
})
test('corrupt notification report fields cannot print arbitrary data', () => {
  for (const invalid of [null, undefined, 1, false, secret, {}, NaN, -1]) {
    const report = d.buildNotifyDiagReport(invalid as never, { skippedMalformedLines: NaN })
    expect(report.skippedMalformedLines).toBe(0)
    expect(d.formatNotifyDiagReport(invalid as never, invalid as never)).not.toContain(secret)
    const corrupt = { ...report, countsByMode: invalid, countsByOutcome: null, recent: [null, invalid], totalAttempts: secret }
    expect(d.formatNotifyDiagReport(corrupt as never, { source: secret, enabled: true } as never)).not.toContain(secret)
  }
})
test('strict validation, single bounded archive, malformed lines counted', () => {
  for (const patch of [{ ts: secret }, { sessionHash: secret }, { v: 2 }, { attemptId: secret }, { triggerStatus: secret }, { plannedMode: secret }, { fallbackReason: secret }, { promptRows: -1 }, { decideMode: 1 }, { extra: secret }]) expect(write({ ...start, ...patch } as d.NotifyDiagEvent)).toBeFalse()
  for (let i = 0; i < 14; i++) expect(write({ ...start, promptRows: i })).toBeTrue()
  expect(fs.readdirSync(dir).sort()).toEqual(['events.1.jsonl', 'events.jsonl'])
  for (const file of [log, archive]) {
    expect(fs.statSync(file).size).toBeLessThanOrEqual(1024)
    expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  }
  fs.appendFileSync(log, `bad\n${JSON.stringify({ ...start, ts: secret })}\n`)
  const { events, skippedMalformedLines } = d.readNotifyDiagEvents({ env })
  expect(skippedMalformedLines).toBe(2)
  expect(events).toEqual(Array.from({ length: events.length }, (_, i) => ({ ...start, promptRows: 14 - events.length + i })))
  expect(d.readNotifyDiagEvents({ env, maxBytes: 10 }).events).toEqual([])
})
test('concurrent mkdir validates the winning directory before writing', () => {
  const mkdir = fs.mkdirSync
  for (const safe of [true, false]) {
    const spy = spyOn(fs, 'mkdirSync').mockImplementationOnce(((path: fs.PathLike) => {
      if (safe) mkdir(path, 0o700)
      else fs.symlinkSync(root, path)
      mkdir(path, 0o700)
    }) as typeof fs.mkdirSync)
    try { expect(write()).toBe(safe) } finally { spy.mockRestore() }
    fs.rmSync(dir, { recursive: true })
  }
})
test('rotation skips a busy lock and reclaims an expired private lock', () => {
  fs.mkdirSync(dir, 0o700)
  const lock = `${log}.lock`, full = 'x'.repeat(1024)
  fs.writeFileSync(log, full, { mode: 0o600 })
  fs.writeFileSync(lock, '', { mode: 0o600 })
  expect(write()).toBeFalse()
  expect(fs.existsSync(archive)).toBeFalse()
  fs.utimesSync(lock, 0, 0)
  expect(write()).toBeTrue()
  expect(fs.readFileSync(archive, 'utf8')).toBe(full)
  expect(fs.existsSync(lock)).toBeFalse()
})
test('rotation retries a missing or replaced log without overwriting the full archive', () => {
  fs.mkdirSync(dir, 0o700)
  const open = fs.openSync, full = 'x'.repeat(1024)
  for (const replaced of [false, true]) {
    fs.writeFileSync(log, full, { mode: 0o600 })
    const spy = spyOn(fs, 'openSync').mockImplementation((path, flags, mode) => {
      if (path === `${log}.lock`) {
        fs.renameSync(log, archive)
        if (replaced) fs.writeFileSync(log, 'first\n', { mode: 0o600 })
      }
      return open(path, flags, mode)
    })
    try { expect(write()).toBeTrue() } finally { spy.mockRestore() }
    expect(fs.readFileSync(archive, 'utf8')).toBe(full)
    expect(fs.readFileSync(log, 'utf8')).toBe(`${replaced ? 'first\n' : ''}${JSON.stringify(start)}\n`)
    expect(fs.existsSync(`${log}.lock`)).toBeFalse()
  }
})
test('structured classification never infers from text', () => {
  expect(d.classifyNotifyAbortReason(new Error('TimeoutError'))).toBe('aborted')
  for (const reason of [{ name: 'TimeoutError' }, { acpTimeout: 1 }]) expect(d.classifyNotifyAbortReason(reason)).toBe('abort_timeout')
  for (const [err, status, failureReason, httpStatus] of [
    [{ acpCode: 429, acpData: { status: 'PERMISSION_DENIED' } }, undefined, 'permission_403', 403],
    [{ acpData: { status: 'RESOURCE_EXHAUSTED' } }, undefined, 'quota_429', 429],
    [null, 429, 'quota_429', 429], [{ acpCode: 429 }, undefined, 'quota_429', 429], [{ acpData: { code: 429 } }, undefined, 'quota_429', 429],
    [null, 403, 'permission_403', 403], [{ acpCode: 403 }, undefined, 'permission_403', 403], [{ acpData: { code: 403 } }, undefined, 'permission_403', 403], [{ acpData: { status: 'PERMISSION_DENIED' } }, undefined, 'permission_403', 403],
    [{ acpTimeout: true }, undefined, 'acp_timeout', 503], [{ name: 'AcpProtocolError' }, undefined, 'protocol_error', 502], [{ name: 'AcpTransportClosedError' }, undefined, 'transport_closed', 502],
    [{ name: 'AgyNotFoundError' }, undefined, 'cli_not_found', 503], [{ code: 'ENOENT' }, undefined, 'cli_not_found', 503], [new GuidanceError(), undefined, 'preflight_error', 422], [new class AcpPreflightError {}, undefined, 'preflight_error', 422],
    [new Error('403 timeout'), 500, 'auxiliary_error', null], [undefined, 502, 'auxiliary_error', 502],
  ] as const) expect(d.classifyNotifyFailure(err, status)).toEqual({ failureReason, httpStatus })
})
test('unreadable environment, prompt, error and clocks never interrupt the caller', () => {
  const fail = (): never => { throw new Error(secret) }
  const unreadable = new Proxy(env, { get: fail })
  expect(getDiagStatus(unreadable)).toEqual({
    dir: undefined, flagFile: undefined, logFile: undefined, steerLogFile: undefined, enabled: false, source: 'default_off',
  })
  expect(d.detectMobileNotificationPrompt([new Proxy(user(), { get: fail })])).toBeUndefined()
  expect(d.classifyNotifyAbortReason(unreadable)).toBe('aborted')
  expect(d.classifyNotifyFailure(unreadable)).toEqual({ failureReason: 'auxiliary_error', httpStatus: null })
  const input = { detected, promptRows: 1, plannedMode: 'fork', fallbackReason: 'none' } as const
  let calls = 0
  for (const options of [
    { monotonicNow: fail }, { monotonicNow: () => calls++ ? fail() : 0 },
    { now: fail }, { now: () => NaN }, { env: unreadable },
  ]) {
    const t = d.createNotifyAttemptTracker(input, { env, ...options })
    t.recordStart(); t.setStage('fork_init'); t.noteForkAttemptStart(); t.noteForkFallback('fork_setup_failed')
    t.notePromptStart('replay', 1); t.noteInvalidActivity('invalid_tool_activity'); t.finishFailure(unreadable)
    t.finishSuccess(''); t.finishIncomplete(undefined, true); t.finishAborted(unreadable); t.finishConsumerCancelled()
  }
})
let tick = 0
function tracker() {
  tick = 0
  return d.createNotifyAttemptTracker({ detected, sessionID: secret, promptRows: 4, plannedMode: 'fork', fallbackReason: 'none' }, { env, monotonicNow: () => tick, now: () => 0 })
}
const events = () => d.readNotifyDiagEvents({ env }).events
const last = () => events().at(-1) as d.NotifyDiagFinishEvent
test('one start/finish, fallback clears invalid activity, timing, privacy', () => {
  const t = tracker()
  t.recordStart(); t.recordStart(); t.setStage('preflight')
  tick = 3; t.noteForkAttemptStart(); t.setStage('fork_init'); t.noteInvalidActivity('invalid_tool_activity')
  tick = 10; t.noteForkFallback('fork_setup_failed'); t.setStage('replay_prompt')
  tick = 15; t.notePromptStart('replay', 3)
  const answer = ` {"title":"${secret}","body":"abc"}`
  tick = 42; t.finishSuccess(answer); t.finishConsumerCancelled()
  expect(events()).toHaveLength(2)
  expect(events()[0]).toEqual({ ...start, attemptId: expect.stringMatching(/^[0-9a-f]{8}$/), ts: new Date(0).toISOString(), sessionHash: d.hashSessionId(secret), promptRows: 4, triggerStatus: 'succeeded' })
  expect(last()).toMatchObject({ attemptId: events()[0].attemptId, mode: 'replay', stage: 'completed', outcome: 'generated', failureReason: 'none', inferredReason: 'none', fallbackReason: 'fork_setup_failed', forkAttempted: true, forkSetupMs: 7, promptMs: 27, elapsedMs: 42, chunkCount: 3, replyChars: answer.length, replyFormat: 'valid_notification', hadSurroundingText: true, httpStatus: null })
  for (const field of Object.keys(last())) expect(write({ ...last(), [field]: secret })).toBeFalse()
  expect(fs.readFileSync(log, 'utf8')).not.toContain(secret)
})
test('incomplete reason precedence and fallback reset', () => {
  for (const [stop, empty, reason] of [['max_tokens', true, 'stop_max_tokens'], ['max_turn_requests', false, 'stop_max_turn_requests'], ['refusal', true, 'stop_refusal'], ['cancelled', true, 'stop_cancelled'], [secret, false, 'stop_other'], ['end_turn', true, 'empty_reply'], [undefined, false, 'auxiliary_error']] as const) {
    const t = tracker(); t.noteForkAttemptStart(); t.notePromptStart('fork', 4); t.noteInvalidActivity('invalid_config_change'); t.noteForkFallback('fork_setup_invalid'); t.finishIncomplete(stop, empty)
    expect(last()).toMatchObject({ mode: 'replay', promptMs: null, outcome: 'failed', failureReason: reason, httpStatus: 422, inferredReason: 'none', replyFormat: 'not_applicable' })
  }
  for (const reason of ['invalid_tool_activity', 'invalid_config_change'] as const) {
    const t = tracker(); t.noteInvalidActivity(reason); t.finishIncomplete('refusal', true)
    expect(last().failureReason).toBe(reason)
  }
})
test('failure and cancellation timing distinguish evidence and suspicion', () => {
  const t = tracker(); t.setStage('fork_session'); t.finishFailure({ acpTimeout: true })
  expect(last()).toMatchObject({ mode: 'fork', forkAttempted: false, stage: 'fork_session', failureReason: 'acp_timeout', inferredReason: 'verified_timeout', httpStatus: 503 })
  const r = tracker(); r.setStage('replay_workspace'); r.finishFailure({ acpCode: 403 }, 500, 'worker_stopped')
  expect(last()).toMatchObject({ mode: 'replay', failureReason: 'worker_stopped', inferredReason: 'none', httpStatus: null })
  tracker().finishAborted({ name: 'TimeoutError' })
  expect(last()).toMatchObject({ mode: 'none', stage: 'pre_start', failureReason: 'abort_timeout', inferredReason: 'verified_timeout' })
  for (const elapsed of [27999, 28000]) for (const outcome of ['consumer_cancelled', 'aborted']) {
    const a = tracker(); tick = elapsed
    if (outcome === 'aborted') a.finishAborted(secret)
    else a.finishConsumerCancelled()
    expect(last()).toMatchObject({ outcome, failureReason: outcome, inferredReason: elapsed === 28000 ? 'suspected_consumer_timeout' : 'none', httpStatus: null, replyFormat: 'not_applicable' })
  }
})
function runCli(...args: string[]) {
  const output: string[] = []
  const original = console.log
  console.log = line => { output.push(line) }
  try { return { code: runNotifyDiagCli(args, env), output: output.join('\n') } } finally { console.log = original }
}
const cli = (...args: string[]) => runCli(...args).output
const mismatch = { detected, plannedMode: 'replay', promptRows: 2, fallbackReason: 'stage_mismatch' } as const
test('allowlisted stage mismatch categories round-trip and count once per attempt', () => {
  const reasons = ['none', 'missing_token', 'sentinel', 'evicted_token', 'kind_or_agent', 'row_count', 'final_role', 'row_fingerprint'] as const
  for (const stageMismatchReason of reasons) {
    const t = d.createNotifyAttemptTracker({ ...mismatch, stageMismatchReason }, { env })
    t.recordStart()
    t.noteForkFallback('stage_mismatch')
    t.finishSuccess('{"notify":false}')
  }
  const { events, skippedMalformedLines } = d.readNotifyDiagEvents({ env })
  expect(skippedMalformedLines).toBe(0)
  expect(events.map(e => [e.event, e.stageMismatchReason])).toEqual(reasons.flatMap(r => [['start', r], ['finish', r]]))
  expect(fs.readFileSync(log, 'utf8').match(/"stageMismatchReason":/g)).toHaveLength(2 * reasons.length)
  const report = d.buildNotifyDiagReport(events)
  expect(report.countsByStageMismatchReason).toEqual(Object.fromEntries(reasons.map(r => [r, 1])))
  const text = d.formatNotifyDiagReport(report, d.getNotifyDiagStatus(env))
  expect(text).toContain(`스테이지 불일치 사유: ${reasons.map(r => `${r}=1`).join(' ')}`)
  expect(text).toContain('fallbackReason stageMismatchReason stage outcome')
  for (const reason of reasons) expect(text).toContain(`stage_mismatch ${reason} completed generated`)
})
test('irrelevant, missing, invalid and superseded tracker subreasons become none', () => {
  for (const input of [mismatch, { ...mismatch, stageMismatchReason: secret as never },
    { ...mismatch, fallbackReason: 'history_mismatch', stageMismatchReason: 'row_count' } as const]) {
    const t = d.createNotifyAttemptTracker(input, { env })
    t.recordStart(); t.finishAborted(null)
  }
  expect(events().map(e => e.stageMismatchReason)).toEqual(Array(6).fill('none'))
  const t = d.createNotifyAttemptTracker({ ...mismatch, stageMismatchReason: 'final_role' }, { env })
  t.recordStart(); t.noteForkFallback('fork_setup_failed'); t.finishAborted(null)
  expect(events().slice(-2).map(e => e.stageMismatchReason)).toEqual(['final_role', 'none'])
  expect(fs.readFileSync(log, 'utf8')).not.toContain(secret)
})
test('legacy v1 starts and finishes without a subreason normalize to none', () => {
  const t = d.createNotifyAttemptTracker({ ...mismatch, stageMismatchReason: 'sentinel' }, { env })
  t.recordStart(); t.finishAborted(null)
  const legacy = events().map(({ stageMismatchReason: _, ...event }) => event)
  expect(legacy).toHaveLength(2)
  fs.writeFileSync(log, legacy.map(event => JSON.stringify(event)).join('\n') + '\n')
  const result = d.readNotifyDiagEvents({ env })
  expect(result.skippedMalformedLines).toBe(0)
  expect(result.events).toEqual(legacy.map(event => ({ ...event, stageMismatchReason: 'none' })))
  expect(d.buildNotifyDiagReport(result.events).countsByStageMismatchReason).toEqual({ none: 1 })
})
test('invalid own subreasons cannot enter logs, counts or formatted rows', () => {
  tracker().finishAborted(null)
  const original = fs.readFileSync(log, 'utf8')
  const report = d.buildNotifyDiagReport([start])
  const malformed: string[] = []
  for (const event of [start, last()]) {
    for (const stageMismatchReason of [secret, '/Users/private/file', 'ses_private123', undefined, null, 987654321]) {
      const bad = { ...event, fallbackReason: 'stage_mismatch', stageMismatchReason }
      expect(write(bad as never)).toBeFalse()
      expect(d.buildNotifyDiagReport([bad as never])).toMatchObject({ totalAttempts: 0, skippedMalformedLines: 1 })
      // JSON.stringify omits undefined, which would accidentally create a valid legacy record.
      malformed.push(stageMismatchReason === undefined
        ? JSON.stringify(event).replace('"stageMismatchReason":"none"', '"stageMismatchReason":undefined')
        : JSON.stringify(bad))
      const tampered = {
        ...report, recent: [{ ...report.recent[0], stageMismatchReason }],
        countsByStageMismatchReason: { [String(stageMismatchReason)]: 1 },
      }
      const text = d.formatNotifyDiagReport(tampered as never, d.getNotifyDiagStatus(env))
      expect(text).not.toContain(start.attemptId)
      expect(text).not.toContain(String(stageMismatchReason))
    }
  }
  expect(fs.readFileSync(log, 'utf8')).toBe(original)
  fs.appendFileSync(log, malformed.join('\n') + '\n')
  const result = d.readNotifyDiagEvents({ env })
  expect(result.skippedMalformedLines).toBe(malformed.length)
  expect(result.events).toHaveLength(1)
})
test('pending is report-only and distinct from a recorded pre-start abort', () => {
  const t = tracker()
  t.recordStart()
  expect(JSON.parse(cli('--json')).report.recent[0]).toMatchObject({ stage: 'pending', outcome: 'started' })
  expect(cli()).toContain(' pending started ')
  expect(cli()).not.toContain('pre_start')
  t.finishAborted(null)
  expect(JSON.parse(cli('--json')).report.recent[0]).toMatchObject({ stage: 'pre_start', outcome: 'aborted' })
  expect(cli()).toContain(' pre_start aborted ')
  const invalid = { ...last(), stage: 'pending' }
  expect(write(invalid as never)).toBeFalse()
  fs.appendFileSync(log, JSON.stringify(invalid) + '\n')
  expect(d.readNotifyDiagEvents({ env }).skippedMalformedLines).toBe(1)
  for (const term of ['stageMismatchReason', 'stage: pending', 'pre_start']) expect(cli('--help')).toContain(term)
})
test('CLI validates limits, prioritizes help and reports status and toggle results as JSON', () => {
  for (const value of ['', '   ', '0', '-1', '1.2', '1e2']) expect(runCli('--limit', value).code).toBe(2)
  for (const help of ['--help', '-h']) expect(runCli('--steer', '--all', help)).toEqual({ code: 0, output: cli('--help') })
  const off = { enabled: false, source: 'default_off', ok: true }
  expect(JSON.parse(cli('--status', '--json'))).toEqual(off)
  expect(JSON.parse(cli('--enable', '--json'))).toEqual({ enabled: true, source: 'flag_file', ok: true })
  expect(JSON.parse(cli('--disable', '--json'))).toEqual(off)
  env[d.NOTIFY_DIAG_DIR_ENV] = 'relative'
  const unsafe = runCli('--enable', '--json')
  expect(unsafe.code).toBe(1)
  expect(JSON.parse(unsafe.output)).toEqual({ ...off, ok: false })
})
test('pairing, counts over all attempts, newest first, no paths or user text in reports', () => {
  expect(cli('--status')).toBe('enabled=false source=default_off')
  expect(cli('--enable')).toBe('enabled=true source=flag_file')
  const a = tracker(); a.recordStart(); a.notePromptStart('fork', 1); a.finishSuccess('{"notify":false}')
  tracker().recordStart()
  const report = d.buildNotifyDiagReport(events(), { limit: 0, skippedMalformedLines: 2 })
  expect(report).toMatchObject({ totalAttempts: 2, skippedMalformedLines: 2, countsByOutcome: { generated: 1, started: 1 }, countsByMode: { fork: 2 }, countsByReplyFormat: { notify_false: 1 }, countsByFailureReason: { none: 2 }, countsByInferredReason: { none: 2 }, countsByFallbackReason: { none: 2 } })
  expect(report.recent).toHaveLength(1)
  expect(report.recent[0]).toMatchObject({ outcome: 'started', stage: 'pending', stageMismatchReason: 'none' })
  expect(report.countsByStageMismatchReason).toEqual({ none: 2 })
  const many = Array.from({ length: 205 }, (_, i) => ({ ...start, attemptId: i.toString(16).padStart(8, '0') }))
  expect(d.buildNotifyDiagReport(many).recent).toHaveLength(20)
  expect(d.buildNotifyDiagReport(many, { limit: 300 }).recent).toHaveLength(200)
  const json = cli('--json', '--limit', '1')
  expect(JSON.parse(json)).toEqual({ status: { enabled: true, source: 'flag_file' }, report: { ...report, skippedMalformedLines: 0 } })
  const text = cli()
  const tampered = { ...report, countsByMode: { [secret]: 2 }, recent: [{ ...report.recent[0], sessionHash: secret }] }
  expect(d.formatNotifyDiagReport(tampered, d.getNotifyDiagStatus(env))).not.toContain(secret)
  for (const term of ['generated/valid_notification', 'delivery', 'consumer_cancelled', 'suspected_consumer_timeout', '30초', 'chunks', 'forkSetupMs', 'promptMs', 'elapsedMs']) expect(text).toContain(term)
  for (const term of [root, secret, '/Users/']) expect(text + json).not.toContain(term)
  expect(cli('--disable')).toBe('enabled=false source=default_off')
  expect(cli('-h')).toBe(cli('--help'))
  for (const term of ['~/.local/state/opencode/antigravity-acp-notify-diag/', 'ANTIGRAVITY_ACP_NOTIFY_DIAG=1', '--limit', '--enable', '--disable', '--status', '--json']) expect(cli('-h')).toContain(term)
})
