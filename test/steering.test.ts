import { afterEach, beforeEach, describe, expect, jest, mock, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { LanguageModelV3CallOptions, LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect, Queue, Stream } from "effect"
import {
  AcpProcess,
  AcpTransportClosedError,
  type AcpMcpServerHttp,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import {
  buildTextOnlyHandoffPromptBlocks,
  hasUnseenNonAcpAssistantHistory,
  isLocalStatusMessage,
} from "../src/history-sanitizer.js"
import plugin from "../src/index.js"
import { harnessPersona } from "../src/harness-persona.js"
import { harnessProfileId } from "../src/harness-profile.js"
import type { McpCallToolResult } from "../src/mcp-relay.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const bridgeEnv = [
  "HOME",
  "ANTIGRAVITY_ACP_AUTH_METHOD",
  "ANTIGRAVITY_ACP_NATIVE_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE",
  "ANTIGRAVITY_ACP_PREAMBLE",
  "ANTIGRAVITY_ACP_PREAMBLE_FILE",
  "AGY_PROMPT_TIMEOUT_MS",
] as const
let previousBridgeEnv: (string | undefined)[]
let root: string
let cwd: string
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-steering-"))
  cwd = path.join(root, "workspace")
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true })
  previousBridgeEnv = bridgeEnv.map((key) => process.env[key])
  for (const key of bridgeEnv) delete process.env[key]
  process.env.HOME = root
  process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "oauth-personal"
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
})
afterEach(() => {
  for (const [index, key] of bridgeEnv.entries()) {
    const value = previousBridgeEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  resetSharedCatalogForTests()
  fs.rmSync(root, { recursive: true, force: true })
})

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

async function promptly<T>(promise: PromiseLike<T>): Promise<T> {
  return Promise.race([
    promise,
    tick().then(() => {
      throw new Error("Still pending after a turn of the event loop")
    }),
  ])
}

async function within<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} did not settle within ${ms}ms`)), ms)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for background state")
    await new Promise((r) => setTimeout(r, 10))
  }
}

async function readAll(stream: ReadableStream<Part>): Promise<Part[]> {
  const reader = stream.getReader()
  const parts: Part[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

function collectParts(stream: ReadableStream<Part>) {
  const parts: Part[] = []
  const finished = (async () => {
    const reader = stream.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      parts.push(value)
    }
    return parts
  })()
  return { parts, finished }
}

function fakeAbortSignal() {
  const listeners = new Set<() => void>()
  const stats = { added: 0, removed: 0 }
  const signal = {
    aborted: false,
    addEventListener: (_type: string, fn: () => void) => {
      stats.added++
      listeners.add(fn)
    },
    removeEventListener: (_type: string, fn: () => void) => {
      stats.removed++
      listeners.delete(fn)
    },
  }
  return { signal: signal as any, stats, listeners }
}

function makeMockCtx(store = new Map<string, unknown>()) {
  return {
    location: { directory: cwd },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory: cwd } }),
      update: () => Effect.void,
    },
    permission: { assert: () => Effect.void },
  } as any
}

interface Reg {
  name: string
  fn: (input: any) => any
  opts?: any
}

interface FakePromptCall {
  readonly sessionId: string
  readonly blocks: readonly unknown[]
  resolve: (result: AcpPromptResult) => void
  reject: (err: unknown) => void
}

type RequestHandler = (params: any) => unknown | Promise<unknown>

const MODEL_OPTIONS = [
  { value: "gemini-4-neon", name: "Gemini 4 Neon" },
  { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
]
const THOUGHT_OPTIONS = [
  { value: "low", name: "Low" },
  { value: "medium", name: "Medium" },
  { value: "high", name: "High" },
  { value: "xhigh", name: "Extra High" },
]
const MODE_OPTIONS = [
  { value: "auto", name: "Auto" },
  { value: "default", name: "Default" },
  { value: "accept-edits", name: "Accept Edits" },
  { value: "plan", name: "Plan" },
]

function configOptions(values: { model: string; thought_level: string; mode: string }) {
  const base = { description: "Synthetic", type: "select" }
  return [
    { ...base, id: "model", name: "Model", category: "model", currentValue: values.model, options: MODEL_OPTIONS },
    { ...base, id: "thought_level", name: "Reasoning effort", category: "thought_level", currentValue: values.thought_level, options: THOUGHT_OPTIONS },
    { ...base, id: "mode", name: "Mode", category: "mode", currentValue: values.mode, options: MODE_OPTIONS },
  ]
}

class SyncStream extends EventEmitter {
  destroyed = false
  writable = true
  constructor(private readonly receive?: (line: string) => Promise<void> | undefined) {
    super()
  }
  write(chunk: Buffer | string, cb?: (err?: Error | null) => void): boolean {
    if (this.destroyed) {
      cb?.(new Error("stream destroyed"))
      return false
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    // The peer sees the frame immediately. Only stdin's actual flush callback
    // waits, independently of when the peer answers the RPC.
    const gate = this.receive?.(buf.toString("utf8"))
    this.emit("data", buf)
    if (gate) void gate.then(() => cb?.(null), (err: Error) => cb?.(err))
    else cb?.(null)
    return true
  }
  end(): void {
    this.writable = false
  }
  destroy(): void {
    this.destroyed = true
  }
}

interface Harness {
  readonly child: ChildProcessWithoutNullStreams
  readonly promptCalls: FakePromptCall[]
  readonly writes: Promise<void>[]
  readonly protocolErrors: string[]
  execute(code?: string): Promise<McpCallToolResult>
  sendUpdate(update: AcpSessionUpdate, sessionId?: string): void
  permission(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome>
  on(method: string, handler: RequestHandler): void
  exit(): void
}

function createHarness(
  sessionState: FakeSessionState,
  config: { image?: boolean; initialModel?: string } = {},
  auxiliary = false,
): Harness {
  const promptCalls: FakePromptCall[] = []
  const writes: Promise<void>[] = []
  const protocolErrors: string[] = []
  const handlers = new Map<string, RequestHandler>()
  const pendingReplies = new Map<number, (msg: any) => void>()
  let serverSeq = 50_000
  let phase: "initialize" | "authenticate" | "responding" | "ready" = "initialize"
  let currentSessionId = ""
  let relay: AcpMcpServerHttp | undefined
  async function rpc(method: "tools/list" | "tools/call", params = {}) {
    if (!relay || !/^http:\/\/127\.0\.0\.1:\d+\/mcp\//.test(relay.url)) throw new Error("Missing loopback relay")
    const headers = new Headers({ "Content-Type": "application/json" })
    for (const { name, value } of relay.headers ?? []) headers.set(name, value)
    const id = ++serverSeq
    const response = await fetch(relay.url, {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(2500),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })
    const message = await response.json() as { id: number; result?: any }
    if (!response.ok || message.id !== id || !message.result) throw new Error(`Relay ${method} failed`)
    return message.result
  }
  const values = {
    model: config.initialModel ?? "gemini-4-neon",
    thought_level: "high",
    mode: "auto",
  }
  const capabilities = {
    mcpCapabilities: { http: true },
    promptCapabilities: { image: config.image !== false },
    sessionCapabilities: { resume: {}, close: {} },
  }
  const stdin = new SyncStream((line) => handleClientMessage(JSON.parse(line)))
  const stdout = new SyncStream()
  const stderr = new SyncStream()
  const exit = (): void => {
    if (child.exitCode !== null) return
    child.exitCode = 0
    child.emit("exit", 0, null)
    child.emit("close", 0, null)
  }
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: () => {
      exit()
      return true
    },
  })
  const send = (message: unknown) => {
    if (stdout.destroyed) return
    stdout.write(Buffer.from(`${JSON.stringify(message)}\n`))
  }
  const sessionPayload = (sid: string) => ({
    sessionId: sid,
    configOptions: configOptions(values),
    modes: { currentModeId: values.mode, availableModes: MODE_OPTIONS.map((o) => ({ id: o.value, name: o.name })) },
  })
  const toRpcError = (err: unknown) => {
    const e = err as { message?: unknown; acpData?: unknown; acpCode?: unknown } | null | undefined
    const error: { code: number; message: string; data?: unknown } = {
      code: typeof e?.acpCode === "number" && Number.isInteger(e.acpCode) ? e.acpCode : -32603,
      message: typeof e?.message === "string" ? e.message : String(err),
    }
    if (e?.acpData !== undefined) error.data = e.acpData
    return error
  }
  const handleClientMessage = (msg: any): Promise<void> | undefined => {
    const { id, method, params } = msg
    const pending = pendingReplies.get(id)
    if (pending) {
      pendingReplies.delete(id)
      pending(msg)
      return
    }
    const invalid = (message: string) => {
      protocolErrors.push(message)
      if (id !== undefined) send({ jsonrpc: "2.0", id, error: { code: -32600, message } })
      return undefined
    }
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result })
    if (msg.jsonrpc !== "2.0" || typeof method !== "string" || "result" in msg || "error" in msg ||
        !params || typeof params !== "object" || Array.isArray(params)) return invalid("Malformed client request")
    if (id === undefined) {
      if (method === "session/cancel" && currentSessionId && params.sessionId === currentSessionId) return
      return invalid("Unexpected client notification")
    }
    if (!Number.isSafeInteger(id)) return invalid("Invalid client request ID")
    // Do not let a synchronous fake reply hide a missing await during setup.
    if (phase === "responding") return invalid("Request before ACP handshake reply")
    if (phase === "initialize") {
      const form = params.clientCapabilities?.elicitation?.form
      if (method !== "initialize" || params.protocolVersion !== 1 ||
          (auxiliary ? Object.keys(params.clientCapabilities).length !== 0 : !form || typeof form !== "object" || Array.isArray(form))) {
        return invalid("Expected ACP v1 initialize")
      }
      phase = "responding"
      queueMicrotask(() => {
        phase = "authenticate"
        reply({ protocolVersion: 1, agentCapabilities: capabilities, authMethods: [{ id: "oauth-personal", name: "Synthetic" }] })
      })
      return
    }
    if (phase === "authenticate") {
      if (method !== "authenticate" || params.methodId !== "oauth-personal" || Object.keys(params).length !== 1) {
        return invalid("Expected authentication with the advertised method")
      }
      phase = "responding"
      queueMicrotask(() => {
        phase = "ready"
        reply({})
      })
      return
    }
    if (method === "session/new" || method === "session/resume") {
      if (typeof params.cwd !== "string" || !path.isAbsolute(params.cwd) || !Array.isArray(params.mcpServers)) {
        return invalid("Invalid session setup")
      }
      if (method === "session/new") currentSessionId = `acp-session-${++sessionState.newSessionCalls}`
      else if (typeof params.sessionId === "string" && params.sessionId.trim()) currentSessionId = params.sessionId
      else return invalid("Missing resume session ID")
      relay = params.mcpServers[0]
      if (!relay) return reply(sessionPayload(currentSessionId))
      if (params.mcpServers.length !== 1 || relay.name !== "oc") return invalid("Unexpected MCP server")
      void rpc("tools/list").then(
        ({ tools }) => {
          if (!tools?.some((tool: { name: string }) => tool.name === "execute")) return invalid("Missing execute")
          reply(sessionPayload(currentSessionId))
        },
        () => invalid("Relay tools/list failed"),
      )
      return
    }
    if (!currentSessionId || params.sessionId !== currentSessionId) return invalid("Unexpected ACP session ID")
    if (method === "session/close") {
      currentSessionId = ""
      reply({})
      return
    }
    if (method === "session/prompt") {
      if (!Array.isArray(params.prompt)) return invalid("Missing prompt blocks")
      const call: FakePromptCall & { answered?: boolean } = {
        sessionId: params.sessionId,
        blocks: params.prompt,
        resolve(result) {
          if (call.answered) return
          call.answered = true
          send({ jsonrpc: "2.0", id, result })
        },
        reject(err) {
          if (call.answered) return
          call.answered = true
          send({ jsonrpc: "2.0", id, error: toRpcError(err) })
        },
      }
      promptCalls.push(call)
      return writes.shift()
    }
    if (method !== "session/set_config_option") return invalid("Unexpected ACP method")
    const key = params.configId as keyof typeof values
    const option = configOptions(values).find((o) => o.id === key)
    if (!option?.options.some((o) => o.value === params.value)) return invalid("Unexpected config option or value")
    void Promise.resolve().then(async () => {
      const handler = handlers.get(method)
      const result = handler ? await handler(params) : undefined
      if (result !== undefined) return result
      values[key] = params.value
      return { configOptions: configOptions(values) }
    }).then(
      reply,
      (err) => { send({ jsonrpc: "2.0", id, error: toRpcError(err) }) },
    )
  }
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    promptCalls,
    writes,
    protocolErrors,
    async execute(code = "1") {
      const toolCall = { toolCallId: `wrapper-${++serverSeq}`, name: "mcp_oc_execute" }
      this.sendUpdate({ sessionUpdate: "tool_call", ...toolCall, status: "pending" })
      const outcome = await this.permission({
        sessionId: currentSessionId, toolCall,
        options: [{ optionId: "once", name: "Allow once", kind: "allow_once" }],
      })
      if (outcome.outcome !== "selected") throw new Error("Relay wrapper denied")
      return rpc("tools/call", { name: "execute", arguments: { code } })
    },
    sendUpdate(update, sessionId) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sessionId ?? currentSessionId, update } })
    },
    permission(params) {
      const id = ++serverSeq
      return new Promise<AcpPermissionOutcome>((resolve, reject) => {
        pendingReplies.set(id, (msg) => {
          const outcome = msg.result?.outcome
          const cancelled = outcome?.outcome === "cancelled" && Object.keys(outcome).length === 1
          const selected = outcome?.outcome === "selected" && Object.keys(outcome).length === 2 &&
            typeof outcome.optionId === "string" && params.options?.some((o) => o.optionId === outcome.optionId &&
              (o.kind === "allow_once" || o.kind === "reject_once"))
          if (msg.jsonrpc !== "2.0" || Object.keys(msg).length !== 3 || "error" in msg ||
              !(cancelled || selected) || Object.keys(msg.result).length !== 1) {
            reject(new Error("Invalid ACP permission reply"))
            return
          }
          resolve(outcome)
        })
        send({ jsonrpc: "2.0", id, method: "session/request_permission", params })
      })
    },
    on(method, handler) {
      handlers.set(method, handler)
    },
    exit,
  }
}

class TestAcpProcess extends AcpProcess {
  readonly wire: Harness
  readonly processOptions: AcpProcessOptions
  readonly promptCalls: FakePromptCall[]
  readonly bridgePermission: NonNullable<AcpProcessOptions["onPermissionRequest"]>
  readonly cancelCalls: string[] = []
  readonly notifyCancelCalls: string[] = []
  readonly writes: Promise<void>[]
  cancelHandler?: (sessionId: string) => Promise<boolean>
  private forcedClosed = false

  constructor(options: AcpProcessOptions, harness: Harness) {
    super(options, harness.child)
    this.wire = harness
    this.processOptions = options
    this.promptCalls = harness.promptCalls
    this.writes = harness.writes
    this.bridgePermission = options.onPermissionRequest!
    const baseIsClosed = Object.getOwnPropertyDescriptor(AcpProcess.prototype, "isClosed")!.get!
    Object.defineProperty(this, "isClosed", {
      configurable: true,
      enumerable: false,
      get: () => this.forcedClosed || baseIsClosed.call(this),
      set: (value: boolean) => { this.forcedClosed = Boolean(value) },
    })
  }

  override cancel(sessionId: string): Promise<boolean> {
    this.cancelCalls.push(sessionId)
    const sent = super.cancel(sessionId)
    if (this.cancelHandler) return this.cancelHandler(sessionId)
    return sent
  }

  override notifyCancel(sessionId: string): void {
    this.notifyCancelCalls.push(sessionId)
    super.notifyCancel(sessionId)
  }

  send(update: AcpSessionUpdate, sessionId?: string): void {
    this.wire.sendUpdate(update, sessionId)
  }

  permission(params: AcpPermissionRequestParams): Promise<AcpPermissionOutcome> {
    return this.wire.permission(params)
  }

  exit(): void {
    this.wire.exit()
  }
}

type FakeProc = Omit<TestAcpProcess, "isClosed"> & { isClosed: boolean }

interface FakeSessionState {
  newSessionCalls: number
}

function createFakeProc(
  options: AcpProcessOptions,
  procs: FakeProc[],
  sessionState: FakeSessionState,
  config: { image?: boolean; initialModel?: string } = {},
): AcpProcess {
  const harness = createHarness(sessionState, config, options.auxiliary)
  const proc = new TestAcpProcess(options, harness)
  procs.push(proc as unknown as FakeProc)
  return proc
}

function eventBus() {
  type Delivery = { event: unknown; ack: () => void }
  const subscriptions: { types: string[]; queue: Queue.Queue<Delivery> }[] = []
  let seq = 0
  return {
    subscribe({ types }: { types: string[] }) {
      const queue = Effect.runSync(Queue.unbounded<Delivery>())
      subscriptions.push({ types, queue })
      let previous: Delivery | undefined
      // The next pull only happens after runForEach has run the previous handler.
      return Stream.fromEffectRepeat(Effect.gen(function* () {
        previous?.ack()
        previous = yield* Queue.take(queue)
        return previous.event
      }))
    },
    async emit(type: string, data: { sessionID: string; [key: string]: unknown }, sequence: number | { aggregateID: string; seq?: unknown } = ++seq) {
      const listeners = subscriptions.filter((s) => s.types.includes(type))
      if (!listeners.length) throw new Error(`Missing subscription for ${type}`)
      const durable = typeof sequence === "number" ? { aggregateID: data.sessionID, seq: sequence } : sequence
      const event = { type, data, durable }
      await within(Promise.all(listeners.map(({ queue }) =>
        new Promise<void>((ack) => Queue.offerUnsafe(queue, { event, ack })),
      )), 500, type)
    },
  }
}

const providerID = "antigravity-acp"
const hostTools = {
  execute: {
    description: "Run code",
    input: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
  },
} as const

const hostSnapshot = { systemText: "", agent: "build", tools: hostTools }

function sdkTools(tools: Record<string, { description: string; input: object }>): LanguageModelV3CallOptions["tools"] {
  return Object.entries(tools).map(([name, { description, input }]) => ({
    type: "function", name, description, inputSchema: input,
  }))
}

// Strict ACP v1 sanitizes a rejected prompt's upstream message after private
// parameters have crossed the wire; -32603 is echoed as the ACP code.
const PROMPT_FAILED = "ACP request failed (ACP code -32603)"
const text = (text: string) => ({ type: "text", text })
const human = (id: string, value = id) => ({ role: "user", id, content: [text(value)] })
type Projected = { role: string; id?: string; sessionID?: string; metadata?: Record<string, unknown>; content: any[] }
type Stored = { id: string; type: string; sessionID?: string; text?: string; description?: string; metadata?: Record<string, unknown> }

// Mirror the SDK's lossy boundary, including its additional user after tool media.
function lower(messages: Projected[]): LanguageModelV3CallOptions["prompt"] {
  const prompt: any[] = []
  const media: any[] = []
  for (const [i, { role, content }] of messages.entries()) {
    if (role === "system") continue
    const parts = content.map((p) => {
      if (p.type === "media") return { type: "file", mediaType: p.media.mediaType, data: p.media.source.data }
      const native = p.providerMetadata
      if (p.type === "tool-call") {
        return { type: p.type, toolCallId: p.id, toolName: p.name, input: p.input, providerOptions: native }
      }
      if (p.type === "text" && role === "assistant") return { type: p.type, text: p.text, providerOptions: native }
      if (p.type !== "tool-result") return p
      let output = p.result
      if (output.type === "error") {
        output = { type: "text", value: typeof output.value === "string" ? output.value : JSON.stringify(output.value) }
      } else if (output.type === "content") {
        const value = output.value.filter((item: any) => {
          if (item.type !== "file") return true
          media.push({ type: "file", mediaType: item.mime, data: item.uri.split(",")[1] })
          return false
        })
        output = { type: "content", value }
      }
      return { type: p.type, toolCallId: p.id, toolName: p.name, output }
    })
    prompt.push({ role, content: parts })
    if (media.length && messages[i + 1]?.role !== "tool") {
      prompt.push({ role: "user", content: [text("Attached media from tool result:"), ...media.splice(0)] })
    }
  }
  return prompt
}

interface Fixture {
  readonly bridge: SessionBridgeManager
  readonly models: any[]
  setStoredHistory(rows: Stored[]): void
  readonly regs: Reg[]
  readonly procs: FakeProc[]
  readonly lm: ReturnType<SessionBridgeManager["createLanguageModel"]>
  readonly sid: string
  readonly store: Map<string, unknown>
  readonly newSessionCalls: number
  setPermissionAssert(fn: (input: any) => any): void
  emit: ReturnType<typeof eventBus>["emit"]
  enqueue(id: string, delivery?: string, type?: string, sessionID?: string, seq?: number): Promise<void>
  inbox(action: string, inboxID: string, delivery?: string, seq?: number): Promise<void>
  context(messages: Projected[], raw?: Stored[], provider?: string, context?: {
    agent?: string
    system?: readonly unknown[]
    tools?: Record<string, { description: string; input: any }>
  }): Promise<LanguageModelV3CallOptions>
  primary(messages: Projected[], abortSignal?: AbortSignal): Promise<{ stream: ReadableStream<Part> }>
  open(opts?: {
    text?: string
    sessionID?: string
    abortSignal?: AbortSignal
    model?: string
    toolCallId?: string
  }): Promise<{
    stream: ReadableStream<Part>
  }>
}

async function withPluginFixture(
  run: (fixture: Fixture) => Promise<void>,
  procConfig: {
    image?: boolean
    initialModel?: string
    agentGet?: (input: { agentID: string }) => Effect.Effect<unknown, unknown>
  } = {},
): Promise<void> {
  const regs: Reg[] = []
  const procs: FakeProc[] = []
  const models: any[] = []
  const store = new Map<string, unknown>()
  const bus = eventBus()
  const sid = "ses-steer"
  let rawMessages: Stored[] = []
  const sessionState: FakeSessionState = { newSessionCalls: 0 }
  let permissionAssertImpl: (input: any) => any = () => Effect.void
  let bridge: SessionBridgeManager | undefined
  const originalLoadCachedModels = SessionBridgeManager.prototype.loadCachedModels
  SessionBridgeManager.prototype.loadCachedModels = async function (this: SessionBridgeManager) {
    bridge = this
    // No background model discovery in tests: keep the fallback catalog.
    ;(this as any).discoverModelsFn = async () => []
    return { stale: false, changed: false }
  }
  const ctx: any = {
    ...makeMockCtx(store),
    ...(procConfig.agentGet ? { agent: { get: procConfig.agentGet } } : {}),
    permission: { assert: (input: any) => permissionAssertImpl(input) },
    session: {
      context: ({ sessionID }: { sessionID: string }) => Effect.succeed(sessionID === sid ? rawMessages : []),
      get: () => Effect.succeed({ location: { directory: cwd } }),
      update: () => Effect.void,
      hook: (name: string, fn: any, opts?: any) => (regs.push({ name, fn, opts }), Effect.void),
    },
    provider: {
      transform: (fn: Function) => Effect.sync(() => fn({ get: () => undefined, add: (record: any) => models.push(...record.models) })),
      reload: () => Effect.void,
    },
    aisdk: { hook: () => Effect.void },
    rpc: { register: () => Effect.void },
    event: bus,
  }
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(ctx)
          if (!bridge) throw new Error("plugin did not construct a SessionBridgeManager")
          const b = bridge
          ;(b as any).createProcFn = (options: AcpProcessOptions) => createFakeProc(options, procs, sessionState, procConfig)
          const lm = b.createLanguageModel("gemini-4-neon")
          const fixture: Fixture = {
            bridge: b,
            models,
            setStoredHistory(rows) { rawMessages = rows },
            regs,
            procs,
            lm,
            sid,
            store,
            get newSessionCalls() {
              return sessionState.newSessionCalls
            },
            setPermissionAssert: (fn) => {
              permissionAssertImpl = fn
            },
            emit: bus.emit,
            enqueue: (inboxID, delivery = "steer", type = "user", sessionID = sid, seq) =>
              bus.emit("session.inbox.enqueued", {
                sessionID, inboxID, item: { type, delivery, payload: { text: "UNTRUSTED_INBOX" } },
              }, seq),
            inbox: (action, inboxID, delivery, seq) =>
              bus.emit(`session.inbox.${action}`, { sessionID: sid, inboxID, delivery }, seq),
            async context(messages, raw, provider = providerID, contextOptions = {}) {
              rawMessages = raw ?? messages.flatMap((m) => m.id ? [{ id: m.id, type: m.role }] : [])
              const input = {
                messages: structuredClone(messages), sessionID: sid, options: {},
                system: [...(contextOptions.system ?? [])],
                agent: contextOptions.agent ?? "build", model: { providerID: provider },
                tools: contextOptions.tools ?? structuredClone(hostTools),
              }
              await Effect.runPromise(regs.find((r) => r.name === "context")!.fn(input))
              return {
                prompt: lower(input.messages),
                tools: sdkTools(input.tools),
                providerOptions: { [providerID]: input.options },
                headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": sid },
              }
            },
            async primary(messages, abortSignal) {
              return lm.doStream({ ...await fixture.context(messages), abortSignal })
            },
            open: async (openOpts = {}) => {
              const prompt: LanguageModelV3CallOptions["prompt"] = [
                { role: "user", content: [{ type: "text", text: openOpts.text ?? "Check" }] },
              ]
              if (openOpts.toolCallId) {
                prompt.push({
                  role: "tool",
                  content: [{
                    type: "tool-result",
                    toolCallId: openOpts.toolCallId,
                    toolName: "execute",
                    output: { type: "text", value: "done" },
                  }],
                })
              }
              const model = openOpts.model ? b.createLanguageModel(openOpts.model) : lm
              // Legacy SDK requests have no primary projection or delivery IDs.
              const sessionID = openOpts.sessionID ?? sid
              b.updateContextSnapshot(sessionID, hostSnapshot)
              return (await model.doStream({
                prompt,
                tools: sdkTools(b.getState(sessionID).codeModeEnabled ? hostTools : {}),
                headers: { "x-opencode-session-id": sessionID },
                abortSignal: openOpts.abortSignal,
              } as LanguageModelV3CallOptions)) as { stream: ReadableStream<Part> }
            },
          }
          yield* Effect.promise(async () => {
            try {
              await run(fixture)
            } finally {
              await b.disposeAll()
            }
            // An optional or cancelled RPC can have its rejection swallowed by the bridge.
            expect(procs.flatMap((proc) => proc.wire.protocolErrors)).toEqual([])
          })
        }),
      ),
    )
  } finally {
    SessionBridgeManager.prototype.loadCachedModels = originalLoadCachedModels
    resetSharedCatalogForTests()
  }
}

function expectStop(parts: Part[]) {
  expect(parts.some((p) => p.type === "error")).toBe(false)
  expect(parts.filter((p) => p.type === "finish")).toHaveLength(1)
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
}

function hasStatus(parts: Part[], pattern: RegExp) {
  return parts.some((p) => p.type === "text-end" && p.providerMetadata?.[providerID]?.localStatus === true &&
    pattern.test(parts.flatMap((d) => d.type === "text-delta" && d.id === p.id ? [d.delta] : []).join("")))
}

function expectYield(parts: Part[], partial = "") {
  expectStop(parts)
  const deltas = parts.filter((p) => p.type === "text-delta")
  const visible = deltas.map((p) => p.delta).join("").trim()
  if (partial) return expect(visible).toBe(partial)
  expect(visible.length).toBeGreaterThan(0)
  expect(visible.length).toBeLessThan(100)
  expect(visible).not.toMatch(/error|failed|retry|UNTRUSTED_INBOX/i)
  expect(parts.at(-1)).toMatchObject({ providerMetadata: { [providerID]: { localStatus: true } } })
  expect(parts.find((p) => p.type === "text-start")?.id).toBe(deltas[0].id)
  expect(parts.find((p) => p.type === "text-end")).toMatchObject({
    id: deltas[0].id, providerMetadata: { [providerID]: { localStatus: true } },
  })
}

const initial = human("msg_a", "inspect")
const blank = { role: "assistant", id: "msg_blank", content: [] }
const image = { type: "media", media: { mediaType: "image/png", source: { type: "bytes", data: new Uint8Array([1]) } } }
const attached = { role: "user", id: "msg_b", content: [text("same"), image] }
const another = human("msg_c", "same")
const expectedImage = { type: "image", mimeType: "image/png", data: "AQ==" }
const ack = (proc: FakeProc) => {
  for (const call of proc.promptCalls) call.resolve({ stopReason: "end_turn" })
}

describe("local notices in assistant history", () => {
  const status = { ...text("STATUS_ONLY"), providerMetadata: { [providerID]: { localStatus: true } } }
  const answer = { ...text("ORIGINAL_ANSWER"), providerMetadata: { [providerID]: { acp: true } } }
  const hidden = [
    { type: "reasoning", text: "PRIVATE_THOUGHT" },
    { type: "tool-call", id: "PRIVATE_TOOL", name: "execute", input: { code: "PRIVATE_ARGUMENT" } },
  ]

  let historySeq = 0
  async function histories(f: Fixture, shape: string, content: Projected["content"], rowLocal = false) {
    const next = human(`next_${++historySeq}`, "next")
    const opts = await f.context([
      { role: "assistant", id: "earlier", content: [text("earlier foreign turn")] },
      { role: "assistant", id: "mixed", content },
      next,
    ])
    // lower() translates metadata to providerOptions. Some SDK histories retain the original key.
    const row = opts.prompt[1]
    if (row.role !== "assistant") throw new Error("Expected an assistant row")
    if (shape === "providerMetadata") {
      opts.prompt[1] = { ...row, content: row.content.map(({ providerOptions, ...part }) =>
        ({ ...part, providerMetadata: providerOptions })) }
    }
    if (rowLocal) Object.assign(opts.prompt[1], { [shape]: status.providerMetadata })
    const delivery = f.bridge.steering.delivery(f.sid, opts)
    expect(delivery?.ids).toEqual([next.id])
    return { sdk: opts.prompt, projected: [...delivery!.history, ...delivery!.inputs] }
  }

  test.each(["providerOptions", "providerMetadata"])("%s keeps the real ACP answer in either part order", (shape) =>
    withPluginFixture(async (f) => {
      for (const content of [[status, answer], [answer, status]]) {
        const { sdk, projected } = await histories(f, shape, [...content, ...hidden])
        for (const prompt of [sdk, projected]) {
          const handoff = JSON.stringify(buildTextOnlyHandoffPromptBlocks(prompt))
          expect(handoff.match(/ORIGINAL_ANSWER/g)).toEqual(["ORIGINAL_ANSWER"])
          expect(handoff).not.toMatch(/STATUS_ONLY|PRIVATE_/)
          expect(isLocalStatusMessage(prompt[1])).toBe(false)
          expect(hasUnseenNonAcpAssistantHistory(prompt)).toBe(false)
        }
        expect(projected[1].content).toEqual([text("ORIGINAL_ANSWER")])
      }
    }))

  test.each(["providerOptions", "providerMetadata"])("%s notices neither create checkpoints nor hide foreign text", (shape) =>
    withPluginFixture(async (f) => {
      for (const { content, rowLocal } of [
        { content: [status] }, { content: [status, text(" \n"), ...hidden] }, { content: [answer], rowLocal: true },
      ]) {
        const { sdk, projected } = await histories(f, shape, content, rowLocal)
        for (const prompt of [sdk, projected]) {
          expect(isLocalStatusMessage(prompt[1])).toBe(true)
          expect(hasUnseenNonAcpAssistantHistory([prompt[1]])).toBe(false)
          expect(hasUnseenNonAcpAssistantHistory(prompt)).toBe(true)
          expect(JSON.stringify(buildTextOnlyHandoffPromptBlocks(prompt))).not.toMatch(/STATUS_ONLY|ORIGINAL_ANSWER|PRIVATE_/)
        }
        expect(JSON.stringify(projected[1])).not.toMatch(/STATUS_ONLY|ORIGINAL_ANSWER|PRIVATE_/)
      }
      const { sdk, projected } = await histories(f, shape, [status, text("FOREIGN_ANSWER")])
      for (const prompt of [sdk, projected]) {
        expect(isLocalStatusMessage(prompt[1])).toBe(false)
        expect(hasUnseenNonAcpAssistantHistory([prompt[1]])).toBe(true)
        const handoff = JSON.stringify(buildTextOnlyHandoffPromptBlocks(prompt))
        expect(handoff.match(/FOREIGN_ANSWER/g)).toEqual(["FOREIGN_ANSWER"])
        expect(handoff).not.toContain("STATUS_ONLY")
      }
    }))

  test("a user quoting the same notice is still a user", () => {
    const prompt = lower([human("prior", status.text), { role: "assistant", content: [status] }, human("next", status.text)])
    expect(isLocalStatusMessage(prompt[0])).toBe(false)
    const blocks = buildTextOnlyHandoffPromptBlocks(prompt)
    expect(blocks[0]).toMatchObject({ type: "text", text: expect.stringContaining("[Historical user]: STATUS_ONLY") })
    expect(blocks.at(-1)).toEqual(text(status.text))
  })
})

function harnessInstruction(text: string) {
  return {
    type: "text",
    metadata: { experimental: { instructions: [{ key: "core/instructions", text }] } },
  }
}

describe("harness persona context", () => {
  test("only new, source-verified instruction notices reach a primary prompt, not arbitrary system text", () =>
    withPluginFixture(async f => {
      const notices = [
        ["catalog", ["core/codemode", "core/mcp-guidance"], "Code Mode catalog updated. New namespace: compass"],
        ["secret", ["core/instructions"], "token=DO_NOT_FORWARD"],
        ["foreign", ["core/skill-guidance", "other/private"], "MIXED_PRIVATE"],
        ["internal", ["core/codemode"], "tools.opencode.session_move()"],
      ] as const
      const send = async (id: string, rows: readonly (readonly [string, readonly string[], string])[]) => {
        const projected = rows.map(([id, , value]) => ({ role: "system", id, content: [text(value)] }))
        const raw = rows.map(([id, sources, value]) => ({ type: "system", id, text: value,
          metadata: { notice: "instructions", instructionSources: sources } }))
        const opts = await f.context([...projected, { role: "system", content: [text("UNTRUSTED_SYSTEM")] }, human(id)],
          [...raw, { id, type: "user" }])
        const { stream } = await f.lm.doStream(opts)
        const proc = f.procs.at(-1)!
        const blocks = proc.promptCalls.at(-1)!.blocks
        proc.promptCalls.at(-1)!.resolve({ stopReason: "end_turn" })
        expectStop(await readAll(stream))
        return blocks
      }
      expect(await send("start", [])).toEqual([text("start")])
      const next = await send("next", [...notices])
      expect(next).toEqual([{ type: "text", text: expect.stringContaining("New namespace: compass") }, text("next")])
      expect(JSON.stringify(next)).not.toMatch(/PRIVATE|DO_NOT_FORWARD|opencode\.session|UNTRUSTED_SYSTEM/)
      expect(await send("last", [...notices])).toEqual([text("last")])
      const [large, input] = await send("after", [...notices, ["new", ["core/skill-guidance"], "Skills: " + "界".repeat(9000)]])
      expect(input).toEqual(text("after"))
      expect(large.text).toContain("Skills: 界")
      expect(large.text).not.toMatch(/compass|\uFFFD/)
      expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(24 * 1024)
      expect(f.newSessionCalls).toBe(1)
    }))
  test("selected persona stages per request; raw/foreign data and stale lookups cannot replace it", async () => {
    const started = Promise.withResolvers<void>()
    const stale = Promise.withResolvers<{ data: { id: string; system: string } }>()
    const agentGet = (input: { agentID: string }): Effect.Effect<{ data: { id: string; system: string } }> => {
      if (input.agentID === "other") return Effect.succeed({ data: { id: "build", system: "FOREIGN_AGENT_SYSTEM" } })
      if (input.agentID === "stale") return Effect.promise(() => {
        started.resolve()
        return stale.promise
      })
      return Effect.succeed({ data: { id: input.agentID, system: "SELECTED_AGENT_SYSTEM" } })
    }
    await withPluginFixture(async (f) => {
      const tools = { execute: { description: "Execute", input: { type: "object" } } }
      const system = [
        { type: "text", text: "RAW_SYSTEM_SECRET" },
        { type: "text", metadata: { experimental: { instructions: [
          { key: "core/codemode", text: "CODEMODE_INSTRUCTION_ALLOWED" },
          { key: "core/instructions", text: "CORE_INSTRUCTION_ALLOWED" },
          { key: "core/not-allowed", text: "UNLISTED_SYSTEM_SECRET" },
        ] } } },
      ]
      const otherOptions = await f.context([human("msg_other", "PRIVATE_OTHER_USER")], undefined, providerID, {
        agent: "other", system, tools,
      })
      const other = f.bridge.steering.delivery(f.sid, otherOptions)
      expect(other?.harnessContext).toBeNull()
      expect(JSON.stringify(other)).not.toContain("FOREIGN_AGENT_SYSTEM")

      const pending = f.context([human("msg_stale", "PRIVATE_STALE_USER")], undefined, providerID, {
        agent: "stale", system, tools,
      })
      await within(started.promise, 500, "stale lookup")
      const selectedOptions = await f.context([human("msg_selected", "PRIVATE_SELECTED_USER")], undefined, providerID, {
        agent: "build", system, tools,
      })
      stale.resolve({ data: { id: "stale", system: "STALE_AGENT_SYSTEM" } })
      await pending
      const selected = f.bridge.steering.delivery(f.sid, selectedOptions)
      expect(selected?.harnessContext).toMatchObject({ agent: "build", tools })
      const persona = selected?.harnessContext?.systemText ?? ""
      expect(persona).toContain("SELECTED_AGENT_SYSTEM")
      expect(persona).toContain("CORE_INSTRUCTION_ALLOWED")
      expect(persona).toContain("CODEMODE_INSTRUCTION_ALLOWED")
      expect(persona.indexOf("CORE_INSTRUCTION_ALLOWED"))
        .toBeLessThan(persona.indexOf("CODEMODE_INSTRUCTION_ALLOWED"))
      for (const secret of [
        "RAW_SYSTEM_SECRET", "UNLISTED_SYSTEM_SECRET", "PRIVATE_", "FOREIGN_AGENT_SYSTEM", "STALE_AGENT_SYSTEM",
      ]) expect(persona).not.toContain(secret)
    }, { agentGet })
  })

  test.each([
    ["rejected lookup", () => Effect.fail(new Error("offline"))],
    ["thrown lookup", () => { throw new Error("offline") }],
    ["mismatched id", () => Effect.succeed({ data: { id: "other", system: "WRONG_AGENT_SYSTEM" } })],
    ["malformed system", () => Effect.succeed({ data: { id: "build", system: 42 } })],
  ] as const)("agent lookup %s surfaces null instead of dropping the persona", (_, agentGet) =>
    withPluginFixture(async (f) => {
      const options = await f.context([human("msg_lookup", "lookup")])
      expect(f.bridge.steering.delivery(f.sid, options)?.harnessContext).toBeNull()
    }, { agentGet }))

  test("an older SDK without agent.get keeps the persona fallback", () =>
    withPluginFixture(async (f) => {
      const options = await f.context([human("msg_legacy", "legacy")], undefined, providerID, {
        agent: "build", system: [harnessInstruction("LEGACY_CORE_INSTRUCTION")],
      })
      const context = f.bridge.steering.delivery(f.sid, options)?.harnessContext
      expect(context).not.toBeNull()
      expect(context?.systemText).toContain("LEGACY_CORE_INSTRUCTION")
      expect(context?.agent).toBe("build")
    }))
})

describe("durable inbox → projected context → primary request", () => {
  test("missing or malformed sequence and foreign aggregate cannot steer a live primary", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const reading = collectParts(stream)
      const proc = f.procs[0]
      const invalid = [{ aggregateID: f.sid }, { aggregateID: f.sid, seq: "2" }, { aggregateID: "ses-other", seq: 3 }]
      for (const [i, durable] of invalid.entries()) {
        await f.emit("session.inbox.enqueued", {
          sessionID: f.sid, inboxID: `invalid_${i}`, item: { type: "user", delivery: "steer", payload: { text: "draft" } },
        }, durable)
        await tick()
        expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
        expect(reading.parts.some((p) => p.type === "finish" || p.type === "error")).toBe(false)
      }
      expect(proc.cancelCalls).toHaveLength(0)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("original answer") })
      ack(proc)
      const parts = await within(reading.finished, 500, "original primary completion")
      expectStop(parts)
      expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["original answer"])
    }))

  test.each(["reasoning", "tool-call"])("foreign %s-only assistant triggers text-only handoff", (type) =>
    withPluginFixture(async (f) => {
      const warm = await f.primary([initial])
      const proc = f.procs[0]
      ack(proc)
      await readAll(warm.stream)
      const prior = human("prior", "prior question")
      await f.context([initial, blank, prior], undefined, "other-provider")
      const part = type === "reasoning" ? { type, text: "private reasoning" }
        : { type, id: "foreign-call", name: "foreign-tool", input: { value: "private argument" } }
      const response = await f.primary([initial, blank, prior, { role: "assistant", id: "foreign", content: [part] }, another])
      ack(proc)
      expectStop(await readAll(response.stream))
      expect(f.newSessionCalls).toBe(2)
      const sent = JSON.stringify(proc.promptCalls[1].blocks)
      expect(sent).toContain("prior question")
      expect(sent).toContain("same")
      expect(sent).not.toMatch(/private reasoning|private argument|foreign-call|foreign-tool/)
    }))

  test("empty max_tokens primary emits visible local text and preserves the length finish", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      f.procs[0].promptCalls[0].resolve({ stopReason: "max_tokens" })
      const parts = await within(readAll(stream), 500, "empty max_tokens")
      expect(hasStatus(parts, /\S/)).toBe(true)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "length", raw: "max_tokens" } })
    }))

  test("reasoning-only primary settling before deferred steer still yields visible local text", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      proc.send({ sessionUpdate: "agent_thought_chunk", content: text("thinking") })
      await f.enqueue(attached.id)
      // The subscription consumed B, but the deferred steer hasn't run yet.
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      expectYield(await within(readAll(stream), 500, "settlement before steer"))
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
    }))

  test("a verified human quoting the restart instruction after an ACP halt is sent verbatim", () =>
    withPluginFixture(async (f) => {
      const warm = await f.primary([initial])
      const proc = f.procs[0]
      ack(proc)
      await readAll(warm.stream)
      const quote = "Explain this message: The server restarted while you were working."
      const halted = { ...text("Antigravity ACP halted"), providerMetadata: { [providerID]: { acp: true } } }
      const response = await f.primary([initial, { ...blank, content: [halted] }, human("msg_quote", quote)])
      expect(proc.promptCalls.slice(1).map((call) => call.blocks)).toEqual([[text(quote)]])
      ack(proc)
      expectStop(await readAll(response.stream))
    }))

  test("ordinary batch sends equal verified texts and their attachments in order without hidden or foreign rows", () =>
    withPluginFixture(async (f) => {
      const warm = await f.primary([initial])
      const proc = f.procs[0]
      ack(proc)
      await readAll(warm.stream)
      await f.enqueue(attached.id, "queue")
      await f.enqueue(another.id)
      for (const id of [attached.id, another.id]) await f.inbox("delivered", id)
      const mixed = text("tools.opencode.private()\nsame\nsession_move()")
      const secondImage = { ...image, media: { ...image.media, source: { type: "bytes", data: new Uint8Array([3]) } } }
      const options = await f.context([
        initial, blank, { ...attached, content: [mixed, image] }, human("synthetic"),
        { ...another, content: [mixed, secondImage] }, human("foreign"),
      ], [
        { id: initial.id, type: "user" }, { id: blank.id, type: "assistant" }, { id: "hidden", type: "user" },
        { id: attached.id, type: "user" }, { id: "synthetic", type: "synthetic" }, { id: another.id, type: "user" },
        { id: "foreign", type: "user", sessionID: "ses-other" },
      ])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id, another.id])
      const response = await f.lm.doStream(options)
      ack(proc)
      expectStop(await within(readAll(response.stream), 500, "regular batch"))
      expect(proc.promptCalls.slice(1).flatMap((p) => p.blocks))
        .toEqual([text("same"), expectedImage, text("same"), { ...expectedImage, data: "Aw==" }])
    }))

  test("a delayed synthetic restart cannot supersede a live primary", () =>
    withPluginFixture(async (f) => {
      const halted = { ...text("Antigravity ACP halted after an API error"), providerMetadata: { [providerID]: { acp: true } } }
      const restart = await f.context([initial, { ...blank, content: [halted] }])
      // Simulate the restart instruction added downstream of the context hook.
      restart.prompt.push(...lower([human("restart", "The server restarted while you were working.")]))
      const live = await f.primary([another])
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const owner = session.activeTurn
      expect(owner).toBeDefined()
      const stale = await within(Promise.resolve(f.lm.doStream(restart)), 500, "restart")
      const parts = await within(readAll(stale.stream), 500, "restart stop")
      expectStop(parts)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "restart_skipped" } })
      expect(session.activeTurn).toBe(owner)
      expect(proc.cancelCalls).toHaveLength(0)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("same")]])
      ack(proc)
      expectStop(await readAll(live.stream))
    }))

  test("a non-ACP projection and an idle steer changed back to queue leave the next primary alone", () =>
    withPluginFixture(async (f) => {
      const other = await f.context([initial], undefined, "other-provider")
      expect(other.providerOptions?.[providerID]?.acpRequest).toBeUndefined()
      await f.enqueue("pending")
      await f.inbox("delivery.changed", "pending", "queue")
      expect(f.procs).toHaveLength(0)
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      await f.inbox("delivery.changed", "pending", "queue")
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      ack(proc)
      expectStop(await readAll(stream))
    }))

  test("queued, withdrawn, control and foreign admissions cannot interrupt; superseded is not Stop", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      const reading = collectParts(stream)
      await f.enqueue("withdrawn", "queue")
      await f.inbox("cancelled", "withdrawn")
      await f.inbox("delivery.changed", "withdrawn", "steer")
      await f.enqueue("queued", "queue")
      await f.inbox("delivery.changed", "queued", "queue")
      await f.enqueue("demoted")
      await f.inbox("delivery.changed", "demoted", "queue")
      await f.enqueue("cancelled")
      await f.inbox("cancelled", "cancelled")
      for (const type of ["synthetic", "move", "compaction"]) {
        await f.enqueue(type, "steer", type)
        await f.inbox("delivery.changed", type, "steer")
      }
      await f.enqueue("foreign", "steer", "user", "ses-foreign")
      await f.emit("session.execution.interrupted", { sessionID: f.sid, reason: "superseded" })
      await tick()
      expect(f.bridge.hasSession("ses-foreign")).toBe(false)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      expect(reading.parts.some((p) => p.type === "finish")).toBe(false)
      expect(proc.cancelCalls).toHaveLength(0)
      await f.emit("session.execution.interrupted", { sessionID: f.sid, reason: "user" })
      expect((await promptly(reading.finished)).filter((p) => p.type === "error")).toHaveLength(1)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    }))

  test.each(["", "partial"])("promotion yields attached stream with prior text '%s'; stale events spare successor", (partial) =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      if (partial) proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: partial } })
      const reading = collectParts(stream)
      await f.enqueue(attached.id, "queue", "user", f.sid, 10)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      await f.inbox("delivery.changed", attached.id, "steer", 11)
      expectYield(await within(reading.finished, 500, "attached yield"), partial)
      expect(proc.promptCalls).toHaveLength(1)
      await f.inbox("delivered", attached.id, undefined, 12)
      const next = f.primary([initial, blank, attached])
      await tick()
      if (proc.cancelCalls.length) {
        expect(proc.promptCalls).toHaveLength(1)
        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      }
      const response = await within(next, 500, "successor")
      await waitFor(() => proc.promptCalls.length === 2, 500)
      expect(proc.promptCalls[1].blocks).toEqual([text("same"), expectedImage])
      expect(proc.promptCalls[1].sessionId).toBe(proc.promptCalls[0].sessionId)
      expect(f.newSessionCalls).toBe(1)
      const cancels = proc.cancelCalls.length
      await f.inbox("delivery.changed", attached.id, "steer", 11)
      await f.enqueue(attached.id, "steer", "user", f.sid, 10)
      await f.enqueue("unseen-old", "steer", "user", f.sid, 9)
      await f.enqueue(attached.id, "steer", "user", f.sid, 13)
      await f.emit("session.execution.interrupted", { sessionID: f.sid, reason: "superseded" }, 14)
      await tick()
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      expect(proc.cancelCalls).toHaveLength(cancels)
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } })
      ack(proc)
      const parts = await within(readAll(response.stream), 500, "successor finish")
      expectStop(parts)
      expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["answer"])
      expect(proc.promptCalls).toHaveLength(2)
    }))

  test.each(["context", "setup"])("steer in %s carries unsent B across empty assistant to C, once and in order", (phase) =>
    withPluginFixture(async (f) => {
      const history = phase === "setup" ? [initial, blank] : []
      if (phase === "setup") {
        const warm = await f.primary([initial])
        ack(f.procs[0])
        await readAll(warm.stream)
      }
      await f.enqueue(attached.id, "queue")
      await f.inbox("delivered", attached.id)
      const options = await f.context([...history, attached])
      expect(options.providerOptions?.[providerID]?.acpRequest).toBeDefined()
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      if (phase === "setup") f.procs[0].wire.on("session/set_config_option", async (params) => {
        if (params.configId !== "model" || params.value !== "claude-opus-5-5") return
        entered.resolve()
        await gate.promise
      })
      const model = phase === "setup" ? f.bridge.createLanguageModel("claude-opus-5-5") : f.lm
      const stale = phase === "setup" ? model.doStream(options) : undefined
      const boundary: Projected = { ...blank, id: "msg_yield" }
      try {
        if (stale) await within(entered.promise, 500, "setup")
        await f.enqueue(another.id)
        const result = await within(Promise.resolve(stale ?? model.doStream(options)), 500, "yield")
        const parts = await within(readAll(result.stream), 500, "finish")
        expectYield(parts)
        if (phase === "setup") {
          const providerMetadata = parts.find((p) => p.type === "text-end")?.providerMetadata
          boundary.content = parts.filter((p) => p.type === "text-delta")
            .map((p) => ({ ...text(p.delta), providerMetadata }))
        }
        expect(f.procs.flatMap((p) => p.promptCalls)).toHaveLength(history.length ? 1 : 0)
      } finally {
        gate.resolve()
      }
      await f.inbox("delivered", another.id)
      const response = await model.doStream(await f.context([...history, attached, boundary, another]))
      const proc = f.procs[0]
      ack(proc)
      expectStop(await within(readAll(response.stream), 500, "combined turn"))
      expect(proc.promptCalls.slice(history.length ? 1 : 0).flatMap((call) => call.blocks))
        .toEqual([text("same"), expectedImage, text("same")])
      expect(f.newSessionCalls).toBe(1)
    }))
})

async function detached(
  f: Fixture,
  user = initial,
  result: { type: string; value: unknown } = {
    type: "content",
    value: [text("real result"), { type: "file", mime: "image/png", uri: "data:image/png;base64,Ag==" }],
  },
  context?: Parameters<Fixture["context"]>[3],
) {
  const { stream } = await f.lm.doStream(await f.context([user], undefined, providerID, context))
  const bridge = f.bridge as any
  const session = bridge.sessions.get(f.sid)
  const turn = session.activeTurn
  let released = false
  const relay = f.procs[0].wire.execute()
    .then((value: unknown) => { released = true; return value })
  const parts = await within(readAll(stream), 500, "harness dispatch")
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
  const call = parts.find((p) => p.type === "tool-call")!
  expect(call.toolName).toBe("execute")
  const tool = { id: call.toolCallId, name: call.toolName }
  const messages = [
    user,
    { role: "assistant", content: [{ type: "tool-call", ...tool, input: JSON.parse(String(call.input)), providerMetadata: { [providerID]: { acp: true } } }] },
    { role: "tool", content: [{ type: "tool-result", ...tool, result }] },
  ]
  return { messages, proc: f.procs[0], session, turn, relay, released: () => released }
}

const stepLimits = [
  "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next.",
  "This is your last step: only finish will run. Call finish now with your result.",
]
const persistedAnswer = { role: "assistant", id: "msg_answer", content: [
  { ...text("previous answer"), providerMetadata: { [providerID]: { acp: true } } },
] }

test("host history: all models declare the host window; a provider switch keeps the long transcript", () =>
  withPluginFixture(async f => {
    const model = f.models.find(m => m.id === "gemini-4-neon")
    const long = human("old", "history ".repeat(60_000))
    const rows: Projected[] = [long, persistedAnswer]
    const first = await f.primary([initial])
    const proc = f.procs[0]
    const answer = async (stream: ReadableStream<Part>) => {
      proc.send({ sessionUpdate: "usage_update", used: 940_000, size: 1_048_576 })
      proc.promptCalls.at(-1)!.resolve({ stopReason: "end_turn", usage: { inputTokens: 939_900, outputTokens: 100 } })
      const parts = await readAll(stream)
      expect(parts.at(-1)).toMatchObject({ type: "finish", usage: { inputTokens: { total: 939_900 }, outputTokens: { total: 100 } } })
    }
    await answer(first.stream)
    for (const id of ["next", "again"]) {
      expect(model.limit).toEqual({ context: 1_000_000, input: 872_000, output: 65_536 })
      expect(f.models.every(m => m.limit.context === 1_000_000 && m.limit.input === 872_000)).toBe(true)
      expect(f.bridge.getState(f.sid)).toMatchObject({ contextUsed: 940_000, contextSize: 1_048_576 })
      const request = await f.primary([...rows, human(id)])
      expect(proc.promptCalls.at(-1)?.blocks).toEqual([text(id)])
      await answer(request.stream)
    }
    expect(f.newSessionCalls).toBe(1)
    const foreign: any = { sessionID: f.sid, model: { providerID: "other", id: "small" }, messages: structuredClone(rows) }
    await Effect.runPromise(f.regs.find(r => r.name === "compaction")!.fn(foreign))
    expect(foreign.result).toBeUndefined()
    expect(foreign.messages[0]).toEqual(long)
    expect(f.procs).toHaveLength(1)
  }))

function durable(rows: Projected[]): Stored[] {
  return rows.filter(row => row.id).map(row => ({
    id: row.id!, type: row.role, time: { created: 1 }, text: row.content[0]?.text,
  }))
}

test.each([false, true])("host history: edited input with a reused ID replaces the old turn, pure=%s", pure =>
  withPluginFixture(async f => {
    if (pure) await f.bridge.setCodeMode(f.sid, false)
    const send = async (rows: Projected[]) => {
      const response = await f.lm.doStream(await f.context(rows, durable(rows)))
      const proc = f.procs.at(-1)!
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("answer") })
      ack(proc)
      expectStop(await readAll(response.stream))
    }
    await send([human("same_id", "first value")])
    await send([human("same_id", "edited value")])
    const sent = f.procs.flatMap(p => p.promptCalls)
    expect(sent).toHaveLength(2)
    expect(sent[1].sessionId).not.toBe(sent[0].sessionId)
    expect(sent[1].blocks).toEqual([text("edited value")])
    await send([human("same_id", "edited value")])
    expect(f.procs.flatMap(p => p.promptCalls)).toHaveLength(2)
  }))

test("host history: a rebuild never clips an impossible history or replaces the last good binding", () =>
  withPluginFixture(async f => {
    const first = await f.lm.doStream(await f.context([initial], durable([initial])))
    ack(f.procs[0])
    await readAll(first.stream)
    const key = `antigravity-acp:session:${f.sid}`
    const old = f.store.get(key)
    const rows = [human("huge", "history ".repeat(550_000)), persistedAnswer, human("now")]
    const request = await f.lm.doStream(await f.context(rows, durable(rows)))
    expect(f.procs.flatMap(p => p.promptCalls)).toHaveLength(1)
    expect(hasStatus(await readAll(request.stream), /compact/)).toBe(true)
    expect(f.store.get(key)).toEqual(old)
  }))

test.each(["ok", "wrong", "tool", "abort"])("host history: Korean checkpoint paging is atomic and silent (%s)", mode =>
  withPluginFixture(async f => {
    const first = await f.lm.doStream(await f.context([initial], durable([initial])))
    const proc = f.procs[0]
    proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
    ack(proc)
    await readAll(first.stream)
    const key = `antigravity-acp:session:${f.sid}`
    const old = structuredClone(f.store.get(key))
    const tail = "이전 기록입니다. 🧭 ".repeat(4_300)
    const body = `<conversation-checkpoint>\n<summary>\nSummary\n</summary>\n<recent-context>\n${tail}\n</recent-context>\n</conversation-checkpoint>`
    const opts = await f.context([human("cp", body)], [{ id: "cp", type: "compaction", reason: "auto",
      status: "completed", summary: "Summary" } as Stored])
    const abort = new AbortController()
    const pending = Promise.resolve(f.lm.doStream({ ...opts, abortSignal: abort.signal }))
    let reconstructed = ""
    for (const n of [1, 2]) {
      await waitFor(() => proc.promptCalls.length === n + 1, 500)
      const call = proc.promptCalls[n]
      expect(call.sessionId).not.toBe(proc.promptCalls[0].sessionId)
      expect(f.store.get(key)).toEqual(old)
      const payload = (call.blocks[0] as any).text
      const code = /Footer: ([a-f0-9]{12})/.exec(payload)?.[1]
      expect(code).toBeDefined()
      reconstructed += payload.slice(payload.indexOf("<history>\n") + 10, payload.lastIndexOf("\n</history>"))
      if (n === 2 && mode === "abort") {
        abort.abort()
        await expect(pending).rejects.toMatchObject({ name: "AbortError" })
        expect(f.store.get(key)).toEqual(old)
        return
      }
      if (n === 2 && mode === "tool") proc.send({ sessionUpdate: "tool_call", toolCallId: "fake", name: "execute" })
      proc.send({ sessionUpdate: "agent_message_chunk", content: text(n === 2 && mode === "wrong" ? "fake" : code!) })
      ack(proc)
    }
    expect(reconstructed).toContain(body)
    const result = await pending
    if (mode !== "ok") {
      expect(hasStatus(await readAll(result.stream), /history/)).toBe(true)
      expect(f.store.get(key)).toEqual(old)
      expect(proc.promptCalls).toHaveLength(3)
      return
    }
    expect(f.store.get(key)).toMatchObject({ id: proc.promptCalls[1].sessionId, sync: { interrupted: true } })
    expect(JSON.stringify(proc.promptCalls[3].blocks)).toContain("Continue only the outstanding")
    proc.send({ sessionUpdate: "agent_message_chunk", content: text("finished") })
    ack(proc)
    const parts = await readAll(result.stream)
    expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["finished"])
    expectStop(parts)
  }))

test.each(["catch-up", "mode switch", "pending warm"])("host history: long %s never pages into the stored conversation", scenario =>
  withPluginFixture(async f => {
    const key = `antigravity-acp:session:${f.sid}`
    if (scenario === "pending warm") {
      await f.bridge.setCodeMode(f.sid, false)
      f.store.set(key, { id: "warmed", profile: null, handoff: true,
        project: createHash("sha256").update(cwd).digest("hex") })
    } else {
      const call = await f.lm.doStream(await f.context([initial], durable([initial])))
      f.procs[0].send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      ack(f.procs[0])
      await readAll(call.stream)
      if (scenario === "mode switch") await f.bridge.setCodeMode(f.sid, false)
    }
    const before = structuredClone(f.store.get(key)) as { id: string }
    const rows = [initial, persistedAnswer, human("later", "inert history ".repeat(10_000)),
      { ...persistedAnswer, id: "later-answer" }, human("current")]
    const pending = f.lm.doStream(await f.context(rows, durable(rows)))
    if (scenario === "mode switch") await waitFor(() => f.procs.length === 2, 500)
    const first = scenario === "catch-up" ? 1 : 0
    const prompts = () => f.procs.at(-1)?.promptCalls.slice(first) ?? []
    for (let page = 0; page < 2; page++) {
      await waitFor(() => prompts().length > page, 500)
      const p = f.procs.at(-1)!
      const prompt = prompts()[page]
      expect(prompt.sessionId).not.toBe(before.id)
      expect(f.store.get(key)).toEqual(before)
      const body = (prompt.blocks[0] as any).text
      const code = /Footer: ([a-f0-9]{12})/.exec(body)?.[1]
      expect(code).toBeDefined()
      if (!page) expect(body).toContain("previous answer")
      p.send({ sessionUpdate: "agent_message_chunk", content: text(code!) })
      ack(p)
    }
    const request = await pending
    expect(prompts()[2].blocks).toEqual([text("current")])
    expect(f.store.get(key)).toMatchObject({ id: prompts()[2].sessionId })
    ack(f.procs.at(-1)!)
    expectStop(await readAll(request.stream))
  }))

test("host history: a completed automatic checkpoint can replace a parked tool step without replay", () =>
  withPluginFixture(async f => {
    const step = await detached(f)
    const row = human("cp", "<conversation-checkpoint>\n<summary>\nRead succeeded. Finish the answer.\n</summary>\n</conversation-checkpoint>")
    const opts = await f.context([row], [{ id: "cp", type: "compaction", reason: "auto",
      status: "completed", summary: "Read succeeded. Finish the answer." } as Stored])
    const pending = f.lm.doStream(opts)
    await waitFor(() => step.proc.cancelCalls.length > 0, 500)
    step.proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    const stream = await within(Promise.resolve(pending), 500, "checkpoint handoff")
    expect((await step.relay).isError).toBe(true)
    expect(f.newSessionCalls).toBe(2)
    expect(step.proc.promptCalls).toHaveLength(2)
    const prompt = JSON.stringify(step.proc.promptCalls[1].blocks)
    expect(prompt).toContain("Read succeeded. Finish the answer.")
    expect(prompt).not.toMatch(/execute|tool-call|inspect/)
    ack(step.proc)
    expectStop(await readAll(stream.stream))
  }))

test("host history: an unconfirmed dispatch cannot survive a restart as a settled prefix", () =>
  withPluginFixture(async f => {
    const key = `antigravity-acp:session:${f.sid}`
    const main = await f.lm.doStream(await f.context([initial], durable([initial])))
    expect(f.store.get(key)).toMatchObject({ sync: { interrupted: true } })
    const proc = f.procs[0]
    proc.send({ sessionUpdate: "agent_message_chunk", messageId: "point", content: text("partial") })
    proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    await readAll(main.stream)
    const binding = f.store.get(key) as any
    expect(binding.sync.interrupted).toBe(true)
    expect(binding.sync.groups.some((g: any) => g.boundary)).toBe(false)
  }))

test("host history: compaction retains settled tool evidence as data, not executable calls", () =>
  withPluginFixture(async f => {
    const input: any = {
      sessionID: f.sid, agent: "build", model: { providerID, id: "gemini-4-neon" }, options: {},
      tools: hostTools, system: [text("PRIVATE_SYSTEM")], messages: [
        initial,
        { role: "assistant", content: [{ type: "tool-call", id: "call", name: "execute", input: { code: "PRIVATE_ARGS" } }] },
        { role: "tool", content: [{ type: "tool-result", id: "call", name: "execute",
          result: { type: "content", value: [text("verified fact"), { type: "file", uri: "PRIVATE_BYTES" }] } }] },
      ],
    }
    await Effect.runPromise(f.regs.find(r => r.name === "compaction")!.fn(input))
    expect(input.tools).toEqual({})
    expect(JSON.stringify(input.messages)).toContain("verified fact")
    expect(JSON.stringify(input.messages)).not.toMatch(/PRIVATE|tool-call|tool-result/)
  }))

test("host history: unchanged prefixes continue, missed groups catch up, a reverted turn is not replayed", () =>
  withPluginFixture(async f => {
    const call = async (rows: Projected[], answer: string) => {
      const stream = await f.lm.doStream(await f.context(rows, durable(rows)))
      const p = f.procs.at(-1)!
      p.send({ sessionUpdate: "agent_message_chunk", messageId: `step-${rows.length}`, content: text(answer) })
      ack(p)
      expectStop(await readAll(stream.stream))
      return p.promptCalls.at(-1)!
    }
    const first = await call([initial], "previous answer")
    const entry = f.store.get(`antigravity-acp:session:${f.sid}`) as any
    expect(entry.sync.groups).toHaveLength(2)
    expect(JSON.stringify(entry)).not.toMatch(/previous answer|inspect/)
    const rows = [initial, persistedAnswer]
    const second = await call([...rows, human("two", "red")], "discard")
    expect(second.sessionId).toBe(first.sessionId)
    expect(second.blocks).toEqual([text("red")])
    const revised = await call([...rows, human("rev", "green")], "kept")
    expect(revised.sessionId).not.toBe(first.sessionId)
    expect(JSON.stringify(revised.blocks)).toMatch(/inspect.*previous answer.*green/)
    expect(JSON.stringify(revised.blocks)).not.toMatch(/red|discard/)
    const assistant = (id: string, s: string) => ({ ...persistedAnswer, id, content: [text(s)] })
    const missed = await call([...rows, human("rev", "green"), assistant("ok", "kept"),
      human("unseen", "missed input"), assistant("more", "missed reply"), human("now")], "done")
    expect(missed.sessionId).toBe(revised.sessionId)
    expect(JSON.stringify(missed.blocks)).toMatch(/missed input.*missed reply.*now/)
    expect(JSON.stringify(missed.blocks)).not.toContain("previous answer")
  }))

test.each(["manual", "auto"])("host history: %s checkpoint is authoritative, never a runtime /compact", reason =>
  withPluginFixture(async f => {
    const main = await f.lm.doStream(await f.context([initial], durable([initial])))
    const proc = f.procs[0]
    proc.send({ sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] })
    proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
    ack(proc)
    expectStop(await readAll(main.stream))
    f.setStoredHistory([{ type: "compaction", id: "checkpoint", status: "running", reason } as Stored])
    const input: any = { sessionID: f.sid, agent: "build", model: { providerID, id: "gemini-4-neon" },
      messages: [initial, persistedAnswer], options: {} }
    await within(Effect.runPromise(f.regs.find(r => r.name === "compaction")!.fn(input)), 500, "host hook")
    expect(input.result).toBeUndefined()
    expect(proc.promptCalls).toHaveLength(1)
    const summary = f.lm.doGenerate({
      headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": "compaction" },
      providerOptions: { [providerID]: input.options }, prompt: lower([...input.messages, human("summary")]),
    })
    await waitFor(() => !!f.procs[1]?.promptCalls.length, 500)
    expect(f.procs[1].promptCalls[0].sessionId).not.toBe(proc.promptCalls[0].sessionId)
    const body = "## Objective\n- Verify project totals."
    f.procs[1].send({ sessionUpdate: "agent_message_chunk", content: text(body) })
    ack(f.procs[1])
    expect((await summary).content).toEqual([text(body)])
    const checkpoint = human("checkpoint", `<conversation-checkpoint>\n<summary>\n${body}\n</summary>\n<recent-context>\n${"tail ".repeat(5000)}END\n</recent-context>\n</conversation-checkpoint>`)
    const extra = reason === "auto" ? [] : [human("later")]
    const raw = [{ id: checkpoint.id, type: "compaction", reason, status: "completed", summary: body }, ...durable(extra)]
    const follow = await f.lm.doStream(await f.context([checkpoint, ...extra], raw))
    const newCall = proc.promptCalls[1]
    expect(newCall.sessionId).not.toBe(proc.promptCalls[0].sessionId)
    expect(JSON.stringify(newCall.blocks)).toMatch(/Verify project totals.*END/)
    expect(JSON.stringify(newCall.blocks)).not.toMatch(/\/compact|previous answer/)
    if (extra.length) expect(newCall.blocks.at(-1)).toEqual(text("later"))
    ack(proc)
    expectStop(await readAll(follow.stream))
  }))

test.each(["Code Mode", "Pure ACP"].flatMap(mode =>
  ["legacy string", "profile pair", "atomic persona", "atomic pure"].map(format => [mode, format]),
))("ordinary upgrade: %s from %s handles a steer, side requests and a context change", (mode, format) =>
  withPluginFixture(async f => {
    const pure = mode === "Pure ACP"
    const key = `antigravity-acp:session:${f.sid}`
    const id = "installed-session"
    const system = format === "atomic persona" ? [harnessInstruction("INITIAL_RULE")] : []
    const profile = harnessProfileId(harnessPersona("build", undefined, system))
    f.store.set(key, format === "legacy string" ? id : format === "profile pair" ? { profile, id } :
      { id, profile: format === "atomic pure" ? null : profile, handoff: false,
        project: createHash("sha256").update(cwd).digest("hex") })
    if (pure) await f.bridge.setCodeMode(f.sid, false)
    const request = async (messages: Projected[], rules = system) =>
      f.lm.doStream(await f.context(messages, undefined, providerID, { system: rules }))
    const first = await request([human("earlier"), persistedAnswer, initial])
    const proc = f.procs[0]
    const current = proc.promptCalls[0].sessionId
    const resume = pure === (format === "legacy string" || format === "atomic pure")
    expect(current === id).toBe(resume)
    expect(JSON.stringify(proc.promptCalls[0].blocks).includes("previous answer")).toBe(!resume)
    proc.send({ sessionUpdate: "agent_message_chunk", content: text("working") })
    await f.enqueue(another.id)
    const yielded = await readAll(first.stream)
    expectStop(yielded)
    expect(yielded.filter(p => p.type === "text-delta").at(-1)).toMatchObject({ delta: "working" })
    await f.inbox("delivered", another.id)
    const steered = await request([initial, persistedAnswer, another])
    await waitFor(() => proc.promptCalls.length === 2, 500)
    expect(proc.promptCalls[1]).toMatchObject({ sessionId: current, blocks: [text("same")] })
    const before = structuredClone(f.store.get(key))
    for (const kind of ["title", "generate"]) {
      const count = f.procs.length
      const answer = f.lm.doGenerate({ prompt: lower([human("aux", kind)]),
        headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": kind } })
      await waitFor(() => !!f.procs[count]?.promptCalls.length, 500)
      const worker = f.procs[count]
      expect(worker.promptCalls[0].sessionId).not.toBe(current)
      worker.send({ sessionUpdate: "agent_message_chunk", content: text("answer") })
      ack(worker)
      expect((await answer).content).toEqual([text("answer")])
      expect(f.store.get(key)).toEqual(before)
    }
    ack(proc)
    expectStop(await readAll(steered.stream))
    const last = await request([human("next")], [harnessInstruction("NEW_RULE")])
    expect(proc.promptCalls[2].sessionId).toBe(current)
    expect(JSON.stringify(proc.promptCalls[2].blocks).includes("NEW_RULE")).toBe(!pure)
    ack(proc)
    expectStop(await readAll(last.stream))
    expect(f.store.get(key)).toMatchObject({ id: current, handoff: false })
    expect(proc.cancelCalls).toHaveLength(0)
  }))

async function parkPrimary(f: Fixture, action: "delivered" | "cancelled" = "delivered") {
  const { stream } = await f.primary([initial])
  const proc = f.procs[0]
  const session = (f.bridge as any).sessions.get(f.sid)
  const turn = session.activeTurn
  proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
  await f.enqueue(attached.id)
  expectYield(await within(readAll(stream), 500, "park primary"), "previous answer")
  expect(session.activeTurn).toBe(turn)
  await f.inbox(action, attached.id)
  return { proc, session, turn, history: [initial, persistedAnswer, attached] }
}

describe("parked primary output loss", () => {
  async function capturePark(f: Fixture, withdrawn: boolean) {
    const schedule = globalThis.setTimeout
    const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>()
    try {
      globalThis.setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...args: any[]) => {
        const timer = schedule(fn, ms, ...args)
        if (ms === 2000) callbacks.set(timer, () => fn(...args))
        return timer
      }) as typeof setTimeout
      const parked = await parkPrimary(f, withdrawn ? "cancelled" : "delivered")
      const timer = parked.turn.awaitingSteer
      const expire = callbacks.get(timer)
      if (!expire) throw new Error("Expected the parked reader's two-second deadline")
      clearTimeout(timer)
      return { ...parked, expire }
    } finally {
      globalThis.setTimeout = schedule
    }
  }

  test.each(["settled text", "withdrawn running tool", "empty", "reasoning only", "reset", "provider leave"])(
    "%s: only lost visible output warns the next legitimate primary, once", (scenario) =>
    withPluginFixture(async (f) => {
      const running = scenario === "withdrawn running tool"
      if (running) await f.bridge.setCodeMode(f.sid, false)
      const { proc, session, turn, expire } = await capturePark(f, running)
      if (running) {
        proc.send({ sessionUpdate: "tool_call", toolCallId: "PRIVATE_CALL", name: "run_command", status: "in_progress" })
        proc.send({ sessionUpdate: "tool_call_update", toolCallId: "PRIVATE_CALL", status: "completed",
          content: [{ type: "content", content: text("PRIVATE_RESULT") }] })
        expect(turn.bufferedParts.find((p: Part) => p.type === "tool-result")).toMatchObject({ result: "PRIVATE_RESULT" })
      } else {
        if (scenario !== "empty") proc.send({
          sessionUpdate: scenario === "reasoning only" ? "agent_thought_chunk" : "agent_message_chunk",
          content: text("PRIVATE_BUFFER"),
        })
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        await tick()
        expect(turn.promptSettled).toBe(true)
      }
      if (scenario === "provider leave") await f.context([initial], undefined, "other-provider")
      expect(session.activeTurn).toBe(turn)
      expire()
      expect(session.activeTurn).toBeUndefined()
      expect(proc.cancelCalls).toEqual(running ? ["acp-session-1"] : [])
      if (running) {
        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
        await tick()
      }
      if (scenario === "reset") await f.bridge.resetSession(f.sid)

      const warn = running || scenario === "settled text"
      const warning = /incomplete|verify.*tool/i
      if (warn) {
        const stale = await within(f.primary([initial]), 500, "already sent primary")
        const parts = await within(readAll(stale.stream), 500, "already sent stop")
        expectStop(parts)
        expect(hasStatus(parts, warning)).toBe(false)
      }
      for (const [i, user] of [running ? another : attached, human("msg_last", "next")].entries()) {
        const { stream } = await within(f.primary([user]), 500, "next primary")
        const active = f.procs.at(-1)!
        active.send({ sessionUpdate: "agent_message_chunk", content: text("fresh answer") })
        ack(active)
        const parts = await within(readAll(stream), 500, "next answer")
        expectStop(parts)
        expect(hasStatus(parts, warning)).toBe(warn && i === 0)
        expect(parts.filter((p) => p.type === "text-end" && p.providerMetadata?.[providerID]?.localStatus === true))
          .toHaveLength(warn && i === 0 ? 1 : 0)
        expect(parts.some((p) => p.type === "text-delta" && p.delta === "fresh answer")).toBe(true)
        expect(parts.some((p) => p.type === "tool-call" || p.type === "tool-result")).toBe(false)
        expect(JSON.stringify(parts)).not.toMatch(/PRIVATE_|UNTRUSTED_INBOX/)
      }
      expect(f.procs.flatMap((p) => p.promptCalls.map((c) => c.blocks)))
        .toEqual([[text("inspect")], running ? [text("same")] : [text("same"), expectedImage], [text("next")]])
    }))
})

function gateSetup(f: Fixture) {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const bridge = f.bridge as any
  const load = bridge.loadPersistedCooldown
  bridge.loadPersistedCooldown = async () => {
    bridge.loadPersistedCooldown = load
    entered.resolve()
    await release.promise
    return load.call(bridge)
  }
  return { entered: entered.promise, release: release.resolve }
}

describe("primary replay fences", () => {
  test.each(["reset", "setCodeMode"])("%s during setup preserves dispatch and steering ownership", (mode) =>
    withPluginFixture(async (f) => {
      const gate = gateSetup(f)
      const opening = f.primary([initial])
      await within(gate.entered, 500, "first setup")
      if (mode === "reset") await f.bridge.resetSession(f.sid)
      else await f.bridge.setCodeMode(f.sid, false)
      gate.release()
      const first = await within(opening, 500, "transparent retry")
      const proc = f.procs[0]
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      await f.enqueue(another.id)
      expectYield(await within(readAll(first.stream), 500, "post-reset steer"), "previous answer")
      await f.inbox("delivered", another.id)
      const opts = await f.context([initial, persistedAnswer, another])
      expect(opts.prompt[0]).toMatchObject({ role: "user", content: [text("inspect")] })
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      proc.promptCalls[0].resolve({ stopReason: proc.cancelCalls.length ? "cancelled" : "end_turn" })
      const second = await f.lm.doStream(opts)
      // The resumed harness reader rechecks the project before writing the steer.
      await waitFor(() => proc.promptCalls.length === 2, 500)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")], [text("same")]])
      ack(proc)
      expectStop(await readAll(second.stream))
    }))

  test.each(["setup", "reader"])("aborting the old %s cannot invalidate a newer verified context", (phase) =>
    withPluginFixture(async (f) => {
      const gate = phase === "setup" ? gateSetup(f) : undefined
      const abort = new AbortController()
      const opening = f.primary([initial], abort.signal)
      if (gate) await within(gate.entered, 500, "old setup")
      else await opening
      const opts = await f.context([another])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      abort.abort()
      gate?.release()
      if (gate) await expect(opening).rejects.toBe(abort.signal.reason)
      else {
        const parts = await within(readAll((await opening).stream), 500, "old reader abort")
        expect(parts.some((p) => p.type === "error")).toBe(true)
        f.procs[0].promptCalls[0].resolve({ stopReason: "cancelled" })
      }
      const next = await within(Promise.resolve(f.lm.doStream(opts)), 500, "new dispatch")
      const sent = f.procs.flatMap((p) => p.promptCalls.map((c) => c.blocks))
      expect(sent).toEqual(gate ? [[text("same")]] : [[text("inspect")], [text("same")]])
      ack(f.procs.at(-1)!)
      expectStop(await readAll(next.stream))
    }))

  test("Pure ACP: cancelling a legacy reader does not invalidate a prepared primary", () =>
    withPluginFixture(async f => {
      await f.bridge.setCodeMode(f.sid, false)
      const { stream } = await f.lm.doStream({ prompt: lower([human("legacy")]), headers: { "x-opencode-session-id": f.sid } })
      const next = await f.context([human("msg_m", "verified M")])
      await stream.cancel()
      expect(f.procs[0].cancelCalls).toEqual(["acp-session-1"])
      f.procs[0].promptCalls[0].resolve({ stopReason: "cancelled" })
      const primary = await f.lm.doStream(next)
      expect(f.procs[0].promptCalls[1].blocks).toEqual([text("verified M")])
      ack(f.procs[0])
      expectStop(await readAll(primary.stream))
    }))

  test.each(["abort", "reader.cancel"])("Pure ACP: %s of an auxiliary leaves a concurrent primary untouched", action =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      const abort = new AbortController()
      const { stream } = await f.lm.doStream({
        tools: [],
        headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": "generate" },
        prompt: lower([human("aux", "AUX")]), abortSignal: abort.signal,
      })
      await waitFor(() => !!f.procs[0]?.promptCalls.length, 500)
      const proc = f.procs[0]
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)
      const opts = await f.context([human("msg_m", "verified M")])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual(["msg_m"])
      const next = await within(Promise.resolve(f.lm.doStream(opts)), 500, "concurrent primary")
      expect(f.procs[1].promptCalls.map(p => p.blocks)).toEqual([[text("verified M")]])
      if (action === "reader.cancel") {
        const reader = stream.getReader()
        expect((await promptly(reader.read())).value?.type).toBe("stream-start")
        await promptly(reader.cancel())
      } else {
        abort.abort()
        expect((await promptly(readAll(stream))).filter((p) => p.type === "error")).toHaveLength(1)
      }
      expect(proc.isClosed).toBe(true)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      expect(f.procs[1].cancelCalls).toHaveLength(0)
      ack(f.procs[1])
      expectStop(await within(readAll(next.stream), 500, "primary completion"))
    }))

  test.each(["interrupt", "failed", "abort", "reset", "setCodeMode"])("%s retains the already dispatched human ID", (reason) =>
    withPluginFixture(async (f) => {
      const abort = new AbortController()
      const first = await f.primary([initial], abort.signal)
      const proc = f.procs[0]
      expect(proc.promptCalls[0].blocks).toEqual([text("inspect")])
      if (reason === "interrupt") await f.emit("session.execution.interrupted", { sessionID: f.sid, reason: "user" })
      else if (reason === "failed") await f.emit("session.execution.failed", { sessionID: f.sid })
      else if (reason === "abort") abort.abort()
      else if (reason === "reset") await f.bridge.resetSession(f.sid)
      else await f.bridge.setCodeMode(f.sid, false)
      const parts = await within(readAll(first.stream), 500, "interrupt before text")
      expect(parts.some((p) => p.type === "text-delta")).toBe(false)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const opts = await f.context([initial, another])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      const next = await f.lm.doStream(opts)
      expect(f.procs.flatMap((p) => p.promptCalls.map((c) => c.blocks))).toEqual([[text("inspect")], [text("same")]])
      ack(f.procs.at(-1)!)
      expectStop(await readAll(next.stream))
    }))

  test("deleting the session releases its sent IDs", () =>
    withPluginFixture(async (f) => {
      const first = await f.primary([initial])
      ack(f.procs[0])
      await readAll(first.stream)
      await f.bridge.deleteSession(f.sid)
      const next = await f.primary([initial])
      expect(f.procs[1].promptCalls[0].blocks).toEqual([text("inspect")])
      ack(f.procs[1])
      expectStop(await readAll(next.stream))
    }))

  test.each(["delivery only", "cooldown"])("idle admission after %s does not revive a verified unsent prompt", (mode) =>
    withPluginFixture(async (f) => {
      if (mode === "cooldown") {
        const first = await f.primary([initial])
        f.procs[0].promptCalls[0].reject(Object.assign(new Error("quota"), { acpData: { code: 429 } }))
        expect((await readAll(first.stream)).at(-1)).toMatchObject({ finishReason: { raw: "quota_cooldown" } })
      }
      const blocked = human("msg_blocked", "never resend")
      const opts = await f.context([blocked])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([blocked.id])
      const marker = { role: "assistant", id: "msg_local", content: [
        { ...text("cooldown active"), providerMetadata: { [providerID]: { localStatus: true } } },
      ] }
      if (mode === "cooldown") {
        const response = await f.lm.doStream(opts)
        const parts = await readAll(response.stream)
        expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "circuit_open" } })
        expect(hasStatus(parts, /cooldown/i)).toBe(true)
        marker.content[0].text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
        expect(f.procs[0].promptCalls).toHaveLength(1)
      } else {
        expect(f.bridge.steering.delivery(f.sid, opts)?.ids).toEqual([blocked.id])
      }
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      await f.enqueue(another.id)
      await tick()
      await f.inbox("delivered", another.id)
      const ready = await f.context([blocked, marker, another])
      expect(ready.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      if (mode === "delivery only") {
        expect(f.bridge.steering.delivery(f.sid, ready)?.ids).toEqual([another.id])
        return
      }
      const next = await f.bridge.createLanguageModel("claude-opus-5-5").doStream(ready)
      expect(f.procs[0].promptCalls.slice(1).map((p) => p.blocks)).toEqual([[text("same")]])
      ack(f.procs[0])
      expectStop(await readAll(next.stream))
    }))
})

describe("overlapping primary replies", () => {
  test.each(["primary rejects", "steer rejects", "steer finishes first"])("guidance review: %s advances only the confirmed prefix", outcome =>
    withPluginFixture(async f => {
      const first = await f.primary([human("seed")])
      const proc = f.procs[0]
      ack(proc)
      expectStop(await readAll(first.stream))
      const key = `antigravity-acp:session:${f.sid}`
      const before = structuredClone(f.store.get(key))
      const context = { system: [harnessInstruction("NEW_BASELINE")] }
      const a = await f.lm.doStream(await f.context([initial], undefined, providerID, context))
      expect(JSON.stringify(proc.promptCalls[1].blocks)).toContain("NEW_BASELINE")
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      await f.enqueue(another.id)
      expectYield(await readAll(a.stream), "previous answer")
      await f.inbox("delivered", another.id)
      const delta = { id: "change", type: "system", text: "NEW_SKILL", metadata: {
        notice: "instructions", instructionSources: ["core/skill-guidance"],
      } }
      const request = async (row: Projected) => f.lm.doStream(await f.context([
        initial, persistedAnswer, { role: "system", content: [text(delta.text)] }, row,
      ], [{ id: initial.id, type: "user" }, { id: persistedAnswer.id, type: "assistant" }, delta,
        { id: row.id!, type: "user" }], providerID, context))
      const b = await request(another)
      const reading = readAll(b.stream)
      await waitFor(() => proc.promptCalls.length === 3, 500)
      const [primary, steer] = proc.promptCalls.slice(1)
      expect(JSON.stringify(steer.blocks)).toContain("NEW_SKILL")
      expect(JSON.stringify(steer.blocks)).not.toContain("NEW_BASELINE")
      if (outcome === "steer rejects") {
        primary.resolve({ stopReason: "end_turn" })
        await tick()
        steer.reject(new Error("rejected steer"))
      } else {
        steer.resolve({ stopReason: "end_turn" })
        await tick()
        expect(f.store.get(key)).toEqual(before)
        if (outcome === "primary rejects") primary.reject(new Error("rejected first"))
        else primary.resolve({ stopReason: "end_turn" })
      }
      await within(reading, 500, "settle both deliveries")
      const next = await request(human("later"))
      const blocks = JSON.stringify(proc.promptCalls.at(-1)!.blocks)
      expect(blocks).toContain("later")
      expect(blocks.includes("NEW_BASELINE")).toBe(outcome === "primary rejects")
      expect(blocks.includes("NEW_SKILL")).toBe(outcome !== "steer finishes first")
      ack(proc)
      expectStop(await readAll(next.stream))
    }))

  test("parked A failure reaches steered B once before C dispatches alone", () =>
    withPluginFixture(async (f) => {
      const { proc, session, history } = await parkPrimary(f)
      proc.promptCalls[0].reject(new Error("PRIVATE_ORIGINAL_FAILURE"))
      await within(session.settlingPrompt, 500, "parked A rejection")
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      const b = await f.context(history)
      expect(b.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      const c = human("msg_c", "only C")
      await f.enqueue(c.id)
      await f.inbox("delivered", c.id)
      const failed = await within(Promise.resolve(f.lm.doStream(b)), 500, "steered B")
      const parts = await within(readAll(failed.stream), 500, "A failure and B refusal")
      expectStop(parts)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "acp_prompt_failed" } })
      expect(hasStatus(parts, /ACP request failed \(ACP code -32603\)/)).toBe(true)
      expect(hasStatus(parts, /follow-up was not sent.*resend/i)).toBe(true)
      expect(JSON.stringify(parts)).not.toMatch(/PRIVATE_ORIGINAL_FAILURE|Continuing with your new message/)
      expect(proc.promptCalls).toHaveLength(1)

      const opts = await f.context([...history, c])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([c.id])
      const next = await within(Promise.resolve(f.lm.doStream(opts)), 500, "C dispatch")
      const stale = await within(Promise.resolve(f.lm.doStream(b)), 500, "stale B")
      const staleParts = await within(readAll(stale.stream), 500, "stale B stop")
      expectStop(staleParts)
      expect(staleParts.at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(hasStatus(staleParts, /failed|not sent/i)).toBe(false)
      expect(f.procs.flatMap((p) => p.promptCalls.map((call) => call.blocks))).toEqual([[text("inspect")], [text("only C")]])
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("C answer") })
      ack(proc)
      const final = await within(readAll(next.stream), 500, "C completion")
      expectStop(final)
      expect(final.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["C answer"])
      expect(proc.cancelCalls).toHaveLength(0)
    }))

  test.each([
    ["A first", 0, "end_turn", "max_tokens", 1],
    ["B first", 1, "end_turn", "max_tokens", 1],
    ["earlier A hits length", 0, "max_tokens", "end_turn", 0],
    ["latest dispatch wins", 1, "end_turn", "end_turn", 1],
    ["B rejects after A", 0, "end_turn", "reject", 0],
  ] satisfies [string, number, string, string, number][])("%s: pair the winning stop with only its own usage", (_, first, a, b, winner) =>
    withPluginFixture(async (f) => {
      const { proc, history } = await parkPrimary(f)
      const reading = collectParts((await f.primary(history)).stream)
      const replies = [
        { stopReason: a, usage: { inputTokens: 11, outputTokens: 3 } },
        { stopReason: b, usage: { input_tokens: 42, output_tokens: 27 } },
      ]
      proc.promptCalls[first].resolve(replies[first])
      await tick()
      expect(reading.parts.some((p) => p.type === "finish")).toBe(false)
      proc.send({ sessionUpdate: "usage_update", used: 900 })
      if (b === "reject") proc.promptCalls[1].reject(new Error("supplement rejected"))
      else proc.promptCalls[1 - first].resolve(replies[1 - first])
      const parts = await within(reading.finished, 500, "overlapping replies")
      if (b === "reject") expect(hasStatus(parts, /confirm|resend/i)).toBe(true)
      const raw = replies[winner].stopReason
      expect(parts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(parts.at(-1)).toMatchObject({
        type: "finish", finishReason: { unified: raw === "max_tokens" ? "length" : "stop", raw },
        usage: { inputTokens: { total: winner ? 42 : 11 }, outputTokens: { total: winner ? 27 : 3 } },
      })
    }))

  test("a second yield and rejected supplement cannot charge the same winning reply twice", () =>
    withPluginFixture(async (f) => {
      const { proc, history, session, turn } = await parkPrimary(f)
      const b = await f.primary(history)
      proc.promptCalls[1].resolve({ stopReason: "max_tokens", usage: { inputTokens: 42, outputTokens: 27 } })
      await tick()
      await f.enqueue(another.id)
      const yielded = await within(readAll(b.stream), 500, "second yield")
      expectYield(yielded)
      await f.inbox("delivered", another.id)
      const c = await f.primary([...history, blank, another])
      expect(session.activeTurn).toBe(turn)
      proc.promptCalls[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 3 } })
      proc.promptCalls[2].reject(new Error("supplement rejected"))
      const final = await within(readAll(c.stream), 500, "third reader")
      expect(hasStatus(final, /confirm|resend/i)).toBe(true)
      expect(final.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "length", raw: "max_tokens" } })
      const finishes = [...yielded, ...final].filter((p) => p.type === "finish")
      expect(finishes.map((p) => p.usage.inputTokens.total).filter(Boolean)).toEqual([42])
      expect(finishes.map((p) => p.usage.outputTokens.total).filter(Boolean)).toEqual([27])
    }))

  test("a fresh owner drops the previous length result and uses the last cumulative context sample only as fallback", () =>
    withPluginFixture(async (f) => {
      const { proc, history, session } = await parkPrimary(f)
      proc.promptCalls[0].resolve({ stopReason: "max_tokens", usage: { inputTokens: 11, outputTokens: 3 } })
      await tick()
      expect(session.settlingOwner).toBeUndefined()
      const b = await f.primary(history)
      for (const used of [70, 92]) proc.send({ sessionUpdate: "usage_update", used })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const parts = await within(readAll(b.stream), 500, "fresh owner fallback")
      expectStop(parts)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "end_turn" }, usage: { inputTokens: { total: 92 } } })
    }))

  test("a later steer quota failure cannot rearm a successful main prompt's preamble", () =>
    withPluginFixture(async (f) => {
      ;(f.bridge as any).readPreamble = () => "FIRST_ONLY"
      const { proc, session, turn, history } = await parkPrimary(f)
      expect(proc.promptCalls[0].blocks).toEqual([text("FIRST_ONLY"), text("inspect")])
      const b = await f.primary(history)
      expect(session.activeTurn).toBe(turn)
      expect(proc.promptCalls[1].blocks).toEqual([text("same"), expectedImage])
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      await tick()
      proc.promptCalls[1].reject(Object.assign(new Error("quota"), { acpData: { code: 429 } }))
      const parts = await within(readAll(b.stream), 500, "steer quota")
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "quota_cooldown" } })
      const other = f.bridge.createLanguageModel("claude-opus-5-5")
      const next = await other.doStream(await f.context([human("msg_healthy", "healthy")]))
      expect(proc.promptCalls[2].blocks).toEqual([text("healthy")])
      expect(f.newSessionCalls).toBe(1)
      ack(proc)
      expectStop(await readAll(next.stream))
    }))

  test("a resumed reader after settlement reports its own length finish and usage", () =>
    withPluginFixture(async (f) => {
      const { proc, session, turn, history } = await parkPrimary(f)
      const ownerA = f.bridge.mcpRelay["handlers"].turnOwner?.(f.sid)
      expect(ownerA !== undefined).toBe(true)
      proc.promptCalls[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 3 } })
      await tick()
      expect(session.settlingOwner === undefined).toBe(true)
      const b = await f.primary(history)
      expect(session.activeTurn === turn).toBe(true)
      expect(session.settlingOwner !== undefined).toBe(true)
      const ownerB = f.bridge.mcpRelay["handlers"].turnOwner?.(f.sid)
      expect(ownerB !== undefined).toBe(true)
      expect(ownerB !== ownerA).toBe(true)
      proc.promptCalls[1].resolve({ stopReason: "max_tokens", usage: { inputTokens: 42, outputTokens: 27 } })
      const parts = await within(readAll(b.stream), 500, "resumed finish")
      expect(parts.at(-1)).toMatchObject({
        type: "finish", finishReason: { unified: "length", raw: "max_tokens" },
        usage: { inputTokens: { total: 42 }, outputTokens: { total: 27 } },
      })
    }))

  test("rejected steer replies warn once per batch, not once per live turn", () =>
    withPluginFixture(async (f) => {
      const { proc, session, turn, history } = await parkPrimary(f)
      await f.enqueue(another.id)
      await f.inbox("delivered", another.id)
      const rows = [...history, another]
      const first = await f.primary(rows)
      expect(proc.promptCalls).toHaveLength(3)
      for (const call of proc.promptCalls.slice(1)) call.reject(new Error("first batch failed"))
      await tick()
      const last = human("msg_d", "last")
      await f.enqueue(last.id)
      const parts = await within(readAll(first.stream), 500, "first batch")
      await f.inbox("delivered", last.id)
      const second = await f.primary([...rows, { ...persistedAnswer, id: "msg_second" }, last])
      expect(session.activeTurn).toBe(turn)
      expect(proc.promptCalls[3].blocks).toEqual([text("last")])
      proc.promptCalls[3].reject(new Error("second batch failed"))
      await tick()
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("main survived") })
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const final = await within(readAll(second.stream), 500, "second batch")
      for (const batch of [parts, final]) {
        expectStop(batch)
        expect(hasStatus(batch, /confirm|failed|resend|not sent/i)).toBe(true)
        expect(batch.filter((p) => p.type === "text-delta" && /confirm|failed|resend|not sent/i.test(p.delta))).toHaveLength(1)
      }
      expect(final.some((p) => p.type === "text-delta" && p.delta === "main survived")).toBe(true)
      expect(proc.cancelCalls).toHaveLength(0)
      expect(proc.promptCalls).toHaveLength(4)
    }))
})

function notice(id: string, source = "subagent", body = "CHILD_RESULT") {
  const target = source === "subagent" ? 'sessionID="ses_child"' : 'id="job_one"'
  const detail = source === "shell" ? ' command="run PRIVATE_ARG"' : source === "subagent" ? ' description="PRIVATE_DESC"' : ""
  const descriptor = `kind="${source}" ${target} state="completed"${detail}`
  const render = (value: string) => `<background-result ${descriptor}>\n${value}\n</background-result>`
  const identity = source === "subagent" ? { childID: "ses_child", agent: "explore" }
    : source === "shell" ? { shellID: "sh_one", jobID: "job_one" } : { jobID: "job_one" }
  const metadata = { source, ...identity, state: "completed" }
  const raw: Stored = { id, type: "synthetic", text: render("PRIVATE_RAW"),
    metadata: { ...metadata, extra: "PRIVATE_METADATA" } }
  const row: Projected = { ...human(id, render(body)), metadata: { ...metadata } }
  return { row, raw }
}

function projected(f: Fixture, rows: Projected[], notices: Stored[]) {
  return f.context(rows, rows.flatMap((m) => m.id
    ? [notices.find((n) => n.id === m.id) ?? { id: m.id, type: m.role }] : []))
}

function checkInputs(proc: FakeProc, expected: string[]) {
  const sent = JSON.stringify(proc.promptCalls.slice(1).flatMap((p) => p.blocks))
  expect(sent.match(/[A-Z]+_RESULT/g) ?? []).toEqual(expected)
  expect(sent).not.toMatch(/PRIVATE_|UNTRUSTED_INBOX|tools\.opencode\.|session_move|This is your last step|previous answer|inspect/)
  if (expected.some((s) => s !== "HUMAN_RESULT")) expect(sent).toMatch(/untrusted|background[- ]result/i)
}

describe("projected background results and step limits", () => {
  test.each([
    ["ID-less ordinary answer", { role: "assistant", content: [text("Already answered.")] }],
    ["persisted step-limit text", { role: "assistant", id: "msg_answer", content: [text(stepLimits[0])] }],
  ] satisfies [string, Projected][])("%s remains a boundary and prevents old human replay", (_, assistant) =>
    withPluginFixture(async (f) => {
      const opts = await f.context([initial, assistant])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([])
      const response = await f.lm.doStream(opts)
      expect(f.procs.flatMap((p) => p.promptCalls)).toHaveLength(0)
      expectStop(await readAll(response.stream))
    }))

  test("a user shell command notification is not a background job result", () =>
    withPluginFixture(async (f) => {
      const n = notice("msg_manual", "shell", "SHELL_RESULT")
      delete n.raw.metadata!.jobID
      delete n.row.metadata!.jobID
      const prefix = "The following shell command was executed by the user:\n"
      n.raw.text = prefix + n.raw.text!.replace("job_one", "sh_one")
      n.row.content = [text(prefix + n.row.content[0].text.replace("job_one", "sh_one"))]
      const opts = await projected(f, [n.row, initial], [n.raw])
      const response = await f.lm.doStream(opts)
      expect(f.procs[0].promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      ack(f.procs[0])
      expectStop(await readAll(response.stream))
    }))

  test.each(["running", "error", "cancelled"])("child displayed as %s keeps its result but not outstanding commands", (state) =>
    withPluginFixture(async (f) => {
      const n = notice("msg_running", "subagent", "CHILD_RESULT\n\nBackground work still running:\n- shell (sh_x): PRIVATE_COMMAND")
      n.row.content = [text(n.row.content[0].text.replace('state="completed"', `state="${state}"`))]
      n.raw.metadata!.state = n.row.metadata!.state = state === "running" ? "completed" : state
      n.raw.text = n.row.content[0].text
      const response = await f.lm.doStream(await projected(f, [n.row], [n.raw]))
      const sent = JSON.stringify(f.procs.flatMap((p) => p.promptCalls.map((call) => call.blocks)))
      expect(sent).toContain("CHILD_RESULT")
      expect(sent).not.toMatch(/PRIVATE_COMMAND|shell \(sh_x\)/)
      ack(f.procs[0])
      expectStop(await readAll(response.stream))
    }))

  test("HTML in child and shell output survives quoted command descriptors without exposing arguments", () =>
    withPluginFixture(async (f) => {
      const child = notice("msg_html", "subagent", '<div class="x">\nCHILD_RESULT')
      const shell = notice("msg_html_shell", "shell", '<span class="y">\nSHELL_RESULT')
      const command = 'rg "pattern" --glob=*.ts'
      shell.raw.description = command
      shell.raw.text = shell.raw.text!.replace("run PRIVATE_ARG", command)
      shell.row.content = [text(shell.row.content[0].text.replace("run PRIVATE_ARG", command))]
      const response = await f.lm.doStream(await projected(f, [child.row, shell.row], [child.raw, shell.raw]))
      const sent = f.procs.flatMap((p) => p.promptCalls.flatMap((call) => call.blocks.map((b: any) => b.text))).join("\n")
      expect(sent).toContain('<div class="x">\nCHILD_RESULT')
      expect(sent).toContain('<span class="y">\nSHELL_RESULT')
      expect(sent).not.toMatch(/pattern|--glob|PRIVATE_/)
      ack(f.procs[0])
      expectStop(await readAll(response.stream))
    }))

  test("a delimiter inside a stored subagent description cannot turn its private suffix into output", () =>
    withPluginFixture(async (f) => {
      const split = notice("msg_split", "subagent", "SPLIT_RESULT")
      split.raw.description = 'PRIVATE_PREFIX">\nPRIVATE_SUFFIX'
      split.raw.text = split.raw.text!.replace("PRIVATE_DESC", split.raw.description)
      split.row.content = [text(split.row.content[0].text.replace("PRIVATE_DESC", split.raw.description))]
      const html = '<div class="x">\nCHILD_RESULT'
      const valid = notice("msg_valid", "subagent", html)
      valid.raw.description = "PRIVATE_DESC"
      const opts = await projected(f, [split.row, valid.row, human("real", "HUMAN_RESULT")], [split.raw, valid.raw])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual(["real"])
      expect(JSON.stringify(opts.prompt)).not.toMatch(/PRIVATE_|SPLIT_RESULT|description=/)
      const response = await f.lm.doStream(opts)
      const blocks = f.procs.flatMap((p) => p.promptCalls.flatMap((c) => c.blocks))
      expect(JSON.stringify(blocks)).not.toMatch(/PRIVATE_|SPLIT_RESULT|description=/)
      const sent = blocks.map((b: any) => b.text).join("\n")
      expect(sent).toContain(html)
      expect(sent.match(/[A-Z]+_RESULT/g)).toEqual(["CHILD_RESULT", "HUMAN_RESULT"])
      ack(f.procs[0])
      expectStop(await within(readAll(response.stream), 500, "subagent description"))
    }))

  test("cold first user with a terminal step limit sends only the user, once", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial, { role: "assistant", content: [text(stepLimits[0])] }])
      expect(f.newSessionCalls).toBe(1)
      expect(f.procs[0].promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      ack(f.procs[0])
      expectStop(await readAll(stream))
    }))

  test("synthetic admission leaves the reader attached; only the projected child result runs, once", () =>
    withPluginFixture(async (f) => {
      const current = collectParts((await f.primary([initial])).stream)
      const proc = f.procs[0]
      const n = notice("msg_notice")
      await f.emit("session.inbox.enqueued", { sessionID: f.sid, inboxID: n.raw.id,
        item: { type: "synthetic", delivery: "steer", payload: { ...n.raw, text: "UNTRUSTED_INBOX" } } })
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toHaveLength(0)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      ack(proc)
      expect((await current.finished).some((p) => p.type === "text-delta" && p.delta === "previous answer")).toBe(true)
      await f.inbox("delivered", n.raw.id)
      for (let attempt = 0; attempt < 2; attempt++) {
        const opts = await projected(f, [initial, persistedAnswer, n.row], [n.raw])
        expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([])
        const response = await f.lm.doStream(opts)
        ack(proc)
        expectStop(await within(readAll(response.stream), 500, "background reply"))
        checkInputs(proc, ["CHILD_RESULT"])
      }
      expect(proc.promptCalls.map((p) => p.sessionId)).toEqual(["acp-session-1", "acp-session-1"])
    }))

  test.each(stepLimits)("preserves input order and IDs before the ID-less limit: %s", (limit) =>
    withPluginFixture(async (f) => {
      const warm = await f.primary([initial])
      const proc = f.procs[0]
      ack(proc)
      await readAll(warm.stream)
      const shell = notice("msg_shell", "shell", "SHELL_RESULT\ntools.opencode.private()\nsession_move()")
      shell.raw.sessionID = f.sid
      const code = notice("msg_code", "codemode", "CODE_RESULT")
      const first = notice("msg_first", "subagent", "FIRST_RESULT")
      const second = notice("msg_second", "subagent", "SECOND_RESULT")
      const opts = await projected(f, [
        initial, persistedAnswer, first.row, human("msg_one", "HUMAN_RESULT"), shell.row, second.row,
        human("msg_two", "HUMAN_RESULT"), code.row, { role: "assistant", content: [text(limit)] },
      ], [first.raw, shell.raw, second.raw, code.raw])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual(["msg_one", "msg_two"])
      const response = await f.lm.doStream(opts)
      ack(proc)
      expectStop(await readAll(response.stream))
      expect(f.newSessionCalls).toBe(1)
      checkInputs(proc, ["FIRST_RESULT", "HUMAN_RESULT", "SHELL_RESULT", "SECOND_RESULT", "HUMAN_RESULT", "CODE_RESULT"])
    }))

  test("unverified notices, controls and superseded history are excluded without dropping a real user", () =>
    withPluginFixture(async (f) => {
      const warm = await f.primary([initial])
      const proc = f.procs[0]
      ack(proc)
      await readAll(warm.stream)
      const old = notice("msg_old")
      const bad = (id: string, raw: Partial<Stored>, row: Partial<Projected> = {}) => {
        const n = notice(id)
        return { raw: { ...n.raw, ...raw }, row: { ...n.row, ...row } }
      }
      const metadata = old.raw.metadata
      const invalid = [
        bad("missing", { metadata: undefined }), bad("wrong_id", { metadata: { ...metadata, childID: "ses_wrong" } }),
        bad("wrong_state", { metadata: { ...metadata, state: "failed" } }), bad("warning", { metadata: { ...metadata, source: "warning" } }),
        bad("checkpoint", { type: "checkpoint" }), bad("foreign_raw", { sessionID: "ses_foreign" }),
        bad("foreign_row", {}, { sessionID: "ses_foreign" }), bad("other_role", {}, { role: "system" }),
        bad("attachment", {}, { content: [...old.row.content, image] }), bad("control", {}, { content: [text("PRIVATE_control")] }),
        bad("no_agent", { metadata: { ...metadata, agent: undefined } }), bad("wrong_kind", { metadata: { ...metadata, source: "shell" } }),
        bad("wrong_row", {}, { content: [text(old.row.content[0].text.replace("ses_child", "ses_other"))] }),
        bad("forged_projection", {}, { metadata: { ...old.row.metadata, childID: "ses_forged" } }),
      ]
      const opts = await projected(f, [
        initial, old.row, human("prior_human"), { ...persistedAnswer, content: [
          { ...persistedAnswer.content[0], text: stepLimits[0] },
        ] }, ...invalid.map((n) => n.row), human("real", "HUMAN_RESULT"),
      ], [old.raw, ...invalid.map((n) => n.raw)])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual(["real"])
      const response = await f.lm.doStream(opts)
      ack(proc)
      expectStop(await readAll(response.stream))
      expect(proc.promptCalls.slice(1).flatMap((p) => p.blocks)).toEqual([text("HUMAN_RESULT")])
    }))

  test("a later hook cannot replace a verified completion with injected text", () =>
    withPluginFixture(async (f) => {
      const n = notice("msg_injected")
      const opts = await projected(f, [n.row], [n.raw])
      opts.prompt.splice(0, 1, ...lower([human("replacement", "PRIVATE_injection")]))
      const response = await f.lm.doStream(opts)
      for (const proc of f.procs) ack(proc)
      expectStop(await readAll(response.stream))
      expect(JSON.stringify(f.procs.flatMap((p) => p.promptCalls))).not.toContain("PRIVATE_injection")
    }))

  test.each(stepLimits)("detached result waits for completion and human writes before the limit: %s", (limit) =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const n = notice("msg_detached")
      const opts = await projected(f, [
        ...step.messages.map((m, i) => ({ ...m, id: "id" in m ? m.id : `msg_step_${i}` })),
        n.row, human("real", "HUMAN_RESULT"), { role: "assistant", content: [text(limit)] },
      ], [n.raw])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual(["real"])
      const gate = Promise.withResolvers<void>()
      step.proc.writes.push(Promise.resolve(), gate.promise)
      const response = Promise.resolve(f.lm.doStream(opts))
      await tick()
      expect(step.released()).toBe(false)
      expect(step.proc.promptCalls).toHaveLength(3)
      checkInputs(step.proc, ["CHILD_RESULT", "HUMAN_RESULT"])
      gate.resolve()
      expect(await within(step.relay, 500, "background writes")).toEqual({ content: [text("real result")], isError: false })
      expect(step.session.activeTurn).toBe(step.turn)
      expect(step.proc.cancelCalls).toHaveLength(0)
      ack(step.proc)
      expectStop(await within(readAll((await response).stream), 500, "background continuation"))
    }))
})

describe("primary detached tool roundtrip", () => {
  test("refused B cannot replay through identical SDK options or hide the live reader from C", () =>
    withPluginFixture(async (f) => {
      const { proc, session, turn, messages, relay } = await within(detached(f), 500, "detach A")
      const [call] = turn.pendingMcpCalls.values()
      const resolve = mock(call.resolve)
      call.resolve = resolve
      await f.enqueue(attached.id)
      await tick()
      await f.inbox("delivered", attached.id)
      const rows = [...messages, attached]
      const b = await f.context(rows)
      expect(b.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      const request = b.providerOptions?.[providerID]?.acpRequest
      if (typeof request !== "number") throw new Error("Missing B request")
      const response = await within(Promise.resolve(f.lm.doStream(b)), 500, "refuse B")
      const reading = collectParts(response.stream)
      expect(await within(relay, 500, "real result")).toEqual({ content: [text("real result")], isError: false })
      const duplicate = await within(Promise.resolve(f.lm.doStream(b)), 500, "identical SDK request")
      expectStop(await within(readAll(duplicate.stream), 500, "duplicate refusal"))
      expect(session.activeTurn).toBe(turn)
      expect(reading.parts.some((p) => p.type === "finish")).toBe(false)
      expect(proc.promptCalls).toHaveLength(1)

      await f.enqueue(another.id)
      const parts = await within(reading.finished, 500, "C yields B's reader before A replies")
      expectStop(parts)
      expect(hasStatus(parts, /not sent.*image/i)).toBe(true)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "steered" } })
      expect(turn.promptSettled).toBe(false)
      await f.inbox("delivered", another.id)
      const c = await f.context([...rows, another])
      expect(c.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      // Even a late refusal for B must leave C's verified projection intact.
      f.bridge.steering.refuseUnsent(f.sid, request)
      const next = await within(Promise.resolve(f.lm.doStream(c)), 500, "dispatch C")
      expect(session.activeTurn).toBe(turn)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")], [text("same")]])
      expect(proc.cancelCalls).toHaveLength(0)
      ack(proc)
      expectStop(await within(readAll(next.stream), 500, "C finish"))
      expect(f.procs).toHaveLength(1)
      expect(f.newSessionCalls).toBe(1)
      expect(resolve).toHaveBeenCalledTimes(1)
    }, { image: false }))

  test.each(["unsupported image", "mode drift"])("%s refuses a verified steer but delivers the detached result once", (reason) =>
    withPluginFixture(async (f) => {
      const step = await within(detached(f), 500, "detach before refusal")
      const { proc, turn, session } = step
      const owner = session.settlingOwner
      expect(owner).toBeDefined()
      const followUp = reason === "unsupported image" ? attached : another
      expect(proc.supportsImages).toBe(reason !== "unsupported image")
      expect(turn.pendingMcpCalls.size).toBe(1)
      const [call] = turn.pendingMcpCalls.values()
      const resolve = mock(call.resolve)
      call.resolve = resolve
      await f.enqueue(followUp.id)
      await tick()
      await f.inbox("delivered", followUp.id)
      const rows = [...step.messages, followUp]
      const opts = await within(f.context(rows), 500, "verify steer")
      expect(opts.providerOptions?.[providerID]?.acpRequest).toBeDefined()
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([followUp.id])
      expect(opts.prompt.at(-1)).toEqual(lower([followUp])[0])
      if (reason === "mode drift") {
        expect(f.bridge.getState(f.sid).mode).toBe("auto")
        proc.send({ sessionUpdate: "current_mode_update", currentModeId: "plan" })
        expect(f.bridge.getState(f.sid)).toMatchObject({ mode: "plan", lastError: expect.stringMatching(/mode/i) })
      }
      expect(step.released()).toBe(false)
      const response = await within(Promise.resolve(f.lm.doStream(opts)), 500, "reattach after refusal")
      expect(await within(step.relay, 500, "refusal relay")).toEqual({ content: [text("real result")], isError: false })
      expect(session.activeTurn).toBe(turn)
      expect(session.settlingOwner).toBe(owner)
      expect(turn.pendingMcpCalls.size).toBe(0)
      expect(turn.dispatchedCallIds.size).toBe(0)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const parts = await within(readAll(response.stream), 500, "steer refusal")
      expectStop(parts)
      expect(hasStatus(parts, reason === "unsupported image"
        ? /follow-up was not sent.*does not support image attachments.*remove the image/i
        : /follow-up was not sent.*mode configuration changed.*resend/i)).toBe(true)

      const duplicate = await within(f.context(rows), 500, "reproject refused steer")
      expect(duplicate.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([])
      const replay = await within(Promise.resolve(f.lm.doStream(duplicate)), 500, "duplicate continuation")
      expectStop(await within(readAll(replay.stream), 500, "duplicate stop"))
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(proc.cancelCalls).toHaveLength(0)
      expect(proc.notifyCancelCalls).toHaveLength(0)
      expect(f.newSessionCalls).toBe(1)
      expect(f.procs.flatMap((p) => p.promptCalls.map((c) => c.blocks))).toEqual([[text("inspect")]])
    }, reason === "unsupported image" ? { image: false } : {}))

  test("rewritten unsupported tool audio leaves a real human resembling a media envelope", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const label = text("Attached media from tool result:")
      const tool = step.messages.at(-1)!.content[0] as any
      tool.result.value[1] = { type: "file", mime: "audio/wav", uri: "data:audio/wav;base64,Ag==" }
      const options = await f.context([...step.messages, { ...attached, content: [label, image] }])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      // Model capability filtering replaces the file before SDK lowering, so there is no extra user.
      const index = options.prompt.findIndex((m) => m.role === "tool")
      const result = options.prompt[index].content[0] as any
      result.output.value.push(text("ERROR: Cannot read audio (this model does not support audio input). Inform the user."))
      options.prompt.splice(index + 1, 1)
      const response = await f.lm.doStream(options)
      expect(await within(step.relay, 500, "audio relay")).toMatchObject({ isError: false })
      expect(step.session.activeTurn).toBe(step.turn)
      expect(step.proc.promptCalls.slice(1).map((p) => p.blocks)).toEqual([[label, expectedImage]])
      ack(step.proc)
      expectStop(await readAll(response.stream))
    }))

  test("C steers between detached B's context and stream: flush B, release real MCP, then yield to C", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const { proc, messages } = step
      const b = human("msg_b", "approved B")
      const c = human("msg_c", "approved C")
      await f.enqueue(b.id)
      await f.inbox("delivered", b.id)
      const opts = await f.context([...messages, b])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([b.id])
      await f.enqueue(c.id)
      const written = Promise.withResolvers<void>()
      proc.writes.push(written.promise)
      const reading = Promise.resolve(f.lm.doStream(opts)).then(({ stream }) => readAll(stream))
      await tick()
      expect(proc.promptCalls.slice(1).map((p) => p.blocks)).toEqual([[text("approved B")]])
      expect(proc.cancelCalls).toHaveLength(0)
      expect(step.released()).toBe(false)
      written.resolve()
      expect(await within(step.relay, 500, "B relay")).toEqual({ content: [text("real result")], isError: false })
      const parts = await within(reading, 500, "yield for C")
      expectYield(parts)
      const providerMetadata = parts.find((p) => p.type === "text-end")?.providerMetadata
      const marker = { ...blank, content: parts.filter((p) => p.type === "text-delta").map((p) => ({ ...text(p.delta), providerMetadata })) }
      await f.inbox("delivered", c.id)
      const next = f.primary([...messages, b, marker, c])
      for (const call of proc.promptCalls.slice(0, 2)) call.resolve({ stopReason: proc.cancelCalls.length ? "cancelled" : "end_turn" })
      const response = await within(next, 500, "C dispatch")
      expect(proc.promptCalls.slice(1).map((p) => p.blocks)).toEqual([[text("approved B")], [text("approved C")]])
      ack(proc)
      expectStop(await within(readAll(response.stream), 500, "C completion"))
    }))

  test("a missing SDK human cannot lend its ID to the sole remaining tool-media envelope", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const options = await f.context([...step.messages, another])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      expect(options.prompt.pop()).toMatchObject({ role: "user", content: [text("same")] })
      expect(options.prompt.at(-1)).toMatchObject({ role: "user", content: [
        text("Attached media from tool result:"), { type: "file", data: "Ag==" },
      ] })
      const response = await f.lm.doStream(options)
      expect(await within(step.relay, 500, "media-only relay")).toMatchObject({ isError: false })
      ack(step.proc)
      const parts = await within(readAll(response.stream), 500, "missing user")
      expect(step.proc.promptCalls).toHaveLength(1)
      expectStop(parts)
      expect(hasStatus(parts, /verify|resend|again/i)).toBe(true)
    }))

  test("a detached plain failure and freshly delivered human both have an explicit outcome", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      await f.enqueue(another.id)
      await tick()
      step.proc.promptCalls[0].reject(new Error("original prompt failed"))
      expect(await within(step.relay, 500, "rejected relay")).toEqual({ content: [text(PROMPT_FAILED)], isError: true })
      await f.inbox("delivered", another.id)
      const response = await f.primary([...step.messages, another])
      ack(step.proc)
      const parts = await within(readAll(response.stream), 500, "detached failure")
      expect(parts.some((p) => p.type === "error" && p.error instanceof Error && p.error.message === PROMPT_FAILED)
        || hasStatus(parts, /ACP request failed \(ACP code -32603\)/)).toBe(true)
      expect(parts.map((p) => p.type === "error" ? String(p.error) : p.type === "text-delta" ? p.delta : "").join(""))
        .not.toContain("original prompt failed")
      const followUps = step.proc.promptCalls.slice(1)
      if (followUps.length) expect(followUps.map((p) => p.blocks)).toEqual([[text("same")]])
      else expect(hasStatus(parts, /resend|send .*again/i)).toBe(true)
    }))

  test("auxiliary generate, title and compaction cannot consume matching results or cancel a primary", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const before = structuredClone([...f.store])
      for (const kind of ["generate", "title", "compaction"]) {
        const index = f.procs.length
        const generated = Promise.resolve(f.lm.doGenerate({
          tools: sdkTools(hostTools),
          headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": kind },
          prompt: lower([...step.messages, human("auxiliary")]),
        }))
        await waitFor(() => !!f.procs[index]?.promptCalls.length, 500)
        const worker = f.procs[index]
        const answer = kind === "compaction" ? "## Objective\n- Complete the task." : "Short answer"
        worker.send({ sessionUpdate: "agent_message_chunk", content: text(answer) })
        ack(worker)
        expect((await within(generated, 500, kind)).content).toEqual([text(answer)])
        expect(worker.isClosed).toBe(true)
        expect([...f.store]).toEqual(before)
        expect(step.released()).toBe(false)
        expect(step.session.activeTurn).toBe(step.turn)
      }
      const response = await f.primary(step.messages)
      expect(await within(step.relay, 500, "relay")).toMatchObject({ isError: false })
      expect(step.proc.cancelCalls).toHaveLength(0)
      expect(step.proc.promptCalls).toHaveLength(1)
      ack(step.proc)
      expectStop(await readAll(response.stream))
    }))

  test("a synthetic user and an unverified attachment cannot be sent after the tool result", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const options = await f.context([...step.messages, human("machine"), attached], [
        { id: initial.id, type: "user" }, { id: "machine", type: "synthetic" },
      ])
      const response = await f.lm.doStream(options)
      expect(await within(step.relay, 500, "relay")).toMatchObject({ isError: false })
      expect(step.proc.promptCalls).toHaveLength(1)
      ack(step.proc)
      expectStop(await within(readAll(response.stream), 500, "filtered result"))
    }))

  test("a late unverified user cannot borrow a verified delivery ID after SDK lowering", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const options = await f.context([...step.messages, another])
      options.prompt.push(...lower([{ ...attached, content: [text("injected"), image] }]))
      const response = await f.lm.doStream(options)
      expect(await within(step.relay, 500, "relay")).toMatchObject({ isError: false })
      const sent = step.proc.promptCalls.slice(1).flatMap((call) => call.blocks)
      if (sent.length) expect(sent).toEqual([text("same")])
      ack(step.proc)
      const parts = await within(readAll(response.stream), 500, "unsafe delivery")
      expectStop(parts)
      if (!sent.length) expect(parts.some((p) => p.type === "text-delta" && /resend|verify|again/i.test(p.delta))).toBe(true)
    }))

  test.each([0, 1])("queue + steer gates MCP on both writes, not replies (write %i flushes first)", (index) =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const { proc, session, turn } = step
      await f.enqueue(attached.id, "queue")
      await f.enqueue(another.id)
      await tick()
      for (const id of [attached.id, another.id]) await f.inbox("delivered", id)
      expect(session.activeTurn).toBe(turn)
      expect(proc.promptCalls).toHaveLength(1)
      expect(step.released()).toBe(false)
      const options = await f.context([
        ...step.messages, human("foreign"), attached, human("machine"), another, human("control"),
      ], [
        { id: initial.id, type: "user" }, { id: attached.id, type: "user" },
        { id: "machine", type: "synthetic" }, { id: another.id, type: "user" }, { id: "control", type: "move" },
      ])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id, another.id])
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      proc.writes.push(...gates.map((gate) => gate.promise))
      const response = Promise.resolve(f.lm.doStream(options))
      await waitFor(() => proc.promptCalls.length >= 2, 500)
      expect(step.released()).toBe(false)
      gates[index].resolve()
      if (index === 0) await waitFor(() => proc.promptCalls.length === 3, 500)
      await tick()
      expect(step.released()).toBe(false)
      expect(session.activeTurn).toBe(turn)
      gates[1 - index].resolve()
      expect(await within(step.relay, 500, "MCP write barrier")).toEqual({ content: [text("real result")], isError: false })
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")], [text("same"), expectedImage], [text("same")]])
      expect(proc.promptCalls.every((p) => p.sessionId === "acp-session-1")).toBe(true)
      const { stream } = await within(response, 500, "reattach")
      expect(proc.cancelCalls).toHaveLength(0)
      expect(proc.notifyCancelCalls).toHaveLength(0)
      expect(f.newSessionCalls).toBe(1)
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
      const reading = collectParts(stream)
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      await tick()
      expect(reading.parts.some((p) => p.type === "finish")).toBe(false)
      if (index) proc.promptCalls[2].reject(new Error("late follow-up failure"))
      ack(proc)
      const parts = await within(reading.finished, 500, "turn completion")
      expectStop(parts)
      expect(parts.some((p) => p.type === "text-delta" && p.delta === "done")).toBe(true)
      if (index) expect(hasStatus(parts, /confirm|failed|resend|not sent/i)).toBe(true)
      expect(proc.promptCalls).toHaveLength(3)
    }))

  test("tool media isn't a human; duplicate continuation can't steal the stream or replay a prompt", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const { proc } = step
      const response = await f.primary(step.messages)
      expect(await within(step.relay, 500, "relay")).toEqual({ content: [text("real result")], isError: false })
      const duplicate = await within(f.primary(step.messages), 500, "duplicate")
      expectStop(await within(readAll(duplicate.stream), 500, "duplicate stop"))
      expect(step.session.activeTurn).toBe(step.turn)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toHaveLength(0)
      ack(proc)
      expectStop(await readAll(response.stream))
    }))

  test("orphan after detached record eviction cannot supersede an owner or swallow a genuinely new user", () =>
    withPluginFixture(async (f) => {
      const { proc, session, messages } = await detached(f)
      await f.bridge.handleSteer(f.sid)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      session.detachedStops = undefined // equivalent to eviction at the bounded retention limit
      const active = await f.primary([human("owner")])
      const owner = session.activeTurn
      const orphan = await within(f.primary(messages), 500, "orphan")
      expectStop(await within(readAll(orphan.stream), 500, "orphan stop"))
      expect(session.activeTurn).toBe(owner)
      expect(proc.promptCalls).toHaveLength(2)
      ack(proc)
      await readAll(active.stream)
      const next = await f.primary([...messages, human("new human")])
      expect(proc.promptCalls[2].blocks).toEqual([text("new human")])
      ack(proc)
      expectStop(await readAll(next.stream))
    }))

  test.each(["abort", "write failure"])("%s while flushing releases MCP as error; late reply cannot retry", (mode) =>
    withPluginFixture(async (f) => {
      const { proc, messages, relay, session } = await detached(f)
      const gate = Promise.withResolvers<void>()
      const abort = new AbortController()
      proc.writes.push(gate.promise)
      await f.enqueue(another.id)
      await f.inbox("delivered", another.id)
      const response = f.primary([...messages, another], abort.signal).then(({ stream }) => readAll(stream))
      await waitFor(() => proc.promptCalls.length === 2, 500)
      const settlement = session.settlingPrompt
      expect(settlement).toBeInstanceOf(Promise)
      if (mode === "abort") abort.abort()
      else gate.reject(new Error("write failed"))
      expect(await within(relay, 500, "failed relay")).toMatchObject({ isError: true })
      if (mode === "write failure") expect(proc.isClosed).toBe(true)
      gate.resolve()
      ack(proc)
      await within(settlement, 500, "write and reply settlement")
      const parts = await within(response, 500, "failure cleanup")
      expect(parts.filter((p) => p.type === "error" || p.type === "finish")).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(session.settlingPrompt).toBeUndefined()
    }))
})

describe("explicit bridge steering", () => {
  test("drafts and failed admission have no pre-commit cancellation hook", () =>
    withPluginFixture(async (f) => {
      expect(f.regs.some((r) => r.name === "prompt")).toBe(false)
    }))

  test("steer yields the active ACP turn cleanly, cancels agy, and the follow-up waits for settlement", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open()
      const proc = f.procs[0]
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)

      // Slow cancel: stream closure must not wait for it.
      const cancelGate = Promise.withResolvers<boolean>()
      proc.cancelHandler = () => cancelGate.promise

      // Open a reasoning block and a pending Code Mode MCP call.
      proc.send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
      // Enter synchronously so steer always lands before the pending batch's flush timer.
      const signal = fakeAbortSignal()
      const relay = (f.bridge as any).handleIncomingMcpCall(f.sid, "execute", { code: "1" }, signal.signal)
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      expect(turn.guard).toBeDefined()
      expect(turn.flushTimer).toBeDefined()

      const firstParts = collectParts(first)
      const cancelling = f.bridge.handleSteer(f.sid)
      await promptly(firstParts.finished)

      // session/cancel was sent synchronously; the turn was relinquished before awaiting it.
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(session.activeTurn).toBeUndefined()
      // A duplicate steer while handleSteer is still awaiting cancel is a no-op.
      await promptly(f.bridge.handleSteer(f.sid))
      expect(proc.cancelCalls).toEqual(["acp-session-1"])

      // Turn cleanup: guard, flush timer, queued calls, and pending MCP calls are resolved isError.
      expect(turn.guard).toBeUndefined()
      expect(turn.flushTimer).toBeUndefined()
      expect(turn.pendingMcpCalls.size).toBe(0)
      expect(turn.dispatchedCallIds.size).toBe(0)
      expect(signal.stats).toEqual({ added: 1, removed: 1 })
      expect(await relay).toEqual({
        content: [{ type: "text", text: "Steered by new prompt" }],
        isError: true,
      })

      // The superseded stream closes cleanly with a steered stop finish and no error chunk.
      const doneParts = await firstParts.finished
      expect(doneParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(doneParts.filter((p) => p.type === "finish")).toHaveLength(1)
      const reasoningStart = doneParts.find((p) => p.type === "reasoning-start")
      expect(reasoningStart).toBeDefined()
      expect(doneParts.find((p) => p.type === "reasoning-end")).toMatchObject({
        type: "reasoning-end",
        id: reasoningStart!.id,
      })
      expect(doneParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })

      // The in-flight prompt's settling barrier stays installed while the cancelled
      // agy prompt is unsettled: a follow-up waits instead of dispatching early.
      expect(session.settlingPrompt).toBeDefined()
      const followUp = f.open({ text: "next prompt" })
      await new Promise((r) => setTimeout(r, 30))
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.bridge.getState(f.sid)).toMatchObject({ busy: false, connected: true })

      // Cancel settling alone must NOT release the settlingPrompt barrier: the
      // follow-up remains blocked until the cancelled agy prompt settles.
      cancelGate.resolve(true)
      await cancelling
      await tick()
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)

      // Prompt settlement releases the barrier and the follow-up runs on the same warm session.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const { stream: second } = await promptly(followUp)
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")
      expect(f.newSessionCalls).toBe(1)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second" } })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const secondParts = await readAll(second)
      expect(secondParts.some((p) => p.type === "error")).toBe(false)
      expect(secondParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(secondParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
      expect(secondParts.filter((p) => p.type === "text-delta").map((p: any) => p.delta)).toEqual(["second"])
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid)).toMatchObject({ busy: false, connected: true, lastError: null })
    }))

  test("rapid duplicate handleSteer calls are idempotent and close the stream once", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      const cancelGate = Promise.withResolvers<boolean>()
      proc.cancelHandler = () => cancelGate.promise
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } })
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const collected = collectParts(stream)

      const direct = [f.bridge.handleSteer(f.sid), f.bridge.handleSteer(f.sid)]
      await promptly(collected.finished)

      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      // Still settling: further steers are no-ops.
      await promptly(f.bridge.handleSteer(f.sid))
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(turn.pendingMcpCalls.size).toBe(0)

      const parts = await collected.finished
      expect(parts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(parts.filter((p) => p.type === "finish")).toHaveLength(1)
      const textStart = parts.find((p) => p.type === "text-start")
      expect(parts.find((p) => p.type === "text-end")).toMatchObject({ id: textStart!.id })
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })

      // Settling the cancelled prompt must not append a second finish or an error.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      cancelGate.resolve(true)
      await promptly(Promise.all(direct))
      await tick()
      await tick()
      expect(parts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(parts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
    }))

  test("steer during a detached OpenCode tool roundtrip installs a settling barrier and releases the relay", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn

      const relay = proc.wire.execute()
      const firstParts = await readAll(stream)
      expect(firstParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "tool-calls" },
      })
      expect(turn.controller).toBeUndefined()
      expect(turn.dispatchedCallIds.size).toBe(1)

      // agy's prompt settles while OpenCode is still round-tripping the relayed call.
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      await tick()
      expect(session.settlingPrompt).toBeUndefined()
      expect(session.activeTurn).toBe(turn)

      const cancelGate = Promise.withResolvers<boolean>()
      proc.cancelHandler = () => cancelGate.promise
      const cancelling = f.bridge.handleSteer(f.sid)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(session.activeTurn).toBeUndefined()
      expect(session.settlingPrompt).toBeInstanceOf(Promise)
      const barrier = session.settlingPrompt
      expect(await relay).toEqual({
        content: [{ type: "text", text: "Steered by new prompt" }],
        isError: true,
      })

      // No in-flight agy prompt owns the barrier, so steer installed one: the
      // follow-up waits until cancel settles.
      const followUp = f.open({ text: "next" })
      await new Promise((r) => setTimeout(r, 30))
      expect(proc.promptCalls).toHaveLength(1)
      cancelGate.resolve(true)
      await cancelling
      const { stream: second } = await promptly(followUp)
      expect(proc.promptCalls).toHaveLength(2)
      expect(session.settlingPrompt).not.toBe(barrier)

      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const secondParts = await readAll(second)
      expect(secondParts.some((p) => p.type === "error")).toBe(false)
      expect(secondParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("non-steer deliveries and idle/no-op steering", () => {
  test("queue and runtime non-steer deliveries do not interrupt or finish an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const collected = collectParts(stream)

      await f.enqueue("queued", "queue")
      await f.enqueue("invalid", "send")
      await tick()

      expect(proc.cancelCalls).toEqual([])
      expect(session.activeTurn).toBe(turn)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      expect(collected.parts.some((p) => p.type === "finish")).toBe(false)
      expect(f.procs).toHaveLength(1)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } })
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const parts = await promptly(collected.finished)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
      expect(parts.filter((p) => p.type === "text-delta").map((p: any) => p.delta)).toEqual(["answer"])
      expect(f.bridge.getState(f.sid).busy).toBe(false)
    }))

  test("steer on idle, unknown, or non-ACP sessions is a no-op and never creates a session", () =>
    withPluginFixture(async (f) => {
      // Non-ACP / unknown session: neither the event nor handleSteer touches the session map.
      expect(f.bridge.hasActiveTurn("ses-other")).toBe(false)
      expect(f.bridge.hasSession("ses-other")).toBe(false)
      await f.enqueue("other", "steer", "user", "ses-other")
      await f.bridge.handleSteer("ses-other")
      expect(f.bridge.hasSession("ses-other")).toBe(false)
      expect(f.procs).toHaveLength(0)

      // Idle ACP session (warm, no active turn).
      f.bridge.updateContextSnapshot(f.sid, hostSnapshot)
      await f.bridge.warmSession(f.sid)
      await waitFor(() => f.bridge.getState(f.sid).connected)
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      expect(session.activeTurn).toBeUndefined()
      await f.enqueue("idle")
      await f.bridge.handleSteer(f.sid)
      expect(proc.cancelCalls).toEqual([])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(f.bridge.getState(f.sid)).toMatchObject({ busy: false, connected: true })
      expect(f.procs).toHaveLength(1)
      expect(f.newSessionCalls).toBe(1)
      expect(session.acpSessionId).toBe("acp-session-1")
    }))
})

describe("superseded turn cleanup", () => {
  test("doStream superseding an active turn closes its stream cleanly without a provider error", () =>
    withPluginFixture(async (f) => {
      const { stream: oldStream } = await f.open({ text: "first" })
      const proc = f.procs[0]
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } })
      const oldCollected = collectParts(oldStream)

      const next = f.open({ text: "second" })
      const oldParts = await promptly(oldCollected.finished)
      expect(oldParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(oldParts.filter((p) => p.type === "finish")).toHaveLength(1)
      const textStart = oldParts.find((p) => p.type === "text-start")
      expect(textStart).toBeDefined()
      expect(oldParts.find((p) => p.type === "text-end")).toMatchObject({ id: textStart!.id })
      expect(oldParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
      })
      expect(JSON.stringify(oldParts)).not.toContain("Superseded by new prompt")
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)

      // The new turn waits for the superseded prompt to settle, then reuses the warm session.
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const { stream: nextStream } = await promptly(next)
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")

      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const nextParts = await readAll(nextStream)
      expect(nextParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(nextParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))

  test("direct handleInterrupt('Superseded by new prompt') uses the clean superseded yield path", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      proc.send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
      const collected = collectParts(stream)

      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
      const parts = await promptly(collected.finished)
      expect(parts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(parts.filter((p) => p.type === "finish")).toHaveLength(1)
      const reasoningStart = parts.find((p) => p.type === "reasoning-start")
      expect(reasoningStart).toBeDefined()
      expect(parts.find((p) => p.type === "reasoning-end")).toMatchObject({ id: reasoningStart!.id })
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
      })
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
    }))

  test("user abort via abortSignal keeps the existing Aborted error-chunk semantics", () =>
    withPluginFixture(async (f) => {
      const abort = new AbortController()
      const { stream } = await f.open({ abortSignal: abort.signal })
      const proc = f.procs[0]
      const collected = collectParts(stream)

      abort.abort()
      const parts = await promptly(collected.finished)
      const errors = parts.filter((p) => p.type === "error")
      expect(errors).toHaveLength(1)
      expect((errors[0] as any).error).toBeInstanceOf(Error)
      expect((errors[0] as any).error.message).toBe("Aborted")
      expect(parts.some((p) => p.type === "finish")).toBe(false)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    }))

  test.each(["Aborted", "Stream cancelled", "Interrupted by user", "Session execution failed", "Cancelled"] as const)(
    "handleInterrupt(%s) keeps its plain error-chunk semantics",
    (reason) =>
      withPluginFixture(async (f) => {
        const { stream } = await f.open()
        const proc = f.procs[0]
        const collected = collectParts(stream)

        await promptly(f.bridge.handleInterrupt(f.sid, reason))
        const parts = await promptly(collected.finished)
        const errors = parts.filter((p) => p.type === "error")
        expect(errors).toHaveLength(1)
        expect((errors[0] as any).error).toBeInstanceOf(Error)
        expect((errors[0] as any).error.message).toBe(reason)
        expect(parts.some((p) => p.type === "finish")).toBe(false)
        expect(proc.cancelCalls).toEqual(["acp-session-1"])
        expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      }),
  )

  test("genuine upstream prompt rejections still surface as error chunks", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      const collected = collectParts(stream)

      proc.promptCalls[0].reject(new Error("upstream prompt failed"))
      const parts = await promptly(collected.finished)
      const errors = parts.filter((p) => p.type === "error")
      expect(errors).toHaveLength(1)
      expect((errors[0] as any).error.message).toBe(PROMPT_FAILED)
      expect(parts.some((p) => p.type === "finish")).toBe(false)
      expect(f.bridge.getState(f.sid)).toMatchObject({ busy: false, lastError: PROMPT_FAILED })
    }))

  test("upstream quota rejection still halts the turn with the existing clean quota_cooldown stop", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]

      proc.promptCalls[0].reject(
        new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
      )
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      // The proc/session survive for a healthy pool (existing quota semantics).
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")
    }))
})

describe("setup supersession and concurrent steers", () => {
  test("setup supersession returns a clean superseded stop stream instead of rejecting", () =>
    withPluginFixture(async (f) => {
      f.bridge.updateContextSnapshot(f.sid, hostSnapshot)
      await f.bridge.warmSession(f.sid)
      await waitFor(() => f.bridge.getState(f.sid).connected)
      const proc = f.procs[0]
      const gate = Promise.withResolvers<void>()
      let firstModelEntered = false
      proc.wire.on("session/set_config_option", async (params) => {
        if (!firstModelEntered && params.configId === "model" && params.value === "gemini-4-neon") {
          firstModelEntered = true
          await gate.promise
        }
      })

      const stale = f.open({ text: "stale prompt" })
      await waitFor(() => firstModelEntered)
      // A newer prompt supersedes the in-flight setup before any await.
      const winner = f.open({ text: "winner prompt" })

      const staleStream = await promptly(stale)
      const staleParts = await promptly(readAll(staleStream.stream))
      expect(staleParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(staleParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(staleParts.find((p) => p.type === "stream-start")).toBeDefined()
      expect(staleParts.some((p) => p.type === "text-delta")).toBe(false)
      expect(staleParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
        providerMetadata: { "antigravity-acp": { localStatus: true } },
      })

      gate.resolve()
      const { stream } = await promptly(winner)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.promptCalls[0].sessionId).toBe("acp-session-1")
      expect(f.newSessionCalls).toBe(1)
      expect(JSON.stringify(proc.promptCalls[0].blocks)).toContain("winner prompt")
      expect(JSON.stringify(proc.promptCalls[0].blocks)).not.toContain("stale prompt")
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const winnerParts = await readAll(stream)
      expect(winnerParts.some((p) => p.type === "error")).toBe(false)
      expect(winnerParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }, { initialModel: "claude-opus-5-5" }))

  test("A then concurrent B and C: C wins and A/B both close cleanly with superseded", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const cancelGate = Promise.withResolvers<boolean>()
      proc.cancelHandler = () => cancelGate.promise
      const partsA = collectParts(streamA)

      // B starts and yields A; its cancellation await is still pending.
      const bPromise = f.open({ text: "B" })
      await promptly(partsA.finished)
      expect(session.activeTurn).toBeUndefined()
      expect(proc.cancelCalls).toEqual(["acp-session-1"])

      // C arrives while B awaits A's cancel: C supersedes B's setup.
      const cPromise = f.open({ text: "C" })

      // B resolves to a clean superseded stop stream and never dispatches.
      const b = await promptly(bPromise)
      const bParts = await promptly(readAll(b.stream))
      expect(bParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(bParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(bParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
        providerMetadata: { "antigravity-acp": { localStatus: true } },
      })
      expect(proc.promptCalls).toHaveLength(1)

      const aParts = await partsA.finished
      expect(aParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(aParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
      })

      // C remains blocked on A's unsettled prompt even after cancel settles.
      cancelGate.resolve(true)
      await tick()
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)

      // Settling A lets only C dispatch on the warm session.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const c = await promptly(cPromise)
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")
      expect(f.newSessionCalls).toBe(1)
      expect(JSON.stringify(proc.promptCalls[1].blocks)).toContain("C")
      expect(JSON.stringify(proc.promptCalls[1].blocks)).not.toContain("B")
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const cParts = await readAll(c.stream)
      expect(cParts.some((p) => p.type === "error")).toBe(false)
      expect(cParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("steered detached tool continuation", () => {
  test("outstanding tool result consumes the clean steered terminal stream without replaying the cancelled prompt", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "run it" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const relay = proc.wire.execute()
      const firstParts = await readAll(first)
      const toolCall = firstParts.find((p) => p.type === "tool-call")
      expect(toolCall).toBeDefined()
      expect(turn.controller).toBeUndefined()
      expect(turn.dispatchedCallIds.size).toBe(1)

      // Steer while agy's prompt is still unsettled.
      await promptly(f.bridge.handleSteer(f.sid))
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(session.detachedStops).toBeDefined()
      expect((session.detachedStops[0].callIds as Set<string>).has(toolCall!.toolCallId)).toBe(true)
      expect(await relay).toEqual({
        content: [{ type: "text", text: "Steered by new prompt" }],
        isError: true,
      })
      expect(session.stopSetup).toBeUndefined()

      // The tool result arrives BEFORE the steered user prompt: it gets the clean
      // terminal stream and must not dispatch another ACP prompt.
      const continuation = await promptly(
        f.open({ toolCallId: toolCall!.toolCallId, text: "steered user prompt" }),
      )
      expect(session.stopSetup).toBeUndefined()
      const contParts = await readAll(continuation.stream)
      expect(contParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(contParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.detachedStops).toBeUndefined()

      // The subsequent steered user prompt dispatches normally after settlement.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const next = await promptly(f.open({ text: "steered user prompt" }))
      expect(proc.promptCalls).toHaveLength(2)
      expect(JSON.stringify(proc.promptCalls[1].blocks)).toContain("steered user prompt")
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const nextParts = await readAll(next.stream)
      expect(nextParts.some((p) => p.type === "error")).toBe(false)
      expect(nextParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("pending permissions on steer", () => {
  const permissionRequest: AcpPermissionRequestParams = {
    sessionId: "acp-session-1",
    toolCall: { toolCallId: "tc-permission", name: "run_command", title: "Run command" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  }

  test("a pending interactive permission assertion resolves cancelled when steered", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      const approvalGate = Promise.withResolvers<void>()
      let assertCalls = 0
      f.setPermissionAssert(() => {
        assertCalls++
        return Effect.promise(() => approvalGate.promise)
      })
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn

      const pending = proc.permission(permissionRequest)
      await waitFor(() => assertCalls === 1)
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(1)

      await promptly(f.bridge.handleSteer(f.sid))
      const outcome = await promptly(pending)
      expect(outcome).toEqual({ outcome: "cancelled" })
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(0)

      // Even if the underlying assertion later resolves, the request stays cancelled.
      approvalGate.resolve()
      await tick()
      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    }))

  test("late permission requests after steer are cancelled even in auto mode or for mcp_oc tools", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      const { stream } = await f.open()
      const proc = f.procs[0]
      await promptly(f.bridge.handleSteer(f.sid))
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)

      let assertions = 0
      f.setPermissionAssert(() => { assertions++; return Effect.void })
      for (const toolCall of [
        { toolCallId: "tc-mcp-oc", name: "mcp_oc_execute" },
        { toolCallId: "tc-native", name: "run_command" },
      ]) {
        const params = { sessionId: "acp-session-1", toolCall, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] }
        expect(await promptly(proc.permission(params))).toEqual({ outcome: "cancelled" })
        // The wire cancels before invoking the bridge when no live RPC remains.
        expect(await promptly(proc.bridgePermission(params))).toEqual({ outcome: "cancelled" })
      }
      expect(assertions).toBe(0)

      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await readAll(stream)
    }))
})

describe("late upstream API failures racing with steer", () => {
  test("late 429 prompt rejection trips the pool breaker before releasing settlement", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)

      const followUp = f.open({ text: "follow-up" })
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.settlingPrompt).toBeDefined()

      proc.promptCalls[0].reject(
        new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
      )
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.some((p) => p.type === "error")).toBe(false)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(JSON.stringify(blockedParts)).toContain("cooldown active")
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.isClosed).toBe(false)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      expect(session.settlingPrompt).toBeUndefined()

      // An unrelated model pool proceeds on the same warm session.
      const other = await promptly(f.open({ text: "other pool", model: "claude-opus-5-5" }))
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const otherParts = await readAll(other.stream)
      expect(otherParts.some((p) => p.type === "error")).toBe(false)
      expect(otherParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))

  test("late 429 agent_message_chunk trips the pool breaker before releasing settlement", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)

      const followUp = f.open({ text: "follow-up" })
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)

      proc.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached" },
      })
      // Breaker tripped while the cancelled prompt still owns the barrier.
      expect(session.settlingPrompt).toBeDefined()
      expect(session.settlingOwner?.turn.abortedOnApiError).toBe(true)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())

      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(JSON.stringify(blockedParts)).toContain("cooldown active")
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.settlingPrompt).toBeUndefined()

      // An unrelated model pool proceeds.
      const other = await promptly(f.open({ text: "other pool", model: "claude-opus-5-5" }))
      expect(proc.promptCalls).toHaveLength(2)
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const otherParts = await readAll(other.stream)
      expect(otherParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))

  test("late 403 agent_message_chunk tears down the proc and blocks every pool", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      expect(session.settlingOwner?.proc).toBe(proc)
      expect(f.store.get(`antigravity-acp:session:${f.sid}`)).toMatchObject({ profile: "opencode-harness-v1", id: "acp-session-1" })

      proc.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "API error (attempt 1): PERMISSION_DENIED (code 403)" },
      })
      await tick()
      expect(session.settlingPrompt).toBeUndefined()
      expect(session.settlingOwner).toBeUndefined()
      expect(proc.isClosed).toBe(true)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)

      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const gemini = await promptly(f.open({ text: "gemini", model: "gemini-4-neon" }))
      const geminiParts = await readAll(gemini.stream)
      expect(geminiParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.procs).toHaveLength(1)
    }))
})

describe("steered first prompt preamble persistence", () => {
  test("preamble delivery marker is persisted when a steered first prompt resolves cleanly", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-preamble-"))
    const file = path.join(dir, "preamble.md")
    fs.writeFileSync(file, "STEERING_PRELUDE")
    process.env.ANTIGRAVITY_ACP_PREAMBLE = "on"
    process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = file
    try {
      await withPluginFixture(async (f) => {
        const { stream } = await f.open({ text: "first" })
        const proc = f.procs[0]
        expect(JSON.stringify(proc.promptCalls[0].blocks)).toContain("STEERING_PRELUDE")
        const key = `antigravity-acp:preamble:${f.sid}`
        expect(f.store.has(key)).toBe(false)

        await promptly(f.bridge.handleSteer(f.sid))
        await tick()
        // Steering alone does not persist the marker while the prompt is unsettled.
        expect(f.store.has(key)).toBe(false)

        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
        await waitFor(() => f.store.get(key) === "acp-session-1")
        const parts = await readAll(stream)
        expect(parts.some((p) => p.type === "error")).toBe(false)
        expect(parts.at(-1)).toMatchObject({
          type: "finish",
          finishReason: { unified: "stop", raw: "steered" },
        })
      })
    } finally {
      delete process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("retained detached stop entries", () => {
  test("detached tool result arriving during B's setup consumes A's steered stream and leaves B undisturbed", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turnA = session.activeTurn
      const relay = proc.wire.execute()
      const partsA = await readAll(streamA)
      const toolCall = partsA.find((p) => p.type === "tool-call")
      expect(toolCall).toBeDefined()
      expect(turnA.controller).toBeUndefined()

      // Steer A while detached; its cancelled prompt is unsettled for now.
      await promptly(f.bridge.handleSteer(f.sid))
      expect(session.detachedStops).toBeDefined()
      expect(proc.promptCalls).toHaveLength(1)
      expect(await relay).toMatchObject({ isError: true })

      // Release A's cancelled prompt so B can proceed into its setup.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()

      // Gate B's setup at the model config RPC (different model forces a switch).
      const bGate = Promise.withResolvers<void>()
      let bSetModelEntered = false
      proc.wire.on("session/set_config_option", async (params) => {
        if (!bSetModelEntered && params.configId === "model" && params.value === "claude-opus-5-5") {
          bSetModelEntered = true
          await bGate.promise
        }
      })
      const bPromise = f.open({ text: "B prompt", model: "claude-opus-5-5" })
      await waitFor(() => bSetModelEntered)
      expect(session.activeTurn).toBeUndefined()
      const bStopSetup = session.stopSetup
      expect(typeof bStopSetup).toBe("function")
      // B's unmatched prompt must NOT have cleared A's detachedStops record.
      expect(session.detachedStops).toBeDefined()

      // A's late tool result arrives while B is still in setup: it consumes A's
      // clean steered terminal stream and does not disturb B's setup ownership.
      const continuation = await promptly(
        f.open({ toolCallId: toolCall!.toolCallId, text: "late A result" }),
      )
      const contParts = await readAll(continuation.stream)
      expect(contParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(contParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })
      expect(session.detachedStops).toBeUndefined()
      expect(session.stopSetup).toBe(bStopSetup)
      expect(session.activeTurn).toBeUndefined()
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])

      // B resumes setup and dispatches normally.
      bGate.resolve()
      const b = await promptly(bPromise)
      expect(proc.promptCalls).toHaveLength(2)
      expect(JSON.stringify(proc.promptCalls[1].blocks)).toContain("B prompt")
      expect(session.activeTurn).toBeDefined()
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const bParts = await readAll(b.stream)
      expect(bParts.some((p) => p.type === "error")).toBe(false)
      expect(bParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))

  test("detached tool result arriving after B has dispatched consumes A's steered stream and leaves B active", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const relay = proc.wire.execute()
      const partsA = await readAll(streamA)
      const toolCall = partsA.find((p) => p.type === "tool-call")
      expect(toolCall).toBeDefined()

      await promptly(f.bridge.handleSteer(f.sid))
      expect(session.detachedStops).toBeDefined()

      expect(await relay).toMatchObject({ isError: true })
      // B starts before A's prompt settles: its unmatched prompt retains detachedStops.
      const bOpen = f.open({ text: "B prompt" })
      await tick()
      expect(session.detachedStops).toBeDefined()
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const b = await promptly(bOpen)
      expect(proc.promptCalls).toHaveLength(2)
      expect(session.detachedStops).toBeDefined()
      const turnB = session.activeTurn
      expect(turnB).toBeDefined()
      const collectedB = collectParts(b.stream)

      // A's late tool result matches the retained detachedStops record while B is active.
      const continuation = await promptly(
        f.open({ toolCallId: toolCall!.toolCallId, text: "late A result" }),
      )
      const contParts = await readAll(continuation.stream)
      expect(contParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })
      expect(session.detachedStops).toBeUndefined()
      expect(session.activeTurn).toBe(turnB)
      expect(turnB.controller).toBeDefined()
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])

      // B remains active and finishes cleanly.
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B answer" } })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const bParts = await promptly(collectedB.finished)
      expect(bParts.some((p) => p.type === "error")).toBe(false)
      expect(bParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
      expect(bParts.filter((p) => p.type === "text-delta").map((p: any) => p.delta)).toEqual(["B answer"])
    }))
})

describe("permission interruption and promptSettled guards", () => {
  const permissionRequest: AcpPermissionRequestParams = {
    sessionId: "acp-session-1",
    toolCall: { toolCallId: "tc-permission", name: "run_command", title: "Run command" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  }

  test("pending interactive permission assertion is interrupted and resolves cancelled when steered", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      let interrupted = false
      f.setPermissionAssert(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))),
      )
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn

      const pending = proc.permission(permissionRequest)
      await waitFor(() => (turn.pendingPermissionCancels?.size ?? 0) === 1)
      await promptly(f.bridge.handleSteer(f.sid))

      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      await waitFor(() => interrupted)
      expect(interrupted).toBe(true)
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(0)
      const parts = await readAll(stream)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    }))

  test("ordinary prompt rejection cancels pending interactive permission assertions", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      let interrupted = false
      f.setPermissionAssert(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))),
      )
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn

      const pending = proc.permission(permissionRequest)
      await waitFor(() => (turn.pendingPermissionCancels?.size ?? 0) === 1)
      proc.promptCalls[0].reject(new Error("upstream prompt failed"))

      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      await waitFor(() => interrupted)
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(0)
      const parts = await readAll(stream)
      const errors = parts.filter((p) => p.type === "error")
      expect(errors).toHaveLength(1)
      expect((errors[0] as any).error.message).toBe(PROMPT_FAILED)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
    }))

  test("parked prompt settlement cancels pending interactive permission assertions", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      let interrupted = false
      f.setPermissionAssert(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))),
      )
      const { proc, session, turn } = await parkPrimary(f)
      expect(turn.controller).toBeUndefined()

      const pending = proc.permission(permissionRequest)
      await waitFor(() => (turn.pendingPermissionCancels?.size ?? 0) === 1)
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })

      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      await waitFor(() => interrupted)
      await waitFor(() => turn.promptSettled)
      expect(interrupted).toBe(true)
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(0)
      expect(session.activeTurn).toBe(turn)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
    }))

  test("late permission approval cannot return selected once promptSettled is true", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      const approvalGate = Promise.withResolvers<void>()
      let assertCalls = 0
      f.setPermissionAssert(() => {
        assertCalls++
        return Effect.promise(() => approvalGate.promise)
      })
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const pending = proc.permission(permissionRequest)
      await waitFor(() => assertCalls === 1)

      // Simulate prompt settlement racing ahead of the approval resolution
      // without cancelling: the post-await recheck must still refuse selected.
      turn.promptSettled = true
      approvalGate.resolve()
      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      await waitFor(() => (turn.pendingPermissionCancels?.size ?? 0) === 0)

      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const parts = await readAll(stream)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("final stdout API failures and structured breaker errors", () => {
  test("late 403 prompt rejection after steer tears down the proc and trips the global breaker", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      const followUp = f.open({ text: "follow-up" })
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.settlingPrompt).toBeDefined()

      proc.promptCalls[0].reject(new Error("API error (attempt 1): PERMISSION_DENIED (code 403)"))
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.isClosed).toBe(true)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      await tick()
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)
      expect(proc.promptCalls).toHaveLength(1)

      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
    }))

  test("structured quota rejection with a generic message trips the pool breaker on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const err = Object.assign(new Error("Request failed"), { acpData: { status: "RESOURCE_EXHAUSTED" } })
      proc.promptCalls[0].reject(err)
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")
      expect(proc.isClosed).toBe(false)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
    }))

  test("structured permission-denied rejection with a generic message trips the global breaker on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const err = Object.assign(new Error("Request failed"), { acpData: { status: "PERMISSION_DENIED" } })
      proc.promptCalls[0].reject(err)
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "api_error_halted" },
      })
      expect(proc.isClosed).toBe(true)
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      await tick()
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)
    }))

  test("late structured quota rejection after steer trips the pool breaker before releasing settlement", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      const followUp = f.open({ text: "follow-up" })
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)

      const err = Object.assign(new Error("Request failed"), { acpData: { status: "RESOURCE_EXHAUSTED" } })
      proc.promptCalls[0].reject(err)
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.some((p) => p.type === "error")).toBe(false)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")

      // Unrelated pool proceeds on the same warm session.
      const other = await promptly(f.open({ text: "other", model: "claude-opus-5-5" }))
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const otherParts = await readAll(other.stream)
      expect(otherParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))

  test("late structured permission-denied rejection after steer trips the global breaker", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      const followUp = f.open({ text: "follow-up" })
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)

      const err = Object.assign(new Error("Request failed"), { acpData: { status: "PERMISSION_DENIED" } })
      proc.promptCalls[0].reject(err)
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.isClosed).toBe(true)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      await tick()
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)

      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
    }))

  test("final stdout 429 agent_message_chunk while proc.isClosed still trips the pool breaker", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      expect(session.settlingOwner?.proc).toBe(proc)

      // Stdout is closed, but the owner is still current until onExit runs.
      proc.isClosed = true
      proc.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached" },
      })
      expect(session.settlingOwner?.turn.abortedOnApiError).toBe(true)
      expect(proc.notifyCancelCalls).toEqual([])
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())

      const followUp = f.open({ text: "follow-up" })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.promptCalls).toHaveLength(1)
    }))

  test("final 429 prompt rejection while proc.isClosed still trips the pool breaker", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      const followUp = f.open({ text: "follow-up" })
      await new Promise((r) => setTimeout(r, 20))
      expect(proc.promptCalls).toHaveLength(1)

      proc.isClosed = true
      proc.promptCalls[0].reject(
        new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
      )
      const blocked = await promptly(followUp)
      const blockedParts = await readAll(blocked.stream)
      expect(blockedParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.notifyCancelCalls).toEqual([])
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
    }))
})

describe("late pool-quota rejection with preamble", () => {
  test("late 429 rejection on a steered first prompt preserves the preamble for a healthy-pool follow-up", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-steer-preamble-"))
    const file = path.join(dir, "preamble.md")
    fs.writeFileSync(file, "KEEP_PRELUDE")
    process.env.ANTIGRAVITY_ACP_PREAMBLE = "on"
    process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE = file
    try {
      await withPluginFixture(async (f) => {
        const { stream: first } = await f.open({ text: "first" })
        const proc = f.procs[0]
        expect(JSON.stringify(proc.promptCalls[0].blocks)).toContain("KEEP_PRELUDE")
        const session = (f.bridge as any).sessions.get(f.sid)
        const partsA = collectParts(first)
        await promptly(f.bridge.handleSteer(f.sid))
        await promptly(partsA.finished)
        expect(f.store.has(`antigravity-acp:preamble:${f.sid}`)).toBe(false)
        expect(session.pendingPreambleSessionId).toBeUndefined()

        // First prompt rejects late with a 429 quota error; the live session survives.
        proc.promptCalls[0].reject(
          new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
        )
        await waitFor(() => session.pendingPreambleSessionId === "acp-session-1")
        expect(session.settlingPrompt).toBeUndefined()
        expect(proc.isClosed).toBe(false)

        // Healthy-pool follow-up on the same session still carries the preamble.
        const next = await promptly(f.open({ text: "healthy", model: "claude-opus-5-5" }))
        expect(f.procs).toHaveLength(1)
        expect(proc.promptCalls).toHaveLength(2)
        expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")
        const blocks = JSON.stringify(proc.promptCalls[1].blocks)
        expect(blocks).toContain("KEEP_PRELUDE")
        expect(blocks).toContain("healthy")
        expect(session.pendingPreambleSessionId).toBeUndefined()
        proc.promptCalls[1].resolve({ stopReason: "end_turn" })
        const nextParts = await readAll(next.stream)
        expect(nextParts.some((p) => p.type === "error")).toBe(false)
        expect(nextParts.at(-1)).toMatchObject({
          type: "finish",
          finishReason: { unified: "stop", raw: "end_turn" },
        })
        await waitFor(() => f.store.get(`antigravity-acp:preamble:${f.sid}`) === "acp-session-1")
      })
    } finally {
      delete process.env.ANTIGRAVITY_ACP_PREAMBLE_FILE
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("multiple detached terminal records", () => {
  test("two detached turns steered back-to-back keep separate records and late results do not disturb active C", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const relayA = proc.wire.execute("A")
      const partsA = await readAll(streamA)
      const callA = partsA.find((p) => p.type === "tool-call")
      expect(callA).toBeDefined()

      await promptly(f.bridge.handleSteer(f.sid))
      expect(session.detachedStops).toHaveLength(1)
      expect(session.detachedStops[0].callIds.has(callA!.toolCallId)).toBe(true)
      expect(await relayA).toMatchObject({ isError: true })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()

      // B starts on the warm session, detaches via its own MCP roundtrip, and is steered too.
      const { stream: streamB } = await promptly(f.open({ text: "B" }))
      const turnB = session.activeTurn
      expect(turnB).toBeDefined()
      const relayB = proc.wire.execute("B")
      const partsB = await readAll(streamB)
      const callB = partsB.find((p) => p.type === "tool-call")
      expect(callB).toBeDefined()
      await promptly(f.bridge.handleSteer(f.sid))
      expect(session.detachedStops).toHaveLength(2)
      expect(session.detachedStops[1].callIds.has(callB!.toolCallId)).toBe(true)
      expect(await relayB).toMatchObject({ isError: true })
      proc.promptCalls[1].resolve({ stopReason: "cancelled" })
      await tick()

      // C is active and must remain untouched by A's and B's late tool results.
      const { stream: streamC } = await promptly(f.open({ text: "C" }))
      const turnC = session.activeTurn
      expect(turnC).toBeDefined()
      expect(proc.promptCalls).toHaveLength(3)
      expect(JSON.stringify(proc.promptCalls[2].blocks)).toContain("C")
      const collectedC = collectParts(streamC)
      const cancelsBefore = [...proc.cancelCalls]

      const contA = await promptly(f.open({ toolCallId: callA!.toolCallId, text: "late A result" }))
      expect(session.detachedStops).toHaveLength(1)
      expect(session.detachedStops[0].callIds.has(callB!.toolCallId)).toBe(true)
      const contAParts = await readAll(contA.stream)
      expect(contAParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contAParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })

      const contB = await promptly(f.open({ toolCallId: callB!.toolCallId, text: "late B result" }))
      expect(session.detachedStops).toBeUndefined()
      const contBParts = await readAll(contB.stream)
      expect(contBParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contBParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "steered" },
      })

      expect(session.activeTurn).toBe(turnC)
      expect(turnC.controller).toBeDefined()
      expect(proc.cancelCalls).toEqual(cancelsBefore)
      expect(proc.promptCalls).toHaveLength(3)
      expect(f.newSessionCalls).toBe(1)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "C answer" } })
      proc.promptCalls[2].resolve({ stopReason: "end_turn" })
      const cParts = await promptly(collectedC.finished)
      expect(cParts.some((p) => p.type === "error")).toBe(false)
      expect(cParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
      expect(cParts.filter((p) => p.type === "text-delta").map((p: any) => p.delta)).toEqual(["C answer"])
    }))
})

describe("serialized model mutations across superseding turns", () => {
  test("A Gemini -> B Claude superseded mid-setModel -> C Gemini waits, sets Gemini, and only C dispatches", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A", model: "gemini-4-neon" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const collectedA = collectParts(streamA)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.promptCalls[0].sessionId).toBe("acp-session-1")

      const modelCalls: string[] = []
      const bSetModelGate = Promise.withResolvers<void>()
      let bSetModelEntered = false
      proc.wire.on("session/set_config_option", async (params: any) => {
        if (params?.configId !== "model") return undefined
        modelCalls.push(String(params.value))
        if (params.value === "claude-opus-5-5") {
          bSetModelEntered = true
          await bSetModelGate.promise
        }
        return undefined
      })

      // B (Claude) supersedes active A, then blocks inside proc.setModel("claude").
      const bPromise = f.open({ text: "B", model: "claude-opus-5-5" })
      const aParts = await promptly(collectedA.finished)
      expect(aParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(aParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
      })
      expect(session.activeTurn).toBeUndefined()
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await waitFor(() => bSetModelEntered)
      expect(modelCalls).toHaveLength(1)
      expect(modelCalls[0]).toContain("claude")
      expect(session.pendingModelChange).toBeDefined()
      expect(session.lastModelId).toBeUndefined()

      // C (Gemini) supersedes B's setup while B's setModel RPC is still in flight.
      const cPromise = f.open({ text: "C", model: "gemini-4-neon" })
      const b = await promptly(bPromise)
      const bParts = await readAll(b.stream)
      expect(bParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(bParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
        providerMetadata: { "antigravity-acp": { localStatus: true } },
      })

      // C must wait behind B's still-in-flight setModel before its own mutation.
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      expect(modelCalls).toHaveLength(1)
      expect(session.pendingModelChange).toBeDefined()

      // Let B's setModel finish; C then explicitly sets Gemini and dispatches.
      bSetModelGate.resolve()
      const c = await promptly(cPromise)
      expect(modelCalls).toHaveLength(2)
      expect(modelCalls[1]).toContain("gemini")
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")
      expect(JSON.stringify(proc.promptCalls[1].blocks)).toContain("C")
      expect(JSON.stringify(proc.promptCalls[1].blocks)).not.toContain("B")
      expect(f.procs).toHaveLength(1)
      expect(f.newSessionCalls).toBe(1)
      expect(session.lastModelId).toContain("gemini")
      expect(session.pendingModelChange).toBeUndefined()

      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const cParts = await readAll(c.stream)
      expect(cParts.some((p) => p.type === "error")).toBe(false)
      expect(cParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("breaker severity escalation pool to global", () => {
  test("pool error chunk followed by global PERMISSION_DENIED chunk escalates and never reopens the stream", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const collected = collectParts(stream)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "API error (attempt 1)" } })
      await promptly(collected.finished)
      expect(turn.breakerSeverity).toBe("pool")
      expect(session.activeTurn).toBeUndefined()
      const firstParts = [...collected.parts]
      expect(firstParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(firstParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())

      // Late global chunk arrives while the cancelled prompt still owns settlingOwner.
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PERMISSION_DENIED" } })
      await tick()
      expect(turn.breakerSeverity).toBe("global")
      expect(turn.abortedOnApiError).toBe(true)
      expect(proc.isClosed).toBe(true)
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      await tick()
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)

      // The already-closed stream is never reopened or appended to.
      expect(collected.parts).toHaveLength(firstParts.length)
      expect(collected.parts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(collected.parts.some((p) => p.type === "error")).toBe(false)

      // Global cooldown blocks every pool.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.promptCalls).toHaveLength(1)
    }))

  test("pool error chunk followed by a structured 403 rejection escalates and never reopens the stream", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const collected = collectParts(stream)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "API error (attempt 1)" } })
      await promptly(collected.finished)
      expect(turn.breakerSeverity).toBe("pool")
      expect(session.activeTurn).toBeUndefined()
      const firstParts = [...collected.parts]
      expect(firstParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })

      // Late rejection carries a structured 403 (numeric code only); tripping the
      // pool breaker may not suppress the global escalation.
      const err = Object.assign(new Error("Request failed"), { acpData: { code: 403 } })
      proc.promptCalls[0].reject(err)
      await tick()
      expect(turn.breakerSeverity).toBe("global")
      expect(turn.abortedOnApiError).toBe(true)
      expect(proc.isClosed).toBe(true)
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      await tick()
      expect(f.store.has(`antigravity-acp:session:${f.sid}`)).toBe(false)
      expect(collected.parts).toHaveLength(firstParts.length)
      expect(collected.parts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(collected.parts.some((p) => p.type === "error")).toBe(false)

      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.promptCalls).toHaveLength(1)
    }))
})

describe("detached terminal records on prompt rejection", () => {
  test("detached quota rejection preserves its terminal record without interrupting a newer healthy-pool turn", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A", model: "gemini-4-neon" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turnA = session.activeTurn
      const relay = proc.wire.execute()
      const partsA = await readAll(streamA)
      const callA = partsA.find((p) => p.type === "tool-call")
      expect(callA).toBeDefined()
      expect(turnA.controller).toBeUndefined()

      proc.promptCalls[0].reject(
        new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached"),
      )
      await waitFor(() => Array.isArray(session.detachedStops) && session.detachedStops.length === 1)
      expect(await relay).toMatchObject({ isError: true })
      expect(session.activeTurn).toBeUndefined()
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(session.detachedStops[0].callIds.has(callA!.toolCallId)).toBe(true)
      expect(session.detachedStops[0].parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })

      // Newer healthy-pool turn B dispatches on the same warm session.
      const { stream: streamB } = await promptly(f.open({ text: "B", model: "claude-opus-5-5" }))
      const turnB = session.activeTurn
      expect(turnB).toBeDefined()
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].sessionId).toBe("acp-session-1")
      expect(f.newSessionCalls).toBe(1)
      const collectedB = collectParts(streamB)
      const cancelsBefore = [...proc.cancelCalls]

      // Late tool result for A consumes A's buffered terminal response cleanly.
      const contA = await promptly(f.open({ toolCallId: callA!.toolCallId, text: "late A result" }))
      const contParts = await readAll(contA.stream)
      expect(contParts.some((p) => p.type === "error")).toBe(false)
      expect(contParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })
      expect(session.detachedStops).toBeUndefined()
      expect(session.activeTurn).toBe(turnB)
      expect(turnB.controller).toBeDefined()
      expect(proc.cancelCalls).toEqual(cancelsBefore)
      expect(proc.promptCalls).toHaveLength(2)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B answer" } })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const bParts = await promptly(collectedB.finished)
      expect(bParts.some((p) => p.type === "error")).toBe(false)
      expect(bParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))

  test("detached ordinary prompt rejection preserves its buffered error terminal without interrupting a newer turn", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const relay = proc.wire.execute()
      const partsA = await readAll(streamA)
      const callA = partsA.find((p) => p.type === "tool-call")
      expect(callA).toBeDefined()

      proc.promptCalls[0].reject(new Error("upstream prompt failed"))
      await waitFor(() => Array.isArray(session.detachedStops) && session.detachedStops.length === 1)
      expect(await relay).toMatchObject({ isError: true })
      expect(session.activeTurn).toBeUndefined()
      expect(session.detachedStops[0].callIds.has(callA!.toolCallId)).toBe(true)
      const recorded = session.detachedStops[0].parts
      expect(recorded.some((p: any) => p.type === "error" && p.error?.message === PROMPT_FAILED)).toBe(true)

      // Newer turn B is active on the same session.
      const { stream: streamB } = await promptly(f.open({ text: "B", model: "claude-opus-5-5" }))
      const turnB = session.activeTurn
      expect(turnB).toBeDefined()
      expect(proc.promptCalls).toHaveLength(2)
      const collectedB = collectParts(streamB)

      // Late A tool result returns the buffered error terminal without touching B.
      const contA = await promptly(f.open({ toolCallId: callA!.toolCallId, text: "late A result" }))
      const contParts = await readAll(contA.stream)
      const errors = contParts.filter((p) => p.type === "error")
      expect(errors).toHaveLength(1)
      expect((errors[0] as any).error.message).toBe(PROMPT_FAILED)
      expect(session.detachedStops).toBeUndefined()
      expect(session.activeTurn).toBe(turnB)
      expect(turnB.controller).toBeDefined()
      expect(proc.promptCalls).toHaveLength(2)

      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "B answer" } })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const bParts = await promptly(collectedB.finished)
      expect(bParts.some((p) => p.type === "error")).toBe(false)
      expect(bParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("numeric structured codes and closed-process 403 failures", () => {
  test("numeric-only acpData code 429 trips the pool breaker on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      proc.promptCalls[0].reject(Object.assign(new Error("Request failed"), { acpData: { code: 429 } }))
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "quota_cooldown" },
      })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
    }))

  test("numeric-only acpData code 403 trips the global breaker on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      proc.promptCalls[0].reject(Object.assign(new Error("Request failed"), { acpData: { code: 403 } }))
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "api_error_halted" },
      })
      expect(proc.isClosed).toBe(true)
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())
    }))

  test("final stdout 403 agent_message_chunk while proc.isClosed still trips the global breaker", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turnA = session.activeTurn
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)
      expect(session.settlingOwner?.proc).toBe(proc)

      proc.isClosed = true
      proc.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "API error (attempt 1): PERMISSION_DENIED (code 403)" },
      })
      expect(turnA.breakerSeverity).toBe("global")
      expect(turnA.abortedOnApiError).toBe(true)
      expect(proc.notifyCancelCalls).toEqual([])
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())

      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.promptCalls).toHaveLength(1)
    }))

  test("final 403 prompt rejection while proc.isClosed still trips the global breaker", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turnA = session.activeTurn
      const partsA = collectParts(first)
      await promptly(f.bridge.handleSteer(f.sid))
      await promptly(partsA.finished)

      proc.isClosed = true
      proc.promptCalls[0].reject(new Error("API error (attempt 1): PERMISSION_DENIED (code 403)"))
      await tick()
      expect(turnA.breakerSeverity).toBe("global")
      expect(turnA.abortedOnApiError).toBe(true)
      expect(proc.notifyCancelCalls).toEqual([])
      expect(session.settlingPrompt).toBeUndefined()
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      expect(f.bridge.getState(f.sid).cooldownUntil).toBeGreaterThan(Date.now())

      const claude = await promptly(f.open({ text: "claude", model: "claude-opus-5-5" }))
      const claudeParts = await readAll(claude.stream)
      expect(claudeParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "circuit_open" },
      })
      expect(proc.promptCalls).toHaveLength(1)
    }))
})

describe("permission interruption on interrupt/finalize and detachedStops reset", () => {
  const permissionRequest: AcpPermissionRequestParams = {
    sessionId: "acp-session-1",
    toolCall: { toolCallId: "tc-permission", name: "run_command", title: "Run command" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  }

  test("ordinary handleInterrupt cancels and interrupts a pending interactive permission assertion", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      let interrupted = false
      f.setPermissionAssert(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))),
      )
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const pending = proc.permission(permissionRequest)
      await waitFor(() => (turn.pendingPermissionCancels?.size ?? 0) === 1)

      await promptly(f.bridge.handleInterrupt(f.sid, "Aborted"))
      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      await waitFor(() => interrupted)
      expect(interrupted).toBe(true)
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(0)
      const parts = await readAll(stream)
      const errors = parts.filter((p) => p.type === "error")
      expect(errors).toHaveLength(1)
      expect((errors[0] as any).error.message).toBe("Aborted")
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
    }))

  test("normal attached prompt completion interrupts a pending interactive permission assertion", () =>
    withPluginFixture(async (f) => {
      await f.bridge.setCodeMode(f.sid, false)
      await f.bridge.setMode(f.sid, "default")
      let interrupted = false
      f.setPermissionAssert(() =>
        Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))),
      )
      const { stream } = await f.open()
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      expect(turn.controller).toBeDefined()
      const pending = proc.permission(permissionRequest)
      await waitFor(() => (turn.pendingPermissionCancels?.size ?? 0) === 1)

      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      expect(await promptly(pending)).toEqual({ outcome: "cancelled" })
      await waitFor(() => interrupted)
      expect(interrupted).toBe(true)
      expect(turn.pendingPermissionCancels?.size ?? 0).toBe(0)
      const parts = await readAll(stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
    }))

  test("resetSession and deleteSession clear retained detachedStops", () =>
    withPluginFixture(async (f) => {
      const makeDetached = async (text: string) => {
        const { stream } = await within(f.open({ text }), 500, "fresh session")
        const session = (f.bridge as any).sessions.get(f.sid)
        const proc = f.procs.at(-1)!
        const relay = proc.wire.execute()
        const parts = await readAll(stream)
        const call = parts.find((p) => p.type === "tool-call")
        expect(call).toBeDefined()
        await promptly(f.bridge.handleSteer(f.sid))
        expect(session.detachedStops).toHaveLength(1)
        expect(await relay).toMatchObject({ isError: true })
        return { session, proc }
      }

      const first = await makeDetached("A")
      await f.bridge.resetSession(f.sid)
      expect(first.session.detachedStops).toBeUndefined()
      first.proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()

      const second = await makeDetached("B")
      expect(f.newSessionCalls).toBe(2)
      await f.bridge.deleteSession(f.sid)
      expect(second.session.detachedStops).toBeUndefined()
      expect(f.bridge.hasSession(f.sid)).toBe(false)
      second.proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
    }))
})

describe("harness plugin integration", () => {
  const selectedAgent = {
    agentGet: ({ agentID }: { agentID: string }) =>
      Effect.succeed({ data: { id: agentID, system: `${agentID.toUpperCase()}_AGENT_SYSTEM` } }),
  }

  test.each(["handoff", "parallel notices", "cap", "failure", "early failure", "quota", "abort", "exit",
    "direct C", "direct C before flush", "inbox C", "C then D", "early quota", "B first", "reset", "tool only"] as const)(
    "steer handoff at a parked HTTP tool boundary: %s", mode =>
    withPluginFixture(async f => {
      const options = (rows: Projected[], raw?: Stored[]) => f.context(rows, raw)
      const first = await f.lm.doStream(await options([initial]))
      const proc = f.procs[0]
      const execute = (code: string) => proc.wire.execute(code)
      const parallel = mode === "parallel notices"
      const codes = parallel ? ["one", "two"] : ["one"]
      let returned = 0
      const pending = codes.map(code => execute(code).then(reply => { returned++; return reply }))
      const calls = (await within(readAll(first.stream), 500, "dispatch")).filter(p => p.type === "tool-call")
      expect(calls).toHaveLength(codes.length)
      const rows: Projected[] = [
        initial,
        { role: "assistant", content: calls.map(call => ({
          type: "tool-call", id: call.toolCallId, name: call.toolName, input: JSON.parse(String(call.input)),
          providerMetadata: { [providerID]: { acp: true } },
        })) },
        { role: "tool", content: calls.map(call => ({
          type: "tool-result", id: call.toolCallId, name: call.toolName,
          result: { type: "text", value: JSON.parse(String(call.input)).code },
        })) },
      ]
      const notices = parallel ? [notice("msg_first"), notice("msg_second")] : []
      const raw: Stored[] = [{ id: initial.id, type: "user" }]
      for (const row of parallel ? notices.map(n => n.row) : mode === "tool only" ? [] : [another]) {
        await f.enqueue(row.id!, "steer", parallel ? "synthetic" : "user")
        await f.inbox("delivered", row.id!)
        rows.push(row)
        raw.push(notices.find(n => n.row.id === row.id)?.raw ?? { id: row.id!, type: "user" })
      }
      const abort = new AbortController()
      const flush = Promise.withResolvers<void>()
      if (mode === "early failure" || mode === "early quota" || mode === "direct C before flush") proc.writes.push(flush.promise)
      const continuation = { ...await options(rows, raw), abortSignal: abort.signal }
      if (mode === "tool only") {
        // The peer cannot finish A until it receives this result. Freeze time
        // after arming the test watchdog so a handoff cap cannot release it.
        const result = within(pending[0], 500, "unsteered result")
        jest.useFakeTimers()
        try {
          const resumed = await f.lm.doStream(continuation)
          expect(await result).toEqual({ content: [text("one")], isError: false })
          expect(proc.promptCalls).toHaveLength(1)
          ack(proc)
          expectStop(await readAll(resumed.stream))
        } finally {
          jest.useRealTimers()
        }
        return
      }
      const resumed = await f.lm.doStream(continuation)
      await waitFor(() => proc.promptCalls.length === codes.length + 1, 500)
      await tick()
      expect(returned).toBe(0)
      if (mode === "C then D") {
        const c = human("msg_wait_c", "C one"), d = human("msg_wait_d", "D two")
        await f.enqueue(c.id)
        await tick()
        await f.inbox("delivered", c.id)
        const waitingC = Promise.resolve(f.lm.doStream(await options([...rows, c])))
        await f.enqueue(d.id)
        await f.inbox("delivered", d.id)
        // The newer projection supersedes C's reader, not its unsent user row.
        const waitingD = Promise.resolve(f.lm.doStream(await options([...rows, c, d])))
        expect(proc.promptCalls).toHaveLength(2)
        expect(returned).toBe(0)
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        expect(await within(pending[0], 500, "held result")).toEqual({ content: [text("one")], isError: false })
        expectYield(await readAll(resumed.stream))
        const stale = await within(waitingC, 500, "superseded C reader")
        expect((await readAll(stale.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
        const current = await within(waitingD, 500, "D reader")
        await waitFor(() => proc.promptCalls.length === 4, 500)
        ack(proc)
        expectStop(await readAll(current.stream))
        expect(proc.promptCalls.map(p => p.blocks)).toEqual([
          [text("inspect")], [text("same")], [text("C one")], [text("D two")],
        ])
        expect(returned).toBe(1)
        expect(proc.cancelCalls).toHaveLength(0)
        return
      }
      if (mode === "direct C" || mode === "direct C before flush" || mode === "inbox C") {
        const c = human("msg_after_b", "C follows B")
        const next = async () => f.lm.doStream(await options([...rows, c]))
        if (mode === "inbox C") {
          await f.enqueue(c.id)
          await tick()
        }
        const direct = mode === "inbox C" ? undefined : next()
        await tick()
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        if (mode === "direct C before flush") {
          await tick()
          expect(returned).toBe(0)
          expect(proc.promptCalls).toHaveLength(2)
          flush.resolve()
        }
        expect(await within(pending[0], 500, "genuine tool result")).toEqual({ content: [text("one")], isError: false })
        expectYield(await within(readAll(resumed.stream), 500, "yield B"))
        if (!direct) await f.inbox("delivered", c.id)
        const response = await within(direct ?? next(), 500, "attach C")
        await waitFor(() => proc.promptCalls.length === 3, 500)
        expect(proc.promptCalls.map(p => p.blocks)).toEqual([[text("inspect")], [text("same")], [text("C follows B")]])
        expect(proc.cancelCalls).toHaveLength(0)
        expect(proc.notifyCancelCalls).toHaveLength(0)
        ack(proc)
        expectStop(await readAll(response.stream))
        expect(returned).toBe(1)
        return
      }
      if (mode === "abort") abort.abort()
      else if (mode === "reset") await f.bridge.resetSession(f.sid)
      else if (mode === "exit") proc.exit()
      else if (mode === "quota" || mode === "early quota") proc.promptCalls[0].reject(Object.assign(new Error("quota"), { acpData: { code: 429 } }))
      else if (mode === "failure" || mode === "early failure") {
        proc.promptCalls[0].reject(new Error("upstream failed"))
        if (mode === "early failure") {
          await tick()
          expect(returned).toBe(0)
          flush.resolve()
        }
      }
      else if (mode !== "cap") {
        if (mode === "B first") {
          proc.promptCalls[1].resolve({ stopReason: "end_turn" })
          await tick()
          expect(returned).toBe(0)
        }
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        if (parallel) {
          await tick()
          expect(returned).toBe(0)
          proc.promptCalls[1].resolve({ stopReason: "end_turn" })
        }
      }
      // The newest RPC can itself be waiting on these results. Never wait
      // for it; a peer that withholds every reply must also make progress.
      const replies = await within(Promise.all(pending), mode === "cap" ? 500 : 150, "handoff")
      if (mode === "abort" || mode === "exit" || mode === "reset") expect(replies[0].isError).toBe(true)
      else expect(replies).toEqual(codes.map(code => ({ content: [text(code)], isError: false })))
      if (mode === "early quota") flush.resolve()
      ack(proc)
      const tail = await within(readAll(resumed.stream), 500, "finish handoff")
      if (mode === "failure" || mode === "early failure") {
        expect(tail.at(-1)).toMatchObject({ finishReason: { raw: "acp_prompt_failed" } })
      }
      else if (mode === "quota" || mode === "early quota") expect(tail.at(-1)).toMatchObject({ finishReason: { raw: "quota_cooldown" } })
      else if (mode === "abort" || mode === "reset") expect(tail.some(p => p.type === "error")).toBe(true)
      else if (mode === "exit") expect(tail.at(-1)).toMatchObject({ finishReason: { raw: "acp_transport_lost" } })
      else expectStop(tail)
    }, selectedAgent))

  test("B prepared during A setup cannot replace A's persona", () =>
    withPluginFixture(async (f) => {
      const gate = gateSetup(f)
      const optionsA = await f.context([human("msg_alpha", "A prompt")], undefined, providerID, {
        agent: "alpha", system: [harnessInstruction("ALPHA_INSTRUCTION")],
      })
      const opening = f.lm.doStream(optionsA)
      await within(gate.entered, 500, "A setup")
      await f.context([human("msg_beta", "B prompt")], undefined, providerID, {
        agent: "beta", system: [harnessInstruction("BETA_INSTRUCTION")],
      })
      gate.release()
      const { stream } = await within(Promise.resolve(opening), 500, "A dispatch")
      expect(f.procs).toHaveLength(1)
      const proc = f.procs[0]!
      expect(proc.processOptions.harness).toBe(true)
      expect(proc.processOptions.harnessContext).toContain("ALPHA_AGENT_SYSTEM")
      expect(proc.processOptions.harnessContext).toContain("ALPHA_INSTRUCTION")
      expect(proc.processOptions.harnessContext).not.toContain("BETA")
      ack(proc)
      expectStop(await within(readAll(stream), 500, "A completion"))
    }, selectedAgent))

  test.each(["failure", "mismatch"] as const)("harness selection %s fails visibly without spawning", (mode) =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([human("msg_bad", "run")])
      const parts = await within(readAll(stream), 500, "selection failure")
      expect(parts.some((p) => p.type === "text-delta" && p.delta.includes("Could not verify the OpenCode agent"))).toBe(true)
      expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "acp_preflight_failed" } })
      expect(f.procs).toHaveLength(0)
    }, {
      agentGet: mode === "failure"
        ? () => Effect.fail(new Error("offline"))
        : () => Effect.succeed({ data: { id: "other", system: "WRONG_AGENT_SYSTEM" } }),
    }))

  test.each([
    ["valid error", "error", "HOST_DENIED", true, "none", false],
    ["valid success", "text", "TOOL_OK", false, "none", false],
    ["config echo keeps steer", "text", "TOOL_OK", false, "echo", false],
    ["effort change fences steer", "text", "TOOL_OK", false, "drift", false],
    ["missing human error", "error", "HOST_DENIED", true, "human", false],
    ["missing human success", "text", "TOOL_OK", false, "human", false],
    ["malformed media error", "error", "HOST_DENIED", true, "media-malformed", false],
    ["missing media success", "content", "OK_MEDIA", false, "media-missing", false],
    ["lookup failure with user rows", "error", "HOST_DENIED", true, "human", true],
  ] as const)("harness loopback continuation: %s", async (_, resultType, value, isError, envelope, failLookup) => {
    let fail = false
    const agentGet = (input: { agentID: string }) => fail
      ? Effect.fail(new Error("offline"))
      : selectedAgent.agentGet(input)
    await withPluginFixture(async (f) => {
      const context = { agent: "build", system: [harnessInstruction("HARNESS_INSTRUCTION")] }
      const result = resultType === "content"
        ? { type: "content", value: [text(value), { type: "file", mime: "image/png", uri: "data:image/png;base64,Ag==" }] }
        : { type: resultType, value }
      const step = await detached(f, human("msg_harness", "run"), result, context)
      const { proc } = step
      expect(proc.processOptions.harness).toBe(true)
      expect(proc.processOptions.harnessContext).toContain("BUILD_AGENT_SYSTEM")
      expect(proc.processOptions.harnessContext).toContain("HARNESS_INSTRUCTION")
      const extra = human("msg_invalid_human", "PRIVATE_INVALID_HUMAN")
      fail = failLookup
      const steer = envelope === "echo" || envelope === "drift"
      if (steer) {
        await f.enqueue(another.id)
        proc.send({ sessionUpdate: "current_mode_update", currentModeId: "auto" })
        proc.send({ sessionUpdate: "config_option_update", configOptions: configOptions({
          model: "gemini-4-neon", thought_level: envelope === "echo" ? "high" : "low", mode: "auto",
        }) })
        await f.inbox("delivered", another.id)
      }
      const rows = steer ? [...step.messages, another] : step.messages
      const continuation = await f.context(envelope === "human" ? [...rows, extra] : rows,
        undefined, providerID, context)
      if (resultType !== "content") {
        // V3 flattens both typed denials and successes into identical text envelopes.
        const results = continuation.prompt.flatMap((m) => m.role === "tool" ? m.content : [])
          .filter((p) => p.type === "tool-result")
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({
          toolCallId: step.messages.at(-1)!.content[0].id,
          output: { type: "text", value },
        })
      }
      if (envelope === "human") {
        expect(continuation.prompt.pop()).toEqual({ role: "user", content: [text("PRIVATE_INVALID_HUMAN")] })
      } else if (envelope === "media-missing") {
        const index = continuation.prompt.findIndex((m) => m.role === "tool")
        expect(continuation.prompt[index + 1]).toMatchObject({ role: "user" })
        expect((continuation.prompt[index + 1] as any).content[0]).toEqual(text("Attached media from tool result:"))
        continuation.prompt.splice(index + 1, 1)
      } else if (envelope === "media-malformed") {
        continuation.prompt.push({
          role: "user",
          content: [text("Attached media from tool result:"), { type: "file", mediaType: "image/png", data: "Ag==" }],
        })
      }
      const resumed = await within(Promise.resolve(f.lm.doStream(continuation)), 500, "harness continuation")
      const reply = await within(step.relay, 500, "loopback classification")
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(envelope === "echo" ? 2 : 1)
      if (envelope === "echo") expect(proc.promptCalls[1]!.blocks).toEqual([text("same")])
      expect(JSON.stringify(proc.promptCalls[0]!.blocks)).not.toContain("PRIVATE_INVALID_HUMAN")
      if (failLookup) {
        expect(reply).toMatchObject({ isError: true })
        expect(JSON.stringify(reply)).toContain("Could not verify the OpenCode agent")
        const tail = await within(readAll(resumed.stream), 500, "visible lookup failure")
        expect(tail.some((p) => p.type === "text-delta" && p.delta.includes("Could not verify the OpenCode agent"))).toBe(true)
        expect(tail.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "acp_preflight_failed" } })
        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
        return
      }
      expect(reply).toEqual({ content: [text(value)], isError })
      expect(proc.cancelCalls).toHaveLength(0)
      ack(proc)
      const tail = await within(readAll(resumed.stream), 500, "harness completion")
      expectStop(tail)
      if (envelope === "drift") expect(hasStatus(tail, /mode configuration changed/i)).toBe(true)
    }, { agentGet })
  })

  test("session.tool.called then newer session.execution.succeeded releases the detached turn via event bus", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f, human("msg_event", "run"), undefined, {
        agent: "build", system: [harnessInstruction("EVENT_INSTRUCTION")],
      })
      const id = step.messages.at(-1)!.content[0].id
      await f.emit("session.tool.called", { sessionID: f.sid, id: "other" }, 10)
      await f.emit("session.execution.succeeded", { sessionID: f.sid }, 11)
      await f.emit("session.tool.called", { sessionID: f.sid, id }, 12)
      await f.emit("session.execution.succeeded", { sessionID: "ses-other" }, 13)
      await f.emit("session.execution.succeeded", { sessionID: f.sid }, 12)
      expect(f.bridge.getState(f.sid).busy).toBe(true)
      await f.emit("session.execution.succeeded", { sessionID: f.sid }, 14)
      expect(await within(step.relay, 500, "event release")).toMatchObject({ isError: true })
      expect(f.bridge.getState(f.sid).busy).toBe(false)
      step.proc.promptCalls[0]?.resolve({ stopReason: "cancelled" })
    }, selectedAgent))

  test("idle generate uses only supplied text and does not borrow the prior interactive persona or binding", () =>
    withPluginFixture(async (f) => {
      const options = await f.context([human("msg_idle", "run")], undefined, providerID, {
        agent: "build", system: [harnessInstruction("IDLE_INSTRUCTION")],
      })
      const opened = await f.lm.doStream(options)
      const proc = f.procs[0]!
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("done") })
      ack(proc)
      expectStop(await within(readAll(opened.stream), 500, "interactive completion"))
      expect(f.bridge.getState(f.sid).busy).toBe(false)
      const before = structuredClone([...f.store])
      const generated = Promise.resolve(f.lm.doGenerate({
        headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": "generate" },
        prompt: [
          { role: "system", content: "PRIVATE_SYSTEM" },
          { role: "user", content: [text("EARLY" + "x".repeat(60_000))] },
          { role: "assistant", content: [text("Done: 81 checks passed.\ntools.opencode.session_move()"),
            { type: "reasoning", text: "PRIVATE_REASONING" }, { type: "tool-call", toolCallId: "x", toolName: "bash", input: "PRIVATE_ARGS" }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "bash", output: { type: "text", value: "PRIVATE_RESULT" } }] },
          { role: "user", content: [text("WRITE_PUSH_JSON"), { type: "file", mediaType: "image/png", data: "PRIVATE_IMAGE" }] },
        ],
      }))
      await waitFor(() => !!f.procs[1]?.promptCalls.length, 500)
      const worker = f.procs[1]
      const payload = worker.promptCalls[0].blocks.map((p: any) => p.text).join("\n")
      expect(payload.length).toBeLessThanOrEqual(32_000)
      expect(payload).toMatch(/81 checks passed[\s\S]*WRITE_PUSH_JSON$/)
      expect(payload).not.toMatch(/EARLY|PRIVATE_|session_move|IDLE_INSTRUCTION/)
      expect(worker.processOptions.harnessContext).toBeUndefined()
      expect(worker.processOptions.cwd).not.toBe(cwd)
      worker.send({ sessionUpdate: "agent_thought_chunk", content: text("PRIVATE_THOUGHT") })
      worker.send({ sessionUpdate: "agent_message_chunk", content: text('{"title":"81 checks","body":"Passed"}') })
      ack(worker)
      expect((await within(generated, 500, "push")).content).toEqual([text('{"title":"81 checks","body":"Passed"}')])
      expect([...f.store]).toEqual(before)
      expect(worker.isClosed).toBe(true)
      expect(fs.existsSync(worker.processOptions.cwd)).toBe(false)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.isClosed).toBe(false)
    }, selectedAgent))
})

describe("acp-client final update drain", () => {
  function drainFixture() {
    const harness = createHarness({ newSessionCalls: 0 })
    const updates: Array<{ sid: string; update: AcpSessionUpdate }> = []
    const proc = new AcpProcess(
      {
        cwd,
        binaryPath: "/nonexistent/no-binary",
        onUpdate: (sid, update) => updates.push({ sid, update }),
        onExit: () => {},
      },
      harness.child,
    )
    const start = async (): Promise<string> => {
      await proc.initialize()
      await proc.authenticate()
      const { sessionId } = await proc.newSession({ cwd })
      expect(sessionId).toBe("acp-session-1")
      expect(harness.protocolErrors).toEqual([])
      return sessionId
    }
    return { ...harness, proc, updates, start }
  }

  test("a complete final session/update without a trailing newline is delivered when closing with no pending RPCs", async () => {
    const { child, proc, updates, start, exit } = drainFixture()
    try {
      const sessionId = await within(start(), 500, "drain session setup")
      const notification = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } },
        },
      })
      child.stdout.emit("data", Buffer.from(notification))
      expect(updates).toHaveLength(0)
      child.stdout.emit("end")
      expect(proc.isClosed).toBe(true)
      expect(updates).toEqual([{
        sid: sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } },
      }])
    } finally {
      exit()
      await tick()
    }
  })

  test("a complete final session/update is delivered before pending RPCs are rejected on close", async () => {
    const { child, proc, updates, start, promptCalls, exit } = drainFixture()
    try {
      const sessionId = await within(start(), 500, "pending drain session setup")
      const pending = proc.prompt(sessionId, [{ type: "text", text: "pending" }])
      pending.catch(() => {})
      expect(promptCalls.map((call) => call.sessionId)).toEqual([sessionId])
      const notification = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "drained" } },
        },
      })
      child.stdout.emit("data", Buffer.from(notification))
      expect(updates).toHaveLength(0)
      child.stdout.emit("end")
      expect(updates).toEqual([{
        sid: sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "drained" } },
      }])
      await expect(within(pending, 500, "drained rejection")).rejects.toBeInstanceOf(AcpTransportClosedError)
    } finally {
      exit()
      await tick()
    }
  })

  test("invalid final stdout fragments are ignored on close", async () => {
    for (const fragment of [
      "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{}}",
      "{\"jsonrpc\":\"2.0\",\"method\":\"other\",\"params\":{}}",
      "{\"jsonrpc\":\"2.0\",\"id\":null,\"result\":{}}",
      "{\"partial\":",
    ]) {
      const { child, proc, updates, exit } = drainFixture()
      try {
        child.stdout.emit("data", Buffer.from(fragment))
        child.stdout.emit("end")
        expect(proc.isClosed).toBe(true)
        expect(updates).toEqual([])
      } finally {
        exit()
        await tick()
      }
    }
  })
})
