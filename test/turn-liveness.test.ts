import { expect, mock, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { APICallError, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect } from "effect"
import {
  AcpProtocolError,
  AcpTransportClosedError,
  type AcpContentBlock,
  type AcpMcpServerHttp,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import { markConfigReceipt } from "../src/acp-config.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../src/session-bridge.js"

const sid = "ses-liveness"
const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

// For in-memory reactions only. Session setup and teardown use real loopback I/O.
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

const stored = (id: string) => ({ profile: "opencode-harness-v2", id })
const inputSchema = { type: "object", properties: { input: { type: "string" } } } as const
const execute = { type: "function", name: "execute", inputSchema } as const
type Setup = { mcpServers: readonly AcpMcpServerHttp[] }

function fixture(directory: string) {
  resetSharedCatalogForTests()
  const store = new Map<string, unknown>()
  const assert = mock(async () => {})
  let storageHold: { key: string; entered: () => void; wait: Promise<void> } | undefined
  const ctx = {
    options: {},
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
  const setMode = mock(async (): Promise<unknown> => ({}))
  const setModel = mock(async (_sid: string, _model: string): Promise<unknown> => ({}))
  const cancel = mock(async (_sessionId: string) => true)
  const prompts: { sessionId: string; blocks: readonly AcpContentBlock[] }[] = []
  // Wait for the actual setup request before inspecting a deliberately stalled RPC.
  let listed = Promise.withResolvers<void>()
  const afterList = () => listed.promise.then(tick)
  async function discover({ mcpServers }: Setup) {
    expect(mcpServers).toHaveLength(1)
    const [oc] = mcpServers
    expect(oc).toMatchObject({ name: "oc", type: "http" })
    const res = await fetch(oc.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...Object.fromEntries(oc.headers!.map(h => [h.name, h.value])) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(await res.json()).toMatchObject({ result: { tools: [{ name: "execute" }] } })
    listed.resolve()
    listed = Promise.withResolvers<void>()
  }
  function fake({ onUpdate, onExit, onPermissionRequest, onElicitation }: AcpProcessOptions) {
    const reply = Promise.withResolvers<AcpPromptResult>()
    const resume = mock(async () => ({}))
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
      async newSession(request: Setup) { await discover(request); return newSession() },
      resumeSession: mock(async (request: Setup & { sessionId: string }) => { await discover(request); return resume() }),
      resume,
      setMode, setConfigOption: mock(async (_sid: string, _key: string, _value: string): Promise<unknown> => undefined),
      closeSession: async () => {},
      prompt(sessionId: string, blocks: readonly AcpContentBlock[], options?: { onWrite?: (written: Promise<void>) => void }) {
        prompts.push({ sessionId, blocks })
        options?.onWrite?.(Promise.resolve())
        return this.reply.promise
      },
      async dispose() { this.isClosed = true },
      send: (update: AcpSessionUpdate, id = "acp") => onUpdate!(id, update),
      reject() { this.isClosed = true; this.reply.reject(new AcpTransportClosedError("stdout_end")) },
      exit() { this.isClosed = true; onExit!(1, null, "synthetic stderr") },
    }
    return proc
  }
  const procs: ReturnType<typeof fake>[] = []
  const changed = mock((_sessionID: string) => {})
  const bridge = new SessionBridgeManager(ctx as any, directory, changed, {
    discoverModels: async () => [],
    createProc(options) {
      const proc = fake(options)
      procs.push(proc)
      return proc as any
    },
  })
  let tools: LanguageModelV3CallOptions["tools"]
  function snapshot(description: string) {
    tools = [{ ...execute, description }]
    bridge.updateContextSnapshot(sid, {
      systemText: "", agent: "build", tools: { execute: { description, input: inputSchema } },
    })
  }
  snapshot("Execute")
  const lm = bridge.createLanguageModel("gemini-4-neon")
  async function installPristine() {
    // Only an installed session with no dispatched prompt takes the
    // tools-refresh path. A completed turn would instead rebind via resume.
    const abort = new AbortController()
    setModel.mockImplementationOnce(async () => { abort.abort() })
    await expect(open({ abortSignal: abort.signal, followUp: "abandoned" })).rejects.toHaveProperty("name", "AbortError")
    await tick()
    expect(prompts).toHaveLength(0)
    expect(bridge.getState(sid)).toMatchObject({ connected: true, acpSessionId: "acp" })
    return procs[0]
  }
  async function establish() {
    // Complete a normal turn on another model so the next request still
    // exercises model selection on an already connected session.
    const stream = await open({ model: "seed" })
    const [proc] = procs
    proc.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
    expect(bridge.getState(sid)).toMatchObject({ starting: false, connected: true, acpSessionId: "acp" })
    proc.reply = Promise.withResolvers<AcpPromptResult>()
    prompts.length = 0
    setModel.mockClear()
    return proc
  }
  async function open({ abortSignal, toolCallId, followUp, answer, model = "gemini-4-neon", variant = "" }: {
    abortSignal?: AbortSignal; toolCallId?: string; followUp?: string; answer?: string; model?: string; variant?: string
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
    return (await use.doStream({ prompt, tools, headers: { "x-opencode-session-id": sid, "x-opencode-variant": variant }, abortSignal })).stream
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
    bridge, procs, open, establish, installPristine, snapshot, afterList, gate, initialize, newSession, setMode, setModel, cancel, prompts,
    store, storage: ctx.storage, unload, options: ctx.options, assert, changed, holdStorageGet,
  }
}

async function withBridge(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), "opencode-liveness-"))
  const f = fixture(directory)
  const keys = ["ANTIGRAVITY_ACP_DEBUG_TOOLS", process.platform === "win32" ? "USERPROFILE" : "HOME"]
  const previous = keys.map((key) => process.env[key])
  delete process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS
  process.env[keys[1]] = directory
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
    try {
      await f.unload()
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

const text = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } })
const local = { providerMetadata: { "antigravity-acp": { localStatus: true } } }

function expectStop(parts: Part[], raw: string, isLocal = true) {
  expect(parts.filter((p) => p.type === "error" || p.type === "finish")).toHaveLength(1)
  expect(parts.at(-1)).toMatchObject({
    type: "finish", finishReason: { unified: "stop", raw }, ...(isLocal ? local : {}),
  })
}

function expectFailure(parts: Part[], statusCode: number) {
  expect(parts.filter(p => p.type === "error" || p.type === "finish" || p.type === "text-delta")).toHaveLength(1)
  const last = parts.at(-1)
  if (last?.type !== "error" || !APICallError.isInstance(last.error)) throw new Error("Expected terminal APICallError")
  expect(last.error).toMatchObject({ statusCode, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
  expect(JSON.parse(last.error.responseBody!)).toMatchObject({ error: { message: last.error.message } })
  return last.error.message
}

test.each(["resolve", "reject"])("setModel can %s after disposal without fallback or prompt", (outcome) =>
  withBridge(async (f) => {
    f.setModel.mockImplementation(() => f.gate.promise)
    const opening = f.open()
    await f.afterList()
    expect(f.setModel).toHaveBeenCalledTimes(1)
    await f.unload()
    expect(f.procs[0].isClosed).toBe(true)
    if (outcome === "reject") f.gate.reject(new Error("setModel rejected after disposal"))
    else f.gate.resolve()
    const stream = await promptly(opening)
    expect(f.procs[0].setConfigOption).not.toHaveBeenCalled()
    expect(f.prompts).toHaveLength(0)
    expectStop(await closed(stream), "plugin_disposed")
  }))

test("loss after relay dispatch consumes the matching continuation without replay", () => guarded(async (f) => {
  const stream = await f.open()
  const result = (f.bridge as any).handleIncomingMcpCall(sid, "execute", { input: "QUEUED_INPUT" }, new AbortController().signal)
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
  expectFailure(parts, 502)
  expect(parts.some((p) => p.type === "tool-call")).toBe(false)
  await promptly(result)
  expect(f.bridge.getState(sid).busy).toBe(false)
}))

test("stale abort, update and prompt rejection cannot disturb the replacement turn", () => withBridge(async (f) => {
  const abort = new AbortController()
  const first = await f.open({ abortSignal: abort.signal })
  const [old] = f.procs
  old.exit()
  await closed(first)
  const next = await f.open()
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
  const old = await f.establish()
  old.isClosed = true // transport closed, exit callback not delivered yet
  f.initialize.mockImplementationOnce(() => f.gate.promise)
  const opening = f.open()
  await tick()
  expect(f.initialize).toHaveBeenCalledTimes(2)
  expect(f.bridge.getState(sid).starting).toBe(true)
  old.exit()
  f.gate.resolve()
  const stream = await opening
  expect(f.procs).toHaveLength(2)
  expect(f.prompts).toHaveLength(1)
  f.procs[1].send(text("replacement"))
  f.procs[1].reply.resolve({ stopReason: "end_turn" })
  const parts = await closed(stream)
  expect(parts.find((p) => p.type === "text-delta")).toMatchObject({ delta: "replacement" })
  expectStop(parts, "end_turn", false)
}))

async function expectHandoff(f: ReturnType<typeof fixture>, stream: ReadableStream<Part>, sessionId: string, children = 1) {
  f.procs.at(-1)!.reply.resolve({ stopReason: "end_turn" })
  expectStop(await closed(stream), "end_turn", false)
  expect(f.procs).toHaveLength(children)
  expect(f.bridge.getState(sid).acpSessionId).toBe(sessionId)
  expect(f.store.get(`antigravity-acp:session:${sid}`)).toMatchObject(stored(sessionId))
  expect(f.prompts).toEqual([{ sessionId, blocks: [
    { type: "text", text: expect.stringContaining("Prior ACP answer") },
    { type: "text", text: "winner" },
  ] }])
}

test("superseding a tools refresh shares one new session and hands history to the winner", () => withBridge(async (f) => {
  await f.installPristine()
  f.snapshot("Updated execute")
  let refreshes = 0
  f.newSession.mockImplementation(async () => {
    const n = ++refreshes
    if (n === 1) await f.gate.promise
    return { sessionId: `refresh-${n}` }
  })
  const stale = f.open({ followUp: "superseded" })
  await f.afterList()
  expect(refreshes).toBe(1)
  const winner = f.open({ followUp: "winner" })
  expectStop(await closed(await promptly(stale)), "superseded")
  await tick()
  f.gate.resolve()
  const stream = await winner
  expect(refreshes).toBe(1)
  expect(f.procs[0].isClosed).toBe(true)
  await expectHandoff(f, stream, "refresh-1", 2)
}))

test("failed tools refresh invalidated by reset cannot retry on the next generation", () => guarded(async (f) => {
  const old = await f.installPristine()
  f.snapshot("Updated execute")
  f.newSession.mockImplementationOnce(() => f.gate.promise.then(() => ({ sessionId: "unused" })))
  const opening = f.open()
  await f.afterList()
  expect(f.newSession).toHaveBeenCalledTimes(2)
  const reset = f.bridge.resetSession(sid)
  f.gate.reject(new Error("refresh rejected after reset"))
  const [stream] = await promptly(Promise.all([opening, reset]))
  expect(f.procs).toHaveLength(2)
  expect(f.procs.every(p => p.isClosed)).toBe(true)
  expect(f.newSession).toHaveBeenCalledTimes(2)
  expect(old.resumeSession).not.toHaveBeenCalled()
  expect(f.prompts).toHaveLength(0)
  expectFailure(await closed(stream), 503)
  expect(f.bridge.getState(sid)).toMatchObject({ connected: false, acpSessionId: null, lastError: null })
  expect(f.store.has(`antigravity-acp:session:${sid}`)).toBe(false)
}))

test.each(["refresh", "transport"])("failed tools refresh reports a %s error until explicit resume", (raw) =>
  guarded(async (f, clock) => {
    const old = await f.installPristine()
    f.snapshot("Updated execute")
    f.newSession.mockImplementationOnce(async () => {
      if (raw === "transport") throw new AcpTransportClosedError("stdout_end")
      throw new Error("SYNTHETIC_ONLY")
    })
    const parts = await closed(await f.open({ followUp: "USER_PAYLOAD" }))
    expectFailure(parts, raw === "transport" ? 502 : 503)
    expect(JSON.stringify(parts)).not.toMatch(/SYNTHETIC_ONLY|USER_PAYLOAD/)
    expect(f.procs).toHaveLength(2)
    expect(f.procs.every(p => p.isClosed)).toBe(true)
    expect(f.newSession).toHaveBeenCalledTimes(2) // initial turn + one refresh
    expect(old.resumeSession).not.toHaveBeenCalled()
    expect(f.prompts).toHaveLength(0)
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toMatchObject(stored("acp"))
    clock.idle()

    const next = await f.open({ followUp: "winner" })
    expect(f.procs[2].resumeSession.mock.calls.map(([r]) => r.sessionId)).toEqual(["acp"])
    expect(f.newSession).toHaveBeenCalledTimes(2)
    f.procs[2].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [
      { type: "text", text: expect.stringContaining("Prior ACP answer") }, { type: "text", text: "winner" },
    ] }])
  }))

test("abort after a fresh install preserves ACP history for the first real prompt", () => withBridge(async (f) => {
  const abort = new AbortController()
  f.setMode.mockImplementationOnce(() => f.gate.promise)
  const opening = f.open({ followUp: "aborted", abortSignal: abort.signal })
  await f.afterList()
  expect(f.setMode).toHaveBeenCalledTimes(1)
  expect(f.bridge.getState(sid).acpSessionId).toBe("acp")
  abort.abort()
  await expect(promptly(opening)).rejects.toHaveProperty("name", "AbortError")
  f.gate.resolve()
  await tick()
  await expectHandoff(f, await promptly(f.open({ followUp: "winner" })), "acp")
}))

// Capture the cancellation handover without delaying tests.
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
      if (ms !== 10_000) return real.setTimeout(fn, ms, ...args)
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
    armed(ms = 10_000) {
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
      await run(f, clock)
      clock.idle()
    })
  } finally {
    clock.restore()
  }
}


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

// An agent without Auto must verify the conservative default instead.
function defaultOnly(f: ReturnType<typeof fixture>) {
  f.newSession.mockImplementationOnce(async () => ({
    sessionId: "acp", modes: { currentModeId: "default", availableModes: [{ id: "default" }] },
  }))
}

test.each(["exact id", "legacy modes", "newer notification"])(
  "a model reply cannot silently switch Ask to Auto: %s", (source) =>
    withBridge(async (f) => {
      defaultOnly(f)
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
      expectFailure(await closed(first), 422)
      expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: expect.stringMatching(/mode/i) })
      expect(f.setModel).toHaveBeenCalledTimes(1)
      expectFailure(await closed(await f.open()), 422)
      expect(f.setModel).toHaveBeenCalledTimes(1)
    }))

const currentMode = (currentModeId: string) => ({ sessionUpdate: "current_mode_update", currentModeId })

test.each(["new", "resume"])("same-chunk session/%s config changes apply before setup", (method) =>
  withBridge(async (f) => {
    const list = (value: string) => [{ id: "mode", type: "select", currentValue: value, options: [{ value }] }]
    const setup = async () => {
      const proc = f.procs[0]
      const reply = list("default")
      markConfigReceipt(reply)
      for (const [id, value] of [["acp", "default"], ["acp", "plan"], ["foreign", "auto"]]) {
        const configOptions = list(value)
        markConfigReceipt(configOptions)
        proc.send({ sessionUpdate: "config_option_update", configOptions }, id)
      }
      return { sessionId: "acp", configOptions: reply }
    }
    if (method === "resume") {
      f.store.set(`antigravity-acp:session:${sid}`, stored("acp"))
      f.initialize.mockImplementationOnce(async () => { f.procs[0].resume.mockImplementationOnce(setup) })
    } else f.newSession.mockImplementationOnce(setup)
    const stream = await f.open()
    expect(f.prompts).toHaveLength(0)
    expect(f.setModel).not.toHaveBeenCalled()
    expectFailure(await closed(stream), 422)
  }))

test("a pre-install current_mode_update supersedes the legacy mode in the setup reply", () =>
  withBridge(async (f) => {
    f.newSession.mockImplementationOnce(async () => {
      f.procs[0].send(currentMode("default"))
      f.procs[0].send(currentMode("auto"), "foreign")
      return { sessionId: "acp", modes: { currentModeId: "auto", availableModes: [{ id: "auto" }, { id: "default" }] } }
    })
    f.setMode.mockRejectedValueOnce(new Error("cannot restore Auto"))
    const stream = await f.open()
    expect(f.prompts).toHaveLength(0)
    expect(f.setMode.mock.calls).toEqual([["acp", "auto"]])
    expectFailure(await closed(stream), 422)
  }))

test.each(["during model RPC", "between turns"])("legacy mode drift %s prevents silent dispatch", (when) =>
  withBridge(async (f) => {
    const proc = await f.establish()
    proc.send(currentMode("default"), "foreign")
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: null })
    if (when === "during model RPC") {
      f.setModel.mockImplementationOnce(async () => {
        proc.send(currentMode("default"))
        return { modes: { currentModeId: "auto" } }
      })
    } else proc.send(currentMode("default"))
    const stream = await f.open()
    expect(f.prompts).toHaveLength(0)
    expectFailure(await closed(stream), 422)
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: expect.stringMatching(/mode/i) })
  }))

test.each(["current mode", "config", "reinstall"])("matching approval after drift via %s unblocks dispatch", (via) =>
  withBridge(async (f) => {
    const proc = await f.establish()
    proc.send(currentMode("default"))
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: expect.stringMatching(/mode/i) })
    expectFailure(await closed(await f.open()), 422)
    if (via === "reinstall") proc.exit()
    else {
      const update = via === "current mode" ? currentMode("auto") : {
        sessionUpdate: "config_option_update",
        configOptions: [{ id: "mode", currentValue: "auto", options: [{ value: "default" }, { value: "auto" }] }],
      }
      f.changed.mockClear()
      proc.send(update)
      proc.send(update)
      expect(f.changed).toHaveBeenCalledTimes(1)
      expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: null })
    }
    const next = await f.open()
    expect(f.prompts).toHaveLength(1)
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "auto", lastError: null })
    f.procs.at(-1)!.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

test("default mode drift stays blocked on unrelated metadata or confirmation of Auto", () =>
  withBridge(async (f) => {
    defaultOnly(f)
    const proc = await f.establish()
    proc.send(currentMode("auto"))
    proc.send({ sessionUpdate: "config_option_update", configOptions: [] })
    proc.send(currentMode("auto"))
    expect(f.bridge.getState(sid).lastError).toMatch(/mode/i)
    expectFailure(await closed(await f.open()), 422)
    expect(f.prompts).toHaveLength(0)
    proc.send(currentMode("default"))
    expect(f.bridge.getState(sid)).toMatchObject({ mode: "default", lastError: null })
  }))

test.each(["matching mode", "matching config", "different", "denied"])(
  "notification cannot override rejected startup mode verification: %s", (scenario) =>
    withBridge(async (f) => {
      f.setMode.mockImplementationOnce(async () => {
        const [proc] = f.procs
        proc.send(scenario === "matching config" ? {
          sessionUpdate: "config_option_update",
          configOptions: [{ id: "mode", currentValue: "auto", options: [{ value: "auto" }] }],
        } : currentMode("auto"))
        if (scenario === "different") proc.send(currentMode("plan"))
        if (scenario === "denied") throw Object.assign(new Error("private denial"), { acpCode: 403 })
        throw new Error("mutation failed")
      })
      expectFailure(await closed(await f.open()), scenario === "denied" ? 403 : 422)
      expect(f.prompts).toHaveLength(0)
      expect(f.setMode.mock.calls).toEqual([["acp", "auto"]])
      expect(f.store.get(`antigravity-acp:session:${sid}`)).toMatchObject(stored("acp"))
    }))

test("a transport error during mode selection does not latch a mode failure", () =>
  withBridge(async (f) => {
    f.setMode.mockRejectedValueOnce(new AcpTransportClosedError("stdout_end"))
    expectFailure(await closed(await f.open()), 502)
    expect(f.prompts).toHaveLength(0)
    const next = await f.open()
    expect(f.setMode).toHaveBeenCalledTimes(2)
    expect(f.bridge.getState(sid).lastError).toBeNull()
    f.procs.at(-1)!.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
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
      f.initialize.mockImplementationOnce(async () => {
        f.procs[0].setConfigOption.mockImplementation(async (_sid, _key, value) => ({ configOptions: configOptions(value) }))
      })
      for (const variant of ["high", "low", "low"]) {
        const stream = await f.open({ variant })
        const [proc] = f.procs
        proc.reply.resolve({ stopReason: "end_turn" })
        expectStop(await closed(stream), "end_turn", false)
        proc.reply = Promise.withResolvers<AcpPromptResult>()
      }
      expect(f.procs[0].setConfigOption.mock.calls).toEqual([["acp", "thought_level", "low"]])
      expect(f.setModel).not.toHaveBeenCalled()
      expect(f.prompts).toHaveLength(3)
    } finally {
      resetSharedCatalogForTests()
    }
  }))

test("explicit reset waits for a stopped prompt but can retire a wedged cancelled owner", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const [old] = f.procs
    await f.bridge.handleInterrupt(sid)
    expect((await closed(stream)).at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
    expect(() => f.bridge.assertIdleForChange(sid)).toThrow(/busy/)
    const reset = f.bridge.resetIdleSession(sid)
    await tick()
    clock.advance(9999)
    expect(old.isClosed).toBe(false)
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toMatchObject(stored("acp"))
    clock.advance(1)
    expect(await promptly(reset)).toMatchObject({ connected: false, acpSessionId: null })
    expect(old.killImmediate).toHaveBeenCalledTimes(1)
    expect(f.store.has(`antigravity-acp:session:${sid}`)).toBe(false)
    expect(f.prompts).toHaveLength(1)
  }))

test("a connection setup timeout keeps the binding and reports a sanitized failure", () =>
  withBridge(async f => {
    const key = `antigravity-acp:session:${sid}`
    f.store.set(key, stored("acp"))
    f.initialize.mockImplementationOnce(async () => {
      throw Object.assign(new Error("private timeout details"), { acpTimeout: true })
    })
    const parts = await closed(await f.open())
    const text = expectFailure(parts, 503)
    expect(text).toMatch(/timed out/i)
    expect(text).not.toMatch(/private|agy-reset/)
    expect(f.store.get(key)).toEqual(stored("acp"))
    expect(f.prompts).toHaveLength(0)
  }))

test("a malformed reply retains unconfirmed context, never the failed request, on explicit resume", () =>
  guarded(async (f) => {
    const stream = await f.open({ followUp: "first" })
    const [old] = f.procs
    old.reply.reject(new AcpProtocolError())
    expectFailure(await closed(stream), 502)
    expect(old.killImmediate).toHaveBeenCalledTimes(1)
    expect(f.bridge.getState(sid)).toMatchObject({ phase: null, connected: false, acpSessionId: "acp" })
    expect(f.prompts).toHaveLength(1)
    const next = await f.open({ followUp: "explicit" })
    expect(f.procs[1].resumeSession.mock.calls[0][0].sessionId).toBe("acp")
    expect(f.prompts[1].blocks).toEqual([
      { type: "text", text: expect.stringContaining("Prior ACP answer") },
      { type: "text", text: "explicit" },
    ])
    expect(JSON.stringify(f.prompts[1].blocks)).not.toContain("first")
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

test("a rejected handoff stays pending on reconnect until a prompt succeeds", () =>
  withBridge(async (f) => {
    const key = `antigravity-acp:session:${sid}`
    const first = await f.open({ followUp: "first" })
    f.procs[0].reply.reject(new Error("synthetic rejection"))
    expect((await closed(first)).at(-1)?.type).toBe("error")
    f.procs[0].exit()
    expect(f.store.get(key)).toMatchObject({ id: "acp", handoff: true })
    const retry = await f.open({ followUp: "retry" })
    expect(f.prompts[1].blocks[0]).toMatchObject({ text: expect.stringContaining("Prior ACP answer") })
    const set = f.storage.set
    f.storage.set = (k, v) => k === key
      ? Effect.flatMap(Effect.promise(() => f.gate.promise), () => set(k, v))
      : set(k, v)
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(retry, () => {
      expect(f.store.get(key)).toMatchObject({ handoff: true })
      f.gate.resolve()
    }), "end_turn", false)
    expect(f.store.get(key)).toMatchObject({ id: "acp", handoff: false })
  }))
test("softResetForHandoff waits for a pending setModel before closing or restarting setup", () =>
  withBridge(async (f) => {
    const proc = await f.establish()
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
    const stream = await winner
    expect(events.lastIndexOf("setModel:start")).toBeGreaterThan(events.indexOf("close"))
    expect(calls).toBe(2)
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "Check" }] }])
    expect(f.procs).toHaveLength(2)
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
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
    const proc = await f.establish()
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
    const stream = await winner
    expect(configCalls).toEqual([["model", "gemini-4-neon"]])
    expect(events.indexOf("setModel:1")).toBeGreaterThan(events.indexOf("close"))
    expect(setModelCalls).toBe(1)
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "Check" }] }])
    expect(f.procs).toHaveLength(2)
    f.procs[1].reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

test("softResetForHandoff unblocks a waiting B within the 10s bound when fake dispose never settles A", () =>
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

    clock.advance(9999)
    await tick()
    expect(old.isClosed).toBe(false)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: true, acpSessionId: "acp" })
    expect(f.prompts).toHaveLength(1)

    clock.advance(1)
    await tick()
    await promptly(resetting)
    const stream = await bOpening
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
  "setup reports %s rejection and an explicit retry reconfigures", (failKey) =>
  withBridge(async (f) => {
    const proc = await f.establish()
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

    const request = { variant: failKey === "setModel" ? "" : "high" }
    const parts = await closed(await promptly(f.open(request)))
    expectFailure(parts, 422)
    expect(f.bridge.getState(sid).lastError).toMatch(/model or mode/i)
    expect(f.prompts).toHaveLength(0)
    expect(f.setModel).toHaveBeenCalledTimes(failKey === "setModel" ? 1 : 0)
    const model = "model=gemini-4-neon", effort = "thought_level=high"
    expect(configCalls).toEqual(failKey === "setModel" ? [] : failKey === "model" ? [model] : [model, effort])

    const stream = await promptly(f.open(request))
    expect(f.setModel).toHaveBeenCalledTimes(failKey === "setModel" ? 2 : 0)
    expect(configCalls).toEqual(failKey === "setModel" ? [] :
      failKey === "model" ? [model, model, effort] : [model, effort, effort])
    expect(f.prompts).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "Check" }] }])
    if (failKey === "setModel") expect(f.setModel.mock.calls).toEqual(Array(2).fill(["acp", "gemini-4-neon"]))
    f.procs.at(-1)!.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(stream), "end_turn", false)
  }))

test("user cancellation retires a hung proc at the 10s bound without another doStream", () =>
  guarded(async (f, clock) => {
    const stream = await f.open()
    const proc = f.procs[0]
    await promptly(f.bridge.handleInterrupt(sid))
    expect((await closed(stream)).at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
    expect(proc.isClosed).toBe(false)
    clock.advance(9999)
    expect(proc.isClosed).toBe(false)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: true, acpSessionId: "acp" })
    clock.advance(1)
    await tick()
    expect(proc.isClosed).toBe(true)
    expect(f.bridge.getState(sid)).toMatchObject({ connected: false, acpSessionId: null })
    expect(f.prompts).toHaveLength(1)
    expect(f.procs).toHaveLength(1)
    expect(f.store.get(`antigravity-acp:session:${sid}`)).toMatchObject(stored("acp"))

    const next = await f.open({ followUp: "explicit" })
    expect(f.procs).toHaveLength(2)
    const resumed = f.procs[1]
    expect(resumed.resumeSession.mock.calls.map(([request]) => request.sessionId)).toEqual(["acp"])
    expect(f.newSession).toHaveBeenCalledTimes(1)
    expect(f.prompts.slice(1)).toEqual([{ sessionId: "acp", blocks: [{ type: "text", text: "explicit" }] }])
    resumed.reply.resolve({ stopReason: "end_turn" })
    expectStop(await closed(next), "end_turn", false)
  }))

test("10s hung-proc retirement never retires a healthy successor", () =>
  guarded(async (f, clock) => {
    const first = await f.open()
    const old = f.procs[0]
    await promptly(f.bridge.handleInterrupt(sid))
    expect((await closed(first)).at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
    const staleTimer = clock.armed(10_000)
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
