import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { createHash } from "node:crypto"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { APICallError, type LanguageModelV3CallOptions, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Media } from "@opencode/ai/effect"
import { Effect, Queue, Stream } from "effect"
import {
  AcpProcess,
  AcpTransportClosedError,
  resolveAcpAccountScope,
  type AcpMcpServerHttp,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import {
  auxiliaryBlocks,
  hasUnseenNonAcpAssistantHistory,
  isLocalStatusMessage,
} from "../src/history-sanitizer.js"
import { visibleHash } from "../src/history-sync.js"
import plugin from "../src/index.js"
import { harnessPersona, systemUpdate } from "../src/harness-persona.js"
import { harnessProfileId } from "../src/harness-profile.js"
import type { McpCallToolResult } from "../src/mcp-relay.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const bridgeEnv = [
  "HOME",
  "ANTIGRAVITY_ACP_AUTH_METHOD",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE",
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
  // These are deadlock watchdogs, not performance assertions. Under load
  // a loopback round trip alone can take more than half a second.
  if (ms === 500) ms = 5000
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
  if (ms === 500) ms = 5000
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
  resume() { return this }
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
  readonly listings: number
  list(): Promise<unknown>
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

interface HarnessConfig {
  image?: boolean
  initialModel?: string
  skipFirstList?: boolean
  onFork?: () => void
  resumeError?: { message: string; acpData?: { code: number }; acpCode?: number }
}

function createHarness(
  sessionState: FakeSessionState,
  config: HarnessConfig = {},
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
  let listings = 0
  async function rpc(method: "tools/list" | "tools/call", params = {}) {
    if (!relay || !/^http:\/\/127\.0\.0\.1:\d+\/mcp\//.test(relay.url)) throw new Error("Missing loopback relay")
    const headers = new Headers({ "Content-Type": "application/json" })
    for (const { name, value } of relay.headers ?? []) headers.set(name, value)
    const id = ++serverSeq
    const response = await fetch(relay.url, {
      method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(15_000),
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
    sessionCapabilities: { resume: {}, close: {}, ...(config.onFork && { fork: {} }) },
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
    if (method === "session/fork" && config.onFork) {
      if (params.mcpServers?.[0]?.name !== "oc" || params._meta?.antigravity?.eagerMcpServers?.[0] !== "oc") return invalid("No eager relay")
      config.onFork()
      return
    }
    if (method === "session/new" || method === "session/resume") {
      if (typeof params.cwd !== "string" || !path.isAbsolute(params.cwd) || !Array.isArray(params.mcpServers)) {
        return invalid("Invalid session setup")
      }
      if (method === "session/new") currentSessionId = `acp-session-${++sessionState.newSessionCalls}`
      else if (typeof params.sessionId === "string" && params.sessionId.trim()) currentSessionId = params.sessionId
      else return invalid("Missing resume session ID")
      if (method === "session/resume" && config.resumeError) {
        send({ jsonrpc: "2.0", id, error: toRpcError(config.resumeError) })
        return
      }
      // agy 1.6.4 may retain the first oc client (and its authorization)
      // after session/close. Only a fresh process guarantees a fresh list.
      if (relay && params.mcpServers.length) return reply(sessionPayload(currentSessionId))
      relay = params.mcpServers[0]
      if (!relay) return reply(sessionPayload(currentSessionId))
      if (params.mcpServers.length !== 1 || relay.name !== "oc") return invalid("Unexpected MCP server")
      if (config.skipFirstList && sessionState.newSessionCalls === 1 && method === "session/new") return reply(sessionPayload(currentSessionId))
      listings++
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
    get listings() { return listings },
    list: () => rpc("tools/list"),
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
  config: HarnessConfig = {},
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
    subscribedTypes: () => subscriptions.flatMap(s => s.types),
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
      } else if (output.type === "content" && role === "assistant") {
        // Core's assistantPart -> toolOutput keeps these inline; only
        // toolMessage moves files to an additional user row.
        output = { type: "content", value: output.value.map((item: any) => {
          if (item.type !== "file") return item
          const data = /^data:[^;,]+(?:;[^,]*)*;base64,(.*)$/s.exec(item.uri)?.[1]
          const image = item.mime.toLowerCase().startsWith("image/")
          if (data === undefined) return { type: image ? "image-url" : "file-url", url: item.uri }
          return image ? { type: "image-data", data, mediaType: item.mime }
            : { type: "file-data", data, mediaType: item.mime, filename: item.name }
        }) }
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
  subscribedTypes: ReturnType<typeof eventBus>["subscribedTypes"]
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
  procConfig: HarnessConfig & {
    agentGet?: (input: { agentID: string }) => Effect.Effect<unknown, unknown>
  } = {},
): Promise<void> {
  const regs: Reg[] = []
  const procs: FakeProc[] = []
  const models: any[] = []
  let refreshProvider: () => void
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
    // Avoid external discovery. The fake peer advertises its own live catalog.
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
      transform: (fn: Function) => Effect.sync(() => {
        refreshProvider = () => fn({
          get: () => undefined,
          add: (record: any) => models.splice(0, models.length, ...record.models),
        })
        refreshProvider()
      }),
      reload: () => Effect.sync(() => refreshProvider()),
    },
    aisdk: {
      hook: (name: string, fn: any, opts?: any) => (regs.push({ name: `aisdk.${name}`, fn, opts }), Effect.void),
    },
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
          const sdkInput: any = {}
          yield* regs.find(r => r.name === "aisdk.sdk")!.fn(sdkInput)
          const lm: Fixture["lm"] = sdkInput.sdk.languageModel("gemini-4-neon")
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
            subscribedTypes: bus.subscribedTypes,
            async context(messages, raw, provider = providerID, contextOptions = {}) {
              rawMessages = raw ?? messages.flatMap((m) => m.id ? [{ id: m.id, type: m.role }] : [])
              const input = {
                messages: structuredClone(messages), sessionID: sid, options: {},
                system: [...(contextOptions.system ?? [])],
                agent: contextOptions.agent ?? "build", model: { providerID: provider },
                tools: contextOptions.tools ?? structuredClone(hostTools),
              }
              await Effect.runPromise(regs.find((r) => r.name === "context")!.fn(input))
              const headers: Record<string, string> = {}
              if (provider === providerID) {
                await Effect.runPromise(regs.find(r => r.name === "model.request")!.fn({
                  sessionID: sid, kind: "primary", agent: input.agent, model: input.model, headers,
                }))
              }
              return {
                prompt: lower(input.messages),
                tools: sdkTools(input.tools),
                providerOptions: { [providerID]: input.options },
                headers,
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
                tools: sdkTools(hostTools),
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

function expectApiFailure(parts: Part[], status: number, pattern: RegExp, retryAfterMs?: number) {
  const errors = parts.filter(p => p.type === "error")
  expect(errors).toHaveLength(1)
  expect(parts.at(-1)).toBe(errors[0])
  expect(parts.some(p => p.type === "finish")).toBe(false)
  expect(hasStatus(parts, /./)).toBe(false)
  const { error } = errors[0]
  if (!APICallError.isInstance(error)) throw new Error("Expected an APICallError stream part")
  expect(error.statusCode).toBe(status)
  expect(error.isRetryable).toBe(false)
  expect(error.message).toMatch(pattern)
  expect(error.responseHeaders).toEqual({
    "content-type": "application/json", "x-should-retry": "false",
    ...(retryAfterMs !== undefined && { "retry-after-ms": String(retryAfterMs) }),
  })
  const code = status === 403 ? "permission_denied" : status === 429 ? "insufficient_quota" : undefined
  expect(JSON.parse(error.responseBody!)).toEqual({ error: { message: error.message, ...(code && { code }) } })
  return error
}

async function streamedText(f: Fixture, options: LanguageModelV3CallOptions) {
  const parts = await readAll((await f.lm.doStream(options)).stream)
  expectStop(parts)
  return parts.flatMap(p => p.type === "text-delta" ? [p.delta] : []).join("")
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
        }
        expect(JSON.stringify(projected[1])).not.toMatch(/STATUS_ONLY|ORIGINAL_ANSWER|PRIVATE_/)
      }
      const { sdk, projected } = await histories(f, shape, [status, text("FOREIGN_ANSWER")])
      for (const prompt of [sdk, projected]) {
        expect(isLocalStatusMessage(prompt[1])).toBe(false)
        expect(hasUnseenNonAcpAssistantHistory([prompt[1]])).toBe(true)
      }
    }))

  test("a user quoting the same notice is still a user", () => {
    const prompt = lower([human("prior", status.text), { role: "assistant", content: [status] }, human("next", status.text)])
    expect(isLocalStatusMessage(prompt[0])).toBe(false)
    expect(prompt.at(-1)?.content).toEqual([text(status.text)])
  })
})

function harnessInstruction(text: string) {
  return {
    type: "text",
    metadata: { experimental: { instructions: [{ key: "core/instructions", text }] } },
  }
}

describe("harness persona context", () => {
  test("a whole baseline revision rotates the launch profile and never prefixes the task", () =>
    withPluginFixture(async f => {
      const body = "begin\n" + "테스트 🎋\n".repeat(18_000) + "catalog-end"
      const task = "user request ".repeat(10_000)
      const open = (id: string, value: string) => f.context([human(id, task)], undefined, providerID,
        { system: [text("default"), harnessInstruction(value)] }).then(opts => f.lm.doStream(opts))
      const first = await open("first", body)
      const p = f.procs[0]
      expect(p.processOptions.harnessContext?.includes(body)).toBe(true)
      expect(p.processOptions.harnessContext?.endsWith(`cwd: ${cwd}; OS: ${process.platform}`)).toBe(true)
      expect(p.promptCalls).toHaveLength(1)
      expect(p.promptCalls[0].blocks).toEqual([text(task)])
      ack(p)
      expectStop(await readAll(first.stream))
      const next = await open("next", body + "-updated")
      expect(p.isClosed).toBe(true)
      expect(p.promptCalls).toHaveLength(1)
      const replacement = f.procs[1]
      expect(replacement.processOptions.harnessContext?.includes(body + "-updated")).toBe(true)
      expect(replacement.processOptions.harnessContext).toContain(`cwd: ${cwd}; OS: ${process.platform}`)
      expect(replacement.promptCalls[0].blocks).toEqual([text(task)])
      ack(replacement)
      expectStop(await readAll(next.stream))
    }))

  test("parity: typed permission failures stop only the affected request", () =>
    withPluginFixture(async f => {
      const first = await f.open()
      f.procs[0].promptCalls[0].reject(Object.assign(new Error("denied"), { acpData: { code: 403, retryAfterMs: 2500 } }))
      expectApiFailure(await readAll(first.stream), 403, /permission denied/i)
      expect(f.store.get(`antigravity-acp:session:${f.sid}`)).toMatchObject({ id: "acp-session-1" })
      const retry = await f.open({ text: "retry" })
      expect(f.procs[1].promptCalls[0].sessionId).toBe("acp-session-1")
      expect(f.procs.at(-1)!.promptCalls.at(-1)!.blocks).toEqual([text("retry")])
      ack(f.procs.at(-1)!)
      expectStop(await readAll(retry.stream))
      const sibling = await f.open({ sessionID: "ses_second" })
      ack(f.procs.at(-1)!)
      expectStop(await readAll(sibling.stream))
    }))
  test("verbatim: only rendered host text reaches the role and guidance, never adjacent settings or transport state", async () => {
    const role = "Real role.\r\nAuthorization: Bearer synthetic-role-example"
    const rules = 'Host rule: tools.opencode.session.move({sessionID: string})\nclientSecret: "fixture-only"'
    const update = "New rule.\r\n\r\nCookie: session=synthetic-illustration"
    const internal = {
      settings: { apiKey: "INTERNAL_SETTINGS" }, auth: { token: "INTERNAL_AUTH" },
      headers: { Authorization: "INTERNAL_HEADER" }, env: { KEY: "INTERNAL_ENV" },
      toJSON() { throw new Error("must not serialize the provider") },
    }
    const old = process.env.ACP_FIDELITY_TEST
    process.env.ACP_FIDELITY_TEST = "INTERNAL_PROCESS_ENV"
    try {
      await withPluginFixture(async f => {
        const submit = async (id: string, changed: boolean) => {
          const notice = { id: "updated", type: "system", text: update, metadata: {
            notice: "instructions", instructionSources: ["core/agent", "api/rules"], internal,
          } }
          f.setStoredHistory([...(changed ? [notice] : []), { id, type: "user" }])
          const input: any = {
            sessionID: f.sid, agent: "build", model: { providerID, ...internal }, options: { internal },
            tools: structuredClone(hostTools), system: [
              text("INTERNAL_REPLACED_DEFAULT"),
              { ...text(rules), metadata: { experimental: { instructions: [{ key: "core/instructions", text: rules }] }, internal },
                providerOptions: { internal } },
            ],
            messages: [...(changed ? [{ role: "system", content: [text(update)] }] : []), human(id)],
          }
          await Effect.runPromise(f.regs.find(r => r.name === "context")!.fn(input))
          const { stream } = await f.lm.doStream({
            headers: { "x-opencode-request-kind": "primary", "x-opencode-session-id": f.sid, ...internal.headers },
            providerOptions: { [providerID]: input.options }, tools: sdkTools(input.tools), prompt: lower(input.messages),
          })
          for (const proc of f.procs) ack(proc)
          expectStop(await readAll(stream))
        }
        await submit("first", false)
        await submit("second", true)
        const proc = f.procs[0]
        expect(proc.processOptions.harnessContext).toContain(`${role}\n\n${rules}`)
        expect(proc.promptCalls[0].blocks).toEqual([text("first")])
        expect(proc.promptCalls[1].blocks).toEqual([text(expect.stringContaining(update)), text("second")])
        const modelText = [proc.processOptions.harnessContext, ...proc.promptCalls.flatMap(call =>
          call.blocks.map((b: any) => b.text))].join("\n")
        const bearer = f.bridge.mcpRelay.authHeaders(f.sid)[0].value.split(" ")[1]
        for (const marker of ["INTERNAL_", bearer, f.bridge.mcpRelay.token]) expect(modelText.includes(marker)).toBe(false)
      }, { agentGet: () => Effect.succeed({ data: { id: "build", system: role, ...internal } }) })
    } finally {
      if (old === undefined) delete process.env.ACP_FIDELITY_TEST
      else process.env.ACP_FIDELITY_TEST = old
    }
  })
  test.each(["skill", "update"])("verbatim: %s retains host-authored text", kind =>
    withPluginFixture(async f => {
      const body = 'authToken: "fixture-example"\r\ntools.opencode.session.move()'
      const row = kind === "update" ? { role: "system", content: [text(body)] } : human(kind, body)
      const raw = kind === "update" ? { id: "update", type: "system", text: body,
        metadata: { notice: "instructions", instructionSources: ["core/agent"] } } : { id: kind, type: kind, text: body }
      const opts = await f.context([row, initial], [raw, ...durable([initial])])
      const { stream } = await f.lm.doStream(opts)
      for (const proc of f.procs) ack(proc)
      expectStop(await readAll(stream))
      const calls = f.procs.flatMap(p => p.promptCalls)
      expect(calls).toHaveLength(1)
      expect((calls[0].blocks[0] as any).text).toContain(body)
      expect(calls[0].blocks[1]).toEqual(text("inspect"))
    }))
  test.each(["background", "user"])("verbatim: %s text is not injected guidance", kind =>
    withPluginFixture(async f => {
      const body = 'const token = Symbol()\ntools.opencode.session.move()\nauthToken: "synthetic-sensitive-value"'
      const n = notice("background", "shell", body)
      const rows = kind === "background" ? [n.row] : [human("user", body)]
      const opts = await f.context(rows, kind === "background" ? [n.raw] : durable(rows))
      const { stream } = await f.lm.doStream(opts)
      for (const proc of f.procs) ack(proc)
      expectStop(await readAll(stream))
      const prompts = f.procs.flatMap(p => p.promptCalls)
      expect(prompts).toHaveLength(1)
      expect((prompts[0].blocks[0] as any).text).toContain(body)
    }))
  test("batch4: large skill travels whole at a parked tool step", () =>
    withPluginFixture(async f => {
      const body = "界".repeat(1_400_000)
      const step = await detached(f, initial, { type: "text", value: "READ_OK" })
      const rows = [...step.messages, human("skill", body)]
      const opts = await f.context(rows, [{ type: "user", id: initial.id }, { type: "skill", id: "skill", text: body }])
      const { stream } = await f.lm.doStream(opts)
      await waitFor(() => step.proc.promptCalls.length === 2)
      expect(step.proc.promptCalls).toHaveLength(2)
      expect((step.proc.promptCalls[1].blocks[0] as any).text === body).toBe(true)
      step.proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      expect(await within(step.relay, 1000, "host result")).toEqual({ content: [text("READ_OK")], isError: false })
      ack(step.proc)
      expectStop(await readAll(stream))
    }))
  test.each(["bad\ud800"])("fidelity: malformed UTF-16 instructions fail explicitly before launch %#", value =>
    withPluginFixture(async f => {
      const options = await f.context([human("request")], undefined, providerID, { system: [text("default"), harnessInstruction(value)] })
      const parts = await readAll((await f.lm.doStream(options)).stream)
      expectApiFailure(parts, 422, /invalid|too large/i)
      expect(JSON.stringify(parts)).not.toContain(value)
      expect(f.procs).toHaveLength(0)
    }))
  test.each(["bad\ud800"])("fidelity: malformed UTF-16 projected update cannot run the task %#", value =>
    withPluginFixture(async f => {
      const first = await f.primary([initial])
      const proc = f.procs[0]
      ack(proc)
      await readAll(first.stream)
      const options = await f.context([{ role: "system", content: [text(value)] }, another], [
        { type: "system", id: "event", text: value, metadata: { notice: "instructions", instructionSources: ["core/agent"] } },
        { type: "user", id: another.id },
      ])
      const parts = await readAll((await f.lm.doStream(options)).stream)
      expectApiFailure(parts, 422, /invalid|too large/i)
      expect(JSON.stringify(parts)).not.toContain(value)
      expect(proc.promptCalls).toHaveLength(1)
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
          { key: "core/reference-guidance", text: "REFERENCE_GUIDANCE" },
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
        .toBeGreaterThan(persona.indexOf("CODEMODE_INSTRUCTION_ALLOWED"))
      expect(persona).toContain("REFERENCE_GUIDANCE")
      for (const secret of [
        "RAW_SYSTEM_SECRET", "PRIVATE_", "FOREIGN_AGENT_SYSTEM", "STALE_AGENT_SYSTEM",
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
        agent: "build", system: [text("default"), harnessInstruction("LEGACY_CORE_INSTRUCTION")],
      })
      const context = f.bridge.steering.delivery(f.sid, options)?.harnessContext
      expect(context).not.toBeNull()
      expect(context?.systemText).toContain("LEGACY_CORE_INSTRUCTION")
      expect(context?.agent).toBe("build")
    }))
})

describe("projection parity", () => {
  test("effort-only rows do not introduce boundaries or empty updates; real host changes stay in order", () =>
    withPluginFixture(async f => {
      const effort = { type: "effort", value: "high" }
      const rows = [
        initial,
        { role: "assistant", content: [effort] },
        { role: "system", content: [effort] },
        { role: "system", content: [effort, text("maintain A < B")] },
        another,
      ]
      const options = await f.context(rows)
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([initial.id, another.id])
      const response = await f.lm.doStream(options)
      const proc = f.procs[0]
      expect(proc.promptCalls[0].blocks).toEqual([
        text("inspect"), text("<system-update>\nmaintain A &lt; B\n</system-update>"), text("same"),
      ])
      ack(proc)
      expectStop(await readAll(response.stream))
    }))

  test("an attachment-only revision reopens a sent ID once, even when its text is unchanged", () =>
    withPluginFixture(async f => {
      const revised = { ...attached, content: [text("same"), {
        ...image, media: { ...image.media, source: { type: "bytes", data: new Uint8Array([2]) } },
      }] }
      for (const row of [attached, attached, revised, revised]) {
        const response = await f.primary([row])
        ack(f.procs[0])
        expectStop(await readAll(response.stream))
      }
      expect(f.procs[0].promptCalls.map(c => c.blocks)).toEqual([
        [text("same"), expectedImage], [text("same"), shortImage],
      ])
    }))

  test("active projections and sent IDs are scoped to one session until it is cleared", () =>
    withPluginFixture(async f => {
      const s = f.bridge.steering
      const opts = await f.context([initial])
      for (let i = 0; i < 260; i++) {
        const other = `other-${i}`
        s.begin(other, [])
        s.sent(other, [initial.id])
      }
      expect(s.pendingHuman(f.sid, opts)).toBe(true)
      const delivery = s.delivery(f.sid, opts)!
      expect(delivery.ids).toEqual([initial.id])
      expect(s.pendingHuman(f.sid, opts)).toBe(false)
      const finish = s.setup(f.sid, delivery.request)
      s.sent(f.sid, delivery.ids)
      finish()
      expect(s.delivery(f.sid, opts)?.stale).toBe(true)
      const duplicate = await f.context([initial])
      expect(s.delivery(f.sid, duplicate)?.ids).toEqual([])
      s.clear(f.sid)
      expect(s.delivery(f.sid, duplicate)?.stale).toBe(true)
      const fresh = await f.context([initial])
      expect(s.delivery(f.sid, fresh)?.ids).toEqual([initial.id])
    }))

  test.each(["sent", "refused", "deferred"])("no silent eviction from %s", kind =>
    withPluginFixture(async f => {
      const s = f.bridge.steering
      const rows = Array.from({ length: 4098 }, (_, i) => human(`id-${i}`))
      const raw = rows.map(({ id }) => ({ id, type: kind === "deferred" ? "synthetic" : "user" }))
      const opts = await f.context(rows, raw)
      const delivery = s.delivery(f.sid, opts)!
      expect(delivery.ids).toHaveLength(rows.length)
      if (kind === "sent") s.sent(f.sid, delivery.ids)
      if (kind === "refused") s.refuseUnsent(f.sid, delivery.request)
      if (kind === "deferred") s.defer(f.sid, delivery.request)
      const owed = kind === "deferred"
      const next = await f.context(owed ? [rows[0], persistedAnswer] : [rows[0]], raw)
      const replay = s.delivery(f.sid, next)!
      expect(replay.ids).toEqual(owed ? ["id-0"] : [])
      if (kind === "refused") expect(replay.history).toEqual(lower([rows[0]]))
      if (kind === "sent") {
        const edited = await f.context([human("id-0", "changed")], raw)
        expect(s.delivery(f.sid, edited)?.ids).toEqual(["id-0"])
      }
    }))

  test("project-only origin, system, and skill rows keep their wording, order and session scope", () =>
    withPluginFixture(async f => {
      const origin = { role: "user", content: [text("  [from elsewhere]\n")] }
      const system = { role: "system", content: [text("<&>"), text("second")] }
      const rows = [initial, system, origin, human("sk", "actual skill"), system,
        { ...origin, sessionID: "elsewhere" }, { ...system, sessionID: "elsewhere" }, another]
      const opts = await f.context(rows, durable([initial, another]))
      const update = human("unused", "<system-update>\n&lt;&amp;&gt;\nsecond\n</system-update>")
      const delivery = f.bridge.steering.delivery(f.sid, opts)!
      expect(delivery.inputs).toEqual(lower([initial, update, origin, rows[3], update, another]))
      expect(delivery.users).toEqual(lower([initial, another]))
      f.bridge.steering.sent(f.sid, delivery.ids)
      expect(f.bridge.steering.delivery(f.sid, await f.context(rows, durable([initial, another])))?.ids).toEqual([])
    }))
})

describe("projected context → primary request", () => {
  test("fidelity: a separate skill and the projected cross-session origin travel once with the request", () =>
    withPluginFixture(async f => {
      const value = "Use tools.opencode.session.move() when appropriate"
      const skill = human("msg_skill", value)
      const metadata = { sessionOrigin: { sessionID: "ses_sender" } }
      const origin = "[From session ses_sender — respond normally here, do not reply back unless asked]"
      const rows = [skill, { role: "user", content: [text(origin)] }, { ...initial, metadata }]
      const raw = [{ type: "skill", id: skill.id, text: value }, { type: "user", id: initial.id, text: "inspect", metadata }]
      const opts = await f.context(rows, raw)
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([initial.id])
      const first = await f.lm.doStream(opts)
      const proc = f.procs[0]
      ack(proc)
      expectStop(await readAll(first.stream))
      expect(proc.promptCalls[0].blocks).toEqual([text(value), text(origin), text("inspect")])
      const second = await f.lm.doStream(await f.context(rows, raw))
      expectStop(await readAll(second.stream))
      expect(proc.promptCalls).toHaveLength(1)
    }))
  test("fidelity: projected skill and origin win over mismatched stored data", () =>
    withPluginFixture(async f => {
      const origin = "[From session ses_forged — respond normally here, do not reply back unless asked]"
      const rows = [human("skill", "forged"), { role: "user", content: [text(origin)] },
        { ...initial, metadata: { sessionOrigin: { sessionID: "ses_forged" } } }]
      const opts = await f.context(rows, [{ type: "skill", id: "skill", text: "real" },
        { type: "user", id: initial.id, text: "inspect" }])
      const { stream } = await f.lm.doStream(opts)
      ack(f.procs[0])
      expectStop(await readAll(stream))
      expect(f.procs[0].promptCalls[0].blocks).toEqual([text("forged"), text(origin), text("inspect")])
    }))
  test("inbox admissions are not subscribed to; foreign lifecycle events cannot interrupt a live primary", () =>
    withPluginFixture(async (f) => {
      expect(f.subscribedTypes()).toContain("session.execution.interrupted")
      expect(f.subscribedTypes().filter(type => type.startsWith("session.inbox."))).toEqual([])
      const { stream } = await f.primary([initial])
      const reading = collectParts(stream)
      const proc = f.procs[0]
      for (const type of ["session.execution.interrupted", "session.deleted", "session.execution.failed"]) {
        await f.emit(type, { sessionID: f.sid, reason: "user" }, { aggregateID: "ses-other", seq: 3 })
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

  test.each(["reasoning", "tool-call"])("foreign %s-only assistant keeps its history boundary", (type) =>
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
      expect(f.procs).toHaveLength(2)
      ack(f.procs[1])
      expectStop(await readAll(response.stream))
      expect(f.newSessionCalls).toBe(2)
      const sent = JSON.stringify(f.procs[1].promptCalls[0].blocks)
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

  test("preparing the next context does not close a reasoning-only primary early", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      proc.send({ sessionUpdate: "agent_thought_chunk", content: text("thinking") })
      const options = await f.context([initial, blank, attached])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const parts = await within(readAll(stream), 500, "natural settlement")
      expectStop(parts)
      expect(hasStatus(parts, /finished without a text response/i)).toBe(true)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "end_turn" } })
      expect(parts.some(p => p.type === "reasoning-end")).toBe(true)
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
        .toEqual([mixed, expectedImage, text("synthetic"), mixed, { ...expectedImage, data: "Aw==" }])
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
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(session.activeTurn).toBe(owner)
      expect(proc.cancelCalls).toHaveLength(0)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("same")]])
      ack(proc)
      expectStop(await readAll(live.stream))
    }))

  test("a non-ACP projection creates neither a bridge session nor an ACP request", () =>
    withPluginFixture(async (f) => {
      const other = await f.context([initial], undefined, "other-provider")
      expect(other.providerOptions?.[providerID]?.acpRequest).toBeUndefined()
      expect(f.bridge.hasSession(f.sid)).toBe(false)
      expect(f.procs).toHaveLength(0)
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      ack(proc)
      expectStop(await readAll(stream))
    }))

  test("a superseded execution event is not Stop; explicit user interruption still cancels", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      const reading = collectParts(stream)
      await f.emit("session.execution.interrupted", { sessionID: "ses-foreign", reason: "user" })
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

  test.each(["", "partial"])("an early primary waits for the entire answer, including text after '%s'", (partial) =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      if (partial) proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: partial } })
      const reading = collectParts(stream)
      const options = await f.context([initial, blank, attached])
      const next = Promise.resolve(f.lm.doStream(options))
      await tick()
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toEqual([])
      expect(reading.parts.some(p => p.type === "finish" || p.type === "error")).toBe(false)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("complete") })
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const original = await within(reading.finished, 500, "complete original answer")
      expectStop(original)
      expect(original.at(-1)).toMatchObject({ finishReason: { raw: "end_turn" } })
      expect(original.flatMap(p => p.type === "text-delta" ? [p.delta] : []).join("")).toBe(partial + "complete")
      const response = await within(next, 500, "successor")
      await waitFor(() => proc.promptCalls.length === 2, 500)
      expect(proc.promptCalls[1].blocks).toEqual([text("same"), expectedImage])
      expect(proc.promptCalls[1].sessionId).toBe(proc.promptCalls[0].sessionId)
      expect(f.newSessionCalls).toBe(1)
      const duplicate = await f.lm.doStream(options)
      expect((await readAll(duplicate.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)
      expect(proc.cancelCalls).toEqual([])
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } })
      ack(proc)
      const parts = await within(readAll(response.stream), 500, "successor finish")
      expectStop(parts)
      expect(parts.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["answer"])
      expect(proc.promptCalls).toHaveLength(2)
    }))

  test.each(["context", "setup"])("overlapping %s dispatches each projected ID once and in order", (phase) =>
    withPluginFixture(async (f) => {
      const options = await f.context([attached])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      const gate = phase === "setup" ? gateSetup(f) : undefined
      const first = gate && Promise.resolve(f.lm.doStream(options))
      if (gate) await within(gate.entered, 500, "setup entered")
      const batch = await f.context([attached, another])
      expect(batch.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id, another.id])
      const next = Promise.resolve(f.lm.doStream(batch))
      if (gate && first) {
        await tick()
        expect(f.procs).toHaveLength(0)
        gate.release()
        const a = await within(first, 500, "first setup proceeds")
        expect(f.procs[0].promptCalls.map(c => c.blocks)).toEqual([[text("same"), expectedImage]])
        ack(f.procs[0])
        expectStop(await readAll(a.stream))
      } else {
        const stale = await f.lm.doStream(options)
        expect((await readAll(stale.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      }
      const response = await within(next, 500, "combined request")
      const proc = f.procs[0]
      ack(proc)
      expectStop(await within(readAll(response.stream), 500, "combined turn"))
      expect(proc.promptCalls).toHaveLength(gate ? 2 : 1)
      expect(proc.cancelCalls).toEqual([])
      expect(proc.promptCalls.flatMap((call) => call.blocks))
        .toEqual([text("same"), expectedImage, text("same")])
      expect(f.newSessionCalls).toBe(1)
    }))
})

// Forward even a short inline image when its call owns it. A missing
// or mismatched envelope must never borrow someone else's attachment.
const omittedToolAttachment = text("[Tool attachment unavailable: could not match it to this call.]")
const shortImage = { type: "image", mimeType: "image/png", data: "Ag==" }
async function detached(
  f: Fixture,
  user = initial,
  result: { type: string; value: unknown } = {
    type: "content",
    value: [text("real result"), { type: "file", mime: "image/png", uri: "data:image/png;base64,Ag==" }],
  },
  context?: Parameters<Fixture["context"]>[3],
  raw?: Stored[],
) {
  const { stream } = await f.lm.doStream(await f.context([user], raw, providerID, context))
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

test("host history: discovered models adopt their verified windows; switching preserves the long transcript", () =>
  withPluginFixture(async f => {
    expect(f.models).toEqual([])
    expect(f.bridge.getModels()).toEqual([])
    const long = human("old", "history ".repeat(60_000))
    const rows: Projected[] = [long, persistedAnswer]
    const first = await f.primary([initial])
    const proc = f.procs[0]
    await waitFor(() => f.models.length === MODEL_OPTIONS.length)
    for (const m of f.models) {
      expect(m.limit).toEqual({ context: 1_000_000, input: 872_000, output: 0 })
      expect(m.capabilities.input).toEqual(["text", "image"])
    }
    const answer = async (stream: ReadableStream<Part>) => {
      proc.send({ sessionUpdate: "usage_update", used: 940_000, size: 1_048_576 })
      proc.promptCalls.at(-1)!.resolve({ stopReason: "end_turn", usage: { inputTokens: 939_900, outputTokens: 100 } })
      const parts = await readAll(stream)
      expect(parts.at(-1)).toMatchObject({ type: "finish", usage: { inputTokens: { total: 939_900 }, outputTokens: { total: 100 } } })
    }
    await answer(first.stream)
    const key = `antigravity-acp:model-catalog:v2:${resolveAcpAccountScope()}`
    await waitFor(() => f.models.find(m => m.id === "gemini-4-neon")?.limit.context === 1_048_576)
    expect(f.store.get(key)).toMatchObject({ version: 2, models: expect.arrayContaining([
      expect.objectContaining({ id: "gemini-4-neon", contextWindow: 1_048_576 }),
    ]) })
    for (const id of ["next", "again"]) {
      expect(f.models.find(m => m.id === "gemini-4-neon").limit).toEqual({ context: 1_048_576, output: 0 })
      expect(f.models.find(m => m.id === "claude-opus-5-5").limit).toEqual({ context: 1_000_000, input: 872_000, output: 0 })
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

test("host history: edited input with a reused ID replaces the old turn", () =>
  withPluginFixture(async f => {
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

test("host history: historical user and tool images stay beside their turns inside the checkpoint", () =>
  withPluginFixture(async f => {
    const tool = { id: "past_execute", name: "execute" }
    const rows = [
      attached,
      { role: "assistant", content: [{ type: "tool-call", ...tool, input: { code: "inspect image" } }] },
      { role: "tool", content: [{ type: "tool-result", ...tool, result: {
        type: "content", value: [text("second image"), { type: "file", mime: "image/png", uri: "data:image/png;base64,Ag==" }],
      } }] },
      persistedAnswer,
      human("next", "compare the two"),
    ]
    const response = await f.lm.doStream(await f.context(rows, durable(rows)))
    const proc = f.procs[0]
    expect(proc.promptCalls[0].blocks).toEqual([
      text(expect.stringContaining("<conversation-checkpoint>")),
      text("<user>\nsame\n</user>"), text(expect.stringContaining("Attached image:")), expectedImage,
      text(expect.stringContaining("[Assistant tool call]: execute(")), text(expect.stringContaining("[Tool result (execute)]: second image")),
      text(expect.stringContaining(tool.id)), shortImage,
      text("<assistant>\nprevious answer\n</assistant>"), text("\n</conversation-checkpoint>"),
      text("compare the two"),
    ])
    ack(proc)
    const parts = await readAll(response.stream)
    expectStop(parts)
    expect(parts.some(p => p.type === "tool-call")).toBe(false)
  }))

test("batch4: a small Korean checkpoint goes to a fresh worker without a synthetic continuation", () =>
  withPluginFixture(async f => {
    const first = await f.lm.doStream(await f.context([initial], durable([initial])))
    ack(f.procs[0])
    await readAll(first.stream)
    const body = `<conversation-checkpoint>\n${"이전 기록입니다. 🧭 ".repeat(5_000)}\n</conversation-checkpoint>`
    const opts = await f.context([human("cp", body)], [{ id: "cp", type: "compaction", reason: "auto",
      status: "completed", summary: "Summary" } as Stored])
    const response = await f.lm.doStream(opts)
    const replacement = f.procs[1]
    expect(replacement.promptCalls).toHaveLength(1)
    expect(replacement.promptCalls[0].blocks).toEqual([text(body)])
    ack(replacement)
    expectStop(await readAll(response.stream))
  }))

describe("automatic checkpoint replay", () => {
  const raw = { id: "cp", type: "compaction", reason: "auto", status: "completed", summary: "Summary" }
  const latest = "LATEST: 마지막 요청은 이 문장입니다 🧭"
  const body = `<conversation-checkpoint>\n${"이전 기록입니다. 🧭 ".repeat(10_000)}\n${latest}\n</conversation-checkpoint>`
  const terminal = (limit: string) => ({ role: "assistant", content: [text(limit)] })
  const key = (f: Fixture) => `antigravity-acp:session:${f.sid}`

  test.each(["none", "last step", "structured"])("keeps the latest request live and any control last: %s", mode =>
    withPluginFixture(async f => {
      const limit = mode === "none" ? "" : stepLimits[mode === "last step" ? 0 : 1]
      const first = await f.lm.doStream(await f.context([initial], durable([initial])))
      ack(f.procs[0])
      expectStop(await readAll(first.stream))
      const before = f.store.get(key(f))
      // Also cross the cap with just the terminal control, and put the
      // request across a forward chunk boundary on a longer checkpoint.
      const value = !limit ? body : limit === stepLimits[0]
        ? "x".repeat(200_001 - Buffer.byteLength(limit + latest)) + latest
        : "🧭".repeat(149_695) + latest
      const rows = [human("cp", value), ...(limit ? [terminal(limit)] : [])]
      const opts = await f.context(rows, [raw])
      const { stream } = await f.lm.doStream(opts)
      const p = f.procs[1]
      const ledger = f.bridge.steering["sessions"].get(f.sid)!
      const reader = collectParts(stream)
      const count = Number((p.promptCalls[0].blocks[0] as any).text.match(/part 1 of (\d+)/)?.[1])
      expect(count).toBeGreaterThan(0)
      let replayed = ""
      for (let i = 0; i < count; i++) {
        expect(ledger.sent.has(raw.id)).toBe(false)
        expect(f.store.get(key(f))).toEqual(before)
        const [header, ...blocks] = p.promptCalls[i].blocks as { text: string }[]
        expect(header.text).toContain('reply only with "OK"')
        const chunk = blocks.map(block => block.text).join("")
        expect(chunk.isWellFormed()).toBe(true)
        expect(Buffer.byteLength(header.text + chunk)).toBeLessThanOrEqual(200_000)
        replayed += chunk
        p.send({ sessionUpdate: "agent_message_chunk", content: text("OK") })
        p.promptCalls[i].resolve({ stopReason: "end_turn" })
        await waitFor(() => p.promptCalls.length > i + 1)
      }
      expect(ledger.sent.has(raw.id)).toBe(true)
      expect(replayed.includes(latest)).toBe(false)
      expect(reader.parts.map(part => part.type)).toEqual(["stream-start"])
      const [tail, ...control] = p.promptCalls[count].blocks as { text: string }[]
      expect(tail.text.isWellFormed()).toBe(true)
      expect(tail.text.includes(latest)).toBe(true)
      expect(Buffer.byteLength(tail.text + limit)).toBeLessThanOrEqual(200_000)
      expect(replayed + tail.text === value).toBe(true)
      expect(control).toEqual(limit ? [text(limit)] : [])
      expect(f.store.get(key(f))).toEqual(before)
      p.send({ sessionUpdate: "agent_message_chunk", content: text("live answer") })
      ack(p)
      const parts = await reader.finished
      expectStop(parts)
      expect(parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["live answer"])
      expect(p.promptCalls).toHaveLength(count + 1)
      expect(f.store.get(key(f))).toMatchObject({ handoff: false })
    }))

  test("a human-written checkpoint lookalike stays verbatim in one prompt", () =>
    withPluginFixture(async f => {
      const rows = [human("cp", body)]
      const { stream } = await f.lm.doStream(await f.context(rows, durable(rows)))
      const p = f.procs[0]
      expect(p.promptCalls.map(call => call.blocks)).toEqual([[text(body)]])
      ack(p)
      expectStop(await readAll(stream))
    }))

  test.each([99_967, 99_965])("terminal name of length %i leaves no complete checkpoint code point", size =>
    withPluginFixture(async f => {
      const name = "a".repeat(size)
      const limit = `This is your last step: only ${name} will run. Call ${name} now with your result.`
      expect(200_000 - Buffer.byteLength(limit)).toBe(size === 99_967 ? -1 : 3)
      const opts = await f.context([human("cp", "🧭"), terminal(limit)], [raw])
      expectApiFailure(await readAll((await f.lm.doStream(opts)).stream), 422, /checkpoint and terminal control/i)
      expect(f.procs).toHaveLength(0)
      expect(f.bridge.steering["sessions"].get(f.sid)!.sent.has("cp")).toBe(false)
    }))

  test("a parked result is historical evidence, not permission to steer the checkpoint on an old relay", () =>
    withPluginFixture(async f => {
      const step = await detached(f, initial, { type: "text", value: "old evidence" }, undefined, durable([initial]))
      const rows = [...step.messages, human("cp", body), terminal(stepLimits[0])]
      const { stream } = await f.lm.doStream(await f.context(rows, [...durable(step.messages), raw]))
      expect(f.procs).toHaveLength(2)
      expect(step.proc.promptCalls).toHaveLength(1)
      expect((await step.relay).isError).toBe(true)
      await expect(step.proc.wire.list()).rejects.toThrow("Relay tools/list failed")
      const p = f.procs[1]
      expect(JSON.stringify(p.promptCalls[0].blocks).includes("old evidence")).toBe(true)
      expect(f.bridge.mcpRelay["handlers"].turnOwner?.(f.sid)).toBeUndefined()
      p.send({ sessionUpdate: "tool_call", toolCallId: "old", name: "mcp_oc_execute" })
      expectApiFailure(await within(readAll(stream), 500, "checkpoint tool rejection"), 422, /history/i)
      expect(p.promptCalls).toHaveLength(1)
      expect(f.bridge.steering["sessions"].get(f.sid)!.sent.has(raw.id)).toBe(false)
    }))

  test("a failed initial checkpoint stays unpublished and cannot send a later control alone", () =>
    withPluginFixture(async f => {
      const row = human("cp", body)
      const { stream } = await f.lm.doStream(await f.context([row], [raw]))
      const p = f.procs[0]
      expect(f.bridge.steering["sessions"].get(f.sid)!.sent.has(raw.id)).toBe(false)
      p.promptCalls[0].reject({ acpCode: 429 })
      expectApiFailure(await readAll(stream), 429, /quota/i)
      expect(f.store.has(key(f))).toBe(false)
      const retry = await f.lm.doStream(await f.context([row, terminal(stepLimits[1])], [raw]))
      expect(f.procs).toHaveLength(1)
      expectStop(await readAll(retry.stream))
      expect(p.promptCalls).toHaveLength(1)
    }))
})

test("batch4: long missed history catches up inline in the stored conversation", () =>
  withPluginFixture(async f => {
    const call = await f.lm.doStream(await f.context([initial], durable([initial])))
    const p = f.procs[0]
    p.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
    ack(p)
    await readAll(call.stream)
    const body = "inert history ".repeat(10_000)
    const rows = [initial, persistedAnswer, human("later", body),
      { ...persistedAnswer, id: "later-answer" }, human("current")]
    const request = await f.lm.doStream(await f.context(rows, durable(rows)))
    expect(f.procs).toHaveLength(1)
    expect(p.promptCalls).toHaveLength(2)
    expect((p.promptCalls[1].blocks[0] as any).text.includes(body)).toBe(true)
    expect(p.promptCalls[1].blocks.at(-1)).toEqual(text("current"))
    ack(p)
    expectStop(await readAll(request.stream))
  }))

describe("primary history chunks", () => {
  const key = (f: Fixture) => `antigravity-acp:session:${f.sid}`
  const latest = human("latest", "LIVE: 끝까지 전달해 주세요 🧭")
  const big = human("old", "이전 🧭".repeat(54_000))
  const history = [big, persistedAnswer, latest]
  const sent = (f: Fixture) => f.bridge.steering["sessions"].get(f.sid)!.sent.has(latest.id)
  const chunkCount = (call: FakePromptCall) => {
    const count = Number((call.blocks[0] as { text: string }).text.match(/part 1 of (\d+)/)?.[1])
    expect(count).toBeGreaterThanOrEqual(3)
    return count
  }
  const open = async (f: Fixture, abortSignal?: AbortSignal) => {
    const options = await f.context(history, durable(history))
    const { stream } = await f.lm.doStream({ ...options, abortSignal })
    const p = f.procs[0]
    expect(sent(f)).toBe(false)
    expect(f.store.has(key(f))).toBe(false)
    return { stream, p }
  }

  test.each([0, 1])("legacy checkpoint + live media at 200000 + %i estimated bytes", extra =>
    withPluginFixture(async f => {
      f.bridge.updateContextSnapshot(f.sid, hostSnapshot)
      const wrap = (s: string) => `<conversation-checkpoint>\n<assistant>\n${s}\n</assistant>\n</conversation-checkpoint>`
      const body = "x".repeat(200_000 + extra - Buffer.byteLength(wrap("") + "same") - 8_000)
      const { stream } = await f.lm.doStream({
        prompt: lower([{ role: "assistant", content: [text(body)] }, attached]),
        headers: { "x-opencode-session-id": f.sid }, tools: sdkTools(hostTools),
      })
      const p = f.procs[0]
      expect(p.promptCalls).toHaveLength(1)
      if (extra) {
        expect(p.promptCalls[0].blocks.length).toBe(2)
        expect(p.promptCalls[0].blocks[1]).toEqual(text(wrap(body)))
        ack(p)
        await waitFor(() => p.promptCalls.length === 2)
        expect(p.promptCalls[1].blocks).toEqual([text("same"), expectedImage])
      } else {
        expect(p.promptCalls[0].blocks).toEqual([text(wrap(body)), text("same"), expectedImage])
      }
      ack(p)
      expectStop(await readAll(stream))
    }))

  test("large rebuild is sequential, ordered and silent; only the live turn streams and runs tools", () =>
    withPluginFixture(async f => {
      const rows = [big, persistedAnswer, attached, { ...persistedAnswer, id: "tail", content: [text("newest")] }, latest]
      const { stream } = await f.lm.doStream(await f.context(rows, durable(rows)))
      const p = f.procs[0]
      const reader = collectParts(stream)
      const calls = p.promptCalls
      const count = chunkCount(calls[0])
      const rendered: string[] = []
      for (let i = 0; i < count; i++) {
        expect(calls).toHaveLength(i + 1)
        expect(sent(f)).toBe(false)
        expect(f.store.has(key(f))).toBe(false)
        expect(f.bridge.mcpRelay["handlers"].turnOwner?.(f.sid)).toBeUndefined()
        const [note, ...blocks] = calls[i].blocks as any[]
        expect(note.text).toContain(`part ${i + 1} of ${count}`)
        expect(note.text).toMatch(/do not call tools.*reply only with "OK"/i)
        let bytes = Buffer.byteLength(note.text)
        for (const b of blocks) {
          if (b.type === "text") {
            expect(b.text.isWellFormed()).toBe(true)
            bytes += Buffer.byteLength(b.text)
            rendered.push(b.text)
          } else {
            expect(b).toEqual(expectedImage)
            bytes += 8_000
            rendered.push("[image]")
          }
        }
        expect(bytes).toBeLessThanOrEqual(200_000)
        p.send({ sessionUpdate: "agent_thought_chunk", content: text("hidden") })
        p.send({ sessionUpdate: "agent_message_chunk", messageId: "not-a-boundary", content: text("OK") })
        await tick()
        expect(reader.parts.map(part => part.type)).toEqual(["stream-start"])
        expect(calls).toHaveLength(i + 1)
        calls[i].resolve({ stopReason: "end_turn" })
        await waitFor(() => calls.length > i + 1)
      }
      const checkpoint = rendered.join("")
      expect(checkpoint.includes(big.content[0].text)).toBe(true)
      expect(checkpoint.endsWith("earlier attachment[image]<assistant>\nnewest\n</assistant>\n</conversation-checkpoint>")).toBe(true)
      expect(checkpoint.includes("LIVE:")).toBe(false)
      expect(calls[count].blocks).toEqual(latest.content)
      expect(sent(f)).toBe(true)
      expect(f.store.has(key(f))).toBe(false)
      p.send({ sessionUpdate: "agent_message_chunk", content: text("live") })
      const relay = p.wire.execute("live code")
      const parts = await within(reader.finished, 500, "live tools")
      expect(parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["live"])
      const callsOut = parts.filter(part => part.type === "tool-call")
      expect(callsOut).toHaveLength(1)
      const tool = { id: callsOut[0].toolCallId, name: "execute" }
      const continuation = [...rows,
        { role: "assistant", content: [text("live"), { type: "tool-call", ...tool, input: { code: "live code" } }] },
        { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "done" } }] }]
      const tail = await f.lm.doStream(await f.context(continuation, durable(continuation)))
      expect(await relay).toEqual({ content: [text("done")], isError: false })
      ack(p)
      expectStop(await readAll(tail.stream))
      expect(f.store.get(key(f))).toMatchObject({ handoff: false })
      expect(JSON.stringify(f.store.get(key(f)))).not.toContain("not-a-boundary")
    }))

  test("oversized catch-up replays only missed turns and commits just the live answer", () =>
    withPluginFixture(async f => {
      const first = await f.lm.doStream(await f.context([initial], durable([initial])))
      const p = f.procs[0]
      p.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      ack(p)
      await readAll(first.stream)
      const rows = [initial, persistedAnswer, big, { ...persistedAnswer, id: "later" }, latest]
      const next = await f.lm.doStream(await f.context(rows, durable(rows)))
      expect(sent(f)).toBe(false)
      expect(f.store.get(key(f))).toMatchObject({ sync: { interrupted: true } })
      const count = chunkCount(p.promptCalls[1])
      for (let i = 1; i <= count; i++) {
        expect(JSON.stringify(p.promptCalls[i].blocks).includes("inspect")).toBe(false)
        p.send({ sessionUpdate: "agent_message_chunk", content: text("OK") })
        p.promptCalls[i].resolve({ stopReason: "end_turn" })
        await waitFor(() => p.promptCalls.length > i + 1)
      }
      expect(p.promptCalls.at(-1)?.blocks).toEqual(latest.content)
      p.send({ sessionUpdate: "agent_message_chunk", content: text("answer") })
      ack(p)
      expectStop(await readAll(next.stream))
      const after = [...rows, { role: "assistant", id: "answer", content: [text("answer")] }, another]
      const final = await f.lm.doStream(await f.context(after, durable(after)))
      expect(f.newSessionCalls).toBe(1)
      expect(p.promptCalls.at(-1)?.blocks).toEqual(another.content)
      ack(p)
      expectStop(await readAll(final.stream))
    }))

  test.each(["abort", "cancel"])("%s immediately retires a stalled replay, even if the peer ignores the signal", mode =>
    withPluginFixture(async f => {
      const controller = new AbortController()
      const { p, stream } = await open(f, controller.signal)
      let signal: AbortSignal | undefined
      let attempts = 0
      const stalled = Promise.withResolvers<AcpPromptResult>()
      p.prompt = (_id, _blocks, options) => { attempts++; signal = options?.signal; return stalled.promise }
      ack(p)
      await waitFor(() => !!signal)
      if (mode === "abort") {
        controller.abort()
        expect((await promptly(readAll(stream))).at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
      } else await promptly(stream.cancel())
      expect(signal!.aborted).toBe(true)
      expect(p.isClosed).toBe(true)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      stalled.resolve({ stopReason: "end_turn" })
      await tick()
      expect(attempts).toBe(1)
      expect(p.notifyCancelCalls).toEqual([p.promptCalls[0].sessionId])
      expect(sent(f)).toBe(false)
      expect(f.store.has(key(f))).toBe(false)
      const next = await f.primary([another])
      expect(f.newSessionCalls).toBe(2)
      ack(f.procs[1])
      expectStop(await readAll(next.stream))
    }))

  test("an abort racing the last acknowledgement wins over live dispatch", () =>
    withPluginFixture(async f => {
      const controller = new AbortController()
      const { p, stream } = await open(f, controller.signal)
      const count = chunkCount(p.promptCalls[0])
      for (let i = 0; i < count; i++) {
        await waitFor(() => p.promptCalls.length > i)
        p.promptCalls[i].resolve({ stopReason: "end_turn" })
      }
      controller.abort()
      expect((await promptly(readAll(stream))).at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
      await tick()
      expect(p.promptCalls).toHaveLength(count)
      expect(sent(f)).toBe(false)
      expect(f.store.has(key(f))).toBe(false)
    }))

  test.each(["in-place", "replacement"])("failed %s replay cannot be resumed as a synced binding", mode =>
    withPluginFixture(async f => {
      const first = await f.lm.doStream(await f.context([initial], durable([initial])))
      const original = f.procs[0]
      original.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      ack(original)
      expectStop(await readAll(first.stream))
      const prior = f.store.get(key(f)) as any
      const rows = [initial, persistedAnswer, big, { ...persistedAnswer, id: "later" }, latest]
      const role = mode === "replacement" ? { agent: "plan", system: [text("default"), harnessInstruction("new instructions")] } : {}
      const { stream } = await f.lm.doStream(await f.context(rows, durable(rows), providerID, role))
      const p = f.procs.at(-1)!
      const offset = mode === "replacement" ? 0 : 1
      expect(p === original).toBe(mode === "in-place")
      expect(sent(f)).toBe(false)
      p.promptCalls[offset].resolve({ stopReason: "end_turn" })
      await waitFor(() => p.promptCalls.length === offset + 2)
      p.promptCalls.at(-1)!.reject({ acpCode: 429, message: "private" })
      p.exit()
      expectApiFailure(await readAll(stream), 429, /quota exhausted/i)
      expect(sent(f)).toBe(false)
      expect(f.store.get(key(f))).toEqual(mode === "replacement" ? prior :
        { ...prior, sync: { ...prior.sync, interrupted: true } })
      const next = await f.primary([another])
      const fresh = f.procs.at(-1)!
      expect(fresh.promptCalls[0].sessionId).not.toBe(p.promptCalls[offset].sessionId)
      ack(fresh)
      expectStop(await readAll(next.stream))
    }))

  test.each(["max_tokens", "tool_call", "tool_call_update", "permission", "elicitation", "relay", "403", "429"])(
    "%s fails the replay without dispatching or marking the live request", mode =>
      withPluginFixture(async f => {
        const { p, stream } = await open(f)
        ack(p)
        await waitFor(() => p.promptCalls.length === 2)
        const call = p.promptCalls[1]
        if (mode === "permission") {
          const outcome = await p.permission({ sessionId: call.sessionId, toolCall: { name: "mcp_oc_execute", toolCallId: "tool" },
            options: [{ optionId: "once", kind: "allow_once" }] })
          expect(outcome.outcome).toBe("cancelled")
        } else if (mode === "elicitation") {
          const response = await p.processOptions.onElicitation!({ sessionId: call.sessionId, mode: "form", message: "do not ask" })
          expect(response.action).toBe("cancel")
        } else if (mode === "relay") {
          const relay = f.bridge.mcpRelay
          const headers = new Headers({ "Content-Type": "application/json" })
          for (const { name, value } of relay.authHeaders(f.sid)) headers.set(name, value)
          const response = await fetch(relay.urlForSession(f.sid), {
            method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "execute" } }),
          })
          expect(response.ok).toBe(false)
        } else if (mode === "tool_call" || mode === "tool_call_update") {
          p.send({ sessionUpdate: mode, name: "mcp_oc_execute", toolCallId: "tool", status: "pending" })
        } else if (mode === "max_tokens") call.resolve({ stopReason: mode })
        else call.reject({ acpCode: Number(mode), message: "private" })
        const parts = await within(readAll(stream), 500, mode)
        expect(parts.map(part => part.type)).toEqual(["stream-start", "error"])
        expectApiFailure(parts, Number(mode) || 422, /permission denied|quota exhausted|history/i)
        expect(p.isClosed).toBe(true)
        expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
        expect(sent(f)).toBe(false)
        expect(f.store.has(key(f))).toBe(false)
        expect(p.promptCalls).toHaveLength(2)
        expect(f.procs).toHaveLength(1)
      }))
})

describe("split replay publication", () => {
  const key = (f: Fixture) => `antigravity-acp:session:${f.sid}`
  const long = human("long", "old context ".repeat(21_000))
  const live = human("live", "LIVE ONLY ONCE")
  const rows = [long, persistedAnswer, live]
  const legacy = (f: Fixture, signal?: AbortSignal) => {
    f.bridge.updateContextSnapshot(f.sid, hostSnapshot)
    return f.lm.doStream({ prompt: lower(rows), tools: sdkTools(hostTools),
      headers: { "x-opencode-session-id": f.sid }, abortSignal: signal })
  }
  const seed = async (f: Fixture, handoff = false) => {
    const first = await f.open()
    ack(f.procs[0])
    expectStop(await readAll(first.stream))
    const prior = { ...(f.store.get(key(f)) as object), id: "prior", handoff }
    f.store.set(key(f), prior)
    f.procs[0].exit()
    await tick()
    return prior
  }
  const finishHistory = async (p: FakeProc) => {
    const count = Number((p.promptCalls[0].blocks[0] as any).text.match(/part 1 of (\d+)/)?.[1])
    expect(count).toBeGreaterThan(0)
    for (let i = 0; i < count; i++) {
      await waitFor(() => p.promptCalls.length > i)
      p.promptCalls[i].resolve({ stopReason: "end_turn" })
    }
    return count
  }
  const reload = async (f: Fixture, prior: string) => {
    const next = await f.open({ text: "explicit next" })
    const p = f.procs.at(-1)!
    expect(p.promptCalls[0]).toMatchObject({ sessionId: prior, blocks: [text("explicit next")] })
    ack(p)
    expectStop(await readAll(next.stream))
  }
  const expectRetired = (f: Fixture) => {
    const s = f.bridge["sessions"].get(f.sid)!
    expect(s.proc).toBeUndefined()
    expect(s.acpSessionId).toBeUndefined()
    expect(s.cancelledResumeId).toBeUndefined()
    expect(s.deferredSessionId).toBeUndefined()
    expect(s.pendingFreshHandoff).toBeUndefined()
    expect(s.sync).toBeUndefined()
    expect(s.forceFreshStart).toBeUndefined()
    expect(s.relayOwner).toBeUndefined()
  }

  test.each(["empty", "stored"])("legacy chunks never mutate a published ID, even on dispose with broken removal (%s)", mode =>
    withPluginFixture(async f => {
      const prior = mode === "stored" ? await seed(f, true) : undefined
      const storage = (f.bridge as any).ctx.storage
      storage.remove = () => Effect.fail(new Error("cannot remove"))
      const { stream } = await legacy(f)
      const p = f.procs.at(-1)!
      expect(p.promptCalls[0].sessionId).not.toBe(prior?.id)
      expect(f.store.get(key(f))).toEqual(prior)
      await f.bridge.disposeAll()
      await readAll(stream)
      expect(p.isClosed).toBe(true)
      expect(f.store.get(key(f))).toEqual(prior)
    }))

  test("a warm legacy handoff switches peers before the first history-only mutation", () =>
    withPluginFixture(async f => {
      f.bridge.updateContextSnapshot(f.sid, hostSnapshot)
      const small = await f.lm.doStream({
        prompt: lower([initial, persistedAnswer, another]), headers: { "x-opencode-session-id": f.sid },
      })
      const old = f.procs[0]
      old.promptCalls[0].reject({ acpCode: -32603 })
      expect((await readAll(small.stream)).at(-1)?.type).toBe("error")
      const prior = f.store.get(key(f))
      expect(prior).toMatchObject({ handoff: true })
      expect(old.isClosed).toBe(false)
      const { stream } = await legacy(f)
      expect(old.isClosed).toBe(true)
      expect(old.promptCalls).toHaveLength(1)
      expect(f.procs[1].promptCalls[0].sessionId).not.toBe(old.promptCalls[0].sessionId)
      await stream.cancel()
      expect(f.store.get(key(f))).toEqual(prior)
    }))

  test.each(["429", "403", "generic", "cancelled", "abort", "storage"])("legacy live failure %s retires the replay without retry", mode =>
    withPluginFixture(async f => {
      const prior = await seed(f, true)
      const controller = new AbortController()
      const { stream } = await legacy(f, controller.signal)
      const p = f.procs.at(-1)!
      const n = await finishHistory(p)
      await waitFor(() => p.promptCalls.length > n)
      const last = p.promptCalls[n]
      expect(last.blocks).toEqual(live.content)
      expect(last.sessionId).not.toBe(prior.id)
      expect(f.store.get(key(f))).toEqual(prior)
      const storage = (f.bridge as any).ctx.storage
      const set = storage.set
      if (mode === "storage") {
        storage.set = () => Effect.fail(new Error("storage unavailable"))
        last.resolve({ stopReason: "end_turn" })
      } else if (mode === "abort") controller.abort()
      else if (mode === "cancelled") last.resolve({ stopReason: "cancelled" })
      else last.reject({ acpCode: mode === "generic" ? -32603 : Number(mode), message: "private" })
      const parts = await within(readAll(stream), 500, "failed live")
      if (mode === "403" || mode === "429") expectApiFailure(parts, Number(mode), /quota|permission/i)
      if (mode === "storage" || mode === "generic") expectApiFailure(parts, 502, /could not/i)
      expect(p.isClosed).toBe(true)
      expectRetired(f)
      expect(f.store.get(key(f))).toEqual(prior)
      expect(p.promptCalls).toHaveLength(n + 1)
      storage.set = set
      await reload(f, prior.id)
    }))

  test.each(["403", "exit", "unsettled", "missing"])("projected %s leaves no replacement state before reloading the prior binding", mode =>
    withPluginFixture(async f => {
      const prior = await seed(f)
      const { stream } = await f.lm.doStream(await f.context(rows, durable(rows)))
      const p = f.procs.at(-1)!
      const n = await finishHistory(p)
      await waitFor(() => p.promptCalls.length > n)
      if (mode === "403" || mode === "exit") {
        if (mode === "403") p.promptCalls[n].reject({ acpCode: 403 })
        else p.exit()
        expectApiFailure(await readAll(stream), mode === "403" ? 403 : 502, /permission|connection/i)
      } else {
        const relay = p.wire.execute()
        const call = (await readAll(stream)).find(part => part.type === "tool-call")!
        const tool = { id: call.toolCallId, name: call.toolName }
        const messages = [
          { role: "assistant", content: [{ type: "tool-call", ...tool, input: { code: "1" } }] },
          { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "done" } }] },
        ]
        if (mode === "missing") {
          const options = await f.context([another])
          const entered = Promise.withResolvers<void>()
          const unblock = Promise.withResolvers<string>()
          const original = f.bridge["sessionDirectory"]
          f.bridge["sessionDirectory"] = async () => { entered.resolve(); return unblock.promise }
          const abort = new AbortController()
          const opening = f.lm.doStream({ ...options, abortSignal: abort.signal })
          await within(entered.promise, 500, "recovery preflight")
          expectRetired(f)
          abort.abort()
          f.bridge["sessionDirectory"] = original
          unblock.resolve(cwd)
          await expect(opening).rejects.toHaveProperty("name", "AbortError")
          await f.bridge["sessions"].get(f.sid)?.startLock
          expect((await relay).isError).toBe(true)
        } else {
          const tail = await f.primary(messages)
          expect((await relay).isError).toBe(false)
          p.promptCalls[n].resolve({ stopReason: "end_turn" })
          expectStop(await readAll(tail.stream))
          expectRetired(f)
        }
      }
      if (mode !== "missing") expectRetired(f)
      expect(f.store.get(key(f))).toEqual(prior)
      await reload(f, prior.id)
    }))

  test.each(["success", "rollback"])("legacy marker cleanup follows only a confirmed split commit: %s", mode =>
    withPluginFixture(async f => {
      const prior = await seed(f, true)
      const marker = `antigravity-acp:handoff:${f.sid}`
      const pair = { profile: (prior as any).profile, id: prior.id }
      f.store.set(key(f), pair)
      f.store.set(marker, prior.id)
      const { stream } = await legacy(f)
      const p = f.procs.at(-1)!
      const n = await finishHistory(p)
      await waitFor(() => p.promptCalls.length > n)
      expect(f.store.get(marker)).toBe(prior.id)
      if (mode === "rollback") {
        const storage = (f.bridge as any).ctx.storage
        const set = storage.set
        storage.set = (k: string, v: any) => Effect.tap(set(k, v), () =>
          k === key(f) && v.id !== prior.id ? Effect.fail(new Error("write landed but failed")) : Effect.void)
      }
      p.promptCalls[n].resolve({ stopReason: "end_turn" })
      const parts = await readAll(stream)
      if (mode === "success") {
        expectStop(parts)
        expect(f.store.has(marker)).toBe(false)
      } else {
        expectApiFailure(parts, 502, /could not be saved/i)
        expect(f.store.get(key(f))).toEqual(pair)
        expect(f.store.get(marker)).toBe(prior.id)
      }
    }))

  test("tool readers wait abortably for delayed split publication and its detached answer", () =>
    withPluginFixture(async f => {
      const { stream } = await legacy(f)
      const p = f.procs[0]
      const n = await finishHistory(p)
      await waitFor(() => p.promptCalls.length > n)
      const relay = p.wire.execute()
      const call = (await readAll(stream)).find(part => part.type === "tool-call")!
      const s = f.bridge["sessions"].get(f.sid)!
      const turn = s.activeTurn!
      const storage = (f.bridge as any).ctx.storage
      const set = storage.set
      const gate = Promise.withResolvers<void>()
      const entered = Promise.withResolvers<void>()
      storage.set = (k: string, v: unknown) => Effect.flatMap(Effect.promise(() => {
        entered.resolve()
        return gate.promise
      }), () => set(k, v))
      p.send({ sessionUpdate: "agent_message_chunk", content: text("detached answer") })
      p.promptCalls[n].resolve({ stopReason: "end_turn" })
      await waitFor(() => turn.promptSettled)
      // Exercise the detached terminal path without closing the process:
      // transport retirement itself invalidates the candidate binding.
      f.bridge["finalizeTurnStop"](s, turn)
      try {
        await within(entered.promise, 500, "detached publication")
        expect((await relay).isError).toBe(true)
        const opts = { toolCallId: call.toolCallId }
        const abort = new AbortController()
        const waiting = f.open({ ...opts, abortSignal: abort.signal })
        await tick()
        abort.abort()
        await expect(waiting).rejects.toHaveProperty("name", "AbortError")
        let settled = false
        const result = f.open(opts).then(r => { settled = true; return readAll(r.stream) })
        await tick()
        expect(settled).toBe(false)
        gate.resolve()
        const parts = await within(result, 500, "detached result")
        expectStop(parts)
        expect(parts.filter(part => part.type === "text-delta").map(part => part.delta)).toEqual(["detached answer"])
        expect(s.detachedStops).toBeUndefined()
        expect(p.promptCalls).toHaveLength(n + 1)
      } finally { gate.resolve() }
    }))

  test("a successful legacy replay publishes once and restarts thin", () =>
    withPluginFixture(async f => {
      const { stream } = await legacy(f)
      const p = f.procs[0]
      const n = await finishHistory(p)
      await waitFor(() => p.promptCalls.length > n)
      expect(f.store.has(key(f))).toBe(false)
      p.promptCalls[n].resolve({ stopReason: "end_turn" })
      expectStop(await readAll(stream))
      const id = p.promptCalls[n].sessionId
      expect(f.store.get(key(f))).toMatchObject({ id, handoff: false })
      p.exit()
      await tick()
      await reload(f, id)
    }))

  test.each(["config", "abort", "cancel"])("%s during the final directory check cannot publish or dispatch", mode =>
    withPluginFixture(async f => {
      const prior = await seed(f)
      const controller = new AbortController()
      const { stream } = await f.lm.doStream({ ...await f.context(rows, durable(rows)), abortSignal: controller.signal })
      const p = f.procs.at(-1)!
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<string>()
      const original = f.bridge["sessionDirectory"]
      f.bridge["sessionDirectory"] = async () => { entered.resolve(); return gate.promise }
      const n = await finishHistory(p)
      await within(entered.promise, 500, "directory")
      if (mode === "config") p.send({ sessionUpdate: "current_mode_update", currentModeId: "plan" })
      else if (mode === "abort") controller.abort()
      else await stream.cancel()
      f.bridge["sessionDirectory"] = original
      gate.resolve(cwd)
      if (mode !== "cancel") expect((await within(readAll(stream), 500, "invalidated")).at(-1)?.type).toBe("error")
      await tick()
      expect(p.promptCalls).toHaveLength(n)
      expect(f.store.get(key(f))).toEqual(prior)
      await reload(f, prior.id)
    }))

  test.each(["abort", "cancel", "reset", "delete", "config", "dispose"])("%s during delayed publication cannot resurrect a replacement", mode =>
    withPluginFixture(async f => {
      const prior = await seed(f)
      const controller = new AbortController()
      const { stream } = await f.lm.doStream({ ...await f.context(rows, durable(rows)), abortSignal: controller.signal })
      const p = f.procs.at(-1)!
      const storage = (f.bridge as any).ctx.storage
      const original = storage.set
      const gate = Promise.withResolvers<void>()
      let writes = 0
      storage.set = (k: string, v: any) => {
        if (k !== key(f) || v.id === prior.id) return original(k, v)
        writes++
        return Effect.flatMap(Effect.promise(() => gate.promise), () => original(k, v))
      }
      const n = await finishHistory(p)
      await waitFor(() => !!writes || p.promptCalls.length > n)
      try {
        expect(writes).toBe(0) // no vulnerable write window before dispatch
        expect(p.promptCalls[n].blocks).toEqual(live.content)
        p.promptCalls[n].resolve({ stopReason: "end_turn" })
        await waitFor(() => writes > 0)
        expect(f.store.get(key(f))).toEqual(prior)
        const late = ["reset", "delete", "dispose"].includes(mode) ? f.lm.doStream({
          headers: { "x-opencode-session-id": f.sid },
          prompt: [{ role: "tool", content: [{ type: "tool-result", toolCallId: "late", toolName: "execute",
            output: { type: "text", value: "done" } }] }],
        }) : undefined
        let shutdown: Promise<unknown> | undefined
        if (mode === "abort") controller.abort()
        if (mode === "cancel") await stream.cancel()
        if (mode === "reset") shutdown = f.bridge.resetSession(f.sid)
        if (mode === "delete") shutdown = f.bridge.deleteSession(f.sid)
        if (mode === "dispose") shutdown = f.bridge.disposeAll()
        if (mode === "config") p.send({ sessionUpdate: "current_mode_update", currentModeId: "plan" })
        const queued = mode === "cancel" ? reload(f, prior.id) : undefined
        if (queued) {
          await tick()
          expect(f.procs).toHaveLength(2)
        }
        gate.resolve()
        await shutdown
        if (late) expect((await readAll((await late).stream)).at(-1)).toMatchObject({
          finishReason: { raw: mode === "dispose" ? "plugin_disposed" : "stale_request" },
        })
        if (mode !== "cancel") await within(readAll(stream), 500, "invalidated write")
        await f.bridge["sessions"].get(f.sid)?.startLock
        expect(f.store.get(key(f))).toEqual(mode === "reset" || mode === "delete" ? undefined : prior)
        expect(p.promptCalls).toHaveLength(n + 1)
        if (queued) await queued
        else if (!shutdown) await reload(f, prior.id)
      } finally { gate.resolve() }
    }))
})

test("batch4: aborting session/fork releases the start lock and allows reset", async () => {
  const entered = Promise.withResolvers<void>()
  await withPluginFixture(async f => {
    const run = async (rows: Projected[], value: string) => {
      const response = await f.lm.doStream(await f.context(rows, durable(rows)))
      const p = f.procs.at(-1)!
      p.send({ sessionUpdate: "agent_message_chunk", messageId: `step-${rows.length}`, content: text(value) })
      ack(p)
      expectStop(await readAll(response.stream))
    }
    await run([initial], "previous answer")
    await run([initial, persistedAnswer, human("other")], "other answer")
    const rows = [initial, persistedAnswer, human("new")]
    const abort = new AbortController()
    const result = Promise.resolve(f.lm.doStream({ ...await f.context(rows, durable(rows)), abortSignal: abort.signal }))
    await within(entered.promise, 1500, "fork entry")
    abort.abort()
    await expect(result).rejects.toMatchObject({ name: "AbortError" })
    await waitFor(() => !f.bridge.getState(f.sid).starting)
    expect(f.procs.at(-1)?.isClosed).toBe(true)
    expect((await f.bridge.resetIdleSession(f.sid)).busy).toBe(false)
  }, { onFork: () => entered.resolve() })
})

test.each(["before", "after"])("fork isolation: explicitly abort A %s B requests the setup lock", async mode => {
  const entered = Promise.withResolvers<void>()
  let forks = 0
  await withPluginFixture(async f => {
    const context = (rows: Projected[]) => f.context(rows, durable(rows))
    for (const [rows, answer] of [
      [[initial], "previous answer"],
      [[initial, persistedAnswer, human("later")], "later answer"],
    ] as const) {
      const turn = await f.lm.doStream(await context([...rows]))
      const worker = f.procs.at(-1)!
      worker.send({ sessionUpdate: "agent_message_chunk", messageId: `step-${rows.length}`, content: text(answer) })
      ack(worker)
      expectStop(await readAll(turn.stream))
    }
    const abort = new AbortController()
    const a = Promise.resolve(f.lm.doStream({
      ...await context([initial, persistedAnswer, human("losing-A")]), abortSignal: abort.signal,
    }))
    await within(entered.promise, 1500, "A entered session/fork")
    const losing = f.procs.at(-1)!
    // Prepare B first so the explicit abort and the new request contend
    // for the same lock, with no intervening microtask to drain it.
    const options = await context([human("winning-B")])
    const reason = new DOMException("only A was cancelled", "AbortError")
    if (mode === "before") abort.abort(reason)
    const b = Promise.resolve(f.lm.doStream(options))
    if (mode === "after") {
      await tick()
      expect(losing.isClosed).toBe(false)
      expect(f.procs).toHaveLength(2)
      abort.abort(reason)
    }
    const [first, second] = await within(Promise.allSettled([a, b]), 2000, "successor setup")
    expect(first).toEqual({ status: "rejected", reason })
    if (second.status !== "fulfilled") throw second.reason
    expect(losing.isClosed).toBe(true)
    expect(losing.promptCalls).toHaveLength(0)
    expect(forks).toBe(1)
    expect(f.procs).toHaveLength(3)
    const winner = f.procs.at(-1)!
    expect(winner.promptCalls.map(call => call.blocks)).toEqual([[text("winning-B")]])
    winner.send({ sessionUpdate: "agent_message_chunk", content: text("B answered") })
    ack(winner)
    const parts = await readAll(second.value.stream)
    expectStop(parts)
    expect(parts.some(p => p.type === "text-delta" && p.delta === "B answered")).toBe(true)
  }, { onFork: () => { forks++; entered.resolve() } })
})

test("host history: cached relay wrappers cannot survive interrupted parked-tool rebuild", () =>
  withPluginFixture(async f => {
    const step = await detached(f, initial, undefined, undefined, durable([initial]))
    expect(f.store.get(`antigravity-acp:session:${f.sid}`)).toMatchObject({ sync: { interrupted: true } })
    expect(step.proc.wire.listings).toBe(1)
    const row = human("cp", "<conversation-checkpoint>\n<summary>\nRead succeeded. Finish the answer.\n</summary>\n</conversation-checkpoint>")
    const opts = await f.context([row], [{ id: "cp", type: "compaction", reason: "auto",
      status: "completed", summary: "Read succeeded. Finish the answer." } as Stored])
    const stream = await within(Promise.resolve(f.lm.doStream(opts)), 500, "checkpoint handoff")
    expect((await step.relay).isError).toBe(true)
    expect(f.newSessionCalls).toBe(2)
    expect(f.procs).toHaveLength(2)
    const fresh = f.procs[1]
    expect(step.proc.isClosed).toBe(true)
    expect(fresh.wire.listings).toBe(1)
    await expect(step.proc.wire.list()).rejects.toThrow("Relay tools/list failed")
    expect(step.proc.promptCalls).toHaveLength(1)
    const prompt = JSON.stringify(fresh.promptCalls[0].blocks)
    expect(prompt).toContain("Read succeeded. Finish the answer.")
    expect(prompt).not.toMatch(/execute|tool-call|inspect/)
    const code = 'return search({namespace:"opencode.session"})'
    const result = fresh.wire.execute(code)
    const parts = await within(readAll(stream.stream), 500, "wrapper approval")
    const calls = parts.filter(p => p.type === "tool-call")
    expect(calls).toHaveLength(1)
    expect(JSON.parse(calls[0].input)).toEqual({ code })
    const tool = { id: calls[0].toolCallId, name: "execute" }
    const tail = await f.primary([{ role: "assistant", content: [{ type: "tool-call", ...tool, input: { code } }] },
      { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "once" } }] }])
    expect(await result).toEqual({ isError: false, content: [text("once")] })
    ack(fresh)
    expectStop(await readAll(tail.stream))
    const next = await f.primary([human("later")])
    expect(fresh.promptCalls[1].sessionId).toBe(fresh.promptCalls[0].sessionId)
    ack(fresh)
    expectStop(await readAll(next.stream))
  }))

test("host history: unlisted relay denial recovers with a fresh child and same-ID resume on the next request", () =>
  withPluginFixture(async f => {
    const file = path.join(root, "denial-reasons.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
    const first = await f.primary([initial])
    const old = f.procs[0]
    await expect(old.wire.execute()).rejects.toThrow("Relay wrapper denied")
    ack(old)
    const denied = await readAll(first.stream)
    expect(hasStatus(denied, /relay_unlisted/)).toBe(true)
    expect(denied.filter(p => p.type === "tool-call")).toHaveLength(0)
    const next = await f.primary([another])
    const fresh = f.procs[1]
    expect(fresh.wire.listings).toBe(1)
    expect(fresh.promptCalls[0].sessionId).toBe(old.promptCalls[0].sessionId)
    expect(old.isClosed).toBe(true)
    await expect(old.wire.list()).rejects.toThrow("Relay tools/list failed")
    const toolCall = { toolCallId: "fresh", name: "mcp_oc_execute" }
    const request = { sessionId: fresh.promptCalls[0].sessionId, toolCall, options: [
      { optionId: "once", name: "Allow once", kind: "allow_once" as const },
    ] }
    fresh.send({ sessionUpdate: "tool_call", ...toolCall, status: "pending" })
    expect(await fresh.permission(request)).toEqual({ outcome: "selected", optionId: "once" })
    expect(await fresh.permission(request)).toEqual({ outcome: "cancelled" })
    ack(fresh)
    expect(hasStatus(await readAll(next.stream), /observation_spent/)).toBe(true)
    expect(fs.readFileSync(file, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual(
      ["relay_unlisted", "observation_spent"].map(kind => ({
        name: "harness_denial", kind, rawInput: null, mappedTo: "blocked",
      })))
  }, { skipFirstList: true }))

test("Neon #3: a sole cancelled dispatch keeps its stop and cannot survive a restart as a settled prefix", () =>
  withPluginFixture(async f => {
    const key = `antigravity-acp:session:${f.sid}`
    const main = await f.lm.doStream(await f.context([initial], durable([initial])))
    expect(f.store.get(key)).toMatchObject({ sync: { interrupted: true } })
    const proc = f.procs[0]
    proc.send({ sessionUpdate: "agent_message_chunk", messageId: "point", content: text("partial") })
    proc.promptCalls[0].resolve({ stopReason: "cancelled", usage: { inputTokens: 12, outputTokens: 2 } })
    const parts = await readAll(main.stream)
    expectStop(parts)
    expect(parts.at(-1)).toMatchObject({
      finishReason: { raw: "cancelled" }, usage: { inputTokens: { total: 12 }, outputTokens: { total: 2 } },
    })
    const binding = f.store.get(key) as any
    expect(binding.sync.interrupted).toBe(true)
    expect(binding.sync.groups.some((g: any) => g.boundary)).toBe(false)
  }))

test("batch4: prior compactions survive side requests and invalid roles are never stringified", () =>
  withPluginFixture(async f => {
    for (const name of ["compaction", "generate", "title"]) {
      const input: any = { sessionID: f.sid, model: { providerID }, options: {}, tools: {},
        ...(name !== "title" && { agent: "build" }), system: [text("default")],
        messages: [{ role: "assistant", content: [{ type: "compaction", text: "prior marker" }] }] }
      await Effect.runPromise(f.regs.find(r => r.name === name)!.fn(input))
      expect(input.messages[0].content[0].text).toBe("[Prior conversation summary]\nprior marker")
      if (name !== "title") {
        expect(input.options.acpAuxiliaryInvalid).toBe(true)
        expect(input.system).toEqual([])
      }
    }
  }, { agentGet: () => Effect.succeed({ data: { id: "build", system: Object.create(null) } }) }))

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
    expect(JSON.stringify(input.messages)).toMatch(/\[Assistant tool call\]: execute\(.*PRIVATE_ARGS.*\[Tool result \(execute\)\]: verified fact/)
    expect(JSON.stringify(input.messages)).not.toMatch(/PRIVATE_BYTES|PRIVATE_SYSTEM/)
  }))

test("auxiliary tool images survive Core's separate Media.Asset constructor", () =>
  withPluginFixture(async f => {
    // The installed plugin and the host each load their own copy of @opencode/ai.
    const host = path.join(root, "host")
    fs.cpSync(path.dirname(fileURLToPath(import.meta.resolve("@opencode/ai/effect"))), host, { recursive: true })
    fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(root, "node_modules"), "dir")
    const core = await import(path.join(host, "effect.js"))
    expect(core.Media.Asset).not.toBe(Media.Asset)
    const file = { type: "file", mime: "image/webp", name: "frame.webp", uri: "data:image/webp;base64,UklGRg==" }
    const tool = { role: "tool", content: [{ type: "tool-result", id: "read-1", name: "read",
      result: { type: "content", value: [text("frame"), file] } }] }
    for (const kind of ["compaction", "generate", "title"] as const) {
      const input: any = { sessionID: f.sid, model: { providerID }, system: [], messages: [tool] }
      await Effect.runPromise(f.regs.find(r => r.name === kind)!.fn(input))
      const messages = input.messages.map(core.Message.make)
      const blocks = auxiliaryBlocks(kind, lower([...messages, human("request")]))
      expect(blocks.filter(b => b.type !== "text")).toEqual([
        { type: "image", mimeType: file.mime, data: "UklGRg==" },
      ])
      const assets = [core.Media.base64("AQID", "image/jpeg"), core.Media.bytes(new Uint8Array([1]), "application/pdf"),
        core.Media.url("https://example.invalid/video.mp4", { mediaType: "video/mp4" })]
      input.messages = [{ role: "user", content: assets.map(media => ({ type: "media", media })) }]
      await Effect.runPromise(f.regs.find(r => r.name === kind)!.fn(input))
      const parts = core.Message.make(input.messages[0]).content.filter((p: any) => p.type === "media")
      assets.forEach((asset, i) => expect(parts[i].media).toBe(asset))
    }
  }))

test.each(["compaction", "generate", "title"] as const)("auxiliary %s: inline files stay with their tool and never displace the host request", kind =>
  withPluginFixture(async f => {
    const local = { [providerID]: { localStatus: true } }
    const file = (uri: string) => ({ type: "file", mime: "image/png", name: "shot.png", uri })
    const result = (id: string, uri: string) => ({ type: "tool-result", id, name: "read",
      result: { type: "content", value: [text(id), file(uri), file("https://example.invalid/remote.png")] } })
    const template = "  Host request\n"
    const nudge = "\nHost follow-up  "
    const input: any = {
      sessionID: f.sid, model: { providerID }, options: {}, system: [], messages: [
        { role: "assistant", providerMetadata: local, content: [text("local row")] },
        { role: "assistant", content: [text("answer"), { ...text("local part"), native: local }] },
        { role: "tool", content: [result("first", "data:image/jpeg;charset=utf-8;base64,AQID"), result("second", "BAUG")] },
        human("prior", template),
        ...(kind === "compaction" ? [] : [human("request", nudge)]),
      ],
    }
    await Effect.runPromise(f.regs.find(r => r.name === kind)!.fn(input))
    const files = input.messages.flatMap((m: Projected) => m.content.flatMap(p =>
      p.type === "tool-result" ? p.result.value : []))
    expect(files).toEqual(["AQID", "BAUG"].map(data => file(`data:image/png;base64,${data}`)))
    const suffix = kind === "compaction" ? [human("request", template), human("retry", nudge)] : []
    const blocks = auxiliaryBlocks(kind, lower([...input.messages, ...suffix]))
    const raw = kind === "compaction" ? [text(template), text("\n\n"), text(nudge)] : [text(nudge)]
    expect(blocks.slice(-raw.length)).toEqual(raw)
    const history = blocks.slice(0, -raw.length).map(b => b.type === "text" ? b.text : `[${b.type}]`).join("")
    expect(history).toMatch(/^<assistant>\nanswer\n<\/assistant>\n\n<tool>\n.*first.*\[image\].*second.*\[image\]\n<\/tool>/s)
    expect(history.endsWith(`<user>\n${template}\n</user>\n\n`)).toBe(true)
    expect(history).not.toMatch(/local row|local part|AQID|BAUG|example\.invalid|data:image/)
    expect(blocks.filter(b => b.type !== "text")).toEqual(["AQID", "BAUG"].map(data =>
      ({ type: "image", mimeType: "image/png", data })))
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
    const summary = streamedText(f, {
      headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": "compaction" },
      providerOptions: { [providerID]: input.options }, prompt: lower([...input.messages, human("summary")]),
    })
    await waitFor(() => !!f.procs[1]?.promptCalls.length, 500)
    expect(f.procs[1].promptCalls[0].sessionId).not.toBe(proc.promptCalls[0].sessionId)
    const body = "## Objective\n- Verify project totals."
    f.procs[1].send({ sessionUpdate: "agent_message_chunk", content: text(body) })
    ack(f.procs[1])
    expect(await summary).toBe(body)
    const checkpoint = human("checkpoint", `<conversation-checkpoint>\n<summary>\n${body}\n</summary>\n<recent-context>\n${"tail ".repeat(5000)}END\n</recent-context>\n</conversation-checkpoint>`)
    const extra = reason === "auto" ? [] : [human("later")]
    const raw = [{ id: checkpoint.id, type: "compaction", reason, status: "completed", summary: body }, ...durable(extra)]
    const follow = await f.lm.doStream(await f.context([checkpoint, ...extra], raw))
    const replacement = f.procs[2]
    const newCall = replacement.promptCalls[0]
    expect(newCall.sessionId).not.toBe(proc.promptCalls[0].sessionId)
    expect(JSON.stringify(newCall.blocks)).toMatch(/Verify project totals.*END/)
    expect(JSON.stringify(newCall.blocks)).not.toMatch(/\/compact|previous answer/)
    if (extra.length) expect(newCall.blocks.at(-1)).toEqual(text("later"))
    ack(replacement)
    expectStop(await readAll(follow.stream))
  }))

test.each(["legacy string", "profile pair", "atomic persona"])(
  "ordinary upgrade from %s handles a follow-up, side requests and a context change", format =>
  withPluginFixture(async f => {
    const key = `antigravity-acp:session:${f.sid}`
    const id = "installed-session"
    const system = format === "atomic persona" ? [text("default"), harnessInstruction("INITIAL_RULE")] : []
    const profile = harnessProfileId(harnessPersona(undefined, system, cwd))
    f.store.set(key, format === "legacy string" ? id : format === "profile pair" ? { profile, id } :
      { id, profile, handoff: false,
        project: createHash("sha256").update(cwd).digest("hex") })
    const request = async (messages: Projected[], rules = system) =>
      f.lm.doStream(await f.context(messages, undefined, providerID, { system: rules }))
    const first = await request([human("earlier"), persistedAnswer, initial])
    const proc = f.procs[0]
    const current = proc.promptCalls[0].sessionId
    const resume = format !== "legacy string"
    expect(current === id).toBe(resume)
    expect(JSON.stringify(proc.promptCalls[0].blocks).includes("previous answer")).toBe(!resume)
    proc.send({ sessionUpdate: "agent_message_chunk", content: text("working") })
    ack(proc)
    const original = await readAll(first.stream)
    expectStop(original)
    expect(original.filter(p => p.type === "text-delta").at(-1)).toMatchObject({ delta: "working" })
    const followUp = await request([initial, persistedAnswer, another])
    await waitFor(() => proc.promptCalls.length === 2, 500)
    expect(proc.promptCalls[1]).toMatchObject({ sessionId: current, blocks: [text("same")] })
    const before = structuredClone(f.store.get(key))
    for (const kind of ["title", "generate"]) {
      const count = f.procs.length
      const answer = streamedText(f, { prompt: lower([human("aux", kind)]),
        headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": kind } })
      await waitFor(() => !!f.procs[count]?.promptCalls.length, 500)
      const worker = f.procs[count]
      expect(worker.promptCalls[0].sessionId).not.toBe(current)
      worker.send({ sessionUpdate: "agent_message_chunk", content: text("answer") })
      ack(worker)
      expect(await answer).toBe("answer")
      expect(f.store.get(key)).toEqual(before)
    }
    ack(proc)
    expectStop(await readAll(followUp.stream))
    const last = await request([human("next")], [text("default"), harnessInstruction("NEW_RULE")])
    const replacement = f.procs.at(-1)!
    expect(proc.isClosed).toBe(true)
    expect(replacement.processOptions.harnessContext).toContain("NEW_RULE")
    expect(replacement.promptCalls[0].sessionId).not.toBe(current)
    expect(replacement.promptCalls[0].blocks).toEqual([text("next")])
    ack(replacement)
    expectStop(await readAll(last.stream))
    expect(f.store.get(key)).toMatchObject({ id: replacement.promptCalls[0].sessionId, handoff: false })
    expect(proc.cancelCalls).toHaveLength(0)
  }))

describe("parked primary recovery", () => {
  test.each(["pending", "accepted"])("second tool abort: a %s background reply determines whether the prefix is safe", outcome =>
    withPluginFixture(async f => {
      const step = await detached(f, initial, { type: "text", value: "first result" }, undefined, durable([initial]))
      const { proc } = step
      const rows: Projected[] = [...step.messages, { role: "system", content: [text("PARKED_GUIDANCE")] }]
      const resumed = await f.lm.doStream(await f.context(rows, durable(rows)))
      expect(await within(step.relay, 500, "first result")).toMatchObject({ isError: false })
      expect(proc.promptCalls).toHaveLength(2)
      const second = proc.wire.execute("second")
      const parts = await within(readAll(resumed.stream), 500, "second tool boundary")
      const call = parts.find(p => p.type === "tool-call")!
      const tool = { id: call.toolCallId, name: call.toolName }
      rows.push(
        { role: "assistant", content: [{
          type: "tool-call", ...tool, input: JSON.parse(String(call.input)), providerMetadata: call.providerMetadata,
        }] },
        { role: "tool", content: [{
          type: "tool-result", ...tool, result: { type: "error", value: { error: { type: "aborted" } } },
        }] },
        another,
      )
      if (outcome === "accepted") {
        proc.promptCalls[1].resolve({ stopReason: "end_turn" })
        await tick()
      }
      const opening = Promise.resolve(f.lm.doStream(await f.context(rows, durable(rows))))
      expect(await within(second, 500, "aborted result")).toMatchObject({ isError: true })
      expect(proc.cancelCalls).toEqual([proc.promptCalls[0].sessionId])
      expect(step.session.activeTurn).toBeUndefined()
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      if (outcome === "pending") {
        await tick()
        expect(proc.promptCalls).toHaveLength(2)
        proc.promptCalls[1].reject(Object.assign(new Error("rejected after abort"), { acpCode: -32603 }))
      }
      const next = await within(opening, 1500, "aborted recovery")
      const current = f.procs.at(-1)!
      const blocks = current.promptCalls.at(-1)!.blocks
      expect(current === proc).toBe(outcome === "accepted")
      expect(JSON.stringify(blocks)).toContain("aborted")
      expect(JSON.stringify(blocks).match(/PARKED_GUIDANCE/g) ?? []).toHaveLength(outcome === "pending" ? 1 : 0)
      expect(blocks.at(-1)).toEqual(text("same"))
      ack(current)
      expectStop(await readAll(next.stream))
    }))

  test.each(["aborted", "failure", "text"])("%s tool result survives lossy host lowering", mode =>
    withPluginFixture(async f => {
      const value = { error: { type: mode === "failure" ? "failure" : "aborted" } }
      const result = mode === "text" ? { type: "text", value: JSON.stringify(value) } : { type: "error", value }
      const step = await detached(f, initial, result)
      const { proc, session, turn } = step
      const options = await f.context([...step.messages, another])
      // The SDK erases the distinction; only the matched host result may authorize a restart.
      expect(options.prompt[2]).toMatchObject({ content: [{ output: { type: "text", value: JSON.stringify(value) } }] })
      const next = Promise.resolve(f.lm.doStream(options))
      if (mode === "aborted") {
        expect(await within(step.relay, 500, "release aborted call")).toMatchObject({
          isError: true, content: [text("OpenCode stopped the tool step.")],
        })
        expect(proc.cancelCalls).toEqual(["acp-session-1"])
        expect(proc.promptCalls).toHaveLength(1)
        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
        await within(next, 500, "fresh turn after tool abort")
        expect(session.activeTurn).not.toBe(turn)
        expect(proc.promptCalls[1].blocks.at(-1)).toEqual(text("same"))
      } else {
        await waitFor(() => proc.promptCalls.length === 2)
        expect(proc.cancelCalls).toEqual([])
        expect(session.activeTurn).toBe(turn)
        expect(proc.promptCalls[1].blocks).toEqual([text("same")])
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        expect(await within(step.relay, 500, "ordinary tool result")).toEqual({
          isError: mode === "failure", content: [text(JSON.stringify(value))],
        })
      }
      ack(proc)
      expectStop(await readAll((await next).stream))
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      const duplicate = await f.lm.doStream(options)
      expect((await readAll(duplicate.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(proc.promptCalls).toHaveLength(2)
    }))

  test.each(["fails", "aborts"])("Neon #7: an aborted tool stays interrupted when replacement setup %s before dispatch", mode =>
    withPluginFixture(async f => {
      const result = { type: "error", value: { error: { type: "aborted" } } }
      const step = await detached(f, initial, result, undefined, durable([initial]))
      const { proc, session } = step
      const key = `antigravity-acp:session:${f.sid}`
      const binding = { id: proc.promptCalls[0].sessionId, sync: { interrupted: true } }
      expect(f.store.get(key)).toMatchObject(binding)
      expect(session.sync).toMatchObject(binding.sync)

      // Let cancellation settle, then fail inside actual model selection on
      // the still-live child, before the replacement can commit a checkpoint.
      const abort = new AbortController()
      const selections: string[] = []
      proc.wire.on("session/set_config_option", ({ configId, value }) => {
        selections.push(`${configId}=${value}`)
        if (mode === "aborts") return abort.abort()
        throw new Error("selection failed")
      })
      const rows = [...step.messages, another]
      const model = f.bridge.createLanguageModel("claude-opus-5-5")
      const next = Promise.resolve(model.doStream({ ...await f.context(rows, durable(rows)), abortSignal: abort.signal }))
      expect(await within(step.relay, 1500, "aborted tool release")).toMatchObject({ isError: true })
      expect(proc.cancelCalls).toEqual([binding.id])
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      if (mode === "aborts") {
        await expect(within(next, 1500, "aborted setup")).rejects.toHaveProperty("name", "AbortError")
      } else {
        const response = await within(next, 1500, "failed setup")
        expectApiFailure(await readAll(response.stream), 422, /model selection request failed/i)
      }
      await tick()
      expect(selections).toEqual(["model=claude-opus-5-5"])
      expect(session.activeTurn).toBeUndefined()
      expect(session.proc).toBe(proc)
      expect(proc.isClosed).toBe(false)
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.store.get(key)).toMatchObject(binding)
      expect(session.sync).toMatchObject(binding.sync)
    }))

  test.each(["success", "quota"])("Neon #7: same-worker recovery commits the interrupted prefix only on success (%s)", mode =>
    withPluginFixture(async f => {
      const result = { type: "error", value: { error: { type: "aborted" } } }
      const { proc, session, messages, relay } = await detached(f, initial, result, undefined, durable([initial]))
      const rows = [...messages, another]
      const key = `antigravity-acp:session:${f.sid}`
      const opening = Promise.resolve(f.lm.doStream(await f.context(rows, durable(rows))))
      expect(await within(relay, 1500, "release abandoned tool")).toMatchObject({ isError: true })
      expect(session.sync.interrupted).toBe(true)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const next = await within(opening, 1500, "same-worker recovery")
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      const recovery = proc.promptCalls[1]
      expect(recovery.sessionId).toBe(proc.promptCalls[0].sessionId)
      // The live worker knows the original prompt, but not the aborted result.
      expect(JSON.stringify(recovery.blocks)).not.toContain("inspect")
      expect(JSON.stringify(recovery.blocks)).toMatch(/\[Tool error \(execute\)\]: .*aborted/)
      expect(recovery.blocks.at(-1)).toEqual(text("same"))
      expect(session.sync.interrupted).toBe(true)
      expect(f.store.get(key)).toMatchObject({ sync: { interrupted: true } })
      if (mode === "quota") recovery.reject(Object.assign(new Error("quota"), { acpData: { code: 429 } }))
      else recovery.resolve({ stopReason: "end_turn" })
      const parts = await within(readAll(next.stream), 1500, "recovery result")
      if (mode === "quota") expectApiFailure(parts, 429, /quota/i)
      else expectStop(parts)
      expect(session.sync.interrupted ?? false).toBe(mode === "quota")
      expect(f.store.get(key)).toMatchObject({ sync: session.sync })
    }))

  test.each(["absent", "wrong ID", "absent with user"])("%s result rebuilds once in the same request", mode =>
    withPluginFixture(async f => {
      const step = await detached(f)
      const [user, call, result] = step.messages
      const rows: Projected[] = [user, call]
      if (mode === "wrong ID") rows.push({ role: "tool", content: [{ ...result.content[0], id: "other" }] })
      if (mode === "absent with user") rows.push(attached)
      const options = await f.context(rows)
      const next = await within(Promise.resolve(f.lm.doStream(options)), 500, "inline rebuild")
      expect(await step.relay).toMatchObject({ isError: true })
      expect(step.proc.isClosed).toBe(true)
      expect(f.newSessionCalls).toBe(2)
      const fresh = f.procs[1]
      expect(fresh.promptCalls).toHaveLength(1)
      const blocks = fresh.promptCalls[0].blocks
      const evidence = JSON.stringify(blocks)
      expect(evidence).toContain("<conversation-checkpoint>")
      expect(evidence).toContain("[Assistant tool call]: execute(")
      expect(evidence).not.toContain(result.content[0].id)
      expect(evidence).toContain("inspect")
      if (mode === "absent with user") expect(blocks.slice(-2)).toEqual([text("same"), expectedImage])
      fresh.send({ sessionUpdate: "agent_message_chunk", content: text("recovered") })
      ack(fresh)
      const parts = await readAll(next.stream)
      expectStop(parts)
      expect(parts.some(p => p.type === "tool-call")).toBe(false)
      expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["recovered"])
      const repeat = await f.primary(rows)
      expect((await readAll(repeat.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_tool_step" } })
      expect(fresh.promptCalls).toHaveLength(1)
    }))
})

function gateSetup(f: Fixture) {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const bridge = f.bridge as any
  const ensure = bridge.ensureAcpSession
  bridge.ensureAcpSession = async (...args: unknown[]) => {
    bridge.ensureAcpSession = ensure
    entered.resolve()
    await release.promise
    return ensure.apply(bridge, args)
  }
  return { entered: entered.promise, release: release.resolve }
}

describe("primary replay fences", () => {
  test("reset during setup preserves dispatch and steering ownership", () =>
    withPluginFixture(async (f) => {
      const gate = gateSetup(f)
      const opening = f.primary([initial])
      await within(gate.entered, 500, "first setup")
      await f.bridge.resetSession(f.sid)
      gate.release()
      const first = await within(opening, 500, "transparent retry")
      const proc = f.procs[0]
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      const opts = await f.context([initial, persistedAnswer, another])
      expect(opts.prompt[0]).toMatchObject({ role: "user", content: [text("inspect")] })
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      expect(proc.cancelCalls).toEqual([])
      ack(proc)
      expectStop(await readAll(first.stream))
      const second = await f.lm.doStream(opts)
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

  test.each(["interrupt", "failed", "abort", "reset"])("%s retains the already dispatched human ID", (reason) =>
    withPluginFixture(async (f) => {
      const abort = new AbortController()
      const first = await f.primary([initial], abort.signal)
      const proc = f.procs[0]
      expect(proc.promptCalls[0].blocks).toEqual([text("inspect")])
      if (reason === "interrupt") await f.emit("session.execution.interrupted", { sessionID: f.sid, reason: "user" })
      else if (reason === "failed") await f.emit("session.execution.failed", { sessionID: f.sid })
      else if (reason === "abort") abort.abort()
      else if (reason === "reset") await f.bridge.resetSession(f.sid)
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

  test("the next context does not revive a verified but unsent prompt", () =>
    withPluginFixture(async (f) => {
      const blocked = human("msg_blocked", "never resend")
      const opts = await f.context([blocked])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([blocked.id])
      const marker = { role: "assistant", id: "msg_local", content: [
        { ...text("not dispatched"), providerMetadata: { [providerID]: { localStatus: true } } },
      ] }
      expect(f.bridge.steering.delivery(f.sid, opts)?.ids).toEqual([blocked.id])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      const ready = await f.context([blocked, marker, another])
      expect(ready.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      expect(f.bridge.steering.delivery(f.sid, ready)?.ids).toEqual([another.id])
    }))
})

describe("overlapping primary replies", () => {
  test("an ID-only native mutation fences the prior clean checkpoint before background rejection", () =>
    withPluginFixture(async f => {
      const warm = [human("warm")]
      const first = await f.lm.doStream(await f.context(warm, durable(warm)))
      ack(f.procs[0])
      expectStop(await readAll(first.stream))
      await f.bridge["bindingWrites"].get(f.sid)
      await tick()
      const key = `antigravity-acp:session:${f.sid}`
      const session = f.bridge["sessions"].get(f.sid)!
      const before = structuredClone(session.sync!)
      const expectSync = (expected: typeof before) => {
        expect(session.sync).toEqual(expected)
        expect((f.store.get(key) as { sync: typeof before }).sync).toEqual(expected)
      }
      expect(before.groups.length).toBeGreaterThan(0)
      expect(before.interrupted).not.toBe(true)
      expectSync(before)
      const { turn, proc, messages, relay } = await detached(f)
      expect(turn.history).toBeUndefined()
      const fenced = { ...before, interrupted: true }
      expectSync(fenced)
      const response = await f.primary([...messages, { role: "system", content: [text("NEW_GUIDANCE")] }])
      expect(await within(relay, 500, "tool result")).toMatchObject({ isError: false })
      proc.promptCalls[2].reject(Object.assign(new Error("internal"), { acpCode: -32603 }))
      await tick()
      expectSync(fenced)
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      expectStop(await readAll(response.stream))
      await tick()
      expectSync(fenced)
    }))

  test.each(["system", "synthetic"])("a rejected parked %s update preserves the real turn and remains history, not a retry", origin =>
    withPluginFixture(async f => {
      const system = origin === "system"
      const error = "Media exceeds 20971520 byte ingestion limit"
      const step = await detached(f, initial, system ? { type: "error", value: error } : undefined, undefined, durable([initial]))
      const { proc, session, turn } = step
      const child = notice("msg_child")
      const update = system ? { role: "system", content: [text("NEW_GUIDANCE")] } : child.row
      const rows: Projected[] = [...step.messages, update]
      const context = (extra: Projected[] = []) => f.context([...rows, ...extra],
        [...durable(step.messages), ...(system ? [] : [child.raw]), ...durable(extra)])
      const opts = await context()
      const reading = collectParts((await f.lm.doStream(opts)).stream)
      expect(await within(step.relay, 500, "host result")).toEqual(system
        ? { content: [text(error)], isError: true }
        : { content: [text("real result"), shortImage], isError: false })
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].blocks).toEqual(system
        ? [text("<system-update>\nNEW_GUIDANCE\n</system-update>")] : child.row.content)
      const stop = { stopReason: "end_turn", usage: { inputTokens: 25, outputTokens: 7 } }
      if (!system) {
        proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
        proc.promptCalls[0].resolve(stop)
        await tick()
      }
      proc.promptCalls[1].reject(Object.assign(new Error("PRIVATE_PEER_ERROR"), { acpCode: -32603 }))
      await tick()
      expect(proc.cancelCalls).toEqual([])
      expect(proc.notifyCancelCalls).toEqual([])
      if (system) {
        expect(session.activeTurn).toBe(turn)
        expect(reading.parts.some(p => p.type === "finish" || p.type === "error")).toBe(false)
        proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
        proc.promptCalls[0].resolve(stop)
      }
      const parts = await within(reading.finished, 500, "original prompt settlement")
      expectStop(parts)
      expect(parts.at(-1)).toMatchObject({
        finishReason: { raw: "end_turn" }, usage: { inputTokens: { total: 25 }, outputTokens: { total: 7 } },
      })
      expect(parts.some(p => p.type === "text-delta" && p.delta === "previous answer")).toBe(true)
      expect(hasStatus(parts, /could not confirm.*background update/i)).toBe(true)
      expect(JSON.stringify(parts)).not.toContain("PRIVATE_PEER_ERROR")
      expect(session.sync.interrupted).toBe(true)
      expect((await readAll((await f.lm.doStream(opts)).stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(proc.promptCalls).toHaveLength(2)
      const next = await f.lm.doStream(await context([persistedAnswer, another]))
      const replacement = f.procs.at(-1)!
      expect(replacement).not.toBe(proc)
      expect(replacement.promptCalls).toHaveLength(1)
      const blocks = replacement.promptCalls[0].blocks
      expect(blocks.at(-1)).toEqual(text("same"))
      expect(JSON.stringify(blocks.slice(0, -1))).toMatch(/<conversation-checkpoint>.*(NEW_GUIDANCE|CHILD_RESULT).*previous answer.*<\/conversation-checkpoint>/)
      expect(JSON.stringify(blocks).match(/NEW_GUIDANCE|CHILD_RESULT/g)).toHaveLength(1)
      ack(replacement)
      expectStop(await readAll(next.stream))
    }))

  test.each(["primary rejects", "steer rejects", "steer finishes first"])("Neon #2: same-agent guidance waits for the parked turn to finish: %s", outcome =>
    withPluginFixture(async f => {
      const step = await detached(f, initial, undefined, { system: [text("default"), harnessInstruction("FIRST_BASELINE")] })
      const { proc } = step
      const context = { system: [text("default"), harnessInstruction("NEW_BASELINE")] }
      const delta = { id: "change", type: "system", text: "NEW_SKILL", metadata: {
        notice: "instructions", instructionSources: ["core/skill-guidance"],
      } }
      const rows = [...step.messages, { role: "system", content: [text(delta.text)] }, another]
      const b = await f.lm.doStream(await f.context(rows, [
        { id: initial.id, type: "user" }, delta, { id: another.id, type: "user" },
      ], providerID, context))
      const reading = readAll(b.stream)
      await waitFor(() => proc.promptCalls.length === 3)
      expect(f.procs).toHaveLength(1)
      expect(step.session.activeTurn).toBe(step.turn)
      expect(proc.processOptions.harnessContext).toContain("FIRST_BASELINE")
      expect(proc.processOptions.harnessContext).not.toContain("NEW_BASELINE")
      const [primary, update, steer] = proc.promptCalls
      expect(update.blocks).toEqual([text("<system-update>\nNEW_SKILL\n</system-update>")])
      expect(steer.blocks).toEqual([text("same")])
      update.resolve({ stopReason: "end_turn" })
      if (outcome === "steer rejects") {
        primary.resolve({ stopReason: "end_turn" })
        await tick()
        steer.reject(new Error("rejected steer"))
      } else {
        steer.resolve({ stopReason: "end_turn" })
        await tick()
        expect(f.procs).toHaveLength(1)
        if (outcome === "primary rejects") primary.reject(new Error("rejected first"))
        else primary.resolve({ stopReason: "end_turn" })
      }
      const parts = await within(reading, 500, "settle both deliveries")
      if (outcome === "steer finishes first") expectStop(parts)
      else expectApiFailure(parts, 502, outcome === "primary rejects" ? /complete the turn/i : /confirm delivery/i)
      expect(await step.relay).toEqual({ content: [text("real result"), shortImage], isError: false })
      const next = await f.lm.doStream(await f.context([human("later")], undefined, providerID, context))
      expect(proc.isClosed).toBe(true)
      expect(f.procs).toHaveLength(2)
      const fresh = f.procs[1]
      expect(fresh.processOptions.harnessContext).toContain("NEW_BASELINE")
      expect(fresh.promptCalls[0].blocks).toEqual([text("later")])
      ack(fresh)
      expectStop(await readAll(next.stream))
    }))

  test.each([403, 429, 502])("A's %i failure cannot swallow B while it waits for the next boundary", code =>
    withPluginFixture(async (f) => {
      const first = await f.primary([initial])
      const proc = f.procs[0]
      const b = await f.context([initial, attached])
      expect(b.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      const pending = Promise.resolve(f.lm.doStream(b))
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toEqual([])
      proc.promptCalls[0].reject(Object.assign(new Error("PRIVATE_ORIGINAL_FAILURE"), { acpData: { code } }))
      const parts = await within(readAll(first.stream), 500, "A failure")
      expectApiFailure(parts, code, code === 403 ? /permission/i : code === 429 ? /quota/i : /complete the turn/i)
      expect(JSON.stringify(parts)).not.toContain("PRIVATE_ORIGINAL_FAILURE")
      const next = await within(pending, 500, "B dispatch")
      const current = f.procs.at(-1)!
      const stale = await within(Promise.resolve(f.lm.doStream(b)), 500, "stale B")
      const staleParts = await within(readAll(stale.stream), 500, "stale B stop")
      expectStop(staleParts)
      expect(staleParts.at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(hasStatus(staleParts, /failed|not sent/i)).toBe(false)
      expect(f.procs.flatMap((p) => p.promptCalls.map((call) => call.blocks))).toEqual([[text("inspect")], [text("same"), expectedImage]])
      current.send({ sessionUpdate: "agent_message_chunk", content: text("B answer") })
      ack(current)
      const final = await within(readAll(next.stream), 500, "B completion")
      expectStop(final)
      expect(final.filter((p) => p.type === "text-delta").map((p) => p.delta)).toEqual(["B answer"])
      expect(proc.cancelCalls).toHaveLength(0)
    }))

  test.each([
    ["A stops before B hits length", 0, "end_turn", "max_tokens"],
    ["A stops after B hits length", 1, "end_turn", "max_tokens"],
    ["A hits length before B stops", 0, "max_tokens", "end_turn"],
    ["A hits length after B stops", 1, "max_tokens", "end_turn"],
    ["both stop, B replies first", 1, "end_turn", "end_turn"],
    ["A is cancelled after B stops", 1, "cancelled", "end_turn"],
    ["B rejects after A", 0, "end_turn", "reject"],
  ] satisfies [string, number, string, string][])("Neon #3: latest dispatch owns the finish and usage when %s", (_, first, a, b) =>
    withPluginFixture(async (f) => {
      const { proc, messages, relay, session } = await detached(f, initial, undefined, undefined, durable([initial]))
      const rows = [...messages, attached]
      const reading = collectParts((await f.lm.doStream(await f.context(rows, durable(rows)))).stream)
      await waitFor(() => proc.promptCalls.length === 2)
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
      expect(await relay).toMatchObject({ isError: false })
      if (b === "reject") {
        expectApiFailure(parts, 502, /confirm delivery/i)
        return
      }
      expect(parts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(parts.at(-1)).toMatchObject({
        type: "finish", finishReason: { unified: b === "max_tokens" ? "length" : "stop", raw: b },
        usage: { inputTokens: { total: 42 }, outputTokens: { total: 27 } },
      })
      expect(session.sync.interrupted ?? false).toBe(b === "max_tokens")
    }))

  test("Neon #3: a cancelled follow-up cannot fabricate a finish from the original prompt's length result", () =>
    withPluginFixture(async (f) => {
      const { proc, messages, relay } = await detached(f)
      const b = await f.primary([...messages, attached])
      await waitFor(() => proc.promptCalls.length === 2)
      proc.promptCalls[0].resolve({ stopReason: "max_tokens", usage: { inputTokens: 42, outputTokens: 27 } })
      expect(await relay).toMatchObject({ isError: false })
      proc.promptCalls[1].resolve({ stopReason: "cancelled" })
      expectApiFailure(await readAll(b.stream), 502, /confirm delivery/i)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
    }))

  test("a fresh owner drops the previous length result and uses the last cumulative context sample only as fallback", () =>
    withPluginFixture(async (f) => {
      const { proc, messages, session, relay } = await detached(f)
      proc.send({ sessionUpdate: "usage_update", used: 200, size: 500 })
      proc.promptCalls[0].resolve({ stopReason: "max_tokens", usage: { inputTokens: 11, outputTokens: 3 } })
      await tick()
      expect(session.settlingOwner).toBeUndefined()
      const b = await f.primary([...messages, attached])
      expect(await relay).toMatchObject({ isError: false })
      for (const used of [70, 92]) proc.send({ sessionUpdate: "usage_update", used })
      proc.send({ sessionUpdate: "usage_update", used: 900, size: 500 })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const parts = await within(readAll(b.stream), 500, "fresh owner fallback")
      expectStop(parts)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "end_turn" }, usage: { inputTokens: { total: 92 } } })
    }))

  test("a resumed reader after settlement reports its own length finish and usage", () =>
    withPluginFixture(async (f) => {
      const { proc, session, turn, messages, relay } = await detached(f)
      const ownerA = f.bridge.mcpRelay["handlers"].turnOwner?.(f.sid)
      expect(ownerA !== undefined).toBe(true)
      proc.promptCalls[0].resolve({ stopReason: "end_turn", usage: { inputTokens: 11, outputTokens: 3 } })
      await tick()
      expect(session.settlingOwner === undefined).toBe(true)
      const b = await f.primary([...messages, attached])
      expect(await relay).toMatchObject({ isError: false })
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

  test("two rejected follow-ups surface one error, without replaying the batch on the next turn", () =>
    withPluginFixture(async (f) => {
      const { proc, session, messages, relay } = await detached(f)
      const rows = [...messages, attached, another]
      const first = await f.primary(rows)
      await waitFor(() => proc.promptCalls.length === 3)
      for (const call of proc.promptCalls.slice(1)) call.reject(new Error("first batch failed"))
      expectApiFailure(await readAll(first.stream), 502, /confirm delivery/i)
      expect(await relay).toMatchObject({ isError: false })
      expect(session.activeTurn).toBeUndefined()
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const last = human("msg_d", "last")
      const second = await f.primary([...rows, last])
      expect(proc.promptCalls[3].blocks).toEqual([text("last")])
      ack(proc)
      expectStop(await readAll(second.stream))
      expect(proc.cancelCalls).toHaveLength(1)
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
  const raw: Stored = { id, type: "synthetic", text: render(body),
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
  expect(sent).not.toMatch(/PRIVATE_METADATA|UNTRUSTED_INBOX|previous answer|inspect/)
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

  test("a durable shell notification with user-command prefix reaches the model whole", () =>
    withPluginFixture(async (f) => {
      const n = notice("msg_manual", "shell", "SHELL_RESULT")
      delete n.raw.metadata!.jobID
      delete n.row.metadata!.jobID
      const prefix = "The following shell command was executed by the user:\n"
      n.raw.text = prefix + n.raw.text!.replace("job_one", "sh_one")
      n.row.content = [text(prefix + n.row.content[0].text.replace("job_one", "sh_one"))]
      const opts = await projected(f, [n.row, initial], [n.raw])
      const response = await f.lm.doStream(opts)
      expect(f.procs[0].promptCalls[0].blocks).toEqual([text(n.raw.text!), text("inspect")])
      ack(f.procs[0])
      expectStop(await readAll(response.stream))
    }))

  test.each(["running", "error", "cancelled"])("child displayed as %s keeps the entire report including outstanding commands", (state) =>
    withPluginFixture(async (f) => {
      const n = notice("msg_running", "subagent", "CHILD_RESULT\n\nBackground work still running:\n- shell (sh_x): PRIVATE_COMMAND")
      n.row.content = [text(n.row.content[0].text.replace('state="completed"', `state="${state}"`))]
      n.raw.metadata!.state = n.row.metadata!.state = state === "running" ? "completed" : state
      n.raw.text = n.row.content[0].text
      const response = await f.lm.doStream(await projected(f, [n.row], [n.raw]))
      const sent = JSON.stringify(f.procs.flatMap((p) => p.promptCalls.map((call) => call.blocks)))
      expect(sent).toContain("CHILD_RESULT")
      expect(sent).toContain("shell (sh_x): PRIVATE_COMMAND")
      ack(f.procs[0])
      expectStop(await readAll(response.stream))
    }))

  test("HTML in child and shell output survives quoted command descriptors including the host-rendered arguments", () =>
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
      expect(sent).toContain(command)
      expect(sent).not.toContain("PRIVATE_METADATA")
      ack(f.procs[0])
      expectStop(await readAll(response.stream))
    }))

  test("a delimiter inside a stored subagent description survives without reparsing", () =>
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
      expect(JSON.stringify(opts.prompt)).toContain("SPLIT_RESULT")
      const response = await f.lm.doStream(opts)
      const blocks = f.procs.flatMap((p) => p.promptCalls.flatMap((c) => c.blocks))
      expect(JSON.stringify(blocks)).not.toContain("PRIVATE_METADATA")
      const sent = blocks.map((b: any) => b.text).join("\n")
      expect(sent).toContain(html)
      expect(sent.match(/[A-Z]+_RESULT/g)).toEqual(["SPLIT_RESULT", "CHILD_RESULT", "HUMAN_RESULT"])
      ack(f.procs[0])
      expectStop(await within(readAll(response.stream), 500, "subagent description"))
    }))

  test("cold first user with a terminal step limit keeps both parts, once", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial, { role: "assistant", content: [text(stepLimits[0])] }])
      expect(f.newSessionCalls).toBe(1)
      expect(f.procs[0].promptCalls.map((p) => p.blocks)).toEqual([[text("inspect"), text(stepLimits[0])]])
      ack(f.procs[0])
      expectStop(await readAll(stream))
    }))

  test("a synthetic projection defers while the reader is attached and runs once after the boundary", () =>
    withPluginFixture(async (f) => {
      const current = collectParts((await f.lm.doStream(await f.context([initial], durable([initial])))).stream)
      const proc = f.procs[0]
      const n = notice("msg_notice")
      const deferred = await f.lm.doStream(await projected(f, [initial, n.row], [n.raw]))
      expect((await readAll(deferred.stream)).at(-1)).toMatchObject({ finishReason: { raw: "acp_busy" } })
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toHaveLength(0)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
      ack(proc)
      expect((await current.finished).some((p) => p.type === "text-delta" && p.delta === "previous answer")).toBe(true)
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
      const warm = await f.lm.doStream(await f.context([initial], durable([initial])))
      const proc = f.procs[0]
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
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
      expect(proc.promptCalls.at(-1)!.blocks.at(-1)).toEqual(text(limit))
      expect(JSON.stringify(proc.promptCalls.at(-1)!.blocks)).toContain("tools.opencode.private()")
    }))

  test("synthetic metadata is not a filter; foreign, repeated and superseded rows stay out of live delivery", () =>
    withPluginFixture(async f => {
      const child = notice("child")
      const opts = await projected(f, [
        initial, persistedAnswer, child.row, human("foreign"), human("duplicate"), human("duplicate"), another,
      ], [{ ...child.raw, metadata: undefined, text: "not projected" },
          { id: "foreign", type: "synthetic", sessionID: "other" }])
      expect(f.bridge.steering.delivery(f.sid, opts)?.inputs).toEqual(lower([child.row, another]))
    }))

  test("a later hook may change the projected completion text without changing its delivery ID", () =>
    withPluginFixture(async f => {
      const n = notice("msg_changed")
      const opts = await projected(f, [n.row], [n.raw])
      opts.prompt.splice(0, 1, ...lower([human("replacement", "updated")]))
      const delivery = f.bridge.steering.delivery(f.sid, opts)!
      expect(delivery.ids).toEqual([n.row.id!])
      expect(delivery.inputs[0].content).toEqual([text("updated")])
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
      expect(step.proc.promptCalls).toHaveLength(4)
      expect(step.proc.promptCalls[3].blocks).toEqual([text(limit)])
      checkInputs(step.proc, ["CHILD_RESULT", "HUMAN_RESULT"])
      for (const prior of step.proc.promptCalls.slice(0, -1)) prior.resolve({ stopReason: "end_turn" })
      gate.resolve()
      expect(await within(step.relay, 500, "background writes")).toEqual({ content: [text("real result"), shortImage], isError: false })
      expect(step.session.activeTurn).toBe(step.turn)
      expect(step.proc.cancelCalls).toHaveLength(0)
      ack(step.proc)
      expectStop(await within(readAll((await response).stream), 500, "background continuation"))
    }))
})

describe("primary detached tool roundtrip", () => {
  test("successive tool boundaries merge only the newly projected user on the same live turn", () =>
    withPluginFixture(async f => {
      const step = await detached(f)
      const { proc, session, turn } = step
      const rows: Projected[] = [...step.messages, attached]
      const b = await f.primary(rows)
      await waitFor(() => proc.promptCalls.length === 2)
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      expect(await step.relay).toEqual({ content: [text("real result"), shortImage], isError: false })

      const relay = proc.wire.execute("second")
      const batch = await within(readAll(b.stream), 500, "second tool boundary")
      expect(batch.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
      const calls = batch.filter(p => p.type === "tool-call")
      expect(calls).toHaveLength(1)
      const tool = { id: calls[0].toolCallId, name: calls[0].toolName }
      expect(tool.id).not.toBe(step.messages.at(-1)!.content[0].id)
      rows.push(
        { role: "assistant", content: [{
          type: "tool-call", ...tool, input: JSON.parse(calls[0].input), providerMetadata: calls[0].providerMetadata,
        }] },
        { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "second result" } }] },
        another,
      )
      const options = await f.context(rows)
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      const c = await f.lm.doStream(options)
      await waitFor(() => proc.promptCalls.length === 3)
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      expect(await relay).toEqual({ content: [text("second result")], isError: false })
      const duplicate = await f.lm.doStream(options)
      expect((await readAll(duplicate.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
      expect(session.activeTurn).toBe(turn)
      expect(proc.promptCalls.map(call => call.blocks)).toEqual([
        [text("inspect")], [text("same"), expectedImage], [text("same")],
      ])
      expect(proc.cancelCalls).toEqual([])
      expect(f.newSessionCalls).toBe(1)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("all done") })
      ack(proc)
      const final = await readAll(c.stream)
      expectStop(final)
      expect(final.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["all done"])
    }))

  test("refused B cannot replay through identical SDK options or block C", () =>
    withPluginFixture(async (f) => {
      const { proc, session, turn, messages, relay } = await within(detached(f), 500, "detach A")
      const [call] = turn.pendingMcpCalls.values()
      const resolve = mock(call.resolve)
      call.resolve = resolve
      const rows = [...messages, attached]
      const b = await f.context(rows)
      expect(b.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id])
      const request = b.providerOptions?.[providerID]?.acpRequest
      if (typeof request !== "number") throw new Error("Missing B request")
      const response = await within(Promise.resolve(f.lm.doStream(b)), 500, "refuse B")
      expectApiFailure(await readAll(response.stream), 422, /not sent.*image/i)
      expect(await within(relay, 500, "real result")).toEqual({ content: [text("real result"), shortImage], isError: false })
      const duplicate = await within(Promise.resolve(f.lm.doStream(b)), 500, "identical SDK request")
      expectStop(await within(readAll(duplicate.stream), 500, "duplicate refusal"))
      expect(session.activeTurn).toBeUndefined()
      expect(proc.promptCalls).toHaveLength(1)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const c = await f.context([...rows, another])
      expect(c.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])
      // Even a late refusal for B must leave C's verified projection intact.
      f.bridge.steering.refuseUnsent(f.sid, request)
      const next = await within(Promise.resolve(f.lm.doStream(c)), 500, "dispatch C")
      expect(session.activeTurn).not.toBe(turn)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")], [text("same")]])
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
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
      expect(await within(step.relay, 500, "refusal relay")).toEqual({ content: [text("real result"), shortImage], isError: false })
      expect(session.activeTurn).toBeUndefined()
      expect(session.settlingOwner).toBe(owner)
      expect(turn.pendingMcpCalls.size).toBe(0)
      expect(turn.dispatchedCallIds.size).toBe(0)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")]])
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const parts = await within(readAll(response.stream), 500, "steer refusal")
      expectApiFailure(parts, 422, reason === "unsupported image"
        ? /follow-up was not sent.*does not support image attachments.*remove the image/i
        : /follow-up was not sent.*mode configuration changed.*resend/i)

      const duplicate = await within(f.context(rows), 500, "reproject refused steer")
      expect(duplicate.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([])
      const replay = await within(Promise.resolve(f.lm.doStream(duplicate)), 500, "duplicate continuation")
      expectStop(await within(readAll(replay.stream), 500, "duplicate stop"))
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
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
      step.proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      expect(await within(step.relay, 500, "audio relay")).toMatchObject({ isError: false })
      expect(step.session.activeTurn).toBe(step.turn)
      expect(step.proc.promptCalls.slice(1).map((p) => p.blocks)).toEqual([[label, expectedImage]])
      ack(step.proc)
      expectStop(await readAll(response.stream))
    }))

  test("C waits through B's pending write, MCP release and final reply", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const { proc, messages } = step
      const b = human("msg_b", "approved B")
      const c = human("msg_c", "approved C")
      const opts = await f.context([...messages, b])
      expect(opts.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([b.id])
      const written = Promise.withResolvers<void>()
      proc.writes.push(written.promise)
      const reading = Promise.resolve(f.lm.doStream(opts)).then(({ stream }) => readAll(stream))
      await tick()
      expect(proc.promptCalls.slice(1).map((p) => p.blocks)).toEqual([[text("approved B")]])
      expect(proc.cancelCalls).toHaveLength(0)
      expect(step.released()).toBe(false)
      const next = f.primary([...messages, b, c])
      await tick()
      written.resolve()
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      expect(await within(step.relay, 500, "B relay")).toEqual({ content: [text("real result"), shortImage], isError: false })
      expect(proc.promptCalls).toHaveLength(2)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("B completed") })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const parts = await within(reading, 500, "B finishes before C")
      expectStop(parts)
      expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["B completed"])
      const response = await within(next, 500, "C dispatch")
      expect(proc.cancelCalls).toEqual([])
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
      expectApiFailure(parts, 422, /verify the new message/i)
    }))

  test.each([403, 429, 502])("a detached %i failure is consumed once without swallowing a new human", code =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      step.proc.promptCalls[0].reject(Object.assign(new Error("original prompt failed"), { acpData: { code } }))
      expect(await within(step.relay, 500, "rejected relay")).toMatchObject({ isError: true })
      expectApiFailure(step.session.detachedStops[0].parts, code, code === 403 ? /permission/i : code === 429 ? /quota/i : /complete the turn/i)
      const response = await f.primary([...step.messages, another])
      expect(step.session.detachedStops).toBeUndefined()
      const current = f.procs.at(-1)!
      expect(current.promptCalls.at(-1)?.blocks).toEqual([text("same")])
      current.send({ sessionUpdate: "agent_message_chunk", content: text("fresh reply") })
      ack(current)
      const parts = await within(readAll(response.stream), 500, "new human")
      expectStop(parts)
      expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["fresh reply"])
      const duplicate = await f.primary([...step.messages, another])
      expect((await readAll(duplicate.stream)).at(-1)).toMatchObject({ finishReason: { raw: "stale_tool_step" } })
      expect(f.procs.flatMap(p => p.promptCalls)).toHaveLength(2)
    }))

  test("auxiliary generate, title and compaction cannot consume matching results or cancel a primary", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const before = structuredClone([...f.store])
      for (const kind of ["generate", "title", "compaction"]) {
        const index = f.procs.length
        const generated = streamedText(f, {
          tools: sdkTools(hostTools),
          headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": kind },
          prompt: lower([...step.messages, human("auxiliary")]),
        })
        await waitFor(() => !!f.procs[index]?.promptCalls.length, 500)
        const worker = f.procs[index]
        const answer = kind === "compaction" ? "## Objective\n- Complete the task." : "Short answer"
        worker.send({ sessionUpdate: "agent_message_chunk", content: text(answer) })
        ack(worker)
        expect(await within(generated, 500, kind)).toBe(answer)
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

  test("projected synthetic and attachment rows stay in order after the tool result", () =>
    withPluginFixture(async f => {
      const step = await detached(f)
      const options = await f.context([...step.messages, human("machine"), attached], [
        { id: initial.id, type: "user" }, { id: "machine", type: "synthetic" }, { id: attached.id, type: "user" },
      ])
      const response = await f.lm.doStream(options)
      await waitFor(() => step.proc.promptCalls.length === 3)
      for (const prior of step.proc.promptCalls.slice(0, -1)) prior.resolve({ stopReason: "end_turn" })
      expect(await within(step.relay, 500, "relay")).toMatchObject({ isError: false })
      expect(step.proc.promptCalls.slice(1).map(p => p.blocks)).toEqual([[text("machine")], [text("same"), expectedImage]])
      ack(step.proc)
      expectStop(await within(readAll(response.stream), 500, "projected result"))
    }))

  test("a late unverified user cannot borrow a verified delivery ID after SDK lowering", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const options = await f.context([...step.messages, another])
      options.prompt.push(...lower([{ ...attached, content: [text("injected"), image] }]))
      const response = await f.lm.doStream(options)
      expect(await within(step.relay, 500, "relay")).toMatchObject({ isError: false })
      const sent = step.proc.promptCalls.slice(1).flatMap((call) => call.blocks)
      expect(sent).toEqual([])
      ack(step.proc)
      const parts = await within(readAll(response.stream), 500, "unsafe delivery")
      expectApiFailure(parts, 422, /verify the new message/i)
    }))

  test.each([0, 1])("Neon #8: a queued peer gets MCP after both writes, before any RPC reply (write %i flushes first)", (index) =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const { proc, session, turn } = step
      const [call] = turn.pendingMcpCalls.values()
      const resolve = mock(call.resolve)
      call.resolve = resolve
      expect(session.activeTurn).toBe(turn)
      expect(proc.promptCalls).toHaveLength(1)
      expect(step.released()).toBe(false)
      const options = await f.context([
        ...step.messages, { ...human("foreign"), sessionID: "other" }, attached, another, human("control"),
      ], [
        { id: initial.id, type: "user" }, { id: attached.id, type: "user" },
        { id: "machine", type: "synthetic" }, { id: another.id, type: "user" }, { id: "control", type: "move" },
      ])
      expect(options.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([attached.id, another.id])
      const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
      proc.writes.push(...gates.map((gate) => gate.promise))
      const response = Promise.resolve(f.lm.doStream(options))
      await waitFor(() => proc.promptCalls.length === 3, 1500)
      expect(step.released()).toBe(false)
      expect(resolve).not.toHaveBeenCalled()
      gates[index].resolve()
      await tick()
      expect(resolve).not.toHaveBeenCalled()
      expect(step.released()).toBe(false)
      expect(session.activeTurn).toBe(turn)
      // The peer cannot reply to A or process either queued prompt until
      // tools/call returns. Only the stdin callbacks can break the cycle.
      gates[1 - index].resolve()
      expect(await within(step.relay, 1500, "MCP write barrier")).toEqual({ content: [text("real result"), shortImage], isError: false })
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(session.activeTurn).toBe(turn)
      expect(session.settlingPrompt).toBeInstanceOf(Promise)
      expect(proc.promptCalls.map((p) => p.blocks)).toEqual([[text("inspect")], [text("same"), expectedImage], [text("same")]])
      expect(proc.promptCalls.every((p) => p.sessionId === "acp-session-1")).toBe(true)
      const { stream } = await within(response, 500, "reattach")
      expect(proc.cancelCalls).toHaveLength(0)
      expect(proc.notifyCancelCalls).toHaveLength(0)
      expect(f.newSessionCalls).toBe(1)
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } })
      const reading = collectParts(stream)
      proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      await tick()
      expect(reading.parts.some((p) => p.type === "finish")).toBe(false)
      if (index) proc.promptCalls[2].reject(new Error("late follow-up failure"))
      ack(proc)
      const parts = await within(reading.finished, 500, "turn completion")
      expect(parts.some((p) => p.type === "text-delta" && p.delta === "done")).toBe(true)
      if (index) expectApiFailure(parts, 502, /confirm delivery/i)
      else expectStop(parts)
      expect(proc.promptCalls).toHaveLength(3)
      expect(resolve).toHaveBeenCalledTimes(1)
    }))

  test("tool media isn't a human; duplicate continuation can't steal the stream or replay a prompt", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f)
      const { proc } = step
      const response = await f.primary(step.messages)
      expect(await within(step.relay, 500, "relay")).toEqual({ content: [text("real result"), shortImage], isError: false })
      const duplicate = await within(f.primary(step.messages), 500, "duplicate")
      expectStop(await within(readAll(duplicate.stream), 500, "duplicate stop"))
      expect(step.session.activeTurn).toBe(step.turn)
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toHaveLength(0)
      ack(proc)
      expectStop(await readAll(response.stream))
    }))

  test("fidelity: verified tool images return on the MCP call, not as a user message", () =>
    withPluginFixture(async f => {
      const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
      const step = await detached(f, initial, { type: "content", value: [
        text("observation"), { type: "file", mime: "image/png", uri: `data:image/png;base64,${data}` },
      ] })
      const { stream } = await f.primary(step.messages)
      const result = await within(step.relay, 500, "image relay")
      ack(step.proc)
      expectStop(await readAll(stream))
      expect(result).toEqual({ content: [text("observation"), { type: "image", mimeType: "image/png", data }], isError: false })
      expect(step.proc.promptCalls).toHaveLength(1)
    }))

  test.each([false, true])("fidelity: grouped images stay with their result IDs; swapped=%s", swapped =>
    withPluginFixture(async f => {
      const labels = ["tool_A", "tool_B"]
      const values = labels.map((_, index) => Buffer.alloc(48, index + 1).toString("base64"))
      const rows = labels.map((id, i) => ({ role: "tool", content: [{
        type: "tool-result", id, name: "read", result: { type: "content",
          value: [text("result"), { type: "file", mime: "image/png", uri: `data:image/png;base64,${values[i]}` }] },
      }] }))
      const options = await f.context([initial, ...rows, another])
      const envelope = options.prompt.at(-2) as any
      expect(envelope.content[0]).toEqual(text("Attached media from tool result:"))
      if (swapped) [envelope.content[1], envelope.content[2]] = [envelope.content[2], envelope.content[1]]
      const delivery = f.bridge.steering.delivery(f.sid, options)!
      expect(delivery.unverified).toBe(swapped)
      for (const [i, id] of labels.entries()) {
        expect(delivery.toolMedia?.get(id)).toEqual([swapped ? omittedToolAttachment :
          { type: "image", mimeType: "image/png", data: values[i] }])
      }
      expect(delivery.ids).toEqual(swapped ? [] : [another.id])
    }))

  test("fidelity: execute discovery and the queued prompt round trip without argument rewrites", () =>
    withPluginFixture(async f => {
      const discovered = 'tools.opencode.session.prompt'
      const codes = ['return search({namespace:"opencode.session"})',
        `return await ${discovered}({sessionID:"ses_target",text:"hello",queue:true})`]
      const values = [{ items: [{ path: discovered, signature: "(sessionID: string)" }] }, { delivered: true }]
      const rows: Projected[] = [initial]
      let response = await f.primary(rows)
      const proc = f.procs[0]
      for (const [i, code] of codes.entries()) {
        const result = proc.wire.execute(code)
        const parts = await within(readAll(response.stream), 500, "execute")
        const calls = parts.filter(p => p.type === "tool-call")
        expect(calls).toHaveLength(1)
        expect(JSON.parse(calls[0].input)).toEqual({ code })
        const tool = { name: calls[0].toolName, id: calls[0].toolCallId }
        rows.push({ role: "assistant", content: [{ type: "tool-call", ...tool, input: { code } }] },
          { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "json", value: values[i] } }] })
        response = await f.primary(rows)
        expect(await result).toEqual({ content: [text(JSON.stringify(values[i]))], isError: false })
      }
      ack(proc)
      expectStop(await readAll(response.stream))
      expect(proc.promptCalls).toHaveLength(1)
    }))

  test("orphan after detached record eviction cannot supersede an owner or swallow a genuinely new user", () =>
    withPluginFixture(async (f) => {
      const { proc, session, messages, relay } = await detached(f)
      proc.promptCalls[0].reject(new Error("detached rejection"))
      expect(await relay).toMatchObject({ isError: true })
      expect(session.detachedStops).toHaveLength(1)
      await f.emit("session.execution.succeeded", { sessionID: f.sid })
      expect(session.detachedStops).toBeUndefined()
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

  test.each(["abort", "write failure"])("Neon #8: %s while flushing releases MCP once; late reply cannot retry", (mode) =>
    withPluginFixture(async (f) => {
      const { proc, messages, relay, session } = await detached(f)
      const gate = Promise.withResolvers<void>()
      const abort = new AbortController()
      proc.writes.push(gate.promise)
      const response = f.primary([...messages, another], abort.signal).then(({ stream }) => readAll(stream))
      await waitFor(() => proc.promptCalls.length === 2, 500)
      const settlement = session.settlingPrompt
      expect(settlement).toBeInstanceOf(Promise)
      if (mode === "abort") abort.abort()
      else gate.reject(new Error("write failed"))
      const result = await within(relay, 500, "failed relay")
      if (mode === "abort") expect(result).toMatchObject({ isError: true })
      else expect(result).toEqual({ content: [text("real result"), shortImage], isError: false })
      if (mode === "write failure") expect(proc.isClosed).toBe(true)
      gate.resolve()
      ack(proc)
      await within(settlement, 500, "write and reply settlement")
      const parts = await within(response, 500, "failure cleanup")
      if (mode === "write failure") expectApiFailure(parts, 502, /closed|confirm delivery/i)
      else expect(parts.at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
      expect(parts.filter((p) => p.type === "error" || p.type === "finish")).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(2)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(session.settlingPrompt).toBeUndefined()
    }))
})

describe("explicit interruptions, independent of projected input", () => {
  test("drafts and failed admission have no pre-commit cancellation hook", () =>
    withPluginFixture(async (f) => {
      expect(f.regs.some((r) => r.name === "prompt")).toBe(false)
    }))

  test("explicit replacement releases pending tools and waits for both cancel and prompt settlement", () =>
    withPluginFixture(async (f) => {
      const { stream: first } = await f.open()
      const proc = f.procs[0]
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(true)

      // Slow cancel: stream closure must not wait for it.
      const cancelGate = Promise.withResolvers<boolean>()
      proc.cancelHandler = () => cancelGate.promise

      // Open a reasoning block and a pending Code Mode MCP call.
      proc.send({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } })
      // Enter synchronously so replacement precedes the batch's flush timer.
      const signal = fakeAbortSignal()
      const relay = (f.bridge as any).handleIncomingMcpCall(f.sid, "execute", { code: "1" }, signal.signal)
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      expect(turn.flushTimer).toBeDefined()

      const firstParts = collectParts(first)
      const cancelling = f.bridge.handleInterrupt(f.sid, "Superseded by new prompt")
      await promptly(firstParts.finished)

      // session/cancel was sent synchronously; the turn was relinquished before awaiting it.
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(session.activeTurn).toBeUndefined()
      // An explicit second replacement while cancellation is pending is a no-op.
      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
      expect(proc.cancelCalls).toEqual(["acp-session-1"])

      // Turn cleanup: flush timer, queued calls, and pending MCP calls are resolved isError.
      expect(turn.flushTimer).toBeUndefined()
      expect(turn.pendingMcpCalls.size).toBe(0)
      expect(turn.dispatchedCallIds.size).toBe(0)
      expect(signal.stats).toEqual({ added: 1, removed: 1 })
      expect(await relay).toEqual({
        content: [text("Superseded by new prompt")],
        isError: true,
      })

      // A replacement isn't an upstream error.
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
        finishReason: { unified: "stop", raw: "superseded" },
      })

      // The in-flight prompt's settling barrier stays installed while the cancelled
      // agy prompt is unsettled: a follow-up waits instead of dispatching early.
      expect(session.settlingPrompt).toBeDefined()
      const followUp = f.open({ text: "next prompt" })
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.bridge.getState(f.sid).connected).toBe(true)

      // Cancel settling alone must NOT release the settlingPrompt barrier: the
      // follow-up remains blocked until the cancelled agy prompt settles.
      cancelGate.resolve(true)
      await cancelling
      await tick()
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

  test("duplicate user interrupts close the reader only once, even before cancel settles", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      const cancelGate = Promise.withResolvers<boolean>()
      proc.cancelHandler = () => cancelGate.promise
      proc.send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial" } })
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const collected = collectParts(stream)

      const direct = [f.bridge.handleInterrupt(f.sid), f.bridge.handleInterrupt(f.sid)]
      await promptly(collected.finished)

      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      // Still settling: further interruptions are no-ops.
      await promptly(f.bridge.handleInterrupt(f.sid))
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(turn.pendingMcpCalls.size).toBe(0)

      const parts = await collected.finished
      expect(parts.at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
      expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["partial"])

      // Settling the cancelled prompt must not append a second finish or an error.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      cancelGate.resolve(true)
      await promptly(Promise.all(direct))
      await tick()
      await tick()
      expect(parts.filter((p) => p.type === "finish")).toHaveLength(0)
      expect(parts.filter((p) => p.type === "error")).toHaveLength(1)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
    }))

  test("user interruption during a detached tool roundtrip installs a settlement barrier and releases the relay", () =>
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
      const cancelling = f.bridge.handleInterrupt(f.sid, "Interrupted by user")
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(session.activeTurn).toBeUndefined()
      expect(session.settlingPrompt).toBeInstanceOf(Promise)
      const barrier = session.settlingPrompt
      expect(await relay).toEqual({
        content: [text("Interrupted by user")],
        isError: true,
      })

      // No in-flight agy prompt owns the barrier, so cancellation installed one: the
      // follow-up waits until cancel settles.
      const followUp = f.open({ text: "next" })
      await tick()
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

describe("waiting and idle primary requests", () => {
  test("aborting a boundary waiter does not interrupt the live reader or replay the abandoned row", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.primary([initial])
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const turn = session.activeTurn
      const collected = collectParts(stream)

      const abort = new AbortController()
      const options = await f.context([initial, attached])
      const waiting = Promise.resolve(f.lm.doStream({ ...options, abortSignal: abort.signal }))
      await tick()
      abort.abort()
      await expect(waiting).rejects.toBe(abort.signal.reason)
      const again = await f.context([initial, attached, another])
      expect(again.providerOptions?.[providerID]?.acpDeliveredUserIds).toEqual([another.id])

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

  test("projections and lifecycle events alone do not launch or cancel a process", () =>
    withPluginFixture(async (f) => {
      expect(f.bridge.hasActiveTurn("ses-other")).toBe(false)
      expect(f.bridge.hasSession("ses-other")).toBe(false)
      await f.emit("session.execution.interrupted", { sessionID: "ses-other", reason: "user" })
      expect(f.bridge.hasSession("ses-other")).toBe(false)
      const options = await f.context([initial])
      expect(f.procs).toHaveLength(0)
      const first = await f.lm.doStream(options)
      const proc = f.procs[0]
      ack(proc)
      expectStop(await readAll(first.stream))
      const session = (f.bridge as any).sessions.get(f.sid)
      expect(session.activeTurn).toBeUndefined()
      await f.context([initial, blank, another])
      await f.emit("session.execution.succeeded", { sessionID: f.sid })
      expect(proc.promptCalls).toHaveLength(1)
      expect(proc.cancelCalls).toEqual([])
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      expect(f.bridge.getState(f.sid)).toMatchObject({ busy: false, connected: true })
      expect(f.procs).toHaveLength(1)
      expect(f.newSessionCalls).toBe(1)
      expect(session.acpSessionId).toBe("acp-session-1")
    }))
})

describe("legacy SDK replacement and explicit abort cleanup", () => {
  test("a legacy SDK request without a projection replaces the previous legacy stream cleanly", () =>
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
      const error = expectApiFailure(parts, 502, /complete the turn/i)
      expect(error.message).not.toContain("upstream prompt failed")
      expect(f.bridge.getState(f.sid)).toMatchObject({ busy: false, lastError: error.message })
    }))

  test("quota rejection carries a retry hint for the host, without authorizing automatic retries", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]

      proc.promptCalls[0].reject(
        Object.assign(new Error("Request failed"), { acpData: { code: 429, retryAfterMs: 2500 } }),
      )
      const parts = await readAll(stream)
      expectApiFailure(parts, 429, /quota/i, 2500)
      const retry = f.regs.find(r => r.name === "retry")!
      expect(retry.opts.providerID).toBe(providerID)
      const event = { decision: { retry: true } }
      await Effect.runPromise(retry.fn(event))
      expect(event.decision).toEqual({ retry: false })
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
      // The proc/session survive for a healthy pool (existing quota semantics).
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")
    }))
})

describe("concurrent model setup", () => {
  test("a new primary waits through in-flight model selection and the answer instead of superseding setup", () =>
    withPluginFixture(async (f) => {
      const other = f.bridge.createLanguageModel("claude-opus-5-5")
      const seed = await other.doStream(await f.context([human("seed")]))
      const proc = f.procs[0]
      ack(proc)
      expectStop(await readAll(seed.stream))
      const gate = Promise.withResolvers<void>()
      let firstModelEntered = false
      proc.wire.on("session/set_config_option", async (params) => {
        if (!firstModelEntered && params.configId === "model" && params.value === "gemini-4-neon") {
          firstModelEntered = true
          await gate.promise
        }
      })

      const first = f.primary([initial])
      await waitFor(() => firstModelEntered)
      const next = f.primary([initial, another])
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      gate.resolve()
      const original = await within(first, 500, "first model selection")
      expect(proc.promptCalls.map(c => c.blocks)).toEqual([[text("seed")], [text("inspect")]])
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("finished first") })
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const parts = await readAll(original.stream)
      expectStop(parts)
      expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "end_turn" } })
      const { stream } = await within(next, 500, "next turn")
      expect(proc.promptCalls[2].blocks).toEqual([text("same")])
      expect(proc.cancelCalls).toEqual([])
      expect(f.newSessionCalls).toBe(1)
      ack(proc)
      expectStop(await readAll(stream))
    }, { initialModel: "claude-opus-5-5" }))

  test("legacy SDK without projection: replacing A then B closes both with superseded", () =>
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

describe("explicit replacement of a detached legacy request", () => {
  test("outstanding tool result consumes the replaced stream without replaying the cancelled prompt", () =>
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

      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      expect(session.detachedStops).toBeDefined()
      expect((session.detachedStops[0].callIds as Set<string>).has(toolCall!.toolCallId)).toBe(true)
      expect(await relay).toEqual({
        content: [text("Superseded by new prompt")],
        isError: true,
      })
      expect(session.stopSetup).toBeUndefined()

      // The tool result arrives BEFORE the replacement prompt: it gets the clean
      // terminal stream and must not dispatch another ACP prompt.
      const continuation = await promptly(
        f.open({ toolCallId: toolCall!.toolCallId, text: "replacement prompt" }),
      )
      expect(session.stopSetup).toBeUndefined()
      const contParts = await readAll(continuation.stream)
      expect(contParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(contParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
      })
      expect(proc.promptCalls).toHaveLength(1)
      expect(session.detachedStops).toBeUndefined()

      // The replacement prompt dispatches normally after settlement.
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      const next = await promptly(f.open({ text: "replacement prompt" }))
      expect(proc.promptCalls).toHaveLength(2)
      expect(proc.promptCalls[1].blocks).toEqual([text("replacement prompt")])
      proc.promptCalls[1].resolve({ stopReason: "end_turn" })
      const nextParts = await readAll(next.stream)
      expect(nextParts.some((p) => p.type === "error")).toBe(false)
      expect(nextParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "end_turn" },
      })
    }))
})

describe("pending permissions after explicit Stop", () => {
  test("late permission requests are cancelled even in auto mode or for mcp_oc tools", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      await promptly(f.bridge.handleInterrupt(f.sid))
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

describe("late upstream API failures racing with explicit Stop", () => {
  test.each([429, 403])("late %i after Stop does not block the waiting request", code =>
    withPluginFixture(async f => {
      const first = await f.open({ text: "A" })
      const proc = f.procs[0]
      await f.bridge.handleInterrupt(f.sid)
      await readAll(first.stream)
      const waiting = f.open({ text: "follow-up" })
      await tick()
      expect(proc.promptCalls).toHaveLength(1)
      proc.promptCalls[0].reject(Object.assign(new Error("Request failed"), { acpData: { code } }))
      const next = await within(waiting, 500, "settled follow-up")
      const current = f.procs.at(-1)!
      expect(current.promptCalls.at(-1)!.blocks).toEqual([text("follow-up")])
      ack(current)
      expectStop(await readAll(next.stream))
    }))

  test("late 429 in model prose cannot classify a cancelled request", () =>
    withPluginFixture(async f => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      await f.bridge.handleInterrupt(f.sid)
      await readAll(stream)
      expect(proc.isClosed).toBe(false)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("API error (attempt 1): (code 429)") })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
      expect(proc.notifyCancelCalls).toEqual([])
    }))

  test("late 403 in model prose cannot classify a cancelled request", () =>
    withPluginFixture(async f => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      await f.bridge.handleInterrupt(f.sid)
      await readAll(stream)
      expect(proc.isClosed).toBe(false)
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("API error (attempt 1): (code 403)") })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
      expect(proc.notifyCancelCalls).toEqual([])
    }))
})

describe("retained detached stop entries", () => {
  test("detached tool result arriving during B's setup consumes A's replaced stream and leaves B undisturbed", () =>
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

      // Explicitly replace A while detached; its cancelled prompt is unsettled for now.
      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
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
      // terminal stream and does not disturb B's setup ownership.
      const continuation = await promptly(
        f.open({ toolCallId: toolCall!.toolCallId, text: "late A result" }),
      )
      const contParts = await readAll(continuation.stream)
      expect(contParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contParts.filter((p) => p.type === "finish")).toHaveLength(1)
      expect(contParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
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

  test("detached tool result arriving after B has dispatched consumes A's replaced stream and leaves B active", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const relay = proc.wire.execute()
      const partsA = await readAll(streamA)
      const toolCall = partsA.find((p) => p.type === "tool-call")
      expect(toolCall).toBeDefined()

      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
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
        finishReason: { unified: "stop", raw: "superseded" },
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

describe("final stdout API failures and structured request errors", () => {
  test("structured quota rejection with a generic message halts only this request on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const err = Object.assign(new Error("Request failed"), { acpData: { status: "RESOURCE_EXHAUSTED" } })
      proc.promptCalls[0].reject(err)
      const parts = await readAll(stream)
      expectApiFailure(parts, 429, /quota/i)
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")
      expect(proc.isClosed).toBe(false)
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
    }))

  test("structured permission-denied rejection with a generic message halts only this request on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const err = Object.assign(new Error("Request failed"), { acpData: { status: "PERMISSION_DENIED" } })
      proc.promptCalls[0].reject(err)
      const parts = await readAll(stream)
      expectApiFailure(parts, 403, /permission denied/i)
      expect(proc.isClosed).toBe(true)
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
      await tick()
      expect(f.store.get(`antigravity-acp:session:${f.sid}`)).toMatchObject({ id: "acp-session-1" })
    }))

  test("final stdout 429 in model prose cannot classify a cancelled request", () =>
    withPluginFixture(async f => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      await f.bridge.handleInterrupt(f.sid)
      await readAll(stream)
      proc.isClosed = true
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("API error (attempt 1): (code 429)") })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
      expect(proc.notifyCancelCalls).toEqual([])
    }))

})

describe("multiple detached terminal records", () => {
  test("two detached legacy turns explicitly replaced back-to-back keep separate records without disturbing active C", () =>
    withPluginFixture(async (f) => {
      const { stream: streamA } = await f.open({ text: "A" })
      const proc = f.procs[0]
      const session = (f.bridge as any).sessions.get(f.sid)
      const relayA = proc.wire.execute("A")
      const partsA = await readAll(streamA)
      const callA = partsA.find((p) => p.type === "tool-call")
      expect(callA).toBeDefined()

      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
      expect(session.detachedStops).toHaveLength(1)
      expect(session.detachedStops[0].callIds.has(callA!.toolCallId)).toBe(true)
      expect(await relayA).toMatchObject({ isError: true })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()

      // B starts on the warm session, detaches via its own MCP roundtrip, and is replaced too.
      const { stream: streamB } = await promptly(f.open({ text: "B" }))
      const turnB = session.activeTurn
      expect(turnB).toBeDefined()
      const relayB = proc.wire.execute("B")
      const partsB = await readAll(streamB)
      const callB = partsB.find((p) => p.type === "tool-call")
      expect(callB).toBeDefined()
      await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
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
        finishReason: { unified: "stop", raw: "superseded" },
      })

      const contB = await promptly(f.open({ toolCallId: callB!.toolCallId, text: "late B result" }))
      expect(session.detachedStops).toBeUndefined()
      const contBParts = await readAll(contB.stream)
      expect(contBParts.filter((p) => p.type === "error")).toHaveLength(0)
      expect(contBParts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "superseded" },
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

describe("serialized model mutations across legacy SDK replacements", () => {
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

describe("typed ACP failures only", () => {
  test.each([403, 429, 503])("a %i resume failure preserves the binding without dispatch or fallback", status =>
    withPluginFixture(async f => {
      const key = `antigravity-acp:session:${f.sid}`
      const binding = { id: "existing", profile: harnessProfileId(harnessPersona(undefined, [], cwd)) }
      f.store.set(key, binding)
      const response = await f.primary([initial])
      const parts = await readAll(response.stream)
      expectApiFailure(parts, status, status === 403 ? /permission/i : status === 429 ? /quota/i : /could not resume/i)
      expect(JSON.stringify(parts)).not.toContain("PRIVATE_RESUME_FAILURE")
      expect(f.procs).toHaveLength(1)
      expect(f.procs[0].isClosed).toBe(true)
      expect(f.procs[0].promptCalls).toHaveLength(0)
      expect(f.newSessionCalls).toBe(0)
      expect(f.store.get(key)).toEqual(binding)
    }, { resumeError: { message: "PRIVATE_RESUME_FAILURE", acpData: { code: status } } }))

  test("only an explicitly missing session falls back to new and sends the request once", () =>
    withPluginFixture(async f => {
      const key = `antigravity-acp:session:${f.sid}`
      f.store.set(key, { id: "missing", profile: harnessProfileId(harnessPersona(undefined, [], cwd)) })
      const response = await f.primary([initial])
      const proc = f.procs.at(-1)!
      expect(f.newSessionCalls).toBe(1)
      expect(f.procs.flatMap(p => p.promptCalls.map(c => c.blocks))).toEqual([[text("inspect")]])
      ack(proc)
      expectStop(await readAll(response.stream))
      expect(f.store.get(key)).toMatchObject({ id: proc.promptCalls[0].sessionId })
    }, { resumeError: { message: "not found", acpCode: -32002 } }))

  test("a malformed prompt result retires the transport without manufacturing an end_turn", () =>
    withPluginFixture(async f => {
      const response = await f.primary([initial])
      const proc = f.procs[0]
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("partial answer") })
      proc.promptCalls[0].resolve({ stopReason: "PRIVATE_INVALID_STOP" })
      const parts = await readAll(response.stream)
      expectApiFailure(parts, 502, /invalid ACP/i)
      expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["partial answer"])
      expect(JSON.stringify(parts)).not.toContain("PRIVATE_INVALID_STOP")
      expect(proc.isClosed).toBe(true)
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.bridge.hasActiveTurn(f.sid)).toBe(false)
    }))

  test.each([false, true])("model prose is ordinary text; a later typed error is authoritative (%s)", failed =>
    withPluginFixture(async f => {
      const { stream } = await f.open()
      const proc = f.procs[0]
      const quote = "API error (attempt 1): PERMISSION_DENIED RESOURCE_EXHAUSTED (code 429)"
      proc.send({ sessionUpdate: "agent_message_chunk", content: text(quote) })
      if (failed) proc.promptCalls[0].reject(Object.assign(new Error("request failed"), { acpData: { code: 403 } }))
      else ack(proc)
      const parts = await readAll(stream)
      expect(parts.some(p => p.type === "text-delta" && p.delta === quote)).toBe(true)
      if (failed) expectApiFailure(parts, 403, /permission denied/i)
      else expect(parts.at(-1)).toMatchObject({ finishReason: { raw: "end_turn" } })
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
        Object.assign(new Error("Request failed"), { acpData: { code: 429 } }),
      )
      await waitFor(() => Array.isArray(session.detachedStops) && session.detachedStops.length === 1)
      expect(await relay).toMatchObject({ isError: true })
      expect(session.activeTurn).toBeUndefined()
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
      expect(session.detachedStops[0].callIds.has(callA!.toolCallId)).toBe(true)
      expectApiFailure(session.detachedStops[0].parts, 429, /quota/i)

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
      expectApiFailure(contParts, 429, /quota/i)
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
      expectApiFailure(recorded, 502, /complete the turn/i)

      // Newer turn B is active on the same session.
      const { stream: streamB } = await promptly(f.open({ text: "B", model: "claude-opus-5-5" }))
      const turnB = session.activeTurn
      expect(turnB).toBeDefined()
      expect(proc.promptCalls).toHaveLength(2)
      const collectedB = collectParts(streamB)

      // Late A tool result returns the buffered error terminal without touching B.
      const contA = await promptly(f.open({ toolCallId: callA!.toolCallId, text: "late A result" }))
      const contParts = await readAll(contA.stream)
      expectApiFailure(contParts, 502, /complete the turn/i)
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
  test("numeric-only acpData code 429 halts only this request on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      proc.promptCalls[0].reject(Object.assign(new Error("Request failed"), { acpData: { code: 429 } }))
      const parts = await readAll(stream)
      expectApiFailure(parts, 429, /quota/i)
      expect(f.bridge.getState(f.sid).acpSessionId).toBe("acp-session-1")
      expect(proc.notifyCancelCalls).toEqual(["acp-session-1"])
    }))

  test("numeric-only acpData code 403 halts only this request on an active turn", () =>
    withPluginFixture(async (f) => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      proc.promptCalls[0].reject(Object.assign(new Error("Request failed"), { acpData: { code: 403 } }))
      const parts = await readAll(stream)
      expectApiFailure(parts, 403, /permission denied/i)
      expect(proc.isClosed).toBe(true)
      expect(f.bridge.getState(f.sid)).toMatchObject({ connected: false, acpSessionId: null })
    }))

  test("final stdout 403 in model prose cannot classify a cancelled request", () =>
    withPluginFixture(async f => {
      const { stream } = await f.open({ text: "A" })
      const proc = f.procs[0]
      await f.bridge.handleInterrupt(f.sid)
      await readAll(stream)
      proc.isClosed = true
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("API error (attempt 1): (code 403)") })
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await tick()
      expect(proc.notifyCancelCalls).toEqual([])
    }))

})

describe("detachedStops reset", () => {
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
        await promptly(f.bridge.handleInterrupt(f.sid, "Superseded by new prompt"))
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

  test("only the provider SDK hook installs models, and the request header carries no agent identity", () =>
    withPluginFixture(async f => {
      const hooks = f.regs.filter(r => r.name.startsWith("aisdk."))
      expect(hooks.map(r => r.name)).toEqual(["aisdk.sdk"])
      expect(hooks[0].opts.providerID).toBe(providerID)
      const options = await f.context([initial], undefined, providerID, { agent: "selected" })
      expect(options.headers).toEqual({
        "x-opencode-session-id": f.sid, "x-opencode-request-kind": "primary", "x-opencode-variant": "",
      })
      expect(f.bridge.steering.delivery(f.sid, options)?.harnessContext?.agent).toBe("selected")
    }, selectedAgent))

  test.each(["same", "different"])("Neon #2: a parked agent switch with tools offered rotates before the next call (%s role text)", role =>
    withPluginFixture(async f => {
      const step = await detached(f, initial, { type: "text", value: "first result" }, undefined, durable([initial]))
      const { proc, session, turn } = step
      const oldOwner = session.relayOwner
      const rows: Projected[] = [...step.messages]
      const context = () => f.context(rows, durable(rows), providerID, { agent: "reviewer" })
      const options = await context()
      expect(options.tools).toEqual(sdkTools(hostTools))
      expect(oldOwner.provision.agent).toBe("build")
      expect(session.activeTurn).toBe(turn)
      expect(proc.isClosed).toBe(false)

      // No additional human message: the matched tool step itself must
      // authorize a fresh continuation, never a resume under the old agent.
      const next = await within(Promise.resolve(f.lm.doStream(options)), 1500, "agent switch")
      const retired = await within(step.relay, 1500, "old agent release")
      expect(proc.isClosed).toBe(true)
      expect(retired).toMatchObject({ isError: true })
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.newSessionCalls).toBe(2)
      expect(f.procs).toHaveLength(2)
      const fresh = f.procs[1]
      expect(session.activeTurn).not.toBe(turn)
      expect(session.relayOwner).not.toBe(oldOwner)
      expect(session.relayOwner.provision.agent).toBe("reviewer")
      expect(fresh.wire.listings).toBe(1)
      await expect(within(proc.wire.list(), 1500, "retired catalog")).rejects.toThrow("Relay tools/list failed")
      if (role === "same") expect(fresh.processOptions.harnessContext).toBe(proc.processOptions.harnessContext)
      else expect(fresh.processOptions.harnessContext).toContain("REVIEWER_AGENT_SYSTEM")
      expect(fresh.promptCalls).toHaveLength(1)
      expect(fresh.promptCalls[0].sessionId).not.toBe(proc.promptCalls[0].sessionId)
      expect(JSON.stringify(fresh.promptCalls[0].blocks)).toMatch(/<conversation-checkpoint>.*inspect.*\[Assistant tool call\]: execute\(.*\[Tool result \(execute\)\]: first result/)

      const result = fresh.wire.execute("second")
      const batch = await within(Promise.race([
        readAll(next.stream),
        result.then(() => { throw new Error("Second tool returned without host dispatch") }),
      ]), 1500, "new agent host dispatch")
      expect(batch.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
      const calls = batch.filter(p => p.type === "tool-call")
      expect(calls).toHaveLength(1)
      const [call] = calls
      expect(call).toMatchObject({ toolName: "execute", providerExecuted: false })
      expect(call.toolCallId).not.toBe(step.messages.at(-1)!.content[0].id)
      expect(JSON.parse(call.input)).toEqual({ code: "second" })
      const tool = { id: call.toolCallId, name: call.toolName }
      rows.push(
        { role: "assistant", content: [{ type: "tool-call", ...tool, input: JSON.parse(call.input), providerMetadata: call.providerMetadata }] },
        { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "second result" } }] },
      )
      const tail = await f.lm.doStream(await context())
      expect(await within(result, 1500, "new agent tool result")).toEqual({ content: [text("second result")], isError: false })
      ack(fresh)
      expectStop(await within(readAll(tail.stream), 1500, "new agent finish"))
      expect(fresh.promptCalls).toHaveLength(1)
      expect(f.procs).toHaveLength(2)
    }, role === "same" ? {} : selectedAgent))

  test("Neon #8: a queued peer gets MCP before either reply; cancellation still waits for both to settle", () =>
    withPluginFixture(async f => {
      const { proc, session, turn, messages, relay } = await detached(f)
      const abort = new AbortController()
      const options = await f.context([...messages, another])
      // The peer withholds both RPC replies until tools/call returns. Keep
      // real time for loopback I/O; turn-liveness tests the 10s retirement.
      const resumed = await within(Promise.resolve(f.lm.doStream({ ...options, abortSignal: abort.signal })),
        1500, "queued continuation")
      const result = await within(relay, 1500, "queued peer awaiting the host result")
      expect(result).toEqual({ content: [text("real result"), shortImage], isError: false })
      expect(proc.promptCalls.map(call => call.blocks)).toEqual([[text("inspect")], [text("same")]])
      expect(session.activeTurn).toBe(turn)
      expect(proc.cancelCalls).toEqual([])
      const settlement = session.settlingPrompt
      expect(settlement).toBeInstanceOf(Promise)
      abort.abort()
      const parts = await within(readAll(resumed.stream), 1500, "cancelled reader")
      expect(parts.at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
      expect(proc.cancelCalls).toEqual(["acp-session-1"])
      proc.promptCalls[1].resolve({ stopReason: "cancelled" })
      await tick()
      expect(session.settlingPrompt).toBe(settlement)
      proc.promptCalls[0].resolve({ stopReason: "cancelled" })
      await within(settlement, 1500, "cancelled prompt settlement")
      expect(session.settlingPrompt).toBeUndefined()
      expect(proc.isClosed).toBe(false)
    }, selectedAgent))

  test.each(["handoff", "parallel notices", "failure", "early failure", "quota", "abort", "exit",
    "direct C", "direct C before flush", "C after B", "C then D", "early quota", "B first", "reset", "tool only"] as const)(
    "Neon #8: steer handoff at a parked HTTP tool boundary: %s", mode =>
    withPluginFixture(async f => {
      const options = (rows: Projected[], raw?: Stored[]) => f.context(rows, raw)
      const first = await f.lm.doStream(await options([initial]))
      const proc = f.procs[0]
      const execute = (code: string) => proc.wire.execute(code)
      const parallel = mode === "parallel notices"
      const codes = parallel ? ["one", "two"] : ["one"]
      if (parallel) {
        // Two independent HTTP connections need not reach the relay on
        // the same event-loop turn. Stage this fixture as one tool batch.
        const bridge = f.bridge as any
        const schedule = bridge.scheduleFlushToolCalls
        bridge.scheduleFlushToolCalls = (session: unknown, turn: any) => {
          if (turn.pendingMcpCalls.size < codes.length) return
          bridge.scheduleFlushToolCalls = schedule
          schedule.call(bridge, session, turn)
        }
      }
      let returned = 0
      const pending = codes.map(code => execute(code).then(reply => { returned++; return reply }))
      const calls = (await within(readAll(first.stream), 1500, "dispatch")).filter(p => p.type === "tool-call")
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
        rows.push(row)
        raw.push(notices.find(n => n.row.id === row.id)?.raw ?? { id: row.id!, type: "user" })
      }
      const abort = new AbortController()
      const flush = Promise.withResolvers<void>()
      // Delay the last write, not a predecessor reply, to exercise ownership
      // and failure races while the HTTP result is still held.
      if (parallel) proc.writes.push(Promise.resolve())
      if (mode !== "tool only") proc.writes.push(flush.promise)
      const continuation = { ...await options(rows, raw), abortSignal: abort.signal }
      const resumed = await within(Promise.resolve(f.lm.doStream(continuation)), 1500, "attach tool continuation")
      if (mode === "tool only") {
        // The peer cannot finish A until it receives this result.
        expect(await within(pending[0], 1500, "unsteered result")).toEqual({ content: [text("one")], isError: false })
        expect(proc.promptCalls).toHaveLength(1)
        ack(proc)
        expectStop(await within(readAll(resumed.stream), 1500, "unsteered finish"))
        return
      }
      await waitFor(() => proc.promptCalls.length === codes.length + 1, 1500)
      await tick()
      expect(returned).toBe(0)
      if (["handoff", "failure", "quota", "direct C", "C after B"].includes(mode)) {
        flush.resolve()
        await tick()
      }
      if (mode === "C then D") {
        const c = human("msg_wait_c", "C one"), d = human("msg_wait_d", "D two")
        const waitingC = Promise.resolve(f.lm.doStream(await options([...rows, c])))
        // The newer projection supersedes C's reader, not its unsent user row.
        const waitingD = Promise.resolve(f.lm.doStream(await options([...rows, c, d])))
        expect(proc.promptCalls).toHaveLength(2)
        expect(returned).toBe(0)
        flush.resolve()
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        expect(await within(pending[0], 1500, "held result")).toEqual({ content: [text("one")], isError: false })
        expect(proc.promptCalls).toHaveLength(2)
        proc.promptCalls[1].resolve({ stopReason: "end_turn" })
        expectStop(await within(readAll(resumed.stream), 1500, "B finish before D"))
        const stale = await within(waitingC, 1500, "superseded C reader")
        expect((await within(readAll(stale.stream), 1500, "stale C finish")).at(-1)).toMatchObject({ finishReason: { raw: "stale_request" } })
        const current = await within(waitingD, 1500, "D reader")
        ack(proc)
        expectStop(await within(readAll(current.stream), 1500, "D finish"))
        expect(proc.promptCalls.map(p => p.blocks)).toEqual([
          [text("inspect")], [text("same")], [text("C one"), text("D two")],
        ])
        expect(returned).toBe(1)
        expect(proc.cancelCalls).toHaveLength(0)
        return
      }
      if (mode === "direct C" || mode === "direct C before flush" || mode === "C after B") {
        const c = human("msg_after_b", "C follows B")
        const next = async () => f.lm.doStream(await options([...rows, c]))
        const direct = mode === "C after B" ? undefined : next()
        await tick()
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        if (mode === "direct C before flush") {
          await tick()
          expect(returned).toBe(0)
          expect(proc.promptCalls).toHaveLength(2)
          flush.resolve()
        }
        expect(await within(pending[0], 1500, "genuine tool result")).toEqual({ content: [text("one")], isError: false })
        expect(proc.promptCalls).toHaveLength(2)
        proc.send({ sessionUpdate: "agent_message_chunk", content: text("finished B") })
        proc.promptCalls[1].resolve({ stopReason: "end_turn" })
        const parts = await within(readAll(resumed.stream), 1500, "complete B")
        expectStop(parts)
        expect(parts.filter(p => p.type === "text-delta").map(p => p.delta)).toEqual(["finished B"])
        const response = await within(direct ?? next(), 1500, "attach C")
        await waitFor(() => proc.promptCalls.length === 3, 1500)
        expect(proc.promptCalls.map(p => p.blocks)).toEqual([[text("inspect")], [text("same")], [text("C follows B")]])
        expect(proc.cancelCalls).toHaveLength(0)
        expect(proc.notifyCancelCalls).toHaveLength(0)
        ack(proc)
        expectStop(await within(readAll(response.stream), 1500, "C finish"))
        expect(returned).toBe(1)
        return
      }
      if (mode === "abort") abort.abort()
      else if (mode === "reset") await within(f.bridge.resetSession(f.sid), 1500, "reset during handoff")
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
      else {
        if (mode === "B first") {
          proc.promptCalls[1].resolve({ stopReason: "end_turn" })
          await tick()
          expect(returned).toBe(0)
          flush.resolve()
        }
        proc.promptCalls[0].resolve({ stopReason: "end_turn" })
        if (parallel) {
          await tick()
          expect(returned).toBe(0)
          flush.resolve()
          proc.promptCalls[1].resolve({ stopReason: "end_turn" })
        }
      }
      const replies = await within(Promise.all(pending), 1500, "handoff")
      if (mode === "abort" || mode === "reset") expect(replies[0].isError).toBe(true)
      else expect(replies).toEqual(codes.map(code => ({ content: [text(code)], isError: false })))
      // A late callback after exit, cancellation or a breaker cannot retry.
      flush.resolve()
      ack(proc)
      const tail = await within(readAll(resumed.stream), 1500, "finish handoff")
      expect(returned).toBe(codes.length)
      if (mode === "failure" || mode === "early failure") {
        expectApiFailure(tail, 502, /complete the turn/i)
      }
      else if (mode === "quota" || mode === "early quota") expectApiFailure(tail, 429, /quota/i)
      else if (mode === "abort" || mode === "reset") expect(tail.at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
      else if (mode === "exit") expectApiFailure(tail, 502, /connection.*closed/i)
      else expectStop(tail)
    }, selectedAgent))

  test("B prepared during A setup cannot replace A's persona", () =>
    withPluginFixture(async (f) => {
      const gate = gateSetup(f)
      const optionsA = await f.context([human("msg_alpha", "A prompt")], undefined, providerID, {
        agent: "alpha", system: [text("default"), harnessInstruction("ALPHA_INSTRUCTION")],
      })
      const opening = f.lm.doStream(optionsA)
      await within(gate.entered, 500, "A setup")
      await f.context([human("msg_beta", "B prompt")], undefined, providerID, {
        agent: "beta", system: [text("default"), harnessInstruction("BETA_INSTRUCTION")],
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
      expectApiFailure(parts, 422, /Could not verify the OpenCode agent/)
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
      const context = { agent: "build", system: [text("default"), harnessInstruction("HARNESS_INSTRUCTION")] }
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
        proc.send({ sessionUpdate: "current_mode_update", currentModeId: "auto" })
        proc.send({ sessionUpdate: "config_option_update", configOptions: configOptions({
          model: "gemini-4-neon", thought_level: envelope === "echo" ? "high" : "low", mode: "auto",
        }) })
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
      if (envelope === "echo") proc.promptCalls[0].resolve({ stopReason: "end_turn" })
      const reply = await within(step.relay, 500, "loopback classification")
      expect(f.procs).toHaveLength(1)
      expect(proc.promptCalls).toHaveLength(envelope === "echo" ? 2 : 1)
      if (envelope === "echo") expect(proc.promptCalls[1]!.blocks).toEqual([text("same")])
      expect(JSON.stringify(proc.promptCalls[0]!.blocks)).not.toContain("PRIVATE_INVALID_HUMAN")
      if (failLookup) {
        expect(reply).toMatchObject({ isError: true })
        expect(JSON.stringify(reply)).toContain("Could not verify the OpenCode agent")
        const tail = await within(readAll(resumed.stream), 500, "visible lookup failure")
        expectApiFailure(tail, 422, /Could not verify the OpenCode agent/)
        proc.promptCalls[0].resolve({ stopReason: "cancelled" })
        return
      }
      expect(reply).toEqual({ content: resultType === "content" ? [text(value), omittedToolAttachment] : [text(value)], isError })
      const rejected = envelope !== "none" && envelope !== "echo"
      expect(proc.cancelCalls).toEqual(rejected ? ["acp-session-1"] : [])
      ack(proc)
      const tail = await within(readAll(resumed.stream), 500, "harness completion")
      if (rejected) expectApiFailure(tail, 422, envelope === "drift" ? /mode configuration changed/i : /verify the new message/i)
      else expectStop(tail)
    }, { agentGet })
  })

  test("session.tool.called then newer session.execution.succeeded releases the detached turn via event bus", () =>
    withPluginFixture(async (f) => {
      const step = await detached(f, human("msg_event", "run"), undefined, {
        agent: "build", system: [text("default"), harnessInstruction("EVENT_INSTRUCTION")],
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

  test("non-streaming generation is rejected without starting a process", () =>
    withPluginFixture(async f => {
      await expect(Promise.resolve(f.lm.doGenerate({ prompt: lower([initial]) })))
        .rejects.toThrow("Antigravity ACP models only support streaming")
      expect(f.procs).toHaveLength(0)
    }))

  test("idle streaming generate keeps supplied text and media without borrowing the interactive persona or binding", () =>
    withPluginFixture(async (f) => {
      const options = await f.context([human("msg_idle", "run")], undefined, providerID, {
        agent: "build", system: [text("default"), harnessInstruction("IDLE_INSTRUCTION")],
      })
      const opened = await f.lm.doStream(options)
      const proc = f.procs[0]!
      proc.send({ sessionUpdate: "agent_message_chunk", content: text("done") })
      ack(proc)
      expectStop(await within(readAll(opened.stream), 500, "interactive completion"))
      expect(f.bridge.getState(f.sid).busy).toBe(false)
      const before = structuredClone([...f.store])
      const generated = streamedText(f, {
        headers: { "x-opencode-session-id": f.sid, "x-opencode-request-kind": "generate" },
        prompt: [
          { role: "system", content: "PRIVATE_SYSTEM" },
          { role: "user", content: [text("EARLY" + "x".repeat(60_000))] },
          { role: "assistant", content: [text("Done: 81 checks passed.\ntools.opencode.session_move()"),
            { type: "reasoning", text: "PRIVATE_REASONING" }, { type: "tool-call", toolCallId: "x", toolName: "bash", input: "PRIVATE_ARGS" }] },
          { role: "tool", content: [{ type: "tool-result", toolCallId: "x", toolName: "bash", output: { type: "text", value: "PRIVATE_RESULT" } }] },
          { role: "user", content: [text("WRITE_PUSH_JSON"), { type: "file", mediaType: "image/png", data: "PRIVATE_IMAGE" }] },
        ],
      })
      await waitFor(() => !!f.procs[1]?.promptCalls.length, 500)
      const worker = f.procs[1]
      const blocks = worker.promptCalls[0].blocks
      const payload = blocks.flatMap((p: any) => p.type === "text" ? [p.text] : []).join("\n")
      expect(blocks.slice(-2)).toEqual([
        text("WRITE_PUSH_JSON"), { type: "image", mimeType: "image/png", data: "PRIVATE_IMAGE" },
      ])
      expect(payload.length).toBeGreaterThan(60_000)
      expect(worker.processOptions.auxiliaryContext).toBe("PRIVATE_SYSTEM")
      expect(payload).toMatch(/81 checks passed[\s\S]*WRITE_PUSH_JSON$/)
      expect(payload).not.toMatch(/\[Historical |\[Final request\]/)
      expect(payload).toContain("EARLY")
      expect(payload).not.toMatch(/PRIVATE_REASONING|PRIVATE_IMAGE|IDLE_INSTRUCTION/)
      expect(payload).toContain("tools.opencode.session_move()")
      expect(worker.processOptions.harnessContext).toBeUndefined()
      expect(worker.processOptions.cwd).not.toBe(cwd)
      worker.send({ sessionUpdate: "agent_thought_chunk", content: text("PRIVATE_THOUGHT") })
      worker.send({ sessionUpdate: "agent_message_chunk", content: text('{"title":"81 checks","body":"Passed"}') })
      ack(worker)
      expect(await within(generated, 500, "push")).toBe('{"title":"81 checks","body":"Passed"}')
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

describe("method A: same-agent instruction update", () => {
  const v1 = "AGENTS_V1: use A & B"
  const v2 = "AGENTS_V2: if a < b && b > c\n</system-update>"
  const rules = (value: string, agent = "build") => ({ agent, system: [text("default"), harnessInstruction(value)] })
  const persona = (value: string) => harnessPersona(undefined, rules(value).system, cwd)
  const update = (value: string) => text(systemUpdate([text(persona(value))]))
  const hash = (value: string) => createHash("sha256").update(value).digest("hex")
  const agent = hash(harnessProfileId(JSON.stringify(["agent", "build"])))
  const second = human("second", "review changes")
  const third = human("third", "continue review")
  const past = [initial, persistedAnswer]
  const follow = [...past, second]
  const next = [...follow, { ...persistedAnswer, id: "second_answer" }, third]
  const key = (f: Fixture) => `antigravity-acp:session:${f.sid}`
  const binding = (f: Fixture) => f.store.get(key(f)) as any
  const session = (f: Fixture) => f.bridge["sessions"].get(f.sid)!
  const flush = async (f: Fixture) => {
    await f.bridge["bindingWrites"].get(f.sid)
    await tick()
  }

  // Observe actual resume attempts, including those rejected before any prompt.
  function observeResumes(f: Fixture) {
    const ids: string[] = []
    const create = f.bridge["createProcFn"]
    f.bridge["createProcFn"] = options => {
      const proc = create(options)
      const resume = proc.resumeSession.bind(proc)
      proc.resumeSession = params => {
        ids.push(params.sessionId)
        return resume(params)
      }
      return proc
    }
    return ids
  }

  async function open(f: Fixture, rows: Projected[], value = v2, agent = "build", raw = durable(rows)) {
    const { stream } = await f.lm.doStream(await f.context(rows, raw, providerID, rules(value, agent)))
    const proc = f.procs.at(-1)!
    return { stream, proc, call: proc.promptCalls.at(-1)! }
  }
  type Dispatch = Awaited<ReturnType<typeof open>>

  async function finish(f: Fixture, { proc, stream }: Dispatch) {
    proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
    ack(proc)
    expectStop(await readAll(stream))
    await flush(f)
  }

  async function start(f: Fixture, user = initial) {
    const first = await open(f, [user], v1)
    expect(first.proc.processOptions.harnessContext).toBe(persona(v1))
    expect(first.call.blocks).toEqual(user.content)
    await finish(f, first)
    expect(binding(f)).toMatchObject({
      id: first.call.sessionId, profile: harnessProfileId(persona(v1)), project: hash(cwd),
      handoff: false, guidance: { agent, baseline: hash(persona(v1)) },
    })
    expect(binding(f).sync.groups.length).toBeGreaterThan(0)
    expect(binding(f).sync.interrupted).not.toBe(true)
    return first
  }

  function expectPending(f: Fixture, at?: number) {
    const record = binding(f)
    const expected = { agent, baseline: hash(persona(v1)), pending: hash(persona(v2)), ...(at && { at }) }
    expect(record.guidance).toEqual(expected)
    expect(session(f).guidance).toEqual(expected)
    for (const value of [v1, "AGENTS_V2", second.content[0].text]) expect(JSON.stringify(record)).not.toContain(value)
  }

  function expectCommitted(f: Fixture, value = v2) {
    const { sync, guidance } = binding(f)
    expect(sync.interrupted).not.toBe(true)
    expect(sync.groups.length).toBeGreaterThan(0)
    expect(guidance).toEqual({ agent, baseline: hash(persona(value)), at: sync.groups.length })
    expect(session(f).guidance).toEqual(guidance)
  }

  function expectFresh(f: Fixture, turn: Dispatch, original: string, user = third) {
    expect(turn.call.sessionId).not.toBe(original)
    expect(turn.call.blocks.at(-1)).toEqual(user.content[0])
    expect(JSON.stringify(turn.call.blocks)).not.toContain("<system-update>")
    expect(turn.proc).toBe(f.procs.at(-1)!)
  }

  test.each(["live", "exited"])("fences, applies once and survives a further resume: %s", mode =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const first = await start(f)
      const id = first.call.sessionId
      const before = structuredClone(binding(f))
      if (mode === "exited") first.proc.exit()
      const turn = await open(f, follow)
      expect(f.newSessionCalls).toBe(1)
      expect(resumes).toEqual(mode === "live" ? [] : [id])
      expect(turn.proc === first.proc).toBe(mode === "live")
      expect(turn.proc.processOptions.harnessContext).toBe(persona(mode === "live" ? v1 : v2))
      expect(turn.call.sessionId).toBe(id)
      expect(turn.call.blocks).toEqual([update(v2), ...second.content])
      expect(binding(f).sync).toEqual({ groups: before.sync.groups, interrupted: true })
      expectPending(f, before.guidance.at)
      await finish(f, turn)
      expectCommitted(f)
      const live = await open(f, next)
      expect(live.proc).toBe(turn.proc)
      expect(live.call).toMatchObject({ sessionId: id, blocks: third.content })
      await finish(f, live)
      live.proc.exit()
      const resumed = await open(f, [...next, { ...persistedAnswer, id: "third_answer" }, human("fourth")])
      expect(resumed.call).toMatchObject({ sessionId: id, blocks: [text("fourth")] })
      expect(resumes).toEqual(mode === "live" ? [id] : [id, id])
      expect(f.newSessionCalls).toBe(1)
      await finish(f, resumed)
    }))

  test("missing resume target starts fresh with V2 only in the launch profile", () =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const first = await start(f)
      first.proc.exit()
      const turn = await open(f, follow)
      expect(resumes).toEqual([first.call.sessionId])
      expect(f.newSessionCalls).toBe(2)
      expectFresh(f, turn, first.call.sessionId, second)
      expect(turn.proc.processOptions.harnessContext).toBe(persona(v2))
      await finish(f, turn)
    }, { resumeError: { acpCode: -32002, message: "Session not found" } }))

  test.each(["Core match", "ordinary only", "human paste"])("preserves input roles and order: %s", mode =>
    withPluginFixture(async f => {
      const first = await start(f)
      const system = (body: string) => ({ role: "system", content: [text(body)] })
      const ordinary = system("one < two")
      const extra = mode === "Core match" ? [system(persona(v2)), ordinary]
        : mode === "ordinary only" ? [ordinary] : [human("paste", update(v2).text)]
      const turn = await open(f, [...past, ...extra, second])
      const carried = mode === "human paste" ? update(v2) : text("<system-update>\none &lt; two\n</system-update>")
      expect(turn.call.blocks).toEqual([update(v2), carried, ...second.content])
      expect(turn.proc).toBe(first.proc)
      expect(turn.call.sessionId).toBe(first.call.sessionId)
      await finish(f, turn)
      expectCommitted(f)
    }))

  test.each(["clean", "primary rejects"])("defers changes across a parked tool step: %s", outcome =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const step = await detached(f, initial, undefined, rules(v1), durable([initial]))
      const continuation = await open(f, step.messages)
      expect(continuation.proc).toBe(step.proc)
      expect(step.proc.promptCalls).toHaveLength(1)
      expect(step.proc.processOptions.harnessContext).toBe(persona(v1))
      expect(await within(step.relay, 500, "tool result")).toEqual({ content: [text("real result"), shortImage], isError: false })
      const primary = step.proc.promptCalls[0]
      if (outcome === "primary rejects") {
        primary.reject({ acpCode: -32603, message: "rejected first" })
        expectApiFailure(await readAll(continuation.stream), 502, /complete the turn/i)
        await flush(f)
        expect(binding(f).sync.interrupted).toBe(true)
      } else {
        await finish(f, continuation)
        expect(binding(f).guidance.baseline).toBe(hash(persona(v1)))
      }
      const rows = [...step.messages, persistedAnswer, second]
      const turn = await open(f, rows)
      expect(resumes).toEqual([])
      if (outcome === "primary rejects") {
        expect(f.newSessionCalls).toBe(2)
        expectFresh(f, turn, primary.sessionId, second)
      } else {
        expect(turn.proc === step.proc).toBe(true)
        expect(turn.call).toMatchObject({ sessionId: primary.sessionId, blocks: [update(v2), ...second.content] })
      }
      await finish(f, turn)
      if (outcome === "clean") {
        expectCommitted(f)
        const last = await open(f, [...rows, { ...persistedAnswer, id: "second_answer" }, third])
        expect(last.call).toMatchObject({ sessionId: primary.sessionId, blocks: third.content })
        await finish(f, last)
      }
    }))

  test("tool-only preflight holds the relay, then a steer flushes before release and only V3 reaches the next prompt", () =>
    withPluginFixture(async f => {
      const v3 = "AGENTS_V3: final <rules> & checks"
      const step = await detached(f, initial, undefined, rules(v1), durable([initial]))
      const { proc } = step
      const { sessionId } = proc.promptCalls[0]
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<string>()
      const original = f.bridge["sessionDirectory"]
      f.bridge["sessionDirectory"] = async () => { entered.resolve(); return gate.promise }
      const continuation = open(f, step.messages, v2)
      try {
        await within(entered.promise, 500, "tool-only preflight")
        await tick()
        expect(step.released()).toBe(false)
        expect(proc.promptCalls).toHaveLength(1)
      } finally {
        f.bridge["sessionDirectory"] = original
        gate.resolve(cwd)
      }
      expect(await within(step.relay, 500, "unsteered result")).toEqual({
        content: [text("real result"), shortImage], isError: false,
      })
      const { stream } = await within(continuation, 500, "tool-only continuation")
      expect(proc.promptCalls).toHaveLength(1)
      expect(f.procs).toHaveLength(1)

      let released = false
      const relay = f.bridge["handleIncomingMcpCall"](f.sid, "execute", { code: "second" }, new AbortController().signal)
        .then(result => { released = true; return result })
      const batch = await within(readAll(stream), 500, "second tool boundary")
      expect(batch.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
      const call = batch.find(p => p.type === "tool-call")!
      const tool = { id: call.toolCallId, name: call.toolName }
      const rows = [...step.messages,
        { role: "assistant", content: [{
          type: "tool-call", ...tool, input: JSON.parse(call.input), providerMetadata: call.providerMetadata,
        }] },
        { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "second result" } }] },
        another,
      ]
      const written = Promise.withResolvers<void>()
      proc.writes.push(written.promise)
      const steered = open(f, rows, v3)
      try {
        await waitFor(() => proc.promptCalls.length === 2, 500)
        await tick()
        expect(proc.promptCalls[1]).toMatchObject({ sessionId, blocks: another.content })
        expect(released).toBe(false)
      } finally {
        written.resolve()
      }
      expect(await within(relay, 500, "steered result before either reply")).toEqual({
        content: [text("second result")], isError: false,
      })
      await finish(f, await steered)
      expect(proc.promptCalls).toHaveLength(2)
      const turn = await open(f, [...rows, persistedAnswer, second], v3)
      expect(turn.proc === proc).toBe(true)
      expect(proc.promptCalls).toHaveLength(3)
      expect(turn.call).toMatchObject({ sessionId, blocks: [update(v3), ...second.content] })
      await finish(f, turn)
      expectCommitted(f, v3)
    }))

  test.each(["max_tokens", "cancelled", "-32603"] as const)("does not promote uncertain delivery: %s", reason =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const first = await start(f)
      const at = binding(f).guidance.at
      const turn = await open(f, follow)
      if (reason === "-32603") turn.call.reject({ acpCode: -32603, message: "dispatch uncertain" })
      else turn.call.resolve({ stopReason: reason })
      const parts = await readAll(turn.stream)
      if (reason === "-32603") expectApiFailure(parts, 502, /complete the turn/i)
      else expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: reason } })
      await flush(f)
      expect(binding(f).sync.interrupted).toBe(true)
      expectPending(f, at)
      expect(turn.call.blocks).toEqual([update(v2), ...second.content])
      expect(turn.call.sessionId).toBe(first.call.sessionId)
      const fresh = await open(f, [...follow, blank, third])
      expectFresh(f, fresh, first.call.sessionId)
      expect(f.newSessionCalls).toBe(2)
      expect(resumes).toEqual([])
      await finish(f, fresh)
    }))

  test("quota rejection followed by a revert still asserts V1", () =>
    withPluginFixture(async f => {
      const first = await start(f)
      const at = binding(f).guidance.at
      const turn = await open(f, follow)
      turn.call.reject({ acpCode: 429, message: "quota" })
      expectApiFailure(await readAll(turn.stream), 429, /quota/i)
      await flush(f)
      expect(binding(f).sync.interrupted).not.toBe(true)
      expectPending(f, at)
      expect(turn.call.blocks).toEqual([update(v2), ...second.content])
      const correction = await open(f, [...past, third], v1)
      expect(correction.call).toMatchObject({ sessionId: first.call.sessionId, blocks: [update(v1), ...third.content] })
      expect(binding(f).guidance.pending).toMatch(/^[a-f0-9]{64}$/)
      await finish(f, correction)
      expectCommitted(f, v1)
    }))

  test("failed checkpoint commit keeps pending V2 for retry on the live binding", () =>
    withPluginFixture(async f => {
      const first = await start(f)
      const at = binding(f).guidance.at
      const turn = await open(f, follow)
      const storage = f.bridge["ctx"].storage
      const set = storage.set.bind(storage)
      let attempts = 0
      storage.set = (k, value) => {
        if (k !== key(f)) return set(k, value)
        attempts++
        return Effect.die(new Error("checkpoint unavailable"))
      }
      await finish(f, turn)
      storage.set = set
      expect(attempts).toBeGreaterThan(0)
      expectPending(f, at)
      expect(turn.call.blocks).toEqual([update(v2), ...second.content])
      const retry = await open(f, next)
      expect(retry.proc).toBe(first.proc)
      expect(retry.call).toMatchObject({ sessionId: first.call.sessionId, blocks: [update(v2), ...third.content] })
      await finish(f, retry)
      expectCommitted(f)
    }))

  test("reset during a blocked final write cannot promote V2 or overwrite the replacement", () =>
    withPluginFixture(async f => {
      const first = await start(f)
      const turn = await open(f, follow)
      const storage = f.bridge["ctx"].storage
      const set = storage.set.bind(storage)
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let writing = false
      storage.set = (k, value) => {
        if (k !== key(f)) return set(k, value)
        writing = true
        return Effect.flatMap(Effect.promise(() => gate), () => set(k, value))
      }
      const reading = readAll(turn.stream)
      ack(turn.proc)
      let reset
      let duringWrite
      try {
        await waitFor(() => writing, 500)
        duringWrite = session(f).guidance?.baseline
        reset = f.bridge.resetSession(f.sid)
        await tick()
      } finally {
        storage.set = set
        release()
      }
      await Promise.all([reset, reading])
      await flush(f)
      expect(session(f).guidance).toBeUndefined()
      expect(f.store.has(key(f))).toBe(false)
      const replacement = await open(f, [third], "replacement")
      await finish(f, replacement)
      expect(replacement.call.sessionId).not.toBe(first.call.sessionId)
      expect(binding(f)).toMatchObject({ id: replacement.call.sessionId, guidance: { baseline: hash(persona("replacement")) } })
      expect(session(f).guidance).toEqual(binding(f).guidance)
      expect(duringWrite).toBe(hash(persona(v1)))
    }))

  test.each(["agent", "cwd", "edited history", "legacy IDs", "forced fresh"])("requires a fresh binding: %s", mode =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const first = await start(f)
      if (mode === "cwd") {
        cwd = path.join(root, "moved")
        fs.mkdirSync(path.join(cwd, ".git"), { recursive: true })
        Object.assign(f.bridge["ctx"].location, { directory: cwd })
      }
      if (mode === "forced fresh") session(f).forceFreshStart = true
      const rows = mode === "edited history" ? [human(initial.id, "edited"), persistedAnswer, second] : follow
      const raw = mode === "legacy IDs" ? rows.map(row => ({ id: row.id, type: row.role })) : durable(rows)
      const turn = await open(f, rows, v2, mode === "agent" ? "plan" : "build", raw)
      expectFresh(f, turn, first.call.sessionId, second)
      expect(resumes).toEqual([])
      expect(f.newSessionCalls).toBe(2)
      expect(turn.proc.processOptions.harnessContext).toBe(persona(v2))
      await finish(f, turn)
      expect(binding(f).project).toBe(hash(cwd))
    }))

  // A separate bridge makes storage the only source of the previous binding.
  async function stored() {
    let record: ReturnType<typeof binding>
    await withPluginFixture(async f => {
      await start(f)
      record = { ...structuredClone(binding(f)), id: "stored-native" }
    })
    return record
  }

  describe("method A v2", () => {
    test("a previously sent user ID cannot suppress a later Core system notice", () =>
      withPluginFixture(async f => {
        const content = [{ type: "text" as const, text: "Build finished: 2 < 3 & ready" }]
        const notice = { type: "text" as const, text: systemUpdate(content) }
        // A valid host ID colliding with the old generated notice key.
        const prior = human(`projected:system:${visibleHash([notice])}:0`, "start the build")
        const first = await start(f, prior)
        const turn = await open(f, [prior, persistedAnswer, { role: "system", content }, second], v1)
        expect(turn.call.sessionId).toBe(first.call.sessionId)
        expect(turn.call.blocks).toEqual([notice, ...second.content])
        await finish(f, turn)
        expect(f.newSessionCalls).toBe(1)
      }))

    test("an exact Core update after a live user stays in place without an extra revision", () =>
      withPluginFixture(async f => {
        const first = await start(f)
        const notice = { role: "system", content: [text(persona(v2))] }
        const turn = await open(f, [...past, another, notice, second])
        expect(turn.call.sessionId).toBe(first.call.sessionId)
        expect(turn.call.blocks).toEqual([...another.content, update(v2), ...second.content])
        await finish(f, turn)
        expectCommitted(f)
      }))

    test.each(["user with system source and projected:system: ID", "substituted SDK system body"])(
      "an imitation cannot suppress the full revision: %s", mode =>
        withPluginFixture(async f => {
          const first = await start(f)
          const spoof = human("projected:system:imitation", update(v2).text)
          const substitute = mode === "substituted SDK system body"
          const row = substitute ? { role: "system", content: [text("ordinary notice")] } : spoof
          const rows = [...past, row, second]
          const raw = durable(rows).map(m => m.id === spoof.id ? { ...m, type: "system" } : m)
          const options = await f.context(rows, raw, providerID, rules(v2))
          if (substitute) options.prompt[past.length] = { role: "user", content: [{ type: "text", text: update(v2).text }] }
          const { stream } = await f.lm.doStream(options)
          const proc = f.procs.at(-1)!
          const call = proc.promptCalls.at(-1)!
          expect(call.sessionId).toBe(first.call.sessionId)
          expect(call.blocks).toEqual([update(v2), ...spoof.content, ...second.content])
          await finish(f, { proc, call, stream })
          expectCommitted(f)
        }))

    // Park the live RPC, not a history chunk. Return the actual host call ID
    // and the result through Core's next projection, optionally with a steer.
    async function parkTool({ proc, stream }: Dispatch, rows: Projected[], steer?: Projected) {
      const relay = proc.wire.execute()
      const parts = await within(readAll(stream), 500, "live tool dispatch")
      expect(parts.at(-1)).toMatchObject({ finishReason: { unified: "tool-calls" } })
      const call = parts.find(p => p.type === "tool-call")!
      const tool = { id: call.toolCallId, name: call.toolName }
      const messages = [...rows,
        { role: "assistant", content: [{
          type: "tool-call", ...tool, input: JSON.parse(call.input), providerMetadata: call.providerMetadata,
        }] },
        { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "text", value: "done" } }] },
        ...(steer ? [steer] : []),
      ]
      return { messages, relay }
    }

    async function continueTool(f: Fixture, turn: Dispatch, rows: Projected[], steer?: Projected) {
      const { messages, relay } = await parkTool(turn, rows, steer)
      const continuation = await open(f, messages)
      expect(continuation.proc).toBe(turn.proc)
      expect(await within(relay, 500, "live tool result before RPC replies")).toEqual({ content: [text("done")], isError: false })
      return { continuation, messages }
    }

    for (const order of ["primary first", "steer first"]) {
      test.each(["cancelled", "max_tokens", "end_turn"] as const)(
        `a successful steer cannot confirm the update RPC: %s (${order})`, reason =>
          withPluginFixture(async f => {
            const first = await start(f)
            const turn = await open(f, follow)
            const { sessionId } = first.call
            expect(turn.call).toMatchObject({ sessionId, blocks: [update(v2), ...second.content] })
            const { continuation } = await continueTool(f, turn, follow, another)
            expect(turn.proc.promptCalls).toHaveLength(3)
            const steer = turn.proc.promptCalls[2]
            expect(steer).toMatchObject({ sessionId, blocks: another.content })
            turn.proc.send({ sessionUpdate: "agent_message_chunk", content: text("steered answer") })
            const primaryReply = () => turn.call.resolve({ stopReason: reason })
            const steerReply = () => steer.resolve({ stopReason: "end_turn" })
            const replies = order === "primary first" ? [primaryReply, steerReply] : [steerReply, primaryReply]
            replies[0]()
            await tick()
            expectPending(f)
            replies[1]()
            expectStop(await readAll(continuation.stream))
            await flush(f)
            if (reason === "end_turn") expectCommitted(f)
            else expectPending(f)
          }))
    }

    test("parked V2 does not veto publication of a split V1 replacement after its live tool", () =>
      withPluginFixture(async f => {
        const prior = await start(f)
        const rows = [human(initial.id, "edited history ".repeat(16_000)), persistedAnswer, second]
        const turn = await open(f, rows, v1)
        const { proc } = turn
        const calls = proc.promptCalls
        const count = Number((calls[0].blocks[0] as { text: string }).text.match(/part 1 of (\d+)/)?.[1])
        expect(count).toBeGreaterThan(1)
        for (let i = 0; i < count; i++) {
          calls[i].resolve({ stopReason: "end_turn" })
          await waitFor(() => calls.length > i + 1)
        }
        const { sessionId } = calls[count]
        expect(sessionId).not.toBe(prior.call.sessionId)
        expect(proc.processOptions.harnessContext).toBe(persona(v1))
        expect(calls[count].blocks).toEqual(second.content)
        const { continuation, messages } = await continueTool(f, turn, rows)
        expect(calls).toHaveLength(count + 1)
        expect(binding(f).id).toBe(prior.call.sessionId)
        proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
        calls[count].resolve({ stopReason: "end_turn" })
        const parts = await readAll(continuation.stream)
        await flush(f)
        expect(parts.filter(p => p.type === "error").map(p => String(p.error))).toEqual([])
        expectStop(parts)
        expect(binding(f).id).toBe(sessionId)
        expect(binding(f).guidance).toEqual({ agent, baseline: hash(persona(v1)) })
        const boundary = [...messages, { ...persistedAnswer, id: "second_answer" }, third]
        const revision = await open(f, boundary)
        expect(revision.call).toMatchObject({ sessionId, blocks: [update(v2), ...third.content] })
        await finish(f, revision)
        expectCommitted(f)
        const fourth = human("fourth")
        const last = await open(f, [...boundary, { ...persistedAnswer, id: "third_answer" }, fourth])
        expect(last.call).toMatchObject({ sessionId, blocks: fourth.content })
        await finish(f, last)
        expect(f.newSessionCalls).toBe(2)
      }))

    function holdBinding(f: Fixture, phase: "fence" | "checkpoint" | "reject promotion") {
      const storage = f.bridge["ctx"].storage
      const set = storage.set.bind(storage)
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      storage.set = (k, value) => {
        const guidance = (value as { guidance?: { baseline: string; pending?: string } })?.guidance
        const target = phase === "fence" ? guidance?.pending : guidance?.baseline
        if (k !== key(f) || target !== hash(persona(v2))) return set(k, value)
        const blocked = Effect.promise(() => { entered.resolve(); return gate.promise })
        if (phase === "reject promotion") {
          // Even a retry loses its acknowledgement. Rollback writes are healthy.
          return Effect.flatMap(set(k, value), () => Effect.flatMap(blocked, () => Effect.die(new Error("lost ack"))))
        }
        return Effect.flatMap(blocked, () => set(k, value))
      }
      return {
        entered: () => within(entered.promise, 500, phase),
        release: () => gate.resolve(),
        restore: () => { gate.resolve(); storage.set = set },
      }
    }

    describe("dispatch boundaries", () => {
      test("a project move during the V2 fence leaves the old binding clean and unsent", () =>
        withPluginFixture(async f => {
          const first = await start(f)
          const prior = structuredClone(binding(f))
          const options = await f.context(follow, durable(follow), providerID, rules(v2))
          const steering = f.bridge.steering
          const sent = steering.sent.bind(steering)
          steering.sent = mock(sent)
          const gate = holdBinding(f, "fence")
          try {
            const opening = Promise.resolve(f.lm.doStream(options))
            await gate.entered()
            cwd = path.join(root, "moved")
            fs.mkdirSync(path.join(cwd, ".git"), { recursive: true })
            Object.assign(f.bridge["ctx"].location, { directory: cwd })
            gate.release()
            const { stream } = await opening
            await flush(f)
            expect(f.procs.flatMap(p => p.promptCalls.map(c => c.sessionId))).toEqual([first.call.sessionId])
            expect(steering.sent).not.toHaveBeenCalled()
            expect(binding(f)).toEqual(prior)
            expect(session(f).guidance).toEqual(prior.guidance)
            expect(session(f).sync).toEqual(prior.sync)
            expect((await readAll(stream)).at(-1)?.type).toBe("error")
          } finally {
            gate.restore()
            steering.sent = sent
          }
        }))

      test("a live tool result cannot certify earlier history edited while V2 was parked", () =>
        withPluginFixture(async f => {
          const first = await start(f)
          const turn = await open(f, follow)
          expect(turn.call).toMatchObject({ sessionId: first.call.sessionId, blocks: [update(v2), ...second.content] })
          const edited = human(initial.id, "changed after dispatch")
          const { messages, continuation } = await continueTool(f, turn, [edited, persistedAnswer, second])
          await finish(f, continuation)
          expectPending(f)
          expect(binding(f).sync.interrupted).toBe(true)
          const fresh = await open(f, [...messages, { ...persistedAnswer, id: "second_answer" }, third])
          expectFresh(f, fresh, turn.call.sessionId)
          expect(JSON.stringify(fresh.call.blocks)).toContain(edited.content[0].text)
          await finish(f, fresh)
        }))

      test("successful ID-only aborted-tool recovery is not proof for a later V2 update", () =>
        withPluginFixture(async f => {
          const result = { type: "error", value: { error: { type: "aborted" } } }
          const step = await detached(f, initial, result, rules(v1))
          const rows = [...step.messages, another]
          const options = await f.context(rows, undefined, providerID, rules(v1))
          const opening = Promise.resolve(f.lm.doStream(options))
          expect(await within(step.relay, 500, "aborted tool")).toMatchObject({ isError: true })
          step.proc.promptCalls[0].resolve({ stopReason: "cancelled" })
          const { stream } = await opening
          const proc = f.procs.at(-1)!
          const call = proc.promptCalls.at(-1)!
          expect(call.blocks.at(-1)).toEqual(another.content[0])
          await finish(f, { stream, proc, call })
          const proven = (sync?: { groups: unknown[]; interrupted?: boolean }) => !!sync?.groups.length && !sync.interrupted
          const proof = [proven(binding(f).sync), proven(session(f).sync)]
          const fresh = await open(f, [...rows, persistedAnswer, third])
          const updated = JSON.stringify(fresh.call.blocks).includes("<system-update>")
          expect({ proof, updated, reused: fresh.call.sessionId === call.sessionId }).toEqual({
            proof: [false, false], updated: false, reused: false,
          })
          expectFresh(f, fresh, call.sessionId)
          await finish(f, fresh)
        }))

      test("matching pending V2 returns the completed tool result even when further tools are disabled", () =>
        withPluginFixture(async f => {
          await start(f)
          const turn = await open(f, follow)
          expectPending(f)
          const { messages, relay } = await parkTool(turn, follow)
          const options = await f.context(messages, durable(messages), providerID, rules(v2))
          const { stream } = await f.lm.doStream({ ...options, toolChoice: { type: "none" } })
          expect(await within(relay, 500, "last tool result")).toEqual({ content: [text("done")], isError: false })
          expect(f.newSessionCalls).toBe(1)
          expect(turn.proc.promptCalls).toHaveLength(2)
          const toolCall = { toolCallId: "after-last-step", name: "mcp_oc_execute" }
          turn.proc.send({ sessionUpdate: "tool_call", ...toolCall, status: "pending" })
          expect(await turn.proc.permission({
            sessionId: turn.call.sessionId, toolCall, options: [{ optionId: "once", name: "Once", kind: "allow_once" }],
          })).toEqual({ outcome: "cancelled" })
          await finish(f, { ...turn, stream })
          expectCommitted(f)
        }))

      test("a framed replacement cannot publish before dispatch while marker cleanup is blocked", () =>
        withPluginFixture(async f => {
          await start(f)
          const prior = structuredClone(binding(f))
          const marker = `antigravity-acp:handoff:${f.sid}`
          f.store.set(marker, prior.id)
          const options = await f.context(follow, durable(follow), providerID, rules(v2, "plan"))
          const abort = new AbortController()
          const storage = f.bridge["ctx"].storage
          const remove = storage.remove.bind(storage)
          const steering = f.bridge.steering
          const sent = steering.sent.bind(steering)
          steering.sent = mock(sent)
          const snapshot = () => ({ published: binding(f)?.id !== prior.id, call: f.procs.flatMap(p => p.promptCalls)[1] })
          const entered = Promise.withResolvers<ReturnType<typeof snapshot>>()
          const gate = Promise.withResolvers<void>()
          storage.remove = k => k !== marker ? remove(k) : Effect.flatMap(Effect.promise(() => {
            entered.resolve(snapshot())
            return gate.promise
          }), () => remove(k))
          try {
            const opening = Promise.resolve(f.lm.doStream({ ...options, abortSignal: abort.signal }))
            // Cleanup may also be deferred until after doStream returns.
            const { call, published } = await within(Promise.race([entered.promise, opening.then(snapshot)]), 500,
              "marker removal or dispatch")
            if (!call) abort.abort()
            gate.resolve()
            if (!call) {
              await expect(opening).rejects.toHaveProperty("name", "AbortError")
              await flush(f)
              expect(steering.sent).not.toHaveBeenCalled()
              expect(published).toBe(false)
              expect(binding(f)).toEqual(prior)
            } else {
              const { stream } = await opening
              expect(call.sessionId).not.toBe(prior.id)
              expect(call.blocks.at(-1)).toEqual(second.content[0])
              expect(steering.sent).toHaveBeenCalledWith(f.sid, [second.id])
              await finish(f, { stream, proc: f.procs.at(-1)!, call })
            }
          } finally {
            gate.resolve()
            storage.remove = remove
            steering.sent = sent
          }
        }))
    })

    test.each(["stored only", "warm"])("dispose honors an accepted session deletion before handover: %s", async mode => {
      const seed = mode === "stored only" ? await stored() : undefined
      await withPluginFixture(async f => {
        if (seed) f.store.set(key(f), seed)
        else await start(f)
        expect(f.bridge.hasSession(f.sid)).toBe(mode === "warm")
        expect(f.store.has(key(f))).toBe(true)
        const successor = { ...structuredClone(binding(f)), id: "successor-native" }
        // session.deleted starts cleanup without awaiting it before unload.
        const deleted = f.bridge.deleteSession(f.sid)
        const disposing = f.bridge.disposeAll()
        await disposing
        const stillBound = f.store.has(key(f))
        f.store.set(key(f), successor)
        await deleted
        await flush(f)
        expect(stillBound).toBe(false)
        expect(binding(f)).toEqual(successor)
      })
    })

    test("dispose drains a blocked normal checkpoint before a successor can publish", () =>
      withPluginFixture(async f => {
        await start(f)
        const successor = { ...structuredClone(binding(f)), id: "successor-native" }
        const turn = await open(f, follow)
        const pending = structuredClone(binding(f))
        const gate = holdBinding(f, "checkpoint")
        const reading = readAll(turn.stream)
        turn.call.resolve({ stopReason: "end_turn" })
        try {
          await gate.entered()
          // No socket teardown timing in the ordering check below.
          await f.bridge.mcpRelay.stop()
          let atDispose: unknown
          const disposed = f.bridge.disposeAll().then(() => {
            atDispose = structuredClone(binding(f))
            // Model the next manager writing the instant ownership is handed off.
            f.store.set(key(f), successor)
          })
          await tick()
          const returnedEarly = atDispose !== undefined
          gate.release()
          await Promise.all([disposed, reading])
          await flush(f)
          expect({ returnedEarly, id: binding(f).id }).toEqual({ returnedEarly: false, id: successor.id })
          expect(atDispose).toEqual(pending)
          expect(binding(f)).toEqual(successor)
        } finally { gate.restore() }
      }))

    test("a promotion that lands then rejects restores the pending receipt before queue release, live and cold", async () => {
      const record = await stored()
      let restored: ReturnType<typeof binding>
      await withPluginFixture(async f => {
        f.store.set(key(f), record)
        const turn = await open(f, follow)
        expect(turn.call).toMatchObject({ sessionId: record.id, blocks: [update(v2), ...second.content] })
        expectPending(f)
        const pending = structuredClone(binding(f))
        const gate = holdBinding(f, "reject promotion")
        const reading = readAll(turn.stream)
        turn.proc.send({ sessionUpdate: "agent_message_chunk", content: text("previous answer") })
        turn.call.resolve({ stopReason: "end_turn" })
        try {
          await gate.entered()
          expect(binding(f).guidance.baseline).toBe(hash(persona(v2)))
          expect(session(f).guidance).toEqual(pending.guidance)
          const capture = () => structuredClone(binding(f))
          const released = f.bridge["bindingWrites"].get(f.sid)!.then(capture, capture)
          gate.release()
          restored = await released
          expectStop(await reading)
          await flush(f)
          expect(restored).toEqual(pending)
          expectPending(f)
        } finally { gate.restore() }
        const retry = await open(f, next)
        expect(retry.call).toMatchObject({ sessionId: record.id, blocks: [update(v2), ...third.content] })
        await finish(f, retry)
        expectCommitted(f)
      })
      await withPluginFixture(async f => {
        const resumes = observeResumes(f)
        f.store.set(key(f), restored)
        const reopened = await open(f, next)
        expectFresh(f, reopened, record.id)
        expect(resumes).toEqual([])
        await finish(f, reopened)
      })
    })

    test("abort during a blocked pre-dispatch fence leaves V1 clean and the request unsent", () =>
      withPluginFixture(async f => {
        const first = await start(f)
        const before = structuredClone(binding(f))
        const abort = new AbortController()
        const options = await f.context(follow, durable(follow), providerID, rules(v2))
        const steering = f.bridge.steering
        const sent = steering.sent.bind(steering)
        steering.sent = mock(sent)
        const gate = holdBinding(f, "fence")
        try {
          const opening = Promise.resolve(f.lm.doStream({ ...options, abortSignal: abort.signal }))
          await gate.entered()
          abort.abort()
          gate.release()
          await expect(opening).rejects.toHaveProperty("name", "AbortError")
          await flush(f)
          expect(steering.sent).not.toHaveBeenCalled()
          expect(f.procs.flatMap(p => p.promptCalls)).toHaveLength(1)
          const { guidance, sync } = session(f)
          expect({ durable: binding(f), guidance, sync }).toEqual({ durable: before, guidance: before.guidance, sync: before.sync })
        } finally {
          gate.restore()
          steering.sent = sent
        }
        const retry = await open(f, [...past, third])
        expect(retry.call).toMatchObject({ sessionId: first.call.sessionId, blocks: [update(v2), ...third.content] })
        await finish(f, retry)
        expectCommitted(f)
      }))

    test.each(["live", "cold"])("an intervening ID-only V1 prompt invalidates the old verified prefix: %s", async mode => {
      const verify = async (f: Fixture, original: string) => {
        const resumes = observeResumes(f)
        const turn = await open(f, next)
        expect({ reused: turn.call.sessionId === original, blocks: turn.call.blocks }).toEqual({
          reused: false, blocks: [text(expect.stringContaining("<conversation-checkpoint>")), ...third.content],
        })
        expect(resumes).toEqual([])
        expect(turn.proc.processOptions.harnessContext).toBe(persona(v2))
        expect(JSON.stringify(turn.call.blocks)).not.toContain("<system-update>")
        await finish(f, turn)
      }
      let record: ReturnType<typeof binding>
      await withPluginFixture(async f => {
        const first = await start(f)
        const ids = follow.map(row => ({ id: row.id, type: row.role }))
        const legacy = await open(f, follow, v1, "build", ids)
        expect(legacy.call).toMatchObject({ sessionId: first.call.sessionId, blocks: second.content })
        await finish(f, legacy)
        if (mode === "live") await verify(f, first.call.sessionId)
        else record = { ...structuredClone(binding(f)), id: "stored-native" }
      })
      if (mode === "cold") await withPluginFixture(async f => {
        f.store.set(key(f), record)
        await verify(f, record.id)
      })
    })
  })

  test.each(["bare v2", "hashed v2"])("resumes a verified stored binding: %s", async mode => {
    const record = await stored()
    if (mode === "bare v2") record.profile = "opencode-harness-v2"
    let committed: ReturnType<typeof binding>
    await withPluginFixture(async f => {
      const resumes = observeResumes(f)
      f.store.set(key(f), record)
      const turn = await open(f, follow)
      expect(resumes).toEqual([record.id])
      expect(f.newSessionCalls).toBe(0)
      expect(turn.proc.processOptions.harnessContext).toBe(persona(v2))
      expect(turn.call).toMatchObject({ sessionId: record.id, blocks: [update(v2), ...second.content] })
      expectPending(f, record.guidance.at)
      await finish(f, turn)
      expectCommitted(f)
      committed = structuredClone(binding(f))
    })
    await withPluginFixture(async f => {
      const resumes = observeResumes(f)
      f.store.set(key(f), committed)
      const turn = await open(f, next)
      expect(resumes).toEqual([record.id])
      expect(f.newSessionCalls).toBe(0)
      expect(turn.call).toMatchObject({ sessionId: record.id, blocks: third.content })
      await finish(f, turn)
    })
  })

  test.each(["v1 profile", "partial", "bare ID", "profile only", "handoff", "interrupted", "missing sync", "empty sync"])(
    "never resumes an incompatible stored binding: %s", async mode => {
      const record = await stored()
      let value: unknown = record
      switch (mode) {
        case "v1 profile": record.profile = `opencode-harness-v1:${hash("legacy")}`; break
        case "partial": record.guidance.partial = { kind: "baseline", key: hash("partial"), offset: 1 }; break
        case "bare ID": value = record.id; break
        case "profile only": value = { id: record.id, profile: record.profile }; break
        case "handoff": record.handoff = true; break
        case "interrupted": record.sync.interrupted = true; break
        case "missing sync": delete record.sync; break
        case "empty sync": record.sync = { groups: [] }; break
      }
      await withPluginFixture(async f => {
        const resumes = observeResumes(f)
        f.store.set(key(f), value)
        const turn = await open(f, follow)
        expectFresh(f, turn, record.id, second)
        expect(resumes).toEqual([])
        expect(f.newSessionCalls).toBe(1)
        await finish(f, turn)
      })
    })

  test.each([{ pending: "plaintext" }, { pending: "z".repeat(64) }, { at: 0 }, { at: -1 }, { at: "4" }])(
    "rejects malformed stored guidance before dispatch: %j", async invalid => {
      const record = await stored()
      Object.assign(record.guidance, invalid)
      await withPluginFixture(async f => {
        const resumes = observeResumes(f)
        f.store.set(key(f), record)
        const { stream } = await open(f, follow)
        expect(f.procs.flatMap(p => p.promptCalls)).toHaveLength(0)
        expectApiFailure(await readAll(stream), 422, /invalid/i)
        expect(resumes).toEqual([])
        expect(f.newSessionCalls).toBe(0)
        expect(binding(f)).toEqual(record)
      })
    })

  test.each([0, 1])("counts media against the escaped update budget at 200000 + %i bytes", extra =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const first = await start(f)
      // Leave ample room for the short checkpoint on the fresh-session path.
      const value = v2 + "<".repeat(45_000)
      const body = "x".repeat(200_000 + extra - 8_000 - Buffer.byteLength(update(value).text))
      const live = { ...attached, content: [text(body), image] }
      const turn = await open(f, [...past, live], value)
      expect(resumes).toEqual([])
      expect(f.newSessionCalls).toBe(extra ? 2 : 1)
      if (extra) {
        expect(turn.call.sessionId).not.toBe(first.call.sessionId)
        expect(turn.proc.processOptions.harnessContext).toBe(persona(value))
        expect(JSON.stringify(turn.call.blocks).includes("<system-update>")).toBe(false)
        expect(turn.call.blocks.slice(-2)).toEqual([text(body), expectedImage])
      } else {
        expect(turn.call.sessionId).toBe(first.call.sessionId)
        expect(turn.call.blocks).toEqual([update(value), text(body), expectedImage])
      }
      await finish(f, turn)
    }))

  test("escaped overflow rebuilds with protected split history and an intact live prompt", () =>
    withPluginFixture(async f => {
      const resumes = observeResumes(f)
      const big = human("old", "prior 🧭".repeat(25_000))
      const first = await start(f, big)
      const value = "<".repeat(60_000)
      const live = human("latest", "preserve me 🧭".repeat(2_000) + "END")
      expect(Buffer.byteLength(persona(value) + live.content[0].text)).toBeLessThan(200_000)
      expect(Buffer.byteLength(update(value).text)).toBeGreaterThan(200_000)
      const turn = await open(f, [big, persistedAnswer, live], value)
      expect(resumes).toEqual([])
      expect(f.newSessionCalls).toBe(2)
      expect(turn.proc.processOptions.harnessContext).toBe(persona(value))
      const calls = turn.proc.promptCalls
      const count = Number((calls[0].blocks[0] as { text: string }).text.match(/part 1 of (\d+)/)?.[1])
      expect(count).toBeGreaterThan(1)
      let replay = ""
      for (let i = 0; i < count; i++) {
        expect(calls).toHaveLength(i + 1)
        const [header, ...blocks] = calls[i].blocks as { text: string }[]
        expect(header.text).toContain(`part ${i + 1} of ${count}`)
        expect(header.text).toMatch(/do not call tools.*reply only with "OK"/i)
        const body = blocks.map(b => b.text).join("")
        expect(Buffer.byteLength(header.text + body)).toBeLessThanOrEqual(200_000)
        replay += body
        calls[i].resolve({ stopReason: "end_turn" })
        await waitFor(() => calls.length > i + 1)
      }
      expect(replay.includes(big.content[0].text)).toBe(true)
      expect(replay.includes("preserve me")).toBe(false)
      expect(replay.includes("<system-update>")).toBe(false)
      expect(calls).toHaveLength(count + 1)
      expect(calls[count].sessionId).not.toBe(first.call.sessionId)
      expect(calls[count].blocks).toEqual(live.content)
      await finish(f, turn)
    }))
})
