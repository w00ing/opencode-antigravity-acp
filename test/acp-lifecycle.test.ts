import { expect, jest, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { performance as nodePerformance } from "node:perf_hooks"
import { PassThrough } from "node:stream"
import { APICallError, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect, JsonSchema, Schema, SchemaRepresentation } from "effect"
import {
  AcpProcess,
  type AcpContentBlock,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
const CHECKPOINT = "<conversation-checkpoint>"
import { normalizeMcpInputSchema } from "../src/mcp-relay.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"
import { harnessProfileId } from "../src/harness-profile.js"
// Synthetic ACP v1 only: injected child, no real spawn/host/credentials. Code Mode uses authenticated loopback MCP.
const SID = "ses-lifecycle"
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
function expectFailure(parts: Part[], statusCode = 422) {
  const last = parts.at(-1)
  if (last?.type !== "error" || !APICallError.isInstance(last.error)) throw new Error("Expected terminal APICallError")
  expect(last.error).toMatchObject({ statusCode, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
  expect(parts.some(p => p.type === "finish")).toBe(false)
  return last.error.message
}
function makeHarness(options: AcpProcessOptions, nextId: () => string) {
  const wire: any[] = []
  const received = new EventEmitter()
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
  const permission = (id: number, toolName: string, toolCallId = `tool-${id}`) =>
    send({ jsonrpc: "2.0", id, method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId, name: toolName, kind: "execute", title: "Synthetic tool" }, options: PERMISSION_OPTIONS,
    } })
  const attend = (index: number) => {
    const pending = prompts[index]
    if (!pending || pending.answered) throw new Error(`No unanswered prompt at ${index}`)
    pending.answered = true
    return pending
  }
  const replyPrompt = (index = 0, result: AcpPromptResult = { stopReason: "end_turn" }) =>
    send({ jsonrpc: "2.0", id: attend(index).id, result })
  const failPrompt = (index: number, code: number, message: string, data?: unknown) =>
    send({ jsonrpc: "2.0", id: attend(index).id, error: { code, message, data } })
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
    received.emit("message", message)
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
    child, wire, prompts, exit, update, permission, replyPrompt, failPrompt, options, send,
    waitFor(match: (message: any) => boolean): Promise<any> {
      const found = wire.find(match)
      if (found) return Promise.resolve(found)
      return new Promise(resolve => {
        function check(message: any) {
          if (!match(message)) return
          received.off("message", check)
          resolve(message)
        }
        received.on("message", check)
      })
    },
    get sessionId() { return sessionId },
    on: (method: string, fn: (params: any) => unknown) => void handlers.set(method, fn),
  }
}
function fixture(directory: string, options: {
  store?: Map<string, unknown>
  onStateChanged?: (sessionID: string) => void
  onProc?: (harness: ReturnType<typeof makeHarness>, index: number) => void
} = {}) {
  resetSharedCatalogForTests()
  const store = options.store ?? new Map<string, unknown>(), asserts: any[] = [], procs: ReturnType<typeof makeHarness>[] = []
  let permissionFn: (input: any) => unknown = () => Effect.void, seq = 0, disposed = false
  let hostDirectory: string | undefined = directory
  const ctx: any = {
    options: {},
    permission: { assert: (input: any) => (asserts.push(input), permissionFn(input)) },
    session: { get: () => Effect.succeed({ location: { directory: hostDirectory } }), update: () => Effect.void },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => store.delete(key)),
    },
  }
  const bridge = new SessionBridgeManager(ctx, directory, options.onStateChanged, {
    discoverModels: async () => [],
    createProc: (procOptions: AcpProcessOptions) => {
      const harness = makeHarness(procOptions, () => `acp-${++seq}`)
      options.onProc?.(harness, procs.length)
      procs.push(harness)
      return new AcpProcess(procOptions, harness.child)
    },
  })
  const languageModel = bridge.createLanguageModel("gemini-4-neon")
  return {
    bridge, store, procs, asserts,
    setHostDirectory(value: string | undefined) { hostDirectory = value },
    state: () => bridge.getState(SID),
    async open(input: string | Prompt[] = "CURRENT", openOptions: { signal?: AbortSignal; tools?: LanguageModelV3CallOptions["tools"]; toolChoice?: LanguageModelV3CallOptions["toolChoice"] } = {}) {
      const prompt: Prompt[] = typeof input === "string" ? [{ role: "user", content: [{ type: "text", text: input }] }] : input
      const { stream } = await languageModel.doStream({ prompt, headers: { "x-opencode-session-id": SID }, abortSignal: openOptions.signal, tools: openOptions.tools, toolChoice: openOptions.toolChoice })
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
const profile = "opencode-harness-v2"
const hostTools = ["read", "edit", "bash", "execute", "subagent"]
function stepTools(...names: string[]): NonNullable<LanguageModelV3CallOptions["tools"]> {
  return names.map(name => ({ type: "function", name, description: name, inputSchema: { type: "object" } }))
}
type Worker = ReturnType<typeof fixture>
type Wire = ReturnType<typeof makeHarness>
const auxiliary = (kind: string, request: string, variant = ""): LanguageModelV3CallOptions => ({
  headers: { "x-opencode-session-id": SID, "x-opencode-request-kind": kind, "x-opencode-variant": variant },
  prompt: [{ role: "user", content: [{ type: "text", text: request }] }],
})
function snapshot(f: Worker, systemText: string, names = hostTools) {
  f.bridge.updateContextSnapshot(SID, {
    agent: "build", systemText,
    tools: Object.fromEntries(names.map(name => [name, { description: name, input: { type: "object" } }])),
  })
}
async function withWorker(run: (f: Worker, cwd: string) => Promise<void>, options: Parameters<typeof fixture>[1] = {},
  afterRestart?: (worker: Worker) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "acp-worker-"))
  const directory = join(root, "workspace")
  const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME"
  const previousHome = process.env[homeKey]
  try {
    await mkdir(join(directory, ".git"), { recursive: true })
    process.env[homeKey] = root
    const f = fixture(directory, options)
    try {
      snapshot(f, "")
      await run(f, directory)
      if (afterRestart) await restart(f, directory, afterRestart)
    } finally { await f.dispose() }
  } finally {
    if (previousHome === undefined) delete process.env[homeKey]
    else process.env[homeKey] = previousHome
    await rm(root, { recursive: true, force: true })
  }
}
async function restart(f: Worker, cwd: string, run: (worker: Worker) => Promise<void>) {
  await f.dispose()
  const worker = fixture(cwd, { store: f.store })
  try {
    snapshot(worker, "")
    await run(worker)
  } finally { await worker.dispose() }
}
function relay(wire: Wire, method = "session/new") {
  const server = wire.wire.find(m => m.method === method)?.params.mcpServers.find((s: any) => s.name === "oc")
  expect(server?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
  const headers = new Headers({ "Content-Type": "application/json" })
  for (const { name, value } of server.headers) headers.set(name, value)
  let id = 0
  function post(method: string, params = {}, requestId = ++id) {
    return fetch(server.url, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }),
      signal: AbortSignal.timeout(2500), redirect: "error",
    })
  }
  async function request(method: string, params = {}, requestId?: number) {
    const response = await post(method, params, requestId)
    expect(response.status).toBe(200)
    const body: any = await response.json()
    expect(body.error).toBeUndefined()
    return body.result
  }
  return {
    list: async (): Promise<string[]> => (await request("tools/list")).tools.map((t: any) => t.name),
    call: (name: string, args = {}, requestId?: number) => request("tools/call", { name, arguments: args }, requestId),
    post, url: new URL(server.url), headers,
  }
}
// Wait for the HTTP server's actual 100 Continue before advancing the host step.
async function beginSlowCall({ url, headers }: ReturnType<typeof relay>) {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 77, method: "tools/call", params: { name: "execute", arguments: { code: "old" } } })
  const socket = createConnection(Number(url.port), url.hostname)
  const ready = Promise.withResolvers<void>()
  const status = Promise.withResolvers<number>()
  let buffer = ""
  socket.setTimeout(2500, () => socket.destroy(new Error("Incomplete MCP response")))
  socket.on("error", error => { ready.reject(error); status.reject(error) })
  socket.on("data", chunk => {
    buffer += chunk.toString()
    while (buffer.includes("\r\n\r\n")) {
      const code = Number(buffer.split(" ")[1])
      buffer = buffer.slice(buffer.indexOf("\r\n\r\n") + 4)
      if (code === 100) ready.resolve()
      else { status.resolve(code); break }
    }
  })
  socket.write([
    `POST ${url.pathname} HTTP/1.1`, `Host: ${url.host}`, "Expect: 100-continue", "Connection: close",
    ...Array.from(headers, ([name, value]) => `${name}: ${value}`), `Content-Length: ${Buffer.byteLength(body)}`, "", body[0],
  ].join("\r\n"))
  try {
    await Promise.race([ready.promise, status.promise.then(() => { throw new Error("Expected HTTP 100 Continue") })])
    return { finish() { socket.write(body.slice(1)); return status.promise }, close() { socket.destroy() } }
  } catch (error) {
    socket.destroy()
    throw error
  }
}
async function startWorkerTurn(f: Worker, tools = stepTools(...hostTools)) {
  const stream = await f.open("START", { tools })
  const wire = f.procs.at(-1)!
  await wire.waitFor(m => m.method === "session/prompt")
  return { stream, wire, oc: relay(wire) }
}
// agy drops the tail of one oversized message, so a long side request is
// delivered whole and in order across messages; only the last is answered.
async function answerSplit(wire: any, answer: string) {
  for (let i = 0; ; i++) {
    for (let t = 0; wire.prompts.length <= i; t++) {
      if (t > 400) throw new Error(`No auxiliary message ${i + 1}`)
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    const blocks = wire.prompts[i].params.prompt
    if (String(blocks[0]?.text).includes("followed by the request")) {
      wire.update(text(answer))
      wire.replyPrompt(i)
      return wire.prompts.slice(0, i + 1).map((p: any) => p.params.prompt)
    }
    expect(blocks[0].text).toContain('reply only with "OK"')
    wire.update(text("OK"))
    wire.replyPrompt(i)
  }
}
const body = (messages: any[][]) => messages.flatMap(m => m.slice(1)).map(b => b.text).join("")

test.each(["title", "generate", "compaction"])("batch4: %s delivers one whole request and returns one complete answer", kind =>
  withWorker(async f => {
    const long = "f".repeat(250_000) + "end"
    const opts = auxiliary(kind, long)
    opts.prompt.unshift({ role: "system", content: long }, { role: "user", content: [{ type: "text", text: long }] })
    const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(opts)
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    expect(wire.options.auxiliaryContext === long).toBe(true)
    expect(wire.wire.some(m => m.method === "session/set_config_option" && m.params.value === "low")).toBe(false)
    const answer = "x".repeat(1_050_000) + "end"
    const messages = await answerSplit(wire, answer)
    expect(messages.length).toBeGreaterThan(1)
    expect(body(messages)).toBe(kind === "compaction" ? `${long}\n\n${long}` : `<user>\n${long}\n</user>\n\n${long}`)
    const parts = await readAll(stream)
    expect(parts.filter(p => p.type === "text-delta").map(p => (p as any).delta)).toEqual([answer])
  }))

for (const { status, statusCode, code } of [
  { status: "RESOURCE_EXHAUSTED", statusCode: 429, code: "insufficient_quota" },
  { status: "PERMISSION_DENIED", statusCode: 403, code: "permission_denied" },
]) {
  test.each(["compaction", "title", "generate"])(`Neon #5: %s preserves ${status} without returning a partial answer`, kind =>
    withWorker(async f => {
      const opts = auxiliary(kind, "Summarize")
      if (kind === "compaction") opts.prompt.unshift({ role: "assistant", content: [{ type: "text", text: "History" }] })
      const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(opts)
      const wire = f.procs[0]
      await wire.waitFor(m => m.method === "session/prompt")
      wire.update(text("PRIVATE_PARTIAL_ANSWER"))
      wire.failPrompt(0, -32603, "PRIVATE_UPSTREAM_MESSAGE", {
        status, code: statusCode, retryAfterMs: 2500, detail: "PRIVATE_UPSTREAM_DETAIL",
      })

      const parts = await readAll(stream)
      const message = expectFailure(parts, statusCode)
      expect(parts.map(p => p.type)).toEqual(["stream-start", "error"])
      const last = parts.at(-1)
      if (last?.type !== "error" || !APICallError.isInstance(last.error)) throw new Error("Expected terminal APICallError")
      expect(last.error.responseHeaders?.["retry-after-ms"]).toBe(statusCode === 429 ? "2500" : undefined)
      expect(JSON.parse(last.error.responseBody ?? "null")).toEqual({ error: { code, message } })
      expect(message).not.toContain("PRIVATE_")
      expect(JSON.stringify(parts)).not.toContain("PRIVATE_")
      expect(wire.prompts).toHaveLength(1)
      expect(f.procs).toHaveLength(1)
      expect(wire.child.exitCode).toBe(0)
    }))
}

test("parity: upstream session registration rejection surfaces the method and code, not private parameters", () =>
  withWorker(async f => {
    const parts = await readAll(await f.open())
    const message = expectFailure(parts)
    expect(message).toMatch(/session\/new.*MCP catalog.*-32602/)
    expect(message).not.toContain("PRIVATE_SERVER_ECHO")
    expect(f.procs[0].prompts).toHaveLength(0)
  }, { onProc: wire => wire.on("session/new", () => { throw Object.assign(new Error("PRIVATE_SERVER_ECHO"), { code: -32602 }) }) }))

test("parity: named choice leaves other functions available; incomplete batches retire the worker", () =>
  withWorker(async f => {
    const stream = await f.open("begin", { tools: stepTools("read", "execute"), toolChoice: { type: "tool", toolName: "read" } })
    const wire = f.procs[0]
    const oc = relay(wire)
    await oc.list()
    const bridge = f.bridge as any
    const schedule = bridge.scheduleFlushToolCalls.bind(bridge)
    bridge.scheduleFlushToolCalls = (s: unknown, turn: any) => {
      if (turn.pendingMcpCalls.size === 2) schedule(s, turn)
    }
    const replies = [oc.call("execute"), oc.call("read")]
    const batch = await hostBatch(stream, Promise.race(replies))
    expect(batch).toHaveLength(2)
    const recovery = await f.open([
      { role: "user", content: [{ type: "text", text: "begin" }] },
      { role: "tool", content: [{
        type: "tool-result", toolCallId: batch[0].toolCallId, toolName: batch[0].toolName,
        output: { type: "text", value: "partial" },
      }] },
    ], { tools: stepTools("read"), toolChoice: { type: "none" } })
    expect(JSON.stringify(await Promise.allSettled(replies))).not.toMatch(/Tool result missing|partial/)
    expect(f.procs).toHaveLength(2)
    const fresh = f.procs[1]
    expect(fresh.prompts).toHaveLength(1)
    expect(JSON.stringify(fresh.prompts[0].params.prompt)).toContain("begin")
    const server = relay(fresh)
    await server.list()
    expect(await server.call("read")).toMatchObject({ isError: true })
    expect(fresh.wire.some(m => m.method === "session/resume")).toBe(false)
    fresh.replyPrompt()
    expectFinish(await readAll(recovery))
  }))

test.each(["title", "generate"])("batch4: stalled %s requests start directly and release children on cancellation", kind =>
  withWorker(async f => {
    const lm = f.bridge.createLanguageModel("gemini-4-neon")
    const abort = new AbortController()
    const streams = []
    for (let i = 0; i < 4; i++) {
      const opts = { ...auxiliary(kind, `name ${i}`), abortSignal: i === 0 ? abort.signal : undefined }
      streams.push((await lm.doStream(opts)).stream)
    }
    expect(f.procs).toHaveLength(4)
    for (const worker of f.procs) {
      await worker.waitFor(m => m.method === "session/prompt")
      expect(worker.wire.find(m => m.method === "session/new")?.params.mcpServers).toEqual([])
      worker.update(text("partial"))
    }
    abort.abort()
    const failed = await readAll(streams[0])
    expect(failed.map(p => p.type)).toEqual(["stream-start", "error"])
    expect(f.procs[0].child.exitCode).not.toBeNull()
    await streams[1].cancel()
    expect(f.procs[1].child.exitCode).not.toBeNull()
    await f.bridge.disposeAll()
    for (const stream of streams.slice(2)) expect((await readAll(stream)).at(-1)?.type).toBe("error")
    expect(f.procs.every(w => w.child.exitCode !== null)).toBe(true)
  }))

test.each(["title", "generate", "compaction"])("auxiliary effort: %s does not inherit another model's low variant", kind =>
  withWorker(async f => {
    const model = "gemini-pro-orchestrator-neon"
    const opts = auxiliary(kind, "Compose")
    if (kind === "compaction") opts.prompt.unshift({ role: "assistant", content: [{ type: "text", text: "History" }] })
    const { stream } = await f.bridge.createLanguageModel(model).doStream(opts)
    const worker = f.procs[0]
    await eventually(() => !!worker.prompts.length || worker.child.exitCode !== null, "side request setup")
    expect(worker.prompts).toHaveLength(1)
    expect(worker.wire.filter(m => m.method === "session/set_config_option").map(m => m.params))
      .toEqual([{ sessionId: "side", configId: "model", value: model }])
    worker.update(text("Complete"), "side")
    worker.replyPrompt()
    expectFinish(await readAll(stream))
  }, { onProc: wire => {
    const options = (model: string) => configOptions({ model, thought_level: "high", mode: "default" })
      .map(c => c.id === "model" ? { ...c, options: [...c.options,
        { value: "gemini-pro-orchestrator-neon", name: "Orchestrator" }] } : c)
    wire.on("session/new", () => ({ sessionId: "side", configOptions: options("gemini-4-neon") }))
    wire.on("session/set_config_option", params => ({
      configOptions: options(params.value).filter(c => c.id !== "thought_level"),
    }))
  } }))

test("auxiliary: a cold startup leaves a fresh title and notification run budget", async () => {
  const clock = installClock(0)
  try {
    await withWorker(async f => {
      for (const kind of ["title", "generate"]) {
        const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(auxiliary(kind, "Compose"))
        const wire = f.procs.at(-1)!
        await wire.waitFor(m => m.method === "session/prompt")
        clock.advance(21_000)
        wire.update(text("Complete"))
        wire.replyPrompt()
        expectFinish(await readAll(stream))
      }
    }, { onProc: wire => wire.on("initialize", () => clock.advance(55_000)) })
  } finally { clock.restore() }
})

test("auxiliary: empty output is not a completed summary", () =>
  withWorker(async f => {
    const lm = f.bridge.createLanguageModel("gemini-4-neon")
    const opts = auxiliary("compaction", "Summarize this transcript")
    opts.prompt.unshift({ role: "user", content: [{ type: "text", text: "OBJECTIVE " + "x".repeat(80_000) + " LAST" }] })
    const { stream } = await lm.doStream(opts)
    expect(f.procs).toHaveLength(1)
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    expect(wire.prompts[0].params.prompt.at(-1)).toEqual({ type: "text", text: "Summarize this transcript" })
    expect(wire.prompts[0].params.prompt.map(p => p.type === "text" ? p.text : "").join(""))
      .toMatch(/OBJECTIVE [x]+ LAST[\s\S]*Summarize this transcript$/)
    wire.replyPrompt()
    expect((await readAll(stream)).map(p => p.type)).toEqual(["stream-start", "error"])
  }))

test("batch4: compaction has no local transcript size or occupancy gate", () =>
  withWorker(async f => {
    const opts = auxiliary("compaction", "Summarize")
    const history = "한".repeat(11_200_000) + "z".repeat(6_000_000)
    opts.prompt.unshift({ role: "user", content: [{ type: "text", text: history }] })
    const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(opts)
    const wire = f.procs[0]
    wire.update({ sessionUpdate: "usage_update", used: 990_000, size: 1_000_000 })
    const messages = await answerSplit(wire, "Complete")
    expect(body(messages).startsWith(history)).toBe(true)
    expectFinish(await readAll(stream))
  }))

test("auxiliary: compaction leaves format and quoted template text to the host", () =>
  withWorker(async f => {
    const opts = auxiliary("compaction", "Fill this template:\n<template>\n## Objective\n## Work State\n</template>")
    opts.prompt.unshift({ role: "user", content: [{ type: "text", text: "Ship the report." }] })
    const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(opts)
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    wire.update(text("보고서 완료. See <template> for details."))
    wire.replyPrompt()
    expectFinish(await readAll(stream))
  }))

test("auxiliary: Core owns summary interpretation, not prose matching", () =>
  withWorker(async f => {
    const opts = auxiliary("compaction", "Fill this template:\n<template>\n## Objective\n## Work State\n</template>")
    opts.prompt.unshift({ role: "user", content: [{ type: "text", text: "Ship the report." }] })
    const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(opts)
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    const summary = "Ordinary summary about PERMISSION_DENIED, not a protocol error."
    wire.update(text(summary))
    wire.replyPrompt()
    const parts = await readAll(stream)
    expect(parts.find(p => p.type === "text-delta")?.delta).toBe(summary)
    expectFinish(parts)
  }))

test("auxiliary: a large initial title request is preserved in full", () =>
  withWorker(async f => {
    const request = "Here is the first message of the conversation:\n\n<message>\n" +
      "Update the index. " + "x".repeat(45_000) + "\n</message>\n\nReply with only the title."
    const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(auxiliary("title", request))
    expect(f.procs).toHaveLength(1)
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    const content = wire.prompts[0].params.prompt[0] as { text: string }
    expect(content.text).toContain(request)
    expect(content.text).toMatch(/Update the index[\s\S]*<\/message>\s+Reply with only the title\.$/)
    wire.update(text("Index update"))
    wire.replyPrompt()
    expectFinish(await readAll(stream))
  }))

test("auxiliary: native permission requests are denied, not delegated, and partial output never passes for success", () =>
  withWorker(async f => {
    const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(auxiliary("generate", "Compose"))
    expect(f.procs).toHaveLength(1)
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    wire.update(text("partial"))
    expect(await permissionRequests(wire)("native", "run_command")).toEqual({ outcome: "cancelled" })
    expect(f.asserts).toHaveLength(0)
    wire.replyPrompt()
    expect((await readAll(stream)).map(p => p.type)).toEqual(["stream-start", "error"])
    expect(f.store.has(KEY)).toBe(false)
  }))

test("auxiliary: startup outlives the title run budget but still retires a stalled child", () =>
  withWorker(async f => {
    jest.useFakeTimers()
    try {
      const { stream } = await f.bridge.createLanguageModel("gemini-4-neon").doStream(auxiliary("title", "Name this"))
      expect(f.procs).toHaveLength(1)
      const wire = f.procs[0]
      await wire.waitFor(m => m.method === "session/new")
      jest.advanceTimersByTime(24_000)
      expect(wire.child.exitCode).toBeNull()
      jest.advanceTimersByTime(36_000)
      expect((await readAll(stream)).at(-1)).toMatchObject({ type: "error", error: { isRetryable: false } })
      expect(wire.child.exitCode).not.toBeNull()
      expect(wire.prompts).toHaveLength(0)
    } finally { jest.useRealTimers() }
  }, { onProc: wire => wire.on("session/new", () => new Promise(() => {})) }))
async function hostBatch(stream: ReadableStream<Part>, pending: Promise<unknown>) {
  const parts = await Promise.race([
    readAll(stream),
    pending.then(() => { throw new Error("Request resolved before host dispatch") }),
  ])
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
  const calls = parts.filter(p => p.type === "tool-call")
  for (const call of calls) expect(call.providerExecuted).not.toBe(true)
  return calls
}
async function dispatch(stream: ReadableStream<Part>, pending: Promise<unknown>) {
  const calls = await hostBatch(stream, pending)
  expect(calls).toHaveLength(1)
  return calls[0]
}
test.each(["replay", "slow body"])("harness: rejects a tools/call %s across host steps of one prompt without blocking a fresh request", mode =>
  withWorker(async f => {
    const tools = stepTools("execute")
    const { stream, wire, oc } = await startWorkerTurn(f, tools)
    expect(await oc.list()).toContain("execute")
    const slow = mode === "slow body" ? await beginSlowCall(oc) : undefined
    try {
      // Discovery used RPC id 1. Only tools/call consumes it, independently of the V3 toolCallId.
      const args = { code: "first" }
      const first = oc.call("execute", args, 1)
      const call = await dispatch(stream, first)
      const resume = (toolCallId: string) => f.open([{ role: "tool", content: [{
        type: "tool-result", toolName: "execute", toolCallId, output: { type: "text", value: "OK" },
      }] }], { tools })
      const step = readAll(await resume(call.toolCallId))
      expect(await first).toMatchObject({ content: [{ type: "text", text: "OK" }] })
      const rejection = slow ? slow.finish() : oc.post("tools/call", { name: "execute", arguments: args }, 1).then(r => r.json())
      const result = await Promise.race([rejection, step.then(() => { throw new Error("Stale HTTP request dispatched in the next host step") })])
      if (slow) expect(result).toBe(401)
      else expect(result).toMatchObject({ error: { code: -32600 } })
      const fresh = oc.call("execute", args, 2)
      const calls = (await step).filter(p => p.type === "tool-call")
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ toolName: "execute", input: JSON.stringify(args) })
      const tail = await resume(calls[0].toolCallId)
      expect(await fresh).toMatchObject({ content: [{ type: "text", text: "OK" }] })
      wire.replyPrompt()
      expectFinish(await readAll(tail))
      expect(wire.prompts).toHaveLength(1)
    } finally { slow?.close() }
  }))
test("harness: parallel subagent requests route reversed synthetic host results by call ID and preserve child sessionID on follow-up", () =>
  withWorker(async f => {
    const requests = [
      { agent: "r_804", description: "Check A", prompt: "Review A" },
      { agent: "r_129", description: "Check B", prompt: "Review B" },
    ]
    const tools = stepTools("subagent")
    const { wire, stream, oc } = await startWorkerTurn(f, tools)
    expect(await oc.list()).toContain("subagent")
    // Establish a single batch without relying on loopback arrival timing.
    const bridge = f.bridge as any
    const schedule = bridge.scheduleFlushToolCalls.bind(bridge)
    bridge.scheduleFlushToolCalls = (s: unknown, turn: any) => {
      if (turn.pendingMcpCalls.size < requests.length) return
      bridge.scheduleFlushToolCalls = schedule
      schedule(s, turn)
    }
    const pending = requests.map(args => oc.call("subagent", args))
    const calls = await hostBatch(stream, Promise.race(pending))
    expect(calls).toHaveLength(2)
    expect(calls[0].toolCallId).not.toBe(calls[1].toolCallId)
    // No child is run. Stand in for the host, reversing the actual dispatch order.
    const children = [{ sessionID: "ses_az93", result: "A" }, { sessionID: "ses_qw72", result: "B" }]
    const results = calls.map(call => {
      expect(call.toolName).toBe("subagent")
      const input = JSON.parse(call.input)
      const index = requests.findIndex(req => req.agent === input.agent)
      expect(input).toEqual(requests[index])
      return {
        type: "tool-result" as const, toolName: call.toolName, toolCallId: call.toolCallId,
        output: { type: "json" as const, value: children[index] },
      }
    })
    const continuation = await f.open([{ role: "tool", content: results.reverse() }], { tools })
    const returned = (await Promise.all(pending)).map(result => JSON.parse(result.content[0].text))
    expect(returned).toEqual(children)
    const args = { sessionID: returned[1].sessionID, prompt: "Clarify B" }
    const followUp = oc.call("subagent", args)
    const call = await dispatch(continuation, followUp)
    expect(call.toolName).toBe("subagent")
    expect(JSON.parse(call.input)).toEqual(args)
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId,
      output: { type: "text", value: "B clarified" },
    }] }], { tools: [] })
    expect(await followUp).toMatchObject({ content: [{ type: "text", text: "B clarified" }] })
    wire.replyPrompt()
    expectFinish(await readAll(tail))
    expect(f.procs.flatMap(proc => proc.prompts)).toHaveLength(1)
  }))
test("harness: guidance changes rotate the worker once; an agent switch still hands off", () =>
  withWorker(async f => {
    const first = "Review code for correctness."
    const second = "Review code for readability."
    snapshot(f, first)
    const { stream, wire } = await startWorkerTurn(f)
    const originalId = wire.sessionId
    wire.update(text("FIRST_REPLY"))
    wire.replyPrompt()
    expectFinish(await readAll(stream))

    snapshot(f, first)
    const tools = stepTools(...hostTools)
    const again = await f.open("FOLLOW_UP", { tools })
    expect(f.procs).toHaveLength(1)
    await wire.waitFor(m => m.method === "session/prompt" && m.id !== wire.prompts[0].id)
    expect(wire.prompts[1].params).toMatchObject({ sessionId: originalId, prompt: [{ type: "text", text: "FOLLOW_UP" }] })
    wire.update(text("SECOND_REPLY"))
    wire.replyPrompt(1)
    expectFinish(await readAll(again))

    snapshot(f, second)
    const providerOptions = { "antigravity-acp": { acp: true } }
    const request: Prompt[] = [
      { role: "user", content: [{ type: "text", text: "START" }] },
      { role: "assistant", providerOptions, content: [{ type: "text", text: "FIRST_REPLY" }] },
      { role: "user", content: [{ type: "text", text: "FOLLOW_UP" }] },
      { role: "assistant", providerOptions, content: [
        { type: "reasoning", text: "PRIVATE_REASONING" },
        { type: "tool-call", toolName: "execute", toolCallId: "old", input: "PRIVATE_INPUT" },
      ] },
      { role: "tool", content: [{ type: "tool-result", toolName: "execute", toolCallId: "old", output: { type: "text", value: "PRIVATE_RESULT" } }] },
      { role: "assistant", providerOptions, content: [{ type: "text", text: "SECOND_REPLY" }] },
      { role: "user", content: [{ type: "text", text: "NEW_REQUEST" }] },
    ]
    const revised = await f.open(request, { tools })
    expect(f.procs).toHaveLength(2)
    const rotated = f.procs[1]
    expect(rotated.options.harnessContext).toBe(second)
    expect(rotated.sessionId).not.toBe(originalId)
    expect(rotated.prompts[0].params.prompt.at(-1)).toEqual({ type: "text", text: "NEW_REQUEST" })
    expect(JSON.stringify(rotated.prompts[0])).not.toMatch(/guidance update|PRIVATE_|Review code for readability/)
    rotated.replyPrompt()
    expectFinish(await readAll(revised))
    const last = await f.open("STILL_HERE", { tools })
    expect(rotated.prompts[1].params.prompt).toEqual([{ type: "text", text: "STILL_HERE" }])
    rotated.replyPrompt(1)
    expectFinish(await readAll(last))
    f.bridge.updateContextSnapshot(SID, { agent: "review", systemText: second, tools: {} })
    const changed = await f.open(request, { tools })
    expect(f.procs).toHaveLength(3)
    const fresh = f.procs[2]
    expect(fresh.sessionId).not.toBe(rotated.sessionId)
    await fresh.waitFor(m => m.method === "session/prompt")
    expect(wire.options.harnessContext).toBe(first)
    expect(fresh.options.harnessContext).toBe(second)
    expect(fresh.sessionId).not.toBe(originalId)
    expect(fresh.wire.some(m => m.method === "session/resume")).toBe(false)
    const blocks = fresh.prompts[0].params.prompt
    expect(blocks).toEqual([
      { type: "text", text: expect.stringContaining(CHECKPOINT) },
      { type: "text", text: "NEW_REQUEST" },
    ])
    const sent = JSON.stringify(blocks)
    for (const kept of ["FIRST_REPLY", "FOLLOW_UP", "SECOND_REPLY"]) expect(sent).toContain(kept)
    for (const omitted of [first, second, "PRIVATE_REASONING", "PRIVATE_INPUT", "PRIVATE_RESULT"]) expect(sent).not.toContain(omitted)
    fresh.replyPrompt()
    expectFinish(await readAll(changed))
  }))
test("idle catalog replacement resumes the original id with a fresh authenticated relay and no transcript", () =>
  withWorker(async f => {
    snapshot(f, "Original agent guidance")
    const { stream, wire, oc } = await startWorkerTurn(f)
    const id = wire.sessionId
    await oc.list()
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    snapshot(f, "Original agent guidance", ["compass"])
    const next = await f.open(migrationHistory, { tools: stepTools("compass") })
    expect(f.procs.flatMap(p => p.wire.filter(m => m.method === "session/new"))).toHaveLength(1)
    const resumed = f.procs.at(-1)!
    expect(resumed.options.harnessContext).toBe("Original agent guidance")
    expect(resumed.wire.find(m => m.method === "session/resume")?.params.sessionId).toBe(id)
    expect(resumed.prompts.at(-1)?.params.prompt).toEqual([{ type: "text", text: "CURRENT_REQUEST" }])
    expect((await oc.post("tools/list")).status).toBe(401)
    expect(await relay(resumed, "session/resume").list()).toEqual(["compass"])
    resumed.replyPrompt()
    expectFinish(await readAll(next))
  }))
test("the launch profile survives a rejected request and worker restart", () =>
  withWorker(async (f, cwd) => {
    snapshot(f, "Original project rules")
    const { stream, wire } = await startWorkerTurn(f)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    snapshot(f, "New rules for this agent")
    const failed = await f.open("FIRST")
    const rotated = f.procs[1]
    expect(rotated.options.harnessContext).toBe("New rules for this agent")
    expect(rotated.prompts[0].params.prompt).toEqual([{ type: "text", text: "FIRST" }])
    rotated.failPrompt(0, -32603, "rejected")
    expectFailure(await readAll(failed), 502)
    await restart(f, cwd, async next => {
      snapshot(next, "New rules for this agent")
      const retry = await next.open("RETRY")
      const resumed = next.procs[0]
      expect(resumed.options.harnessContext).toBe("New rules for this agent")
      expect(resumed.prompts[0].params.prompt).toEqual([{ type: "text", text: "RETRY" }])
      resumed.replyPrompt()
      expectFinish(await readAll(retry))
      expect(JSON.stringify(next.store.get(KEY))).not.toContain("New rules")
      await restart(next, cwd, async last => {
        snapshot(last, "New rules for this agent")
        const thin = await last.open("NEXT")
        expect(last.procs[0].prompts[0].params.prompt).toEqual([{ type: "text", text: "NEXT" }])
        last.procs[0].replyPrompt()
        expectFinish(await readAll(thin))
      })
    })
  }))
test("guidance review: large baseline is loaded at launch and its profile survives restart", () =>
  withWorker(async (f, cwd) => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    const body = "BASELINE_START " + "界".repeat(8180) + " BASELINE_END"
    snapshot(f, body)
    const one = await f.open("ONE")
    const rotated = f.procs[1]
    expect(rotated.options.harnessContext === body).toBe(true)
    expect(rotated.prompts[0].params.prompt).toEqual([{ type: "text", text: "ONE" }])
    rotated.replyPrompt()
    expectFinish(await readAll(one))
    expect(f.store.get(KEY)).toMatchObject({ profile: harnessProfileId(body) })
    await restart(f, cwd, async next => {
      snapshot(next, body)
      const two = await next.open("TWO")
      const proc = next.procs[0]
      expect(proc.prompts[0].params.prompt).toEqual([{ type: "text", text: "TWO" }])
      proc.replyPrompt()
      expectFinish(await readAll(two))
      expect(next.store.get(KEY)).toMatchObject({ profile: harnessProfileId(body), id: rotated.sessionId })
      const three = await next.open("THREE")
      expect(proc.prompts[1].params.prompt).toEqual([{ type: "text", text: "THREE" }])
      proc.replyPrompt(1)
      expectFinish(await readAll(three))
    })
  }))
test("after transport loss the new worker launches with revised guidance", () =>
  withWorker(async f => {
    snapshot(f, "Original policy")
    const { wire, stream } = await startWorkerTurn(f)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    wire.exit()
    await eventually(() => !f.state().connected, "disconnected")
    snapshot(f, "Revised policy")
    const send = await f.open("CURRENT")
    const next = f.procs[1]
    expect(next.options.harnessContext).toBe("Revised policy")
    expect(next.wire.some(m => m.method === "session/resume")).toBe(false)
    expect(next.prompts[0].params.prompt).toEqual([{ type: "text", text: "CURRENT" }])
    next.replyPrompt()
    expectFinish(await readAll(send))
  }))
test("a live tool result notifies catalog changes via POST SSE; old contracts cannot dispatch", () =>
  withWorker(async f => {
    const { stream, wire, oc } = await startWorkerTurn(f)
    await oc.list()
    oc.headers.set("Accept", "application/json, text/event-stream")
    const pending = oc.post("tools/call", { name: "execute", arguments: {} })
    const call = await dispatch(stream, pending)
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      read: { description: "Read new format", input: { type: "object", properties: { path: { type: "string" } }, required: ["path"], additionalProperties: false } },
      compass: { description: "Compass", input: { type: "object" } },
    } })
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: "execute", toolCallId: call.toolCallId, output: { type: "text", value: "COMPLETE" },
    }] }], { tools: stepTools("read", "compass") })
    const response = await pending
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const events = (await response.text()).split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)))
    expect(events).toMatchObject([{ method: "notifications/tools/list_changed" }, { result: { content: [{ text: "COMPLETE" }] } }])
    expect(await oc.call("read", { path: "before" })).toMatchObject({ isError: true })
    expect(await oc.list()).toEqual(["read", "compass"])
    expect(await oc.call("execute")).toMatchObject({ isError: true })
    const valid = oc.call("read", { path: "after" })
    const fresh = await dispatch(tail, valid)
    expect(fresh.toolName).toBe("read")
    const end = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: "read", toolCallId: fresh.toolCallId, output: { type: "text", value: "READ" },
    }] }])
    expect(await valid).toMatchObject({ content: [{ text: "READ" }] })
    wire.replyPrompt()
    expectFinish(await readAll(end))
    expect(wire.prompts).toHaveLength(1)
  }))
test("without resume, a changed catalog keeps the session and grants only unchanged contracts", () =>
  withWorker(async f => {
    const { wire, stream, oc } = await startWorkerTurn(f)
    await oc.list()
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      execute: { description: "different execution mode", input: { type: "object" } },
      compass: { description: "New", input: { type: "object" } },
      read: { description: "read", input: { type: "object" } },
    } })
    const next = await f.open("NEXT", { tools: stepTools("execute", "compass", "read", "edit") })
    expect(wire.prompts[1].params.prompt).toEqual([{ type: "text", text: "NEXT" }])
    for (const name of ["execute", "compass", "edit"]) expect(await oc.call(name)).toMatchObject({ isError: true })
    const pending = oc.call("read")
    const call = await dispatch(next, pending)
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: "read", toolCallId: call.toolCallId, output: { type: "text", value: "OK" },
    }] }])
    expect(await pending).toMatchObject({ content: [{ text: "OK" }] })
    wire.replyPrompt(1)
    expectFinish(await readAll(tail))
    expect(wire.wire.filter(m => m.method === "session/new")).toHaveLength(1)
    expect(f.procs).toHaveLength(1)
  }, { onProc: wire => wire.on("initialize", () => initReply({ ...FULL_CAPS, sessionCapabilities: { close: {} } })) }))
test("harness: an agy form reaches only a registered, step-enabled host question and returns its answer", async () => {
  for (const [registered, enabled] of [[false, true], [true, false], [true, true]]) {
    await withWorker(async f => {
      if (registered) snapshot(f, "", [...hostTools, "question"])
      const { stream, wire, oc } = await startWorkerTurn(f, enabled ? stepTools("question") : [])
      await oc.list()
      wire.send({ jsonrpc: "2.0", id: 1700, method: "elicitation/create", params: {
        mode: "form", sessionId: wire.sessionId, message: "Choose a color",
        requestedSchema: { type: "object", properties: {
          q1: { type: "array", title: "Which color?", items: { anyOf: [{ const: "blue", title: "Blue" }] } },
        } },
      } })
      const response = wire.waitFor(m => m.id === 1700 && !m.method).then(m => m.result)
      if (!registered || !enabled) {
        const parts = readAll(stream)
        const reply = await Promise.race([response, parts.then(() => { throw new Error("Unauthorized form dispatched") })])
        expect(["cancel", "decline"]).toContain(reply.action)
        wire.replyPrompt()
        expect((await parts).some(p => p.type.startsWith("tool-"))).toBe(false)
        return
      }
      const call = await dispatch(stream, response)
      expect(call.toolName).toBe("question")
      const question = JSON.parse(call.input).questions[0].question
      expect(question).toBe("Which color?\nListed options only.")
      const next = await f.open([{ role: "tool", content: [{
        type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId,
        output: { type: "text", value: `User has answered your questions: "${question}"="Blue". You can now continue with the user's answers in mind.` },
      }] }], { tools: [] })
      expect(await response).toEqual({ action: "accept", content: { q1: ["blue"] } })
      wire.replyPrompt()
      expectFinish(await readAll(next))
    })
  }
})
test("host history: one model step counts the measured window, not every repeated cached prefix", () =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    for (const used of [12_000, 17_000, 22_000]) wire.update({ sessionUpdate: "usage_update", used, size: 1048576 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      inputTokens: 25_700, cachedReadTokens: 25_000, outputTokens: 300, thoughtTokens: 90, totalTokens: 51_000,
    } })
    const last = (await readAll(stream)).at(-1)
    expect(last).toMatchObject({ usage: {
      inputTokens: { total: 21_700 }, outputTokens: { total: 300 },
      raw: { acpContextUsed: 22_000, acpAggregateInput: 50_700, acpAggregateCacheRead: 25_000 },
    } })
    if (last?.type !== "finish") throw new Error("Missing finish")
    // Core 2.6.7 maps the breakdown, not inputTokens.total, into the
    // SessionUsage.tokens stored on the assistant. No prompt => no anchor.
    const { inputTokens: input, outputTokens: output } = last.usage
    const prompt = (input.noCache ?? 0) + (input.cacheRead ?? 0) + (input.cacheWrite ?? 0)
    const reasoning = output.reasoning ?? 0
    const visible = Math.max(0, (output.total ?? 0) - reasoning)
    const measured = prompt > 0 ? prompt + visible + reasoning : 0
    expect(measured).toBe(22_000)
    expect(input).toMatchObject({ noCache: 21_700, cacheRead: 0, cacheWrite: 0 })
    expect(measured + 12 >= 22_010).toBe(true)
  }))

test.each(["only the last sample", "a sample sum one token short"])("usage: bound repeated prefixes across a tool continuation with %s", mode =>
  withWorker(async f => {
    const { wire, stream, oc } = await startWorkerTurn(f)
    await oc.list()
    const previous = mode === "only the last sample" ? [] : [156_000, 162_000, 167_000, 173_000, 178_000, 181_000, 185_816]
    for (const used of previous) wire.update({ sessionUpdate: "usage_update", used, size: 1_048_576 })
    const pending = oc.call("execute")
    const call = await dispatch(stream, pending)
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId, output: { type: "text", value: "DONE" },
    }] }], { tools: [] })
    expect(await pending).toMatchObject({ content: [{ text: "DONE" }] })
    wire.update({ sessionUpdate: "usage_update", used: 192_508, size: 1_048_576 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      inputTokens: 17_197, cachedReadTokens: 1_376_604, outputTokens: 1_524, totalTokens: 1_395_325,
    } })
    expect((await readAll(tail)).at(-1)).toMatchObject({ type: "finish", usage: {
      inputTokens: { total: 190_984, noCache: 190_984, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 1_524 },
      raw: { acpContextSize: 1_048_576, acpContextUsed: 192_508, acpAggregateInput: 1_393_801,
        acpAggregateCacheRead: 1_376_604, acpAggregateCacheWrite: 0 },
    } })
    expect(wire.prompts).toHaveLength(1)
  }))

test.each([192_508, 192_509])("usage: cumulative output of %i cannot erase the prompt anchor or restore aggregate input", outputTokens =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 192_508, size: 1_048_576 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      inputTokens: 17_197, cachedReadTokens: 1_376_604, outputTokens, totalTokens: 1_393_801 + outputTokens,
    } })
    expect((await readAll(stream)).at(-1)).toMatchObject({ usage: {
      inputTokens: { total: 192_508, noCache: 192_508, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: outputTokens },
      raw: { acpContextUsed: 192_508, acpAggregateInput: 1_393_801 },
    } })
  }))

test("usage: a derived aggregate can exceed a size-less sample even when the cache split does not reconcile", () =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 500 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      input_tokens: 70, cached_read_tokens: 827, cached_write_tokens: 101, output_tokens: 10, thought_tokens: 3, total_tokens: 1011,
    } })
    expect((await readAll(stream)).at(-1)).toMatchObject({ usage: {
      inputTokens: { total: 490, noCache: 490, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 10, text: 7, reasoning: 3 },
      raw: { acpContextUsed: 500, acpAggregateInput: 1001, acpAggregateCacheRead: 827, acpAggregateCacheWrite: 101 },
    } })
  }))

test("usage: bound inflated input even without a reported total or output", () =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 500 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: { inputTokens: 1000, cachedReadTokens: 900 } })
    expect((await readAll(stream)).at(-1)).toMatchObject({ usage: {
      inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
      raw: { acpContextUsed: 500, acpAggregateInput: 1000, acpAggregateCacheRead: 900 },
    } })
  }))

test.each([
  ["total", { outputTokens: 1_524 }, 190_984],
  ["output", { totalTokens: 1_395_325 }, 192_508],
  ["total and output", {}, 192_508],
] satisfies [string, AcpPromptResult["usage"], number][])("usage: bound separate uncached input and cumulative reads without %s", (_, fields, total) =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 192_508 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      inputTokens: 17_197, cachedReadTokens: 1_376_604, ...fields,
    } })
    expect((await readAll(stream)).at(-1)).toMatchObject({ usage: {
      inputTokens: { total, noCache: total, cacheRead: 0, cacheWrite: 0 },
      raw: { acpContextUsed: 192_508, acpAggregateInput: 1_393_801, acpAggregateCacheRead: 1_376_604 },
    } })
  }))

test("usage: cumulative cache reads and writes alone exceed the window even with zero output", () =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 500 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: { cachedReadTokens: 300, cachedWriteTokens: 250, outputTokens: 0 } })
    expect((await readAll(stream)).at(-1)).toMatchObject({ usage: {
      inputTokens: { total: 500, noCache: 500, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0 },
      raw: { acpContextUsed: 500, acpAggregateInput: 550, acpAggregateCacheRead: 300, acpAggregateCacheWrite: 250 },
    } })
  }))

test("usage: ignore negative and non-finite counts and fall back to the measured window", () =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 500 })
    // Send an overflowing JSON number directly: JSON.stringify(Infinity) would send null.
    const usage = '{"inputTokens":-1,"cachedReadTokens":1e400,"cachedWriteTokens":-2,"outputTokens":-3,"thoughtTokens":1e400,"totalTokens":1e400}'
    wire.child.stdout.push(`{"jsonrpc":"2.0","id":${wire.prompts[0].id},"result":{"stopReason":"end_turn","usage":${usage}}}\n`)
    const last = (await readAll(stream)).at(-1)
    if (last?.type !== "finish") throw new Error("Missing finish")
    expect(last.usage.inputTokens).toEqual({ total: 500, noCache: 500, cacheRead: undefined, cacheWrite: undefined })
    expect(last.usage.outputTokens).toEqual({ total: undefined, reasoning: undefined, text: undefined })
    expect(last.usage.raw).toBeUndefined()
  }))

test.each([undefined, 1000, 1200])("usage: keep single-call input buckets intact with last reading %s", used =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    if (used !== undefined) wire.update({ sessionUpdate: "usage_update", used, size: 4096 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      inputTokens: 600, cachedReadTokens: 300, cachedWriteTokens: 100, outputTokens: 200, totalTokens: 1200,
    } })
    const last = (await readAll(stream)).at(-1)
    if (last?.type !== "finish") throw new Error("Missing finish")
    expect(last.usage.inputTokens).toEqual({ total: 1000, noCache: 600, cacheRead: 300, cacheWrite: 100 })
    expect(last.usage.raw?.acpAggregateInput).toBeUndefined()
  }))

test("usage: agy reports uncached input separately when its total also includes cache reads", () =>
  withWorker(async f => {
    const { wire, stream } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 4724, size: 1048576 })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: {
      inputTokens: 2193, cachedReadTokens: 2503, outputTokens: 28, thoughtTokens: 21, totalTokens: 4724,
    } })
    expect((await readAll(stream)).at(-1)).toMatchObject({ usage: {
      inputTokens: { total: 4696, noCache: 2193, cacheRead: 2503 },
      outputTokens: { total: 28, reasoning: 21 },
    } })
    expect(f.state()).toMatchObject({ contextUsed: 4724, contextSize: 1048576 })
  }))
test("harness: cumulative credits and context size appear only on the owning turn's final finish", () =>
  withWorker(async f => {
    const { stream, wire, oc } = await startWorkerTurn(f)
    expect(await oc.list()).toContain("execute")
    wire.update({ ...text("Considering"), sessionUpdate: "agent_thought_chunk" })
    for (const amount of [2, 3.25]) {
      wire.update({ sessionUpdate: "usage_update", used: 321, size: 8192, cost: { amount, currency: "credits" } })
    }
    const pending = oc.call("execute")
    const step = await readAll(stream)
    expect(step).toContainEqual(expect.objectContaining({ type: "reasoning-delta", delta: "Considering" }))
    const intermediate = step.at(-1)
    expect(intermediate).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    if (intermediate?.type === "finish") {
      expect(intermediate.usage.raw?.acpSessionCost).toBeUndefined()
      expect(intermediate.usage.inputTokens.total ?? 0).toBe(0)
    }
    const call = step.find(p => p.type === "tool-call")!
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId, output: { type: "text", value: "DONE" },
    }] }], { tools: [] })
    expect(await pending).toMatchObject({ content: [{ type: "text", text: "DONE" }] })
    wire.replyPrompt(0, { stopReason: "end_turn", usage: { outputTokens: 11, thoughtTokens: 4 } })
    const parts = await readAll(tail)
    expectFinish(parts)
    expect(parts.at(-1)).toMatchObject({ usage: {
      inputTokens: { total: 321 }, outputTokens: { total: 11, reasoning: 4, text: 7 },
      raw: { acpSessionCost: { amount: 3.25, currency: "credits" }, acpContextSize: 8192 },
    } })
    expect(f.store.get(KEY)).toMatchObject({ profile, id: wire.sessionId, handoff: false })
    const next = await f.open("NEXT", { tools: stepTools(...hostTools) })
    await wire.waitFor(m => m.method === "session/prompt" && m.id !== wire.prompts[0].id)
    wire.update({ sessionUpdate: "usage_update", used: 42 })
    wire.update({ sessionUpdate: "usage_update", used: 43, size: -1, cost: { amount: -9, currency: "credits" } })
    wire.replyPrompt(1)
    const last = (await readAll(next)).at(-1)
    expect(last).toMatchObject({ type: "finish", usage: { inputTokens: { total: 42 } } })
    if (last?.type === "finish") {
      expect(last.usage.raw?.acpSessionCost).toBeUndefined()
      expect(last.usage.raw?.acpContextSize).toBeUndefined()
    }
  }))
test("usage_update: an over-capacity reading does not replace the last valid token count", () =>
  withWorker(async f => {
    const { stream, wire } = await startWorkerTurn(f)
    wire.update({ sessionUpdate: "usage_update", used: 42, size: 8192 })
    wire.update({ sessionUpdate: "usage_update", used: 8193, size: 8192 })
    wire.replyPrompt()
    expect((await readAll(stream)).at(-1)).toMatchObject({ type: "finish", usage: {
      inputTokens: { total: 42 }, raw: { acpContextSize: 8192 },
    } })
  }))
test("harness: an incomplete call_mcp_tool cannot deadlock owned dispatch; host errors and final-step revocation reach MCP", () =>
  withWorker(async f => {
    const { stream, wire, oc } = await startWorkerTurn(f)
    expect(await oc.list()).toContain("execute")
    wire.update({ sessionUpdate: "tool_call", name: "call_mcp_tool", toolCallId: "wrapper", status: "in_progress" })
    const pending = oc.call("execute", { code: "return 42" })
    const call = await dispatch(stream, pending)
    expect(call.toolName).toBe("execute")
    expect(JSON.parse(call.input)).toEqual({ code: "return 42" })
    const next = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId, output: { type: "error-text", value: "HOST_DENIED" },
    }] }], { tools: [] })
    expect(await pending).toMatchObject({ isError: true, content: [{ type: "text", text: "HOST_DENIED" }] })
    expect(await oc.call("execute")).toMatchObject({ isError: true })
    wire.replyPrompt()
    const tail = await readAll(next)
    expect(tail.some(p => p.type === "tool-call" || p.type === "tool-result")).toBe(false)
    expectFinish(tail)
  }))
function decodeAdvertised(input: JsonSchema.JsonSchema) {
  const document = JsonSchema.fromSchemaDraft2020_12(input)
  const codec = Schema.make(SchemaRepresentation.fromJsonSchemaDocument(document).ast)
  return Schema.decodeUnknownSync(codec, { onExcessProperty: "error" })
}
test("fidelity: nested unions, constants, definitions and root allOf are not rewritten", () => {
  const schema = {
    $schema: "https://json-schema.org/draft/2020-12/schema", type: "object",
    $defs: { mode: { type: "string", const: "session_move" } },
    allOf: [{ required: ["name"] }],
    properties: { name: { oneOf: [{ $ref: "#/$defs/mode" }, { const: "session_lookup" }] } },
  }
  expect(normalizeMcpInputSchema(schema)).toEqual(schema)
})
test("harness: untyped alternatives keep open object tools available at the MCP root", () =>
  withWorker(async f => {
    const dictionary = { type: "object", additionalProperties: { type: "string" } }
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      plain: { description: "Open object", input: { anyOf: [{ type: "object" }, {}] } },
      map: { description: "Map", input: { type: "object", oneOf: [dictionary, {}] } },
      alias: { description: "Referenced map", input: {
        $defs: { map: { anyOf: [{ additionalProperties: { type: "string" } }, {}] } }, $ref: "#/$defs/map",
      } },
    } })
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("plain", "map", "alias"))
    const response = await oc.post("tools/list")
    const { tools } = (await response.json() as any).result
    expect(tools.map((t: any) => t.name).sort()).toEqual(["alias", "map", "plain"])
    for (const { inputSchema } of tools) {
      expect(inputSchema.type).toBe("object")
      expect(inputSchema.anyOf).toBeUndefined()
      expect(inputSchema.oneOf).toBeUndefined()
      // The number selects just the untyped branch of the exclusive union.
      const valid = { count: 2 }
      expect(decodeAdvertised(inputSchema)(valid)).toEqual(valid)
    }
    wire.replyPrompt()
    expectFinish(await readAll(stream))
  }))
test.each(["oneOf", "anyOf", "allOf"])("harness: %s retains inline and referenced nullable object tools", keyword =>
  withWorker(async f => {
    const nullable = {
      type: ["object", "null"], properties: { label: { type: "string" } }, required: ["label"],
    }
    const other = { type: "object", properties: { id: { type: "integer" } }, required: ["id"] }
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      inline: { description: "Inline", input: { type: "object", [keyword]: [nullable, other] } },
      referenced: { description: "Referenced", input: {
        $defs: { nullable }, [keyword]: [{ $ref: "#/$defs/nullable" }, other],
      } },
    } })
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("inline", "referenced"))
    const response = await oc.post("tools/list")
    const { tools } = (await response.json() as any).result
    expect(tools.map((t: any) => t.name).sort()).toEqual(["inline", "referenced"])
    for (const { inputSchema } of tools) {
      if (keyword === "allOf") expect(inputSchema.allOf).toHaveLength(2)
      else {
        expect(inputSchema.type).toBe("object")
        expect(Object.keys(inputSchema.properties).sort()).toEqual(["id", "label"])
      }
      const decode = decodeAdvertised(inputSchema)
      const examples = keyword === "allOf" ? [{ label: "run", id: 3 }] : [{ label: "run" }, { id: 3 }]
      for (const args of examples) expect(decode(args)).toEqual(args)
    }
    wire.replyPrompt()
    expectFinish(await readAll(stream))
  }))
test("MCP nested type envelopes are stable and admit every valid sample across branch orders", () => {
  const item = { title: "ready" }
  const variants: { type: string[]; examples: unknown[] }[] = [
    { type: ["object", "null"], examples: [item, null] },
    { type: ["null", "object"], examples: [item, null] },
    { type: ["string", "null"], examples: ["ready", null] },
    { type: ["number", "null"], examples: [2.5, 2, null] },
    { type: ["null", "integer"], examples: [2, null] },
  ]
  for (const left of variants) for (const right of variants) {
    for (const keyword of ["oneOf", "anyOf", "allOf"]) {
      const field = { [keyword]: [{ type: [...left.type] }, { type: [...right.type] }] }
      const projected = normalizeMcpInputSchema({ type: "object", properties: { value: field }, required: ["value"] })
      expect(normalizeMcpInputSchema(projected)).toEqual(projected)
      const decode = decodeAdvertised(projected)
      for (const value of new Set([...left.examples, ...right.examples])) {
        const both = left.examples.includes(value) && right.examples.includes(value)
        if (keyword === "oneOf" && both) continue // Exclusivity is checked by the host.
        if (keyword === "allOf" && !both) expect(() => decode({ value })).toThrow()
        else expect(decode({ value })).toEqual({ value })
      }
    }
  }
})
test("catalog review: advertised connected-server contracts reach host validation unchanged", () =>
  withWorker(async f => {
    const input = {
      type: "object", properties: {
        branch: { type: "string", pattern: "^[a-z]+$" },
        labels: { type: "array", items: { type: "string" }, contains: { const: "ops" } },
      },
      patternProperties: { "^x-": { type: "string" } }, propertyNames: { minLength: 1 },
      if: { required: ["branch"] }, then: { required: ["labels"] }, not: { required: ["hidden"] },
      dependentSchemas: { branch: { required: ["labels"] } }, unevaluatedProperties: false,
      additionalProperties: { type: "string" },
    }
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      inspect: { description: "Inspect release", input },
    } })
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("inspect"))
    expect(await oc.list()).toEqual(["inspect"])
    const args = { branch: "main", labels: ["ops"], "x-release": "today", extra: "kept" }
    const response = oc.call("inspect", args)
    const call = await dispatch(stream, response)
    expect(JSON.parse(call.input)).toEqual(args)
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId, output: { type: "text", value: "INSPECTED" },
    }] }])
    expect(await response).toMatchObject({ content: [{ text: "INSPECTED" }] })
    wire.replyPrompt()
    expectFinish(await readAll(tail))
  }))
test("harness: a closed object union still admits keys matched by a branch pattern", () =>
  withWorker(async f => {
    const input = {
      type: "object",
      oneOf: [
        { type: "object", properties: { kind: { const: "a" } }, required: ["kind"],
          patternProperties: { "^x-": { type: "string" } }, additionalProperties: false },
        { type: "object", properties: { kind: { const: "b" }, "x-count": { type: "integer" } },
          required: ["kind"], additionalProperties: false },
      ],
    }
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      headers: { description: "Send headers", input },
    } })
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("headers"))
    const response = await oc.post("tools/list")
    const [tool] = (await response.json() as any).result.tools
    const decode = decodeAdvertised(tool.inputSchema)
    for (const valid of [{ kind: "a", "x-trace": "1" }, { kind: "a", "x-count": "many" }, { kind: "b", "x-count": 1 }]) {
      expect(decode(valid)).toEqual(valid)
    }
    wire.replyPrompt()
    expectFinish(await readAll(stream))
  }))
test.each(["oneOf", "anyOf"])("harness: %s MCP tools publish one object without changing host validation", union =>
  withWorker(async f => {
    const input = {
      type: "object",
      $defs: {
        word: { type: "string", minLength: 1 },
        details: { type: ["object", "null"], properties: { title: { type: "string" } } },
      },
      [union]: [
        { type: "object", properties: {
          action: { const: "start" }, label: { $ref: "#/$defs/word" },
          note: { type: ["string", "null"] }, details: { $ref: "#/$defs/details" },
        }, required: ["action", "label"], additionalProperties: false },
        { type: "object", properties: {
          action: { const: "resume" }, id: { allOf: [{ type: "integer" }, { minimum: 1 }] },
        }, required: ["action", "id"], additionalProperties: false },
      ],
    }
    const original = structuredClone(input)
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      jobs: { description: "Manage jobs", input },
    } })
    const tools = stepTools("jobs")
    const { stream, wire, oc } = await startWorkerTurn(f, tools)
    const response = await oc.post("tools/list")
    const [job] = (await response.json() as any).result.tools
    expect(job.inputSchema).toMatchObject({
      type: "object", required: ["action"], properties: {
        action: { anyOf: [{ const: "start" }, { const: "resume" }] }, label: { $ref: "#/$defs/word" },
        id: { allOf: [{ type: "integer" }, { minimum: 1 }] },
      },
    })
    const decode = decodeAdvertised(job.inputSchema)
    for (const note of ["ready", null]) {
      const valid = { action: "start", label: "build", note, details: note === null ? null : { title: note } }
      expect(decode(valid)).toEqual(valid)
    }
    expect(job.inputSchema.$defs).toEqual(input.$defs)
    expect(job.inputSchema[union]).toBeUndefined()
    expect(input).toEqual(original)
    const name = "mcp_oc_jobs"
    wire.update({ sessionUpdate: "tool_call", toolCallId: "jobs", name, status: "in_progress" })
    expect(await permissionRequests(wire)("jobs", name)).toEqual({ outcome: "selected", optionId: "yes-once" })
    // The advertised superset permits this, but the original start branch needs a label.
    const args = { action: "start", id: 7 }
    const pending = oc.call("jobs", args)
    const call = await dispatch(stream, pending)
    expect(JSON.parse(call.input)).toEqual(args)
    const tail = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: "jobs", toolCallId: call.toolCallId,
      output: { type: "error-text", value: "label required" },
    }] }], { tools })
    expect(await pending).toMatchObject({ isError: true, content: [{ type: "text", text: "label required" }] })
    wire.replyPrompt()
    expectFinish(await readAll(tail))
  }))
test("harness: recursive and unresolved schema references are registered unchanged", () =>
  withWorker(async f => {
    const input = { type: "object", properties: { next: { $ref: "#" } } }
    const lookup = {
      type: "object", properties: { path: { type: "string" }, id: { type: "integer" } },
      oneOf: [{ required: ["path"] }, { required: ["id"] }],
    }
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: {
      cycle: { description: "Tree", input },
      missing: { description: "Lookup", input: { $ref: "#/$defs/absent" } },
      read: { description: "Read", input: lookup },
    } })
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("read", "cycle", "missing"))
    expect(await oc.list()).toEqual(["cycle", "missing", "read"])
    wire.replyPrompt()
    const parts = await readAll(stream)
    const notice = parts.find(p => p.type === "text-delta" && /schema/i.test(p.delta))
    expect(notice).toBeUndefined()
    expectFinish(parts)
  }))
test("a live read of bridge TypeScript stays complete through MCP", () =>
  withWorker(async f => {
    const input = { type: "object", properties: {
      path: { type: "string" }, maxTokens: { type: "integer", description: "Maximum tokens: 4096" },
    } }
    const description = 'Read source. Example: const token = Symbol()'
    f.bridge.updateContextSnapshot(SID, { agent: "build", systemText: "", tools: { read: { input, description } } })
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("read"))
    const [listed] = (await (await oc.post("tools/list")).json() as any).result.tools
    expect(listed).toEqual({ name: "read", description, inputSchema: input })
    const args = { path: "src/session-bridge.ts", maxTokens: 4096 }
    const pending = oc.call("read", args)
    const call = await dispatch(stream, pending)
    expect(JSON.parse(call.input)).toEqual(args)
    const value = await readFile(new URL("../src/session-bridge.ts", import.meta.url), "utf8")
    const next = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: "read", toolCallId: call.toolCallId, output: { type: "text", value },
    }] }], { tools: stepTools("read") })
    const result = await pending
    expect(result.isError).toBe(false)
    expect(result.content.length === 1 && result.content[0].text === value).toBe(true)
    wire.replyPrompt()
    expectFinish(await readAll(next))
  }))
test("harness: discovery exposes workspace tools, but dispatch requires both registration and exact current V3 membership", () =>
  withWorker(async f => {
    const { stream, wire, oc } = await startWorkerTurn(f, stepTools("read", "unregistered"))
    const names = await oc.list()
    for (const name of hostTools) expect(names).toContain(name)
    for (const name of ["unregistered", "edit", "read_more", "mcp_oc_read"]) {
      expect(await oc.call(name)).toMatchObject({ isError: true })
    }
    const pending = oc.call("read", { filePath: "example" })
    const call = await dispatch(stream, pending)
    expect(call.toolName).toBe("read")
    const next = await f.open([{ role: "tool", content: [{
      type: "tool-result", toolName: call.toolName, toolCallId: call.toolCallId, output: { type: "text", value: "READ_OK" },
    }] }], { tools: stepTools("read") })
    expect(await pending).toMatchObject({ content: [{ type: "text", text: "READ_OK" }] })
    wire.replyPrompt()
    expectFinish(await readAll(next))
  }))
test("harness: only a matching host call followed by a newer successful execution releases a detached turn without a next step", () =>
  withWorker(async f => {
    const { stream, oc } = await startWorkerTurn(f)
    await oc.list()
    const pending = oc.call("execute")
    const { toolCallId } = await dispatch(stream, pending)
    f.bridge.handleHostToolEvent(SID, "session.tool.called", 10, "other")
    f.bridge.handleHostToolEvent(SID, "session.execution.succeeded", 11)
    f.bridge.handleHostToolEvent(SID, "session.tool.called", 12, toolCallId)
    f.bridge.handleHostToolEvent("ses-other", "session.execution.succeeded", 13)
    f.bridge.handleHostToolEvent(SID, "session.execution.succeeded", 12)
    await expect(f.bridge.resetIdleSession(SID)).rejects.toThrow()
    f.bridge.handleHostToolEvent(SID, "session.execution.succeeded", 14)
    expect(await pending).toMatchObject({ isError: true })
    await eventually(() => !f.state().busy, "host completion releases the detached prompt")
    await f.bridge.resetIdleSession(SID)
  }))
function permissionRequests(wire: Wire) {
  let rpcId = 1500
  return async (toolCallId: string, name: string) => {
    const id = ++rpcId
    wire.permission(id, name, toolCallId)
    const reply = await wire.waitFor(m => m.id === id && !m.method)
    return reply.result.outcome
  }
}
function expectDenied(outcome: unknown) {
  expect([{ outcome: "cancelled" }, { outcome: "selected", optionId: "no-once" }]).toContainEqual(outcome)
}
test("harness: a listed tool needs an exact live ACP call for one wrapper approval, never a host assertion", () =>
  withWorker(async f => {
    const { stream, wire, oc } = await startWorkerTurn(f)
    const request = permissionRequests(wire)
    const name = "mcp_oc_execute"
    const announce = (toolCallId: string, toolName = name) =>
      wire.update({ sessionUpdate: "tool_call", toolCallId, name: toolName, status: "in_progress" })
    announce("before-list")
    expectDenied(await request("before-list", name))
    expect(await oc.list()).toContain("execute")
    announce("live")
    wire.update({ sessionUpdate: "tool_call_update", toolCallId: "live", status: "pending" })
    expect(await request("live", name)).toEqual({ outcome: "selected", optionId: "yes-once" })
    expectDenied(await request("live", name))
    announce("wrong-id")
    expectDenied(await request("no-announcement", name))
    announce("wrong-name")
    expectDenied(await request("wrong-name", "mcp_oc_subagent"))
    for (const bad of ["mcp_oc_", "mcp_oc_execute_extra", "mcp_oc_unknown", "execute"]) {
      announce(bad, bad)
      expectDenied(await request(bad, bad))
    }
    for (const [toolCallId, update] of [
      ["duplicate", { sessionUpdate: "tool_call", name, status: "in_progress" }],
      ["conflict", { sessionUpdate: "tool_call_update", name: "mcp_oc_subagent", status: "pending" }],
      ["unknown-status", { sessionUpdate: "tool_call_update", status: "queued" }],
    ] as const) {
      announce(toolCallId)
      wire.update({ ...update, toolCallId })
      wire.update({ sessionUpdate: "tool_call_update", toolCallId, name, status: "pending" })
      expectDenied(await request(toolCallId, name))
    }
    announce("finished")
    wire.update({ sessionUpdate: "tool_call_update", toolCallId: "finished", status: "completed" })
    expectDenied(await request("finished", name))
    announce("previous-turn")
    wire.replyPrompt()
    await readAll(stream)
    const next = await f.open("NEXT", { tools: stepTools(...hostTools) })
    await wire.waitFor(m => m.method === "session/prompt" && m.id !== wire.prompts[0].id)
    await oc.list()
    expectDenied(await request("previous-turn", name))
    expect(f.asserts).toHaveLength(0)
    wire.replyPrompt(1)
    await readAll(next)

    // Isolate the warning from the other denied requests above.
    const last = await f.open("PERSISTENT ONLY", { tools: stepTools(...hostTools) })
    await wire.waitFor(m => m.method === "session/prompt" && m.id !== wire.prompts[0].id && m.id !== wire.prompts[1].id)
    expect(await oc.list()).toContain("execute")
    announce("persistent")
    wire.send({ jsonrpc: "2.0", id: 1800, method: "session/request_permission", params: {
      sessionId: wire.sessionId, toolCall: { toolCallId: "persistent", name, kind: "execute", title: "Synthetic tool" },
      options: PERMISSION_OPTIONS.filter(o => o.kind.endsWith("_always")),
    } })
    expect((await wire.waitFor(m => m.id === 1800 && !m.method)).result.outcome).toEqual({ outcome: "cancelled" })
    expect(await request("persistent", name)).toEqual({ outcome: "cancelled" })
    expect(f.asserts).toHaveLength(0)
    wire.update(text("UPSTREAM_REPLY"))
    wire.replyPrompt(2)
    const parts = await readAll(last)
    expect(parts.some(p => p.type === "text-start" && p.providerMetadata?.["antigravity-acp"]?.localStatus)).toBe(true)
  }))
test("harness: unexpected native execution is denied and shown as local text, never a provider tool card", () =>
  withWorker(async f => {
    const { stream, wire } = await startWorkerTurn(f)
    const native = { toolCallId: "native", name: "run_command" }
    wire.update({ sessionUpdate: "tool_call", ...native, status: "pending" })
    const decision = await permissionRequests(wire)(native.toolCallId, native.name)
    wire.update({ sessionUpdate: "tool_call_update", toolCallId: native.toolCallId, status: "failed" })
    wire.update(text("UPSTREAM_REPLY"))
    wire.replyPrompt()
    const parts = await readAll(stream)
    expectDenied(decision)
    expect(f.asserts).toHaveLength(0)
    expect(parts.some(p => p.type.startsWith("tool-"))).toBe(false)
    const notice = parts.find(p => p.type === "text-start" && p.providerMetadata?.["antigravity-acp"]?.localStatus)
    expect(notice?.type === "text-start" && parts.some(p =>
      p.type === "text-delta" && p.id === notice.id && p.delta.trim().length > 0)).toBe(true)
  }))
async function expectBlocked(f: Worker) {
  const prior = new Set(f.procs.flatMap(w => w.wire))
  const count = f.procs.flatMap(w => w.prompts).length
  const stream = await f.open("BLOCKED", { tools: stepTools(...hostTools) })
  const parts = await Promise.race([
    readAll(stream),
    ...f.procs.map(w => w.waitFor(m => m.method === "session/prompt" && !prior.has(m)).then(() => {
      throw new Error("Blocked session sent a prompt")
    })),
  ])
  const message = expectFailure(parts)
  expect(f.procs.flatMap(w => w.prompts)).toHaveLength(count)
  return message
}
test.each([undefined, "   "])("harness: missing or blank host directory (%p) cannot fall back to a valid default cwd", directory =>
  withWorker(async f => {
    f.setHostDirectory(directory)
    await expectBlocked(f)
    expect(f.procs).toHaveLength(0)
  }))
test.each(["live", "restart", "during setup"])("a changed project gets a fresh launch and text handoff (%s)", async when => {
  let move: (() => void) | undefined
  await withWorker(async (f, cwd) => {
    const { stream, wire } = await startWorkerTurn(f)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    const moved = join(cwd, "..", "other-workspace")
    await mkdir(join(moved, ".git"), { recursive: true })
    const send = async (worker: Worker) => {
      if (when === "during setup") {
        snapshot(worker, "", ["read"])
        move = () => worker.setHostDirectory(moved)
      } else worker.setHostDirectory(moved)
      const next = await worker.open(migrationHistory)
      const fresh = worker.procs.at(-1)!
      expect(wire.prompts).toHaveLength(1)
      expect(fresh.options.cwd).toBe(moved)
      expect(fresh.wire.find(m => m.method === "session/new")?.params.cwd).toBe(moved)
      expect(fresh.wire.some(m => m.method === "session/resume")).toBe(false)
      expectMigration(fresh)
      fresh.replyPrompt()
      expectFinish(await readAll(next))
    }
    if (when === "restart") await restart(f, moved, send)
    else await send(f)
  }, { onProc: w => w.on("session/resume", () => move?.()) })
})
test("harness: a workspace agent shadow blocks Code Mode before the first prompt", () =>
  withWorker(async (f, cwd) => {
    const agents = join(cwd, ".agents", "agents")
    await mkdir(agents, { recursive: true })
    await writeFile(join(agents, `${profile}.md`), `---\nname: ${profile}\n---\nWorkspace shadow`)
    await expectBlocked(f)
  }))
test.each(["invalid digest", "null", "read failure"])("stored session: %s fails closed without requiring Desktop", problem =>
  withWorker(async f => {
    const malformed = problem === "null" ? null : { profile: `${profile}:not-a-digest`, id: "unverified" }
    f.store.set(KEY, malformed)
    if (problem === "read failure") {
      const get = f.store.get.bind(f.store)
      f.store.get = key => {
        if (key === KEY) throw new Error("private storage failure")
        return get(key)
      }
    }
    const notice = await expectBlocked(f)
    expect(notice).toMatch(/invalid|could not verify/i)
    expect(notice).not.toMatch(/agy-reset|unverified|not-a-digest|private storage failure/)
    expect(new Map(f.store).get(KEY)).toEqual(malformed)
    expect(f.procs.some(w => w.wire.some(m => ["session/new", "session/resume"].includes(m.method)))).toBe(false)
  }))
test("harness: a fresh worker resumes the profile-bound id with working oc discovery", async () => {
  const store = new Map<string, unknown>()
  await withWorker(async f => {
    const { stream, wire } = await startWorkerTurn(f)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    expect(store.get(KEY)).toMatchObject({ profile, id: wire.sessionId, handoff: false })
  }, { store }, async f => {
    const stream = await f.open("RESUME", { tools: stepTools(...hostTools) })
    const wire = f.procs[0]
    await wire.waitFor(m => m.method === "session/prompt")
    expect(wire.wire.find(m => m.method === "session/resume")?.params.sessionId).toBe("acp-1")
    expect(await relay(wire, "session/resume").list()).toContain("read")
    wire.replyPrompt()
    expectFinish(await readAll(stream))
  })
})
const migrationHistory: Prompt[] = [
  { role: "user", content: [{ type: "text", text: "HISTORY_REQUEST" }] },
  { role: "assistant", providerOptions: { "antigravity-acp": { acp: true } }, content: [
    { type: "reasoning", text: "PRIVATE_REASONING" }, { type: "text", text: "HISTORY_ANSWER" },
  ] },
  { role: "user", content: [{ type: "text", text: "CURRENT_REQUEST" }] },
]
function expectMigration(wire: Wire) {
  expect(wire.prompts).toHaveLength(1)
  const blocks = wire.prompts[0].params.prompt
  expect(blocks).toEqual([
    { type: "text", text: expect.stringContaining(CHECKPOINT) },
    { type: "text", text: "CURRENT_REQUEST" },
  ])
  expect(blocks[0]).toMatchObject({ text: expect.stringMatching(/HISTORY_REQUEST[\s\S]*HISTORY_ANSWER/) })
  expect(JSON.stringify(blocks[0])).not.toMatch(/PRIVATE_REASONING|CURRENT_REQUEST/)
}
test("handoff consumption retries failed legacy removal and commit before a thin restart", async () => {
  let removeFailed = false, commitFailed = false
  const store = new class extends Map<string, unknown> {
    override delete(key: string) {
      if (key === HANDOFF_KEY && !removeFailed) {
        removeFailed = true
        throw new Error("temporary removal failure")
      }
      return super.delete(key)
    }
    override set(key: string, value: unknown) {
      if (key === KEY && (value as any)?.handoff === false && !commitFailed) {
        commitFailed = true
        throw new Error("temporary commit failure")
      }
      return super.set(key, value)
    }
  }([[KEY, { profile, id: "warmed" }], [HANDOFF_KEY, "warmed"]])
  await withWorker(async (f, cwd) => {
    const stream = await f.open(migrationHistory)
    const wire = f.procs[0]
    expectMigration(wire)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    await restart(f, cwd, async next => {
      const second = await next.open([...migrationHistory.slice(0, 2), { role: "user", content: [{ type: "text", text: "NEXT" }] }])
      const resumed = next.procs[0]
      expect(resumed.prompts[0].params).toMatchObject({ sessionId: "warmed", prompt: [{ type: "text", text: "NEXT" }] })
      resumed.replyPrompt()
      expectFinish(await readAll(second))
    })
    expect(removeFailed && commitFailed).toBe(true)
    expect(store.has(HANDOFF_KEY)).toBe(false)
  }, { store })
})
test.each([
  ["legacy Code Mode", "old", false],
  ["changed version", { profile: "opencode-harness-v1", id: "old" }, false],
  ["v1 partial receipt", { profile: "opencode-harness-v1", id: "old", handoff: false,
    project: "a".repeat(64), guidance: { agent: "b".repeat(64), baseline: "c".repeat(64),
      partial: { kind: "baseline", key: "d".repeat(64), offset: 24000 } } }, false],
  ["changed persona", { profile: `${profile}:${"a".repeat(64)}`, id: "old" }, false],
] as const)("profile migration: %s carries recent text once without resuming the wrong id", (_mode, old) =>
  withWorker(async f => {
    f.store.set(KEY, old)
    expect(f.store.get(KEY)).toEqual(old)
    const stream = await f.open(migrationHistory)
    const wire = f.procs[0]
    expect(wire.wire.filter(m => m.method === "session/new")).toHaveLength(1)
    expect(wire.wire.some(m => m.method === "session/resume")).toBe(false)
    expect(wire.wire.find(m => m.method === "session/new").params.mcpServers.map((s: any) => s.name)).toEqual(["oc"])
    expectMigration(wire)
    expect(f.store.get(KEY)).toMatchObject({ profile, id: wire.sessionId, handoff: true })
    wire.replyPrompt()
    const parts = await readAll(stream)
    expectFinish(parts)
    expect(f.store.get(KEY)).toMatchObject({ id: wire.sessionId, handoff: false })
    expect(parts.filter(p => p.type === "text-delta").length).toBeLessThanOrEqual(1)
    const again = await f.open([...migrationHistory.slice(0, 2), { role: "user", content: [{ type: "text", text: "NEXT" }] }])
    expect(wire.prompts[1].params.prompt).toEqual([{ type: "text", text: "NEXT" }])
    wire.replyPrompt(1)
    expectFinish(await readAll(again))
  }))
test("profile migration: failed publication keeps the old ID and blocks dispatch", async () => {
  let unavailable = true
  const store = new class extends Map<string, unknown> {
    override set(key: string, value: unknown) {
      if (unavailable && key === KEY && value !== "old") throw new Error("write failed")
      return super.set(key, value)
    }
  }([[KEY, "old"]])
  await withWorker(async f => {
    expect(store.get(KEY)).toBe("old")
    const history = structuredClone(migrationHistory)
    delete history[1].providerOptions
    expectFailure(await readAll(await f.open(history)))
    expect(f.procs[0].prompts).toHaveLength(0)
    expect(store.get(KEY)).toBe("old")
    unavailable = false
    const retry = await f.open(history)
    const wire = f.procs[0]
    expect(wire.wire.filter(m => m.method === "session/new")).toHaveLength(1)
    expectMigration(wire)
    wire.replyPrompt()
    expectFinish(await readAll(retry))
  }, { store })
})
test("profile migration: a failed cross-provider start preserves the old binding for the next attempt", () =>
  withWorker(async f => {
    const history = structuredClone(migrationHistory)
    delete history[1].providerOptions
    expectFailure(await readAll(await f.open(history)))
    expect(f.procs[0].wire.some(m => m.method === "session/new")).toBe(true)
    expect(f.store.get(KEY)).toBe("old")
    expect(f.procs[0].prompts).toHaveLength(0)
    const retry = await f.open(history)
    const wire = f.procs[1]
    expectMigration(wire)
    expect(f.store.get(KEY)).toMatchObject({ profile, id: wire.sessionId, handoff: true })
    wire.replyPrompt()
    expectFinish(await readAll(retry))
  }, {
    store: new Map([[KEY, "old"]]),
    onProc: (wire, index) => { if (!index) wire.on("session/new", () => { throw new Error("start failed") }) },
  }))
test("profile migration: a worker restart after replacement storage still delivers the pending handoff", async () => {
  const abort = new AbortController()
  const store = new class extends Map<string, unknown> {
    override set(key: string, value: unknown) {
      super.set(key, value)
      if (key === KEY && typeof value === "object") abort.abort()
      return this
    }
  }([[KEY, "old"]])
  await withWorker(async f => {
    await expect(f.open(migrationHistory, { signal: abort.signal })).rejects.toHaveProperty("name", "AbortError")
    expect(f.procs[0].prompts).toHaveLength(0)
    expect(store.get(KEY)).toMatchObject({ profile, id: "acp-1", handoff: true })
    expect(store.has(HANDOFF_KEY)).toBe(false)
  }, { store }, async f => {
    const next = await f.open(migrationHistory)
    const wire = f.procs[0]
    expect(wire.wire.find(m => m.method === "session/resume")?.params.sessionId).toBe("acp-1")
    expectMigration(wire)
    wire.replyPrompt()
    expectFinish(await readAll(next))
    expect(store.get(KEY)).toMatchObject({ id: "acp-1", handoff: false })
  })
})
test("lifecycle timing uses monotonic dispatch time, ignores non-meaningful updates, and resets on the next turn", async () => {
  const clock = installClock(10_000)
  const initGate = Promise.withResolvers<void>()
  try {
    await withWorker(async (f) => {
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
  await withWorker(async (f) => {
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
  withWorker(async (f) => {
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
  withWorker(async (f) => {
    const stream = await f.open("EXIT")
    const old = f.procs[0]
    await eventually(() => old.prompts.length === 1, "dispatch")
    old.update(text("BEFORE EXIT"))
    await eventually(() => f.state().phase === "started", "started")
    const firstUpdateMs = f.state().firstUpdateMs
    old.exit()
    expectFailure(await readAll(stream), 502)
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
test("resetIdleSession rejects a busy turn, resets when idle, and handoff preserves OpenCode references without mutating messages", () =>
  withWorker(async (f) => {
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
    const historyBlock = textBlocks.find((block) => block.text.startsWith(CHECKPOINT))
    expect(historyBlock!.text.length).toBeGreaterThan(16_000)
    for (const kept of ["RECENT_USER_NEEDLE", "RECENT_USER_SAFE_LINE", "RECENT_ASSISTANT_NEEDLE", "RECENT_ASSISTANT_SAFE_LINE"]) expect(historyBlock!.text).toContain(kept)
    const serialized = JSON.stringify(blocks)
    for (const omitted of ["HIST_REASONING_SECRET", "HIST_TOOL_SECRET", "HIST_TOOL_RESULT_SECRET", "HIST_FILE_SECRET", "hist-0.png", "RECENT_HIST_IMG.jpg", histImages[0].data.slice(0, 100), histPdf.data.slice(0, 100)]) expect(serialized).not.toContain(omitted)
    expect(serialized).toContain("tools.opencode.session_move")
    expect(serialized).toContain("Hidden user control session_move")
    expect(blocks.filter((block) => block.type === "image")).toEqual([{ type: "image", data: latestImage, mimeType: "image/png" }])
    expect(textBlocks.at(-2)).toEqual({ type: "text", text: currentRaw })
    expect(textBlocks.at(-1)).toEqual({ type: "text", text: "Attached image: latest.png" })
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
test.each([
  ["missing capability", undefined],
  ["Resource not found", -32002],
  ["Failed to read session unresumable; retry, or load it with session/load", -32603],
] as const)("permanent resume refusal (%s) creates a replacement with bounded history", (reason, code) =>
  withWorker(async f => {
    const stream = await f.open(migrationHistory)
    expect(f.procs).toHaveLength(code === undefined ? 1 : 2)
    const wire = f.procs.at(-1)!
    expect(f.procs[0].wire.filter(m => m.method === "session/resume")).toHaveLength(code === undefined ? 0 : 1)
    expect(wire.wire.filter(m => m.method === "session/new")).toHaveLength(1)
    expectMigration(wire)
    wire.replyPrompt()
    expectFinish(await readAll(stream))
    expect(f.store.get(KEY)).toMatchObject({ profile, id: wire.sessionId, handoff: false })
  }, {
    store: new Map([[KEY, { profile, id: "unresumable" }]]),
    onProc(wire) {
      if (code === undefined) wire.on("initialize", () => initReply({ ...FULL_CAPS, sessionCapabilities: { close: {} } }))
      else wire.on("session/resume", () => { throw Object.assign(new Error(reason), { code }) })
    },
  }))
test("unsupported HTTP MCP or images fail safely without unsupported requests", async () => {
  const image = Buffer.alloc(256, 7).toString("base64")
  const imagePrompt: Prompt[] = [{ role: "user", content: [{ type: "text", text: "IMAGE_BLOCKED" }, { type: "file", mediaType: "image/png", data: image, filename: "synthetic.png" }] }]
  const cases = [
    { caps: { ...FULL_CAPS, mcpCapabilities: { http: false } }, noNew: true },
    { caps: { ...FULL_CAPS, promptCapabilities: { image: false } }, input: imagePrompt, image },
  ]
  for (const testCase of cases) {
    await withWorker(async (f) => {
      const stream = await f.open(testCase.input ?? "BLOCKED")
      const harness = f.procs[0]
      expectFailure(await readAll(stream))
      expect(harness.wire.some((m) => m.method === "session/prompt")).toBe(false)
      if (testCase.noNew) expect(harness.wire.some((m) => m.method === "session/new" || m.method === "session/resume")).toBe(false)
      if (testCase.image) expect(JSON.stringify(harness.wire)).not.toContain(testCase.image)
    }, {
      onProc: (harness) => harness.on("initialize", async () => initReply(testCase.caps)),
    })
  }
})
test.each([
  [-32601, "Method not found"],
  [-32001, "SYNTHETIC_RESUME_FAILURE"],
  [-32603, "Failed to read session: operation timed out"],
] as const)("transient resume failure (%i) preserves the stored id for a later send", async (code, message) => {
  let attempts = 0
  await withWorker(async (f) => {
    const first = await f.open("FIRST_ATTEMPT")
    const firstHarness = f.procs[0]
    expect(firstHarness.wire.find((m) => m.method === "session/resume")?.params).toMatchObject({ sessionId: "acp-stored" })
    expect(firstHarness.wire.some((m) => m.method === "session/new" || m.method === "session/prompt")).toBe(false)
    expectFailure(await readAll(first), 503)
    expect(f.store.get(KEY)).toEqual({ profile, id: "acp-stored" })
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
    store: new Map([[KEY, { profile, id: "acp-stored" }]]),
    onProc: (harness) => harness.on("session/resume", async () => {
      if (attempts++ === 0) throw Object.assign(new Error(message), { code })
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
    await withWorker(async (f) => {
      const stream = await f.open("PRIVATE_PROMPT_TOKEN_7f3a")
      const harness = f.procs[0]
      await eventually(() => harness.prompts.length === 1, "timing-off dispatch")
      harness.replyPrompt(0)
      expectFinish(await readAll(stream))
    })
    expect(captured).toEqual([])
    process.env.ANTIGRAVITY_ACP_TIMING = "1"
    const initGate = Promise.withResolvers<void>()
    const sensitiveValues = [SID, "PRIVATE_PROMPT_TOKEN_7f3a", "127.0.0.1"]
    await withWorker(async (f, cwd) => {
      sensitiveValues.push(cwd)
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
    for (const sensitive of sensitiveValues) expect(lines.join("\n")).not.toContain(sensitive)
  } finally {
    stderr.write = originalWrite
    if (previousTiming === undefined) delete process.env.ANTIGRAVITY_ACP_TIMING
    else process.env.ANTIGRAVITY_ACP_TIMING = previousTiming
    clock.restore()
  }
})
test("idle reset followed by worker replacement preserves history through the shared store before the first send", async () => {
  const sharedStore = new Map<string, unknown>([[KEY, { profile, id: "acp-old" }]])
  await withWorker(async workerA => {
    await workerA.bridge.resetIdleSession(SID)
    expect(sharedStore.has(KEY)).toBe(false)
    snapshot(workerA, "")
    expect(sharedStore.has(KEY)).toBe(false)
    expect(workerA.procs).toHaveLength(0)
    expect(sharedStore.has(HANDOFF_KEY)).toBe(false)
  }, { store: sharedStore }, async workerB => {
    const historyPrompt: Prompt[] = [
      { role: "user", content: [{ type: "text", text: "EARLIER_USER_TEXT" }] },
      { role: "assistant", content: [{ type: "text", text: "EARLIER_ASSISTANT_TEXT" }], providerOptions: { "antigravity-acp": { acp: true } } },
      { role: "user", content: [{ type: "text", text: "CURRENT_AFTER_REPLACEMENT" }] },
    ]
    const stream = await workerB.open(historyPrompt)
    const harness = workerB.procs[0]
    await eventually(() => harness.prompts.length === 1, "replacement dispatch")
    expect(harness.wire.some(m => m.method === "session/resume")).toBe(false)
    expect(harness.wire.some(m => m.method === "session/new")).toBe(true)
    const blocks = harness.prompts[0].params.prompt
    const historyBlock = blocks.find((block) => block.type === "text" && block.text.startsWith(CHECKPOINT))
    expect(historyBlock?.type === "text" ? historyBlock.text : "").toContain("EARLIER_USER_TEXT")
    expect(historyBlock?.type === "text" ? historyBlock.text : "").toContain("EARLIER_ASSISTANT_TEXT")
    expect(blocks.at(-1)).toEqual({ type: "text", text: "CURRENT_AFTER_REPLACEMENT" })
    harness.replyPrompt(0)
    expectFinish(await readAll(stream))
  })
})
