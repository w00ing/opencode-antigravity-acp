import { expect, mock, test } from "bun:test"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect } from "effect"
import {
  AcpProtocolError,
  AcpTransportClosedError,
  type AcpContentBlock,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import { markConfigReceipt } from "../src/acp-config.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../src/session-bridge.js"

const sid = "ses-liveness"
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

// All I/O is fake. Give queued reactions a turn, but never hang on an orphaned reader.
function promptly<T>(promise: PromiseLike<T>) {
  return Promise.race([promise, tick().then(() => { throw new Error("Still pending after a turn of the event loop") })])
}

async function closed(stream: ReadableStream<Part>, whilePending?: (parts: Part[]) => void) {
  const reader = stream.getReader()
  const parts: Part[] = []
  async function drain() {
    while (true) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  }
  try {
    const draining = drain()
    if (whilePending) {
      expect(await Promise.race([draining.then(() => "closed"), tick().then(() => "pending")])).toBe("pending")
      whilePending(parts)
    }
    return await promptly(draining)
  } finally {
    await reader.cancel()
  }
}

function fixture() {
  resetSharedCatalogForTests()
  const directory = "/repo"
  const store = new Map<string, unknown>()
  const assert = mock(async () => {})
  let storageHold: { key: string; entered: () => void; wait: Promise<void> } | undefined
  const ctx = {
    options: { promptTimeoutMs: undefined as unknown },
    permission: { assert: () => Effect.promise(() => assert()) },
    session: { get: () => Effect.succeed({ location: { directory } }) },
    storage: {
      get: (key: string) => {
        const hold = storageHold?.key === key ? storageHold : undefined
        if (!hold) return Effect.succeed(store.get(key))
        hold.entered()
        return Effect.promise(async () => {
          await hold.wait
          return store.get(key)
        })
      },
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => void store.delete(key)),
    },
  }
  const gate = Promise.withResolvers<void>()
  const initialize = mock(async () => {})
  const newSession = mock(async () => ({ sessionId: "acp" }))
  const readPreamble = mock((): string | undefined => undefined)
  const setMode = mock(async (): Promise<unknown> => ({}))
  const setModel = mock(async (): Promise<unknown> => ({}))
  const cancel = mock(async (_sessionId: string) => true)
  const prompts: { sessionId: string; blocks: readonly AcpContentBlock[] }[] = []
  function fake({ onUpdate, onExit, onPermissionRequest, onElicitation }: AcpProcessOptions) {
    const reply = Promise.withResolvers<AcpPromptResult>()
    const proc = {
      isClosed: false, reply, setModel, cancel,
      notifyCancel: mock(async (_sessionId: string) => {}),
      killImmediate: mock((): void => { proc.isClosed = true }),
      permission: onPermissionRequest!, elicit: onElicitation!,
      supportsHttpMcp: true, supportsResume: true, supportsClose: true,
      async initialize() {
        await initialize()
        return {
          protocolVersion: 1,
          agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } },
        }
      },
      authenticate: async () => ({}),
      newSession: () => newSession(), resumeSession: mock(async (_request: { sessionId: string }) => ({})),
      setMode, setConfigOption: mock(async (_sid: string, _key: string, _value: string): Promise<unknown> => undefined),
      closeSession: async () => {},
      prompt(sessionId: string, blocks: readonly AcpContentBlock[], options?: { onWrite?: (written: Promise<void>) => void }) {
        prompts.push({ sessionId, blocks })
        options?.onWrite?.(Promise.resolve())
        return reply.promise
      },
      async dispose() { this.isClosed = true },
      send: (update: AcpSessionUpdate, id = "acp") => onUpdate!(id, update),
      reject() { this.isClosed = true; reply.reject(new AcpTransportClosedError("stdout_end")) },
      exit() { this.isClosed = true; onExit!(1, null, "synthetic stderr") },
    }
    return proc
  }
  const procs: ReturnType<typeof fake>[] = []
  const changed = mock((_sessionID: string) => {})
  const bridge = new SessionBridgeManager(ctx as any, directory, changed, {
    discoverModels: async () => [], readPreamble,
    createProc(options) {
      const proc = fake(options)
      procs.push(proc)
      return proc as any
    },
  })
  bridge.mcpRelay.start = bridge.mcpRelay.stop = async () => {}
  bridge.mcpRelay.urlForSession = () => "mock:relay"
  bridge.mcpRelay.authHeaders = () => []
  const lm = bridge.createLanguageModel("gemini-4-neon")
  async function warm() {
    await bridge.warmSession(sid)
    await tick()
    expect(bridge.getState(sid)).toMatchObject({ starting: false, connected: true, acpSessionId: "acp" })
    return procs[0]
  }
  async function open({ abortSignal, toolCallId, followUp, answer, model = "gemini-4-neon" }: {
    abortSignal?: AbortSignal; toolCallId?: string; followUp?: string; answer?: string; model?: string
  } = {}) {
    const prompt: LanguageModelV3CallOptions["prompt"] = [{ role: "user", content: [{ type: "text", text: "Check" }] }]
    if (followUp) prompt.push(
      { role: "assistant", content: [{ type: "text", text: "Prior ACP answer" }],
        providerOptions: { "antigravity-acp": { acp: true } } },
      { role: "user", content: [{ type: "text", text: followUp }] },
    )
    if (toolCallId) prompt.push({ role: "tool", content: [{
      type: "tool-result", toolCallId, toolName: answer ? "question" : "execute", output: { type: "text", value: answer ?? "done" },
    }] })
    const use = model === "gemini-4-neon" ? lm : bridge.createLanguageModel(model)
    return (await use.doStream({ prompt, headers: { "x-opencode-session-id": sid }, abortSignal })).stream
  }
  function holdStorageGet(key: string) {
    const entered = Promise.withResolvers<void>()
    const wait = Promise.withResolvers<void>()
    storageHold = { key, entered: () => entered.resolve(), wait: wait.promise }
    return {
      entered: entered.promise,
      release() {
        if (storageHold?.wait === wait.promise) storageHold = undefined
        wait.resolve()
      },
    }
  }
  let disposing: Promise<void> | undefined
  const unload = () => disposing ??= bridge.disposeAll()
  return {
    bridge, procs, open, warm, gate, initialize, newSession, readPreamble, setMode, setModel, cancel, prompts,
    store, storage: ctx.storage, unload, options: ctx.options, assert, changed, holdStorageGet,
  }
}

async function withBridge(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture()
  const keys = ["ANTIGRAVITY_ACP_DEBUG_TOOLS", "ANTIGRAVITY_ACP_NATIVE_TOOLS", "AGY_PROMPT_TIMEOUT_MS"]
  const previous = keys.map((key) => process.env[key])
  for (const key of keys) delete process.env[key]
  try {
    await run(f)
  } finally {
    for (const [index, key] of keys.entries()) {
      const value = previous[index]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    f.gate.resolve()
    for (const proc of f.procs) proc.reply.resolve({ stopReason: "end_turn" })
    await promptly(f.unload())
  }
}

const native = {
  sessionUpdate: "tool_call", toolCallId: "n", name: "run_command", status: "in_progress",
  rawInput: { CommandLine: "SYNTHETIC_ONLY" },
}
const bash = { toolCallId: "n", toolName: "bash" }
const text = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const local = { providerMetadata: { "antigravity-acp": { localStatus: true } } }

function expectStop(parts: Part[], raw: string, isLocal = true) {
  expect(parts.filter((p) => p.type === "error" || p.type === "finish")).toHaveLength(1)
  expect(parts.at(-1)).toMatchObject({
    type: "finish", finishReason: { unified: "stop", raw }, ...(isLocal ? local : {}),
  })
}

function expectInterrupted(parts: Part[], raw: string, block: "text" | "reasoning") {
  expectStop(parts, raw)
  expect(parts.find((p) => p.type === "tool-call")).toMatchObject({ ...bash, providerExecuted: true })
  const chunk = parts.find((p) => p.type === "text-delta" || p.type === "reasoning-delta")
  expect(chunk).toMatchObject({ type: `${block}-delta`, delta: "partial" })
  const ends = parts.filter((p) => p.type === "text-end" || p.type === "reasoning-end" || p.type === "tool-result")
  expect(ends).toHaveLength(3)
  expect(ends[0]).toMatchObject({ type: `${block}-end`, id: chunk!.id })
  expect(ends[1]).toMatchObject({
    type: "tool-result", ...bash, result: { status: "unknown" }, isError: true,
  })
  expect(ends[2]).toMatchObject({ type: "text-end", ...local })
}

test.each(["resolve", "reject"])("setModel can %s after disposal without fallback or prompt", (outcome) =>
  withBridge(async (f) => {
    f.setModel.mockImplementation(() => f.gate.promise)
    const opening = f.open()
    await tick()
    expect(f.setModel).toHaveBeenCalledTimes(1)
    await promptly(f.unload())
    expect(f.procs[0].isClosed).toBe(true)
    if (outcome === "reject") f.gate.reject(new Error("setModel rejected after disposal"))
    else f.gate.resolve()
    const stream = await promptly(opening)
    expect(f.procs[0].setConfigOption).not.toHaveBeenCalled()
    expect(f.prompts).toHaveLength(0)
    expectStop(await closed(stream), "plugin_disposed")
  }))

test("unload closes active text and native work before spare disposal settles", () => withBridge(async (f) => {
  const stream = await f.open()
  f.procs[0].send(native)
  f.procs[0].send(text("partial"))
  await f.bridge.warmSession()
  await tick()
  const spare = f.procs[1]
  spare.dispose = async () => { spare.isClosed = true; await f.gate.promise }
  void f.unload()
  await tick()
  expect(spare.isClosed).toBe(true)
  expectInterrupted(await closed(stream), "plugin_unloaded", "text")
}))

test.each(["reject", "exit"] as const)("%s alone closes open blocks and unconfirmed native work once", (loss) =>
  withBridge(async (f) => {
    const stream = await f.open()
    const [proc] = f.procs
    proc.send(native)
    proc.send({ ...text("partial"), sessionUpdate: "agent_thought_chunk" })
    proc[loss]()
    const parts = await closed(stream)
    expectInterrupted(parts, "acp_transport_lost", "reasoning")
    expect(JSON.stringify(parts)).not.toContain("synthetic stderr")
    expect(f.bridge.getState(sid)).toMatchObject({ busy: false, connected: false })
    expect(f.prompts).toHaveLength(1)
  }))

test("text after run_command leaves the turn open for a late result and valid reply before exit", () => withBridge(async (f) => {
  const stream = await f.open()
  const [proc] = f.procs
  proc.send(native)
  proc.send(text("partial"))
  const parts = await closed(stream, (pending) => {
    expect(f.bridge.getState(sid).busy).toBe(true)
    expect(pending.find((p) => p.type === "tool-call")).toMatchObject({ ...bash, providerExecuted: true })
    expect(pending.at(-1)).toMatchObject({ type: "text-delta", delta: "partial" })
    expect(pending.some((p) => p.type === "tool-result")).toBe(false)
    proc.send({ sessionUpdate: "tool_call_update", toolCallId: "n", status: "completed", rawOutput: "late output" })
    proc.reply.resolve({ stopReason: "end_turn" })
    proc.exit()
  })
  const results = parts.filter((p) => p.type === "tool-result")
  expect(results).toHaveLength(1)
  expect(results[0]).toMatchObject({ ...bash, result: "late output", isError: false })
  expectStop(parts, "end_turn", false)
}))

test("loss after relay dispatch consumes the matching continuation without replay", () => withBridge(async (f) => {
  const stream = await f.open()
  const bridge = f.bridge as any
  const session = bridge.sessions.get(sid)
  const relay = bridge.handleIncomingMcpCall(sid, "execute", {}, new AbortController().signal)
  bridge.tryFlushToolCalls(session, session.activeTurn)
  const first = await closed(stream)
  const call = first.find((p) => p.type === "tool-call")
  expect(call).toMatchObject({ toolName: "execute", providerExecuted: false })
  expect(first.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
  f.procs[0].reject()
  f.procs[0].exit()
  await tick()
  const continuation = await promptly(f.open({ toolCallId: call!.toolCallId }))
  expect(f.prompts).toHaveLength(1)
  const parts = await closed(continuation)
  expectStop(parts, "acp_transport_lost")
  expect(parts.some((p) => p.type === "tool-call")).toBe(false)
  await promptly(relay)
  expect(f.bridge.getState(sid).busy).toBe(false)
}))

test("stale abort, update and prompt rejection cannot disturb the replacement turn", () => withBridge(async (f) => {
  const abort = new AbortController()
  const first = await f.open({ abortSignal: abort.signal })
  const [old] = f.procs
  old.exit()
  await closed(first)
  const next = await promptly(f.open())
  abort.abort()
  old.send(text("stale"))
  old.reject()
  await tick()
  expect(f.cancel).not.toHaveBeenCalled()
  expect(old.notifyCancel).not.toHaveBeenCalled()
  expect(f.procs[1].notifyCancel).not.toHaveBeenCalled()
  expect(f.bridge.getState(sid)).toMatchObject({ connected: true, busy: true, lastError: null })
  f.procs[1].send(text("fresh"))
  f.procs[1].reply.resolve({ stopReason: "end_turn" })
  const parts = await closed(next)
  expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["fresh"])
  expectStop(parts, "end_turn", false)
}))

test("a closed proc's late exit cannot cancel its replacement during initialize", () => withBridge(async (f) => {
  const old = await f.warm()
  old.isClosed = true // transport closed, exit callback not delivered yet
  f.initialize.mockImplementationOnce(() => f.gate.promise)
  const opening = f.open()
  await tick()
  expect(f.initialize).toHaveBeenCalledTimes(2)
  expect(f.bridge.getState(sid).starting).toBe(true)
  old.exit()
  f.gate.resolve()
  const stream = await promptly(opening)
  expect(f.procs).toHaveLength(2)
  expect(f.prompts).toHaveLength(1)
  f.procs[1].send(text("replacement"))
  f.procs[1].reply.resolve({ stopReason: "end_turn" })
  const parts = await closed(stream)
  expect(parts.find((p) => p.type === "text-delta")).toMatchObject({ delta: "replacement" })
  expectStop(parts, "end_turn", false)
}))

async function expectHandoff(f: ReturnType<typeof fixture>, stream: ReadableStream<Part>, sessionId: string) {
  f.procs[0].reply.resolve({ stopReason: "end_turn" })
  expectStop(await closed(stream), "end_turn", false)
  expect(f.procs).toHaveLength(1)
  expect(f.bridge.getState(sid).acpSessionId).toBe(sessionId)
  expect(f.store.get(`antigravity-acp:session:${sid}`)).toBe(sessionId)
  expect(f.prompts).toEqual([{ sessionId, blocks: [
    { type: "text", text: expect.stringContaining("Prior ACP answer") },
    { type: "text", text: "winner" },
  ] }])
}

test("superseding a tools refresh shares one new session and hands history to the winner", () => withBridge(async (f) => {
  const proc = await f.warm()
  f.bridge.updateContextSnapshot(sid, {
    systemText: "", agent: "build", tools: { execute: { description: "Synthetic", input: {} } },
  })
  let refreshes = 0
  proc.newSession = async () => {
    const n = ++refreshes
    if (n === 1) await f.gate.promise
    return { sessionId: `refresh-${n}` }
  }
  const stale = f.open({ followUp: "superseded" })
  await tick()
  expect(refreshes).toBe(1)
  const winner = f.open({ followUp: "winner" })
  expectStop(await closed(await promptly(stale)), "superseded")
  await tick()
  f.gate.resolve()
  const stream = await promptly(winner)
  expect(refreshes).toBe(1)
  await expectHandoff(f, stream, "refresh-1")
}))

test("failed tools refresh invalidated by reset cannot retry on the next generation", () => guarded(async (f) => {
  const old = await f.warm()
  f.bridge.updateContextSnapshot(sid, {
    systemText: "", agent: "build", tools: { execute: { description: "Synthetic", input: {} } },
  })
  f.newSession.mockImplementationOnce(() => f.gate.promise.then(() => ({ sessionId: "unused" })))
  const opening = f.open()
  await tick()
  expect(f.newSession).toHaveBeenCalledTimes(2)
  const reset = f.bridge.resetSession(sid)
  f.gate.reject(new Error("refresh rejected after reset"))
  const [stream] = await promptly(Promise.all([opening, reset]))
  expect(f.procs).toHaveLength(1)
  expect(f.newSession).toHaveBeenCalledTimes(2)
  expect(old.resumeSession).not.toHaveBeenCalled()
  expect(f.prompts).toHaveLength(0)
  expectStop(await closed(stream), "acp_refresh_failed")
  expect(f.bridge.getState(sid)).toMatchObject({ connected: false, acpSessionId: null, lastError: null })
  expect(f.store.has(`antigravity-acp:session:${sid}`)).toBe(false)
}))

test.each(["acp_refresh_failed", "acp_transport_lost"])("failed tools refresh stops locally as %s until explicit resume", (raw) =>
  guarded(async (f, clock) => {
    const old = await f.warm()
    f.bridge.updateContextSnapshot(sid, {
      systemText: "", agent: "build", tools: { execute: { description: "Synthetic", input: {} } },
    })
    f.newSession.mockImplementationOnce(async () => {
      if (raw === "acp_transport_lost") throw new AcpTransportClosedError("stdout_end")
      throw new Error("SYNTHETIC_ONLY")
    })
    const parts = await closed(await promptly(f.open({ followUp: "USER_PAYLOAD" })))
    expectStop(parts, raw)
    expect(JSON.stringify(parts)).not.toMatch(/SYNTHETIC_ONLY|USER_PAYLOAD/)
    expect(f.procs).toHaveLength(1)
    expect(f.newSession).toHaveBeenCalledTimes(2) // warm + one refresh
    expect(old.resumeSession).not.toHaveBeenCalled()
    expect(f.prompts).toHaveLength(0)
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toBe("acp")
    clock.idle()

    const next = await promptly(f.open({ followUp: "winner" }))
    expect(f.procs[1].resumeSession.mock.calls.map(([r]) => r.sessionId)).toEqual(["acp"])
    expect(f.newSession).toHaveBeenCalledTimes(2)
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [
      { type: "text", text: expect.stringContaining("Prior ACP answer") }, { type: "text", text: "winner" },
    ] }])
  }))

test("abort after a fresh install preserves ACP history for the first real prompt", () => withBridge(async (f) => {
  const abort = new AbortController()
  f.setMode.mockImplementationOnce(() => f.gate.promise)
  const opening = f.open({ followUp: "aborted", abortSignal: abort.signal })
  await tick()
  expect(f.setMode).toHaveBeenCalledTimes(1)
  expect(f.bridge.getState(sid).acpSessionId).toBe("acp")
  abort.abort()
  await expect(promptly(opening)).rejects.toHaveProperty("name", "AbortError")
  f.gate.resolve()
  await tick()
  await expectHandoff(f, await promptly(f.open({ followUp: "winner" })), "acp")
}))

test("exit before first dispatch preserves preamble and history once on same-ID resume", () => withBridge(async (f) => {
  f.readPreamble.mockReturnValue("Synthetic preamble")
  f.setModel.mockImplementationOnce(() => f.gate.promise)
  const opening = f.open({ followUp: "never dispatched" })
  await tick()
  expect(f.setModel).toHaveBeenCalledTimes(1)
  expect(f.store.get(`antigravity-acp:session:${sid}`)).toBe("acp")
  f.procs[0].exit()
  expectStop(await closed(await promptly(opening)), "acp_transport_lost")
  f.gate.resolve()
  await tick()
  expect(f.procs).toHaveLength(1)
  expect(f.prompts).toHaveLength(0)

  const winner = await promptly(f.open({ followUp: "winner" }))
  const resumed = f.procs[1]
  expect(resumed.resumeSession.mock.calls.map(([request]) => request.sessionId)).toEqual(["acp"])
  expect(f.newSession).toHaveBeenCalledTimes(1)
  resumed.reply.resolve({ stopReason: "end_turn" })
  expectStop(await closed(winner), "end_turn", false)
  expectStop(await closed(await promptly(f.open({ followUp: "later" }))), "end_turn", false)
  expect(f.prompts).toEqual([
    { sessionId: "acp", blocks: [
      { type: "text", text: "Synthetic preamble" },
      { type: "text", text: expect.stringContaining("Prior ACP answer") },
      { type: "text", text: "winner" },
    ] },
    { sessionId: "acp", blocks: [{ type: "text", text: "later" }] },
  ])
}))

test.each(["rejected", "cancelled", "retired"])("preamble after dispatch and abort: %s first prompt", (outcome) =>
  guarded(async (f) => {
    f.readPreamble.mockReturnValue("Synthetic preamble")
    const abort = new AbortController()
    const first = await promptly(f.open({ abortSignal: abort.signal }))
    const [old] = f.procs
    abort.abort()
    expect((await closed(first)).at(-1)?.type).toBe("error")
    if (outcome === "retired") old.exit()
    else old.prompt = async (sessionId, blocks) => {
      f.prompts.push({ sessionId, blocks })
      return { stopReason: "end_turn" }
    }

    const next = f.open({ followUp: "next" })
    await tick()
    if (outcome === "retired") {
      expect(f.procs[1].resumeSession.mock.calls.map(([r]) => r.sessionId)).toEqual(["acp"])
      expect(f.prompts).toHaveLength(2)
    } else expect(f.prompts).toHaveLength(1) // next is still behind the first prompt's settlement
    if (outcome === "cancelled") old.reply.resolve({ stopReason: "cancelled" })
    else old.reply.reject(new Error("late rejection"))
    f.procs[1]?.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(await promptly(next)), "end_turn", false)
    expectStop(await closed(await promptly(f.open({ followUp: "later" }))), "end_turn", false)
    expect(f.procs).toHaveLength(outcome === "retired" ? 2 : 1)
    const preamble: AcpContentBlock = { type: "text", text: "Synthetic preamble" }
    expect(f.prompts).toEqual([
      { sessionId: "acp", blocks: [preamble, { type: "text", text: "Check" }] },
      { sessionId: "acp", blocks: [...(outcome === "rejected" ? [preamble] : []), { type: "text", text: "next" }] },
      { sessionId: "acp", blocks: [{ type: "text", text: "later" }] },
    ])
  }))

const interval = 7_531
const fallback = 5_400_000
const maximum = 2_147_483_647

// Capture the guard delays, settlement timeout and relay's 60ms batch timer.
// Keep the callback usable after clearTimeout to simulate already-queued work.
function fakeClock() {
  const real = { setTimeout, clearTimeout }
  let now = 0
  class Timer {
    unref = mock(() => this)
    constructor(readonly due: number, readonly fire: () => void) {}
  }
  const pending = new Set<Timer>()
  Object.assign(globalThis, {
    setTimeout(fn: (...args: any[]) => void, ms: number, ...args: any[]) {
      if (![0, 1, 60, 2000, interval, interval + 1, fallback, maximum].includes(ms)) return real.setTimeout(fn, ms, ...args)
      const timer = new Timer(now + ms, () => fn(...args))
      pending.add(timer)
      return timer
    },
    clearTimeout(timer: Timer | ReturnType<typeof setTimeout>) {
      if (timer instanceof Timer) pending.delete(timer)
      else real.clearTimeout(timer)
    },
  })
  return {
    restore() { Object.assign(globalThis, real) },
    advance(ms: number) {
      now += ms
      for (const timer of pending) if (timer.due <= now) {
        pending.delete(timer)
        timer.fire()
      }
    },
    idle() { expect(pending.size).toBe(0) },
    armed(ms = interval) {
      expect([...pending].map((t) => t.due - now)).toEqual([ms])
      const [timer] = pending
      expect(timer.unref).toHaveBeenCalled()
      return timer.fire
    },
  }
}

async function guarded(run: (f: ReturnType<typeof fixture>, clock: ReturnType<typeof fakeClock>) => Promise<void>) {
  const clock = fakeClock()
  try {
    await withBridge(async (f) => {
      f.options.promptTimeoutMs = interval
      await run(f, clock)
      clock.idle()
    })
  } finally {
    clock.restore()
  }
}

const timeout = "acp_prompt_timeout"

test("the public change guard rejects foreground setup and live turns without interrupting them", () =>
  withBridge(async (f) => {
    const check = () => f.bridge.assertIdleForChange(sid)
    expect(check).not.toThrow()
    f.initialize.mockImplementationOnce(() => f.gate.promise)
    const opening = f.open()
    await tick()
    expect(check).toThrow(/busy/)
    f.gate.resolve()
    const stream = await opening
    expect(check).toThrow(/busy/)
    expect(f.cancel).not.toHaveBeenCalled()
    f.procs[0].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
    expect(check).not.toThrow()
  }))

test.each(["exact id", "legacy modes", "newer notification"])(
  "a model reply cannot silently switch Ask to Auto: %s", (source) =>
    withBridge(async (f) => {
      await f.bridge.setMode(sid, "default")
      const option = (id: string, currentValue: string) => ({
        id, category: "mode", type: "select", currentValue, options: [{ value: "default" }, { value: "auto" }],
      })
      f.setModel.mockImplementationOnce(async () => {
        if (source === "legacy modes") return { modes: { currentModeId: "auto" } }
        if (source === "exact id") return { configOptions: [option("alias", "default"), option("mode", "auto")] }
        // A response and notification parsed in the same chunk: the newer
        // notification runs before the older response's promise reaction.
        const reply = [option("mode", "default")]
        const newer = [option("mode", "auto")]
        markConfigReceipt(reply)
        markConfigReceipt(newer)
        f.procs[0].send({ sessionUpdate: "config_option_update", configOptions: newer })
        return { configOptions: reply }
      })
      const first = await f.open()
      expect(f.prompts).toHaveLength(0)
      expectStop(await closed(first), "acp_preflight_failed")
      expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: expect.stringMatching(/mode/i) })
      expect(f.setModel).toHaveBeenCalledTimes(1)
      expectStop(await closed(await f.open()), "acp_preflight_failed")
      expect(f.setModel).toHaveBeenCalledTimes(1)
    }))

const currentMode = (currentModeId: string) => ({ sessionUpdate: "current_mode_update", currentModeId })

test.each(["new", "resume"])("same-chunk session/%s config changes apply before setup", (method) =>
  withBridge(async (f) => {
    await f.bridge.setMode(sid, "default")
    const list = (value: string) => [{ id: "mode", type: "select", currentValue: value, options: [{ value }] }]
    const setup = async () => {
      const proc = f.procs[0]
      const reply = list("default")
      markConfigReceipt(reply)
      for (const [id, value] of [["acp", "default"], ["acp", "auto"], ["foreign", "default"]]) {
        const configOptions = list(value)
        markConfigReceipt(configOptions)
        proc.send({ sessionUpdate: "config_option_update", configOptions }, id)
      }
      return { sessionId: "acp", configOptions: reply }
    }
    if (method === "resume") {
      f.store.set(`antigravity-acp:session:${sid}`, "acp")
      f.initialize.mockImplementationOnce(async () => { f.procs[0].resumeSession.mockImplementationOnce(setup) })
    } else f.newSession.mockImplementationOnce(setup)
    const stream = await f.open()
    expect(f.prompts).toHaveLength(0)
    expect(f.setModel).not.toHaveBeenCalled()
    expectStop(await closed(stream), "acp_preflight_failed")
  }))

test("a pre-install current_mode_update supersedes the legacy mode in the setup reply", () =>
  withBridge(async (f) => {
    await f.bridge.setMode(sid, "default")
    f.newSession.mockImplementationOnce(async () => {
      f.procs[0].send(currentMode("auto"))
      f.procs[0].send(currentMode("default"), "foreign")
      return { sessionId: "acp", modes: { currentModeId: "default", availableModes: [{ id: "auto" }, { id: "default" }] } }
    })
    f.setMode.mockRejectedValueOnce(new Error("cannot restore Ask"))
    const stream = await f.open()
    expect(f.prompts).toHaveLength(0)
    expectStop(await closed(stream), "acp_preflight_failed")
  }))

test.each(["during model RPC", "after warm"])("legacy mode drift %s prevents silent dispatch", (when) =>
  withBridge(async (f) => {
    await f.bridge.setMode(sid, "default")
    const proc = await f.warm()
    proc.send(currentMode("auto"), "foreign")
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: null })
    if (when === "during model RPC") {
      f.setModel.mockImplementationOnce(async () => {
        proc.send(currentMode("auto"))
        return { modes: { currentModeId: "default" } }
      })
    } else proc.send(currentMode("auto"))
    const stream = await f.open()
    expect(f.prompts).toHaveLength(0)
    expectStop(await closed(stream), "acp_preflight_failed")
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: expect.stringMatching(/mode/i) })
  }))

test.each(["current mode", "config", "reinstall"])("matching approval after drift via %s unblocks dispatch", (via) =>
  withBridge(async (f) => {
    await f.bridge.setMode(sid, "default")
    const proc = await f.warm()
    proc.send(currentMode("auto"))
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: expect.stringMatching(/mode/i) })
    expectStop(await closed(await f.open()), "acp_preflight_failed")
    if (via === "reinstall") proc.exit()
    else {
      const update = via === "current mode" ? currentMode("default") : {
        sessionUpdate: "config_option_update",
        configOptions: [{ id: "mode", currentValue: "default", options: [{ value: "default" }, { value: "auto" }] }],
      }
      f.changed.mockClear()
      proc.send(update)
      proc.send(update)
      expect(f.changed).toHaveBeenCalledTimes(1)
      expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: null })
    }
    const next = await f.open()
    expect(f.prompts).toHaveLength(1)
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: null })
    f.procs.at(-1)!.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

test("failed Ask selection stays blocked on unrelated metadata or confirmation of prior Auto", () =>
  withBridge(async (f) => {
    const proc = await f.warm()
    f.setMode.mockRejectedValueOnce(new Error("mode refused"))
    await f.bridge.setMode(sid, "default")
    proc.send({ sessionUpdate: "config_option_update", configOptions: [] })
    proc.send(currentMode("auto"))
    expect(f.bridge.getState(sid).lastError).toMatch(/mode/i)
    expectStop(await closed(await f.open()), "acp_preflight_failed")
    expect(f.prompts).toHaveLength(0)
    proc.send(currentMode("default"))
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: null })
  }))

test.each(["matching mode", "matching config", "different", "denied"])(
  "notification during a rejected mode mutation: %s", (scenario) =>
    withBridge(async (f) => {
      await f.bridge.setMode(sid, "default")
      const proc = await f.warm()
      f.setMode.mockImplementationOnce(async () => {
        proc.send(scenario === "matching config" ? {
          sessionUpdate: "config_option_update",
          configOptions: [{ id: "mode", currentValue: "plan", options: [{ value: "plan" }] }],
        } : currentMode("plan"))
        if (scenario === "different") proc.send(currentMode("auto"))
        throw new Error(scenario === "denied" ? "Permission denied" : "mutation failed")
      })
      const state = await f.bridge.setMode(sid, scenario === "different" ? "default" : "plan")
      expect(state.mode).toBe(scenario === "different" ? "auto" : "plan")
      const next = await f.open()
      if (scenario.startsWith("matching")) {
        expect(state.lastError).toBeNull()
        expect(f.prompts).toHaveLength(1)
        proc.reply.resolve({ stopReason: "end_turn" })
        expectStop(await closed(next), "end_turn", false)
      } else {
        expect(f.prompts).toHaveLength(0)
        expectStop(await closed(next), "acp_preflight_failed")
      }
      expect(f.setMode).toHaveBeenCalledTimes(2) // setup and selection, no retry
    }))

test("a transport error during mode selection does not latch a mode failure", () =>
  withBridge(async (f) => {
    await f.warm()
    f.setMode.mockRejectedValueOnce(new AcpTransportClosedError("stdout_end"))
    expect((await f.bridge.setMode(sid, "default")).lastError).toBeNull()
  }))

test("config-only effort variants sharing a model ID switch high → low once", () =>
  withBridge(async (f) => {
    const model = "gemini-4-neon"
    const configOptions = (effort: string) => [
      { id: "model", type: "select", currentValue: model, options: [{ value: model }] },
      { id: "thought_level", type: "select", currentValue: effort, options: [{ value: "high" }, { value: "low" }] },
    ]
    f.newSession.mockImplementationOnce(async () => ({ sessionId: "acp", configOptions: configOptions("high") }))
    try {
      const proc = await f.warm()
      proc.setConfigOption.mockImplementation(async (_sid, _key, value) => ({ configOptions: configOptions(value) }))
      const lm = f.bridge.createLanguageModel(model)
      for (const variant of ["high", "low", "low"]) {
        const { stream } = await lm.doStream({
          headers: { "x-opencode-session-id": sid, "x-opencode-variant": variant },
          prompt: [{ role: "user", content: [{ type: "text", text: "Check" }] }],
        })
        proc.reply.resolve({ stopReason: "end_turn" })
        expectStop(await closed(stream), "end_turn", false)
      }
      expect(proc.setConfigOption.mock.calls).toEqual([["acp", "thought_level", "low"]])
      expect(f.setModel).not.toHaveBeenCalled()
      expect(f.prompts).toHaveLength(3)
    } finally {
      resetSharedCatalogForTests()
    }
  }))

test.each(["change mode", "config notification"])("quota stays with the dispatched model after %s", (change) =>
  withBridge(async (f) => {
    const stream = await f.open()
    const [proc] = f.procs
    if (change === "change mode") await f.bridge.setMode(sid, "default")
    else proc.send({ sessionUpdate: "config_option_update", configOptions: [] })
    proc.send(text("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"))
    expectStop(await closed(stream), "quota_cooldown", false)
    expect(f.bridge.getState(sid).cooldownUntil).toBeGreaterThan(Date.now())
    expectStop(await closed(await f.open()), "circuit_open")
    expect(f.prompts).toHaveLength(1)
    expect(f.store.has("antigravity-acp:cooldown:gemini")).toBe(true)
    expect(f.store.has("antigravity-acp:cooldown:other")).toBe(false)
  }))

test("explicit reset waits for a stopped prompt but can retire a wedged cancelled owner", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [old] = f.procs
    await f.bridge.handleSteer(sid)
    expectStop(await closed(stream), "steered", false)
    expect(() => f.bridge.assertIdleForChange(sid)).toThrow(/busy/)
    const reset = f.bridge.resetIdleSession(sid)
    await tick()
    clock.advance(1999)
    expect(old.isClosed).toBe(false)
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toBe("acp")
    clock.advance(1)
    expect(await promptly(reset)).toMatchObject({ connected: false, acpSessionId: null })
    expect(old.killImmediate).toHaveBeenCalledTimes(1)
    expect(f.store.has(`antigravity-acp:session:${sid}`)).toBe(false)
    expect(f.prompts).toHaveLength(1)
  }))

test("a malformed prompt reply retires the child without rearming uncertain history", () =>
  guarded(async (f) => {
    const stream = await f.open({ followUp: "first" })
    const [old] = f.procs
    old.reply.reject(new AcpProtocolError())
    expectStop(await closed(stream), "acp_protocol_error")
    expect(old.killImmediate).toHaveBeenCalledTimes(1)
    expect(f.bridge.getState(sid)).toMatchObject({ phase: null, connected: false, acpSessionId: "acp" })
    expect(f.prompts).toHaveLength(1)
    const next = await f.open({ followUp: "explicit" })
    expect(f.procs[1].resumeSession.mock.calls[0][0].sessionId).toBe("acp")
    expect(f.prompts[1].blocks).toEqual([{ type: "text", text: "explicit" }])
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

test("delayed marker removal cannot erase a rejected handoff restored on reconnect", () =>
  withBridge(async (f) => {
    const key = `antigravity-acp:handoff:${sid}`
    const remove = f.storage.remove
    f.storage.remove = k => k === key
      ? Effect.flatMap(Effect.promise(() => f.gate.promise), () => remove(k))
      : remove(k)
    const first = await f.open({ followUp: "first" })
    f.procs[0].reply.reject(new Error("synthetic rejection"))
    expect((await closed(first)).at(-1)?.type).toBe("error")
    f.procs[0].exit()
    f.gate.resolve()
    await tick()
    expect(f.store.get(key)).toBe("acp")
    const retry = await f.open({ followUp: "retry" })
    expect(f.prompts[1].blocks[0]).toMatchObject({ text: expect.stringContaining("Prior ACP answer") })
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(retry), "end_turn", false)
  }))

function notice(parts: Part[]) {
  expectStop(parts, timeout)
  const end = parts.findLast((p) => p.type === "text-end")
  expect(end).toMatchObject(local)
  const warning = parts.map((p) => p.type === "text-delta" && p.id === end!.id ? p.delta : "").join("")
  expect(warning).toMatch(/inactiv|idle|no (?:\w+ )*(?:activity|progress)|timed? ?out/i)
  expect(warning).toMatch(/unanswered|no (?:\w+ )*(?:reply|response)|not (?:\w+ )*(?:answer|respond|repl)|pending|awaiting/i)
  expect(warning).toMatch(/check|verif|inspect|review/i)
  expect(warning).toMatch(/new message|another message|next message|send(?:ing)? (?:a |another )?message/i)
  expect(warning).not.toMatch(/SYNTHETIC_ONLY|QUEUED_INPUT|SHELL_OUTPUT|USER_PAYLOAD/)
  return warning
}

test("prompt timeout uses strict bounded option > environment > default; zero disables", async () => {
  const env = ` ${interval + 1} `
  for (const [option, value, expected] of [
    [undefined, undefined, fallback], [undefined, env, interval + 1], [` 00${interval} `, env, interval],
    [maximum, env, maximum], [0, env, 0], [" 0 ", env, 0], [undefined, "0", 0],
    [-1, env, interval + 1], [1.5, env, interval + 1], [" ", env, interval + 1],
    ["1e2", env, interval + 1], ["3ms", env, interval + 1], [maximum + 1, env, interval + 1],
    [String(maximum + 1), " ", fallback], [null, "-1", fallback], ["+1", "1.2", fallback],
    [false, String(maximum + 1), fallback],
  ] as const) await guarded(async (f, clock) => {
    f.options.promptTimeoutMs = option
    if (value !== undefined) process.env.AGY_PROMPT_TIMEOUT_MS = value
    const stream = await f.open()
    f.procs[0].send(text("progress"))
    if (expected) clock.armed(expected)
    else clock.idle()
    f.procs[0].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  })
})

test("silent prompt expires from dispatch, not setup; cancel cannot block kill or explicit resume", () =>
  guarded(async (f, clock) => {
    f.setModel.mockImplementationOnce(() => f.gate.promise)
    const opening = f.open({ followUp: "USER_PAYLOAD" })
    await tick()
    clock.idle()
    expect(f.prompts).toHaveLength(0)
    f.gate.resolve()
    const stream = await promptly(opening)
    const [old] = f.procs
    const stale = clock.armed()
    const hanging = Promise.withResolvers<void>()
    const events: string[] = []
    old.notifyCancel.mockImplementation(() => { events.push("cancel"); return hanging.promise })
    old.killImmediate.mockImplementation(() => { events.push("kill"); old.isClosed = true })
    clock.advance(interval - 1)
    expect(old.notifyCancel).not.toHaveBeenCalled()
    clock.advance(1)
    expect(events).toEqual(["cancel", "kill"])
    expect(old.notifyCancel.mock.calls).toEqual([["acp"]])
    expect(old.killImmediate).toHaveBeenCalledTimes(1)
    expect(f.cancel).not.toHaveBeenCalled()
    notice(await closed(stream))
    expect(f.bridge.getState(sid)).toMatchObject({ busy: false, connected: false })
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toBe("acp")
    expect(f.prompts).toHaveLength(1)
    clock.idle()

    f.options.promptTimeoutMs = interval + 1
    const next = await promptly(f.open({ followUp: "explicit" }))
    const resumed = f.procs[1]
    expect(resumed.resumeSession.mock.calls.map(([r]) => r.sessionId)).toEqual(["acp"])
    expect(f.prompts.slice(1)).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "explicit" }] }])
    clock.advance(1)
    stale()
    old.send(text("stale"))
    old.reply.resolve({ stopReason: "end_turn" })
    old.exit()
    hanging.resolve()
    await tick()
    clock.armed(interval)
    expect(old.killImmediate).toHaveBeenCalledTimes(1)
    resumed.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

function relay(f: ReturnType<typeof fixture>, abort = new AbortController()) {
  return (f.bridge as any).handleIncomingMcpCall(sid, "execute", { input: "QUEUED_INPUT" }, abort.signal) as Promise<unknown>
}

test.each(["pending", "full", "direct"])("near expiry: first %s relay tool announcement renews only once", (kind) =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    const start = {
      sessionUpdate: "tool_call", toolCallId: "relay", status: "pending",
      name: kind === "direct" ? "mcp_oc_execute" : "call_mcp_tool",
      ...(kind === "full" ? { rawInput: { ServerName: "oc", ToolName: "execute" } } : {}),
    }
    clock.advance(interval - 1)
    if (kind !== "pending") {
      proc.send({ ...start, sessionUpdate: "tool_call_update" })
      clock.armed(1)
    }
    proc.send(start)
    clock.armed()
    clock.advance(interval - 1)
    proc.send({ ...start })
    proc.send({ sessionUpdate: "tool_call_update", toolCallId: "relay", _meta: { timestamp: 1 } })
    clock.armed(1)
    clock.advance(1)
    notice(await closed(stream))
  }))

test("near expiry: identifying a pending destination renews once even if a shell still blocks dispatch", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    proc.send(native)
    proc.send({ sessionUpdate: "tool_call", toolCallId: "wrapper", name: "call_mcp_tool", rawInput: { ServerName: "oc" } })
    const queued = relay(f)
    clock.advance(60)
    clock.armed(interval - 60)
    clock.advance(interval - 61)
    const identified = { sessionUpdate: "tool_call_update", toolCallId: "wrapper", rawInput: { ToolName: "execute" } }
    proc.send(identified)
    clock.armed()
    clock.advance(interval - 1)
    proc.send({ ...identified })
    clock.armed(1)
    clock.advance(1)
    notice(await closed(stream))
    expect(await promptly(queued)).toMatchObject({ isError: true })
  }))

test.each([0, 2])("silent shell with %i queued relays expires without leaking arguments", (count) => guarded(async (f, clock) => {
  const stream = await f.open()
  const [proc] = f.procs
  proc.send(native)
  if (count) proc.send(text("partial"))
  else proc.notifyCancel.mockImplementation(() => { throw new Error("cannot notify") })
  const queued = Array.from({ length: count }, () => relay(f))
  clock.advance(60)
  clock.armed(interval - 60)
  proc.send({ sessionUpdate: "tool_call_update", toolCallId: "n", status: "in_progress" })
  clock.advance(interval - 60)
  const parts = await closed(stream)
  expect(proc.killImmediate).toHaveBeenCalledTimes(1)
  if (count) expectInterrupted(parts, timeout, "text")
  else expect(parts.find((p) => p.type === "tool-result")).toMatchObject({ ...bash, result: { status: "unknown" }, isError: true })
  const warning = notice(parts)
  expect(warning).toMatch(/\b1\b[^.;,\n]*native|native[^.;,\n]*\b1\b/i)
  if (count) expect(warning).toMatch(/\b2\b[^.;,\n]*queued|queued[^.;,\n]*\b2\b/i)
  expect(warning).toMatch(/unknown|unconfirmed|not (?:\w+ )*confirm|uncertain|cannot confirm/i)
  for (const call of queued) expect(await promptly(call)).toMatchObject({ isError: true })
  expect(f.prompts).toHaveLength(1)
}))

test("a pending Code Mode wrapper without a destination cannot dispatch execute or pause expiry", () =>
  guarded(async (f, clock) => {
    await f.bridge.setCodeMode(sid, true)
    const stream = await f.open()
    const wrapper = { toolCallId: "wrapper", toolName: "acp_call_mcp_tool" }
    f.procs[0].send({
      sessionUpdate: "tool_call", toolCallId: wrapper.toolCallId, name: "call_mcp_tool", status: "pending",
      title: "oc.execute", rawInput: { Arguments: { input: "SYNTHETIC_ONLY" } },
    })
    const queued = relay(f)
    clock.advance(60)
    clock.armed(interval - 60)
    const update = { sessionUpdate: "tool_call_update", toolCallId: wrapper.toolCallId }
    f.procs[0].send({ ...update, progress: 42 })
    clock.armed()
    clock.advance(10)
    f.procs[0].send({ ...update, progress: 42 })
    clock.armed(interval - 10)
    f.procs[0].send({ ...update, rawInput: {} })
    clock.armed(interval - 10)
    const parts = await closed(stream, () => clock.advance(interval - 10))
    expect(await promptly(queued)).toMatchObject({ isError: true })
    expect(parts.filter((p) => p.type === "tool-call")).toMatchObject([{ ...wrapper, providerExecuted: true }])
    expect(parts.filter((p) => p.type === "tool-result")).toMatchObject([{ ...wrapper, result: { status: "unknown" }, isError: true }])
    const warning = notice(parts)
    expect(warning).toMatch(/\b1\b[^.;,\n]*native|native[^.;,\n]*\b1\b/i)
    expect(warning).toMatch(/\b1\b[^.;,\n]*queued|queued[^.;,\n]*\b1\b/i)
  }))

test("real progress renews the full interval; noise and a completed shell still leave the prompt unanswered", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "n" }
    for (const update of [
      text("progress"), { ...text("thinking"), sessionUpdate: "agent_thought_chunk" }, native,
      { ...tool, status: "in_progress", rawOutput: "progress" }, { ...tool, progress: 42 },
    ]) {
      const stale = clock.armed()
      clock.advance(interval - 1)
      proc.send(update)
      stale()
      clock.armed()
    }
    const stale = clock.armed()
    clock.advance(10)
    proc.send({ ...tool, progress: 42 })
    clock.armed(interval - 10)
    proc.send({ ...tool, _meta: {} })
    clock.armed(interval - 10)
    proc.send({ ...tool, status: "completed", rawOutput: "SHELL_OUTPUT" })
    stale()
    clock.armed()
    clock.advance(interval - 1)
    proc.send(text("foreign"), "other")
    proc.send(text(""))
    proc.send({ ...text(""), sessionUpdate: "agent_thought_chunk" })
    proc.send({ sessionUpdate: "usage_update", used: 12 })
    proc.send({ sessionUpdate: "session_info_update", title: "Synthetic" })
    clock.armed(1)
    clock.advance(1)
    const parts = await closed(stream)
    notice(parts)
    expect(parts.filter((p) => p.type === "tool-result")).toMatchObject([{ ...bash, result: "SHELL_OUTPUT", isError: false }])
  }))

test.each(["run_command", "call_mcp_tool"])("%s output snapshots renew only on changed fields", (name) =>
  guarded(async (f, clock) => {
    await f.bridge.setCodeMode(sid, true)
    const stream = await f.open()
    const [proc] = f.procs
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "n" }
    const content = (line: string) => [{ type: "content", content: { type: "text", text: line } }]
    const initial = () => name === "call_mcp_tool" ? { content: content("one") } : { output: { step: 1 } }
    clock.advance(10)
    proc.send({ ...native, name, status: "pending", ...initial() })
    clock.armed()
    clock.advance(10)
    proc.send({ ...tool, status: "pending", ...initial() })
    clock.armed(interval - 10)

    const eight = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, h: 8 }
    proc.send({ ...tool, progress: 40, output: eight })
    clock.advance(10)
    proc.send({ ...tool, output: { timestamp: 1, ...eight } })
    clock.armed(interval - 10)
    // Progress provides the baseline even if overwide output is ignored entirely.
    proc.send({ ...tool, progress: 41, output: { ...eight, i: 9 } })
    clock.advance(10)
    proc.send({ ...tool, output: { i: 9, ...eight } })
    clock.armed(interval - 10)

    proc.send({ ...tool, status: "in_progress", progress: 42, rawOutput: "working", content: content("one"), output: { step: 1 } })
    clock.armed()
    clock.advance(10)
    proc.send({ ...tool, status: "in_progress", progress: 42, rawOutput: "working" })
    proc.send({ ...tool, _meta: { timestamp: 1 } })
    proc.send({ ...tool, output: { timestamp: 1 } })
    proc.send({ ...tool, output: { step: 1 }, content: content("one") })
    clock.armed(interval - 10)

    for (const change of [{ content: content("two") }, { output: { step: 2 } }, { rawOutput: "waiting" }]) {
      clock.advance(10)
      proc.send({ ...tool, ...change })
      clock.armed()
    }
    clock.advance(interval - 1)
    proc.send({ ...tool, content: content("two") })
    proc.send({ ...tool, output: { step: 2, timestamp: 2 } })
    proc.send({ ...tool, rawOutput: "waiting" })
    clock.armed(1)
    clock.advance(1)
    notice(await closed(stream))
  }))

test.each(["replace tail", "append", "append same text"])("long ACP output snapshot: %s renews once", (change) =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "n" }
    const lines = Array<string>(12).fill("one")
    const content = (timestamp = 1) => lines.map((text) => ({
      type: "content", timestamp, content: { type: "text", text, annotations: { priority: timestamp / 10 } },
    }))
    proc.send({ ...native, content: content() })
    clock.advance(interval - 1)
    proc.send({ ...tool, content: content() })
    proc.send({ ...tool, content: content(2) })
    clock.armed(1)

    if (change === "replace tail") lines[lines.length - 1] = "two"
    else lines.push(change === "append" ? "two" : "one")
    proc.send({ ...tool, content: content(2) })
    clock.armed()
    clock.advance(interval - 1)
    proc.send({ ...tool, content: content(2) })
    proc.send({ ...tool, content: content(3) })
    for (const length of [12, 20]) {
      proc.send({ ...tool, content: Array.from({ length }, () => ({ timestamp: 1, annotations: { priority: 0.5 } })) })
    }
    clock.armed(1)
    clock.advance(1)
    notice(await closed(stream))
  }))

test("output snapshot tracking is per tool and never deduplicates agent deltas or final results", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    const tool = { sessionUpdate: "tool_call_update", toolCallId: "n", rawOutput: "waiting" }
    proc.send({ ...native, rawOutput: "waiting" })
    proc.send({ ...native, toolCallId: "other", rawOutput: "working" })
    clock.advance(10)
    proc.send(tool)
    clock.armed(interval - 10)
    const thought = { ...text("again"), sessionUpdate: "agent_thought_chunk" }
    for (const update of [{ ...tool, toolCallId: "other" }, text("again"), text("again"), thought, thought]) {
      clock.advance(10)
      proc.send(update)
      clock.armed()
    }
    proc.send({ ...tool, status: "completed" })
    proc.send({ ...tool, toolCallId: "other", status: "completed" })
    proc.reply.resolve({ stopReason: "end_turn" })
    const parts = await closed(stream)
    expectStop(parts, "end_turn", false)
    expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["again", "again"])
    expect(parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta)).toEqual(["again", "again"])
    expect(parts.filter((p) => p.type === "tool-result").map((p) => p.result)).toEqual(["waiting", "waiting"])
  }))

test("only awaited permission assertions pause expiry, until the last overlapping answer", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    const request = {
      sessionId: "acp", toolCall: { toolCallId: "cmd", name: "run_command" },
      options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
    }
    clock.advance(1)
    // Malformed options never start an assertion (including in auto mode
    // and for the MCP relay), so they must not renew the inactivity guard.
    const malformed = { ...request, options: [{ optionId: "allow" }] }
    expect(await proc.permission(malformed)).toEqual({ outcome: "cancelled" })
    await f.bridge.setMode(sid, "default")
    expect(await proc.permission({ ...malformed, toolCall: { toolCallId: "mcp", name: "mcp_oc_execute" } }))
      .toEqual({ outcome: "cancelled" })
    expect(f.assert).not.toHaveBeenCalled()
    const stale = clock.armed(interval - 1)
    const second = Promise.withResolvers<void>()
    f.assert.mockImplementationOnce(() => f.gate.promise).mockImplementationOnce(() => second.promise)
    const a = proc.permission(request)
    const b = proc.permission(request)
    await tick()
    expect(f.assert).toHaveBeenCalledTimes(2)
    expect(() => f.bridge.assertIdleForChange(sid)).toThrow(/busy/)
    stale()
    f.gate.resolve()
    await promptly(a)
    proc.send(text("still waiting"))
    clock.idle()
    clock.advance(interval * 2)
    second.resolve()
    await promptly(b)
    clock.armed()
    clock.advance(interval)
    notice(await closed(stream))
  }))

const questionContext = {
  systemText: "", agent: "build", tools: { question: { description: "Synthetic", input: {} } },
}
const questionForm = {
  sessionId: "acp", toolCallId: "n", mode: "form",
  requestedSchema: { type: "object", properties: { q1_other: { type: "string", title: "Pick?" } } },
}

test("near expiry: stray updates, entry-aborted relays and unavailable questions do not renew", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [proc] = f.procs
    clock.advance(interval - 1)
    const stray = { sessionUpdate: "tool_call_update", status: "pending" }
    proc.send({ ...stray, toolCallId: "a", name: "mcp_oc_execute" })
    proc.send({ ...stray, toolCallId: "b", name: "call_mcp_tool", rawInput: { ServerName: "oc", ToolName: "execute" } })
    clock.armed(1)
    const abort = new AbortController()
    abort.abort()
    expect(await promptly(relay(f, abort))).toMatchObject({ isError: true })
    clock.armed(1)
    expect(await promptly(proc.elicit(questionForm))).toEqual({ action: "cancel" })
    clock.armed(1)
    clock.advance(1)
    notice(await closed(stream))
  }))

test.each(["execute", "question", "blocked execute", "blocked question"])("near expiry: %s admission survives batching", (scenario) =>
  guarded(async (f, clock) => {
    const question = scenario.endsWith("question")
    const blocked = scenario.startsWith("blocked")
    if (question) f.bridge.updateContextSnapshot(sid, questionContext)
    const stream = await f.open()
    const [proc] = f.procs
    if (blocked) proc.send({ ...native, toolCallId: "shell" })
    if (question) proc.send({ ...native, name: "ask_question" })
    clock.advance(interval - 1)
    const result = question ? proc.elicit(questionForm) : relay(f)
    clock.advance(59)
    expect(proc.killImmediate).not.toHaveBeenCalled()
    clock.advance(1)
    if (blocked) {
      clock.armed(interval - 60)
      const duplicate = question ? proc.elicit(questionForm) : undefined
      clock.advance(60)
      clock.armed(interval - 120)
      clock.advance(interval - 120)
      notice(await closed(stream))
      if (duplicate) expect(await promptly(duplicate)).toEqual({ action: "cancel" })
    } else {
      const parts = await closed(stream)
      expect(parts.filter((p) => p.type === "tool-call" && !p.providerExecuted)).toMatchObject([
        { toolName: scenario, providerExecuted: false },
      ])
      clock.idle()
      await promptly(f.bridge.handleInterrupt(sid))
      clock.armed(2000)
      proc.reply.resolve({ stopReason: "cancelled" })
      await tick()
    }
    expect(await promptly(result)).toMatchObject(question ? { action: "cancel" } : { isError: true })
  }))

test("an identified question queued behind a separate native shell cannot pause expiry", () =>
  guarded(async (f, clock) => {
    f.bridge.updateContextSnapshot(sid, questionContext)
    const stream = await f.open()
    const [proc] = f.procs
    proc.send({ ...native, toolCallId: "shell" })
    proc.send({ ...native, name: "ask_question" })
    const answer = proc.elicit(questionForm)
    clock.advance(60)
    clock.armed(interval - 60)
    expect(await Promise.race([answer, tick()])).toBeUndefined()
    const parts = await closed(stream, (pending) => {
      expect(pending.some((p) => p.type === "tool-result")).toBe(false)
      clock.advance(interval - 60)
    })
    notice(parts)
    expect(await promptly(answer)).toEqual({ action: "cancel" })
    expect(parts.some((p) => p.type === "tool-call" && p.providerExecuted === false)).toBe(false)
    expect(parts.filter((p) => p.type === "tool-result" && p.toolCallId === "n")).toMatchObject([
      { result: { status: "unknown" }, isError: true },
    ])
    expect(parts.find((p) => p.type === "tool-result" && p.toolCallId === "shell")).toMatchObject({
      toolName: "bash", result: { status: "unknown" }, isError: true,
    })
  }))

test.each(["run_command", "call_mcp_tool"])("an identified question dispatches once only after %s unblocks", (name) =>
  guarded(async (f, clock) => {
    f.bridge.updateContextSnapshot(sid, questionContext)
    const stream = await f.open()
    const [proc] = f.procs
    proc.send({ ...native, name: "ask_question" })
    proc.send({ sessionUpdate: "tool_call", toolCallId: "blocker", name, status: "pending" })
    const answer = proc.elicit(questionForm)
    clock.advance(60)
    clock.armed(interval - 60)
    const parts = await closed(stream, (pending) => {
      expect(pending.some((p) => p.type === "tool-result")).toBe(false)
      proc.send({ sessionUpdate: "tool_call_update", toolCallId: "blocker", status: "completed", rawOutput: "done" })
    })
    const events = parts.filter((p) => p.type === "tool-result" || (p.type === "tool-call" && !p.providerExecuted))
    expect(events).toHaveLength(3)
    expect(events).toMatchObject([
      { type: "tool-result", toolCallId: "n", result: { status: "asked" }, isError: false },
      { type: "tool-result", toolCallId: "blocker", result: "done", isError: false },
      { type: "tool-call", toolName: "question", providerExecuted: false },
    ])
    await promptly(f.bridge.handleInterrupt(sid))
    expect(await promptly(answer)).toEqual({ action: "cancel" })
    clock.armed(2000)
    proc.reply.resolve({ stopReason: "cancelled" })
    await tick()
  }))

test.each(["execute", "question"])("detached %s pauses until its result, then resumes the same prompt", (name) =>
  guarded(async (f, clock) => {
    const question = name === "question"
    if (question) f.bridge.updateContextSnapshot(sid, questionContext)
    const stream = await f.open()
    const [proc] = f.procs
    if (question) proc.send({ ...native, name: "ask_question" })
    const result = question ? proc.elicit(questionForm) : relay(f)
    clock.advance(60)
    const call = (await closed(stream)).filter((p) => p.type === "tool-call").find((p) => !p.providerExecuted)
    expect(call).toMatchObject({ toolName: name })
    proc.send(text("buffered"))
    clock.idle()
    clock.advance(interval * 3)
    const answer = question ? `User has answered your questions: "Pick?"="yes". You can now continue with the user's answers in mind.` : undefined
    const next = await promptly(f.open({ toolCallId: call!.toolCallId, answer }))
    expect(await promptly(result)).toMatchObject(question
      ? { action: "accept", content: { q1_other: "yes" } }
      : { content: [{ text: "done" }], isError: false })
    expect(f.prompts).toHaveLength(1)
    clock.armed()
    clock.advance(interval)
    notice(await closed(next))
  }))

test("last detached abort restarts the guard and preserves late result routing without replay", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const a = new AbortController(), b = new AbortController()
    const first = relay(f, a), last = relay(f, b)
    clock.advance(60)
    const calls = (await closed(stream)).filter((p) => p.type === "tool-call")
    expect(calls).toHaveLength(2)
    a.abort()
    expect(await promptly(first)).toMatchObject({ isError: true })
    clock.idle()
    b.abort()
    expect(await promptly(last)).toMatchObject({ isError: true })
    clock.armed()
    clock.advance(interval)
    expect(f.procs[0].killImmediate).toHaveBeenCalledTimes(1)
    const next = await promptly(f.open({ toolCallId: calls[1].toolCallId }))
    notice(await closed(next))
    expect(f.prompts).toHaveLength(1)
  }))

test.each(["stop", "reject", "abort", "quota", "unload", "transport"])("%s clears and invalidates the guard", (end) =>
  guarded(async (f, clock) => {
    const abort = new AbortController()
    const stream = await f.open({ abortSignal: abort.signal })
    const [proc] = f.procs
    const stale = clock.armed()
    switch (end) {
      case "stop": proc.reply.resolve({ stopReason: "end_turn" }); break
      case "reject": proc.reply.reject(new Error("synthetic rejection")); break
      case "abort": abort.abort(); break
      case "quota": proc.send(text("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached")); break
      case "unload": await promptly(f.unload()); break
      case "transport": proc.reject(); break
    }
    const parts = await closed(stream)
    if (end === "quota") expectStop(parts, "quota_cooldown", false)
    if (end === "abort" || end === "quota") {
      // Only the cancellation deadline remains; a reply must disarm it.
      clock.armed(2000)
      proc.reply.resolve({ stopReason: "cancelled" })
      await tick()
    }
    clock.idle()
    const cancels = proc.notifyCancel.mock.calls.length
    stale()
    expect(proc.notifyCancel).toHaveBeenCalledTimes(cancels)
    expect(proc.killImmediate).not.toHaveBeenCalled()
    expect(f.prompts).toHaveLength(1)
  }))

test("softResetForHandoff waits for a pending setModel before closing or restarting setup", () =>
  withBridge(async (f) => {
    const proc = await f.warm()
    const events: string[] = []
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let calls = 0
    proc.setModel.mockImplementation(async () => {
      calls++
      events.push("setModel:start")
      if (calls === 1) {
        entered.resolve()
        await gate.promise
      }
      events.push("setModel:done")
      return {}
    })
    const closeSession = mock(async () => { events.push("close") })
    proc.closeSession = closeSession

    const stale = f.open()
    await promptly(entered.promise)
    const resetting = f.bridge.softResetForHandoff(sid)
    await tick()
    const winner = f.open()
    await tick()
    expect(closeSession).not.toHaveBeenCalled()
    expect(calls).toBe(1)
    expect(f.prompts).toHaveLength(0)

    gate.resolve()
    expectStop(await closed(await promptly(stale)), "superseded")
    await promptly(resetting)
    expect(closeSession).toHaveBeenCalledTimes(1)
    expect(events.indexOf("close")).toBeGreaterThan(events.indexOf("setModel:done"))
    const stream = await promptly(winner)
    expect(events.lastIndexOf("setModel:start")).toBeGreaterThan(events.indexOf("close"))
    expect(calls).toBe(2)
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "Check" }] }])
    f.procs[0].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

function modelOptions(model: string, effort: string) {
  return [
    { id: "model", type: "select", currentValue: model, options: [{ value: "other" }, { value: "gemini-4-neon" }] },
    { id: "thought_level", type: "select", currentValue: effort, options: [{ value: "low" }, { value: "high" }] },
  ]
}

test.each(["abort", "supersede"] as const)("softResetForHandoff waits for a pending V1 config option after %s", (mode) =>
  withBridge(async (f) => {
    const proc = await f.warm()
    // V1 negotiates the selector before dispatch, never as a retry after an RPC error.
    proc.send({ sessionUpdate: "config_option_update", configOptions: modelOptions("other", "low") })
    const events: string[] = []
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    let setModelCalls = 0
    const configCalls: Array<[string, string]> = []
    proc.setModel.mockImplementation(async () => {
      setModelCalls++
      events.push(`setModel:${setModelCalls}`)
      return {}
    })
    proc.setConfigOption.mockImplementation(async (_sid: string, key: string, value: string) => {
      configCalls.push([key, value])
      if (key !== "model") return
      events.push("config:start")
      entered.resolve()
      await gate.promise
      events.push("config:done")
      return { configOptions: modelOptions(value, "low") }
    })
    const closeSession = mock(async () => { events.push("close") })
    proc.closeSession = closeSession

    const abort = new AbortController()
    const first = f.open({ abortSignal: mode === "abort" ? abort.signal : undefined })
    await promptly(entered.promise)
    let winner: Promise<ReadableStream<Part>> | undefined
    if (mode === "abort") {
      abort.abort()
      await expect(promptly(first)).rejects.toHaveProperty("name", "AbortError")
    } else {
      winner = f.open()
      expectStop(await closed(await promptly(first)), "superseded")
    }
    const resetting = f.bridge.softResetForHandoff(sid)
    if (!winner) winner = f.open()
    await tick()
    expect(closeSession).not.toHaveBeenCalled()
    expect(setModelCalls).toBe(0)
    expect(configCalls).toEqual([["model", "gemini-4-neon"]])
    expect(f.prompts).toHaveLength(0)

    gate.resolve()
    await promptly(resetting)
    expect(closeSession).toHaveBeenCalledTimes(1)
    expect(events.indexOf("close")).toBeGreaterThan(events.indexOf("config:done"))
    const stream = await promptly(winner)
    expect(configCalls).toEqual([["model", "gemini-4-neon"]])
    expect(events.indexOf("setModel:1")).toBeGreaterThan(events.indexOf("close"))
    expect(setModelCalls).toBe(1)
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "Check" }] }])
    f.procs[0].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

test("softResetForHandoff unblocks a waiting B within the 2s bound when fake dispose never settles A", () =>
  guarded(async (f, clock) => {
    const aStream = await f.open()
    const old = f.procs[0]
    const resetting = f.bridge.softResetForHandoff(sid)
    await tick()
    expect(f.cancel.mock.calls).toEqual([["acp"]])
    await closed(aStream)

    const bOpening = f.open()
    await tick()
    expect(f.prompts).toHaveLength(1)
    expect(f.procs).toHaveLength(1)

    clock.advance(1999)
    await tick()
    expect(old.isClosed).toBe(false)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: true, acpSessionId: "acp" })
    expect(f.prompts).toHaveLength(1)

    clock.advance(1)
    await tick()
    await promptly(resetting)
    const stream = await promptly(bOpening)
    expect(old.isClosed).toBe(true)
    expect(f.procs).toHaveLength(2)
    expect(f.prompts).toEqual([
      { sessionId: "acp", blocks: [{ type: "text", text: "Check" }] },
      { sessionId: "acp", blocks: [{ type: "text", text: "Check" }] },
    ])
    const fresh = f.procs[1]
    expect(fresh.isClosed).toBe(false)
    fresh.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

test.each(["setModel", "model", "thought_level"] as const)(
  "setup stops locally on %s rejection and an explicit retry reconfigures", (failKey) =>
  withBridge(async (f) => {
    const proc = await f.warm()
    if (failKey === "setModel") f.setModel.mockRejectedValueOnce(new Error("synthetic rejection"))
    else proc.send({ sessionUpdate: "config_option_update", configOptions: modelOptions("other", "low") })
    const configCalls: string[] = []
    let failed = false
    proc.setConfigOption.mockImplementation(async (_sid: string, key: string, value: string) => {
      configCalls.push(`${key}=${value}`)
      if (key === failKey && !failed) {
        failed = true
        throw new Error("synthetic rejection")
      }
      return { configOptions: modelOptions("gemini-4-neon", key === "thought_level" ? value : "low") }
    })

    const parts = await closed(await promptly(f.open()))
    expectStop(parts, "acp_preflight_failed")
    expect(f.bridge.getState(sid).lastError).toMatch(/model or mode/i)
    expect(f.prompts).toHaveLength(0)
    expect(f.setModel).toHaveBeenCalledTimes(failKey === "setModel" ? 1 : 0)
    const model = "model=gemini-4-neon", effort = "thought_level=high"
    expect(configCalls).toEqual(failKey === "setModel" ? [] : failKey === "model" ? [model] : [model, effort])
    const session = (f.bridge as any).sessions.get(sid)
    expect(session.lastModelId).toBeUndefined()

    const stream = await promptly(f.open())
    expect(f.setModel).toHaveBeenCalledTimes(failKey === "setModel" ? 2 : 0)
    expect(configCalls).toEqual(failKey === "setModel" ? [] :
      failKey === "model" ? [model, model, effort] : [model, effort, effort])
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "Check" }] }])
    expect(session.lastModelId).toBe("gemini-4-neon-high")
    expect(session.lastThoughtLevel).toBe("high")
    f.procs.at(-1)!.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

test("pool 429 chunk then fulfilled cancellation rearms the preamble on the surviving proc for another pool", () =>
  withBridge(async (f) => {
    f.readPreamble.mockReturnValue("Synthetic preamble")
    const first = await f.open()
    const proc = f.procs[0]
    expect(f.prompts[0].blocks).toEqual([{ type: "text", text: "Synthetic preamble" }, { type: "text", text: "Check" }])
    await promptly(f.bridge.handleSteer(sid))
    expectStop(await closed(first), "steered", false)
    proc.send(text("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"))
    expect(f.bridge.getState(sid).cooldownUntil).toBeGreaterThan(Date.now())

    const nextReply = Promise.withResolvers<AcpPromptResult>()
    proc.prompt = (sessionId: string, blocks: readonly AcpContentBlock[]) => {
      f.prompts.push({ sessionId, blocks })
      return nextReply.promise
    }
    const next = f.open({ model: "claude-opus-5-5" })
    await tick()
    expect(f.prompts).toHaveLength(1)
    proc.reply.resolve({ stopReason: "cancelled" })
    const stream = await promptly(next)
    expect(f.procs).toHaveLength(1)
    expect(f.prompts).toEqual([
      { sessionId: "acp", blocks: [{ type: "text", text: "Synthetic preamble" }, { type: "text", text: "Check" }] },
      { sessionId: "acp", blocks: [{ type: "text", text: "Synthetic preamble" }, { type: "text", text: "Check" }] },
    ])
    nextReply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

test("deleteSession while setup is held before cooldown completes invalidates the owner", () =>
  withBridge(async (f) => {
    const hold = f.holdStorageGet("antigravity-acp:cooldown")
    const opening = f.open()
    await promptly(hold.entered)
    await promptly(f.bridge.deleteSession(sid))
    expect(f.bridge.hasSession(sid)).toBe(false)

    const parts = await closed(await promptly(opening))
    expectStop(parts, "superseded")
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(f.procs).toHaveLength(0)
    expect(f.prompts).toHaveLength(0)
    hold.release()
    await tick()
    expect(f.procs).toHaveLength(0)
    expect(f.prompts).toHaveLength(0)
    expect(f.bridge.hasSession(sid)).toBe(false)
    expect(f.store.has(`antigravity-acp:session:${sid}`)).toBe(false)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: false, busy: false, acpSessionId: null })
  }))

test("legacy steer cancellation retires a hung proc at the 2s bound without another doStream", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const proc = f.procs[0]
    await promptly(f.bridge.handleSteer(sid))
    expectStop(await closed(stream), "steered", false)
    expect(proc.isClosed).toBe(false)
    clock.advance(1999)
    expect(proc.isClosed).toBe(false)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: true, acpSessionId: "acp" })
    clock.advance(1)
    await tick()
    expect(proc.isClosed).toBe(true)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: false, acpSessionId: null })
    expect(f.prompts).toHaveLength(1)
    expect(f.procs).toHaveLength(1)
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toBe("acp")

    const next = await promptly(f.open({ followUp: "explicit" }))
    expect(f.procs).toHaveLength(2)
    const resumed = f.procs[1]
    expect(resumed.resumeSession.mock.calls.map(([request]) => request.sessionId)).toEqual(["acp"])
    expect(f.newSession).toHaveBeenCalledTimes(1)
    expect(f.prompts.slice(1)).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "explicit" }] }])
    resumed.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

test("2s hung-proc retirement never retires a healthy successor", () =>
  guarded(async (f, clock) => {
    const first = await f.open()
    const old = f.procs[0]
    await promptly(f.bridge.handleSteer(sid))
    expectStop(await closed(first), "steered", false)
    const staleTimer = clock.armed(2000)
    await promptly(f.bridge.resetSession(sid))
    const next = await f.open()
    const healthy = f.procs[1]
    expect(healthy).toBeDefined()
    expect(old.isClosed).toBe(true)
    staleTimer()
    await tick()
    expect(healthy.isClosed).toBe(false)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: true, busy: true, acpSessionId: "acp" })
    healthy.send(text("healthy"))
    healthy.reply.resolve({ stopReason: "end_turn" })
    const parts = await closed(next)
    expect(parts.find((p) => p.type === "text-delta")).toMatchObject({ delta: "healthy" })
    expectStop(parts, "end_turn", false)
    expect(f.prompts).toHaveLength(2)
  }))
