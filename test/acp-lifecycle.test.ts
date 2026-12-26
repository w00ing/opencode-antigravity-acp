import { expect, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import { performance as nodePerformance } from "node:perf_hooks"
import { PassThrough } from "node:stream"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect } from "effect"
import {
  AcpProcess,
  type AcpContentBlock,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import { TEXT_ONLY_HANDOFF_HEADER } from "../src/history-sanitizer.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"
// Synthetic ACP v1 only: injected child (PassThrough + EventEmitter), no real spawn/host/network/credentials.
const SID = "ses-lifecycle", DIRECTORY = "/synthetic/repo", RELAY_URL = "http://127.0.0.1:1/synthetic-mcp"
const KEY = `antigravity-acp:session:${SID}`, HANDOFF_KEY = `antigravity-acp:handoff:${SID}`
type Prompt = LanguageModelV3CallOptions["prompt"][number]
const FULL_CAPS = { mcpCapabilities: { http: true }, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {} } }
const initReply = (caps: Record<string, unknown> = FULL_CAPS) => ({ protocolVersion: 1, agentCapabilities: caps })
const MODEL_OPTIONS = [{ value: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" }, { value: "gemini-4-neon", name: "Gemini 4 Neon" }]
const THOUGHT_OPTIONS = [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }]
const MODE_OPTIONS = [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }, { value: "accept-edits", name: "Accept Edits" }, { value: "plan", name: "Plan" }]
const PERMISSION_OPTIONS = [
  { optionId: "yes-always", name: "Always allow", kind: "allow_always" },
  { optionId: "yes-once", name: "Allow once", kind: "allow_once" },
  { optionId: "no-once", name: "Reject once", kind: "reject_once" },
  { optionId: "no-always", name: "Always reject", kind: "reject_always" },
]
function configOptions(values: { model: string; thought_level: string; mode: string }) {
  const base = { description: "Synthetic", type: "select" }
  return [
    { ...base, id: "model", name: "Model", category: "model", currentValue: values.model, options: MODEL_OPTIONS },
    { ...base, id: "thought_level", name: "Reasoning effort", category: "thought_level", currentValue: values.thought_level, options: THOUGHT_OPTIONS },
    { ...base, id: "mode", name: "Mode", category: "mode", currentValue: values.mode, options: MODE_OPTIONS },
  ]
}
const text = (value: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } })
function installClock(start: number) {
  let now = start
  const original = [globalThis.performance.now, nodePerformance.now] as const
  globalThis.performance.now = () => now
  nodePerformance.now = () => now
  return {
    advance(ms: number) { now += ms },
    restore() { globalThis.performance.now = original[0]; nodePerformance.now = original[1] },
  }
}
async function eventually(check: () => boolean, label: string, timeoutMs = 1500) {
  for (const start = Date.now(); !check(); await new Promise((resolve) => setTimeout(resolve, 2))) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`)
  }
}
const settle = () => new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), 0))
async function readAll(stream: ReadableStream<Part>): Promise<Part[]> {
  const reader = stream.getReader()
  const parts: Part[] = []
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return parts
      parts.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}
function expectFinish(parts: Part[], raw = "end_turn") {
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw } })
}
function expectLocalStop(parts: Part[]) {
  expect(parts.some((part) => part.type === "error")).toBe(false)
  const finish = parts.at(-1)
  expect(finish).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
  if (finish?.type === "finish") expect(finish.finishReason.raw).not.toBe("end_turn")
}
function makeHarness(options: AcpProcessOptions, nextId: () => string) {
  const wire: any[] = []
  const prompts: { id: number; params: { sessionId: string; prompt: AcpContentBlock[] }; answered: boolean }[] = []
  const handlers = new Map<string, (params: any) => unknown>()
  const values = { model: "gemini-4-neon-high", thought_level: "high", mode: "default" }
  const stdin = new PassThrough().setEncoding("utf8")
  const stdout = new PassThrough()
  let exited = false, sessionId = "", child: ChildProcessWithoutNullStreams
  const send = (message: unknown) => { if (!stdout.destroyed) stdout.write(Buffer.from(`${JSON.stringify(message)}\n`)) }
  const exit = () => {
    if (exited) return
    exited = true
    child.exitCode = 0
    child.emit("exit", 0, null)
    child.emit("close", 0, null)
  }
  const update = (value: AcpSessionUpdate, target = sessionId) =>
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: target, update: value } })
  const permission = (id: number, toolName: string) =>
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: `tool-${id}`, name: toolName, kind: "execute", title: "Synthetic tool" }, options: PERMISSION_OPTIONS,
    } })
  const attend = (index: number) => {
    const pending = prompts[index]
    if (!pending || pending.answered) throw new Error(`No unanswered prompt at ${index}`)
    pending.answered = true
    return pending
  }
  const replyPrompt = (index = 0, result: AcpPromptResult = { stopReason: "end_turn" }) =>
    send({ jsonrpc: "2.0", id: attend(index).id, result })
  const failPrompt = (index: number, code: number, message: string) =>
    send({ jsonrpc: "2.0", id: attend(index).id, error: { code, message } })
  const sessionPayload = (id: string) => ({
    sessionId: id, configOptions: configOptions(values),
    modes: { currentModeId: values.mode, availableModes: MODE_OPTIONS.map((o) => ({ id: o.value, name: o.name })) },
  })
  const defaultReply = async (method: string, params: any): Promise<unknown> => {
    if (method === "initialize") return initReply()
    if (method === "session/new") return sessionPayload((sessionId = nextId()))
    if (method === "session/resume") return sessionPayload((sessionId = String(params?.sessionId ?? "")))
    if (method === "session/set_config_option") {
      values[String(params?.configId) as keyof typeof values] = String(params?.value)
      return { configOptions: configOptions(values) }
    }
    return {}
  }
  const handle = async (message: any) => {
    wire.push(message)
    const { method, id, params } = message
    if (typeof method !== "string") return
    if (id === undefined) {
      if (method !== "session/cancel") return
      for (const pending of prompts.filter((p) => !p.answered && p.params.sessionId === params?.sessionId)) {
        pending.answered = true
        queueMicrotask(() => send({ jsonrpc: "2.0", id: pending.id, result: { stopReason: "cancelled" } }))
      }
      return
    }
    if (method === "session/prompt") return void prompts.push({ id, params, answered: false })
    try {
      let result = handlers.has(method) ? await handlers.get(method)!(params) : undefined
      if (result === undefined) result = await defaultReply(method, params)
      send({ jsonrpc: "2.0", id, result })
    } catch (err: any) {
      send({ jsonrpc: "2.0", id, error: { code: Number.isInteger(err?.code) ? err.code : -32603, message: String(err?.message ?? "synthetic error") } })
    }
  }
  child = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), exitCode: null, signalCode: null, kill: () => (exit(), true) }) as ChildProcessWithoutNullStreams
  stdin.on("data", (chunk: string) => { for (const line of chunk.split("\n")) if (line.trim()) void handle(JSON.parse(line)) })
  return {
    child, wire, prompts, exit, update, permission, replyPrompt, failPrompt,
    get sessionId() { return sessionId },
    on: (method: string, fn: (params: any) => unknown) => void handlers.set(method, fn),
  }
}
function fixture(options: {
  store?: Map<string, unknown>
  onStateChanged?: (sessionID: string) => void
  onProc?: (harness: ReturnType<typeof makeHarness>, index: number) => void
} = {}) {
  resetSharedCatalogForTests()
  const store = options.store ?? new Map<string, unknown>(), asserts: any[] = [], procs: ReturnType<typeof makeHarness>[] = []
  let permissionFn: (input: any) => unknown = () => Effect.void, seq = 0, disposed = false
  const ctx: any = {
    options: {},
    permission: { assert: (input: any) => (asserts.push(input), permissionFn(input)) },
    session: { get: () => Effect.succeed({ location: { directory: DIRECTORY } }), update: () => Effect.void },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => store.delete(key)),
    },
  }
  const bridge = new SessionBridgeManager(ctx, DIRECTORY, options.onStateChanged, {
    discoverModels: async () => [], readPreamble: () => undefined,
    createProc: (procOptions: AcpProcessOptions) => {
      const harness = makeHarness(procOptions, () => `acp-${++seq}`)
      options.onProc?.(harness, procs.length)
      procs.push(harness)
      return new AcpProcess(procOptions, harness.child)
    },
  })
  bridge.mcpRelay.start = bridge.mcpRelay.stop = async () => {}
  bridge.mcpRelay.urlForSession = () => RELAY_URL
  bridge.mcpRelay.authHeaders = () => []
  const languageModel = bridge.createLanguageModel("gemini-4-neon")
  return {
    bridge, store, procs, asserts,
    state: () => bridge.getState(SID),
    async open(input: string | Prompt[] = "CURRENT", openOptions: { signal?: AbortSignal } = {}) {
      const prompt: Prompt[] = typeof input === "string" ? [{ role: "user", content: [{ type: "text", text: input }] }] : input
      const { stream } = await languageModel.doStream({ prompt, headers: { "x-opencode-session-id": SID }, abortSignal: openOptions.signal })
      return stream
    },
    setPermission(fn: (input: any) => unknown) { permissionFn = fn },
    async dispose() {
      if (disposed) return
      disposed = true
      try { await bridge.disposeAll() } finally { for (const harness of procs) harness.exit(); resetSharedCatalogForTests() }
    },
  }
}
async function withFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>, options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options)
  try { await run(f) } finally { await f.dispose() }
}
test("lifecycle timing uses monotonic dispatch time, ignores non-meaningful updates, and resets on the next turn", async () => {
  const clock = installClock(10_000)
  const initGate = Promise.withResolvers<void>()
  try {
    await withFixture(async (f) => {
      const opening = f.open("CURRENT")
      await eventually(() => (f.procs[0]?.wire.length ?? 0) > 0, "initialize in flight")
      expect(f.state()).toMatchObject({ phase: "preparing", waitMs: null, firstUpdateMs: null })
      clock.advance(45)
      initGate.resolve()
      const stream = await opening
      const harness = f.procs[0]
      await eventually(() => harness.prompts.length === 1, "first dispatch")
      clock.advance(12)
      expect(f.state()).toMatchObject({ phase: "waiting", waitMs: 12, firstUpdateMs: null })
      harness.update({ sessionUpdate: "usage_update", used: 12, size: 100 })
      harness.update(text(""))
      harness.update(text("WRONG_SESSION_TOKEN"), "acp-not-this-session")
      await settle()
      expect(f.state()).toMatchObject({ phase: "waiting", waitMs: 12, firstUpdateMs: null })
      clock.advance(7)
      harness.update(text("FIRST MEANINGFUL"))
      await eventually(() => f.state().phase === "started", "started")
      expect(f.state()).toMatchObject({ phase: "started", waitMs: null, firstUpdateMs: 19 })
      clock.advance(8)
      harness.update(text("another token"))
      await settle()
      expect(f.state().firstUpdateMs).toBe(19)
      harness.replyPrompt(0)
      expectFinish(await readAll(stream))
      await eventually(() => f.state().phase === null, "idle")
      const next = await f.open("NEXT TURN")
      await eventually(() => harness.prompts.length === 2, "second dispatch")
      clock.advance(5)
      expect(f.state()).toMatchObject({ phase: "waiting", firstUpdateMs: null, waitMs: 5 })
      harness.update(text("SECOND"))
      await eventually(() => f.state().phase === "started", "second started")
      expect(f.state()).toMatchObject({ firstUpdateMs: 5, waitMs: null })
      harness.replyPrompt(1)
      expectFinish(await readAll(next))
    }, {
      onProc(harness) {
        harness.on("initialize", () => initGate.promise.then(initReply))
      },
    })
  } finally {
    clock.restore()
  }
})
test("onStateChanged is bounded per state change, not per token", async () => {
  const calls: string[] = []
  await withFixture(async (f) => {
    const stream = await f.open("BOUNDED")
    const harness = f.procs[0]
    await eventually(() => harness.prompts.length === 1, "dispatch")
    harness.update(text("first"))
    await eventually(() => f.state().phase === "started", "started")
    const before = calls.length
    for (let i = 0; i < 60; i++) harness.update(text(`token-${i}`))
    await settle()
    expect(calls.length - before).toBeLessThanOrEqual(2)
    expect(calls.length).toBeLessThanOrEqual(12)
    expect(new Set(calls)).toEqual(new Set([SID]))
    harness.replyPrompt(0)
    await readAll(stream)
  }, { onStateChanged: (id) => calls.push(id) })
})
test("cancel is a notification and prompt errors clear live state; later turns recover", () =>
  withFixture(async (f) => {
    const abort = new AbortController()
    const stream = await f.open("CANCEL", { signal: abort.signal })
    const harness = f.procs[0]
    await eventually(() => harness.prompts.length === 1, "dispatch")
    harness.update(text("partial"))
    await eventually(() => f.state().phase === "started", "started")
    const firstUpdateMs = f.state().firstUpdateMs
    abort.abort()
    expect((await readAll(stream)).at(-1)).toMatchObject({ type: "error" })
    await eventually(() => harness.wire.some((m) => m.method === "session/cancel"), "cancel on the wire")
    const cancels = harness.wire.filter((m) => m.method === "session/cancel")
    expect(cancels[0].id).toBeUndefined()
    expect(cancels[0].params).toEqual({ sessionId: harness.sessionId })
    expect(f.state()).toMatchObject({ phase: null, waitMs: null, busy: false, firstUpdateMs })
    const failing = await f.open("ERROR")
    await eventually(() => harness.prompts.length === 2, "error dispatch")
    harness.failPrompt(1, -32603, "SYNTHETIC_UPSTREAM_FAILURE")
    expect((await readAll(failing)).at(-1)).toMatchObject({ type: "error" })
    expect(f.state()).toMatchObject({ phase: null, waitMs: null, busy: false })
    const next = await f.open("RECOVERED")
    await eventually(() => harness.prompts.length === 3, "recovered dispatch")
    harness.update(text("RECOVERED"))
    await eventually(() => f.state().phase === "started", "recovered started")
    harness.replyPrompt(2)
    expectFinish(await readAll(next))
  }))
test("exit clears live state, reconnect resumes the stored id, and stale process updates are ignored", () =>
  withFixture(async (f) => {
    const stream = await f.open("EXIT")
    const old = f.procs[0]
    await eventually(() => old.prompts.length === 1, "dispatch")
    old.update(text("BEFORE EXIT"))
    await eventually(() => f.state().phase === "started", "started")
    const firstUpdateMs = f.state().firstUpdateMs
    old.exit()
    expectFinish(await readAll(stream), "acp_transport_lost")
    await eventually(() => f.state().phase === null, "cleared after exit")
    expect(f.state()).toMatchObject({ waitMs: null, connected: false, busy: false, firstUpdateMs })
    const next = await f.open("RECONNECT")
    await eventually(() => f.procs.length === 2 && f.procs[1].prompts.length === 1, "reconnect dispatch")
    const fresh = f.procs[1]
    expect(fresh.wire.find((m) => m.method === "session/resume")?.params).toMatchObject({ sessionId: "acp-1" })
    expect(f.state()).toMatchObject({ phase: "waiting", firstUpdateMs: null })
    const stale = JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-1", update: text("STALE_PROCESS_TOKEN") } })
    old.child.stdout.emit("data", Buffer.from(`${stale}\n`))
    fresh.update(text("WRONG_ID_TOKEN"), "acp-stale")
    await settle()
    expect(f.state()).toMatchObject({ phase: "waiting", firstUpdateMs: null })
    fresh.update(text("FRESH"))
    await eventually(() => f.state().phase === "started", "fresh started")
    fresh.replyPrompt(0)
    expectFinish(await readAll(next))
  }))
test("permissions require an explicit host assertion even in auto for mcp_oc_ tools and only select allow_once/reject_once", () =>
  withFixture(async (f) => {
    const stream = await f.open("PERMISSIONS")
    const harness = f.procs[0]
    await eventually(() => harness.prompts.length === 1, "dispatch")
    expect(f.state().mode).toBe("auto")
    const pending: Array<{ resolve: () => void; reject: () => void }> = []
    f.setPermission(() => Effect.promise(() => new Promise<void>((resolve, reject) => pending.push({ resolve, reject: () => reject(new Error("SYNTHETIC_DENIED")) }))))
    const reply = (id: number) => harness.wire.find((m) => m.id === id && m.method === undefined)?.result
    harness.permission(1001, "mcp_oc_execute")
    await eventually(() => pending.length === 1, "host assertion for mcp_oc_")
    expect(f.asserts[0].metadata.tool).toBe("mcp_oc_execute")
    expect(reply(1001)).toBeUndefined()
    await expect(f.bridge.resetIdleSession(SID)).rejects.toThrow()
    pending[0].reject()
    await eventually(() => reply(1001) !== undefined, "denied reply")
    expect(reply(1001)).toEqual({ outcome: { outcome: "selected", optionId: "no-once" } })
    harness.permission(1002, "run_command")
    await eventually(() => pending.length === 2, "host assertion for native tool")
    pending[1].resolve()
    await eventually(() => reply(1002) !== undefined, "approved reply")
    expect(reply(1002)).toEqual({ outcome: { outcome: "selected", optionId: "yes-once" } })
    expect(JSON.stringify(harness.wire)).not.toMatch(/yes-always|no-always/)
    harness.replyPrompt(0)
    expectFinish(await readAll(stream))
  }))
test("resetIdleSession rejects a busy turn, resets when idle, and handoff filters historical control lines without mutating OpenCode messages", () =>
  withFixture(async (f) => {
    const first = await f.open("FIRST TURN")
    const firstHarness = f.procs[0]
    await eventually(() => firstHarness.prompts.length === 1, "first dispatch")
    await expect(f.bridge.resetIdleSession(SID)).rejects.toThrow()
    expect(f.state()).toMatchObject({ busy: true, connected: true, acpSessionId: "acp-1", phase: "waiting" })
    firstHarness.update(text("STILL LIVE"))
    await eventually(() => f.state().phase === "started", "still active after rejected reset")
    firstHarness.replyPrompt(0)
    expectFinish(await readAll(first))
    await eventually(() => !f.state().busy, "first idle")
    expect(await f.bridge.resetIdleSession(SID)).toMatchObject({ sessionID: SID, acpSessionId: null, connected: false, busy: false, phase: null, waitMs: null, firstUpdateMs: null })
    expect(f.store.has(KEY)).toBe(false)

    const histImages = Array.from({ length: 12 }, (_, i) => ({
      type: "file" as const, mediaType: i % 2 ? "image/jpeg" : "image/png",
      data: Buffer.alloc(24 * 1024, 65 + i).toString("base64"), filename: `hist-${i}.png`,
    }))
    const histPdf = { type: "file" as const, mediaType: "application/pdf", data: Buffer.alloc(48 * 1024, 80).toString("base64"), filename: "HIST_FILE_SECRET.pdf" }
    const latestImage = Buffer.alloc(64 * 1024, 90).toString("base64")
    const currentRaw = `CURRENT_RAW_NEEDLE_${"c".repeat(17_000)}`
    const history: Prompt[] = [
      { role: "user", content: [{ type: "text", text: `OLD_HUGE_TEXT_SECRET_${"o".repeat(18_000)}` }, ...histImages, histPdf] },
      { role: "assistant", content: [
        { type: "reasoning", text: `HIST_REASONING_SECRET_${"r".repeat(9_000)}` },
        { type: "tool-call", toolCallId: "hist-call", toolName: "execute", input: JSON.stringify({ cmd: "HIST_TOOL_SECRET" }) },
        { type: "text", text: `OLD_ASSISTANT_HUGE_SECRET_${"a".repeat(18_000)}` },
      ] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "hist-call", toolName: "execute", output: { type: "text", value: `HIST_TOOL_RESULT_SECRET_${"t".repeat(9_000)}` } }] },
      { role: "user", content: [
        { type: "text", text: ["RECENT_USER_NEEDLE", "Hidden user control session_move({ id: 1 })", "RECENT_USER_SAFE_LINE"].join("\n") },
        { type: "file", mediaType: "image/jpeg", data: histImages[0].data, filename: "RECENT_HIST_IMG.jpg" },
      ] },
      { role: "assistant", content: [{ type: "text", text: ["RECENT_ASSISTANT_NEEDLE", "tools.opencode.session_move({ id: 2 })", "RECENT_ASSISTANT_SAFE_LINE"].join("\n") }], providerOptions: { "antigravity-acp": { acp: true } } },
    ]
    const handoffPrompt: Prompt[] = [...history, { role: "user", content: [{ type: "text", text: currentRaw }, { type: "file", mediaType: "image/png", data: latestImage, filename: "latest.png" }] }]
    const originalHandoff = structuredClone(handoffPrompt)
    const stream = await f.open(handoffPrompt)
    const handoffHarness = f.procs[1]
    await eventually(() => handoffHarness.prompts.length === 1, "handoff dispatch")
    const blocks = handoffHarness.prompts[0].params.prompt
    const textBlocks = blocks.filter((block) => block.type === "text")
    const historyBlock = textBlocks.find((block) => block.text.startsWith(TEXT_ONLY_HANDOFF_HEADER))
    expect(historyBlock!.text.length).toBeLessThanOrEqual(16_000)
    for (const kept of ["RECENT_USER_NEEDLE", "RECENT_USER_SAFE_LINE", "RECENT_ASSISTANT_NEEDLE", "RECENT_ASSISTANT_SAFE_LINE"]) expect(historyBlock!.text).toContain(kept)
    const serialized = JSON.stringify(blocks)
    for (const omitted of ["OLD_HUGE_TEXT_SECRET", "OLD_ASSISTANT_HUGE_SECRET", "HIST_REASONING_SECRET", "HIST_TOOL_SECRET", "HIST_TOOL_RESULT_SECRET", "HIST_FILE_SECRET", "hist-0.png", "RECENT_HIST_IMG.jpg", histImages[0].data.slice(0, 100), histPdf.data.slice(0, 100), "session_move", "tools.opencode."]) expect(serialized).not.toContain(omitted)
    expect(blocks.filter((block) => block.type === "image")).toEqual([{ type: "image", data: latestImage, mimeType: "image/png" }])
    expect(textBlocks.at(-1)).toEqual({ type: "text", text: currentRaw })
    expect(handoffPrompt).toEqual(originalHandoff)
    handoffHarness.replyPrompt(0)
    expectFinish(await readAll(stream))

    const thinPrompt: Prompt[] = [...handoffPrompt, { role: "assistant", content: [{ type: "text", text: "Fresh ACP answer" }], providerOptions: { "antigravity-acp": { acp: true } } }, { role: "user", content: [{ type: "text", text: "THIRD_THIN_NEEDLE" }] }]
    const next = await f.open(thinPrompt)
    await eventually(() => handoffHarness.prompts.length === 2, "next prompt dispatched")
    expect(handoffHarness.prompts[1].params.prompt).toEqual([{ type: "text", text: "THIRD_THIN_NEEDLE" }])
    handoffHarness.replyPrompt(1)
    expectFinish(await readAll(next))
  }))
test("unsupported capabilities and missing resume fail safely without unsupported requests or replacing the stored id", async () => {
  const image = Buffer.alloc(256, 7).toString("base64")
  const imagePrompt: Prompt[] = [{ role: "user", content: [{ type: "text", text: "IMAGE_BLOCKED" }, { type: "file", mediaType: "image/png", data: image, filename: "synthetic.png" }] }]
  const cases = [
    { caps: { ...FULL_CAPS, mcpCapabilities: { http: false } }, noNew: true },
    { caps: { ...FULL_CAPS, promptCapabilities: { image: false } }, input: imagePrompt, image },
    { caps: { ...FULL_CAPS, sessionCapabilities: { close: {} } }, stored: true, noNew: true },
  ]
  for (const testCase of cases) {
    await withFixture(async (f) => {
      const stream = await f.open(testCase.input ?? "BLOCKED")
      const harness = f.procs[0]
      expectLocalStop(await readAll(stream))
      expect(harness.wire.some((m) => m.method === "session/prompt")).toBe(false)
      if (testCase.noNew) expect(harness.wire.some((m) => m.method === "session/new" || m.method === "session/resume")).toBe(false)
      if (testCase.image) expect(JSON.stringify(harness.wire)).not.toContain(testCase.image)
      if (testCase.stored) expect(f.store.get(KEY)).toBe("acp-stored")
    }, {
      store: testCase.stored ? new Map([[KEY, "acp-stored"]]) : undefined,
      onProc: (harness) => harness.on("initialize", async () => initReply(testCase.caps)),
    })
  }
})
test("baseline resume failure preserves the stored id without a prompt, and a later turn resumes that id", async () => {
  let attempts = 0
  await withFixture(async (f) => {
    const first = await f.open("FIRST_ATTEMPT")
    const firstHarness = f.procs[0]
    expectLocalStop(await readAll(first))
    expect(firstHarness.wire.find((m) => m.method === "session/resume")?.params).toMatchObject({ sessionId: "acp-stored" })
    expect(firstHarness.wire.some((m) => m.method === "session/new" || m.method === "session/prompt")).toBe(false)
    expect(f.store.get(KEY)).toBe("acp-stored")
    await eventually(() => f.state().phase === null && !f.state().starting, "failed resume idle")
    const second = await f.open("SECOND_ATTEMPT")
    await eventually(() => f.procs.length === 2 && f.procs[1].prompts.length === 1, "retry dispatch")
    const secondHarness = f.procs[1]
    expect(secondHarness.wire.find((m) => m.method === "session/resume")?.params).toMatchObject({ sessionId: "acp-stored" })
    secondHarness.update(text("RESUMED"), "acp-stored")
    await eventually(() => f.state().phase === "started", "resumed started")
    secondHarness.replyPrompt(0)
    expectFinish(await readAll(second))
  }, {
    store: new Map([[KEY, "acp-stored"]]),
    onProc: (harness) => harness.on("session/resume", async () => {
      if (attempts++ === 0) throw Object.assign(new Error("SYNTHETIC_RESUME_FAILURE"), { code: -32001 })
    }),
  })
})
test("privacy timing is off by default and emits only sanitized prepare/first_update labels when enabled", async () => {
  const clock = installClock(20_000)
  const previousTiming = process.env.ANTIGRAVITY_ACP_TIMING
  const stderr = process.stderr
  const originalWrite = stderr.write
  const captured: string[] = []
  stderr.write = ((chunk: string | Uint8Array, ...args: any[]) => {
    const value = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")
    if (value.startsWith("[acp-timing]")) return captured.push(value), true
    return originalWrite.call(stderr, chunk, ...args)
  }) as typeof stderr.write
  try {
    delete process.env.ANTIGRAVITY_ACP_TIMING
    await withFixture(async (f) => {
      const stream = await f.open("PRIVATE_PROMPT_TOKEN_7f3a")
      const harness = f.procs[0]
      await eventually(() => harness.prompts.length === 1, "timing-off dispatch")
      harness.replyPrompt(0)
      expectFinish(await readAll(stream))
    })
    expect(captured).toEqual([])
    process.env.ANTIGRAVITY_ACP_TIMING = "1"
    const initGate = Promise.withResolvers<void>()
    await withFixture(async (f) => {
      const opening = f.open("PRIVATE_PROMPT_TOKEN_7f3a")
      await eventually(() => (f.procs[0]?.wire.length ?? 0) > 0, "timed initialize in flight")
      clock.advance(17)
      initGate.resolve()
      const stream = await opening
      const harness = f.procs[0]
      await eventually(() => harness.prompts.length === 1, "timed dispatch")
      clock.advance(9)
      harness.update(text("TIMED"))
      harness.replyPrompt(0)
      expectFinish(await readAll(stream))
    }, {
      onProc(harness) {
        harness.on("initialize", () => initGate.promise.then(initReply))
      },
    })
    const lines = captured.join("").split("\n").filter(Boolean)
    const sanitized = /^\[acp-timing\] (initialize|authenticate|session\/new|session\/resume|prepare|first_update)=(0|[0-9]+)ms$/
    for (const line of lines) expect(line).toMatch(sanitized)
    expect(lines).toContain("[acp-timing] prepare=17ms")
    expect(lines).toContain("[acp-timing] first_update=9ms")
    for (const sensitive of [SID, DIRECTORY, RELAY_URL, "PRIVATE_PROMPT_TOKEN_7f3a", "synthetic-mcp"]) expect(lines.join("\n")).not.toContain(sensitive)
  } finally {
    stderr.write = originalWrite
    if (previousTiming === undefined) delete process.env.ANTIGRAVITY_ACP_TIMING
    else process.env.ANTIGRAVITY_ACP_TIMING = previousTiming
    clock.restore()
  }
})
test("warm after idle reset followed by worker replacement preserves history through the shared store before the first send", async () => {
  const sharedStore = new Map<string, unknown>([[KEY, "acp-old"]])
  const workerA = fixture({ store: sharedStore })
  let workerB: ReturnType<typeof fixture> | undefined
  try {
    await workerA.bridge.resetIdleSession(SID)
    expect(sharedStore.has(KEY)).toBe(false)
    await workerA.bridge.warmSession(SID)
    await eventually(() => sharedStore.get(KEY) === "acp-1", "warm installs the fresh stored id")
    expect(workerA.procs[0].prompts).toHaveLength(0)
    expect(sharedStore.get(HANDOFF_KEY)).toBe("acp-1")
    await workerA.dispose()
    workerB = fixture({ store: sharedStore })
    const historyPrompt: Prompt[] = [
      { role: "user", content: [{ type: "text", text: "EARLIER_USER_TEXT" }] },
      { role: "assistant", content: [{ type: "text", text: "EARLIER_ASSISTANT_TEXT" }], providerOptions: { "antigravity-acp": { acp: true } } },
      { role: "user", content: [{ type: "text", text: "CURRENT_AFTER_REPLACEMENT" }] },
    ]
    const stream = await workerB.open(historyPrompt)
    const harness = workerB.procs[0]
    await eventually(() => harness.prompts.length === 1, "replacement dispatch")
    expect(harness.wire.find((m) => m.method === "session/resume")?.params).toMatchObject({ sessionId: "acp-1" })
    expect(harness.wire.some((m) => m.method === "session/new")).toBe(false)
    const blocks = harness.prompts[0].params.prompt
    const historyBlock = blocks.find((block) => block.type === "text" && block.text.startsWith(TEXT_ONLY_HANDOFF_HEADER))
    expect(historyBlock?.type === "text" ? historyBlock.text : "").toContain("EARLIER_USER_TEXT")
    expect(historyBlock?.type === "text" ? historyBlock.text : "").toContain("EARLIER_ASSISTANT_TEXT")
    expect(blocks.at(-1)).toEqual({ type: "text", text: "CURRENT_AFTER_REPLACEMENT" })
    harness.replyPrompt(0)
    expectFinish(await readAll(stream))
  } finally {
    await workerA.dispose()
    if (workerB) await workerB.dispose()
  }
})
