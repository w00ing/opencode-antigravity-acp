import { afterEach, beforeEach, expect, test } from "bun:test"
import { APICallError } from "@ai-sdk/provider"
import { DateTime, Effect, Exit, Queue, Scope, Stream } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  AcpProtocolError, AcpTransportClosedError, AgyNotFoundError, buildModelCatalog, resolveAcpAccountScope,
  type AcpProcessOptions, type AcpPromptResult,
} from "../src/acp-client.js"
import { markConfigReceipt } from "../src/acp-config.js"
import { harnessPersona, systemUpdate } from "../src/harness-persona.js"
import { harnessProfileId } from "../src/harness-profile.js"
import { ACP_PROVIDER_ID as providerID } from "../src/history-sanitizer.js"
import { HOST_WINDOW } from "../src/history-sync.js"
import plugin from "../src/index.js"
import { AcpRpc } from "../src/rpc.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../src/session-bridge.js"
import { CORE_COMPACTION_NUDGE, CORE_COMPACTION_PROMPT } from "./fixtures/core-compaction.js"

const sid = "ses-regression"
const binding = `antigravity-acp:session:${sid}`
const handoff = `antigravity-acp:handoff:${sid}`
const catalogKey = () => `antigravity-acp:model-catalog:v2:${resolveAcpAccountScope()}`
const model = (id = "model") => ({ id, name: id, variants: [], defaultAcpModelId: id })
const text = (text: string) => ({ type: "text", text })
const user = (id: string, value = id) => ({ role: "user", id, content: [text(value)] })
const assistant = (value: string) => ({
  role: "assistant", content: [{ ...text(value), providerMetadata: { [providerID]: { acp: true } } }],
})
const call = (id: string, name = "run") => ({
  role: "assistant", content: [{ type: "tool-call", id, name, input: {}, providerMetadata: { [providerID]: { acp: true } } }],
})
const tool = (id: string, value: unknown, name = "run", type = "text") => ({
  role: "tool", content: [{ type: "tool-result", id, name, result: { type, value } }],
})
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const done = { stopReason: "end_turn" }
const breaker = (code: number) => Object.assign(new Error("PRIVATE UPSTREAM DETAIL"), {
  acpCode: -32603,
  acpData: { status: code === 429 ? "RESOURCE_EXHAUSTED" : "PERMISSION_DENIED", retryAfterMs: 1234 },
})

let home: string
let cwd: string
const variables = ["HOME", "AGY_BIN", "ANTIGRAVITY_ACP_AUTH_METHOD", "ANTIGRAVITY_ACP_DEBUG_TOOLS"] as const
let previous: (string | undefined)[]
const scopes: Scope.Closeable[] = []
beforeEach(() => {
  resetSharedCatalogForTests()
  home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-cleanup-"))
  cwd = path.join(home, "workspace")
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true })
  previous = variables.map(key => process.env[key])
  process.env.HOME = home
  process.env.AGY_BIN = path.join(home, "no-binary")
  process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "oauth-personal"
  delete process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS
})
afterEach(async () => {
  try {
    while (scopes.length) await Effect.runPromise(Scope.close(scopes.pop()!, Exit.void))
  } finally {
    resetSharedCatalogForTests()
    variables.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

async function read(stream: ReadableStream<any>) {
  const parts: any[] = []
  for await (const part of stream) parts.push(part)
  return parts
}

function errorOf(parts: any[], status: number) {
  expect(parts.filter(p => p.type === "error")).toHaveLength(1)
  expect(parts.some(p => p.type === "finish")).toBe(false)
  const last = parts.at(-1)
  expect(last.type).toBe("error")
  const error: APICallError = last.error
  expect(APICallError.isInstance(error)).toBe(true)
  expect(error.statusCode).toBe(status)
  expect(error.isRetryable).toBe(false)
  expect(error.url).toBe("https://ai-sdk.local/antigravity/acp")
  expect(error.requestBodyValues).toEqual({})
  expect(error.responseHeaders).toMatchObject({ "content-type": "application/json", "x-should-retry": "false" })
  expect(error.responseBody).not.toContain("PRIVATE UPSTREAM DETAIL")
  const code = status === 429 ? "insufficient_quota" : status === 403 ? "permission_denied" : undefined
  expect(JSON.parse(error.responseBody!)).toEqual({ error: { message: error.message, ...(code && { code }) } })
  return error
}

// Exercise the real plugin hooks and stream boundary. Only process I/O and
// host services are fake; the relay, projection, selection and storage run.
async function fixture(cache: any[] = [model(), model("other")], agentSystem?: string) {
  const store = new Map<string, any>([[catalogKey(), { version: 2, models: cache }]])
  const hooks = new Map<string, { fn: Function; filter: any }>()
  const hook = (key: string, fn: Function, filter: unknown) => Effect.sync(() => { hooks.set(key, { fn, filter }) })
  const events = Effect.runSync(Queue.unbounded<any>())
  let subscriptions: string[] = []
  let raw: any[] = []
  let models: any[] = []
  let rpc: any
  let bridge!: SessionBridgeManager
  let seq = 0
  let reloads = 0
  let render!: Function
  const titles: string[] = []
  const state: any = { discovery: [], info: { location: { directory: cwd } }, modes: [], new: 0, resume: 0, fork: 0 }
  const ctx: any = {
    location: { directory: cwd },
    agent: agentSystem ? { get: ({ agentID }: any) => Effect.succeed({ data: { id: agentID, system: agentSystem } }) } : undefined,
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => { store.set(key, value) }),
      remove: (key: string) => Effect.sync(() => { store.delete(key) }),
    },
    session: {
      hook, context: () => Effect.succeed(raw),
      get: () => state.get?.() ?? Effect.succeed(state.info),
      update: ({ title }: any) => Effect.sync(() => { titles.push(title) }),
    },
    provider: {
      transform: (fn: Function) => Effect.sync(() => {
        render = () => fn({ get: () => undefined, add: (record: any) => { models = record.models } })
        render()
      }),
      reload: () => Effect.sync(() => { reloads++; render() }),
    },
    tool: { hook }, aisdk: { hook },
    rpc: { register: (_: unknown, handlers: unknown) => Effect.sync(() => { rpc = handlers }) },
    event: { subscribe: ({ types }: any) => { subscriptions = types; return Stream.fromQueue(events) } },
  }
  const procs: any[] = []
  const prompts: any[] = []
  function spawn(options: AcpProcessOptions) {
    const proc: any = {
      options, supportsHttpMcp: true, supportsResume: true, supportsFork: true, isClosed: false, cancelled: 0,
      initialize: async () => { if (state.connectFailure) throw state.connectFailure; await state.start },
      authenticate: async () => ({}),
      newSession: async ({ mcpServers }: any) => {
        proc.mcpServers = mcpServers
        const sessionId = `native-${++state.new}`
        if (state.setupUpdate) options.onUpdate?.(sessionId, state.setupUpdate)
        return { sessionId, ...state.setup }
      },
      resumeSession: async ({ sessionId }: any) => {
        state.resume++
        if (state.resumeFailure) throw state.resumeFailure
        return { sessionId, ...state.setup }
      },
      forkSession: async () => { state.fork++; throw state.forkFailure },
      setModel: async (_: string, id: string) => { state.selectedModel = id; return {} },
      setConfigOption: (...args: [string, string, string]) => state.setConfigOption(...args),
      setMode: async (_: string, mode: string) => { state.modes.push(mode); return {} },
      prompt: (id: string, blocks: any[], opts?: any) => {
        const deferred = Promise.withResolvers<AcpPromptResult>()
        prompts.push({ ...deferred, blocks, id })
        opts?.onWrite?.(Promise.resolve())
        if (options.auxiliary) {
          if (state.auxiliaryChunks) {
            options.onUpdate?.(id, { sessionUpdate: "agent_thought_chunk", content: text("private thought") })
            options.onUpdate?.("another-session", { sessionUpdate: "agent_message_chunk", content: text("foreign reply") })
          }
          for (const chunk of state.auxiliaryChunks ?? ["title"]) {
            options.onUpdate?.(id, { sessionUpdate: "agent_message_chunk", content: text(chunk) })
          }
          deferred.resolve(done)
        }
        return deferred.promise
      },
      cancel: async () => { proc.cancelled++; prompts.at(-1)?.resolve({ stopReason: "cancelled" }) },
      notifyCancel: () => { proc.cancelled++ },
      closeSession: async () => {},
      dispose: async () => { proc.isClosed = true },
      killImmediate: () => { proc.isClosed = true },
    }
    procs.push(proc)
    return proc
  }
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const load = SessionBridgeManager.prototype.loadCachedModels
  SessionBridgeManager.prototype.loadCachedModels = async function () {
    bridge = this
    Object.assign(this, { discoverModelsFn: async () => state.discovery, createProcFn: spawn })
    return load.call(this)
  }
  try {
    await Effect.runPromise(Scope.provide(scope)((plugin as any).effect(ctx)))
  } finally {
    SessionBridgeManager.prototype.loadCachedModels = load
  }
  const run = (key: string, data: any) => Effect.runPromise(hooks.get(key)!.fn(data))
  const sdk: any = {}
  await run("sdk", sdk)
  const lm = sdk.sdk.languageModel("model")
  const tools = { run: { description: "run", input: { type: "object" } }, question: { description: "ask", input: { type: "object" } } }
  const session = () => (bridge as any).sessions.get(sid)
  const proc = () => procs.at(-1)
  const update = (update: any) => proc().options.onUpdate(session().acpSessionId, update)
  const emit = async (type: string, data = {}) => {
    if (subscriptions.includes(type)) Queue.offerUnsafe(events, { type, data: { sessionID: sid, ...data }, durable: { aggregateID: sid, seq: ++seq } })
    await tick()
  }
  async function prepare(rows: any[], role = "original") {
    raw = rows.map((row, i) => ({ type: row.role, id: row.id ?? `m${i}`, text: row.content[0]?.text }))
    const input: any = { sessionID: sid, model: { providerID }, agent: "build", tools, messages: rows, options: {}, system: [text("host"), text(role)] }
    await run("context", input)
    const prompt = input.messages.map(({ role, content }: any) => ({ role, content: content.map((p: any) => {
      if (p.type === "media") return { type: "file", mediaType: p.media.mediaType, data: p.media.source.data }
      if (p.type === "tool-result") return { type: p.type, toolCallId: p.id, toolName: p.name,
        output: p.result.type === "error" ? { type: "text", value: "flattened error" } : p.result }
      if (p.type === "tool-call") return { type: p.type, toolCallId: p.id, toolName: p.name, input: p.input, providerOptions: p.providerMetadata }
      return p
    }) }))
    return { prompt, providerOptions: { [providerID]: input.options },
      headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid },
      tools: Object.keys(tools).map(name => ({ type: "function", name, inputSchema: tools.run.input })) }
  }
  const open = async (rows: any[], role?: string) => (await lm.doStream(await prepare(rows, role))).stream
  const answer = (value = "ok", messageId = "reply") => {
    update({ sessionUpdate: "agent_message_chunk", content: text(value), messageId })
    prompts.at(-1).resolve(done)
  }
  const park = async (inputID = "a") => {
    const stream = await open([user(inputID)])
    const response = (bridge as any).handleIncomingMcpCall(sid, "run", {}, new AbortController().signal)
    const id = (await read(stream)).find(p => p.type === "tool-call").toolCallId
    return { id, response }
  }
  return { bridge, state, run, emit, hooks, rpc, store, lm, open, prepare, answer, park, update, procs, prompts, hostSession: ctx.session,
    proc, session, titles, get models() { return models }, get reloads() { return reloads } }
}

test("01/08: other providers keep their history; ACP drops effort-only rows before projection", async () => {
  const f = await fixture()
  for (const key of ["context", "generate", "title", "compaction"]) {
    const other = [{ type: "compaction" }, { type: "effort" }, { type: "tool-call", name: "acp_other", providerExecuted: true }]
    const messages: any[] = [{ role: "assistant", content: [...other, { ...other[2], name: "known", providerMetadata: { [providerID]: {} } }] }]
    await f.run(key, { sessionID: sid, model: { providerID: "other" }, messages })
    expect(messages[0].content.slice(0, 3)).toEqual(other)
    expect(messages[0].content[3].text).toContain("known")
  }
  const { prompt } = await f.prepare([user("a"), { role: "assistant", content: [{ type: "effort" }] }])
  expect(prompt).toEqual([{ role: "user", content: [text("a")] }])
})

// Core's to-llm-message keeps both hosted parts on the assistant row but
// drops their native metadata when targeting a different provider.
function switchedHistory() {
  const identity = { id: "tool-1", name: "inspect" }
  const stored = {
    type: "tool", ...identity, executed: true, time: { created: 1, ran: 2, completed: 3 },
    state: { status: "completed", input: { file: "sample" }, content: [text("done")] },
  }
  const source = { type: "assistant", id: "msg-1", model: { providerID, id: "model" }, content: [stored] }
  const hosted = { ...identity, providerExecuted: true, native: undefined }
  const request = { type: "tool-call", ...hosted, input: stored.state.input }
  const result = { type: "tool-result", ...hosted, result: { type: "text", value: "done" } }
  const row = { role: "assistant", id: source.id, content: [request, result] }
  return { source, stored, row, request, result }
}

test("01: each non-ACP hook recovers only exact stored hosted tools in one lookup", async () => {
  const f = await fixture()
  for (const key of ["context", "generate", "title", "compaction"]) {
    const { source, row, request, result } = switchedHistory()
    const foreign = { ...source, id: "msg-2", model: { providerID: "other", id: "model" } }
    const history = [source, foreign]
    const snapshot = structuredClone(history)
    const lookups: unknown[] = []
    f.hostSession.context = (input: unknown) => { lookups.push(input); return Effect.succeed(history) }
    const unrelated = [
      text("before"), { ...request, id: "tool-2", name: "acp_other" },
      { ...result, id: "tool-3" }, { type: "effort" }, { type: "compaction" },
    ]
    const other = { ...row, id: foreign.id }
    const messages: any[] = [{ ...row, content: [...unrelated, request, result] }, other]
    await f.run(key, { sessionID: sid, model: { providerID: "anthropic" }, messages })
    expect(lookups).toEqual([{ sessionID: sid }])
    expect(history).toEqual(snapshot)
    expect(messages[1]).toBe(other)
    unrelated.forEach((part, i) => expect(messages[0].content[i]).toBe(part))
    expect(messages[0].content.slice(-2)).toEqual([
      text('[Antigravity tool call `inspect`: {"file":"sample"}]'),
      text('[Antigravity tool `inspect` result: {"type":"text","value":"done"}]'),
    ])
  }
  expect(f.procs).toHaveLength(0)
})

test("01: ambiguous, conflicting or unavailable context never authorizes a guessed conversion", async () => {
  const f = await fixture()
  const { source, stored, row, request, result } = switchedHistory()
  async function unchanged(lookup: unknown, rows: any[] = [row]) {
    f.hostSession.context = lookup
    const messages = [...rows]
    await f.run("context", { sessionID: sid, model: { providerID: "other" }, messages })
    rows.forEach((original, i) => expect(messages[i]).toBe(original))
  }
  for (const history of [
    [], undefined, [null], [source, source], [source, { ...source, type: "user" }],
    [{ ...source, id: "different" }], [{ ...source, type: "user" }], [{ ...source, model: {} }],
    [{ ...source, content: [stored, stored] }], [{ ...source, content: [stored, { ...stored, executed: false }] }],
    ...[{ executed: false }, { executed: undefined }, { name: "Inspect" }, { id: "tool-2" }, { type: "text" }]
      .map(change => [{ ...source, content: [{ ...stored, ...change }] }]),
  ]) await unchanged(() => Effect.succeed(history))
  const ok = () => Effect.succeed([source])
  await unchanged(ok, [row, row])
  for (const conflict of [request, { ...result, name: "other" }, { ...result, native: { other: {} } },
    { ...result, providerMetadata: { other: {} } }, { ...result, providerOptions: { other: {} } }]) {
    await unchanged(ok, [{ ...row, content: [request, conflict] }])
  }
  await unchanged(undefined)
  await unchanged(() => { throw new Error("unavailable") })
  await unchanged(() => Effect.fail("unavailable"))
  const messages: any[] = [{ ...row, content: [request, result,
    { ...request, id: "marked", providerMetadata: { [providerID]: {} } }] }]
  await f.run("context", { sessionID: sid, model: { providerID: "other" }, messages })
  expect(messages[0].content[0]).toBe(request)
  expect(messages[0].content[1]).toBe(result)
  expect(messages[0].content[2].type).toBe("text")
})

test("01: ordinary history and explicit markers require no context lookup", async () => {
  const f = await fixture()
  const { row, request, result } = switchedHistory()
  let reads = 0
  f.hostSession.context = () => { reads++; return Effect.fail("unavailable") }
  for (const key of ["context", "generate", "title", "compaction"]) {
    const untouched = [text("ordinary"), { ...request, providerExecuted: false },
      { ...request, native: { foreign: {} } }, { ...result, providerMetadata: { foreign: {} } }]
    const messages: any[] = [user("a"), { role: "tool", content: [result] }, { ...row, content: [
      ...untouched, { ...request, providerMetadata: { [providerID]: {} } },
      { ...result, providerOptions: { [providerID]: { acp: true } } },
    ] }]
    await f.run(key, { sessionID: sid, model: { providerID: "other" }, messages })
    expect(messages[1].content[0]).toBe(result)
    untouched.forEach((part, i) => expect(messages[2].content[i]).toBe(part))
    expect(messages[2].content.slice(-2).map((part: any) => part.type)).toEqual(["text", "text"])
  }
  expect(reads).toBe(0)
})

test("02/09/14: veto ACP retries only; one SDK hook, streaming only, no warm or mode RPC", async () => {
  const f = await fixture()
  const retry: any = {}
  expect(f.hooks.get("retry")?.filter).toEqual({ providerID })
  await f.run("retry", retry)
  expect(retry.decision).toEqual({ retry: false })
  expect(f.hooks.has("language")).toBe(false)
  for (const key of ["setMode", "warmSession"]) {
    for (const item of [f.rpc, AcpRpc.methods, f.bridge]) expect(key in item).toBe(false)
  }
  await expect(f.lm.doGenerate({ prompt: [] })).rejects.toThrow("Antigravity ACP models only support streaming")
  f.state.setup = { modes: { currentModeId: "plan", availableModes: [{ id: "default", name: "Ask" }, { id: "plan", name: "Plan" }] } }
  const stream = await f.open([user("a")])
  expect(f.state.modes).toEqual(["default"])
  expect(f.bridge.getState(sid).mode).toBe("default")
  f.answer()
  await read(stream)
})

for (const code of [403, 429]) test(`02/①: ${code} is a single typed error, not assistant prose or a lost binding`, async () => {
  const f = await fixture()
  const stream = await f.open([user("a")])
  const id = f.store.get(binding).id
  f.prompts[0].reject(breaker(code))
  const parts = await read(stream)
  expect(parts.map(p => p.type)).toEqual(["stream-start", "error"])
  const error = errorOf(parts, code)
  expect(error.responseHeaders?.["retry-after-ms"]).toBe(code === 429 ? "1234" : undefined)
  expect(f.bridge.getState(sid).lastError).not.toContain("PRIVATE UPSTREAM DETAIL")
  expect(f.proc().cancelled).toBe(1)
  if (code === 403) expect(f.proc().isClosed).toBe(true)
  expect(f.store.get(binding).id).toBe(id)
})

for (const [label, status, failure] of [
  ["connect", 503, { acpTimeout: true }], ["protocol", 502, new AcpProtocolError()],
  ["transport", 502, new AcpTransportClosedError("stdout_end")], ["missing CLI", 503, new AgyNotFoundError("missing")],
  ["preflight", 422, undefined], ["resume", 503, undefined],
] as const) test(`02: ${label} failure has its own nonretryable status`, async () => {
  const f = await fixture()
  f.state.connectFailure = failure
  if (label === "preflight") f.state.info = {}
  if (label === "resume") {
    f.store.set(binding, { id: "existing", profile: harnessProfileId(harnessPersona(undefined, [text("host"), text("original")], cwd)) })
    f.state.resumeFailure = new Error("PRIVATE UPSTREAM DETAIL")
  }
  const parts = await read(await f.open([user("a")]))
  errorOf(parts, status)
  expect(parts.map(p => p.type)).toEqual(["stream-start", "error"])
  expect(f.state.new).toBe(0)
})

for (const code of [403, 429, -32601]) test(`03/⑥: fork failure ${code} falls back only for unsupported fork`, async () => {
  const f = await fixture()
  for (const [rows, reply] of [
    [[user("a")], "first"],
    [[user("a"), assistant("first"), user("b")], "second"],
  ] as const) {
    const stream = await f.open([...rows])
    f.answer(reply, `native-${reply}`)
    await read(stream)
  }
  f.state.forkFailure = code > 0 ? breaker(code) : { acpCode: code }
  const stream = await f.open([user("a"), assistant("first"), user("c")])
  expect(f.state.fork).toBe(1)
  if (code > 0) {
    expect(f.state.new).toBe(1)
    errorOf(await read(stream), code)
  } else {
    expect(f.state.new).toBe(2)
    expect(f.prompts.at(-1).blocks[0].text).toContain("first")
    expect(f.prompts.at(-1).blocks[0].text).not.toContain("second")
    f.answer()
    await read(stream)
  }
})

for (const reply of [undefined, {}, { stopReason: "invalid" }]) test(`04: ${JSON.stringify(reply)} never manufactures end_turn`, async () => {
  const f = await fixture()
  const stream = await f.open([user("a")])
  f.prompts[0].resolve(reply)
  errorOf(await read(stream), 502)
})

test("04/②: a rejected follow-up is not hidden behind an earlier successful reply", async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  f.answer("first reply")
  await tick()
  const stream = await f.open([user("a"), call(id), tool(id, "success"), user("b")])
  await response
  f.prompts[1].reject(new Error("PRIVATE UPSTREAM DETAIL"))
  const parts = await read(stream)
  expect(parts.some(p => p.delta === "first reply")).toBe(true)
  expect(errorOf(parts, 502).message).toContain("follow-up")
})

for (const source of ["output", "metadata", "ambiguous"]) test(`05/⑫: question results from ${source}`, async () => {
  const f = await fixture()
  const stream = await f.open([user("a")])
  f.session().relayOwner.provision.listed = true
  const response = f.proc().options.onElicitation({
    sessionId: f.session().acpSessionId, message: "Pick", mode: "form",
    requestedSchema: { type: "object", properties: {
      q01: { type: "array", items: { type: "string", enum: ["A", "B", "A, B"] } },
      confirm: { type: "boolean" },
    } },
  })
  await tick()
  expect(f.session().activeTurn.dispatchedCallIds.size).toBe(1)
  const part = (await read(stream)).find(p => p.type === "tool-call")
  const questions = JSON.parse(part.input).questions
  const display = `User has answered your questions: "${questions[0].question}"="A, B", "${questions[1].question}"="Yes". You can now continue with the user's answers in mind.`
  if (source !== "ambiguous") {
    await f.run("execute.after", { tool: "question", status: "completed", id: part.toolCallId, sessionID: sid,
      result: { [source]: { answers: [["A, B"], ["Yes"]] } } })
  }
  const next = await f.open([user("a"), call(part.toolCallId, "question"), tool(part.toolCallId, display, "question")])
  expect(await response).toEqual(source === "ambiguous" ? { action: "cancel" } :
    { action: "accept", content: { q01: ["A, B"], confirm: true } })
  expect(f.session().questionAnswers).toBeUndefined()
  f.answer()
  await read(next)
})

test("06: deletion removes both keys without an in-memory session", async () => {
  const f = await fixture()
  f.store.set(binding, "stored")
  f.store.set(handoff, "stored")
  await f.emit("session.deleted")
  expect(f.store.has(binding)).toBe(false)
  expect(f.store.has(handoff)).toBe(false)
  expect(f.bridge.hasSession(sid)).toBe(false)
})

test("07/⑬: idle retirement survives failure and cancellation without disposing parked tools", async () => {
  const f = await fixture()
  const real = globalThis.setTimeout
  const timers = new Map<unknown, () => void>()
  globalThis.setTimeout = ((fn: Function, ms: number, ...args: any[]) => {
    const timer = real(fn as any, ms, ...args)
    if (ms === 300_000) timers.set(timer, () => { clearTimeout(timer); fn() })
    return timer
  }) as typeof setTimeout
  const fireIdle = () => {
    const timer = (f.bridge as any).idleTimers.get(sid)
    expect(timers.has(timer)).toBe(true)
    timers.get(timer)!()
  }
  try {
    const stream = await f.open([user("a")])
    f.prompts[0].reject(new Error("failure"))
    await read(stream)
    await tick()
    f.session().foregroundCount = 1
    fireIdle()
    expect(f.proc().isClosed).toBe(false)
    f.session().foregroundCount = 0
    fireIdle()
    expect(f.proc().isClosed).toBe(true)
    const next = await f.open([user("b")])
    await f.bridge.handleInterrupt(sid)
    expect(APICallError.isInstance((await read(next)).at(-1).error)).toBe(false)
    await tick()
    fireIdle()
    expect(f.proc().isClosed).toBe(true)
    const step = await f.park("c")
    for (const fire of timers.values()) fire()
    expect(f.proc().isClosed).toBe(false)
    expect(f.session().activeTurn.dispatchedCallIds.has(step.id)).toBe(true)
    await f.bridge.disposeAll()
    expect(f.proc().isClosed).toBe(true)
    expect((await step.response).isError).toBe(true)
  } finally {
    globalThis.setTimeout = real
  }
})

test("09/⑦: corrupt variants are discarded; cold catalogs are empty and scoped", async () => {
  const f = await fixture([{ ...model(), variants: [null] }])
  expect(f.models).toEqual([])
  expect(await f.bridge.loadCachedModels()).toEqual({ stale: true })
  for (const invalid of [
    { contextWindow: -1 }, { contextWindow: 1.1 }, { hidden: "true" }, { defaultAcpModelId: " " },
    { variants: [{ id: "high", acpModelId: "" }] },
    { variants: [{ id: "high", acpModelId: "model", thoughtLevel: 1 }] },
  ]) {
    f.store.set(catalogKey(), { models: [{ ...model(), ...invalid }] })
    expect(await f.bridge.loadCachedModels()).toEqual({ stale: true })
  }
  f.state.discovery = [model()]
  await f.bridge.refreshModels({ force: true })
  expect(f.store.get(catalogKey()).models[0].id).toBe("model")
  process.env.AGY_BIN += "-different"
  const other = new SessionBridgeManager({} as any, cwd)
  try { expect(other.getModels()).toEqual([]) } finally { await other.disposeAll() }
})

// Only the current model owns the thought selector. "model-high" is a
// separately selectable model, not evidence of an effort or combined ID.
function configOnly(current: string, ...levels: string[]) {
  const select = (id: string, currentValue: string, values: string[]) => ({
    id, name: id, type: "select", currentValue, options: values.map(value => ({ value, name: value })),
  })
  return { configOptions: [
    select("model", current, ["model", "other", "model-high"]),
    ...(levels.length ? [select("thought_level", levels[0]!, levels)] : []),
  ] }
}

const effort = (acpModelId: string, id: string) => ({ id, acpModelId, thoughtLevel: id })

async function publishedEfforts(f: Awaited<ReturnType<typeof fixture>>, id: string, levels: string[]) {
  await tick()
  const catalog = f.bridge.getModels()
  expect(f.store.get(catalogKey()).models).toEqual(catalog)
  expect(catalog.find(m => m.id === id)?.variants).toEqual(levels.map(level => effort(id, level)))
  expect(f.models.find(m => m.id === id)).toMatchObject({ status: "active", variants: levels.map(id => ({ id })) })
  expect(f.models.find(m => m.id === "model-high")).toMatchObject({ status: "active", variants: [] })
  expect(f.models.find(m => m.id === "retired")).toMatchObject({ status: "deprecated", variants: [{ id: "deep" }] })
}

const retiredModel = { ...model("retired"), hidden: true, variants: [effort("retired", "deep")] }

test("Neon #4: discovery and resume retain inactive verified efforts, defaults and measured windows", async () => {
  const previous = {
    ...model("other"), contextWindow: 8192, defaultAcpModelId: "other-balanced",
    variants: [effort("other-balanced", "balanced")],
  }
  const f = await fixture([previous, { ...model(), contextWindow: 4096 }, retiredModel])
  f.state.discovery = buildModelCatalog(configOnly("model", "low", "high"))
  await Effect.runPromise(f.rpc.reloadModels())
  await publishedEfforts(f, "model", ["low", "high"])
  expect(f.bridge.getModels().find(m => m.id === "other")).toMatchObject(previous)
  expect(f.models.find(m => m.id === "other")).toMatchObject({
    status: "active", variants: [{ id: "balanced" }], limit: { context: 8192 },
  })

  f.store.set(binding, { id: "existing", profile: harnessProfileId(harnessPersona(undefined, [text("host"), text("original")], cwd)) })
  f.state.setup = configOnly("model", "quick")
  const stream = await f.open([user("a")])
  expect(f.state.resume).toBe(1)
  f.answer()
  await read(stream)
  await publishedEfforts(f, "model", ["quick"])
  expect(f.bridge.getModels().find(m => m.id === "other")).toMatchObject(previous)
  expect(f.models.find(m => m.id === "model").limit.context).toBe(4096)

  f.update({ sessionUpdate: "config_option_update", ...configOnly("other", "balanced", "fast") })
  await tick()
  expect(f.store.get(catalogKey()).models.find((m: any) => m.id === "other")).toMatchObject({
    ...previous, variants: [...previous.variants, effort("other", "fast")],
  })
  f.update({ sessionUpdate: "config_option_update", ...configOnly("other", "fast") })
  await publishedEfforts(f, "other", ["fast"])
  expect(f.bridge.getModels().find(m => m.id === "other")?.defaultAcpModelId).toBe("other")
})

test("Neon #4: config_option_update learns the selected model's efforts and replaces only its selector", async () => {
  const f = await fixture([model(), model("other"), retiredModel])
  f.state.setup = configOnly("model", "balanced")
  const stream = await f.open([user("a")])
  f.answer()
  await read(stream)
  const stale = configOnly("other", "obsolete")
  markConfigReceipt(stale.configOptions)
  const notify = (snapshot: ReturnType<typeof configOnly>) =>
    f.update({ sessionUpdate: "config_option_update", ...snapshot })
  for (const levels of [["quick", "deep"], ["quick", "thorough"]]) {
    const next = configOnly("other", ...levels)
    markConfigReceipt(next.configOptions)
    notify(next)
    await publishedEfforts(f, "other", levels)
    expect(f.bridge.getModels().find(m => m.id === "model")?.variants).toEqual([effort("model", "balanced")])
  }
  notify(stale)
  await publishedEfforts(f, "other", ["quick", "thorough"])
})

test("Neon #4: successful setConfigOption teaches the picker the newly selected model without a notification", async () => {
  const f = await fixture([{ ...model(), contextWindow: 4096 }, model("other"), retiredModel])
  f.state.setup = configOnly("other", "balanced")
  const changes: string[][] = []
  f.state.setConfigOption = async (...args: string[]) => {
    changes.push(args)
    return configOnly("model", "quick", "high")
  }
  const stream = await f.open([user("a")])
  expect(changes).toEqual([["native-1", "model", "model"]])
  expect(f.prompts).toHaveLength(1)
  f.answer()
  await read(stream)
  await publishedEfforts(f, "model", ["quick", "high"])
  await publishedEfforts(f, "other", ["balanced"])
  expect(f.models.find(m => m.id === "model").limit.context).toBe(4096)
})

test("Neon #4: replayed setup and newer notifications beat stale setup and setter receipts", async () => {
  const f = await fixture([model(), model("other"), retiredModel])
  const setup = configOnly("other", "obsolete")
  const replay = configOnly("other", "balanced")
  const setter = configOnly("model", "stale")
  const latest = configOnly("model", "quick", "high")
  for (const snapshot of [setup, replay, setter, latest]) markConfigReceipt(snapshot.configOptions)
  f.state.setup = setup
  f.state.setupUpdate = { sessionUpdate: "config_option_update", ...replay }
  f.state.setConfigOption = async () => {
    f.update({ sessionUpdate: "config_option_update", ...latest })
    return setter
  }
  const stream = await f.open([user("a")])
  expect(f.prompts).toHaveLength(1)
  f.answer()
  await read(stream)
  await publishedEfforts(f, "other", ["balanced"])
  await publishedEfforts(f, "model", ["quick", "high"])
})

test("Neon #4: a drifting selector receipt cannot confirm the requested model or teach it foreign efforts", async () => {
  const f = await fixture([model(), model("other"), retiredModel])
  f.state.setup = configOnly("other", "balanced")
  let requested: string[] = []
  f.state.setConfigOption = async (...args: string[]) => {
    requested = args
    return configOnly("other", "foreign")
  }
  const stream = await f.open([user("a")])
  expect(requested).toEqual(["native-1", "model", "model"])
  expect(f.prompts).toHaveLength(0)
  errorOf(await read(stream), 422)
  await publishedEfforts(f, "model", [])
})

test("10/⑧: independently validate used/size and persist a changed limit only once, per active model", async () => {
  const f = await fixture()
  expect(f.models[0].limit).toEqual({ ...HOST_WINDOW, output: 0 })
  expect(f.models[0].capabilities.input).toEqual(["text", "image"])
  const stream = await f.open([user("a")])
  f.update({ sessionUpdate: "usage_update", size: 4096 })
  f.update({ sessionUpdate: "usage_update", size: 4096, used: 4097 })
  expect(f.session().lastContextUsed).toBeUndefined()
  f.update({ sessionUpdate: "usage_update", used: 5 })
  expect(f.session().lastContextUsed).toBe(5)
  await tick()
  expect(f.reloads).toBe(1)
  expect(f.store.get(catalogKey()).models[0].contextWindow).toBe(4096)
  expect(f.models[0].limit).toEqual({ context: 4096, output: 0 })
  expect(f.models[1].limit).toEqual({ ...HOST_WINDOW, output: 0 })
  f.answer()
  await read(stream)
})

test("10/②: a new prompt owner starts with fresh usage, even on a parked tool continuation", async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  f.update({ sessionUpdate: "usage_update", size: 4096, used: 100 })
  expect(f.session().lastContextUsed).toBe(100)
  expect(f.session().activeTurn.usageMetadata.acpContextSize).toBe(4096)
  f.answer()
  await tick()
  const next = await f.open([user("a"), call(id), tool(id, "success"), user("b")])
  expect((await response).isError).toBe(false)
  expect(f.session().lastContextUsed).toBeUndefined()
  expect(f.session().activeTurn.usageMetadata).toBeUndefined()
  expect(f.prompts[1].blocks).toEqual([text("b")])
  f.answer()
  const finish = (await read(next)).at(-1)
  expect(finish.type).toBe("finish")
  expect(finish.usage.inputTokens.total).toBeUndefined()
  expect(finish.usage.raw?.acpContextUsed).toBeUndefined()
  expect(finish.usage.raw?.acpContextSize).toBeUndefined()
})

test("11/⑦: reload reports an empty discovery, retains measured limits and deprecates only missing models", async () => {
  const f = await fixture([{ ...model(), contextWindow: 2048 }, model("other")])
  const previous = f.bridge.getModels()
  expect(await f.bridge.refreshModels({ force: true })).toEqual({ models: previous, changed: false, refreshed: false })
  expect(await Effect.runPromise(f.rpc.reloadModels())).toEqual({ modelCount: 2, refreshed: false })
  expect(f.models.every(m => m.status === "active")).toBe(true)

  // A smaller successful discovery keeps the missing model stored for existing
  // chats (hidden/deprecated) but reports only the visible catalog count.
  f.state.discovery = [model()]
  expect(await Effect.runPromise(f.rpc.reloadModels())).toEqual({ modelCount: 1, refreshed: true })
  expect(f.bridge.getModels()).toHaveLength(2)
  expect(f.bridge.getModels()[1]).toMatchObject({ id: "other", hidden: true })
  expect(f.models[0].limit).toEqual({ context: 2048, output: 0 })
  expect(f.models[1].status).toBe("deprecated")
  expect(f.store.get(catalogKey()).models[1]).toMatchObject({ id: "other", hidden: true })

  // A failed refresh after hidden entries preserves the stale visible count,
  // hidden/deprecated state and measured limits.
  f.state.discovery = []
  expect(await Effect.runPromise(f.rpc.reloadModels())).toEqual({ modelCount: 1, refreshed: false })
  expect(f.bridge.getModels()).toHaveLength(2)
  expect(f.bridge.getModels()[1]).toMatchObject({ id: "other", hidden: true })
  expect(f.models[0].limit).toEqual({ context: 2048, output: 0 })
  expect(f.models[1].status).toBe("deprecated")

  // A throwing refresh reports failure without disturbing the stored catalog
  // or forcing another provider reload.
  const discover = (f.bridge as any).discoverModelsFn
  const reloads = f.reloads
  ;(f.bridge as any).discoverModelsFn = async () => { throw new Error("discovery failed") }
  try {
    expect(Exit.isFailure(await Effect.runPromiseExit(f.rpc.reloadModels()))).toBe(true)
  } finally {
    ;(f.bridge as any).discoverModelsFn = discover
  }
  expect(f.reloads).toBe(reloads)
  expect(f.bridge.getModels()).toHaveLength(2)
  expect(f.bridge.getModels()[1]).toMatchObject({ id: "other", hidden: true })
  expect(f.models[0].limit).toEqual({ context: 2048, output: 0 })
  expect(f.models[1].status).toBe("deprecated")
  expect(f.store.get(catalogKey()).models[1]).toMatchObject({ id: "other", hidden: true })

  f.state.discovery = [model("other"), model()]
  expect(await Effect.runPromise(f.rpc.reloadModels())).toEqual({ modelCount: 2, refreshed: true })
  expect(f.models.every(m => m.status === "active")).toBe(true)
  expect(AcpRpc.methods.reloadModels.output.required).toContain("refreshed")
})

test("12: missing or creation-matched default titles are eligible; empty titles and concurrent renames win", async () => {
  const f = await fixture()
  const stream = await f.open([user("a")])
  const ms = 1700000000000
  const title = `New session - ${new Date(ms).toISOString()}`
  for (const [i, created] of [undefined, ms + 1, ms, new Date(ms), DateTime.makeUnsafe(ms)].entries()) {
    f.state.info = { title, time: { created } }
    f.update({ sessionUpdate: "session_info_update", title: `suggestion${i}` })
    await tick()
  }
  expect(f.titles).toEqual(["suggestion2", "suggestion3", "suggestion4"])
  for (const [i, name] of ["", undefined, title.replace("New", "Child"), "Custom"].entries()) {
    f.state.info = { title: name, time: { created: ms } }
    f.update({ sessionUpdate: "session_info_update", title: `candidate${i}` })
    await tick()
  }
  expect(f.titles.slice(3)).toEqual(["candidate1", "candidate2"])
  const pending = Promise.withResolvers<any>()
  f.state.get = () => Effect.promise(() => pending.promise)
  f.update({ sessionUpdate: "session_info_update", title: "too late" })
  await f.emit("session.renamed", { title: "Mine" })
  pending.resolve({ title, time: { created: ms } })
  await tick()
  expect(f.titles).not.toContain("too late")
  f.answer()
  await read(stream)
})

test("②: inbox activity never interrupts setup or an answer, nor does failure eat the next user", async () => {
  const f = await fixture()
  const start = Promise.withResolvers<void>()
  f.state.start = start.promise
  const first = f.open([user("a")])
  await tick()
  const enqueue = (inboxID: string) => f.emit("session.inbox.enqueued", { inboxID, item: { type: "user", delivery: "steer" } })
  await enqueue("b")
  start.resolve()
  const stream = await first
  expect(f.prompts).toHaveLength(1)
  await enqueue("c")
  await tick()
  expect(f.session().activeTurn.controller).toBeDefined()
  expect(f.proc().cancelled).toBe(0)
  f.prompts[0].reject(new Error("PRIVATE UPSTREAM DETAIL"))
  errorOf(await read(stream), 502)
  const rows = [user("a"), user("b"), user("c")]
  const next = await f.open(rows)
  expect(f.prompts[1].blocks.slice(-2)).toEqual([text("b"), text("c")])
  f.answer()
  await read(next)
  await read(await f.open([user("c")]))
  expect(f.prompts).toHaveLength(2)
})

for (const phase of ["setup", "answer"]) test(`②: overlapping primary waits for the ${phase} reader's boundary`, async () => {
  const f = await fixture()
  const start = Promise.withResolvers<void>()
  if (phase === "setup") f.state.start = start.promise
  const first = f.open([user("a")])
  if (phase === "setup") await tick()
  else await first
  const second = f.open([user("a"), user("b")])
  await tick()
  start.resolve()
  const stream = await first
  await tick()
  expect(f.prompts.map(p => p.blocks)).toEqual([[text("a")]])
  expect(f.proc().cancelled).toBe(0)
  f.answer()
  expect((await read(stream)).at(-1).finishReason.raw).toBe("end_turn")
  const next = await second
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[1].blocks.at(-1)).toEqual(text("b"))
  f.answer()
  await read(next)
})

test("①: a rejected request with no progress can resume the preserved conversation", async () => {
  const f = await fixture()
  const first = await f.open([user("a")])
  f.prompts[0].reject(breaker(403))
  errorOf(await read(first), 403)
  const next = await f.open([user("a"), user("b")])
  expect(f.state.resume).toBe(1)
  expect(f.state.new).toBe(1)
  expect(f.prompts[1].id).toBe(f.prompts[0].id)
  f.answer()
  await read(next)
})

test("②/⑬: a matched detached failure is consumed once without swallowing a fresh human request", async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  f.prompts[0].reject(breaker(429))
  await response
  expect(f.session().detachedStops).toHaveLength(1)
  const next = await f.open([user("a"), call(id), tool(id, "ok"), user("b")])
  expect(f.session().detachedStops).toBeUndefined()
  expect(f.prompts[1].blocks.at(-1)).toEqual(text("b"))
  f.answer()
  await read(next)
})

test("②: a live tool handoff merges the new user exactly once and returns the host result", async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  const input = await f.prepare([user("a"), call(id), tool(id, "success"), user("b")])
  const { stream } = await f.lm.doStream(input)
  await tick()
  expect(f.prompts[1].blocks).toEqual([text("b")])
  expect(f.proc().cancelled).toBe(0)
  f.prompts[0].resolve({ stopReason: "cancelled" })
  expect((await response).content).toEqual([text("success")])
  const stale = await f.lm.doStream(input)
  expect((await read(stale.stream)).at(-1).finishReason.raw).not.toBe("end_turn")
  expect(f.prompts).toHaveLength(2)
  f.answer()
  await read(stream)
})

for (const mode of ["aborted", "missing", "failure"]) test(`③: ${mode} tool step has a distinct continuation`, async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  const result = tool(mode === "missing" ? "foreign" : id, { error: { type: mode } }, "run", "error")
  const rows = [user("a"), call(id), result]
  const next = await f.open(rows)
  expect((result.content[0] as any).providerMetadata?.[providerID] ??
    (rows[2].content[0] as any).providerMetadata?.[providerID]).toMatchObject({ toolError: true, toolAborted: mode === "aborted" })
  const reply = await response
  expect(reply.isError).toBe(true)
  if (mode === "failure") {
    expect(reply.content[0].text).toBe("flattened error")
    expect(f.prompts).toHaveLength(1)
  } else {
    expect(reply.content[0].text).not.toBe("flattened error")
    expect(f.prompts).toHaveLength(2)
    if (mode === "missing") {
      expect(f.procs[0].isClosed).toBe(true)
      expect(f.state.new).toBe(2)
      expect(f.prompts[1].blocks[0].text).toContain("<conversation-checkpoint>")
    } else {
      expect(f.procs[0].cancelled).toBe(1)
      expect(f.procs).toHaveLength(1)
    }
  }
  f.answer()
  await read(next)
})

test("③: an entirely missing tool batch rebuilds in-place using projected evidence, not a repeated tool dispatch", async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  const stream = await f.open([user("a"), call(id)])
  expect((await response).isError).toBe(true)
  expect(f.procs[0].isClosed).toBe(true)
  expect(f.prompts[1].blocks[0].text).toContain("[Assistant tool call]: run({})")
  expect(f.prompts[1].blocks[0].text).not.toContain(id)
  f.answer()
  expect((await read(stream)).some(part => part.type === "tool-call")).toBe(false)
})

test("③/④: an aborted tool plus changed launch retires the old process", async () => {
  const f = await fixture()
  const { id, response } = await f.park()
  const stream = await f.open([user("a"), call(id), tool(id, { error: { type: "aborted" } }, "run", "error"), user("b")], "changed")
  expect((await response).isError).toBe(true)
  expect(f.procs[0].isClosed).toBe(true)
  expect(f.proc().options.harnessContext).toContain("changed")
  expect(f.prompts[1].blocks.at(-1)).toEqual(text("b"))
  f.answer()
  await read(stream)
})

test("④/⑤: defer changed instructions until the parked tool returns, then update the live session once", async () => {
  fs.mkdirSync(path.join(cwd, ".agents"))
  fs.writeFileSync(path.join(cwd, ".agents", "unrelated.md"), "Not the OpenCode role")
  const f = await fixture()
  const { id, response } = await f.park()
  const next = await f.open([user("a"), call(id), tool(id, "ok")], "revised")
  expect((await response).isError).toBe(false)
  expect(f.procs).toHaveLength(1)
  expect(f.proc().options.harnessContext).toContain("original")
  expect(f.prompts.map(p => p.blocks)).toEqual([[text("a")]])
  f.answer()
  await read(next)
  const history = () => [user("a"), call(id), tool(id, "ok"), assistant("ok"), user("b")]
  const last = await f.open(history(), "revised")
  expect(f.procs).toHaveLength(1)
  expect(f.procs[0].isClosed).toBe(false)
  const revised = harnessPersona(undefined, [text("host"), text("revised")], cwd)
  expect(f.prompts[1]).toMatchObject({ id: f.prompts[0].id, blocks: [text(systemUpdate([text(revised)])), text("b")] })
  f.answer("done", "m2")
  await read(last)
  const following = await f.open([...history(), assistant("done"), user("c")], "revised")
  expect(f.procs).toHaveLength(1)
  expect(f.prompts[2].blocks).toEqual([text("c")])
  f.answer("ok", "m3")
  await read(following)
})

test("④: preserve host system updates and environment while updating the live session", async () => {
  const f = await fixture()
  const first = await f.open([user("a")])
  f.answer()
  await read(first)
  const stream = await f.open([user("a"), assistant("ok"), { role: "system", content: [text("one < two")] }, user("b")], "new baseline")
  expect(f.procs).toHaveLength(1)
  expect(f.procs[0].isClosed).toBe(false)
  expect(f.prompts[1].id).toBe(f.prompts[0].id)
  const baseline = harnessPersona(undefined, [text("host"), text("new baseline")], cwd)
  expect(f.prompts[1].blocks).toEqual([
    text(systemUpdate([text(baseline)])), text("<system-update>\none &lt; two\n</system-update>"), text("b"),
  ])
  f.answer()
  await read(stream)
})

test("⑩/⑪: no effort inferred from suffixes, and auxiliary requests use the selected model without wrappers", async () => {
  const result = buildModelCatalog({ models: { availableModels: [{ modelId: "model" }, { modelId: "model-extra" }] },
    configOptions: [{ id: "model", type: "select", currentValue: "model", options: [{ value: "model", name: "Model" }] }] })
  expect(result.map(m => m.id)).toEqual(["model", "model-extra"])
  expect(result[0].variants).toEqual([])
  const f = await fixture()
  const { stream } = await f.lm.doStream({
    headers: { "x-opencode-request-kind": "title", "x-opencode-session-id": sid },
    prompt: [{ role: "user", content: [text("Pick a title")] }],
  })
  expect((await read(stream)).at(-1).finishReason.raw).toBe("end_turn")
  expect(f.state.selectedModel).toBe("model")
  expect(f.prompts[0].blocks).toEqual([text("Pick a title")])
  expect(f.bridge.hasSession(sid)).toBe(false)
})

test("13: Core owns compaction prompts, template checks and the single nudged retry", async () => {
  const role = "You are the release engineer."
  const f = await fixture(undefined, role)
  const history = "Original request:\n" + "keep this context\n".repeat(4096) + "end of request"
  const last = "What changed since the screenshot?"
  const instructions = [
    { key: "project", text: "Keep release notes in Markdown." },
    { key: "core/environment", text: "Environment: staging" },
  ]
  const image = { type: "file", name: "before.png", mime: "image/png", uri: "data:image/png;base64,AQID" }
  const input: any = {
    sessionID: sid, model: { providerID }, agent: "build", options: {}, tools: { run: {} },
    system: [text("default role"), { ...text("abridged"), metadata: { experimental: { instructions } } }],
    messages: [
      user("a", history), call("shot"), tool("shot", [text("captured"), image], "run", "content"),
      assistant("Screenshot saved."), user("b", last),
    ],
  }
  // Core prepares history just once. Only after hooks does it add the user
  // prompt, then (on retry) a separate nudge without the first answer.
  await f.run("compaction", input)
  expect(input.tools).toEqual({})
  const headers = {}
  await f.run("model.request", { sessionID: sid, kind: "compaction", model: input.model, headers })
  expect(headers).toMatchObject({ "x-opencode-request-kind": "compaction", "x-opencode-session-id": sid })
  const prepared = [
    { role: "system", content: input.system.map((p: any) => p.text).join("\n\n") },
    ...input.messages.map(({ role, content }: any) => ({
      role, content: content.map((p: any) => p.type === "media"
        ? { type: "file", mediaType: p.media.mediaType, data: p.media.source.data, filename: p.filename }
        : p.type === "tool-result" ? { type: p.type, toolCallId: p.id, toolName: p.name,
          output: { type: "content", value: p.result.value.map((file: any) =>
            ({ type: "image-data", mediaType: file.mime, data: file.uri.split(",")[1] })) } }
        : p),
    })),
  ]
  const prose = "I found the screenshot, but have not compared it yet.  \n"
  async function send(requests: string[], chunks: string[]) {
    f.state.auxiliaryChunks = chunks
    const { stream } = await f.lm.doStream({
      headers, providerOptions: { [providerID]: input.options },
      prompt: [...prepared, ...requests.map(value => ({ role: "user", content: [text(value)] }))],
    })
    const parts = await read(stream)
    expect(parts.at(-1).finishReason.unified).toBe("stop")
    expect(parts.filter(p => p.type === "text-delta").map(p => p.delta).join("")).toBe(chunks.join(""))
    expect(f.prompts).toHaveLength(requests.length)
    expect(f.procs).toHaveLength(requests.length)
    const proc = f.proc()
    expect(proc.options.auxiliary).toBe(true)
    expect(proc.mcpServers).toEqual([])
    expect(proc.options.auxiliaryContext).toBe(
      [`# Agent role (from OpenCode)\n${role}`, ...instructions.map(p => p.text)].join("\n\n"),
    )
    const blocks = f.prompts.at(-1).blocks.filter((b: any) => b.type !== "text" || b.text.trim())
    expect(blocks.slice(-requests.length)).toEqual(requests.map(text))
    expect(blocks.filter((b: any) => b.type !== "text")).toEqual([{ type: "image", mimeType: image.mime, data: "AQID" }])
    const transcript = blocks.slice(0, -requests.length).map((b: any) => b.type === "image" ? "[image]" : b.text).join("")
    expect(transcript).toContain(history)
    expect(transcript).toMatch(/captured.*\[image\].*Screenshot saved\./s)
    expect(transcript.indexOf(last)).toBeGreaterThan(transcript.indexOf("Screenshot saved."))
    expect(transcript).not.toContain(prose.trim())
    expect(transcript).not.toContain(role)
  }
  await send([CORE_COMPACTION_PROMPT], [prose])
  await send([CORE_COMPACTION_PROMPT, CORE_COMPACTION_NUDGE], [
    "#", "# Obj", "ective\n- Compare screenshots.\n", "## Important Context\n- ", "details ".repeat(9000), "end  \n\n",
  ])
  expect(f.bridge.hasSession(sid)).toBe(false)
})

test("⑥: historical images stay with their turns, before later assistant and user rows", async () => {
  const f = await fixture()
  const image = { type: "media", media: { mediaType: "image/png", source: { type: "base64", data: "AQID" } } }
  const stream = await f.open([{ role: "user", id: "a", content: [text("then"), image] }, assistant("answer"), user("now")])
  const blocks = f.prompts[0].blocks
  const i = blocks.findIndex((b: any) => b.type === "image")
  expect(i).toBeGreaterThan(0)
  expect(blocks[i + 1].text).toContain("answer")
  expect(blocks.at(-1)).toEqual(text("now"))
  f.answer()
  await read(stream)
})

test("⑮: no routine plugin load or question diagnostics include the project or session", () => {
  const source = (name: string) => fs.readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8")
  expect(source("index")).not.toContain("Antigravity ACP plugin loaded")
  expect(source("session-bridge")).not.toContain("console.warn(")
})
