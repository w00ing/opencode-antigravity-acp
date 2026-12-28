import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { APICallError, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import { Effect, Exit, Scope } from "effect"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { AcpContentBlock, AcpMcpServerHttp, AcpProcessOptions, AcpPromptResult } from "../src/acp-client.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import {
  NOTIFY_DIAG_DIR_ENV, NOTIFY_DIAG_ENV, buildNotifyDiagReport, formatNotifyDiagReport,
  getNotifyDiagStatus, hashSessionId, readNotifyDiagEvents, setNotifyDiagFlagFile, type NotifyDiagOptions,
} from "../src/notify-diag.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"

const sid = "ses-RAW-SECRET-SESSION-ID-999"
const history = "HISTORY_CANARY_PRIVATE: Check the iOS push notification tests."
const promptError = "ERR_CANARY_sk-secret1234567890abcdef_/Users/alice/private_https://relay.example.com/v2/notify/secretbox"
const thrown = "THROW_CANARY_Bearer_supersecret_token"
const answer = '{"title":"Tests passed","body":"All 12 checks succeeded."}'
const text = (text: string) => ({ type: "text" as const, text })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

// opencode-mobile-notifications v0.1.2, src/notification.ts. Keep the wire
// prompt independent of the detector so changes to either are visible.
const descriptions = {
  succeeded: "finished its work",
  failed: "stopped because of an error",
  interrupted: "was stopped before it finished",
}
function notification(status: keyof typeof descriptions = "succeeded", decide = false, error?: string,
  limits = { title: 40, body: 140 }) {
  return [
    "The user is away from their computer. The agent in this conversation just",
    `${descriptions[status]}.${error ? ` The error was: ${error}` : ""}`,
    "Write the iOS push notification they will see on their lock screen.",
    ...(decide ? [
      "The user didn't send the message that started this run, so first decide whether it needs their attention.",
      "notify is true when the agent's latest reply tells them something: a result, an answer, news, a decision or",
      "question for them, or a problem. It is false when the run was housekeeping with nothing new to say, such as",
      "acknowledging a background job, a routine check that found nothing, or repeating what they already know.",
    ] : []),
    "",
    "Reply with only a JSON object and nothing else, no code fence:",
    decide ? '{"notify": true, "title": "...", "body": "..."}' : '{"title": "...", "body": "..."}',
    "",
    `- title: at most ${limits.title} characters. Name the task or its outcome. No trailing period.`,
    `- body: at most ${limits.body} characters. Say what happened and anything the user must do next.`,
    "- Plain text only: no markdown, no emoji, no quotes around file names.",
    "- It passes through outside services: no file paths, URLs, secrets, or raw error text.",
    "- Do not call any tools and do not take any actions.",
  ].join("\n")
}

const keys = ["HOME", "TMPDIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "AGY_BIN", "ANTIGRAVITY_ACP_AUTH_METHOD",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS", NOTIFY_DIAG_ENV, NOTIFY_DIAG_DIR_ENV]
let previous: (string | undefined)[]
let root: string, cwd: string, diag: string, file: string
let scope: Scope.Closeable
beforeEach(() => {
  resetSharedCatalogForTests()
  scope = Effect.runSync(Scope.make())
  previous = keys.map(key => process.env[key])
  root = fs.mkdtempSync(fileURLToPath(new URL("./.notify-diag-", import.meta.url)))
  cwd = path.join(root, "workspace")
  fs.mkdirSync(path.join(cwd, ".git"), { recursive: true })
  process.env.HOME = path.join(root, "home")
  fs.mkdirSync(process.env.HOME)
  process.env.TMPDIR = root
  process.env.AGY_BIN = path.join(root, "no-binary")
  process.env.ANTIGRAVITY_ACP_AUTH_METHOD = "oauth-personal"
  delete process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS
  delete process.env.XDG_CONFIG_HOME
  delete process.env.XDG_STATE_HOME
  delete process.env[NOTIFY_DIAG_ENV]
  diag = path.join(root, "diagnostics")
  process.env[NOTIFY_DIAG_DIR_ENV] = diag
  file = path.join(diag, "events.jsonl")
})
afterEach(async () => {
  try {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  } finally {
    resetSharedCatalogForTests()
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key]
      else process.env[key] = previous[i]
    })
    fs.rmSync(root, { recursive: true, force: true })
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
function success(parts: Part[], expected = answer) {
  expect(parts.flatMap(p => p.type === "text-delta" ? [p.delta] : []).join("")).toBe(expected)
  expect(parts.some(p => p.type === "error")).toBe(false)
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "stop" } })
}
function failure(parts: Part[], statusCode: number) {
  expect(parts.map(p => p.type)).toEqual(["stream-start", "error"])
  const error = parts.find(p => p.type === "error")?.error
  expect(APICallError.isInstance(error)).toBe(true)
  expect(error).toMatchObject({ statusCode })
}
function pair() {
  const { events, skippedMalformedLines } = readNotifyDiagEvents()
  expect(skippedMalformedLines).toBe(0)
  expect(events.map(e => e.event)).toEqual(["start", "finish"])
  const [start, finish] = events
  if (start.event !== "start" || finish.event !== "finish") throw new Error("Missing attempt pair")
  expect(start.attemptId).toBeTruthy()
  expect(start.sessionHash).toBe(hashSessionId(sid))
  expect(start.sessionHash).not.toBe(sid)
  expect(finish).toMatchObject({ attemptId: start.attemptId, sessionHash: start.sessionHash })
  return { start, finish }
}

async function listTools(server: AcpMcpServerHttp) {
  const headers = new Headers({ "Content-Type": "application/json" })
  for (const { name, value } of server.headers ?? []) headers.set(name, value)
  const response = await fetch(server.url, {
    method: "POST", headers, signal: AbortSignal.timeout(2500),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  })
  expect(response.status).toBe(200)
  const body = await response.json() as { result: { tools: { name: string }[] } }
  return body.result.tools
}

type Setup = {
  notifyDiag?: NotifyDiagOptions
  primary?: "busy" | "absent" | "unsupported"
  agent?: string
  history?: string
  reply?: string
  forkError?: number
  promptError?: Error
  stopReason?: string
  toolCall?: boolean
  hold?: boolean | Promise<void>
  throwOnCleanup?: boolean
  discover?: boolean
}
async function fixture(setup: Setup = {}) {
  const store = new Map<string, unknown>()
  const ctx = {
    session: { get: () => Effect.succeed({ location: { directory: cwd } }) },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => void store.delete(key)),
    },
  }
  let clock = 1000
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<AcpPromptResult>()
  const peers: Peer[] = []
  class Peer {
    readonly primary: boolean
    readonly id: string
    supportsFork: boolean
    supportsHttpMcp = true
    supportsResume = true
    isClosed = false
    forked = false
    promptSignal?: AbortSignal
    prompts: (readonly AcpContentBlock[])[] = []
    notified: string[] = []
    servers: readonly AcpMcpServerHttp[] = []
    tools: { name: string }[] = []
    constructor(readonly options: AcpProcessOptions) {
      this.primary = !peers.length && !options.auxiliary
      this.id = this.primary ? "primary" : `side-${peers.length}`
      this.supportsFork = !this.primary || setup.primary !== "unsupported"
      peers.push(this)
    }
    async initialize() {}
    async authenticate() { return {} }
    async setModel() { return {} }
    async setMode() { return {} }
    async setConfigOption() { return {} }
    async newSession(input: { mcpServers: readonly AcpMcpServerHttp[] }) {
      this.servers = input.mcpServers
      return { sessionId: this.id }
    }
    async forkSession(_source: string, _cwd: string, servers: readonly AcpMcpServerHttp[]) {
      this.forked = true
      this.servers = servers
      const code = setup.forkError
      if (code) throw Object.assign(new Error(thrown), {
        acpCode: -32603,
        acpData: code < 0 ? undefined : { status: code === 429 ? "RESOURCE_EXHAUSTED" : "PERMISSION_DENIED" },
      })
      return { sessionId: this.id }
    }
    async prompt(id: string, blocks: readonly AcpContentBlock[], opts?: { signal?: AbortSignal; onWrite?: (p: Promise<void>) => void }) {
      this.prompts.push(blocks)
      opts?.onWrite?.(Promise.resolve())
      if (this.primary) return pending.promise
      this.promptSignal = opts?.signal
      if (setup.discover && this.servers.length) this.tools = await listTools(this.servers[0])
      if (setup.hold && this.prompts.length === 1) {
        started.resolve()
        if (setup.hold === true) {
          await new Promise<void>(resolve => opts!.signal!.addEventListener("abort", () => resolve(), { once: true }))
          opts!.signal!.throwIfAborted()
        } else await setup.hold // A transport that ignores abort and eventually returns success.
      }
      if (setup.promptError) throw setup.promptError
      const update = this.options.onUpdate!
      update(id, { sessionUpdate: "agent_message_chunk", content: text(setup.reply ?? answer) })
      if (setup.toolCall) update(id, { sessionUpdate: "tool_call", toolCallId: "forbidden", name: "run" })
      return { stopReason: setup.stopReason ?? "end_turn" }
    }
    async cancel() { pending.resolve({ stopReason: "cancelled" }) }
    notifyCancel(id: string) {
      this.notified.push(id)
      if (setup.throwOnCleanup) throw new Error(thrown)
    }
    async closeSession() {}
    async dispose() {
      if (setup.throwOnCleanup) throw new Error(thrown)
      this.isClosed = true
    }
    killImmediate() { this.isClosed = true }
  }
  const bridge = new SessionBridgeManager(ctx as any, cwd, undefined, {
    discoverModels: async () => [],
    createProc: options => new Peer(options) as any,
    notifyDiag: setup.notifyDiag ?? { monotonicNow: () => clock },
  })
  Effect.runSync(Scope.addFinalizer(scope, Effect.promise(() => bridge.disposeAll())))
  const lm = bridge.createLanguageModel("model")
  const headers = (kind: string) => ({ "x-opencode-session-id": sid, "x-opencode-request-kind": kind })
  const user = { role: "user" as const, id: "u", content: [text(setup.history ?? history)] }
  const reply = "All checks passed."
  let primaryStream: ReadableStream<Part> | undefined
  async function completePrimary() {
    const primary = peers[0]
    primary.options.onUpdate!(primary.id, { sessionUpdate: "agent_message_chunk", content: text(reply), messageId: "boundary" })
    pending.resolve({ stopReason: "end_turn" })
    success(await readAll(primaryStream!), reply)
    await tick()
  }
  if (setup.primary !== "absent") {
    // Stage a real primary history boundary. Neither fork selection nor stream handling is mocked.
    const rows = [structuredClone(user)]
    const { request } = bridge.steering.begin(sid, rows)
    const run = { description: "Run a check", input: { type: "object", properties: {} } }
    bridge.steering.stageHarnessContext(sid, request, { agent: setup.agent ?? "", systemText: "", tools: { run } })
    const ids = bridge.steering.project(sid, request, rows, [{ sessionID: sid, id: user.id, type: "user", text: user.content[0].text }])
    primaryStream = (await lm.doStream({
      headers: headers("primary"), prompt: [user],
      providerOptions: { [ACP_PROVIDER_ID]: { acpRequest: request, acpDeliveredUserIds: ids } },
      tools: [{ type: "function", name: "run", description: run.description, inputSchema: run.input }],
    })).stream
    if (setup.primary !== "busy") await completePrimary()
  }
  const rowsFor = (request: string) => [
    user, { role: "assistant" as const, id: "a", content: [text(reply)] },
    { role: "user" as const, id: "request", content: [text(request)] },
  ]
  async function open(request = notification(), abortSignal?: AbortSignal, kind = "generate", token?: number) {
    return (await lm.doStream({
      headers: headers(kind), abortSignal,
      prompt: rowsFor(request),
      providerOptions: token === undefined ? undefined : { [ACP_PROVIDER_ID]: { acpAuxFork: token } },
    })).stream
  }
  const send = async (request?: string, kind?: string) => readAll(await open(request, undefined, kind))
  return { bridge, open, send, peers, rowsFor, completePrimary, started: started.promise, advance: (ms: number) => { clock += ms } }
}

describe("mobile notification diagnostics through SessionBridgeManager", () => {
  for (const mode of ["fork", "replay"] as const) {
    test(`${mode}: default off creates nothing; opt-in does not change output, payloads or relay tools`, async () => {
      const f = await fixture({ primary: mode === "replay" ? "unsupported" : undefined, discover: true })
      async function capture() {
        const parts = await f.send()
        success(parts)
        const worker = f.peers.at(-1)!
        const primaryTools = await listTools(f.peers[0].servers[0])
        expect(primaryTools.map(t => t.name)).toContain("run")
        expect(worker.forked).toBe(mode === "fork")
        expect(worker.tools).toEqual(mode === "fork" ? primaryTools : [])
        if (mode === "fork") expect(worker.prompts).toEqual([[text(notification())]])
        else {
          expect(worker.servers).toEqual([])
          expect(JSON.stringify(worker.prompts)).toContain(history)
        }
        return { parts, prompts: worker.prompts, tools: worker.tools, primaryTools }
      }
      const off = await capture()
      expect(fs.existsSync(file)).toBe(false)
      expect(fs.existsSync(diag)).toBe(false)
      process.env[NOTIFY_DIAG_ENV] = "1"
      expect(await capture()).toEqual(off)
      expect(pair().finish.mode).toBe(mode)
    })
  }

  test("owner-only flag opts in and out without restarting the manager", async () => {
    const f = await fixture()
    expect(setNotifyDiagFlagFile(true, process.env).ok).toBe(true)
    expect(fs.statSync(getNotifyDiagStatus().flagFile!).mode & 0o777).toBe(0o600)
    success(await f.send())
    expect(pair().finish.outcome).toBe("generated")
    const before = fs.readFileSync(file)
    expect(setNotifyDiagFlagFile(false, process.env).ok).toBe(true)
    success(await f.send())
    expect(fs.readFileSync(file)).toEqual(before)
  })

  describe("enabled", () => {
    beforeEach(() => { process.env[NOTIFY_DIAG_ENV] = "1" })

    test("throwing diagnostic configuration cannot prevent a fork or child cleanup", async () => {
      let reads = 0
      const f = await fixture({ notifyDiag: {
        get env(): NodeJS.ProcessEnv { reads++; throw new Error(thrown) },
      } })
      success(await f.send())
      expect(reads).toBeGreaterThan(0)
      expect(f.peers[1]).toMatchObject({ forked: true, isClosed: true })
      expect(f.peers[0].isClosed).toBe(false)
      expect(fs.existsSync(file)).toBe(false)
    })

    test("throwing diagnostic clocks do not turn a successful fork into a failure or replay", async () => {
      let reads = 0
      const f = await fixture({ notifyDiag: {
        monotonicNow() {
          if (++reads === 1) return 1000 // allow tracker creation, then fail during the request
          throw new Error(thrown)
        },
        now() { throw new Error(thrown) },
      } })
      success(await f.send())
      expect(reads).toBeGreaterThan(1)
      expect(f.peers).toHaveLength(2)
      expect(f.peers[1]).toMatchObject({ forked: true, isClosed: true })
    })

    test("the worker retires before even a broken tracker can observe completion", async () => {
      const setup: Setup = { primary: "absent" }
      const f = await fixture(setup)
      const finishes: [string, boolean][] = []
      // Throw outside the tracker's own guards to exercise the stream boundary.
      const create = f.bridge["notifyTracker"].bind(f.bridge)
      f.bridge["notifyTracker"] = (...args) => {
        const tracker = create(...args)
        if (!tracker) return
        return new Proxy(tracker, {
          get(_, key) {
            if (typeof key === "string" && key.startsWith("finish")) finishes.push([key, f.peers.at(-1)!.isClosed])
            throw new Error(thrown)
          },
        })
      }
      success(await f.send())
      setup.promptError = new Error(thrown)
      failure(await f.send(), 422)
      setup.hold = true
      const reader = (await f.open()).getReader()
      await f.started
      await reader.cancel()
      expect(finishes).toEqual([["finishSuccess", true], ["finishFailure", true], ["finishConsumerCancelled", true]])
    })

    test("unreadable abort reasons propagate unchanged before and during a prompt", async () => {
      const f = await fixture({ hold: true })
      const reason = { get name() { throw new Error(thrown) } }
      await expect(f.open(notification(), AbortSignal.abort(reason))).rejects.toBe(reason)
      expect(f.peers).toHaveLength(1)
      const controller = new AbortController()
      const result = readAll(await f.open(notification(), controller.signal))
      await f.started
      controller.abort(reason)
      const parts = await result
      expect(parts.map(part => part.type)).toEqual(["stream-start", "error"])
      expect(parts.find(part => part.type === "error")?.error).toBe(reason)
      expect(f.peers[1].promptSignal?.reason).toBe(reason)
      expect(f.peers[1].isClosed).toBe(true)
      expect(f.peers[0].isClosed).toBe(false)
    })

    test("a throwing error getter still closes the stream and retires the worker", async () => {
      const promptError = Object.defineProperty(new Error(thrown), "acpCode", { get() { throw new Error(thrown) } })
      const f = await fixture({ primary: "absent", promptError })
      failure(await f.send(), 422)
      expect(f.peers).toHaveLength(1)
      expect(f.peers[0].isClosed).toBe(true)
    })

    test("fork logs a single paired attempt with a valid notification", async () => {
      const f = await fixture()
      success(await f.send())
      const { start, finish } = pair()
      expect(start).toMatchObject({ plannedMode: "fork", triggerStatus: "succeeded", fallbackReason: "none" })
      expect(finish).toMatchObject({
        mode: "fork", forkAttempted: true, fallbackReason: "none", stage: "completed", outcome: "generated",
        replyFormat: "valid_notification", failureReason: "none", inferredReason: "none", chunkCount: 1,
      })
      expect(finish.elapsedMs).toBeGreaterThanOrEqual(0)
      expect(finish.promptMs).toBeGreaterThanOrEqual(0)
    })

    for (const [primary, fallbackReason] of [
      ["unsupported", "fork_unsupported"], ["busy", "session_busy"], ["absent", "no_session"],
    ] as const) {
      test(`ineligible fork: ${fallbackReason}`, async () => {
        const f = await fixture({ primary })
        try {
          success(await f.send(notification("interrupted", false, undefined, { title: 55, body: 170 })))
          expect(f.peers.at(-1)!.options.auxiliary).toBe(true)
          const { start, finish } = pair()
          expect(start).toMatchObject({ plannedMode: "replay", fallbackReason, triggerStatus: "interrupted" })
          expect(finish).toMatchObject({ mode: "replay", forkAttempted: false, fallbackReason, outcome: "generated" })
        } finally {
          if (primary === "busy") await f.completePrimary()
        }
      })
    }

    for (const stageMismatchReason of [
      "sentinel", "evicted_token", "missing_token", "kind_or_agent", "row_count", "row_fingerprint", "final_role",
    ] as const) {
      test(`stage_mismatch: ${stageMismatchReason}`, async () => {
        const agent = "AGENT_CANARY_PRIVATE"
        const f = await fixture({ agent: stageMismatchReason === "missing_token" ? agent : "" })
        const request = notification("failed", false, promptError)
        let token: number | undefined
        if (stageMismatchReason === "sentinel") token = -1
        else if (stageMismatchReason === "evicted_token") token = 9999
        else if (stageMismatchReason !== "missing_token") {
          const rows = structuredClone(f.rowsFor(request))
          if (stageMismatchReason === "row_count") rows.splice(1, 1)
          if (stageMismatchReason === "row_fingerprint") rows[0].content[0].text += " STAGED_CANARY_PRIVATE"
          const snapshot = f.bridge.snapshotAuxiliaryHistory("generate", rows)!
          token = f.bridge.stageAuxiliaryFork("generate", stageMismatchReason === "kind_or_agent" ? agent : "", snapshot, rows)
          expect(token).toBeNumber()
        }
        const expected = { fallbackReason: "stage_mismatch", stageMismatchReason }
        if (stageMismatchReason === "final_role") {
          // A non-user final row cannot pass the notification detector.
          const prompt = f.rowsFor(request)
          prompt[2] = { ...prompt[2], role: "assistant" }
          expect(f.bridge["resolveAuxiliaryFork"]("generate", sid, {
            prompt, providerOptions: { [ACP_PROVIDER_ID]: { acpAuxFork: token! } },
          })).toMatchObject(expected)
          return
        }
        success(await readAll(await f.open(request, undefined, "generate", token)))
        const { start, finish } = pair()
        const bytes = fs.readFileSync(file)
        for (const secret of [sid, agent, "CANARY", answer, root]) expect(bytes.includes(secret)).toBe(false)
        expect(start).toMatchObject({ ...expected, plannedMode: "replay" })
        expect(finish).toMatchObject({ ...expected, mode: "replay", outcome: "generated" })
      })
    }

    test("failed fork setup falls back before dispatch, within the same attempt", async () => {
      const f = await fixture({ forkError: -32603 })
      success(await f.send())
      expect(f.peers[1].prompts).toEqual([])
      expect(f.peers[2].options.auxiliary).toBe(true)
      const { start, finish } = pair()
      expect(start.plannedMode).toBe("fork")
      expect(finish).toMatchObject({ mode: "replay", forkAttempted: true, fallbackReason: "fork_setup_failed",
        outcome: "generated", replyFormat: "valid_notification" })
      expect(finish.forkSetupMs).toBeGreaterThanOrEqual(0)
    })

    for (const [httpStatus, failureReason] of [[429, "quota_429"], [403, "permission_403"]] as const) {
      test(`fork setup ${httpStatus} surfaces without replay`, async () => {
        const f = await fixture({ forkError: httpStatus })
        failure(await f.send(), httpStatus)
        expect(f.peers).toHaveLength(2)
        expect(f.peers[1].prompts).toEqual([])
        expect(pair().finish).toMatchObject({ mode: "fork", forkAttempted: true, outcome: "failed",
          failureReason, httpStatus, replyFormat: "not_applicable" })
      })
    }

    for (const [elapsedMs, inferredReason] of [[150, "none"], [29_500, "suspected_consumer_timeout"]] as const) {
      test(`reader cancellation after ${elapsedMs}ms`, async () => {
        const f = await fixture({ hold: true })
        const reader = (await f.open()).getReader()
        await f.started
        f.advance(elapsedMs)
        await reader.cancel()
        await tick()
        expect(pair().finish).toMatchObject({ stage: "fork_prompt", outcome: "consumer_cancelled",
          failureReason: "consumer_cancelled", inferredReason, elapsedMs })
      })
    }

    for (const [name, message, failureReason, inferredReason] of [
      ["TimeoutError", "The operation timed out", "abort_timeout", "verified_timeout"],
      ["AbortError", "Aborted", "aborted", "none"],
    ] as const) {
      test(`mid-prompt ${name} is distinguished from consumer cancellation`, async () => {
        const f = await fixture({ hold: true })
        const controller = new AbortController()
        const result = readAll(await f.open(notification(), controller.signal))
        await f.started
        f.advance(200)
        const reason = new DOMException(message, name)
        controller.abort(reason)
        expect((await result).at(-1)).toMatchObject({ type: "error", error: reason })
        expect(pair().finish).toMatchObject({ outcome: "aborted", failureReason, inferredReason })
      })
    }

    for (const [outcome, transport] of [
      ["aborted", "cooperative"], ["aborted", "ignores abort"], ["consumer_cancelled", "ignores abort"],
      ["aborted", "throws on cleanup"], ["consumer_cancelled", "throws on cleanup"],
    ] as const) {
      test(`multi-chunk replay ${outcome} during chunk 0: ${transport}`, async () => {
        const release = Promise.withResolvers<void>()
        const f = await fixture({
          primary: "absent", history: history + "x".repeat(450_000),
          hold: transport === "cooperative" ? true : release.promise,
          throwOnCleanup: transport === "throws on cleanup",
        })
        const controller = new AbortController()
        const stream = await f.open(notification(), controller.signal)
        await f.started
        const peer = f.peers[0]
        let notifiedBeforeRelease: string[]
        try {
          if (outcome === "aborted") {
            controller.abort()
            const parts = await readAll(stream)
            expect(parts.map(p => p.type)).toEqual(["stream-start", "error"])
            expect(parts.at(-1)).toMatchObject({ error: controller.signal.reason })
          } else {
            const reader = stream.getReader()
            await reader.cancel()
            expect((await reader.read()).done).toBe(true)
          }
          await tick()
          expect(peer.isClosed).toBe(true)
          notifiedBeforeRelease = [...peer.notified]
          expect(pair().finish).toMatchObject({ mode: "replay", outcome })
        } finally {
          release.resolve()
        }
        await tick() // A late successful acknowledgement must not resume replay or finish twice.
        expect(peer.prompts).toHaveLength(1)
        const { finish } = pair()
        expect(finish.chunkCount).toBeGreaterThanOrEqual(3)
        expect(finish).toMatchObject({ mode: "replay", outcome })
        expect(notifiedBeforeRelease).toContain(peer.id)
      })
    }

    test("verified ACP prompt timeout", async () => {
      const f = await fixture({ promptError: Object.assign(new Error("timed out"), { acpTimeout: true }) })
      failure(await f.send(), 503)
      expect(pair().finish).toMatchObject({ outcome: "failed", failureReason: "acp_timeout",
        inferredReason: "verified_timeout", httpStatus: 503 })
    })

    for (const [setup, failureReason] of [
      [{ stopReason: "refusal" }, "stop_refusal"], [{ stopReason: "max_tokens" }, "stop_max_tokens"],
      [{ toolCall: true }, "invalid_tool_activity"], [{ reply: "   \n" }, "empty_reply"],
    ] as const) {
      test(`rejects incomplete answer: ${failureReason}`, async () => {
        const f = await fixture(setup)
        failure(await f.send(), 422)
        expect(pair().finish).toMatchObject({ outcome: "failed", failureReason, httpStatus: 422 })
      })
    }

    for (const [reply, replyFormat] of [
      ["Just prose", "no_json_object"], ["{title: bad}", "invalid_json"],
      ['{"title":"Only title"}', "missing_fields"], ['{"title":"Done","body":"   "}', "empty_fields"],
      ['{"notify": false}', "notify_false"], ["```json\n" + answer + "\n```", "valid_notification"],
    ] as const) {
      test(`generated text remains unchanged: ${replyFormat}`, async () => {
        const f = await fixture({ reply })
        success(await f.send(notification("succeeded", replyFormat === "notify_false")), reply)
        const { start, finish } = pair()
        expect(start.decideMode).toBe(replyFormat === "notify_false")
        expect(finish).toMatchObject({ outcome: "generated", replyFormat })
        if (replyFormat === "valid_notification") expect(finish.hadSurroundingText).toBe(true)
      })
    }

    test("successful and failed attempts never persist raw inputs, replies, paths or errors", async () => {
      const title = "TITLE_CANARY_CONFIDENTIAL", body = "BODY_CANARY_DO_NOT_LOG"
      const reply = JSON.stringify({ title, body })
      const setup: Setup = { primary: "unsupported", reply }
      const f = await fixture(setup)
      const request = notification("failed", false, promptError)
      success(await f.send(request), reply)
      setup.promptError = Object.assign(new Error(thrown), { acpCode: -32603 })
      failure(await f.send(request), 422)
      const { events, skippedMalformedLines } = readNotifyDiagEvents()
      expect(events).toHaveLength(4)
      expect(events.filter(e => e.event === "finish").map(e => e.outcome)).toEqual(["generated", "failed"])
      const report = buildNotifyDiagReport(events, { skippedMalformedLines })
      const formatted = formatNotifyDiagReport(report, getNotifyDiagStatus())
      const bytes = fs.readFileSync(file)
      for (const secret of [sid, promptError, "ERR_CANARY", "sk-secret", "/Users/alice", "relay.example.com",
        "HISTORY_CANARY_PRIVATE", title, body, thrown, "supersecret_token", root]) {
        expect(bytes.includes(secret)).toBe(false)
        expect(formatted).not.toContain(secret)
      }
    })

    test("primary and ordinary generate, title and compaction calls do not log", async () => {
      const f = await fixture()
      success(await f.send("Summarize these checks."))
      for (const kind of ["title", "compaction"]) success(await f.send(notification(), kind))
      expect(fs.existsSync(file)).toBe(false)
    })
  })
})
