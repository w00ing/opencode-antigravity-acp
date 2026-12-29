import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { APICallError, type LanguageModelV3Prompt, type LanguageModelV3StreamPart as Part } from "@ai-sdk/provider"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  AcpProtocolError, AcpTransportClosedError,
  type AcpContentBlock, type AcpProcessOptions, type AcpPromptResult,
} from "../src/acp-client.js"
import { ACP_PROVIDER_ID } from "../src/history-sanitizer.js"
import {
  NOTIFY_DIAG_DIR_ENV, NOTIFY_DIAG_ENV, getNotifyDiagStatus, hashSessionId, readNotifyDiagEvents,
} from "../src/notify-diag.js"
import { SessionBridgeManager, resetSharedCatalogForTests } from "../src/session-bridge.js"
import { buildSteerDiagReport, formatSteerDiagReport, readSteerDiagEvents } from "../src/steer-diag.js"

const sid = "ses-CANARY-private-session"
const toolInput = { query: "CANARY-argument" }
const toolOutput = "CANARY-output https://private.example.invalid/token"
const toolResult = { content: [{ type: "text", text: toolOutput }], isError: false }
const secretError = "CANARY-throw /Users/private/files Bearer token-secret-value"
const invalidStop = "weird_custom_stop_CANARY"
const unconfirmed = "Antigravity ACP could not confirm delivery of your follow-up. Check the result before resending."
const end = { stopReason: "end_turn" }
const cancelled = { stopReason: "cancelled" }
const text = (text: string) => ({ type: "text" as const, text })
const tick = () => new Promise<void>(resolve => setImmediate(resolve))
const headers = (kind: string) => ({ "x-opencode-session-id": sid, "x-opencode-request-kind": kind })
const run = { description: "Run a check", input: { type: "object" as const, properties: { query: { type: "string" } } } }
const notification = [
  "The user is away from their computer. The agent in this conversation just",
  "finished its work.",
  "Write the iOS push notification they will see on their lock screen.",
  "",
  "Reply with only a JSON object and nothing else, no code fence:",
  '{"title": "...", "body": "..."}',
  "",
  "- title: at most 40 characters. Name the task or its outcome. No trailing period.",
  "- body: at most 140 characters. Say what happened and anything the user must do next.",
  "- Plain text only: no markdown, no emoji, no quotes around file names.",
  "- It passes through outside services: no file paths, URLs, secrets, or raw error text.",
  "- Do not call any tools and do not take any actions.",
].join("\n")

const keys = ["HOME", "TMPDIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "AGY_BIN", "ANTIGRAVITY_ACP_AUTH_METHOD",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS", NOTIFY_DIAG_ENV, NOTIFY_DIAG_DIR_ENV]
let previous: (string | undefined)[]
let root: string, cwd: string, file: string
let env: NodeJS.ProcessEnv
const managers: SessionBridgeManager[] = []
beforeEach(() => {
  resetSharedCatalogForTests()
  previous = keys.map(key => process.env[key])
  root = fs.mkdtempSync(fileURLToPath(new URL("./.steer-diag-", import.meta.url)))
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
  process.env[NOTIFY_DIAG_DIR_ENV] = path.join(root, "unused")
  const dir = path.join(root, "diagnostics")
  env = { [NOTIFY_DIAG_DIR_ENV]: dir, [NOTIFY_DIAG_ENV]: "1" }
  file = path.join(dir, "steer-events.jsonl")
})
afterEach(async () => {
  try {
    await Promise.all(managers.splice(0).map(bridge => bridge.disposeAll()))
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
  const reader = stream.getReader()
  const parts: Part[] = []
  for (;;) {
    const part = await reader.read()
    if (part.done) return parts
    parts.push(part.value)
  }
}
function success(parts: Part[]) {
  expect(parts.some(part => part.type === "error")).toBe(false)
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "end_turn" } })
}
function failure(parts: Part[], message: string | RegExp = unconfirmed, statusCode = 502) {
  expect(parts.map(part => part.type)).toEqual(["stream-start", "error"])
  const error = parts.find(part => part.type === "error")!.error
  if (!APICallError.isInstance(error)) throw new Error("Expected APICallError")
  expect(error.statusCode).toBe(statusCode)
  expect(error.isRetryable).toBe(false)
  if (typeof message === "string") expect(error.message).toBe(message)
  else expect(error.message).toMatch(message)
}
function events() {
  const log = readSteerDiagEvents({ env })
  expect(log.skippedMalformedLines).toBe(0)
  return log.events
}
const report = () => buildSteerDiagReport(events())
function onlyItem() {
  const summary = report()
  expect(summary.totalItems).toBe(1)
  expect(summary.totalBatches).toBe(1)
  return summary.recent[0]
}

// `source` exists only in durable history. Project unmodified host rows and
// erase IDs at the SDK boundary, so origin and eligibility come from Steering.
type Row = { role: "assistant" | "tool" | "system" | "user"; id?: string; source?: string; content: any[] }
const user = (id: string, body: string, source = "user"): Row => ({ role: "user", id, source, content: [text(body)] })
const initial = user("initial", "CANARY-history")
const follow = user("follow", "CANARY-prompt sk-private-123456789")
const synthetic = user("background", "CANARY-background", "synthetic")
const checkpoint = user("checkpoint", "<conversation-checkpoint>CANARY-summary</conversation-checkpoint>", "compaction")
const system: Row = { role: "system", content: [text("CANARY-guidance")] }
const terminal: Row = { role: "assistant", content: [
  text("This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."),
] }
function lower(rows: Row[]): LanguageModelV3Prompt {
  return rows.map(({ role, content }) => ({
    role,
    content: content.map(p => {
      if (p.type === "tool-call") return {
        type: p.type, toolCallId: p.id, toolName: p.name, input: p.input, providerOptions: p.providerMetadata,
      }
      if (p.type === "tool-result") return {
        type: p.type, toolCallId: p.id, toolName: p.name,
        output: p.result.type === "error" ? { type: "text", value: JSON.stringify(p.result.value) } : p.result,
      }
      if (p.type === "media") return { type: "file", mediaType: p.media.mediaType, data: p.media.source.data }
      return p
    }),
  })) as LanguageModelV3Prompt
}

function fixture() {
  const store = new Map<string, unknown>()
  const ctx = {
    session: { get: () => Effect.succeed({ location: { directory: cwd } }) },
    storage: {
      get: (key: string) => Effect.succeed(store.get(key)),
      set: (key: string, value: unknown) => Effect.sync(() => void store.set(key, value)),
      remove: (key: string) => Effect.sync(() => void store.delete(key)),
    },
  }
  const calls: (PromiseWithResolvers<AcpPromptResult> & { blocks: readonly AcpContentBlock[] })[] = []
  const order: string[] = []
  let peer!: Peer
  class Peer {
    supportsHttpMcp = true
    supportsResume = true
    supportsImages = true
    supportsFork = false
    isClosed = false
    receipts: (Promise<void> | null | Error)[] = []
    onDispatch?: () => void
    constructor(readonly options: AcpProcessOptions) {
      if (!options.auxiliary) peer = this
    }
    async initialize() {}
    async authenticate() { return {} }
    async setModel() { return {} }
    async setMode() { return {} }
    async setConfigOption() { return {} }
    async newSession() { return { sessionId: "CANARY-peer" } }
    async resumeSession() { return {} }
    prompt(id: string, blocks: readonly AcpContentBlock[], opts?: { onWrite?: (p: Promise<void>) => void }) {
      if (this.options.auxiliary) {
        opts?.onWrite?.(Promise.resolve())
        this.options.onUpdate!(id, {
          sessionUpdate: "agent_message_chunk", content: text('{"title":"Done","body":"All checks passed."}'),
        })
        return Promise.resolve(end)
      }
      order.push(`prompt:${calls.length}`)
      const call = { ...Promise.withResolvers<AcpPromptResult>(), blocks }
      calls.push(call)
      if (opts?.onWrite) {
        const receipt = this.receipts.shift()
        if (receipt instanceof Error) throw receipt
        if (receipt !== null) opts.onWrite(receipt ?? Promise.resolve())
        this.onDispatch?.()
      }
      return call.promise
    }
    changeMode() { this.options.onUpdate!("CANARY-peer", { sessionUpdate: "current_mode_update", currentModeId: "plan" }) }
    async cancel() { order.push("cancel") }
    notifyCancel() { order.push("notifyCancel") }
    async closeSession() {}
    async dispose() { this.isClosed = true }
    killImmediate() { this.isClosed = true }
  }
  let clock = 0
  const bridge = new SessionBridgeManager(ctx as any, cwd, undefined, {
    discoverModels: async () => [],
    createProc: options => new Peer(options) as any,
    notifyDiag: { env, now: () => 1_800_000_000_000 + clock, monotonicNow: () => ++clock },
  })
  managers.push(bridge)
  // Exercise the bridge's actual MCP handler and result barrier without
  // starting even a loopback listener or sending HTTP requests.
  bridge.mcpRelay.start = async () => {}
  bridge.mcpRelay.urlForSession = () => "http://no-network.invalid/mcp"
  const lm = bridge.createLanguageModel("model")
  async function primary(input: Row[]) {
    const raw = input.flatMap(({ id, role, source }) => id ? [{
      id, type: source ?? role, sessionID: sid,
      ...(source === "compaction" && { reason: "auto", status: "completed" }),
    }] : [])
    const rows = input.map(({ source, ...row }) => row)
    const projected = rows as SessionRequestMessage[]
    const { request } = bridge.steering.begin(sid, projected)
    bridge.steering.stageHarnessContext(sid, request, { agent: "", systemText: "", tools: { run } })
    const ids = bridge.steering.project(sid, request, projected, raw)
    return (await lm.doStream({
      headers: headers("primary"), prompt: lower(rows),
      providerOptions: { [ACP_PROVIDER_ID]: { acpRequest: request, acpDeliveredUserIds: ids } },
      tools: [{ type: "function", name: "run", description: run.description, inputSchema: run.input }],
    })).stream
  }
  async function park(stream: ReadableStream<Part>, history: Row[]) {
    const relay = bridge.mcpRelay["handlers"]
    const result = relay.callTool(sid, "run", toolInput, new AbortController().signal)
      .then(value => { order.push("relay"); return value })
    const parts = await readAll(stream)
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })
    const call = parts.find(part => part.type === "tool-call")!
    expect(JSON.parse(String(call.input))).toEqual(toolInput)
    const tool = { id: call.toolCallId, name: call.toolName }
    const rows: Row[] = [
      ...history,
      { role: "assistant", id: `assistant-${tool.id}`, content: [{
        type: "tool-call", ...tool, input: toolInput, providerMetadata: call.providerMetadata,
      }] },
      { role: "tool", id: `tool-${tool.id}`, content: [{
        type: "tool-result", ...tool, result: { type: "text", value: toolOutput },
      }] },
    ]
    return { result, rows }
  }
  return { bridge, lm, primary, park, calls, order, get peer() { return peer } }
}

async function parked() {
  const f = fixture()
  const step = await f.park(await f.primary([initial]), [initial])
  const turn = f.bridge["sessions"].get(sid)!.activeTurn!
  async function resume(...extra: Row[]) {
    const done = readAll(await f.primary([...step.rows, ...extra]))
    await tick() // flush the in-memory project check and synchronous writes, not the pending peer replies
    return { done }
  }
  return { ...f, ...step, turn, resume }
}

async function parkedWithReply() {
  const f = await parked()
  const rows = [...f.rows, synthetic]
  const next = await f.primary(rows)
  expect(await f.result).toEqual(toolResult)
  const step = await f.park(next, rows)
  f.calls[0].resolve(end)
  f.calls[1].resolve(end)
  await tick()
  const item = onlyItem()
  expect(item).toMatchObject({ outcome: "reply_received", stopReason: "end_turn" })
  expect(f.turn.steerDiagItem?.finished).toBe(false)
  return { f, step, attemptId: item.attemptId }
}

describe("steering diagnostics scope and transparency", () => {
  test("idle primary and side requests never log steers; only a mobile generate logs notification events", async () => {
    const f = fixture()
    const first = await f.primary([initial])
    f.calls[0].resolve(end)
    success(await readAll(first))
    expect(events()).toEqual([])
    for (const [kind, request] of [
      ["title", notification], ["compaction", notification], ["generate", "Summarize."], ["generate", notification],
    ]) {
      const { stream } = await f.lm.doStream({
        headers: headers(kind),
        prompt: [
          { role: "user", content: initial.content }, { role: "assistant", content: [text("Done")] },
          { role: "user", content: [text(request)] },
        ],
      })
      success(await readAll(stream))
    }
    expect(f.calls).toHaveLength(1)
    expect(readNotifyDiagEvents({ env }).events.map(e => e.event)).toEqual(["start", "finish"])
    expect(fs.existsSync(file)).toBe(false)
    expect(events()).toEqual([])
  })

  for (const compacted of [false, true]) {
    test(`tool-only resume${compacted ? " after an automatic checkpoint" : ""} does not create a batch`, async () => {
      const f = await parked()
      // A checkpoint before the tool boundary stays historical. The same
      // checkpoint *after* the last result is promoted in the origin test below.
      const rows = compacted ? [checkpoint, ...f.rows.slice(1)] : f.rows
      const stream = await f.primary(rows)
      expect(await f.result).toEqual(toolResult)
      f.calls[0].resolve(end)
      success(await readAll(stream))
      expect(f.order).toEqual(["prompt:0", "relay"])
      expect(fs.existsSync(file)).toBe(false)
      expect(events()).toEqual([])
    })
  }

  for (const projected of [false, true]) {
    test(`legacy turn with ${projected ? "a projected continuation" : "an unprojected raw tool result"} is outside primary diagnostics`, async () => {
      const f = fixture()
      f.bridge.updateContextSnapshot(sid, { agent: "", systemText: "", tools: { run } })
      const legacy = async (rows: Row[]) => (await f.lm.doStream({
        headers: { "x-opencode-session-id": sid }, prompt: lower(rows),
        tools: [{ type: "function", name: "run", description: run.description, inputSchema: run.input }],
      })).stream
      const step = await f.park(await legacy([initial]), [initial])
      const stream = projected ? await f.primary([...step.rows, follow]) : await legacy(step.rows)
      expect(await step.result).toEqual(toolResult)
      expect(f.calls).toHaveLength(projected ? 2 : 1)
      for (const call of f.calls) call.resolve(end)
      success(await readAll(stream))
      expect(fs.existsSync(file)).toBe(false)
    })
  }

  test("a throwing diagnostic configuration cannot interrupt follow-up dispatch or release", async () => {
    const f = await parked()
    Object.defineProperty(env, NOTIFY_DIAG_ENV, { get() { throw new Error(secretError) } })
    const { done } = await f.resume(follow)
    expect(await f.result).toEqual(toolResult)
    expect(f.order).toEqual(["prompt:0", "prompt:1", "relay"])
    for (const call of f.calls) call.resolve(end)
    success(await done)
    expect(fs.existsSync(file)).toBe(false)
  })

  for (const reject of [false, true]) {
    test(`human ${reject ? "rejection" : "success"}: default off, unsafe path and opt-in have identical streams, releases and no retry`, async () => {
      async function runOnce() {
        const f = await parked()
        const gate = Promise.withResolvers<void>()
        f.peer.receipts.push(gate.promise)
        const { done } = await f.resume(follow)
        expect(f.order).toEqual(["prompt:0", "prompt:1"])
        f.order.push("write")
        gate.resolve()
        expect(await f.result).toEqual(toolResult)
        expect(f.order.at(-1)).toBe("relay")
        f.calls[0].resolve(end)
        if (reject) f.calls[1].reject(new Error(secretError))
        else f.calls[1].resolve(end)
        const parts = await done
        if (reject) failure(parts)
        else success(parts)
        const next = await f.primary([...f.rows, follow, user("next", "only new input")])
        expect(f.calls.map(call => call.blocks)).toEqual([initial.content, follow.content, [text("only new input")]])
        f.calls[2].resolve(end)
        const nextParts = await readAll(next)
        success(nextParts)
        expect(f.order).toEqual(["prompt:0", "prompt:1", "write", "relay", ...(reject ? ["cancel"] : []), "prompt:2"])
        return { parts, nextParts, order: f.order }
      }
      delete env[NOTIFY_DIAG_ENV]
      const off = await runOnce()
      expect(fs.existsSync(path.dirname(file))).toBe(false)
      env[NOTIFY_DIAG_ENV] = "1"
      const target = path.join(root, "target")
      fs.mkdirSync(target, { mode: 0o700 })
      fs.symlinkSync(target, path.join(root, "link"))
      env[NOTIFY_DIAG_DIR_ENV] = path.join(root, "link", "nested")
      expect(await runOnce()).toEqual(off)
      expect(fs.readdirSync(target)).toEqual([])
      env[NOTIFY_DIAG_DIR_ENV] = path.dirname(file)
      expect(await runOnce()).toEqual(off)
      expect(onlyItem()).toMatchObject({ origin: "user", human: true, outcome: reject ? "failed" : "completed" })
      expect(readNotifyDiagEvents({ env }).events).toEqual([])
    })
  }
})

describe("steer item ownership and delivery stages", () => {
  test("an early reply cannot settle the turn or release the tool before the write", async () => {
    const f = await parked()
    const gate = Promise.withResolvers<void>()
    f.peer.receipts.push(gate.promise)
    const { done } = await f.resume(follow)
    expect(onlyItem()).toMatchObject({ outcome: "dispatched", writeState: "pending", replyState: "pending" })
    for (const call of f.calls) call.resolve(end)
    await tick()
    expect(onlyItem()).toMatchObject({ outcome: "reply_received", writeState: "pending", replyState: "ok" })
    expect(f.order).toEqual(["prompt:0", "prompt:1"])
    gate.resolve()
    expect(await f.result).toEqual(toolResult)
    success(await done)
    expect(onlyItem()).toMatchObject({ outcome: "completed", writeState: "confirmed", replyState: "ok" })
    expect(events().map(e => e.event)).toEqual(["dispatch", "reply_received", "write_confirmed", "finish"])
  })

  for (const [origin, row] of [
    ["user", follow], ["system", system], ["synthetic", synthetic], ["checkpoint", checkpoint],
    ["skill", user("skill", "CANARY-instruction", "skill")], ["terminal_step", terminal],
    ["shell", user("shell", "CANARY-shell", "shell")], ["location", user("location", "CANARY-location", "location-switched")],
  ] as const) {
    test(`${origin}: write confirmation and even an accepted reply are not finalization`, async () => {
      const f = await parked()
      const { done } = await f.resume(row)
      expect(f.calls).toHaveLength(2)
      expect(await f.result).toEqual(toolResult)
      const identity = {
        origin, human: origin === "user", sessionHash: hashSessionId(sid), batchSize: 1, itemIndex: 0,
        freshOwner: false, hadHeldStep: true, hasAttachment: false,
      }
      expect(onlyItem()).toMatchObject({ ...identity, outcome: "write_confirmed", writeState: "confirmed" })
      f.calls[1].resolve(end)
      await tick() // the initial prompt still owns a pending slot
      expect(onlyItem()).toMatchObject({ ...identity, outcome: "reply_received", replyState: "ok" })
      f.calls[0].resolve(cancelled)
      success(await done)
      expect(onlyItem()).toMatchObject({ ...identity, outcome: "completed", replyState: "ok", steerUnconfirmed: false })
      expect(events().map(e => e.event)).toEqual(["dispatch", "write_confirmed", "reply_received", "finish"])
      expect(f.turn.steerDiagItem).toBeUndefined()
    })
  }

  for (const latest of [end, cancelled]) {
    test(`mixed batch: superseded cancellation followed by ${latest.stopReason}`, async () => {
      const f = await parked()
      const a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>()
      f.peer.receipts.push(a.promise, b.promise)
      const { done } = await f.resume(synthetic, follow)
      expect(f.calls.map(call => call.blocks)).toEqual([initial.content, synthetic.content, follow.content])
      b.resolve()
      await tick()
      expect(f.order).toEqual(["prompt:0", "prompt:1", "prompt:2"])
      a.resolve()
      expect(await f.result).toEqual(toolResult)
      f.calls[0].resolve(end)
      f.calls[1].resolve(cancelled)
      f.calls[2].resolve(latest)
      const parts = await done
      if (latest === end) success(parts)
      else failure(parts)
      const summary = report()
      expect(summary).toMatchObject({
        totalItems: 2, totalBatches: 1, humanItems: 1, nonHumanItems: 1, steerUnconfirmedCount: latest === end ? 0 : 1,
        countsByOrigin: { synthetic: 1, user: 1 },
      })
      const [first, last] = [...summary.recent].sort((a, b) => a.itemIndex - b.itemIndex)
      expect(first.attemptId).toBeTruthy()
      expect(first).toMatchObject({
        itemIndex: 0, batchSize: 2, origin: "synthetic", human: false,
        outcome: "superseded", replyState: "superseded_cancelled", steerUnconfirmed: false,
      })
      expect(last).toMatchObject({ attemptId: first.attemptId, itemIndex: 1, batchSize: 2, origin: "user", human: true })
      expect(last).toMatchObject(latest === end
        ? { outcome: "completed", replyState: "ok", steerUnconfirmed: false }
        : { outcome: "failed", failureStage: "final_reply_cancelled", failureReason: "stop_cancelled", steerUnconfirmed: true })
    })
  }

  test("a fresh owner after a second tool boundary supersedes the prior accepted stop", async () => {
    const { f, step } = await parkedWithReply()
    const last = await f.primary([...step.rows, follow])
    expect(await step.result).toEqual(toolResult)
    f.calls[2].resolve(end)
    success(await readAll(last))
    const summary = report()
    expect(summary).toMatchObject({ totalItems: 2, totalBatches: 2, steerUnconfirmedCount: 0 })
    expect(summary.recent.find(item => item.origin === "synthetic")).toMatchObject({ outcome: "superseded" })
    expect(summary.recent.find(item => item.origin === "user")).toMatchObject({ outcome: "completed", freshOwner: true })
  })
})

describe("delivery uncertainty vs typed upstream failures", () => {
  const internal = () => Object.assign(new Error(secretError), { acpCode: -32603 })

  test("parked background rejections stay failed in diagnostics without cancelling a successful human steer", async () => {
    const f = await parked()
    const { done } = await f.resume(system, follow, synthetic)
    expect(await f.result).toEqual(toolResult)
    expect(f.order).toEqual(["prompt:0", "prompt:1", "prompt:2", "prompt:3", "relay"])
    f.calls[3].reject(internal())
    f.calls[2].resolve({ stopReason: "max_tokens", usage: { outputTokens: 8 } })
    f.calls[1].reject(internal())
    await tick()
    expect(f.bridge.hasActiveTurn(sid)).toBe(true)
    f.calls[0].resolve(end)
    const parts = await done
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { raw: "max_tokens" }, usage: { outputTokens: { total: 8 } } })
    expect(parts.filter(p => p.type === "text-delta" && p.delta.includes("background update"))).toHaveLength(1)
    expect(f.order).not.toContain("cancel")
    expect(report().recent.find(item => item.origin === "user")).toMatchObject({
      outcome: "completed", replyState: "ok", stopReason: "max_tokens", steerUnconfirmed: false,
    })
    for (const origin of ["system", "synthetic"]) {
      expect(report().recent.find(item => item.origin === origin)).toMatchObject({
        human: false, hadHeldStep: true, freshOwner: false, writeState: "confirmed", replyState: "rejected",
        outcome: "failed", peerRpcCode: -32603, steerUnconfirmed: true,
      })
    }
    expect(events().filter(e => e.event === "finish")).toHaveLength(3)
    expect(JSON.stringify([parts, events()])).not.toContain("CANARY")
  })

  for (const rejected of [true, false]) {
    test(`a human reply stays provisional until a later system steer ${rejected ? "rejects" : "wins"}`, async () => {
      const f = await parked()
      const { done } = await f.resume(follow, system)
      expect(await f.result).toEqual(toolResult)
      f.calls[1].resolve(end)
      await tick()
      const human = () => report().recent.find(item => item.human)
      expect(human()).toMatchObject({ outcome: "reply_received", replyState: "ok" })
      if (rejected) f.calls[2].reject(internal())
      else f.calls[2].resolve(end)
      f.calls[0].resolve(end)
      success(await done)
      expect(human()).toMatchObject(rejected
        ? { outcome: "completed", replyState: "ok" }
        : { outcome: "superseded", replyState: "superseded_ok" })
      expect(events().filter(e => e.human && e.event === "finish")).toHaveLength(1)
    })
  }

  test("a rejected background update cannot hide a cancelled human steer behind an older stop", async () => {
    const f = await parked()
    const { done } = await f.resume(follow, system)
    expect(await f.result).toEqual(toolResult)
    f.calls[2].reject(internal())
    f.calls[1].resolve(cancelled)
    f.calls[0].resolve(end)
    failure(await done)
    expect(report().recent.find(item => item.human)).toMatchObject({
      outcome: "failed", replyState: "cancelled_final", stopReason: "cancelled",
      failureStage: "final_reply_cancelled", failureReason: "stop_cancelled", steerUnconfirmed: true,
    })
    expect(events().filter(e => e.human && e.event === "finish")).toHaveLength(1)
  })

  for (const rejected of [true, false]) {
    test(`a cancelled human steer waits for a later system ${rejected ? "rejection" : "valid stop"}`, async () => {
      const f = await parked()
      const { done } = await f.resume(follow, system)
      expect(await f.result).toEqual(toolResult)
      f.calls[1].resolve(cancelled)
      f.calls[0].resolve(end)
      await tick()
      const finishes = () => events().filter(e => e.human && e.event === "finish")
      expect(finishes()).toHaveLength(0)
      if (rejected) f.calls[2].reject(internal())
      else f.calls[2].resolve(end)
      const parts = await done
      if (rejected) failure(parts)
      else success(parts)
      expect(finishes()).toHaveLength(1)
      expect(finishes()[0]).toMatchObject(rejected
        ? { outcome: "failed", replyState: "cancelled_final", steerUnconfirmed: true }
        : { outcome: "superseded", replyState: "superseded_cancelled", steerUnconfirmed: false })
    })
  }

  test("a rejected background update cannot mask a rejected human steer in the same batch", async () => {
    const f = await parked()
    const { done } = await f.resume(system, follow)
    expect(await f.result).toEqual(toolResult)
    f.calls[1].reject(internal())
    f.calls[0].resolve(end)
    await tick()
    expect(f.bridge.hasActiveTurn(sid)).toBe(true)
    f.calls[2].reject(internal())
    failure(await done)
    expect(f.order).toEqual(["prompt:0", "prompt:1", "prompt:2", "relay", "cancel"])
    expect(report().countsByOutcome).toEqual({ failed: 2 })
  })

  test("a rejected background update cannot hide the original prompt failure", async () => {
    const f = await parked()
    const { done } = await f.resume(synthetic)
    expect(await f.result).toEqual(toolResult)
    f.calls[1].reject(internal())
    f.calls[0].reject(internal())
    failure(await done, /could not complete the turn/)
  })

  test("a late background rejection cannot cancel the next parked tool or replay on its human continuation", async () => {
    const f = await parked()
    const rows = [...f.rows, synthetic]
    const first = await f.primary(rows)
    expect(await f.result).toEqual(toolResult)
    const step = await f.park(first, rows)
    f.calls[1].reject(internal())
    await tick()
    expect(f.bridge.hasActiveTurn(sid)).toBe(true)
    const last = await f.primary([...step.rows, follow])
    expect(await step.result).toEqual(toolResult)
    expect(f.calls.map(c => c.blocks)).toEqual([initial.content, synthetic.content, follow.content])
    f.calls[2].resolve(end)
    f.calls[0].resolve(cancelled)
    const parts = await readAll(last)
    success(parts)
    expect(parts.some(p => p.type === "text-delta" && p.delta.includes("background update"))).toBe(true)
    expect(report().countsByOutcome).toEqual({ completed: 1, failed: 1 })
    expect(f.order).toEqual(["prompt:0", "prompt:1", "relay", "prompt:2", "relay"])
  })

  test("background recovery excludes an RPC rejection before its own write receipt", async () => {
    const f = await parked()
    const gate = Promise.withResolvers<void>()
    f.peer.receipts.push(gate.promise)
    const { done } = await f.resume(system)
    f.calls[1].reject(internal())
    failure(await done)
    expect(await f.result).toEqual(toolResult)
    gate.resolve()
    f.calls[0].resolve(cancelled)
    expect(onlyItem()).toMatchObject({ outcome: "failed", writeState: "pending", replyState: "rejected" })
  })

  for (const [kind, row, err, code, message] of [
    ["fresh owner", system, internal(), 502, unconfirmed],
    ["skill", user("skill", "instruction", "skill"), internal(), 502, unconfirmed],
    ["invalid params", synthetic, Object.assign(internal(), { acpCode: -32602 }), 502, unconfirmed],
    ["quota", system, Object.assign(internal(), { acpData: { code: 429 } }), 429, /quota exhausted/],
    ["denial", synthetic, Object.assign(internal(), { acpData: { status: "PERMISSION_DENIED" } }), 403, /permission denied/],
  ] as const) {
    test(`background recovery excludes ${kind}`, async () => {
      const f = await parked()
      if (kind === "fresh owner") {
        f.calls[0].resolve(end)
        await tick()
      }
      const { done } = await f.resume(row)
      expect(await f.result).toEqual(toolResult)
      f.calls[1].reject(err)
      f.calls[0].resolve(end)
      failure(await done, message, code)
    })
  }

  test("a failed write owns the failure even when the peer already replied", async () => {
    const f = await parked()
    const gate = Promise.withResolvers<void>()
    f.peer.receipts.push(gate.promise)
    const { done } = await f.resume(follow)
    f.calls[1].resolve(end)
    await tick()
    expect(onlyItem().outcome).toBe("reply_received")
    gate.reject(new Error(secretError))
    failure(await done)
    expect(await f.result).toEqual(toolResult)
    f.calls[0].resolve(cancelled)
    expect(onlyItem()).toMatchObject({ outcome: "failed", failureStage: "write_failed", replyState: "ok" })
    expect(events().filter(e => e.event === "finish")).toHaveLength(1)
    expect(f.turn.steerDiagItem).toBeUndefined()
  })

  for (const missing of [true, false]) for (const late of ["reject", "cancel"]) {
    const failureStage = missing ? "missing_write_receipt" : "write_failed"
    test(`${failureStage}: a late ${late} does not report a second failure`, async () => {
      const f = await parked()
      const gate = Promise.withResolvers<void>()
      f.peer.receipts.push(missing ? null : gate.promise)
      const { done } = await f.resume(follow)
      if (!missing) {
        expect(f.order).toEqual(["prompt:0", "prompt:1"])
        gate.reject(new Error(secretError))
      }
      failure(await done)
      expect(await f.result).toEqual(toolResult)
      expect(onlyItem()).toMatchObject({
        outcome: "failed", writeState: missing ? "missing_receipt" : "failed",
        failureStage, failureReason: missing ? "missing_write_receipt" : "write_error", steerUnconfirmed: true,
      })
      const before = events()
      expect(before.map(e => e.event)).toEqual(["dispatch", "finish"])
      if (late === "reject") f.calls[1].reject(new Error(secretError))
      else f.calls[1].resolve(cancelled)
      f.calls[0].resolve(cancelled)
      await tick()
      expect(events()).toEqual(before)
      expect(report().steerUnconfirmedCount).toBe(1)
      expect(f.order.filter(x => x === "cancel")).toHaveLength(1)
    })
  }

  test("synchronous prompt throw without onWrite cannot double-count the missing receipt", async () => {
    const f = await parked()
    f.peer.receipts.push(new Error(secretError))
    const { done } = await f.resume(follow)
    failure(await done)
    expect(await f.result).toEqual(toolResult)
    f.calls[0].resolve(cancelled)
    expect(events().map(e => e.event)).toEqual(["dispatch", "finish"])
    expect(onlyItem()).toMatchObject({
      outcome: "failed", writeState: "missing_receipt", failureStage: "missing_write_receipt",
      failureReason: "prompt_sync_throw", steerUnconfirmed: true,
    })
  })

  for (const [acpCode, peerRpcCode, failureReason] of [
    [undefined, null, "untyped_rejection"], [-32603, -32603, "peer_rpc_error"],
    [-32602, -32602, "peer_rpc_error"], [-32099, null, "untyped_rejection"],
  ] as const) {
    test(`rejection after write: ${acpCode ?? "no RPC code"}`, async () => {
      const f = await parked()
      const { done } = await f.resume(follow)
      expect(await f.result).toEqual(toolResult)
      f.calls[0].resolve(end)
      const err = new Error(secretError)
      f.calls[1].reject(acpCode === undefined ? err : Object.assign(err, { acpCode }))
      failure(await done)
      expect(onlyItem()).toMatchObject({
        writeState: "confirmed", replyState: "rejected", outcome: "failed",
        failureStage: "reply_rejected", failureReason, peerRpcCode, steerUnconfirmed: true,
      })
      expect(report().countsByPeerRpcCode).toEqual(peerRpcCode === null ? {} : { [peerRpcCode]: 1 })
    })
  }

  for (const [failureReason, error, peerRpcCode, status, message] of [
    ["quota_429", Object.assign(new Error(secretError), { acpData: { code: 429 } }), 429, 429, /quota exhausted/],
    ["permission_403", Object.assign(new Error(secretError), { acpCode: 403 }), 403, 403, /permission denied/],
    ["acp_timeout", Object.assign(new Error(secretError), { acpTimeout: true }), null, 503, /request timed out/],
    ["transport_closed", new AcpTransportClosedError("process_exit"), null, 502, /connection .* closed/],
    ["protocol_error", new AcpProtocolError(), null, 502, /Invalid ACP v1/],
    ["cli_not_found", Object.assign(new Error(secretError), { code: "ENOENT" }), null, 503, /CLI was not found/],
  ] as const) {
    test(`${failureReason} is not STEER_UNCONFIRMED`, async () => {
      const f = await parked()
      const { done } = await f.resume(follow)
      expect(await f.result).toEqual(toolResult)
      f.calls[0].resolve(end)
      f.calls[1].reject(error)
      failure(await done, message, status)
      expect(onlyItem()).toMatchObject({
        outcome: "failed", writeState: "confirmed", replyState: "rejected",
        failureStage: "reply_rejected", failureReason, peerRpcCode, steerUnconfirmed: false,
      })
      expect(report().steerUnconfirmedCount).toBe(0)
    })
  }

  for (const [reply, stopReason] of [[{}, "missing"], [{ stopReason: invalidStop }, "invalid"]] as const) {
    test(`${stopReason} stop in reply`, async () => {
      const f = await parked()
      const { done } = await f.resume(follow)
      expect(await f.result).toEqual(toolResult)
      f.calls[0].resolve(end)
      f.calls[1].resolve(reply)
      failure(await done)
      expect(onlyItem()).toMatchObject({
        outcome: "failed", replyState: "invalid_stop", stopReason, failureStage: "reply_invalid_stop",
        failureReason: `stop_${stopReason}`, steerUnconfirmed: true,
      })
    })
  }

  for (const deferred of [false, true]) {
    test(`prior prompt rejection finalizes an accepted steer ${deferred ? "before" : "after"} write confirmation`, async () => {
      const f = await parked()
      const gate = Promise.withResolvers<void>()
      if (deferred) f.peer.receipts.push(gate.promise)
      const { done } = await f.resume(follow)
      f.calls[1].resolve(end)
      await tick()
      expect(onlyItem()).toMatchObject({ outcome: "reply_received", stopReason: "end_turn" })
      f.calls[0].reject(new Error(secretError))
      if (deferred) {
        await tick()
        expect(f.order).toEqual(["prompt:0", "prompt:1"])
        gate.resolve()
      }
      failure(await done, /could not complete the turn/)
      expect(await f.result).toEqual(toolResult)
      expect(onlyItem()).toMatchObject({
        outcome: "failed", failureStage: "finalize_prior_error", failureReason: "prior_prompt_error",
        writeState: "confirmed", replyState: "ok", steerUnconfirmed: true,
      })
      expect(events().filter(e => e.event === "finish")).toHaveLength(1)
      expect(f.turn.steerDiagItem).toBeUndefined()
    })
  }

  for (const failureReason of ["stop_missing", "stop_invalid"]) {
    test(`finalization guard: ${failureReason}`, async () => {
      const f = await parked()
      const { done } = await f.resume(follow)
      expect(await f.result).toEqual(toolResult)
      f.calls[1].resolve(end)
      await tick()
      expect(onlyItem().outcome).toBe("reply_received")
      // Inject an inconsistent stop while the original reply is still pending.
      // Normal malformed replies are intercepted earlier by trackReply.
      f.turn.promptResult = failureReason === "stop_missing" ? undefined : { stopReason: invalidStop }
      f.calls[0].resolve(end)
      failure(await done)
      expect(onlyItem()).toMatchObject({ outcome: "failed", failureStage: "finalize_invalid_stop", failureReason, steerUnconfirmed: true })
      expect(f.turn.steerDiagItem).toBeUndefined()
    })
  }
})

describe("preflight and interruption fences", () => {
  for (const exit of ["interrupt", "yield", "refusal", "dispose", "missing result", "aborted result"]) {
    test(`${exit} closes the accepted steer on a parked tool step`, async () => {
      const { f, step, attemptId } = await parkedWithReply()
      if (exit === "refusal") {
        f.peer.changeMode()
        failure(await readAll(await f.primary([...step.rows, follow])), /model or mode configuration changed/, 422)
        expect(await step.result).toEqual(toolResult)
        expect(report().countsByOutcome).toEqual({ failed: 1, refused: 1 })
      } else if (exit === "missing result" || exit === "aborted result") {
        if (exit === "aborted result") {
          const result = step.rows.at(-1)!.content[0]
          result.result = { type: "error", value: { error: { type: "aborted" } } }
          result.providerMetadata = { [ACP_PROVIDER_ID]: { toolAborted: true } }
        }
        const replacement = await f.primary(exit === "missing result" ? [follow] : [...step.rows, follow])
        expect(await step.result).toMatchObject({ isError: true })
        expect(f.calls).toHaveLength(3)
        f.calls[2].resolve(end)
        success(await readAll(replacement))
      } else {
        if (exit === "dispose") await f.bridge.disposeAll()
        else await f.bridge.handleInterrupt(sid, exit === "yield" ? "Superseded by new prompt" : "Cancelled")
        expect(await step.result).toMatchObject({ isError: true })
      }
      const log = events().filter(e => e.attemptId === attemptId)
      expect(log.map(e => e.event)).toEqual(["dispatch", "write_confirmed", "reply_received", "finish"])
      expect(log.at(-1)).toMatchObject({ outcome: "failed", replyState: "ok", steerUnconfirmed: true })
      expect(f.turn.steerDiagItem).toBeUndefined()
    })
  }

  const image: Row = { ...follow, content: [...follow.content, {
    type: "media", media: { mediaType: "image/png", source: { type: "bytes", data: new Uint8Array([1]) } },
  }] }
  for (const [reason, row, message] of [
    ["preflight_skill_error", user("skill", "bad encoding \ud800", "skill"), /Invalid OpenCode instruction encoding/],
    ["preflight_image_unsupported", image, /does not support image attachments/],
    ["preflight_config_changed", follow, /model or mode configuration changed/],
  ] as const) {
    test(`${reason} refuses the whole batch but returns the completed tool`, async () => {
      const f = await parked()
      if (reason === "preflight_image_unsupported") f.peer.supportsImages = false
      if (reason === "preflight_config_changed") f.peer.changeMode()
      const { done } = await f.resume(synthetic, row)
      failure(await done, message, 422)
      expect(await f.result).toEqual(toolResult)
      expect(f.calls).toHaveLength(1)
      f.calls[0].resolve(cancelled)
      const log = events()
      expect(log.map(e => e.event)).toEqual(["finish", "finish"])
      for (const [itemIndex, item] of log.entries()) {
        expect(item).toMatchObject({
          attemptId: log[0].attemptId, batchSize: 2, itemIndex, hasAttachment: itemIndex === 1 && row === image,
          outcome: "refused", failureStage: "preflight_refusal", failureReason: reason, writeState: "not_sent",
          replyState: "not_sent", steerUnconfirmed: false,
        })
      }
    })
  }

  test("transport lost during preflight is not a write failure", async () => {
    const f = await parked()
    // Drop the peer between the project check and the final liveness check.
    Object.defineProperty(f.peer, "supportsImages", { get() { f.peer.isClosed = true; return true } })
    const { done } = await f.resume(follow)
    failure(await done, /connection .* closed/)
    expect(await f.result).toMatchObject({ isError: true })
    expect(f.calls).toHaveLength(1)
    f.calls[0].resolve(cancelled)
    expect(onlyItem()).toMatchObject({
      outcome: "refused", failureStage: "preflight_refusal", failureReason: "preflight_transport_lost",
      writeState: "not_sent", steerUnconfirmed: false,
    })
  })

  for (const changed of [true, false]) {
    test(`synchronous ${changed ? "mode change" : "interrupt"} fences only the remaining inputs`, async () => {
      const f = await parked()
      f.peer.onDispatch = () => {
        if (changed) f.peer.changeMode()
        else void f.bridge.handleInterrupt(sid)
      }
      const { done } = await f.resume(synthetic, follow, terminal)
      const parts = await done
      if (changed) {
        failure(parts, /Remaining follow-ups were not sent/, 422)
        expect(await f.result).toEqual(toolResult)
      } else {
        expect(parts.at(-1)).toMatchObject({ type: "error", error: { name: "AbortError" } })
        expect(await f.result).toMatchObject({ isError: true })
      }
      expect(f.calls).toHaveLength(2)
      f.calls[0].resolve(cancelled)
      f.calls[1].resolve(cancelled)
      await tick()
      const summary = report()
      expect(summary).toMatchObject({ totalItems: 3, totalBatches: 1, steerUnconfirmedCount: 0 })
      expect(summary.recent.find(r => r.itemIndex === 0)).toMatchObject({ outcome: "late_callback" })
      for (const i of [1, 2]) {
        expect(summary.recent.find(r => r.itemIndex === i)).toMatchObject({
          writeState: "not_sent", replyState: "not_sent", outcome: changed ? "refused" : "not_sent",
          failureStage: changed ? "mid_batch_config_changed" : "mid_batch_aborted",
          failureReason: changed ? "preflight_config_changed" : "turn_inactive",
        })
      }
    })
  }
})

test("JSONL, JSON report and Korean summary count actual batches, never session, tool, prompt, stop or error data", async () => {
  const mixed = await parked()
  const first = await mixed.resume(system, follow)
  expect(await mixed.result).toEqual(toolResult)
  mixed.calls[0].resolve(end)
  mixed.calls[1].resolve(cancelled)
  mixed.calls[2].resolve(end)
  success(await first.done)
  const rejected = await parked()
  const second = await rejected.resume(follow)
  rejected.calls[0].resolve(end)
  rejected.calls[1].reject(Object.assign(new Error(secretError), { acpCode: -32603, acpData: { details: secretError } }))
  failure(await second.done)
  const invalid = await parked()
  const third = await invalid.resume(checkpoint)
  invalid.calls[0].resolve(end)
  invalid.calls[1].resolve({ stopReason: invalidStop })
  failure(await third.done)

  const summary = report()
  expect(summary).toMatchObject({
    totalItems: 4, totalBatches: 3, humanItems: 2, nonHumanItems: 2, steerUnconfirmedCount: 2, skippedMalformedLines: 0,
  })
  expect(summary.countsByOrigin).toEqual({ system: 1, user: 2, checkpoint: 1 })
  expect(summary.countsByOutcome).toEqual({ superseded: 1, completed: 1, failed: 2 })
  expect(summary.countsByFailureStage).toEqual({ none: 2, reply_rejected: 1, reply_invalid_stop: 1 })
  expect(summary.countsByPeerRpcCode).toEqual({ "-32603": 1 })
  const korean = formatSteerDiagReport(summary, getNotifyDiagStatus(env))
  for (const line of [
    "전체 항목: 4  배치: 3  사용자: 2  자동 생성: 2", "STEER_UNCONFIRMED: 2  건너뛴 줄: 0",
    "출처: user=2 system=1 checkpoint=1", "실패 단계: none=2 reply_rejected=1 reply_invalid_stop=1",
    "상대 RPC 코드: -32603=1", "write_confirmed ≠ completed", hashSessionId(sid),
  ]) expect(korean).toContain(line)
  for (const output of [fs.readFileSync(file, "utf8"), JSON.stringify(summary), korean]) {
    for (const value of [sid, "CANARY", "weird_custom_stop", "sk-private", "private.example.invalid",
      "https://", "/Users/private", "Bearer", "token-secret", "oc_relay_", root]) {
      expect(output).not.toContain(value)
    }
  }
})
