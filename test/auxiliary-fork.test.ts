import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { APICallError, type LanguageModelV3, type LanguageModelV3Prompt, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect, Exit, Scope, Stream } from "effect"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { AcpContentBlock, AcpMcpServerHttp, AcpProcessOptions, AcpPromptResult } from "../src/acp-client.js"
import { ACP_PROVIDER_ID as providerID } from "../src/history-sanitizer.js"
import { Projection, loweredRowFingerprint, projectedRowFingerprint, replyCheckpoint, snapshot } from "../src/history-sync.js"
import plugin from "../src/index.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"
import { CORE_COMPACTION_NUDGE, CORE_COMPACTION_PROMPT } from "./fixtures/core-compaction.js"

const sid = "ses-aux-fork"
const binding = `antigravity-acp:session:${sid}`
const historyText = "Find the failing integration checks."
const reply = "Two integration checks failed."
const request = "Write a notification."
const boundary = "m1"
const text = (text: string) => ({ type: "text" as const, text })
const user = (id: string, value: string) => ({ role: "user", id, content: [text(value)] })
const metadata = { [providerID]: { acp: true } }
const assistant = { role: "assistant", id: "a", content: [{ ...text(reply), providerMetadata: metadata }] }
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const env = ["HOME", "AGY_BIN", "ANTIGRAVITY_ACP_AUTH_METHOD", "ANTIGRAVITY_ACP_DEBUG_TOOLS"] as const
let previous: (string | undefined)[]
let home: string
let cwd: string
const scopes: Scope.Closeable[] = []
beforeEach(() => {
  resetSharedCatalogForTests()
  previous = env.map(key => process.env[key])
  home = fs.mkdtempSync(path.join(os.tmpdir(), "aux-fork-"))
  cwd = path.join(home, "workspace")
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true })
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
    env.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    })
    fs.rmSync(home, { recursive: true, force: true })
  }
})

async function readAll(stream: ReadableStream<Part>) {
  const parts: Part[] = []
  const reader = stream.getReader()
  for (;;) {
    const item = await reader.read()
    if (item.done) return parts
    parts.push(item.value)
  }
}

function success(parts: Part[], answer = "side answer") {
  expect(parts.map(p => p.type)).not.toContain("error")
  expect(parts.flatMap(p => p.type === "text-delta" ? [p.delta] : []).join("")).toBe(answer)
  expect(parts.some(p => p.type.startsWith("reasoning") || p.type.startsWith("tool"))).toBe(false)
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
}

function failed(parts: Part[], status: number) {
  expect(parts.filter(p => p.type !== "stream-start").map(p => p.type)).toEqual(["error"])
  const error = parts.find(p => p.type === "error")?.error
  expect(APICallError.isInstance(error)).toBe(true)
  expect(error).toMatchObject({ statusCode: status, isRetryable: false, responseHeaders: { "x-should-retry": "false" } })
  if (status === 429) expect((error as APICallError).responseHeaders?.["retry-after-ms"]).toBe("1234")
}

let rpcId = 0
async function rpc(server: AcpMcpServerHttp, method: string, params = {}) {
  const headers = new Headers({ "Content-Type": "application/json" })
  for (const { name, value } of server.headers ?? []) headers.set(name, value)
  const response = await fetch(server.url, {
    method: "POST", headers, signal: AbortSignal.timeout(2500),
    body: JSON.stringify({ jsonrpc: "2.0", method, id: ++rpcId, params }),
  })
  const body = await response.text()
  return { status: response.status, result: response.ok ? JSON.parse(body).result : undefined }
}

type Kind = "generate" | "title" | "compaction"
type Side = {
  kind?: Kind; rows?: unknown[]; nudge?: boolean; agent?: string; guidance?: string
  header?: string | null; signal?: AbortSignal; variant?: string; model?: string
  replaceImage?: string
  direct?: boolean
  trailingStatus?: boolean
  beforeCorePrompt?: (prompt: LanguageModelV3Prompt) => void
}
type Setup = {
  prefix?: unknown[]
  primaryAgent?: string; workerHttp?: boolean
  setupError?: { stage: "authenticate" | "applyModel"; code: number }
  history?: string; noBoundary?: boolean; workerFork?: boolean; timed?: boolean
  fault?: "permission" | "elicitation" | "tool_call" | "tool_call_update" | "empty" | "max_tokens" | "throw"
  forkError?: number | "undefined"
  hold?: "fork" | "prompt"; close?: Promise<void>; dispose?: Promise<void>
}

async function fixture(setup: Setup = {}) {
  const store = new Map<string, any>()
  const hooks = new Map<string, (input: any) => Effect.Effect<unknown>>()
  const hook = (name: string, fn: (input: any) => Effect.Effect<unknown>) =>
    Effect.sync(() => { hooks.set(name, fn) })
  let raw: unknown[] = []
  let role = "You maintain CI."
  let directory = cwd
  const ctx = {
    location: { directory: cwd },
    agent: { get: ({ agentID }: { agentID: string }) => Effect.succeed({ data: { id: agentID, system: role } }) },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => { store.set(key, value) }),
      remove: (key: string) => Effect.sync(() => { store.delete(key) }),
    },
    session: {
      hook, context: () => Effect.succeed(raw), get: () => Effect.succeed({ location: { directory } }),
      update: () => Effect.void,
    },
    tool: { hook }, aisdk: { hook },
    provider: { transform: () => Effect.void, reload: () => Effect.void },
    event: { subscribe: () => Stream.never },
  }
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const procs: Peer[] = []
  class Peer {
    readonly primary = !procs.length
    readonly id = this.primary ? "primary" : `side-${procs.length}`
    supportsFork = this.primary || setup.workerFork !== false
    supportsHttpMcp = this.primary || setup.workerHttp !== false
    supportsResume = true
    isClosed = false
    calls: string[] = []
    created: { cwd: string; mcpServers: AcpMcpServerHttp[] }[] = []
    forks: { source: string; cwd: string; servers: AcpMcpServerHttp[]; messageId: string; signal: AbortSignal }[] = []
    prompts: { id: string; blocks: AcpContentBlock[]; signal?: AbortSignal }[] = []
    cancelled: string[] = []
    notified: string[] = []
    closed: string[] = []
    selections: string[][] = []
    response?: unknown
    pending?: PromiseWithResolvers<AcpPromptResult>
    disposed = false
    model = "model"
    effort = "medium"
    constructor(readonly options: AcpProcessOptions) { procs.push(this) }
    async initialize() { this.calls.push("initialize") }
    failSetup(stage: "authenticate" | "applyModel") {
      if (this.primary || this.options.auxiliary || setup.setupError?.stage !== stage) return
      this.failRpc(setup.setupError.code)
    }
    failRpc(code: number): never {
      throw Object.assign(new Error("worker RPC failed"), {
        acpCode: code < 0 ? code : -32603,
        acpData: code < 0 ? undefined : { status: code === 429 ? "RESOURCE_EXHAUSTED" : "PERMISSION_DENIED", retryAfterMs: 1234 },
      })
    }
    async authenticate() { this.calls.push("authenticate"); this.failSetup("authenticate"); return {} }
    async newSession(input: Peer["created"][number]) {
      this.created.push(input)
      return { sessionId: this.id, ...(!this.primary && { configOptions: this.config() }) }
    }
    config() {
      const select = (id: string, currentValue: string, values: string[]) =>
        ({ id, type: "select", currentValue, options: values.map(value => ({ value, name: value })) })
      return [select("model", this.model, ["model", "other"]), select("thought_level", this.effort, ["low", "medium", "high"])]
    }
    async forkSession(source: string, cwd: string, servers: AcpMcpServerHttp[], messageId: string, signal: AbortSignal) {
      this.calls.push("fork")
      this.forks.push({ source, cwd, servers, messageId, signal })
      if (setup.hold === "fork") await this.pause(signal)
      const code = setup.forkError
      if (code === "undefined") return
      if (code) this.failRpc(code)
      return { sessionId: this.id, configOptions: this.config() }
    }
    async pause(signal?: AbortSignal) {
      started.resolve()
      signal?.addEventListener("abort", () => release.resolve(), { once: true })
      await release.promise
      signal?.throwIfAborted()
    }
    async setModel(id: string, value: string) { this.selections.push([id, "model", value]); return {} }
    async setMode() { return {} }
    async setConfigOption(id: string, key: string, value: string) {
      this.selections.push([id, key, value])
      this.failSetup("applyModel")
      if (key === "model") this.model = value
      if (key === "thought_level") this.effort = value
      return { configOptions: this.config() }
    }
    async prompt(id: string, blocks: AcpContentBlock[], opts?: { signal?: AbortSignal; onWrite?: (p: Promise<void>) => void }) {
      this.calls.push("prompt")
      this.prompts.push({ id, blocks, signal: opts?.signal })
      opts?.onWrite?.(Promise.resolve())
      if (this.primary) {
        this.pending = Promise.withResolvers<AcpPromptResult>()
        return this.pending.promise
      }
      if (setup.hold === "prompt") await this.pause(opts?.signal)
      if (setup.timed) await delay(Math.floor(Buffer.byteLength(JSON.stringify(blocks)) / 2000))
      const update = this.options.onUpdate!
      update(id, { sessionUpdate: "agent_thought_chunk", content: text("private") })
      update("foreign", { sessionUpdate: "agent_message_chunk", content: text("foreign") })
      if (setup.fault !== "empty") {
        const ack = blocks[0]?.type === "text" && blocks[0].text.includes('reply only with "OK"')
        for (const chunk of ack ? ["OK"] : ["side ", "answer"]) update(id, { sessionUpdate: "agent_message_chunk", content: text(chunk) })
      }
      switch (setup.fault) {
        case "permission": this.response = await this.options.onPermissionRequest?.({ sessionId: id }); break
        case "elicitation": this.response = await this.options.onElicitation?.({ sessionId: id }); break
        case "tool_call": case "tool_call_update":
          update(id, { sessionUpdate: setup.fault, toolCallId: "forbidden", name: "run" }); break
        case "throw": throw Object.assign(new Error("prompt failed"), { acpCode: -32603 })
      }
      return { stopReason: setup.fault === "max_tokens" ? "max_tokens" : "end_turn" }
    }
    answer(value = reply, messageId: string | null = boundary, stopReason = "end_turn") {
      this.options.onUpdate!(this.id, { sessionUpdate: "agent_message_chunk", content: text(value),
        ...(!setup.noBoundary && messageId !== null && { messageId }) })
      this.pending!.resolve({ stopReason })
    }
    async cancel(id: string) { this.cancelled.push(id); this.pending?.resolve({ stopReason: "cancelled" }) }
    notifyCancel(id: string) { this.notified.push(id) }
    async closeSession(id: string) { this.closed.push(id); if (!this.primary) await setup.close }
    async dispose() {
      this.calls.push("dispose")
      if (!this.primary) await (setup.timed ? delay(80) : setup.dispose)
      this.isClosed = this.disposed = true
    }
    killImmediate() { this.calls.push("kill"); this.isClosed = true }
  }

  // The plugin owns the manager. Install its process factory at the same
  // public initialization seam as steering.test.ts, restoring it before I/O.
  let bridge!: SessionBridgeManager
  const scope = Effect.runSync(Scope.make())
  scopes.push(scope)
  const load = SessionBridgeManager.prototype.loadCachedModels
  SessionBridgeManager.prototype.loadCachedModels = async function () {
    bridge = this
    Object.assign(this, { createProcFn: (options: AcpProcessOptions) => new Peer(options), discoverModelsFn: async () => [] })
    return { stale: false, changed: false }
  }
  try {
    await Effect.runPromise(Scope.provide(scope)((plugin as any).effect(ctx)))
  } finally {
    SessionBridgeManager.prototype.loadCachedModels = load
  }
  const run = (key: string, input: unknown) => Effect.runPromise(hooks.get(key)!(input))
  const sdk: any = {}
  await run("sdk", sdk)
  const first = user("u", setup.history ?? historyText)
  const initialRows = [...(setup.prefix ?? []), first]
  const history = [...initialRows, assistant]
  async function open(kind: Kind | "primary", rows: unknown[], opts: Side = {}) {
    const input: any = {
      model: { providerID, variant: opts.variant }, sessionID: sid, agent: "agent" in opts ? opts.agent : setup.primaryAgent ?? "build",
      messages: structuredClone(rows), options: {},
      tools: { run: { description: "Run a check", input: { type: "object", properties: {} } } },
      system: [text("host"), { ...text("instructions"), metadata: { experimental: {
        instructions: [{ key: "core/instructions", text: opts.guidance ?? "Check tests first." }],
      } } }],
    }
    if (kind === "primary") raw = input.messages.map((m: any, i: number) => ({ id: m.id ?? `m${i}`, type: m.role, text: m.content[0]?.text }))
    // Keep guidance identical even when no agent lookup runs.
    if (opts.direct || input.agent === undefined) input.system = [text(procs[0].options.harnessContext!)]
    const headers: Record<string, string> = {}
    if (opts.direct) {
      headers["x-opencode-session-id"] = sid
      headers["x-opencode-request-kind"] = kind
      input.tools = {}
    } else {
      await run(kind === "primary" ? "context" : kind, input)
      await run("model.request", { ...input, headers, kind })
    }
    if (opts.header === null) delete headers["x-opencode-session-id"]
    else if (opts.header !== undefined) headers["x-opencode-session-id"] = opts.header
    const prompt: LanguageModelV3Prompt = []
    const media: { type: "file"; mediaType: string; data: string }[] = []
    for (const [i, { role, content }] of input.messages.entries()) {
      const parts = content.map((p: any) => {
        if (p.type === "media") throw new Error("Expected native tool-result files, not plugin Media.Asset")
        if (p.type === "tool-call") return { type: p.type, toolCallId: p.id, toolName: p.name, input: p.input, providerOptions: p.providerMetadata }
        if (p.type === "text" && role === "assistant") return { type: p.type, text: p.text, providerOptions: p.providerMetadata }
        if (p.type !== "tool-result") return p
        let output = p.result
        if (role === "assistant" && output.type === "content") {
          output = { type: "content", value: output.value.map((item: any) => {
            if (item.type !== "file") return item
            const data = /^data:[^;,]+(?:;[^,]*)?;base64,(.*)$/s.exec(item.uri)?.[1]
            const image = item.mime.toLowerCase().startsWith("image/")
            if (data === undefined) return { type: image ? "image-url" : "file-url", url: item.uri }
            return image ? { type: "image-data", data: opts.replaceImage ?? data, mediaType: item.mime }
              : { type: "file-data", data, mediaType: item.mime, filename: item.name }
          }) }
        } else if (output.type === "content") {
          output = { type: "content", value: output.value.filter((item: any) => {
            if (item.type !== "file") return true
            media.push({ type: "file", mediaType: item.mime, data: item.uri.split(",")[1] })
            return false
          }) }
        }
        return { type: p.type, toolCallId: p.id, toolName: p.name, output }
      })
      prompt.push({ role, content: parts })
      if (media.length && input.messages[i + 1]?.role !== "tool") {
        prompt.push({ role: "user", content: [text("Attached media from tool result:"), ...media.splice(0)] })
      }
    }
    if (input.system.length) prompt.unshift({ role: "system", content: input.system.map((p: any) => p.text).join("\n\n") })
    opts.beforeCorePrompt?.(prompt)
    if (kind === "compaction") {
      for (const value of [CORE_COMPACTION_PROMPT, ...(opts.nudge ? [CORE_COMPACTION_NUDGE] : [])]) {
        prompt.push({ role: "user", content: [text(value)] })
      }
    }
    const lm: LanguageModelV3 = sdk.sdk.languageModel(opts.model ?? "model")
    return (await lm.doStream({
      headers, prompt, providerOptions: { [providerID]: input.options }, abortSignal: opts.signal,
      tools: Object.keys(input.tools).map(name => ({ type: "function", name, inputSchema: input.tools[name].input })),
    })).stream
  }
  const side = (opts: Side = {}) => open(opts.kind ?? "generate", [
    ...(opts.rows ?? history), ...(opts.kind === "compaction" ? [] : [user("side", request)]),
    ...(opts.trailingStatus ? [{ role: "assistant", id: "status", content: [
      { ...text("Local status"), providerMetadata: { [providerID]: { localStatus: true } } },
    ] }] : []),
  ], opts)
  const initial = await open("primary", initialRows)
  const primary = procs[0]
  primary.answer()
  success(await readAll(initial), reply)
  await tick()
  const relay = primary.created[0].mcpServers[0]
  const snapshot = structuredClone(store.get(binding))
  expect(snapshot.sync.groups.at(-1).boundary?.messageId).toBe(setup.noBoundary ? undefined : boundary)
  const untouched = () => {
    expect(bridge.getState(sid)).toMatchObject({ busy: false, connected: true, acpSessionId: primary.id })
    expect(store.get(binding)).toEqual(snapshot)
    expect(primary.prompts).toHaveLength(1)
    expect(primary.cancelled.concat(primary.notified, primary.closed)).toEqual([])
    expect(primary.isClosed).toBe(false)
    expect(primary.calls).not.toContain("dispose")
  }
  return { primary, procs, bridge, relay, history, open, side, untouched, started, release, bindingState: () => store.get(binding),
    storage: ctx.storage,
    changeRole: () => { role = "You review releases." },
    moveSession: () => { directory = path.join(home, "moved"); fs.mkdirSync(directory) },
    next: (extra: unknown[] = []) => open("primary", [...history, user("next", "Continue."), ...extra]),
    send: async (opts?: Side) => readAll(await side(opts)),
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>
function forked(f: Fixture, index = 1) {
  const peer = f.procs[index]
  expect(peer.forks).toHaveLength(1)
  expect(peer.created).toEqual([])
  expect(peer.calls.slice(0, 3)).toEqual(["initialize", "authenticate", "fork"])
  expect(peer.options).toMatchObject({ harness: true, cwd, dangerouslySkipPermissions: false, harnessContext: f.primary.options.harnessContext })
  const fork = peer.forks[0]
  expect(fork).toMatchObject({ source: f.primary.id, cwd, messageId: boundary })
  expect(fork.signal).toBeInstanceOf(AbortSignal)
  expect(fork.servers).toHaveLength(1)
  expect(fork.servers[0]).toMatchObject({ name: "oc", type: "http" })
  return peer
}
function fallback(f: Fixture, expected = historyText, last = request) {
  const peer = f.procs.at(-1)!
  expect(peer.options.auxiliary).toBe(true)
  expect(peer.created).toEqual([{ cwd: peer.options.cwd, mcpServers: [] }])
  expect(peer.forks).toEqual([])
  expect(peer.prompts).toHaveLength(1)
  const blocks = peer.prompts[0].blocks
  expect(blocks.at(-1)).toEqual(text(last))
  if (expected) {
    const payload = blocks.map(b => b.type === "text" ? b.text : "").join("")
    expect(payload).toContain(expected)
    expect(payload).toContain(reply)
  }
  return peer
}

describe("method A: post-update fork and compaction safety", () => {
  const digest = (value: string) => createHash("sha256").update(value).digest("hex")
  const revised = (f: Fixture) => f.primary.options.harnessContext!.replace("You maintain CI.", "You review releases.")

  async function turn(f: Fixture, rows: unknown[], n: number, messageId: string | null = `m${n}`) {
    const question = user(`u${n}`, `Question ${n}`)
    const stream = await f.open("primary", [...rows, question])
    expect(f.primary.isClosed).toBe(false)
    expect(f.primary.prompts).toHaveLength(n)
    const value = `Answer ${n}`
    f.primary.answer(value, messageId)
    success(await readAll(stream), value)
    await tick()
    expect(f.bindingState().sync.groups.at(-1).boundary?.messageId).toBe(messageId ?? undefined)
    return [...rows, question, { ...assistant, id: `a${n}`, content: [{ ...text(value), providerMetadata: metadata }] }]
  }

  async function updated(messageId: string | null = "m2") {
    const f = await fixture()
    const { profile, guidance: { agent } } = f.bindingState()
    f.changeRole()
    const rows = await turn(f, f.history, 2, messageId)
    expect(f.bindingState().profile).toBe(profile)
    expect(f.bindingState().sync.groups).toHaveLength(4)
    expect(f.bindingState().guidance).toEqual({ agent, baseline: digest(revised(f)), at: 4 })
    return { f, rows }
  }

  async function replay(f: Fixture, context: string, opts: Side = {}) {
    success(await f.send(opts))
    expect(f.procs.flatMap(p => p.forks.map(fork => fork.messageId))).toEqual([])
    const peer = fallback(f, historyText, opts.kind === "compaction" ? CORE_COMPACTION_PROMPT : request)
    expect(peer.options.auxiliaryContext).toBe(context)
  }

  async function native(f: Fixture, rows: unknown[], kind: "generate" | "compaction", messageId: string) {
    const index = f.procs.length
    success(await f.send({ kind, rows }))
    expect(f.procs).toHaveLength(index + 1)
    const peer = f.procs[index]
    expect(peer.created).toEqual([])
    expect(peer.forks).toHaveLength(1)
    expect(peer.forks[0]).toMatchObject({ source: f.primary.id, cwd, messageId })
    expect(peer.prompts.map(p => p.blocks)).toEqual([[text(kind === "generate" ? request : CORE_COMPACTION_PROMPT)]])
  }

  test("pending guidance blocks a fork even when both contexts match the old baseline", async () => {
    const f = await fixture()
    const s = (f.bridge as any).sessions.get(sid)
    s.guidance = { ...s.guidance, pending: digest(revised(f)) }
    await replay(f, f.primary.options.harnessContext!)
  })

  test("a baseline matching only the auxiliary context cannot authorize a fork", async () => {
    const f = await fixture()
    const s = (f.bridge as any).sessions.get(sid)
    f.changeRole()
    s.guidance = { ...s.guidance, baseline: digest(revised(f)) }
    expect(s.contextSnapshot.systemText).toBe(f.primary.options.harnessContext)
    await replay(f, revised(f))
  })

  test("an auxiliary context differing from the confirmed baseline replays its own instructions", async () => {
    const { f, rows } = await updated()
    const guidance = "Check lint instead."
    await replay(f, revised(f).replace("Check tests first.", guidance), { rows, guidance })
  })

  for (const kind of ["generate", "compaction"] as const) {
    test(`${kind} forks at the confirmed update boundary m2 without replay`, async () => {
      const { f, rows } = await updated()
      await native(f, rows, kind, "m2")
    })
  }

  test("withoutTail compaction trimmed to m1 replays with the updated instructions", async () => {
    const { f, rows } = await updated()
    await replay(f, revised(f), { kind: "compaction", rows, beforeCorePrompt(prompt) {
      expect(prompt.splice(-2).map(row => row.role)).toEqual(["user", "assistant"])
    } })
  })

  test("an update without a messageId blocks m1 until a safe boundary m3 exists", async () => {
    const { f, rows } = await updated(null)
    await replay(f, revised(f), { rows })
    const third = await turn(f, rows, 3)
    await native(f, third, "generate", "m3")
  })

  function primaryCompletion(parts: Part[]) {
    expect(parts.find(p => p.type === "error")).toBeUndefined()
    expect(parts.flatMap(p => p.type === "text-delta" ? [p.delta] : []).join("")).toBe("side answer")
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" } })
  }

  test("primary fork at m2 publishes the confirmed guidance after split catch-up", async () => {
    const { f, rows } = await updated()
    const { agent } = f.bindingState().guidance
    await turn(f, rows, 3)
    const unseen = "Branch history: " + "x".repeat(220_000)
    const live = "Continue the branch."
    const stream = await f.open("primary", [
      ...rows, user("branch", unseen),
      { ...assistant, id: "branch-answer", content: [{ ...text("Branch answer."), providerMetadata: metadata }] },
      user("live", live),
    ])
    const peer = f.procs.at(-1)!
    if (peer === f.primary) peer.answer("side answer")
    primaryCompletion(await readAll(stream))
    await tick()
    expect(f.procs.flatMap(p => p.created)).toHaveLength(1)
    expect(peer.forks).toHaveLength(1)
    expect(peer.forks[0]).toMatchObject({ source: f.primary.id, cwd, messageId: "m2" })
    const chunks = peer.prompts.slice(0, -1)
    expect(chunks.length).toBeGreaterThan(1)
    const history = chunks.flatMap(({ id, blocks }) => {
      expect(id).toBe(peer.id)
      expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining('reply only with "OK"') })
      return blocks.slice(1).flatMap(b => b.type === "text" ? [b.text] : [])
    }).join("")
    expect(history).toContain(unseen)
    expect(history).toContain("Branch answer.")
    expect(history).not.toContain(live)
    expect(peer.prompts.at(-1)).toMatchObject({ id: peer.id, blocks: [text(live)] })
    expect(f.bindingState().id).toBe(peer.id)
    expect(f.bindingState().guidance).toEqual({ agent, baseline: digest(revised(f)), at: 4 })
  })

  test("an aborted fork fence allows a fresh primary when history changes before the fork point", async () => {
    const { f, rows } = await updated()
    await turn(f, rows, 3)
    const before = structuredClone(f.bindingState())
    const abort = new AbortController()
    const set = f.storage.set
    // Let the rewind write land, but withhold its acknowledgement until cancellation.
    f.storage.set = (key, value) => key !== binding ? set(key, value) : Effect.tap(set(key, value), () =>
      Effect.promise(() => { f.started.resolve(); return f.release.promise }))
    const branch = "Branch at the second answer."
    const opening = f.open("primary", [...rows, user("branch", branch)], { signal: abort.signal })
    try {
      await Promise.race([f.started.promise, opening.then(() => { throw new Error("Missing fork fence") })])
      expect(f.bindingState().id).toBe(f.procs.at(-1)!.id)
    } finally {
      abort.abort()
      f.storage.set = set
      f.release.resolve()
    }
    await expect(opening).rejects.toHaveProperty("name", "AbortError")
    await tick()
    const abandoned = f.procs.at(-1)!
    expect(abandoned.forks).toMatchObject([{ source: f.primary.id, messageId: "m2" }])
    expect(abandoned.created).toEqual([])
    expect(abandoned.prompts).toEqual([])
    expect(f.bindingState()).toEqual(before)

    const edited = "Review the release checks instead."
    const stream = await f.open("primary", [user("u", edited), assistant, user("live", request)])
    primaryCompletion(await readAll(stream))
    await tick()
    const fresh = f.procs.at(-1)!
    expect(abandoned.prompts).toEqual([])
    expect(fresh.created).toHaveLength(1)
    expect(fresh.options.harnessContext).toBe(revised(f))
    const blocks = fresh.prompts[0].blocks
    expect(blocks.at(-1)).toEqual(text(request))
    const history = JSON.stringify(blocks.slice(0, -1))
    expect(history).toContain("<conversation-checkpoint>")
    expect(history).toContain(edited)
    expect(history).toContain(reply)
    expect(history).not.toContain(historyText)
    expect(history).not.toContain(branch)
    expect(f.bindingState().id).toBe(fresh.id)
    expect(f.bridge.getState(sid)).toMatchObject({ busy: false, acpSessionId: fresh.id })
  })

  for (const target of ["m1", "m3"]) {
    test(`primary rewind to ${target} ${target === "m1" ? "starts fresh with updated instructions" : "forks without replay"}`, async () => {
      const { f, rows } = await updated()
      const third = await turn(f, rows, 3)
      await turn(f, third, 4)
      const prefix = target === "m1" ? f.history : third
      const stream = await f.open("primary", [...prefix, user("branch", "Branch here.")])
      const peer = f.procs.at(-1)!
      if (peer === f.primary) peer.answer("side answer")
      primaryCompletion(await readAll(stream))
      const forks = f.procs.flatMap(p => p.forks)
      if (target === "m1") {
        expect(forks.map(fork => fork.messageId)).toEqual([])
        expect(f.procs.flatMap(p => p.created)).toHaveLength(2)
        expect(peer.options.harnessContext).toBe(revised(f))
        expect(JSON.stringify(peer.prompts.at(-1)!.blocks)).toContain(historyText)
      } else {
        expect(forks).toHaveLength(1)
        expect(forks[0]).toMatchObject({ source: f.primary.id, cwd, messageId: "m3" })
        expect(f.procs.flatMap(p => p.created)).toHaveLength(1)
        expect(peer.prompts.at(-1)!.blocks).toEqual([text("Branch here.")])
      }
    })
  }
})

describe("auxiliary fork", () => {
  for (const mime of ["image/png", "application/pdf"]) {
    test(`${mime} tool content fingerprints agree across Core lowering and bind the bytes`, () => {
      const name = "check.out"
      const projected = projectedRowFingerprint({ role: "assistant", id: "a", content: [
        { type: "tool-result", id: "c", name: "run", result: { type: "content", value: [
          text("output"), { type: "file", mime, name, uri: `data:${mime};charset=utf-8;base64,YQ==` },
        ] } },
      ] })
      const lowered = (data: string) => loweredRowFingerprint({ role: "assistant", content: [
        { type: "tool-result", toolCallId: "c", toolName: "run", output: { type: "content", value: [
          text("output"), mime === "image/png" ? { type: "image-data", mediaType: mime, data }
            : { type: "file-data", mediaType: mime, filename: name, data },
        ] } },
      ] })
      expect(lowered("YQ==")).toBe(projected)
      expect(lowered("Yg==")).not.toBe(projected)
    })
  }

  test("inline tool images fork without replay unless the lowered bytes change", async () => {
    const file = { type: "file", mime: "image/png", name: "check.png", uri: "data:image/png;base64,YQ==" }
    const f = await fixture({ prefix: [
      user("before", "Run the checks."),
      { role: "assistant", id: "call", content: [{ type: "tool-call", id: "c", name: "run", input: {}, providerMetadata: metadata }] },
      { role: "tool", id: "result", content: [{ type: "tool-result", id: "c", name: "run", result: { type: "content", value: [file] } }] },
    ] })
    for (const kind of ["generate", "compaction"] as const) {
      success(await f.send({ kind }))
      expect(forked(f, f.procs.length - 1).prompts[0].blocks).toEqual([text(kind === "generate" ? request : CORE_COMPACTION_PROMPT)])
    }
    success(await f.send({ replaceImage: "Yg==" }))
    expect(fallback(f).prompts[0].blocks).toContainEqual({ type: "image", mimeType: "image/png", data: "Yg==" })
    f.untouched()
  })

  test("generate isolates discovery and revokes access on completion; primary binding and relay survive the fork", async () => {
    const f = await fixture({ hold: "prompt" })
    const tools = (await rpc(f.relay, "tools/list")).result.tools
    expect(tools.map((t: any) => t.name)).toContain("run")
    const result = f.send({ model: "other", variant: "high" })
    await Promise.race([f.started.promise, result])
    try {
      const peer = forked(f)
      expect(peer.prompts).toEqual([{ id: peer.id, blocks: [text(request)], signal: expect.any(AbortSignal) }])
      expect(peer.selections).toEqual([[peer.id, "model", "other"], [peer.id, "thought_level", "high"]])
      const side = peer.forks[0].servers[0]
      expect(side.url).not.toBe(f.relay.url)
      const auth = (s: AcpMcpServerHttp) => s.headers?.find(h => h.name.toLowerCase() === "authorization")?.value
      expect(auth(side)).toBeTruthy()
      expect(auth(side)).not.toBe(auth(f.relay))
      expect(await rpc(side, "initialize")).toMatchObject({ status: 200, result: { capabilities: { tools: {} } } })
      expect(await rpc(side, "tools/list")).toEqual({ status: 200, result: { tools } })
      expect((await rpc(f.relay, "tools/list")).result.tools).toEqual(tools)
      f.untouched()
    } finally {
      f.release.resolve()
      await result
    }
    success(await result)
    const revoked = f.procs[1].forks[0].servers[0]
    expect((await rpc(revoked, "tools/list")).status).toBe(401)
    expect((await rpc(revoked, "tools/call", { name: "run", arguments: {} })).status).toBe(401)
    f.untouched()
    const next = await f.next()
    expect(f.procs).toHaveLength(2)
    expect(f.primary.prompts[1]).toMatchObject({ id: f.primary.id, blocks: [text("Continue.")] })
    f.primary.answer("continued", "next-boundary")
    success(await readAll(next), "continued")
    expect((await rpc(f.relay, "tools/list")).result.tools).toEqual(tools)
  })

  test("authenticated HTTP tools/call alone invalidates a buffered fork answer without dispatching a tool", async () => {
    const f = await fixture({ hold: "prompt" })
    const dispatch = spyOn(f.bridge as any, "handleIncomingMcpCall")
    const result = f.send()
    try {
      await Promise.race([f.started.promise, result])
      const peer = forked(f)
      peer.options.onUpdate!(peer.id, { sessionUpdate: "agent_message_chunk", content: text("partial") })
      const relay = peer.forks[0].servers[0]
      expect((await rpc(relay, "tools/list")).status).toBe(200)
      expect((await rpc(relay, "tools/call", { name: "run", arguments: {} })).status).toBe(401)
      f.release.resolve()
      failed(await result, 422)
      expect(dispatch).not.toHaveBeenCalled()
      expect(f.procs).toHaveLength(2)
      f.untouched()
    } finally {
      f.release.resolve()
      dispatch.mockRestore()
      await result
    }
  })

  test("generate catches up only the unseen system update before the raw request", async () => {
    const f = await fixture()
    success(await f.send({ rows: [...f.history, { role: "system", id: "update", content: [text("Use staging now.")] }] }))
    const blocks = forked(f).prompts[0].blocks
    expect(blocks.at(-1)).toEqual(text(request))
    const preceding = JSON.stringify(blocks.slice(0, -1))
    expect(preceding).toContain("Use staging now.")
    expect(preceding).not.toContain(historyText)
    expect(preceding).not.toContain(reply)
    f.untouched()
  })

  test("generate forks before confirmed system steering and catches up the whole steered turn", async () => {
    const f = await fixture()
    const stream = await f.next()
    const original = f.primary.pending!
    expect((await rpc(f.relay, "tools/list")).status).toBe(200)
    const result = rpc(f.relay, "tools/call", { name: "run", arguments: {} })
    const id = (await readAll(stream)).find(p => p.type === "tool-call")!.toolCallId
    const extra = [
      { role: "assistant", content: [{ type: "tool-call", id, name: "run", input: {}, providerMetadata: metadata }] },
      { role: "tool", content: [{ type: "tool-result", id, name: "run", result: { type: "text", value: "passed" } }] },
      { role: "system", id: "update", content: [text("Use staging now.")] },
    ]
    const resumed = await f.next(extra)
    expect((await result).result.content).toEqual([text("passed")])
    expect(f.primary.prompts[2].blocks).toEqual([text("<system-update>\nUse staging now.\n</system-update>")])
    original.resolve({ stopReason: "end_turn" })
    const steered = "Staging passed."
    f.primary.answer(steered, "native-reply-2")
    success(await readAll(resumed), steered)
    await tick()
    const state = f.bindingState()
    expect(state.sync.interrupted).not.toBe(true)
    expect(state.sync.groups[1].boundary).toEqual({ messageId: boundary })
    expect(state.sync.groups.at(-1).hash).toBe(replyCheckpoint(steered).hash)
    expect(state.sync.groups.at(-1).boundary).toBeUndefined()
    const rows = [...f.history, user("next", "Continue."), ...extra,
      { ...assistant, id: "second", content: [{ ...text(steered), providerMetadata: metadata }] }]
    success(await f.send({ rows }))
    const blocks = forked(f).prompts[0].blocks
    expect(blocks.slice(1)).toEqual([text("\n\n"), text(request)])
    expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringMatching(
      /^<conversation-checkpoint>[^]*Continue\.[^]*run[^]*passed[^]*Use staging now\.[^]*Staging passed\.[^]*<\/conversation-checkpoint>$/) })
    expect(JSON.stringify(blocks)).not.toContain(historyText)
    expect(JSON.stringify(blocks)).not.toContain(reply)
  })

  function splitGenerate(peer: Fixture["procs"][number]) {
    expect(peer.prompts.length).toBeGreaterThan(1)
    const payload = peer.prompts.flatMap(({ id, blocks }, i) => {
      expect(id).toBe(peer.id)
      const last = i === peer.prompts.length - 1
      expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining(
        last ? "followed by the request" : 'reply only with "OK"') })
      if (last) expect(blocks.at(-1)).toEqual(text(request))
      else expect(blocks).not.toContainEqual(text(request))
      return blocks.slice(1).flatMap(b => b.type === "text" ? [b.text] : [])
    })
    return payload.join("")
  }

  test("generate splits oversized fork catch-up without replaying the completed turn or returning acknowledgments", async () => {
    const f = await fixture()
    const update = "Use staging now. " + "x".repeat(220_000)
    success(await f.send({ rows: [...f.history, { role: "system", id: "update", content: [text(update)] }] }))
    const payload = splitGenerate(forked(f))
    expect(payload).toContain(update)
    expect(payload).not.toContain(historyText)
    expect(payload).not.toContain(reply)
    expect(f.procs).toHaveLength(2)
    f.untouched()
  })

  test("model drift during the first fork catch-up chunk stops generate before the final request", async () => {
    const f = await fixture({ hold: "prompt" })
    const result = f.send({ rows: [...f.history, { role: "system", id: "update", content: [text("x".repeat(220_000))] }] })
    try {
      await Promise.race([f.started.promise, result])
      const peer = forked(f)
      expect(peer.prompts[0].blocks[0]).toMatchObject({ text: expect.stringContaining('reply only with "OK"') })
      peer.model = "other"
      peer.options.onUpdate!(peer.id, { sessionUpdate: "config_option_update", configOptions: peer.config() })
      f.release.resolve()
      failed(await result, 422)
      expect(peer.prompts).toHaveLength(1)
      expect(f.procs).toHaveLength(2)
      f.untouched()
    } finally {
      f.release.resolve()
      await result
    }
  })

  test("generate splits oversized fallback replay and returns only the answer before disposal completes", async () => {
    const dispose = Promise.withResolvers<void>()
    const history = historyText + "x".repeat(220_000)
    const f = await fixture({ history, dispose: dispose.promise })
    f.primary.supportsFork = false
    const result = f.send()
    try {
      const parts = await Promise.race([result, delay(500).then(() => null)])
      expect(parts).not.toBeNull()
      success(parts!)
      expect(f.procs).toHaveLength(2)
      const peer = f.procs[1]
      expect(peer.options.auxiliary).toBe(true)
      expect(peer.forks).toEqual([])
      const payload = splitGenerate(peer)
      expect(payload).toContain(history)
      expect(payload).toContain(reply)
      expect(peer.calls).toContain("dispose")
      expect(peer.disposed).toBe(false)
      f.untouched()
    } finally {
      dispose.resolve()
      await result
    }
  })

  test("compaction and nudged retry fork independently with raw Core instructions last", async () => {
    const f = await fixture()
    for (const nudge of [false, true]) {
      success(await f.send({ kind: "compaction", nudge }))
      const peer = forked(f, nudge ? 2 : 1)
      expect(peer.prompts).toHaveLength(1)
      expect(peer.prompts[0].id).toBe(peer.id)
      expect(peer.prompts[0].blocks.filter(b => b.type !== "text" || b.text.trim())).toEqual(
        [CORE_COMPACTION_PROMPT, ...(nudge ? [CORE_COMPACTION_NUDGE] : [])].map(text))
      expect(peer.selections.flat()).not.toContain("low")
      f.untouched()
    }
  })

  test("withoutTail compaction of two completed turns forks at the first boundary with only Core's prompt", async () => {
    const f = await fixture()
    const stream = await f.next()
    f.primary.answer("continued", "next-boundary")
    success(await readAll(stream), "continued")
    await tick()
    const state = structuredClone(f.bindingState())
    expect(state.sync.groups.flatMap((g: any) => g.boundary ? [g.boundary.messageId] : [])).toEqual([boundary, "next-boundary"])
    const rows = [...f.history, user("next", "Continue."),
      { ...assistant, id: "second", content: [{ ...text("continued"), providerMetadata: metadata }] }]
    success(await f.send({ kind: "compaction", rows, beforeCorePrompt(prompt) {
      expect(prompt.splice(-2).map(row => row.role)).toEqual(["user", "assistant"])
    } }))
    expect(forked(f).prompts[0].blocks).toEqual([text(CORE_COMPACTION_PROMPT)])
    expect(f.bindingState()).toEqual(state)
  })

  test("compaction never mistakes a mutated trailing historical user row for a raw request", async () => {
    const f = await fixture()
    const changed = "<user>\nChanged history.\n</user>"
    success(await f.send({ kind: "compaction", rows: [...f.history, user("next", "Continue.")], beforeCorePrompt(prompt) {
      expect(prompt.pop()).toEqual({ role: "user", content: [text("<user>\nContinue.\n</user>")] })
      prompt.push({ role: "user", content: [text(changed)] })
    } }))
    expect(fallback(f, historyText, CORE_COMPACTION_PROMPT).prompts[0].blocks).toContainEqual(text(changed))
    expect(f.procs).toHaveLength(2)
    f.untouched()
  })

  test("a NUL in the primary snapshot cannot throw out of generate doStream", async () => {
    const f = await fixture()
    f.bridge.updateContextSnapshot(sid, { agent: "build", systemText: "invalid\0profile", tools: {} })
    const stream = await f.side()
    success(await readAll(stream))
    fallback(f)
    expect(f.procs).toHaveLength(2)
    f.untouched()
  })

  for (const type of ["tool-call", "tool-result"] as const) {
    test(`post-hook ${type} injection on staged assistant history invalidates the fingerprint`, async () => {
      const f = await fixture()
      success(await f.send({ beforeCorePrompt(prompt) {
        const row = prompt.find(row => row.role === "assistant")!
        const original = loweredRowFingerprint(row)
        const tool = { toolCallId: "injected", toolName: "run" }
        row.content.push(type === "tool-call" ? { type, ...tool, input: {} }
          : { type, ...tool, output: { type: "text", value: "unexpected" } })
        expect(loweredRowFingerprint(row)).not.toBe(original)
      } }))
      fallback(f)
      expect(f.procs).toHaveLength(2)
      f.untouched()
    })
  }

  test("agentless generate with identical guidance cannot use a build-bound primary", async () => {
    const f = await fixture()
    success(await f.send({ agent: undefined }))
    fallback(f)
    expect(f.procs).toHaveLength(2)
    f.untouched()
  })

  test("a trailing local-status assistant cannot turn a mismatched generate hook into an unhooked request", async () => {
    const f = await fixture({ primaryAgent: "" })
    success(await f.send({ agent: "review", trailingStatus: true }))
    fallback(f)
    expect(f.procs).toHaveLength(2)
    f.untouched()
  })

  test("direct agentless generate forks, but direct compaction cannot treat framed history as a raw suffix", async () => {
    const f = await fixture({ primaryAgent: "" })
    success(await f.send({ direct: true }))
    expect(forked(f).prompts[0].blocks).toEqual([text(request)])
    const tail = "<user>\nMore history.\n</user>"
    success(await f.send({ direct: true, kind: "compaction", rows: [...f.history, user("extra", tail)] }))
    expect(fallback(f, historyText, CORE_COMPACTION_PROMPT).prompts[0].blocks).toContainEqual(text(tail))
    expect(f.procs).toHaveLength(3)
    f.untouched()
  })

  for (const fault of ["permission", "elicitation", "tool_call", "tool_call_update", "empty", "max_tokens", "throw"] as const) {
    test(`refuses ${fault} after dispatch without partial output or replay`, async () => {
      const f = await fixture({ fault })
      const parts = await f.send()
      const peer = forked(f)
      if (fault === "permission") expect(peer.response).toEqual({ outcome: "cancelled" })
      if (fault === "elicitation") expect(peer.response).toEqual({ action: "decline" })
      failed(parts, 422)
      expect(f.procs).toHaveLength(2)
      f.untouched()
    })
  }

  for (const path of ["fork", "title", "fallback generate"] as const) {
    test(`${path} finishes before deferred teardown`, async () => {
      const close = Promise.withResolvers<void>()
      const dispose = Promise.withResolvers<void>()
      const f = await fixture({ close: close.promise, dispose: dispose.promise })
      if (path === "fallback generate") f.primary.supportsFork = false
      const result = f.send({ kind: path === "title" ? "title" : "generate" })
      try {
        const parts = await Promise.race([result, delay(200).then(() => null)])
        expect(parts).not.toBeNull()
        success(parts!)
        await tick()
        const peer = path === "fork" ? forked(f) : fallback(f)
        if (path === "fork") expect(peer.closed).toEqual([peer.id])
        close.resolve()
        await tick()
        expect(peer.calls).toContain("dispose")
        expect(peer.disposed).toBe(false)
        dispose.resolve()
        await tick()
        expect(peer.disposed).toBe(true)
        f.untouched()
      } finally {
        close.resolve()
        dispose.resolve()
        await result
      }
    })
  }

  test("disposeAll mid-fork kills the worker, aborts forkSession and settles the stream without replay", async () => {
    const f = await fixture({ hold: "fork" })
    const result = f.send()
    try {
      await Promise.race([f.started.promise, result])
      const peer = forked(f)
      await f.bridge.disposeAll()
      expect(peer.calls).toContain("kill")
      expect(peer.forks[0].signal.aborted).toBe(true)
      failed(await result, 422)
      expect(peer.prompts).toEqual([])
      expect(f.procs).toHaveLength(2)
    } finally {
      f.release.resolve()
      await result
    }
  })

  for (const stage of ["closeSession", "dispose", "replay dispose"] as const) {
    test(`disposeAll forces shutdown during deferred ${stage} without waiting for teardown`, async () => {
      const gate = Promise.withResolvers<void>()
      const f = await fixture(stage === "closeSession" ? { close: gate.promise } : { dispose: gate.promise })
      const replay = stage === "replay dispose"
      if (replay) f.primary.supportsFork = false
      try {
        success(await f.send())
        await tick()
        const peer = replay ? fallback(f) : forked(f)
        if (!replay) expect(peer.closed).toEqual([peer.id])
        expect(peer.calls.includes("dispose")).toBe(stage !== "closeSession")
        expect(peer.isClosed).toBe(false)
        const root = path.dirname(peer.options.cwd!)
        if (replay) expect(fs.existsSync(root)).toBe(true)
        await f.bridge.disposeAll()
        expect(peer.calls).toContain("kill")
        expect(peer.isClosed).toBe(true)
        if (replay) expect(fs.existsSync(root)).toBe(false)
        expect(fs.existsSync(cwd)).toBe(true)
      } finally {
        gate.resolve()
        await tick()
      }
    })
  }

  for (const stage of ["fork", "prompt", "reader"] as const) {
    test(`cancel during ${stage} revokes only the side relay and worker`, async () => {
      const f = await fixture({ hold: stage === "reader" ? "prompt" : stage })
      const controller = new AbortController()
      const stream = await f.side({ signal: controller.signal })
      const reader = stage === "reader" ? stream.getReader() : undefined
      const result = reader ? undefined : readAll(stream)
      try {
        // The unimplemented path completes instead of calling forkSession.
        await Promise.race([f.started.promise, ...(result ? [result] : [])])
        const peer = forked(f)
        const relay = peer.forks[0].servers[0]
        expect((await rpc(relay, "tools/list")).status).toBe(200)
        if (reader) await reader.cancel()
        else {
          controller.abort()
          expect((await result!).filter(p => p.type !== "stream-start").map(p => p.type)).toEqual(["error"])
        }
        await tick()
        expect((await rpc(relay, "tools/list")).status).toBe(401)
        if (stage === "fork") {
          expect(peer.forks[0].signal.aborted).toBe(true)
          expect(peer.prompts).toEqual([])
        } else {
          expect(peer.notified).toEqual([peer.id])
          expect(peer.prompts[0].signal?.aborted).toBe(true)
        }
        expect(peer.calls).toContain("dispose")
        expect(f.procs).toHaveLength(2)
        f.untouched()
      } finally {
        controller.abort()
        f.release.resolve()
        await result
      }
    })
  }

  for (const reason of ["title", "unsupported primary", "unsupported worker", "no HTTP MCP", "no messageId",
    "diverged", "empty history", "closed", "moved session directory", "system role", "guidance", "agent"] as const) {
    test(`${reason} uses fresh auxiliary replay`, async () => {
      const f = await fixture({ noBoundary: reason === "no messageId", workerFork: reason !== "unsupported worker" })
      const opts: Side = {}
      let expected = historyText
      switch (reason) {
        case "title": opts.kind = "title"; break
        case "unsupported primary": f.primary.supportsFork = false; break
        case "no HTTP MCP": f.primary.supportsHttpMcp = false; break
        case "diverged": expected = "Different history"; opts.rows = [user("u", expected), assistant]; break
        case "empty history": expected = ""; opts.rows = []; break
        case "closed": f.primary.isClosed = true; f.primary.options.onExit?.(1, null, ""); break
        case "system role": f.changeRole(); break
        case "moved session directory": f.moveSession(); break
        case "guidance": opts.guidance = "Check lint instead."; break
        case "agent": opts.agent = "review"; break
      }
      success(await f.send(opts))
      fallback(f, expected)
      expect(f.procs.flatMap(p => p.forks)).toEqual([])
      if (reason === "unsupported worker") {
        expect(f.procs).toHaveLength(3)
        expect(f.procs[1].isClosed).toBe(true)
      } else expect(f.procs).toHaveLength(2)
      if (reason !== "closed") f.untouched()
    })
  }

  for (const kind of ["generate", "compaction"] as const) for (const header of [null, "  "]) {
    test(`${kind} with ${header === null ? "missing" : "blank"} session ID never forks`, async () => {
      const f = await fixture()
      success(await f.send({ kind, header }))
      fallback(f, historyText, kind === "compaction" ? CORE_COMPACTION_PROMPT : request)
      expect(f.procs).toHaveLength(2)
      f.untouched()
    })
  }

  test("generate replays divergence after an earlier completed boundary", async () => {
    const f = await fixture()
    const stream = await f.next()
    f.primary.answer("continued", "next-boundary")
    success(await readAll(stream), "continued")
    await tick()
    expect(f.bindingState().sync.groups[1].boundary).toEqual({ messageId: boundary })
    success(await f.send({ rows: [...f.history, user("next", "Edited second question."),
      { ...assistant, id: "second", content: [{ ...text("continued"), providerMetadata: metadata }] }] }))
    expect(JSON.stringify(fallback(f).prompts[0].blocks)).toContain("Edited second question.")
    expect(f.procs).toHaveLength(2)
  })

  test("generate replays an unsettled tool boundary with no earlier settled boundary", async () => {
    const f = await fixture()
    const call = { ...assistant, content: [...assistant.content,
      { type: "tool-call", id: "c", name: "run", input: {}, providerMetadata: metadata }] }
    const p = new Projection()
    p.input("u", "User", historyText)
    p.response(call as any)
    expect(p.groups[1].settled).toBe(false)
    const state = snapshot(p.frame([], false))
    state.groups[1].boundary = { messageId: boundary }
    const session = (f.bridge as any).sessions.get(sid)
    session.sync = state
    success(await f.send({ rows: [f.history[0], call] }))
    expect(JSON.stringify(fallback(f).prompts[0].blocks)).toContain("run")
    expect(f.procs).toHaveLength(2)
  })

  test("interrupted primary cannot fork at an earlier completed boundary", async () => {
    const f = await fixture()
    const stream = await f.next()
    f.primary.answer("unfinished", "partial-boundary", "max_tokens")
    expect((await readAll(stream)).at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "length" } })
    expect(f.bridge.getState(sid)).toMatchObject({ connected: true, busy: false })
    await tick()
    expect(f.bindingState().sync.interrupted).toBe(true)
    expect(f.bindingState().sync.groups[1].boundary).toEqual({ messageId: boundary })
    success(await f.send({ rows: [...f.history, user("next", "Continue."),
      { ...assistant, id: "partial", content: [{ ...text("unfinished"), providerMetadata: metadata }] }] }))
    expect(JSON.stringify(fallback(f).prompts[0].blocks)).toContain("unfinished")
    expect(f.procs).toHaveLength(2)
  })

  for (const parked of [false, true]) {
    test(`${parked ? "parked tool step" : "streaming primary"} survives side replay and resumes`, async () => {
      const f = await fixture()
      let stream = await f.next()
      let result: Promise<Awaited<ReturnType<typeof rpc>>> | undefined
      let id = ""
      if (parked) {
        expect((await rpc(f.relay, "tools/list")).status).toBe(200)
        result = rpc(f.relay, "tools/call", { name: "run", arguments: {} })
        const parts = await readAll(stream)
        id = parts.find(p => p.type === "tool-call")!.toolCallId
      }
      expect(f.bridge.getState(sid).busy).toBe(true)
      success(await f.send())
      fallback(f)
      expect(f.procs).toHaveLength(2)
      expect(f.bridge.getState(sid).busy).toBe(true)
      if (parked) {
        stream = await f.next([
          { role: "assistant", content: [{ type: "tool-call", id, name: "run", input: {}, providerMetadata: metadata }] },
          { role: "tool", content: [{ type: "tool-result", id, name: "run", result: { type: "text", value: "passed" } }] },
        ])
        expect((await result!).result.content).toEqual([text("passed")])
      }
      f.primary.answer("continued", "next-boundary")
      success(await readAll(stream), "continued")
      expect(f.primary.prompts.map(p => p.id)).toEqual(["primary", "primary"])
      expect(f.primary.cancelled.concat(f.primary.notified, f.primary.closed)).toEqual([])
    })
  }

  test("a worker without HTTP MCP never receives the relay and falls back to isolated replay", async () => {
    const f = await fixture({ workerHttp: false })
    success(await f.send())
    fallback(f)
    expect(f.procs).toHaveLength(3)
    const worker = f.procs[1]
    expect(worker.forks).toEqual([])
    expect(worker.created).toEqual([])
    expect(worker.prompts).toEqual([])
    await tick()
    expect(worker.isClosed).toBe(true)
    f.untouched()
  })

  for (const stage of ["authenticate", "applyModel"] as const) {
    for (const code of stage === "authenticate" ? [403, 429] : [403, 429, -32603]) {
      test(`${stage} ${code} before dispatch ${code < 0 ? "replays" : "surfaces a typed failure without replay"}`, async () => {
        const f = await fixture({ setupError: { stage, code } })
        const parts = await f.send({ model: "other" })
        const worker = f.procs[1]
        expect(worker.calls).toContain("authenticate")
        if (stage === "applyModel") {
          expect(forked(f).selections).toEqual([[worker.id, "model", "other"]])
          expect((await rpc(worker.forks[0].servers[0], "tools/list")).status).toBe(401)
        } else expect(worker.forks).toEqual([])
        expect(worker.prompts).toEqual([])
        if (code < 0) {
          success(parts)
          fallback(f)
          expect(f.procs).toHaveLength(3)
        } else {
          failed(parts, code)
          expect(f.procs).toHaveLength(2)
        }
        await tick()
        expect(worker.isClosed).toBe(true)
        f.untouched()
      })
    }
  }

  for (const forkError of [-32601, -32002, -32603, "undefined", 403, 429] as const) {
    test(`forkSession ${forkError} cleans up and ${forkError === 403 || forkError === 429 ? "surfaces typed failure" : "replays"}`, async () => {
      const f = await fixture({ forkError })
      const parts = await f.send()
      const peer = forked(f)
      expect(peer.prompts).toEqual([])
      if (forkError === 403 || forkError === 429) {
        failed(parts, forkError)
        expect(f.procs).toHaveLength(2)
      } else {
        success(parts)
        fallback(f)
        expect(f.procs).toHaveLength(3)
      }
      await tick()
      expect(peer.isClosed).toBe(true)
      expect((await rpc(peer.forks[0].servers[0], "tools/list")).status).toBe(401)
      f.untouched()
    })
  }

  test("100 KB history: fork sends under 1 KB and beats replay without waiting for either disposal", async () => {
    const history = "long-history: " + "x".repeat(120_000)
    const a = await fixture({ timed: true, history })
    const b = await fixture({ timed: true, history })
    b.primary.supportsFork = false
    async function measure(f: Fixture) {
      const start = performance.now()
      const parts = await f.send()
      const elapsed = performance.now() - start
      const peer = f.procs.at(-1)!
      const waited = peer.disposed
      success(parts)
      const payload = JSON.stringify(peer.prompts[0].blocks)
      return { elapsed, waited, payload, bytes: Buffer.byteLength(payload) }
    }
    const fast = await measure(a)
    const slow = await measure(b)
    expect(fast.bytes).toBeLessThan(1000)
    expect(fast.payload.includes(history)).toBe(false)
    expect(slow.bytes).toBeGreaterThan(100_000)
    expect(slow.payload.includes(history)).toBe(true)
    expect(fast.elapsed).toBeLessThan(slow.elapsed)
    expect([fast.waited, slow.waited]).toEqual([false, false])
    forked(a)
    fallback(b, history)
    await delay(90)
    expect([a.procs[1].disposed, b.procs[1].disposed]).toEqual([true, true])
  })
})
