import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { createConnection } from "node:net"
import { PassThrough } from "node:stream"
import { Effect, Stream } from "effect"
import {
  AcpProcess,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildAgySpawnEnv,
  buildAgySpawnOptions,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  resolveAcpAuthMethod,
  resolveAcpModelTarget,
  resolveAgyBinary,
  type AcpDiscoveredModel,
  type AcpMcpServerHttp,
  type AcpSessionUpdate,
} from "../src/acp-client.js"
import { AcpSessionConfig } from "../src/acp-config.js"
import { resetDebugToolsLogForTests } from "../src/debug-tools-log.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  TEXT_ONLY_HANDOFF_HEADER,
  UNSAFE_INTERNAL_SIGNATURE,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractSafeAcpContext,
  hasNonAcpAssistantHistory,
  hasUnseenNonAcpAssistantHistory,
  isSyntheticRestartAfterError,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  stripUnsafeInternalLines,
} from "../src/history-sanitizer.js"
import plugin from "../src/index.js"
import { McpRelayServer } from "../src/mcp-relay.js"
import { elicitationToQuestions, parseQuestionToolAnswers } from "../src/question-bridge.js"
import {
  SessionBridgeManager,
  quotaBucketForModel,
  resetSharedCatalogForTests,
} from "../src/session-bridge.js"

const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME"
let directory: string
let root: string
let home: string | undefined

const bridgeEnv = [
  "AGY_BIN",
  "ANTIGRAVITY_ACP_NATIVE_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS",
  "ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE",
  "ANTIGRAVITY_ACP_PREAMBLE",
] as const
let previousBridgeEnv: (string | undefined)[]
beforeEach(() => {
  home = process.env[homeKey]
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-plugin-"))
  directory = path.join(root, "workspace")
  fs.mkdirSync(path.join(directory, ".git"), { recursive: true })
  process.env[homeKey] = root
  resetDebugToolsLogForTests()
  previousBridgeEnv = bridgeEnv.map((key) => process.env[key])
  for (const key of bridgeEnv) delete process.env[key]
  process.env.AGY_BIN = path.join(root, "missing-binary")
  process.env.ANTIGRAVITY_ACP_PREAMBLE = "off"
})
afterEach(() => {
  if (home === undefined) delete process.env[homeKey]
  else process.env[homeKey] = home
  fs.rmSync(root, { recursive: true, force: true })
  for (const [index, key] of bridgeEnv.entries()) {
    const value = previousBridgeEnv[index]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

function stored(id: string) {
  return { profile: "opencode-harness-v1", id }
}

function warm(bridge: SessionBridgeManager, sid: string) {
  bridge.updateContextSnapshot(sid, { systemText: "", agent: "build", tools: {} })
  return bridge.warmSession(sid)
}

function makeMockCtx(initialStorage?: Record<string, unknown>) {
  const store = new Map<string, unknown>(Object.entries(initialStorage ?? {}))
  return {
    location: { directory },
    storage: {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => Effect.sync(() => void store.delete(k)),
    },
    session: {
      get: () => Effect.succeed({ location: { directory } }),
      update: () => Effect.void,
    },
    permission: {
      assert: () => Effect.void,
    },
  } as any
}

async function readAllParts(stream: ReadableStream<any>) {
  const reader = stream.getReader()
  const parts: any[] = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
  }
  return parts
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const t0 = Date.now()
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting for background warm")
    await new Promise((r) => setTimeout(r, 10))
  }
}

const relayAgent = {
  supportsHttpMcp: true,
  initialize: async () => ({ protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }),
}

// A provision can serve several steps and turns on the same descriptor.
const relayRequestIds = new WeakMap<AcpMcpServerHttp, number>()
function nextRelayId(server: AcpMcpServerHttp) {
  const id = (relayRequestIds.get(server) ?? 0) + 1
  relayRequestIds.set(server, id)
  return id
}

function toolRequest(server: AcpMcpServerHttp, name: string, args: unknown) {
  const headers: Record<string, string> = { "content-type": "application/json" }
  for (const { name, value } of server.headers ?? []) headers[name.toLowerCase()] = value
  return {
    method: "POST", headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextRelayId(server), method: "tools/call", params: { name, arguments: args } }),
  }
}

function makeIdleFakeProc(onPrompt?: (prompt: any[]) => Promise<any>) {
  const state = {
    disposed: false,
    closed: false,
    prompts: [] as any[],
    setModels: [] as string[],
  }
  const fake: any = {
    get disposed() {
      return state.disposed
    },
    get isClosed() {
      return state.closed
    },
    supportsHttpMcp: true, supportsResume: true, supportsClose: true,
    initialize: async () => ({
      protocolVersion: 1,
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {}, close: {} } },
    }),
    authenticate: async () => ({}),
    newSession: async () => ({ sessionId: `acp-test-${Math.random().toString(36).slice(2, 8)}` }),
    resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
    setModel: async (_sid: string, modelId: string) => {
      state.setModels.push(modelId)
      return {}
    },
    setMode: async () => ({}),
    setConfigOption: async () => {},
    closeSession: async () => {},
    notifyCancel: () => {},
    cancel: async () => {},
    prompt: async (_sid: string, prompt: any[]) => {
      state.prompts.push(prompt)
      if (onPrompt) return onPrompt(prompt)
      return { stopReason: "end_turn" }
    },
    dispose: async () => {
      state.disposed = true
      state.closed = true
    },
    _state: state,
  }
  return fake
}

const executeTools = [{ type: "function" as const, name: "execute", inputSchema: { type: "object" as const } }]

async function listTools(server: AcpMcpServerHttp) {
  expect(server.name).toBe("oc")
  expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//)
  const headers = new Headers({ "Content-Type": "application/json" })
  for (const { name, value } of server.headers ?? []) headers.set(name, value)
  const response = await fetch(server.url, {
    method: "POST", headers, redirect: "error", signal: AbortSignal.timeout(2000),
    body: JSON.stringify({ jsonrpc: "2.0", id: nextRelayId(server), method: "tools/list" }),
  })
  expect(response.status).toBe(200)
  return (await response.json() as any).result.tools
}

function relayCall(server: AcpMcpServerHttp, code: string) {
  return fetch(server.url, {
    ...toolRequest(server, "execute", { code }), redirect: "error", signal: AbortSignal.timeout(4000),
  })
}

// Keep the body incomplete across a handoff. A second authenticated round trip
// after the first write gives the server a chance to capture the original turn.
async function splitRequest(server: AcpMcpServerHttp) {
  const { headers, body } = toolRequest(server, "execute", { code: "stale" })
  const url = new URL(server.url)
  const socket = createConnection(Number(url.port), url.hostname)
  const response = new Promise<number>((resolve, reject) => {
    let data = ""
    socket.setTimeout(5000, () => socket.destroy(new Error("relay response timed out")))
    socket.on("error", reject)
    socket.on("data", chunk => {
      data += chunk.toString()
      const status = /^HTTP\/1\.[01] (\d{3}) /.exec(data)
      if (status) resolve(Number(status[1]))
    })
    socket.once("close", () => reject(new Error("relay closed without a response")))
  })
  const head = [
    `POST ${url.pathname} HTTP/1.1`, `Host: ${url.host}`, "Connection: close",
    ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
    `Content-Length: ${Buffer.byteLength(body)}`, "", body[0],
  ].join("\r\n")
  try {
    await Promise.race([
      response.then(() => { throw new Error("relay rejected the partial request") }),
      new Promise<void>((resolve) => socket.write(head, () => resolve())).then(() => listTools(server)),
    ])
    return { complete: () => { socket.write(body.slice(1)); return response }, close: () => socket.destroy() }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

describe("resolveAgyBinary & missing binary handling", () => {
  test("respects AGY_BIN env override", () => {
    expect(resolveAgyBinary({ AGY_BIN: " /custom/path/agy " })).toBe("/custom/path/agy")
  })

  test("finds executable agy on PATH when present", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-bin-test-"))
    try {
      const fakeBin = path.join(tmpDir, process.platform === "win32" ? "agy.exe" : "agy")
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n")
      fs.chmodSync(fakeBin, 0o755)
      expect(resolveAgyBinary({ PATH: tmpDir })).toBe(fakeBin)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  test("discoverAcpModels throws AgyNotFoundError on missing binary", async () => {
    await expect(
      discoverAcpModels(directory, { binaryPath: "/nonexistent/path/agy-missing-bin" }),
    ).rejects.toBeInstanceOf(AgyNotFoundError)
  })
})

describe("buildAgySpawnOptions", () => {
  test("hides the Windows console window and keeps stdio piped", () => {
    const opts = buildAgySpawnOptions({ cwd: directory }, "win32")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(false)
    expect(opts.stdio).toEqual(["pipe", "pipe", "pipe"])
  })

  test("keeps detached on non-Windows platforms", () => {
    const opts = buildAgySpawnOptions({ cwd: directory }, "linux")
    expect(opts.windowsHide).toBe(true)
    expect(opts.detached).toBe(true)
  })
})

describe("McpRelayServer", () => {
  test("scopes guidance to the live tools each session offers", async () => {
    type Tool = import("../src/mcp-relay.js").McpToolDescriptor
    type Discovery = { initialize: { instructions?: string }; "tools/list": { tools: Tool[] } }
    const input = { type: "object", properties: { code: { type: "string" } }, required: ["code"] }
    const preview = { description: "Preview a sample.", input: { type: "object", properties: {} } }
    const agents = {
      type: "object",
      properties: {
        agent: { type: "string", enum: ["oc_smoke_role"] },
        model: { type: "string", enum: ["not_a_role"] },
        prompt: { type: "string" },
      },
      required: ["agent", "prompt"],
    }
    const catalogs: Record<string, Tool[]> = {
      code: [
        { name: "execute_preview", description: preview.description, inputSchema: preview.input },
        { name: "execute", description: "Run sample code.\nsession_move", inputSchema: input },
        { name: "subagent", description: "Delegate to a child agent.", inputSchema: agents },
      ],
      plain: [{ name: "execute_preview", description: preview.description, inputSchema: preview.input }],
      unenumerated: [{
        name: "subagent",
        description: "Delegate to a child agent.",
        inputSchema: {
          type: "object",
          properties: {
            agent: { type: "string" },
            subagent_type: { type: "string", enum: ["guessed_role"] },
          },
        },
      }],
      unprovable: [{
        name: "subagent",
        description: "Delegate to a child agent.",
        inputSchema: {
          type: "object",
          properties: { agent: { anyOf: [{ enum: ["alpha"] }, { enum: ["beta"] }] } },
        },
      }],
      unsafeRole: [{
        name: "subagent",
        description: "Delegate to a child agent.",
        inputSchema: {
          type: "object",
          properties: { agent: { type: "string", enum: ["safe_role", "session_move"] } },
        },
      }],
      paddedRole: [{
        name: "subagent",
        description: "Delegate to a child agent.",
        inputSchema: {
          type: "object",
          properties: { agent: { type: "string", enum: [" padded "] } },
        },
      }],
      untypedAgent: [{
        name: "subagent",
        description: "Delegate to a child agent.",
        inputSchema: {
          type: "object",
          properties: { agent: { enum: ["untyped_role"] } },
        },
      }],
    }
    const relay = new McpRelayServer({
      getTools: (session) => catalogs[session] ?? [],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })
    async function post<M extends keyof Discovery>(session: string, method: M) {
      const response = await fetch(relay.urlForSession(session), {
        method: "POST", signal: AbortSignal.timeout(1500),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${relay.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      })
      expect(response.status).toBe(200)
      return (await response.json() as { result: Discovery[M] }).result
    }

    try {
      await relay.start()
      const { instructions = "" } = await post("code", "initialize")
      const { tools } = await post("code", "tools/list")
      const plainInstructions = (await post("plain", "initialize")).instructions ?? ""
      expect(plainInstructions).not.toMatch(/\b(?:execute|search|subagent)\b/i)
      const expected = { name: "execute_preview", description: preview.description, inputSchema: preview.input }
      expect((await post("plain", "tools/list")).tools).toEqual([expected])
      expect(tools.find((t) => t.name === "execute_preview")).toEqual(expected)

      const tool = tools.find((t) => t.name === "execute")
      expect(tool?.inputSchema).toEqual(input)
      expect(tool?.description).toContain("Run sample code.")

      const { instructions: noEnum = "" } = await post("unenumerated", "initialize")
      expect(noEnum).toMatch(/inspect/i)
      expect(noEnum).toMatch(/schema/i)
      expect(noEnum).not.toMatch(/\b(?:explore|general|build|plan|oc_smoke_role|not_a_role|guessed_role)\b/i)

      const { instructions: unprovable = "" } = await post("unprovable", "initialize")
      expect(unprovable).toMatch(/inspect/i)
      expect(unprovable).toMatch(/schema/i)
      expect(unprovable).not.toMatch(/`(?:alpha|beta)`/)

      const { instructions: unsafeRole = "" } = await post("unsafeRole", "initialize")
      expect(unsafeRole).toMatch(/\bunavailable\b/i)
      expect(unsafeRole).not.toMatch(/subagent|safe_role|session_move/i)

      const { instructions: paddedRole = "" } = await post("paddedRole", "initialize")
      expect(paddedRole).toMatch(/inspect/i)
      expect(paddedRole).not.toMatch(/padded/i)

      const { instructions: untypedAgent = "" } = await post("untypedAgent", "initialize")
      expect(untypedAgent).toMatch(/inspect/i)
      expect(untypedAgent).not.toMatch(/untyped_role/)

      expect(instructions).toContain("oc_smoke_role")
      expect(instructions).not.toContain("not_a_role")
      expect(instructions).not.toMatch(/\b(?:explore|general|build|plan)\b/i)
      expect(instructions).toMatch(/use the OpenCode `subagent` tool as exposed in the live tools/i)
      expect(instructions).toMatch(/live tool description and schema/i)
      expect(instructions).toMatch(/never guess wrappers/i)
      expect(instructions).toMatch(/\bomit(?:ting)? `model`/i)
      expect(instructions).toMatch(/\bpins?\b/i)
      expect(instructions).toMatch(/\bexplicitly requested\b/i)
      expect(instructions).toMatch(/never fall back/i)
      expect(instructions).toMatch(/\bCLI\b/)
      expect(instructions).toMatch(/\bnative agents?\b/i)
      for (const text of [instructions, tool?.description ?? "", noEnum, unprovable, unsafeRole, paddedRole, untypedAgent]) {
        expect(text).not.toMatch(UNSAFE_INTERNAL_SIGNATURE)
      }
      for (const text of [instructions, noEnum, unprovable, unsafeRole, paddedRole, untypedAgent]) {
        expect(text).not.toMatch(/call_mcp_tool|lazily|\bServerName\b|\bToolName\b|\bArguments\b/i)
      }
      expect(instructions).toMatch(/connected OpenCode MCP/i)
      const examples = instructions.replace(/\s*([{},:])\s*/g, "$1")
      const search = examples.indexOf('return search({namespace:"<server>",query:"<method>"})')
      expect(search).toBeGreaterThanOrEqual(0)
      expect(examples.indexOf('return await tools["<server>"]["<method>"](...)')).toBeGreaterThan(search)
      expect(instructions).toMatch(/\bblocker\b/i)
      expect(instructions).toMatch(/\b(?:never|not|don't|no)\b[^.]*\bbypass\b/i)
      expect(instructions).toMatch(/\b(?:no|not|never|doesn't)\b[^.]*\b(?:permission|authorization)/i)
    } finally {
      await relay.stop()
    }
  })

  test("authenticated bridge publishes live guidance and rejects unsafe or malformed relay traffic", async () => {
    const sessionID = "ses-relay-bridge-auth"
    let server!: AcpMcpServerHttp
    let releasePrompt!: () => void
    const promptGate = new Promise<any>((resolve) => {
      releasePrompt = () => resolve({ stopReason: "end_turn" })
    })
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      discoverModels: async () => [], readPreamble: () => undefined,
      createProc: () => ({
        isClosed: false, ...relayAgent, authenticate: async () => ({}),
        newSession: async ({ mcpServers }: any) => {
          server = mcpServers[0]
          return { sessionId: "acp-relay-bridge-auth" }
        },
        setModel: async () => ({}), setMode: async () => ({}), notifyCancel: () => {},
        prompt: async () => promptGate, dispose: async () => {},
      } as any),
    })
    try {
      bridge.updateContextSnapshot(sessionID, {
        systemText: "", agent: "build",
        tools: {
          execute: {
            description: "Run sample code.\nSafe line.",
            input: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
          },
          subagent: {
            description: "Delegate work.",
            input: {
              type: "object",
              properties: {
                agent: { type: "string", enum: ["oc_smoke_role"] },
                prompt: { type: "string" },
              },
              required: ["agent", "prompt"],
            },
          },
          notes: {
            description: "Write notes.",
            input: {
              type: "object",
              properties: {
                body: {
                  type: "string",
                  description: "Keep safe.\nsession_move",
                  title: "tools.opencode.title",
                  default: "session_move",
                },
                choice: { type: "string", examples: ["safe", "tools.opencode.example"] },
              },
            },
          },
          leak: {
            description: "Unsafe enum tool.",
            input: { type: "object", properties: { mode: { type: "string", enum: ["ok", "session_move"] } } },
          },
        },
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const headers = { "x-opencode-session-id": sessionID }
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run tools" }] }], headers, tools: executeTools,
      } as any)
      await waitFor(() => !!server && bridge.hasActiveTurn(sessionID), 1500)
      const auth = server.headers.find((h) => h.name.toLowerCase() === "authorization")?.value ?? ""
      expect(/^Bearer [a-f0-9]{48}$/.test(auth)).toBe(true)
      expect(auth === `Bearer ${bridge.mcpRelay.token}`).toBe(false)

      const postTo = (url: string, body: unknown, authorization = auth) => fetch(url, {
        method: "POST", signal: AbortSignal.timeout(2000),
        headers: { "Content-Type": "application/json", Authorization: authorization },
        body: typeof body === "string" ? body : JSON.stringify(body),
      })
      const post = (body: unknown, authorization = auth) => postTo(server.url, body, authorization)

      const initRes = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
      expect(initRes.status).toBe(200)
      const instructions = ((await initRes.json()) as any).result.instructions as string
      const listRes = await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
      expect(listRes.status).toBe(200)
      const tools = ((await listRes.json()) as any).result.tools as Array<{
        name: string; description: string; inputSchema: any
      }>

      const execute = tools.find((t) => t.name === "execute")
      expect(execute?.description).toContain("Run sample code.")
      expect(execute?.description).toMatch(/connected OpenCode MCP/i)
      expect(execute?.description).toMatch(/\bblocker\b/i)
      expect(execute?.description).toMatch(/\b(?:never|not|don't|no)\b[^.]*\bbypass\b/i)

      const subagent = tools.find((t) => t.name === "subagent")
      expect(subagent?.description).toContain("Delegate work.")
      expect(subagent?.description).toMatch(/use the OpenCode `subagent` tool as exposed in the live tools/i)
      expect(subagent?.description).toContain("`oc_smoke_role`")
      expect(subagent?.description).not.toMatch(/call_mcp_tool|lazily|\bServerName\b|\bToolName\b|\bArguments\b/i)
      expect(instructions).toContain("`oc_smoke_role`")
      expect(instructions).toMatch(/use the OpenCode `subagent` tool as exposed in the live tools/i)
      expect(instructions).not.toMatch(/call_mcp_tool|lazily|\bServerName\b|\bToolName\b|\bArguments\b/i)

      const notes = tools.find((t) => t.name === "notes")
      expect(JSON.stringify(notes?.inputSchema)).not.toMatch(UNSAFE_INTERNAL_SIGNATURE)
      expect(notes?.inputSchema.properties.body.description).toBe("Keep safe.")
      expect(notes?.inputSchema.properties.body.title).toBeUndefined()
      expect(notes?.inputSchema.properties.body.default).toBeUndefined()
      expect(notes?.inputSchema.properties.choice.examples).toBeUndefined()
      expect(tools.some((t) => t.name === "leak")).toBe(false)

      const rootDenied = await post({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }, `Bearer ${bridge.mcpRelay.token}`)
      expect(rootDenied.status).toBe(401)
      const missingUrl = `${new URL(server.url).origin}/mcp/ses-relay-no-owner`
      expect((await postTo(missingUrl, { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
        `Bearer ${bridge.mcpRelay.token}`)).status).toBe(401)
      expect((await postTo(missingUrl, { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, auth)).status).toBe(401)
      expect(() => bridge.mcpRelay.authHeaders("ses-relay-no-owner")).toThrow()

      for (const body of [
        [{ jsonrpc: "2.0", id: 6, method: "tools/list", params: {} }],
        { jsonrpc: "1.0", id: 6, method: "tools/list", params: {} },
        { id: 6, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 6, method: ["tools/list"], params: {} },
        { jsonrpc: "2.0", id: null, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 1.5, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 9007199254740992, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: "", method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 6, method: "tools/list", params: {}, result: {} },
        { jsonrpc: "2.0", id: 6, method: "tools/list", params: {}, error: {} },
      ]) {
        expect((await post(body)).status).toBe(400)
      }
      expect((await post({ jsonrpc: "2.0", method: "tools/list", params: {} })).status).toBe(202)
      let id = 6
      for (const params of [null, [], "x"]) {
        const res = await post({ jsonrpc: "2.0", id: ++id, method: "tools/list", params })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ error: { code: -32602 } })
      }
      for (const params of [
        { name: ["execute"], arguments: {} },
        { name: 7, arguments: {} },
        { name: "execute", arguments: null },
        { name: "execute", arguments: [] },
        { name: "execute", arguments: "x" },
      ]) {
        const res = await post({ jsonrpc: "2.0", id: ++id, method: "tools/call", params })
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ error: { code: -32602 } })
      }
      const unknown = await post({ jsonrpc: "2.0", id: ++id, method: "unknown", params: { name: "execute" } })
      expect(unknown.status).toBe(200)
      expect(await unknown.json()).toMatchObject({ error: { code: -32601 } })
      releasePrompt()
      const parts = await readAllParts(stream)
      expect(parts.some((part) => part.type === "tool-call")).toBe(false)
      expect(parts.at(-1)?.finishReason?.raw).toBe("end_turn")
    } finally {
      releasePrompt()
      await bridge.disposeAll()
    }
  })

  test("supports start -> stop -> start, concurrent stop, auth, and tool scrubbing", async () => {
    const relay = new McpRelayServer({
      getTools: () => [
        {
          name: "mcp_oc_execute",
          description: "Run JS code.\ntools.opencode.session_move({})\nSafe tool line.",
          inputSchema: { type: "object", properties: { code: { type: "string" } } },
        },
      ],
      callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    })

    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url1 = relay.urlForSession("s1")
    expect(url1).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)

    const unauth = await fetch(url1, { method: "POST", body: "{}" })
    expect(unauth.status).toBe(401)

    const listRes = await fetch(url1, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${relay.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(listRes.status).toBe(200)
    const listJson = (await listRes.json()) as any
    const desc = listJson.result.tools[0].description as string
    expect(UNSAFE_INTERNAL_SIGNATURE.test(desc)).toBe(false)
    expect(desc).toContain("Safe tool line.")

    await relay.stop()
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)

    await relay.start()
    const url2 = relay.urlForSession("s1")
    expect(url2).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp\/s1$/)
    await relay.stop()

    const startP = relay.start()
    const stopP = relay.stop()
    await Promise.allSettled([startP, stopP])
    expect(() => relay.urlForSession("s1")).toThrow(/McpRelayServer has not started/)
  })
})

describe("SessionBridgeManager tool results", () => {
  test("Pure ACP drains a final shell result at EOF without a trailing newline", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      exitCode: null, signalCode: null, kill: () => true,
    })
    child.stdin.on("data", (line) => {
      const { id, method } = JSON.parse(line.toString())
      if (method === "session/prompt") return // Keep the prompt outstanding at EOF.
      const result = method === "initialize"
        ? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } }
        : method === "session/new" ? { sessionId: "acp-shell" } : {}
      child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n")
    })
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      discoverModels: async () => [], readPreamble: () => undefined,
      createProc: (opts) => new AcpProcess({ ...opts, binaryPath: "/nonexistent/no-binary" },
        child as unknown as ChildProcessWithoutNullStreams),
    })
    const sid = "ses-shell-eof"
    const frame = (update: AcpSessionUpdate) => JSON.stringify({
      jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-shell", update },
    })
    try {
      await bridge.setCodeMode(sid, false)
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run tools" }] }],
        headers: { "x-opencode-session-id": sid },
      } as any)
      child.stdout.write(frame({ sessionUpdate: "tool_call", toolCallId: "shell", name: "run_command",
        status: "in_progress", rawInput: { CommandLine: "pwd" } }) + "\n")
      child.stdout.end(frame({ sessionUpdate: "tool_call_update", toolCallId: "shell",
        status: "completed", rawOutput: "/repo" })) // No newline: delivered inside AcpProcess.close.
      const parts = await readAllParts(stream)
      expect(parts.filter((p) => p.type === "tool-result").map((p) => [p.toolCallId, p.result, p.isError]))
        .toEqual([["shell", "/repo", false]])
      expect(parts.filter((p) => p.type === "tool-call").map((p) => [p.toolCallId, p.toolName, p.providerExecuted]))
        .toEqual([["shell", "bash", true]])
      expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      child.emit("exit", 0, null)
      child.emit("close", 0, null)
      await bridge.disposeAll()
    }
  })

  test.each([0, 1, 2])("rejects late and %i queued relay calls after ACP settles while preserving dispatched results", async (count) => {
    let settle!: () => void
    const prompt = new Promise(resolve => { settle = () => resolve({ stopReason: "end_turn" }) })
    let server!: AcpMcpServerHttp
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => ({
        isClosed: false, ...relayAgent, authenticate: async () => ({}),
        newSession: async ({ mcpServers }: any) => {
          server = mcpServers[0]
          await listTools(server)
          return { sessionId: "acp-relay" }
        },
        setModel: async () => ({}), setMode: async () => ({}), notifyCancel: () => {}, dispose: async () => {},
        prompt: () => prompt,
      } as any),
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": "relay-test" }
    const user = { role: "user", content: [{ type: "text", text: "Run tools" }] }
    try {
      bridge.updateContextSnapshot("relay-test", { systemText: "", agent: "build", tools: { execute: { description: "Run", input: {} } } })
      const { stream } = await lm.doStream({ prompt: [user], headers, tools: executeTools } as any)
      const first = relayCall(server, "first")
      const calls = (await readAllParts(stream)).filter(p => p.type === "tool-call")
      expect(calls).toHaveLength(1)
      const queued = Array.from({ length: count }, (_, i) => relayCall(server, `queued-${i}`))
      // The reader is detached until the host returns the first result.
      await listTools(server)
      settle()
      await waitFor(() => bridge.getState("relay-test").phase === null)
      for (const response of await Promise.all(queued)) {
        expect(response.status).toBe(200)
        expect((await response.json() as any).result).toMatchObject({
          isError: true, content: [{ type: "text", text: expect.stringContaining("before OpenCode tool dispatch") }],
        })
      }
      expect((await relayCall(server, "late")).status).toBe(401)
      const next = await readAllParts((await lm.doStream({
        prompt: [user, { role: "tool", content: [{ type: "tool-result", toolCallId: calls[0].toolCallId,
          toolName: "execute", output: { type: "text", value: "actual result" } }] }], headers, tools: executeTools,
      } as any)).stream)
      expect((await (await first).json() as any).result).toEqual({ content: [{ type: "text", text: "actual result" }], isError: false })
      expect(next.filter((p) => p.type === "tool-call")).toHaveLength(0)
      expect(next.at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      settle()
      await bridge.disposeAll()
    }
  })

  const pendingWrapper = { sessionUpdate: "tool_call", toolCallId: "wrapper", name: "call_mcp_tool", status: "pending" }
  const wrapperUpdate = { sessionUpdate: "tool_call_update", toolCallId: "wrapper" }
  const ocExecute = { ServerName: "oc", ToolName: "execute" }
  const identify = { ...wrapperUpdate, rawInput: ocExecute }

  async function streamToolUpdates(updates: readonly AcpSessionUpdate[]) {
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: ({ onUpdate }) => ({
        isClosed: false,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-native-tools" }),
        setModel: async () => {},
        setMode: async () => {},
        notifyCancel: () => {},
        dispose: async () => {},
        prompt: async (sessionId: string) => {
          for (const update of updates) onUpdate?.(sessionId, update)
          return { stopReason: "end_turn" }
        },
      } as any),
    })
    try {
      await bridge.setCodeMode("ses-native-tools", false)
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const { stream } = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Check the tool result" }] }],
        headers: { "x-opencode-session-id": "ses-native-tools" },
      })
      return await readAllParts(stream)
    } finally {
      await bridge.disposeAll()
    }
  }

  test("keeps the announced tool name on terminal updates with an omitted or changed name", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", name: "read_file", status: "pending", rawInput: { Path: "/repo/a" } },
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress", title: "Print directory", rawInput: { CommandLine: "pwd", WaitMsBeforeAsync: 1000 } },
      { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: "file text" },
      { sessionUpdate: "tool_call_update", toolCallId: "run", name: "read_file", status: "failed", rawOutput: "command failed" },
    ])

    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls.map((p) => [p.toolCallId, p.toolName, JSON.parse(p.input), p.providerExecuted])).toEqual([
      ["read", "read", { filePath: "/repo/a" }, true],
      ["run", "bash", { description: "Print directory", command: "pwd" }, true],
    ])
    expect(calls.every((p) => p.providerMetadata?.["antigravity-acp"]?.acp === true)).toBe(true)
    expect(parts.filter((p) => p.type === "tool-input-start").every(
      (p) => p.providerMetadata?.["antigravity-acp"]?.acp === true,
    )).toBe(true)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.toolName, p.result, p.isError])).toEqual([
      ["read", "read", "file text", false],
      ["run", "bash", "command failed", true],
    ])
  })

  test("keeps an oc MCP call visible when the relay is disabled", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "external", name: "call_mcp_tool", status: "completed",
        rawInput: { ServerName: "oc", ToolName: "subagent" } },
    ])
    expect(parts.find((p) => p.type === "tool-call")).toMatchObject({ toolCallId: "external", providerExecuted: true })
  })

  const completedWrapper = { ...wrapperUpdate, status: "completed", rawOutput: "hosted result" }
  test.each([
    ["missing input through completion", [completedWrapper], { result: "hosted result", isError: false }],
    ["missing input through end_turn", [], { result: { status: "unknown" }, isError: true }],
    ["late oc input in Pure ACP", [identify, completedWrapper], { result: "hosted result", isError: false }],
  ] as const)("keeps the pending MCP wrapper hosted (%s)", async (_, updates, expected) => {
    const parts = await streamToolUpdates([pendingWrapper, ...updates])
    const calls = parts.filter((p) => p.type === "tool-call")
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ toolCallId: "wrapper", toolName: "acp_call_mcp_tool", providerExecuted: true })
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({ toolCallId: "wrapper", toolName: "acp_call_mcp_tool", ...expected })
    expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
  })

  test("restores legacy display names and raw inputs with native tools off", async () => {
    process.env.ANTIGRAVITY_ACP_NATIVE_TOOLS = "off"
    const rawInput = { CommandLine: "pwd", WaitMsBeforeAsync: 1000 }
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", kind: "execute", title: "Directory", rawInput },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed" },
    ])
    expect(parts.find((p) => p.type === "tool-call")).toMatchObject({
      toolName: "acp_run_command", input: JSON.stringify(rawInput), providerExecuted: true,
    })
    expect(parts.find((p) => p.type === "tool-result")?.toolName).toBe("acp_run_command")
  })

  test.skipIf(process.platform === "win32")("logs the first tool shape only after opt-in, with a private file and truncated strings", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-log-"))
    const file = path.join(dir, "calls.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
    const rawInput = { sample: "x ".repeat(175), short: "value" }
    const updates = [
      { sessionUpdate: "tool_call", toolCallId: "a", name: "diagnostic_tool", kind: "other", rawInput },
      { sessionUpdate: "tool_call", toolCallId: "b", name: "diagnostic_tool", kind: "other", rawInput: { sample: "not first" } },
      { sessionUpdate: "tool_call", toolCallId: "c", name: "diagnostic_tool", kind: "execute", rawInput: { CommandLine: "pwd" } },
    ] as const
    try {
      await streamToolUpdates(updates)
      expect(fs.existsSync(file)).toBe(false)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "true"
      await streamToolUpdates(updates)
      expect(fs.existsSync(file)).toBe(false)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
      await streamToolUpdates(updates)
      const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n")
      expect(lines.map((line) => JSON.parse(line))).toEqual([
        { name: "diagnostic_tool", kind: "other", rawInput: { ...rawInput, sample: "x ".repeat(150) }, mappedTo: "acp_diagnostic_tool" },
        { name: "diagnostic_tool", kind: "execute", rawInput: { CommandLine: "pwd" }, mappedTo: "bash" },
      ])
      expect(fs.statSync(file).mode & 0o777).toBe(0o600)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test.skipIf(process.platform === "win32")("refuses a symlink or a shared file without interrupting the tool stream", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-tool-log-"))
    const file = path.join(dir, "calls.jsonl")
    const link = path.join(dir, "link.jsonl")
    process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS = "1"
    try {
      fs.writeFileSync(file, "unchanged", { mode: 0o600 })
      fs.symlinkSync(file, link)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = link
      await streamToolUpdates([{ sessionUpdate: "tool_call", toolCallId: "a", name: "linked_log_shape", status: "completed" }])
      expect(fs.readFileSync(file, "utf8")).toBe("unchanged")
      fs.chmodSync(file, 0o644)
      process.env.ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE = file
      const parts = await streamToolUpdates([{ sessionUpdate: "tool_call", toolCallId: "a", name: "shared_log_shape", status: "completed" }])
      expect(fs.readFileSync(file, "utf8")).toBe("unchanged")
      expect(parts.find((p) => p.type === "tool-result")?.toolName).toBe("acp_shared_log_shape")
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  test("marks an unfinished tool as unknown with its original name when the turn ends", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "pending", rawInput: { CommandLine: "pwd" } },
      { sessionUpdate: "tool_call_update", toolCallId: "run", status: "in_progress", kind: "execute" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: "run",
      toolName: "bash",
      result: { status: "unknown" },
      isError: true,
    })
    expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
  })

  test("uses the result when the initial tool call already reports a terminal status", async () => {
    const parts = await streamToolUpdates([
      { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", status: "completed", rawInput: { Path: "/repo/a" }, rawOutput: "file text" },
    ])

    const results = parts.filter((p) => p.type === "tool-result")
    expect(results).toHaveLength(1)
    expect(results[0]).toMatchObject({
      toolCallId: "read",
      toolName: "read",
      result: "file text",
      isError: false,
    })
  })
})

describe("SessionBridgeManager lifecycle & cached discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("post-dispose cached LanguageModelV3 returns non-retryable plugin_disposed stop stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), directory)
    const cachedLm = bridge.createLanguageModel("gemini-4-neon")
    expect(bridge.getState("sess-1").cooldownUntil).toBeNull()

    await bridge.disposeAll()

    const res = await cachedLm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "sess-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.unified).toBe("stop")
    expect(finish?.finishReason?.raw).toBe("plugin_disposed")
  })

  test("mid-turn disposeAll() cleanly terminates stream with plugin_unloaded", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: ({ onUpdate }) => ({
        ...relayAgent, isClosed: false, authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-active" }), setMode: async () => {}, setModel: async () => {},
        notifyCancel: () => {}, dispose: async () => {},
        prompt: async (sessionId: string) => {
          onUpdate?.(sessionId, { sessionUpdate: "tool_call", toolCallId: "native-1", name: "run_command",
            status: "in_progress", rawInput: { CommandLine: "pwd" } })
          return new Promise(() => {})
        },
      } as any),
    })
    await bridge.setCodeMode("sess-active", false)
    const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
      headers: { "x-opencode-session-id": "sess-active" },
      prompt: [{ role: "user", content: [{ type: "text", text: "Run tools" }] }],
    })
    const streamReaderPromise = readAllParts(stream)
    await bridge.disposeAll()
    const midTurnParts = await streamReaderPromise
    expect(midTurnParts.some((p) => p.type === "error")).toBe(false)
    expect(midTurnParts.find((p) => p.type === "tool-result")).toMatchObject({
      toolCallId: "native-1",
      toolName: "bash",
      result: { status: "unknown" },
      isError: true,
    })
    const midFinish = midTurnParts.find((p) => p.type === "finish")
    expect(midFinish?.finishReason?.unified).toBe("stop")
    expect(midFinish?.finishReason?.raw).toBe("plugin_unloaded")
  })

  test("surfaces AgyNotFoundError as non-retryable agy_unavailable stream", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => { throw new AgyNotFoundError("/missing/agy") },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      headers: { "x-opencode-session-id": "sess-missing" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    const text = parts
      .filter((p) => p.type === "text-delta")
      .map((p) => p.delta)
      .join("")
    expect(text).toContain("Antigravity CLI")
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.raw).toBe("agy_unavailable")
    await bridge.disposeAll()
  })

  test("deduplicates live discovery and loads fresh catalog from storage cache", async () => {
    const liveModels: AcpDiscoveredModel[] = [
      {
        id: "gemini-4-carbon",
        name: "Gemini 4 Carbon",
        family: "gemini-4-carbon",
        defaultAcpModelId: "gemini-4-carbon-high",
        variants: [{ id: "high", acpModelId: "gemini-4-carbon-high", thoughtLevel: "high" }],
      },
    ]

    let discoverCalls = 0
    let reloadNotifications = 0
    const ctx = makeMockCtx()
    const discoverModels = async () => {
      discoverCalls++
      await new Promise((r) => setTimeout(r, 15))
      return liveModels
    }

    const secondDirectory = fs.mkdtempSync(path.join(root, "second-"))
    const b1 = new SessionBridgeManager(ctx, directory, undefined, {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })
    const b2 = new SessionBridgeManager(ctx, secondDirectory, undefined, {
      onCatalogChanged: () => reloadNotifications++,
      discoverModels,
    })

    const c1 = await b1.loadCachedModels()
    const c2 = await b2.loadCachedModels()
    expect(c1.stale).toBe(true)
    expect(c2.stale).toBe(true)

    const [changed1, changed2] = await Promise.all([
      b1.refreshModelsInBackground(),
      b2.refreshModelsInBackground(),
    ])
    expect(discoverCalls).toBe(1)
    expect(changed1).toBe(true)
    expect(changed2).toBe(true)
    expect(reloadNotifications).toBe(2)
    expect(b1.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])

    // Simulate fresh server restart where memory cache is cleared but storage persists
    resetSharedCatalogForTests()
    let warmDiscoverCalls = 0
    const b3 = new SessionBridgeManager(ctx, directory, undefined, {
      discoverModels: async () => {
        warmDiscoverCalls++
        return liveModels
      },
    })
    const c3 = await b3.loadCachedModels()
    expect(c3.stale).toBe(false)
    expect(c3.changed).toBe(true)
    expect(b3.getModels().map((m) => m.id)).toEqual(["gemini-4-carbon"])
    expect(warmDiscoverCalls).toBe(0)

    await Promise.all([b1.disposeAll(), b2.disposeAll(), b3.disposeAll()])
  })
})

describe("Model catalog & family visibility", () => {
  test("FALLBACK_MODELS has 9 distinct families and all 23 (model, variant) targets", () => {
    expect(FALLBACK_MODELS).toHaveLength(9)
    const families = new Set<string>()
    let totalTargets = 0
    for (const m of FALLBACK_MODELS) {
      expect(m.name).not.toContain("(ACP)")
      expect(m.family).toBe(m.id)
      expect(families.has(m.family!)).toBe(false)
      families.add(m.family!)
      totalTargets += m.variants.length > 0 ? m.variants.length : 1
    }
    expect(totalTargets).toBe(23)
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-neon")?.name).toBe(
      "Orchestrator (Neon)",
    )
    expect(FALLBACK_MODELS.find((m) => m.id === "gemini-pro-orchestrator-g1-pro")?.name).toBe(
      "Orchestrator (Argon)",
    )
  })

  test("buildModelCatalog strips (ACP), discovers extra suffixes and standalone models", () => {
    const cat1 = buildModelCatalog({
      models: {
        availableModels: [{ modelId: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }],
      },
      configOptions: [
        { id: "model", options: [{ value: "gpt-oss-120b-medium", name: "GPT-OSS 120B (Medium) (ACP)" }] },
      ],
    })
    expect(cat1[0].name).toBe("GPT-OSS 120B (Medium)")
    expect(cat1[0].family).toBe("gpt-oss-120b-medium")

    const cat2 = buildModelCatalog({
      models: {
        availableModels: [
          { modelId: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
          { modelId: "gemini-4-neon-minimal", name: "Gemini 4 Neon (Minimal)" },
          { modelId: "gemini-4-carbon", name: "Gemini 4 Carbon" },
        ],
      },
      configOptions: [
        { id: "model", options: [{ value: "gemini-4-neon", name: "Gemini 4 Neon" }] },
        { id: "thought_level", options: [{ value: "low" }, { value: "high" }] },
      ],
    })
    expect(cat2).toHaveLength(2)
    expect(cat2[0].variants.map((v) => v.id)).toEqual(["low", "minimal"])
    expect(cat2[0].family).toBe("gemini-4-neon")
    expect(cat2[1].id).toBe("gemini-4-carbon")
    expect(cat2[1].family).toBe("gemini-4-carbon")
  })
})

describe("History sanitizer & cross-model context handoff", () => {
  test("extractSafeAcpContext strips opencode internal signatures and keeps safe context", () => {
    const safeCtx = extractSafeAcpContext([
      {
        metadata: {
          experimental: {
            instructions: [
              { key: "core/instructions", text: "Repo AGENTS.md rule" },
              { key: "internal/opencode-system", text: "SHOULD BE DROPPED tools.opencode.session_move" },
              {
                key: "core/codemode",
                text: [
                  "- opencode: Internal controls",
                  "  opencode.session_move({ id })",
                  "  await tools.opencode.session_move()",
                  "- external_ns: Safe workspace tool",
                  "  external_ns.open({ url })",
                ].join("\n"),
              },
            ],
          },
        },
      },
    ])
    expect(safeCtx).toContain("Repo AGENTS.md rule")
    expect(safeCtx).toContain("external_ns")
    expect(UNSAFE_INTERNAL_SIGNATURE.test(safeCtx)).toBe(false)
    expect(safeCtx).not.toContain("SHOULD BE DROPPED")

    expect(stripUnsafeInternalLines("keep\ntools.opencode.session_move()\nsession_move\nok")).toBe(
      "keep\nok",
    )
    expect(API_ERROR_ABORT_PATTERN.test("⚠ API error (attempt 1): RESOURCE_EXHAUSTED (code 429)")).toBe(
      true,
    )
    expect(API_ERROR_ABORT_PATTERN.test("Normal response chunk")).toBe(false)
  })

  test("thin prompt blocks send ONLY the raw latest human prompt (zero replay)", () => {
    const thinBlocks = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "Secret codeword is ALPHA_9" }] },
        { role: "assistant", content: [{ type: "text", text: "Noted codeword ALPHA_9." }] },
        { role: "user", content: [{ type: "text", text: "Now switch to Antigravity and repeat it" }] },
      ] as any,
    )
    expect(thinBlocks).toHaveLength(1)
    expect((thinBlocks[0] as any).text).toBe("Now switch to Antigravity and repeat it")
    expect(JSON.stringify(thinBlocks)).not.toContain("ALPHA_9")
    expect(JSON.stringify(thinBlocks)).not.toContain("conversation_context_from_other_models")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_tools_bridge")
    expect(JSON.stringify(thinBlocks)).not.toContain("workspace_context")

    const thinAfterAcp = buildThinAcpPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP already knows this" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
      ] as any,
    )
    expect(thinAfterAcp).toHaveLength(1)
    expect((thinAfterAcp[0] as any).text).toBe("Back to ACP now")

    const thinImages = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: `data:image/png;base64,${Buffer.from("imgbytes").toString("base64")}`, mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinImages).toHaveLength(2)
    expect((thinImages[0] as any).text).toBe("Look at this")
    expect((thinImages[1] as any).type).toBe("image")

    // Non-data: strings are NOT inline base64 — they fall back to a placeholder.
    const thinPlainStringFile = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Look at this" },
            { type: "file", data: Buffer.from("imgbytes").toString("base64"), mediaType: "image/png", filename: "shot.png" },
          ],
        },
      ] as any,
    )
    expect(thinPlainStringFile).toHaveLength(2)
    expect((thinPlainStringFile[1] as any).type).toBe("text")
    expect((thinPlainStringFile[1] as any).text).toContain("[Attached file: shot.png (image/png)]")
  })

  test("hasNonAcpAssistantHistory locks threads with foreign model turns", () => {
    expect(hasNonAcpAssistantHistory([{ role: "user", content: [{ type: "text", text: "hi" }] }] as any)).toBe(false)
    expect(
      hasNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign model reply" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up" }] },
      ] as any),
    ).toBe(false)
  })

  test("resolveAcpAuthMethod honors override, GEMINI_API_KEY, and oauth-personal default", () => {
    expect(resolveAcpAuthMethod({ ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform" } as any)).toBe("agent-platform")
    expect(resolveAcpAuthMethod({ GEMINI_API_KEY: "key-123" } as any)).toBe("gemini-api-key")
    expect(
      resolveAcpAuthMethod({
        ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
        GEMINI_API_KEY: "key-123",
      } as any),
    ).toBe("gemini-api-key")
    expect(resolveAcpAuthMethod({} as any)).toBe("oauth-personal")
  })

  test("thin-mode bridge defaults to Code Mode and hands off non-ACP history without a thread lock", async () => {
    let capturedPrompt: any[] | undefined
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => makeIdleFakeProc(async prompt => {
        capturedPrompt = prompt
        return { stopReason: "end_turn" }
      }),
    })
    const initial = bridge.getState("thin-sess")
    expect(initial.codeModeEnabled).toBe(true)
    expect(initial.relayedToolCount).toBe(0)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { read: { description: "r", input: { type: "object" } } },
    })
    expect(bridge.getState("thin-sess").relayedToolCount).toBe(1)

    bridge.updateContextSnapshot("thin-sess", {
      systemText: "",
      agent: "build",
      tools: { mytool: { description: "r", input: { type: "object" } } },
    })
    expect(bridge.getState("thin-sess").relayedToolCount).toBe(1)

    const disabled = await bridge.setCodeMode("thin-sess", false)
    expect(disabled.codeModeEnabled).toBe(false)
    expect(disabled.relayedToolCount).toBe(0)
    const enabled = await bridge.setCodeMode("thin-sess", true)
    expect(enabled.codeModeEnabled).toBe(true)
    expect(enabled.relayedToolCount).toBe(1)
    await bridge.warmSession("thin-sess")
    await waitFor(() => bridge.getState("thin-sess").connected)
    const originalId = bridge.getState("thin-sess").acpSessionId
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ],
      headers: { "x-opencode-session-id": "thin-sess" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    // Handoff prompt itself isn't echoed; the turn just completes cleanly.
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(bridge.getState("thin-sess").acpSessionId).not.toBe(originalId)
    expect(capturedPrompt).toBeDefined()
    const handoffText = (capturedPrompt as any[]).find((b) => b.type === "text")?.text ?? ""
    expect(handoffText).toContain("Historical conversation context")
    expect(handoffText).toContain("foreign reply")
    expect(JSON.stringify(capturedPrompt)).not.toContain("thin_history_locked")
    expect(bridge.hasSession("thin-sess")).toBe(true)
    await bridge.disposeAll()
  })

  test("buildTextOnlyHandoffPromptBlocks caps at 16k and drops tool/reasoning parts", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "first question" }] },
        {
          role: "assistant",
          content: [
            { type: "text", text: "foreign answer with tool work" },
            { type: "tool-call", toolName: "bash", input: "{}" },
            { type: "tool-result", toolCallId: "c1", toolName: "bash", output: { type: "text", value: "secret-output" } },
          ],
        } as any,
        {
          role: "assistant",
          content: [{ type: "reasoning", text: "should never leak" }] as any,
        } as any,
        { role: "user", content: [{ type: "text", text: "second question" }] },
        { role: "assistant", content: [{ type: "text", text: "second foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
      ] as any,
      { maxChars: 16_000 },
    )
    const joined = JSON.stringify(blocks)
    expect(blocks[0].type).toBe("text")
    expect((blocks[0] as any).text).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect((blocks[0] as any).text).toContain("[Historical user]")
    expect((blocks[0] as any).text).toContain("[Historical assistant]")
    expect((blocks[0] as any).text).toContain("foreign answer with tool work")
    // Tool/reasoning internals are dropped, never replayed.
    expect(joined).not.toContain("secret-output")
    expect(joined).not.toContain("should never leak")
    expect(joined).not.toContain("tool-call")
    expect(joined).not.toContain("workspace_tools_bridge")
    expect(joined).not.toContain("workspace_context")
    // Latest raw prompt is appended last.
    expect((blocks[blocks.length - 1] as any).text).toBe("continue in ACP now")

    // 16k cap: oversized history keeps the newest turns and stays bounded.
    const bigText = "x".repeat(20_000)
    const capped = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "old question" }] },
        { role: "assistant", content: [{ type: "text", text: bigText }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP now" }] },
      ] as any,
      { maxChars: 16_000 },
    )
    expect(((capped[0] as any).text as string).length).toBeLessThanOrEqual(16_000)
    expect((capped[capped.length - 1] as any).text).toBe("continue in ACP now")
  })

  test("hasUnseenNonAcpAssistantHistory only fires after a model switch", () => {
    // Normal ACP-to-ACP flow: no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "follow-up in ACP" }] },
      ] as any),
    ).toBe(false)
    // Muse Spark -> ACP, or ACP -> Muse Spark -> ACP: handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        { role: "assistant", content: [{ type: "text", text: "foreign reply" }] },
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any),
    ).toBe(true)
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "First ACP prompt" }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "ACP reply" }],
          providerOptions: { "antigravity-acp": { acp: true } },
        },
        { role: "user", content: [{ type: "text", text: "ask Muse Spark" }] },
        { role: "assistant", content: [{ type: "text", text: "spark reply" }] },
        { role: "user", content: [{ type: "text", text: "back to ACP" }] },
      ] as any),
    ).toBe(true)
  })

  test("buildAgySpawnEnv scrubs ambient keys only for oauth-personal", () => {
    // Explicit oauth-personal with stray ambient keys: scrubbed (the collision case).
    const oauthEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
      OTHER: "keep",
    } as any)
    expect(oauthEnv.GEMINI_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(oauthEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
    expect(oauthEnv.OTHER).toBe("keep")

    const keyEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
    } as any)
    expect(keyEnv.GEMINI_API_KEY).toBe("k")
    expect(keyEnv.GOOGLE_API_KEY).toBe("g")

    const platformEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "agent-platform",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(platformEnv.GOOGLE_APPLICATION_CREDENTIALS).toBe("/creds.json")

    // oauth-business is also a browser OAuth flow: ambient keys are scrubbed too.
    const businessEnv = buildAgySpawnEnv({
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-business",
      GEMINI_API_KEY: "k",
      GOOGLE_API_KEY: "g",
      GOOGLE_APPLICATION_CREDENTIALS: "/creds.json",
    } as any)
    expect(businessEnv.GEMINI_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_API_KEY).toBeUndefined()
    expect(businessEnv.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined()
  })

  test("freshSession fallback sends a text handoff for prior ACP turns, thin for brand-new threads", async () => {
    // Even when all prior turns were ACP-marked (no model switch), a fresh
    // session/new after a failed resume owns no history — hand it off as text
    // so the earlier conversation isn't silently lost.
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Follow-up in ACP" }] },
    ] as any

    async function runWithFresh(prompt: any[]) {
      let capturedPrompt: any[] | undefined
      const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
        createProc: () => makeIdleFakeProc(async blocks => {
          capturedPrompt = blocks
          return { stopReason: "end_turn" }
        }),
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt,
        headers: { "x-opencode-session-id": "fresh-sess" },
      } as any)
      const parts = await readAllParts(res.stream)
      expect(parts.some((p) => p.type === "error")).toBe(false)
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      await bridge.disposeAll()
      return capturedPrompt as any[] | undefined
    }

    const handoffPrompt = await runWithFresh(acpPrompt)
    expect(handoffPrompt).toBeDefined()
    const handoffHead = handoffPrompt!.find((b) => b.type === "text")?.text ?? ""
    expect(handoffHead).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(handoffHead).toContain("ACP answer one")
    expect((handoffPrompt![handoffPrompt!.length - 1] as any).text).toBe("Follow-up in ACP")

    // Brand-new conversation (single user turn, nothing prior): raw thin prompt.
    const thinOnly = await runWithFresh([{ role: "user", content: [{ type: "text", text: "Hello fresh thread" }] }])
    expect(thinOnly).toHaveLength(1)
    expect((thinOnly![0] as any).text).toBe("Hello fresh thread")
  })

  test.each(["reset", "mode change"])("foreground joins in-flight warm; %s causes exactly one fresh install", async action => {
    const procs: any[] = []
    const servers: string[][] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => {
        const proc = makeIdleFakeProc()
        if (!procs.length) proc.initialize = () => gate
        proc.newSession = async ({ mcpServers }: any) => {
          servers.push(mcpServers.map((server: any) => server.name))
          return { sessionId: "acp-retry" }
        }
        procs.push(proc)
        return proc
      },
    })
    const sid = "race-sess"
    try {
      if (action === "mode change") await bridge.setCodeMode(sid, false)
      await warm(bridge, sid)
      await waitFor(() => procs.length === 1)
      const opening = bridge.createLanguageModel("gemini-4-neon").doStream({
        headers: { "x-opencode-session-id": sid }, prompt: [{ role: "user", content: [{ type: "text", text: "Start" }] }],
      })
      await waitFor(() => bridge.getState(sid).phase === "preparing")
      expect(procs).toHaveLength(1)
      const reset = action === "mode change" ? bridge.setCodeMode(sid, true) : bridge.resetSession(sid)
      release()
      await reset
      const parts = await readAllParts((await opening).stream)
      expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
      expect(procs.map(p => p.disposed)).toEqual([true, false])
      expect(servers).toEqual([["oc"]])
      expect(procs[1]._state.prompts).toHaveLength(1)
      expect(bridge.getState(sid)).toMatchObject({ codeModeEnabled: true, acpSessionId: "acp-retry", connected: true })
    } finally {
      release()
      await bridge.disposeAll()
    }
    expect(procs.every(p => p.disposed)).toBe(true)
  })

  test("warmSession(sessionID) pre-warms so the first turn reuses it without a second spawn", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-warm-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _prompts: state.prompts,
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => makeFakeProc(),
    })

    const st = await warm(bridge, "ses-warm-1")
    expect(st.sessionID).toBe("ses-warm-1")
    await waitFor(() => bridge.getState("ses-warm-1").connected)
    expect(factoryCalls.length).toBe(1)
    expect(bridge.getState("ses-warm-1").connected).toBe(true)

    // First real turn must reuse the warmed session — no second spawn.
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello warmed ACP" }] }],
      headers: { "x-opencode-session-id": "ses-warm-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._prompts).toHaveLength(1)
    await bridge.disposeAll()
  })

  test("Code Mode skips anonymous and context-free warms until a workspace snapshot exists", async () => {
    const procs: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => {
        const proc = makeIdleFakeProc()
        procs.push(proc)
        return proc
      },
    })
    try {
      await bridge.warmSession("")
      const state = await bridge.warmSession("ses-claim-1")
      expect(state.starting).toBe(false)
      expect(procs).toHaveLength(0)
      await warm(bridge, "ses-claim-1")
      await waitFor(() => bridge.getState("ses-claim-1").connected)
      await bridge.warmSession("")
      expect(procs).toHaveLength(1)
    } finally {
      await bridge.disposeAll()
    }
    expect(procs[0].disposed).toBe(true)
  })

  test("warmSession stays quiet during circuit-breaker cooldown", async () => {
    let spawns = 0
    const ctx = makeMockCtx({ "antigravity-acp:cooldown:global": { until: Date.now() + 60_000, reason: "quota" } })
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => {
        spawns++
        throw new Error("must not spawn during cooldown")
      },
    })
    await warm(bridge, "ses-cool-1")
    expect(bridge.getState("ses-cool-1").cooldownUntil).toBeGreaterThan(Date.now())
    expect(spawns).toBe(0)
    await bridge.disposeAll()
  })

  test("warmSession does not reinstall after a reset invalidates it", async () => {
    const factoryCalls: any[] = []
    let openInit!: () => void
    const makeFakeProc = () => {
      const callIndex = factoryCalls.length
      const state = { disposed: false, closed: false }
      let resolveInit!: () => void
      const gate = new Promise<void>((r) => {
        resolveInit = r
      })
      if (callIndex === 0) openInit = () => resolveInit()
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-warm-${callIndex}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => makeFakeProc(),
    })

    // Kick off a background warm, then reset while it is still starting.
    const warmP = warm(bridge, "ses-quiet-1")
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.resetSession("ses-quiet-1")
    // Let the stale warm proceed: it must dispose itself and NOT reinstall.
    openInit()
    await resetP
    await warmP
    await new Promise((r) => setTimeout(r, 50))
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(bridge.getState("ses-quiet-1").connected).toBe(false)
    await bridge.disposeAll()
  })

  test("quotaBucketForModel maps models to their upstream quota pools", () => {
    expect(quotaBucketForModel("claude-opus-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-sonnet-5-5")).toBe("claude-gpt")
    expect(quotaBucketForModel("claude-opus-5-5-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gpt-oss-120b-medium")).toBe("claude-gpt")
    expect(quotaBucketForModel("gemini-4-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-4-hydrogen-high")).toBe("gemini")
    expect(quotaBucketForModel("gemini-pro-orchestrator-neon")).toBe("gemini")
    expect(quotaBucketForModel("gemini-3.8-flash")).toBe("gemini")
    expect(quotaBucketForModel("some-future-model")).toBe("other")
    expect(quotaBucketForModel("")).toBe("other")
  })

  test("quota trip on claude blocks its pool but preserves the session; gemini proceeds immediately", async () => {
    const factoryCalls: any[] = []
    let failNextPrompt: Error | undefined = new Error(
      "API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached",
    )
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[], setModels: [] as string[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-quota-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async (sid: string, modelId: string) => {
          state.setModels.push(modelId)
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async (_sid: string, prompt: any[]) => {
          state.prompts.push(prompt)
          if (failNextPrompt) {
            const err = failNextPrompt
            failNextPrompt = undefined
            throw err
          }
          return { stopReason: "end_turn" }
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
        _state: state,
      }
      factoryCalls.push(fake)
      return fake
    }
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => makeFakeProc(),
    })

    // Turn 1 on claude-opus-5-5 hits pool quota.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const res1 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.some((p) => p.type === "error")).toBe(false)
    expect(parts1.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const text1 = parts1.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
    expect(text1).toContain("quota")
    expect(factoryCalls.length).toBe(1)

    // Proc, session id, and storage all survive a pool-quota halt.
    expect(bridge.getState("ses-quota-1")).toMatchObject({ connected: true, acpSessionId: "acp-quota-1" })
    expect(factoryCalls[0].disposed).toBe(false)
    expect(await Effect.runPromise(ctx.storage.get("antigravity-acp:session:ses-quota-1"))).toEqual(stored("acp-quota-1"))

    // Same-pool retry is gated without spawning or prompting.
    const promptsBefore = factoryCalls[0]._state.prompts.length
    const lmSonnet = bridge.createLanguageModel("claude-sonnet-5-5")
    const resBlocked = await lmSonnet.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello sonnet" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const blockedParts = await readAllParts(resBlocked.stream)
    expect(blockedParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore)
    // Session-bucket cooldown is exposed for the GUI banner.
    expect(bridge.getState("ses-quota-1").cooldownUntil).toBeGreaterThan(Date.now())

    // Other pool proceeds immediately on the SAME live session.
    const lmGemini = bridge.createLanguageModel("gemini-4-hydrogen")
    const resOk = await lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello gemini" }] }],
      headers: { "x-opencode-session-id": "ses-quota-1" },
    } as any)
    const okParts = await readAllParts(resOk.stream)
    expect(okParts.some((p) => p.type === "error")).toBe(false)
    expect(okParts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0]._state.prompts.length).toBe(promptsBefore + 1)
    expect(factoryCalls[0]._state.setModels).toContain("gemini-4-hydrogen-high")
    await bridge.disposeAll()
  })

  test("fatal 403 trips the global breaker and tears the session down", async () => {
    const factoryCalls: any[] = []
    const makeFakeProc = () => {
      const state = { disposed: false, closed: false, prompts: [] as any[] }
      const fake: any = {
        get disposed() {
          return state.disposed
        },
        get isClosed() {
          return state.closed
        },
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: "acp-fatal-1" }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {},
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        killImmediate: () => {
          state.closed = true
        },
        prompt: async () => {
          throw new Error("API error (attempt 1): PERMISSION_DENIED (code 403): access denied")
        },
        dispose: async () => {
          state.disposed = true
          state.closed = true
        },
      }
      factoryCalls.push(fake)
      return fake
    }
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => makeFakeProc(),
    })

    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.some((p) => p.type === "error")).toBe(false)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("api_error_halted")

    // Global path kills the proc, clears the session id + storage.
    expect(bridge.getState("ses-fatal-1")).toMatchObject({ connected: false, acpSessionId: null })
    expect(factoryCalls[0].isClosed).toBe(true)
    expect(await Effect.runPromise(ctx.storage.get("antigravity-acp:session:ses-fatal-1"))).toBeUndefined()
    expect(bridge.getState("ses-fatal-1").cooldownUntil).toBeGreaterThan(Date.now())

    // Global cooldown blocks every pool — the turn never reaches prompt.
    const resBlocked = await bridge.createLanguageModel("claude-opus-5-5").doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello again" }] }],
      headers: { "x-opencode-session-id": "ses-fatal-1" },
    } as any)
    const blockedParts = await readAllParts(resBlocked.stream)
    expect(blockedParts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(factoryCalls.length).toBe(1)
    await bridge.disposeAll()
  })

  test("sanitizes synthetic restart and cross-provider parts safely", () => {
    expect(
      isSyntheticRestartAfterError([
        {
          role: "assistant",
          content: [{ type: "text", text: "Antigravity ACP halted immediately after 1st upstream error" }],
        },
        {
          role: "user",
          content: [{ type: "text", text: "The server restarted while you were working. Continue." }],
        },
      ] as any),
    ).toBe(true)

    const nonAcpMsgs = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            name: "acp_bash",
            input: { command: "ls" },
            providerExecuted: true,
            providerMetadata: { "antigravity-acp": { acp: true } },
          },
        ],
      },
    ]
    sanitizeForNonAcpModel(nonAcpMsgs)
    expect(nonAcpMsgs[0].content[0].type).toBe("text")

    const acpMsgs = [
      {
        role: "assistant",
        content: [
          { type: "compaction", text: "Summary" },
          { type: "effort", value: "high" },
        ],
      },
    ]
    sanitizeForAcpModel(acpMsgs)
    expect(acpMsgs[0].content).toHaveLength(1)
    expect(acpMsgs[0].content[0].type).toBe("text")
  })
})

describe("CodeRabbit review findings: races, handoffs, scrubbing, budgets", () => {
  const SESSION_KEY_PREFIX = "antigravity-acp:session:"

  test("finding 1: stale-start retry waits for reset cleanup before reading storage", async () => {
    const events: string[] = []
    const SESSION_ID = "ses-race-barrier"
    const SESSION_KEY = `${SESSION_KEY_PREFIX}${SESSION_ID}`
    let releaseRemove!: () => void
    const removeGate = new Promise<void>((r) => {
      releaseRemove = r
    })
    const ctx = makeMockCtx({ [SESSION_KEY]: stored("acp-stale") })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    const rawRemove = ctx.storage.remove.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      if (String(key) === SESSION_KEY) events.push(`get:${key}`)
      return rawGet(key)
    }) as any
    ctx.storage.remove = ((key: string) => {
      if (String(key) !== SESSION_KEY) return rawRemove(key)
      return Effect.promise(async () => {
        events.push(`remove-start:${key}`)
        await removeGate
        events.push(`remove-end:${key}`)
        await Effect.runPromise(rawRemove(key) as Effect.Effect<unknown>)
      }) as any
    }) as any

    const factoryCalls: any[] = []
    let openInit!: () => void
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => {
        const callIndex = factoryCalls.length
        const state = { disposed: false, closed: false }
        let resolveInit!: () => void
        const gate = new Promise<void>((r) => {
          resolveInit = r
        })
        if (callIndex === 0) openInit = () => resolveInit()
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: () => (callIndex === 0 ? gate : Promise.resolve()),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-race-${callIndex}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })

    // Start 1 parks at initialize; a reset invalidates it mid-flight.
    const startP = bridge.createLanguageModel("gemini-4-neon").doStream({
      headers: { "x-opencode-session-id": SESSION_ID }, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }],
    })
    await waitFor(() => factoryCalls.length === 1)
    const resetP = bridge.resetSession(SESSION_ID)
    openInit()
    await new Promise((r) => setTimeout(r, 50))
    // The stale start disposed itself; the retry is parked on the reset
    // barrier — no second spawn, and storage hasn't been read yet.
    expect(factoryCalls.length).toBe(1)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(events.filter((e) => e === `get:${SESSION_KEY}`).length).toBe(0)
    expect(events).toContain(`remove-start:${SESSION_KEY}`)
    // Release cleanup; the retry may now read storage and spawn fresh.
    releaseRemove()
    const ensured = await startP
    await resetP
    expect(factoryCalls.length).toBe(2)
    expect((await readAllParts(ensured.stream)).at(-1)?.finishReason?.unified).toBe("stop")
    expect(bridge.getState(SESSION_ID).acpSessionId).toBe("acp-race-1")
    const readIdx = events.findIndex((e) => e === `get:${SESSION_KEY}`)
    const removeEndIdx = events.indexOf(`remove-end:${SESSION_KEY}`)
    expect(removeEndIdx).toBeGreaterThanOrEqual(0)
    expect(readIdx).toBeGreaterThan(removeEndIdx)
    await bridge.disposeAll()
  })

  test("finding 2: concurrent cooldown loads share one in-flight read", async () => {
    const getCalls: string[] = []
    let releaseReads!: () => void
    const readGate = new Promise<void>((r) => {
      releaseReads = r
    })
    const ctx = makeMockCtx({
      "antigravity-acp:cooldown:global": { until: Date.now() + 60_000, reason: "test-quota" },
    })
    const rawGet = ctx.storage.get.bind(ctx.storage)
    ctx.storage.get = ((key: string) => {
      getCalls.push(String(key))
      return Effect.promise(async () => {
        await readGate
        return await Effect.runPromise(rawGet(key))
      }) as any
    }) as any
    let spawns = 0
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: (() => {
        spawns++
        throw new Error("must not spawn during cooldown")
      }) as any,
    })
    const p1 = warm(bridge, "ses-shared-a")
    const p2 = warm(bridge, "ses-shared-b")
    await new Promise((r) => setTimeout(r, 50))
    // Both wait on the same in-flight load: no proc spawned while hydrating.
    expect(spawns).toBe(0)
    releaseReads()
    const [s1, s2] = await Promise.all([p1, p2])
    expect(s1.cooldownUntil).not.toBeNull()
    expect(s2.cooldownUntil).not.toBeNull()
    // Exactly one read pass over the cooldown keys (legacy + 4 buckets).
    expect(getCalls.filter((k) => k.startsWith("antigravity-acp:cooldown")).length).toBe(5)
    await bridge.disposeAll()
  })

  test("finding 3: idle warmed sessions are LRU-capped; active turns are never evicted", async () => {
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc()
        factoryCalls.push(fake)
        return fake as any
      },
    })
    for (const sid of ["w1", "w2", "w3"]) {
      await warm(bridge, sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    // Cap is 2: the oldest idle session was torn down.
    await waitFor(() => factoryCalls[0].disposed)
    expect(bridge.getState("w1").connected).toBe(false)
    expect(bridge.getState("w2").connected).toBe(true)
    expect(bridge.getState("w3").connected).toBe(true)
    // Pin w2 with an active turn: eviction must skip it.
    let finish!: () => void
    factoryCalls[1].prompt = () => new Promise(resolve => { finish = () => resolve({ stopReason: "end_turn" }) })
    const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
      headers: { "x-opencode-session-id": "w2" }, prompt: [{ role: "user", content: [{ type: "text", text: "busy" }] }],
    })
    for (const sid of ["w4", "w5", "w6"]) {
      await warm(bridge, sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    await waitFor(() => factoryCalls[3].disposed)
    expect(bridge.getState("w2").connected).toBe(true)
    expect(factoryCalls[1].disposed).toBe(false)
    expect(bridge.getState("w5").connected).toBe(true)
    expect(bridge.getState("w6").connected).toBe(true)
    expect(bridge.getState("w4").connected).toBe(false)
    expect(factoryCalls[3].disposed).toBe(true)
    expect(factoryCalls[2].disposed).toBe(true)
    finish()
    await readAllParts(stream)
    await bridge.disposeAll()
  })

  test("finding 4: warm-installed fresh session triggers text handoff on first turn", async () => {
    const SESSION_ID = "ses-handoff-warm"
    const ctx = makeMockCtx({ [`antigravity-acp:session:${SESSION_ID}`]: stored("acp-stale") })
    let captured: any[] | undefined
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        fake.resumeSession = async () => {
          throw Object.assign(new Error("session gone"), { acpCode: -32002 })
        }
        return fake as any
      },
    })
    await warm(bridge, SESSION_ID)
    await waitFor(() => bridge.getState(SESSION_ID).connected)

    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).find((b) => b.type === "text")?.text ?? ""
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("First ACP question")
    expect(head).toContain("ACP answer one")
    expect((captured ?? [])[(captured ?? []).length - 1].text).toBe("Back to ACP now")
    const again = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    await readAllParts(again.stream)
    expect(captured).toEqual([{ type: "text", text: "Back to ACP now" }])
    await bridge.disposeAll()

    // Control: resume succeeds → no flag, raw thin prompt.
    let captured2: any[] | undefined
    const ctx2 = makeMockCtx({ "antigravity-acp:session:ses-handoff-ok": stored("acp-live") })
    const bridge2 = new SessionBridgeManager(ctx2, directory, undefined, {
      createProc: () => {
        const fake = makeIdleFakeProc((prompt) => {
          captured2 = prompt
          return Promise.resolve({ stopReason: "end_turn" })
        })
        return fake as any
      },
    })
    await warm(bridge2, "ses-handoff-ok")
    await waitFor(() => bridge2.getState("ses-handoff-ok").connected)
    const lm2 = bridge2.createLanguageModel("gemini-4-neon")
    const res2 = await lm2.doStream({
      prompt: acpPrompt,
      headers: { "x-opencode-session-id": "ses-handoff-ok" },
    } as any)
    await readAllParts(res2.stream)
    expect(captured2).toHaveLength(1)
    expect(JSON.stringify(captured2)).not.toContain(TEXT_ONLY_HANDOFF_HEADER)
    await bridge2.disposeAll()
  })

  test("finding 5: file parts accept data URIs and raw inline base64, reject URLs/paths/plain text", () => {
    const rawB64 = Buffer.from("x".repeat(48)).toString("base64")
    expect(rawB64.length % 4).toBe(0)
    const paddedB64 = Buffer.from("y".repeat(47)).toString("base64")
    expect(paddedB64).toContain("=")
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: `data:image/png;base64,${rawB64}`, mediaType: "image/png", filename: "a.png" },
            { type: "file", data: rawB64, mediaType: "image/png", filename: "b.png" },
            { type: "file", data: paddedB64, mediaType: "image/png", filename: "b2.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "http://example.com/i.png", mediaType: "image/png", filename: "c2.png" },
            { type: "file", data: "/tmp/i.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "hello", mediaType: "text/plain", filename: "e.txt" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(3)
    expect(images.map((b: any) => b.mimeType)).toEqual(["image/png", "image/png", "image/png"])
    const texts = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(texts).toContain("[Attached file: c.png")
    expect(texts).toContain("[Attached file: c2.png")
    expect(texts).toContain("[Attached file: d.png")
    expect(texts).toContain("[Attached file: e.txt")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("finding 6: follow-up turn waits for a cancelled prompt to settle before sending a new prompt", async () => {
    const order: string[] = []
    let resolveFirst!: (v: any) => void
    const factoryCalls: any[] = []
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => {
        const fake: any = {
          get isClosed() {
            return false
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-settle-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            if (order.length === 0) {
              order.push("p1-sent")
              const v = await new Promise<any>((r) => {
                resolveFirst = r
              })
              order.push("p1-settled")
              return v
            }
            order.push("p2-sent")
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-order"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await waitFor(() => order.length === 1)
    // Turn 2 starts while turn 1's prompt is still unsettled server-side.
    const p2 = lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await new Promise((r) => setTimeout(r, 100))
    expect(order).toEqual(["p1-sent"])
    expect(factoryCalls.length).toBe(1)
    resolveFirst({ stopReason: "end_turn" })
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(order).toEqual(["p1-sent", "p1-settled", "p2-sent"])
    expect(factoryCalls.length).toBe(1)
    // The superseded turn's stream terminates cleanly (stop finish, no error
    // part) instead of hanging forever or surfacing a false provider error.
    const r1parts = await readAllParts(r1.stream)
    expect(r1parts.some((p) => p.type === "error")).toBe(false)
    const r1finish = r1parts.find((p) => p.type === "finish")
    expect(r1finish?.finishReason).toEqual({ unified: "stop", raw: "superseded" })
    await bridge.disposeAll()
  })

  test("finding 6: wedged prompt is torn down after the settle timeout so the next turn starts fresh", async () => {
    const factoryCalls: any[] = []
    let promptCalls = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => {
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-hang-${factoryCalls.length}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => {
            promptCalls++
            if (promptCalls === 1) {
              // Only the very first prompt wedges forever: the replacement
              // proc must answer normally so the follow-up turn can finish.
              await new Promise(() => {})
            }
            return { stopReason: "end_turn" }
          },
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-settle-hang"
    const r1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    void readAllParts(r1.stream).catch(() => {})
    const t0 = Date.now()
    const r2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts2 = await readAllParts(r2.stream)
    // Bounded wait (not forever): the wedged proc is torn down and replaced.
    expect(Date.now() - t0).toBeLessThan(10000)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(factoryCalls.length).toBe(2)
    expect(factoryCalls[0].disposed).toBe(true)
    expect(bridge.getState(sid).connected).toBe(true)
    await bridge.disposeAll()
  }, 15000)

  test.each(["closed", "unloaded"])("a queued HTTP call never reaches the host after the worker is %s", async outcome => {
    const proc = makeIdleFakeProc(() => new Promise(() => {}))
    let server!: AcpMcpServerHttp
    proc.newSession = async ({ mcpServers }: any) => {
      server = mcpServers[0]
      await listTools(server)
      return { sessionId: "acp-timer" }
    }
    // Keep the HTTP transport alive until the pending caller sees cancellation.
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    proc.dispose = () => gate
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, { createProc: () => proc })
    const sid = "ses-closed-timer"
    let unloading: Promise<void> | undefined
    try {
      bridge.updateContextSnapshot(sid, { systemText: "", agent: "build", tools: { execute: { description: "Run", input: {} } } })
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "Run tools" }] }],
        headers: { "x-opencode-session-id": sid }, tools: executeTools,
      })
      const reply = relayCall(server, "queued")
      await listTools(server)
      if (outcome === "closed") {
        proc._state.closed = true // Transport closed but onExit hasn't run yet.
        expect((await relayCall(server, "late")).status).toBe(401)
      } else unloading = bridge.disposeAll()
      const parts = await readAllParts(stream)
      expect(parts.some(p => p.type === "tool-call")).toBe(false)
      expect(parts.at(-1)?.finishReason?.unified).toBe("stop")
      expect(parts.at(-1)?.finishReason?.raw).toBe(outcome === "unloaded" ? "plugin_unloaded" : "acp_transport_lost")
      expect((await (await reply).json() as any).result.isError).toBe(true)
    } finally {
      release()
      await (unloading ?? bridge.disposeAll())
    }
  })

  test.each(["retired", "reused"])("rejects stale MCP requests across turns on a %s process", async (mode) => {
    const sid = "ses-relay-owner"
    const servers: AcpMcpServerHttp[] = []
    let finish!: () => void
    let disposing = false
    const procs: any[] = []
    let slow: Awaited<ReturnType<typeof splitRequest>> | undefined
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      discoverModels: async () => [], readPreamble: () => undefined,
      createProc: () => {
        const proc = makeIdleFakeProc(() => new Promise((resolve) => {
          finish = () => resolve({ stopReason: "end_turn" })
        }))
        procs.push(proc)
        proc.newSession = proc.resumeSession = async ({ mcpServers }: any) => {
          servers.push(mcpServers[0])
          await listTools(mcpServers[0])
          return { sessionId: "acp-same-id" }
        }
        return proc
      },
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": sid }
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
    try {
      bridge.updateContextSnapshot(sid, { systemText: "", agent: "build", tools: { execute: { description: "Run", input: {} } } })
      const first = await lm.doStream({ prompt: [user("A")], headers, tools: executeTools } as any)
      const procA = procs[0]
      const old = servers[0]
      const stale = toolRequest(old, "execute", { code: "stale" })
      slow = await splitRequest(old)
      if (mode === "retired") {
        procA.dispose = async () => {
          disposing = true
          await new Promise(() => {}) // Even disposal never confirms that A has exited.
        }
        await bridge.handleInterrupt(sid)
      } else finish()
      await readAllParts(first.stream)

      const second = await lm.doStream({ prompt: [user("B")], headers, tools: executeTools } as any)
      const parts = readAllParts(second.stream)
      expect(disposing).toBe(mode === "retired")
      expect(procs.at(-1) === procA).toBe(mode === "reused")
      expect(servers.length).toBe(mode === "retired" ? 2 : 1)
      const current = servers.at(-1)!
      expect(current.url === old.url).toBe(true)
      const rejected = [slow.complete()]
      if (mode === "retired") rejected.push(fetch(old.url, stale).then((r) => r.status))
      // A leaked call would close B's reader and wait for a tool result instead of returning 401.
      expect(await Promise.race([Promise.all(rejected), parts.then(() => [])])).toEqual(rejected.map(() => 401))

      const valid = relayCall(current, "current")
      const calls = (await parts).filter((p) => p.type === "tool-call")
      expect(calls.map((p) => [p.toolName, p.providerExecuted, p.input]))
        .toEqual([["execute", false, JSON.stringify({ code: "current" })]])
      const next = await lm.doStream({
        prompt: [user("B"), { role: "tool", content: [{ type: "tool-result", toolCallId: calls[0].toolCallId,
          toolName: "execute", output: { type: "text", value: "ok" } }] }], headers, tools: executeTools,
      } as any)
      expect((await (await valid).json() as any).result?.content?.[0]?.text).toBe("ok")
      finish()
      expect((await readAllParts(next.stream)).at(-1)?.finishReason?.unified).toBe("stop")
    } finally {
      slow?.close()
      await bridge.disposeAll()
    }
  }, 8000)

  test("finding 7: local status streams carry localStatus marker and never suppress handoff", async () => {
    const bridge = new SessionBridgeManager(makeMockCtx({
      "antigravity-acp:cooldown:gemini": { until: Date.now() + 60_000, reason: "quota" },
    }), directory, undefined, { createProc: () => { throw new Error("unexpected spawn") } })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-local-marker" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    for (const p of parts) {
      if (p.type === "text-start" || p.type === "text-end" || p.type === "finish") {
        expect((p as any).providerMetadata?.["antigravity-acp"]?.localStatus).toBe(true)
      }
    }
    await bridge.disposeAll()
    // A history containing only a localStatus-marked cooldown notice is skipped:
    // neither a foreign handoff nor an ACP checkpoint.
    expect(
      hasUnseenNonAcpAssistantHistory([
        { role: "user", content: [{ type: "text", text: "hello" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (12s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        },
        { role: "user", content: [{ type: "text", text: "now?" }] },
      ] as any),
    ).toBe(false)
  })

  test("a warmed empty catalog refreshes on tool, description and schema changes without respawning", async () => {
    const catalogs: any[][] = []
    let spawns = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => {
        spawns++
        const proc = makeIdleFakeProc()
        proc.newSession = async ({ mcpServers }: any) => {
          catalogs.push(await listTools(mcpServers[0]))
          return { sessionId: `acp-catalog-${catalogs.length}` }
        }
        return proc
      },
    })
    const sid = "ses-tools-refresh"
    const turn = async (description: string, input: any) => {
      bridge.updateContextSnapshot(sid, { systemText: "", agent: "build", tools: { mytool: { description, input } } })
      const { stream } = await bridge.createLanguageModel("gemini-4-neon").doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": sid }, tools: [{ type: "function", name: "mytool", description, inputSchema: input }],
      })
      expect((await readAllParts(stream)).at(-1)?.finishReason?.raw).toBe("end_turn")
    }
    try {
      await warm(bridge, sid)
      await waitFor(() => bridge.getState(sid).connected)
      const a = { type: "object", properties: { x: { type: "string" } } }
      const b = { type: "object", properties: { y: { type: "number" } } }
      await turn("does A", a)
      await turn("does B", a)
      await turn("does B", b)
      await turn("does B", b)
      expect(catalogs).toEqual([[],
        [{ name: "mytool", description: "does A", inputSchema: a }],
        [{ name: "mytool", description: "does B", inputSchema: a }],
        [{ name: "mytool", description: "does B", inputSchema: b }],
      ])
      expect(spawns).toBe(1)
      expect(bridge.getState(sid).acpSessionId).toBe("acp-catalog-4")
    } finally {
      await bridge.disposeAll()
    }
  })

  test("finding 11: buildAgySpawnEnv scrubs case-insensitively on win32 only", () => {
    const src = {
      ANTIGRAVITY_ACP_AUTH_METHOD: "oauth-personal",
      gemini_api_key: "k",
      GOOGLE_api_KEY: "g",
      OTHER: "x",
    } as any
    const win = buildAgySpawnEnv(src, "win32")
    expect(win.gemini_api_key).toBeUndefined()
    expect(win["GOOGLE_api_KEY"]).toBeUndefined()
    expect(win.OTHER).toBe("x")
    const nix = buildAgySpawnEnv(src, "linux")
    // Exact match on Unix: mixed-case keys survive.
    expect(nix.gemini_api_key).toBe("k")
    expect(nix["GOOGLE_api_KEY"]).toBe("g")
    // Non-OAuth methods are untouched even on win32.
    const keyWin = buildAgySpawnEnv(
      { ANTIGRAVITY_ACP_AUTH_METHOD: "gemini-api-key", gemini_api_key: "k" } as any,
      "win32",
    )
    expect(keyWin.gemini_api_key).toBe("k")
  })

  test("finding 12: handoff block (excluding latest prompt) never exceeds maxChars", () => {
    const userText = "y".repeat(400)
    const longPrompt = "z".repeat(1000)
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: userText }] },
        { role: "assistant", content: [{ type: "text", text: userText }] },
        { role: "user", content: [{ type: "text", text: longPrompt }] },
      ] as any,
      { maxChars: 500 },
    )
    const head = (blocks[0] as any).text as string
    expect(head.startsWith(TEXT_ONLY_HANDOFF_HEADER)).toBe(true)
    expect(head.length).toBeLessThanOrEqual(500)
    // Latest user prompt is exempt from the cap and intact.
    expect((blocks[blocks.length - 1] as any).text).toBe(longPrompt)
    // Single oversized line is truncated with the marker, still within budget.
    const huge = "q".repeat(2000)
    const capped = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "q?" }] },
        { role: "assistant", content: [{ type: "text", text: huge }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
      ] as any,
      { maxChars: 300 },
    )
    const chead = (capped[0] as any).text as string
    expect(chead).toContain("\n... [truncated]")
    expect(chead.length).toBeLessThanOrEqual(300)
    expect((capped[capped.length - 1] as any).text).toBe("go")
    // Degenerate budget: no handoff block, just the live prompt.
    const tiny = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "q?" }] },
        { role: "assistant", content: [{ type: "text", text: huge }] },
        { role: "user", content: [{ type: "text", text: "go" }] },
      ] as any,
      { maxChars: 10 },
    )
    expect(tiny).toHaveLength(1)
    expect((tiny[0] as any).text).toBe("go")
  })
})

describe("Remaining fixes regression", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  test("/9j/ JPEG base64 accepted, filesystem paths rejected", () => {
    // Real JPEG base64 starts with /9j/ — must be accepted as inline image bytes.
    const jpegB64 = "/9j/" + "A".repeat(28)
    expect(jpegB64.length).toBe(32)
    expect(jpegB64.length % 4).toBe(0)
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "file", data: jpegB64, mediaType: "image/png", filename: "photo.jpg" },
            { type: "file", data: "/tmp/foo.png", mediaType: "image/png", filename: "a.png" },
            { type: "file", data: "/Users/a/b.png", mediaType: "image/png", filename: "b.png" },
            { type: "file", data: "./img.png", mediaType: "image/png", filename: "c.png" },
            { type: "file", data: "file:///tmp/x.png", mediaType: "image/png", filename: "d.png" },
            { type: "file", data: "https://example.com/i.png", mediaType: "image/png", filename: "e.png" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(jpegB64)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: a.png")
    expect(text).toContain("[Attached file: b.png")
    expect(text).toContain("[Attached file: c.png")
    expect(text).toContain("[Attached file: d.png")
    expect(text).toContain("[Attached file: e.png")
    expect(JSON.stringify(blocks)).not.toContain("/tmp/foo.png")
    expect(JSON.stringify(blocks)).not.toContain("https://example.com")
  })

  test("LRU eviction preserves persisted acpSessionId in storage", async () => {
    const factoryCalls: any[] = []
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => {
        const idx = factoryCalls.length
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-lru-${idx}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    for (const sid of ["lr1", "lr2", "lr3"]) {
      await warm(bridge, sid)
      await waitFor(() => bridge.getState(sid).connected)
    }
    await waitFor(() => factoryCalls[0].disposed)
    // Oldest proc disposed, session disconnected...
    expect(bridge.getState("lr1").connected).toBe(false)
    // ...but the persisted acpSessionId survives eviction (no resetSession wipe).
    expect(bridge.getState("lr1").acpSessionId).toBe("acp-lru-0")
    expect(await Effect.runPromise(ctx.storage.get("antigravity-acp:session:lr1"))).toEqual(stored("acp-lru-0"))
    expect(bridge.getState("lr2").connected).toBe(true)
    expect(bridge.getState("lr3").connected).toBe(true)
    await bridge.disposeAll()
  })

  test("foreground reservation protects against LRU eviction during setModel", async () => {
    const factoryCalls: any[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let setting = false
    const ctx = makeMockCtx()
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => {
        const idx = factoryCalls.length
        const state = { disposed: false, closed: false }
        const fake: any = {
          get disposed() {
            return state.disposed
          },
          get isClosed() {
            return state.closed
          },
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: `acp-fg-${idx}` }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setMode: async () => {},
          setConfigOption: async () => {},
          setModel: async () => {
            setting = true
            await gate
          },
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async () => ({ stopReason: "end_turn" }),
          dispose: async () => {
            state.disposed = true
            state.closed = true
          },
        }
        factoryCalls.push(fake)
        return fake
      },
    })
    await warm(bridge, "fg1")
    await waitFor(() => bridge.getState("fg1").connected)
    await warm(bridge, "fg2")
    await waitFor(() => bridge.getState("fg2").connected)
    const opening = bridge.createLanguageModel("gemini-4-neon").doStream({
      headers: { "x-opencode-session-id": "fg1" }, prompt: [{ role: "user", content: [{ type: "text", text: "start" }] }],
    })
    await waitFor(() => setting)
    await warm(bridge, "fg3")
    await waitFor(() => bridge.getState("fg3").connected)
    await warm(bridge, "fg4")
    await waitFor(() => bridge.getState("fg4").connected)
    // fg1 reserved: eviction must skip it and take fg2 instead.
    expect(bridge.getState("fg1").connected).toBe(true)
    expect(factoryCalls[0].disposed).toBe(false)
    expect(bridge.getState("fg3").connected).toBe(true)
    await waitFor(() => factoryCalls[1].disposed)
    expect(bridge.getState("fg2").connected).toBe(false)
    // Storage for the evicted idle session is still preserved.
    expect(await Effect.runPromise(ctx.storage.get("antigravity-acp:session:fg2"))).toEqual(stored("acp-fg-1"))
    release()
    expect((await readAllParts((await opening).stream)).at(-1)?.finishReason?.raw).toBe("end_turn")
    await bridge.disposeAll()
  })

  test("local cooldown notices create neither foreign handoff nor ACP checkpoint", async () => {
    const local = (text: string) => ({
      role: "assistant",
      content: [
        { type: "text", text, providerMetadata: { "antigravity-acp": { localStatus: true } } },
      ],
    })
    const acpReply = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
      providerOptions: { "antigravity-acp": { acp: true } },
    })
    const foreign = (text: string) => ({
      role: "assistant",
      content: [{ type: "text", text }],
    })
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })

    // Local-only: skipped entirely → no handoff.
    expect(hasUnseenNonAcpAssistantHistory([user("hi"), local("cooldown 12s"), user("now?")] as any)).toBe(false)
    // ACP + local: local is not a foreign turn → no handoff.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), acpReply("acp one"), local("cooldown"), user("b")] as any),
    ).toBe(false)
    // Foreign + local: real foreign turn still triggers handoff (local doesn't suppress it).
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("b")] as any),
    ).toBe(true)
    // Local must not count as an ACP checkpoint hiding an earlier foreign turn.
    expect(
      hasUnseenNonAcpAssistantHistory([user("a"), foreign("spark reply"), local("cooldown"), user("back")] as any),
    ).toBe(true)
  })
})

describe("CodeRabbit final 8 findings", () => {
  test("fileData rejects path-shaped and bad data-URI payloads, accepts /9j/ JPEG", () => {
    const blocks = buildThinAcpPromptBlocks(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            {
              type: "file",
              data: "/workspace/assets/screenshots/abcdef",
              mediaType: "image/png",
              filename: "path.png",
            },
            {
              type: "file",
              data: "data:image/png;base64,not base64!",
              mediaType: "image/png",
              filename: "bad.png",
            },
            { type: "file", data: `/9j/${"A".repeat(28)}`, mediaType: "image/png", filename: "photo.jpg" },
          ],
        },
      ] as any,
    )
    const images = blocks.filter((b) => b.type === "image")
    expect(images).toHaveLength(1)
    expect((images[0] as any).data).toBe(`/9j/${"A".repeat(28)}`)
    const text = blocks
      .filter((b) => b.type === "text")
      .map((b) => (b as any).text)
      .join("\n")
    expect(text).toContain("[Attached file: path.png")
    expect(text).toContain("[Attached file: bad.png")
    expect(JSON.stringify(blocks)).not.toContain("/workspace/assets/screenshots/abcdef")
    expect(JSON.stringify(blocks)).not.toContain("not base64!")
  })

  test("buildTextOnlyHandoff skips localStatus assistant lines", () => {
    const blocks = buildTextOnlyHandoffPromptBlocks(
      [
        { role: "user", content: [{ type: "text", text: "first q" }] },
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Antigravity ACP cooldown active (60s remaining)",
              providerMetadata: { "antigravity-acp": { localStatus: true } },
            },
          ],
        } as any,
        { role: "assistant", content: [{ type: "text", text: "real foreign answer" }] } as any,
        { role: "user", content: [{ type: "text", text: "continue in ACP" }] },
      ] as any,
    )
    const head = (blocks[0] as any).text as string
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("real foreign answer")
    expect(head).not.toContain("cooldown active")
    expect((blocks[blocks.length - 1] as any).text).toBe("continue in ACP")
  })

  test("cooldown recheck after settlingPrompt blocks tripped pool, other pools proceed", async () => {
    let rejectFirst!: (error: Error) => void
    let promptCalls = 0
    const proc = makeIdleFakeProc(async () => {
      if (++promptCalls === 1) return new Promise((_, reject) => { rejectFirst = reject })
      return { stopReason: "end_turn" }
    })
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, { createProc: () => proc })
    const sid = "ses-recheck-1"
    const lmGemini = bridge.createLanguageModel("gemini-4-neon")
    const first = await lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "first" }] }], headers: { "x-opencode-session-id": sid },
    })
    const p2 = lmGemini.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "follow-up gemini" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    await new Promise((r) => setTimeout(r, 50))
    expect(promptCalls).toBe(1)
    rejectFirst(new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429)"))
    await readAllParts(first.stream)
    const r2 = await p2
    const parts2 = await readAllParts(r2.stream)
    expect(parts2.find((p) => p.type === "finish")?.finishReason?.raw).toBe("circuit_open")
    expect(promptCalls).toBe(1)

    // Unrelated pool proceeds on the same live session.
    const lmClaude = bridge.createLanguageModel("claude-opus-5-5")
    const r3 = await lmClaude.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello claude" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts3 = await readAllParts(r3.stream)
    expect(parts3.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    expect(promptCalls).toBe(2)
    await bridge.disposeAll()
  })

  test("setModel reset revalidation retries setup instead of prompting disposed proc", async () => {
    const promptCalls: string[] = []
    let bridgeRef: any
    const factoryCalls: any[] = []
    const makeProc = (idx: number) => {
      const fake: any = {
        get isClosed() {
          return false
        },
        _idx: idx,
        initialize: async () => ({}),
        authenticate: async () => ({}),
        newSession: async () => ({ sessionId: `acp-reval-${idx}` }),
        resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
        setModel: async () => {
          if (idx === 0) {
            // Simulate a user reset landing mid-setModel: disposes proc0.
            await bridgeRef.resetSession("ses-reval-1")
          }
        },
        setMode: async () => {},
        setConfigOption: async () => {},
        closeSession: async () => {},
        notifyCancel: () => {},
        cancel: async () => {},
        prompt: async () => {
          promptCalls.push(`prompt-${idx}`)
          return { stopReason: "end_turn" }
        },
        dispose: async () => {},
      }
      factoryCalls.push(fake)
      return fake
    }
    let n = 0
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: () => makeProc(n++),
    })
    bridgeRef = bridge
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-reval-1" },
    } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    // Retried setup: the disposed proc0 was never prompted; proc1 served the turn.
    expect(factoryCalls.length).toBe(2)
    expect(promptCalls).toEqual(["prompt-1"])
    await bridge.disposeAll()
  })

  test("warmup pendingFreshHandoff survives simulated restart before turn 1", async () => {
    const SESSION_ID = "ses-restart-handoff"
    const SESSION_KEY = `antigravity-acp:session:${SESSION_ID}`
    const store = new Map<string, unknown>([[SESSION_KEY, stored("acp-stale-restart")]])
    const ctx: any = {
      location: { directory },
      storage: {
        get: (k: string) => Effect.succeed(store.get(k)),
        set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
        remove: (k: string) => Effect.sync(() => void store.delete(k)),
      },
      session: {
        get: () => Effect.succeed({ location: { directory } }),
        update: () => Effect.void,
      },
      permission: { assert: () => Effect.void },
    }
    const failingResume = () => ({
      initialize: async () => ({}),
      authenticate: async () => ({}),
      newSession: async () => ({ sessionId: "acp-fresh-restart" }),
      resumeSession: async () => {
        throw Object.assign(new Error("session gone"), { acpCode: -32002 })
      },
      setModel: async () => {},
      setMode: async () => {},
      setConfigOption: async () => {},
      closeSession: async () => {},
      notifyCancel: () => {},
      cancel: async () => {},
      prompt: async () => ({ stopReason: "end_turn" }),
      dispose: async () => {},
      get isClosed() {
        return false
      },
    })
    const bridge1 = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => failingResume() as any,
    })
    await warm(bridge1, SESSION_ID)
    await waitFor(() => bridge1.getState(SESSION_ID).connected)
    // Deferred persist: storage still holds the prior id, not the fresh one.
    expect(store.get(SESSION_KEY)).toEqual(stored("acp-stale-restart"))
    await bridge1.disposeAll()

    // Simulated restart: fresh manager, same storage. First real turn must
    // still deliver prior history via handoff (resume fails again → fresh).
    let captured: any[] | undefined
    const bridge2 = new SessionBridgeManager(ctx, directory, undefined, {
      createProc: () => {
        const base: any = failingResume()
        const origPrompt = base.prompt
        base.prompt = async (_sid: string, prompt: any[]) => {
          captured = prompt
          return origPrompt()
        }
        return base
      },
    })
    const lm = bridge2.createLanguageModel("gemini-4-neon")
    const acpPrompt = [
      { role: "user", content: [{ type: "text", text: "First ACP question" }] },
      {
        role: "assistant",
        content: [{ type: "text", text: "ACP answer one" }],
        providerOptions: { "antigravity-acp": { acp: true } },
      },
      { role: "user", content: [{ type: "text", text: "Back to ACP now" }] },
    ] as any
    const res = await lm.doStream({ prompt: acpPrompt, headers: { "x-opencode-session-id": SESSION_ID } } as any)
    const parts = await readAllParts(res.stream)
    expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
    const head = (captured ?? []).find((b) => b.type === "text")?.text ?? ""
    expect(head).toContain(TEXT_ONLY_HANDOFF_HEADER)
    expect(head).toContain("ACP answer one")
    await bridge2.disposeAll()
  })
})

describe("Token/context window usage reporting", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  function makeUsageBridge(promptImpl: (onUpdate: any) => (sid: string, prompt: any[]) => Promise<any>) {
    let onUpdateRef: any
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: ({ onUpdate }) => {
        onUpdateRef = onUpdate
        return {
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-usage-1" }),
          resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
          setModel: async () => {},
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: promptImpl(onUpdate),
          dispose: async () => {},
        } as any
      },
    })
    return { bridge, getOnUpdate: () => onUpdateRef }
  }

  test("a) session/prompt usage wins over usage_update (used:0 and used=input+output)", async () => {
    const fullUsage = {
      inputTokens: 1000,
      outputTokens: 200,
      cachedReadTokens: 300,
      cachedWriteTokens: 100,
      thoughtTokens: 50,
      totalTokens: 1200,
    }
    for (const used of [0, 1200]) {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used })
        return { stopReason: "end_turn", usage: { ...fullUsage } }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": `ses-usage-a-${used}` },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish).toBeDefined()
      expect(finish.usage.inputTokens.total).toBe(1000)
      expect(finish.usage.outputTokens.total).toBe(200)
      expect(finish.usage.outputTokens.text).toBe(150)
      expect(finish.usage.outputTokens.reasoning).toBe(50)
      expect(finish.usage.inputTokens.cacheRead).toBe(300)
      expect(finish.usage.inputTokens.cacheWrite).toBe(100)
      expect(finish.usage.inputTokens.noCache).toBe(600)
      await bridge.disposeAll()
    }

    // snake_case variant
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
      return {
        stopReason: "end_turn",
        usage: {
          input_tokens: 1000,
          output_tokens: 200,
          cached_read_tokens: 300,
          cached_write_tokens: 100,
          thought_tokens: 50,
          total_tokens: 1200,
        },
      }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-usage-a-snake" },
    } as any)
    const parts = await readAllParts(res.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish.usage.inputTokens.total).toBe(1000)
    expect(finish.usage.outputTokens.text).toBe(150)
    expect(finish.usage.inputTokens.noCache).toBe(600)
    await bridge.disposeAll()
  })

  test("b) usage_update used as fallback when prompt omits usage; used:0 ignored", async () => {
    // Fallback: used > 0
    {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 4567 })
        return { stopReason: "end_turn" }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-usage-b-fallback" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens.total).toBe(4567)
      await bridge.disposeAll()
    }
    // Ignored: used = 0
    {
      const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 0 })
        return { stopReason: "end_turn" }
      })
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": "ses-usage-b-zero" },
      } as any)
      const parts = await readAllParts(res.stream)
      const finish = parts.find((p) => p.type === "finish")
      expect(finish.usage.inputTokens.total).toBeUndefined()
      await bridge.disposeAll()
    }
  })

  test("c) lastContextUsed cleared at start of new turn (no bleed into turn 2)", async () => {
    let calls = 0
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      calls++
      if (calls === 1) {
        onUpdate?.(sid, { sessionUpdate: "usage_update", used: 9999 })
        return { stopReason: "end_turn" }
      }
      return { stopReason: "end_turn" }
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const sid = "ses-usage-c"
    const res1 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn one" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts1 = await readAllParts(res1.stream)
    expect(parts1.find((p) => p.type === "finish")?.usage.inputTokens.total).toBe(9999)

    const res2 = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "turn two" }] }],
      headers: { "x-opencode-session-id": sid },
    } as any)
    const parts2 = await readAllParts(res2.stream)
    expect(parts2.find((p) => p.type === "finish")?.usage.inputTokens.total).toBeUndefined()
    await bridge.disposeAll()
  })

  test("d) finishTurnCleanStop preserves lastContextUsed after interrupt/error", async () => {
    const { bridge } = makeUsageBridge((onUpdate) => async (sid: string) => {
      onUpdate?.(sid, { sessionUpdate: "usage_update", used: 7777 })
      throw new Error("API error (attempt 1): RESOURCE_EXHAUSTED (code 429): Individual quota reached")
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const res = await lm.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
      headers: { "x-opencode-session-id": "ses-usage-d" },
    } as any)
    const parts = await readAllParts(res.stream)
    const finish = parts.find((p) => p.type === "finish")
    expect(finish?.finishReason?.raw).toBe("quota_cooldown")
    expect(finish?.usage.inputTokens.total).toBe(7777)
    await bridge.disposeAll()
  })
})

describe("Antigravity questions via OpenCode's question tool", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  // Captured from `agy acp` 1.5.13 (single + multi-select), plus a free-form
  // question and Go's lexicographic key order.
  const agyForm = {
    mode: "form",
    message: "The agent has 3 questions.",
    requestedSchema: {
      type: "object",
      properties: {
        q1: {
          type: "string",
          title: "What is your favorite color?",
          oneOf: [
            { const: "1", title: "(Recommended) Blue" },
            { const: "2", title: "Red" },
          ],
        },
        q1_other: { type: "string", title: "Other", description: "Optional free-form answer to: What is your favorite color?" },
        q10_other: { type: "string", title: "Anything else?" },
        q2: {
          type: "array",
          title: "Which pets?",
          items: {
            anyOf: [
              { const: "1", title: "Cat" },
              { const: "2", title: "Dog, small" },
            ],
          },
        },
        q2_other: { type: "string", title: "Other", description: "Optional free-form answer to: Which pets?" },
      },
    },
  }

  test("maps agy ask_question forms to OpenCode questions and answers back", () => {
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.questions).toEqual([
      {
        header: "Question 1",
        question: "What is your favorite color?",
        options: [
          { label: "(Recommended) Blue", description: "" },
          { label: "Red", description: "" },
        ],
      },
      {
        header: "Question 2",
        question: "Which pets?",
        options: [
          { label: "Cat", description: "" },
          { label: "Dog, small", description: "" },
        ],
        multiple: true,
      },
      { header: "Question 3", question: "Anything else?", options: [] },
    ])
    expect(bridged.respond([["Red"], ["Cat", "Dog, small", "a fish"], ["no"]])).toEqual({
      q1: "2",
      q2: ["1", "2"],
      q2_other: "a fish",
      q10_other: "no",
    })
    // OpenCode semantics: typed text replaces a single choice.
    expect(bridged.respond([["Purple"], [], []])).toEqual({ q1_other: "Purple" })
  })

  test("declines forms it cannot ask", () => {
    expect(elicitationToQuestions({ mode: "url", url: "https://example.com" })).toBeUndefined()
    expect(
      elicitationToQuestions({ requestedSchema: { type: "object", properties: { x: { type: "object" } } } }),
    ).toBeUndefined()
  })

  test("parses OpenCode question tool output with labels that contain commas", () => {
    const questions = elicitationToQuestions(agyForm)!.questions
    const text =
      'User has answered your questions: "What is your favorite color?"="Unanswered", ' +
      '"Which pets?"="Dog, small, a fish, really", "Anything else?"="yes, \\"quoted\\"". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([[], ["Dog, small", "a fish, really"], ['yes, \\"quoted\\"']])
    expect(parseQuestionToolAnswers("something else", questions)).toBeUndefined()
  })

  async function makeQuestionBridge(
    withQuestionTool = true,
    beforeAsk?: (onUpdate: (sid: string, update: AcpSessionUpdate) => void, sid: string) => void,
  ) {
    const responses: any[] = []
    let releasePrompt!: () => void
    const promptDone = new Promise<void>((r) => (releasePrompt = r))
    const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
      createProc: ({ onUpdate, onElicitation }) =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => ({ sessionId: "acp-question" }),
          setModel: async () => {},
          setMode: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          closeSession: async () => {},
          dispose: async () => {},
          prompt: async (sessionId: string) => {
            if (beforeAsk) beforeAsk(onUpdate!, sessionId)
            else
              onUpdate?.(sessionId, {
                sessionUpdate: "tool_call",
                toolCallId: "ask",
                kind: "other",
                status: "in_progress",
                rawInput: { questions: [{ question: "What is your favorite color?" }] },
              })
            responses.push(await onElicitation!({ ...agyForm, sessionId }))
            onUpdate?.(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "ask", status: "completed" })
            onUpdate?.(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Thanks" } })
            releasePrompt()
            return { stopReason: "end_turn" }
          },
        }) as any,
    })
    const SESSION = "ses-question"
    await bridge.setCodeMode(SESSION, false)
    bridge.updateContextSnapshot(SESSION, {
      systemText: "",
      agent: "build",
      tools: withQuestionTool ? { question: { description: "Ask", input: {} } } : {},
    })
    const lm = bridge.createLanguageModel("gemini-4-neon")
    const headers = { "x-opencode-session-id": SESSION }
    const user = { role: "user", content: [{ type: "text", text: "Ask me" }] }
    return { bridge, lm, headers, user, responses, promptDone }
  }

  test("asks through OpenCode's question tool and answers the elicitation", async () => {
    const { bridge, lm, headers, user, responses } = await makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)

    // agy's own open ask_question call is closed so the question can be dispatched.
    expect(first.find((p) => p.type === "tool-result")).toMatchObject({ toolCallId: "ask", isError: false })
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    expect(JSON.parse(call.input).questions).toHaveLength(3)
    expect(first.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "tool-calls" } })

    const output =
      'User has answered your questions: "What is your favorite color?"="(Recommended) Blue", ' +
      '"Which pets?"="Cat", "Anything else?"="Unanswered". You can now continue with the user\'s answers in mind.'
    const second = await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            { role: "assistant", content: [{ type: "tool-call", toolCallId: call.toolCallId, toolName: "question", input: {} }] },
            {
              role: "tool",
              content: [{ type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "text", value: output } }],
            },
          ],
          headers,
        } as any)
      ).stream,
    )

    expect(responses).toEqual([{ action: "accept", content: { q1: "1", q2: ["1"] } }])
    // Updates for agy's settled ask_question call are ignored.
    expect(second.filter((p) => p.type === "tool-result")).toHaveLength(0)
    expect(second.find((p) => p.type === "text-delta")?.delta).toBe("Thanks")
    await bridge.disposeAll()
  })

  test("closes only agy's ask_question call and waits for other running tools", async () => {
    const { bridge, lm, headers, user } = await makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, {
        sessionUpdate: "tool_call",
        toolCallId: "ask",
        kind: "other",
        status: "in_progress",
        rawInput: { questions: [{ question: "What is your favorite color?" }] },
      })
      // Opened after ask_question, so "newest open call" alone would pick it.
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
      setTimeout(() => {
        onUpdate(sid, { sessionUpdate: "tool_call_update", toolCallId: "run", status: "completed", rawOutput: "done" })
      }, 100)
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const results = parts.filter((p) => p.type === "tool-result")
    expect(results.map((p) => [p.toolCallId, p.isError])).toEqual([
      ["ask", false],
      ["run", false],
    ])
    expect(results[1].result).toBe("done")
    // The question is dispatched only after the other tool finished.
    const questionIndex = parts.findIndex((p) => p.type === "tool-call" && p.toolName === "question")
    expect(questionIndex).toBeGreaterThan(parts.indexOf(results[1]))
    await bridge.handleInterrupt("ses-question")
    await bridge.disposeAll()
  })

  test("cancels when the user dismisses the question", async () => {
    const { bridge, lm, headers, user, responses } = await makeQuestionBridge()
    const first = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    const call = first.find((p) => p.type === "tool-call" && p.toolName === "question")
    await readAllParts(
      (
        await lm.doStream({
          prompt: [
            user,
            {
              role: "tool",
              content: [
                { type: "tool-result", toolCallId: call.toolCallId, toolName: "question", output: { type: "error-text", value: "dismissed" } },
              ],
            },
          ],
          headers,
        } as any)
      ).stream,
    )
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("cancels without asking when the question tool is unavailable", async () => {
    const { bridge, lm, headers, user, responses, promptDone } = await makeQuestionBridge(false)
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    await promptDone
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeUndefined()
    expect(responses).toEqual([{ action: "cancel" }])
    await bridge.disposeAll()
  })

  test("never settles an unrelated native tool when the elicitation arrives first", async () => {
    // Elicitation arrives before agy's ask_question tool_call update, so only
    // an unrelated running tool is visible. The bridge must not fabricate that
    // tool's result; the question is still asked.
    const { bridge, lm, headers, user, responses } = await makeQuestionBridge(true, (onUpdate, sid) => {
      onUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "run", name: "run_command", status: "in_progress" })
    })
    const parts = await readAllParts((await lm.doStream({ prompt: [user], headers } as any)).stream)
    expect(parts.find((p) => p.type === "tool-call" && p.toolName === "question")).toBeDefined()
    expect(parts.find((p) => p.type === "tool-result" && p.toolCallId === "run")).toBeUndefined()
    await bridge.disposeAll()
    // Never answered: the elicitation is cancelled, not invented.
    expect(responses).toEqual([{ action: "cancel" }])
  })

  test("parses answers when a question title contains quotes", async () => {
    const { parseQuestionToolAnswers } = await import("../src/question-bridge.js")
    const questions = [
      { header: "Q", question: 'What does "foo" mean?', options: [{ label: "A", description: "" }] },
      { header: "Q", question: "Second?", options: [{ label: "B", description: "" }] },
    ]
    const text =
      'User has answered your questions: "What does "foo" mean?"="A", "Second?"="B". ' +
      "You can now continue with the user's answers in mind."
    expect(parseQuestionToolAnswers(text, questions)).toEqual([["A"], ["B"]])
  })

  test("respond refuses to accept an empty answer set", async () => {
    const { elicitationToQuestions } = await import("../src/question-bridge.js")
    const bridged = elicitationToQuestions(agyForm)!
    expect(bridged.respond([[], [], []])).toBeUndefined()
  })
})

describe("Auxiliary session hooks, fallback title, parameterized data: URIs", () => {
  type Reg = { name: string; fn: (input: any) => any; opts?: any }

  async function withPluginHooks(body: (regs: Reg[]) => Promise<void>) {
    const regs: Reg[] = []
    resetSharedCatalogForTests()
    const ctx: any = {
      ...makeMockCtx({
        "antigravity-acp:model-catalog:v1": { version: 1, updatedAt: Date.now(), models: FALLBACK_MODELS },
      }),
      session: {
        get: () => Effect.succeed({ location: { directory } }),
        update: () => Effect.void,
        hook: (name: string, fn: any, opts?: any) => (regs.push({ name, fn, opts }), Effect.void),
      },
      provider: { transform: () => Effect.void, reload: () => Effect.void },
      aisdk: { hook: () => Effect.void },
      rpc: { register: () => Effect.void },
      event: { subscribe: () => Stream.empty },
    }
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* (plugin as any).effect(ctx)
          yield* Effect.promise(() => body(regs))
        }),
      ),
    )
    resetSharedCatalogForTests()
  }

  const unscoped = (regs: Reg[], name: string) => regs.filter((r) => r.name === name && !r.opts)

  test("already-current Neon medium needs no setter for omitted, default or explicit medium", async () => {
    const neon = "gemini-4-neon"
    const levels = ["low", "medium", "high", "xhigh"]
    const setup = {
      models: {
        currentModelId: `${neon}-medium`,
        availableModels: levels.map(level => ({ modelId: `${neon}-${level}` })),
      },
      configOptions: [
        { id: "model", type: "select", currentValue: neon, options: [{ value: neon }] },
        { id: "thought_level", type: "select", currentValue: "medium", options: levels.map(value => ({ value })) },
        { id: "mode", type: "select", currentValue: "default", options: [{ value: "default" }, { value: "auto" }] },
      ],
    }
    const catalog = buildModelCatalog(setup)
    const unexpected = async () => { throw new Error("Unexpected setter for already-current Neon medium") }
    const proc = { setModel: unexpected, setMode: unexpected, setConfigOption: unexpected }
    for (const variant of [undefined, "default", "medium"]) {
      const config = new AcpSessionConfig(setup)
      const target = resolveAcpModelTarget(catalog, neon, variant)
      expect(target).toEqual({ baseModelId: neon, acpModelId: `${neon}-medium`, thoughtLevel: "medium" })
      expect(await config.applyMode(proc, "acp-neon", "default", () => {})).toBe("default")
      await config.applyModel(proc, "acp-neon", target, () => {})
    }
  })

  test.each([
    ["omitted", undefined, "medium"],
    ["default sentinel", "default", "medium"],
    ["explicit high", "high", "high"],
    ["rejected model", "high", undefined],
    ["unavailable effort", "xhigh", undefined],
    ["contradictory model", "high", undefined],
  ] as const)("Neon model.request: %s with mixed V1 selectors and legacy IDs", async (scenario, variant, expected) => {
    await withPluginHooks(async (regs) => {
      const hook = regs.find(r => r.name === "model.request" && r.opts?.providerID === ACP_PROVIDER_ID)!
      const sessionID = "ses-neon", neon = "gemini-4-neon"
      const current = { model: "other", thought_level: "low", mode: "default" }
      const receipt = () => ({
        configOptions: [
          { id: "model", type: "select", currentValue: current.model, options: [{ value: "other" }, { value: neon }] },
          { id: "thought_level", type: "select", currentValue: current.thought_level,
            options: ["low", "medium", "high"].map(value => ({ value })) },
          { id: "mode", type: "select", currentValue: current.mode, options: [{ value: "default" }, { value: "auto" }] },
        ],
      })
      const events: string[] = []
      const prompts: unknown[][] = []
      const bridge = new SessionBridgeManager(makeMockCtx(), directory, undefined, {
        discoverModels: async () => [], readPreamble: () => undefined,
        createProc: () => ({
          ...relayAgent, isClosed: false, authenticate: async () => ({}), dispose: async () => {},
          newSession: async () => ({
            sessionId: "acp-neon", ...receipt(),
            models: {
              currentModelId: current.model,
              availableModels: ["other", `${neon}-medium`, `${neon}-high`].map(modelId => ({ modelId })),
            },
          }),
          setModel: async () => { events.push("legacy model") },
          setMode: async () => { events.push("legacy mode") },
          setConfigOption: async (_sid: string, key: keyof typeof current, value: string) => {
            events.push(`${key}=${value}`)
            if (scenario === "rejected model") throw new Error("SYNTHETIC_PRIVATE_DETAIL")
            current[key] = value
            if (scenario === "contradictory model") return { ...receipt(), models: { currentModelId: "other" } }
            return receipt()
          },
          prompt: async (_sid: string, blocks: unknown[]) => {
            prompts.push(blocks)
            events.push(`prompt:${current.model}:${current.thought_level}:${current.mode}`)
            return { stopReason: "end_turn" }
          },
        } as any),
      })
      try {
        await bridge.setMode(sessionID, "default")
        const lm = bridge.createLanguageModel(neon)
        let sequence = 0
        const turn = async (text: string) => {
          const id = `msg_neon_${++sequence}`
          const content = [{ type: "text" as const, text }]
          const messages = [{ role: "user" as const, id, content }]
          const { request } = bridge.steering.begin(sessionID, messages)
          bridge.steering.stageHarnessContext(sessionID, request, { agent: "build", systemText: "", tools: {} })
          const ids = bridge.steering.project(sessionID, request, messages, [{ sessionID, id, type: "user" }])
          expect(ids).toEqual([id])
          const headers: Record<string, string> = {}
          const model = { providerID: ACP_PROVIDER_ID, id: neon, ...(variant === undefined ? {} : { variant }) }
          await Effect.runPromise(hook.fn({ sessionID, agent: "build", kind: "primary", model, headers }))
          expect(headers["x-opencode-request-kind"]).toBe("primary")
          expect(headers["x-opencode-variant"]).toBe(variant ?? "")
          const { stream } = await lm.doStream({
            headers, prompt: [{ role: "user", content }],
            providerOptions: { [ACP_PROVIDER_ID]: { acpRequest: request, acpDeliveredUserIds: ids } },
          })
          return readAllParts(stream)
        }
        const first = await turn("First")
        expect(first.at(-1)?.finishReason?.raw).toBe(expected ? "end_turn" : "acp_preflight_failed")
        if (!expected) {
          expect(first.filter(p => p.type === "error")).toHaveLength(0)
          expect(first.at(-1)?.finishReason).toMatchObject({ unified: "stop", raw: "acp_preflight_failed" })
          const message = first.filter(p => p.type === "text-delta").map(p => p.delta).join("")
          if (variant === "xhigh") {
            expect(current.model).toBe(neon)
            expect(message).toContain("ACP thought level is not available for this model.")
          } else if (scenario === "rejected model") {
            expect(message).toMatch(/model selection request (?:failed|was rejected|rejected)/i)
          }
          expect(message).toContain("Your prompt was not sent.")
          expect(JSON.stringify([first, bridge.getState(sessionID)])).not.toContain("SYNTHETIC_PRIVATE_DETAIL")
          expect(events).toEqual([`model=${neon}`])
          return
        }
        const dispatch = `prompt:${neon}:${expected}:default`
        const configured = [`model=${neon}`, `thought_level=${expected}`, dispatch]
        expect(events).toEqual(configured)
        expect((await turn("Follow-up")).at(-1)?.finishReason?.raw).toBe("end_turn")
        expect(events).toEqual([...configured, dispatch])
        expect(prompts).toEqual(["First", "Follow-up"].map(text => [{ type: "text", text }]))
      } finally {
        await bridge.disposeAll()
      }
    })
  })

  const acpTurn = () => ({
    role: "assistant",
    content: [
      { type: "text", text: "LEAD" },
      { type: "tool-call", id: "c1", name: "acp_run_command", input: { CommandLine: "echo CMD" }, providerExecuted: true },
      { type: "tool-result", id: "c1", name: "acp_run_command", result: { type: "text", value: "OUT" }, providerExecuted: true },
    ],
  })

  for (const hook of ["compaction", "generate", "title"] as const) {
    test(`${hook}: ACP-hosted tool calls are rewritten as text for a non-ACP model only`, async () => {
      await withPluginHooks(async (regs) => {
        expect(unscoped(regs, hook)).toHaveLength(1)
        const run = (input: any) => Effect.runPromise(unscoped(regs, hook)[0].fn(input))

        const other: any[] = [{ role: "user", content: [{ type: "text", text: "U" }] }, acpTurn()]
        await run({ model: { providerID: "anthropic" }, messages: other })
        expect(other[1].content).toHaveLength(1)
        expect(other[1].content[0].type).toBe("text")
        expect(other[1].content[0].text).toContain("[Antigravity tool call `acp_run_command`")
        expect(other[1].content[0].text).toContain("[Antigravity tool `acp_run_command` result: OUT]")

        const own: any[] = [acpTurn()]
        await run({ model: { providerID: ACP_PROVIDER_ID }, messages: own })
        expect(own[0].content).toHaveLength(3)
        expect(own[0].content[1].type).toBe("tool-call")
      })
    })
  }

  test("title: the ACP-scoped local title hook keeps working next to the unscoped sanitizer", async () => {
    await withPluginHooks(async (regs) => {
      const scoped = regs.filter((r) => r.name === "title" && r.opts?.providerID === ACP_PROVIDER_ID)
      expect(scoped).toHaveLength(1)
      const input: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "text", text: "  Hello   world " }] }] }
      await Effect.runPromise(scoped[0].fn(input))
      expect(input.result).toBe("Hello world")
    })
  })

  test("title: an image- or file-only first user message gets a local 'Attachment' title", async () => {
    await withPluginHooks(async (regs) => {
      const scoped = regs.find((r) => r.name === "title" && r.opts?.providerID === ACP_PROVIDER_ID)!
      const image: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "file", mediaType: "image/png", data: "QUFBQQ==" }] }] }
      await Effect.runPromise(scoped.fn(image))
      expect(image.result).toBe("Attachment")

      const empty: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [] }] }
      await Effect.runPromise(scoped.fn(empty))
      expect(empty.result).toBeUndefined()

      const blank: any = { model: { providerID: ACP_PROVIDER_ID }, messages: [{ role: "user", content: [{ type: "text", text: "   " }] }] }
      await Effect.runPromise(scoped.fn(blank))
      expect(blank.result).toBeUndefined()

      const textFirst: any = {
        model: { providerID: ACP_PROVIDER_ID },
        messages: [{ role: "user", content: [{ type: "file", mediaType: "image/png", data: "QUFBQQ==" }, { type: "text", text: "describe it" }] }],
      }
      await Effect.runPromise(scoped.fn(textFirst))
      expect(textFirst.result).toBe("describe it")
    })
  })

  test("data: URIs with several parameters are decoded; non-base64 and remote data stay placeholders", () => {
    const prompt: any = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "image/png", filename: "param.png", data: "data:image/png;charset=utf-8;base64,QUFBQQ==" },
          { type: "file", mediaType: "image/png", filename: "plain.png", data: "data:image/png;base64,QUFBQQ==" },
          { type: "file", mediaType: "image/svg+xml", filename: "inline.svg", data: "data:image/svg+xml,<svg/>" },
          { type: "file", mediaType: "image/png", filename: "remote.png", data: "https://example.com/remote.png" },
        ],
      },
    ]
    expect(buildThinAcpPromptBlocks(prompt)).toEqual([
      { type: "image", data: "QUFBQQ==", mimeType: "image/png" },
      { type: "image", data: "QUFBQQ==", mimeType: "image/png" },
      { type: "text", text: "[Attached file: inline.svg (image/svg+xml)]" },
      { type: "text", text: "[Attached file: remote.png (image/png)]" },
    ])
  })

  describe("session_info_update titles", () => {
    afterEach(() => {
      resetSharedCatalogForTests()
    })

    const DEFAULT_TITLE = "New session - 2026-01-02T03:04:05.678Z"

    function makeTitleBridge(opts: {
      currentTitle: () => string | undefined
      updates: Array<string | string[]>
      updateImpl?: (title: string) => Effect.Effect<void, Error>
    }) {
      const applied: string[] = []
      const attempts: string[] = []
      const ctx = makeMockCtx()
      ctx.session.get = () => Effect.succeed({ title: opts.currentTitle(), location: { directory } })
      ctx.session.update = ({ title }: { title: string }) =>
        Effect.suspend(() => {
          attempts.push(title)
          return opts.updateImpl?.(title) ?? Effect.void
        }).pipe(Effect.tap(() => Effect.sync(() => void applied.push(title))))
      let turn = 0
      const bridge = new SessionBridgeManager(ctx, directory, undefined, {
        createProc: ({ onUpdate }) =>
          ({
            isClosed: false,
            initialize: async () => ({}),
            authenticate: async () => ({}),
            newSession: async () => ({ sessionId: "acp-title-1" }),
            resumeSession: async (params: any) => ({ sessionId: params.sessionId }),
            setModel: async () => {},
            setMode: async () => {},
            setConfigOption: async () => {},
            closeSession: async () => {},
            notifyCancel: () => {},
            cancel: async () => {},
            prompt: async (sid: string) => {
              const titles = [opts.updates[turn++] ?? []].flat()
              for (const title of titles) onUpdate?.(sid, { sessionUpdate: "session_info_update", title })
              return { stopReason: "end_turn" }
            },
            dispose: async () => {},
          }) as any,
      })
      const runTurn = async (sessionID: string) => {
        const lm = bridge.createLanguageModel("gemini-4-neon")
        const res = await lm.doStream({
          prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
          headers: { "x-opencode-session-id": sessionID },
        } as any)
        await readAllParts(res.stream)
      }
      return { bridge, applied, attempts, runTurn }
    }

    test("replaces the placeholder title but never a title the user set", async () => {
      for (const [current, expected] of [
        [DEFAULT_TITLE, ["Agy Title"]],
        [undefined, ["Agy Title"]],
        ["My renamed session", []],
        [`  ${DEFAULT_TITLE}`, []],
      ] as const) {
        const { bridge, applied, runTurn } = makeTitleBridge({ currentTitle: () => current, updates: ["Agy Title"] })
        await runTurn("ses-title-a")
        await Effect.runPromise(Effect.sleep(0))
        expect(applied).toEqual([...expected])
        await bridge.disposeAll()
      }
    })

    test("a failed title update is retried by the next identical suggestion", async () => {
      let fail = true
      const { bridge, applied, attempts, runTurn } = makeTitleBridge({
        currentTitle: () => DEFAULT_TITLE,
        updates: ["Same Title", "Same Title", "Same Title"],
        updateImpl: () => (fail ? Effect.fail(new Error("update failed")) : Effect.void),
      })
      await runTurn("ses-title-b")
      await Effect.runPromise(Effect.sleep(0))
      expect(attempts).toEqual(["Same Title"])
      expect(applied).toEqual([])
      fail = false
      await runTurn("ses-title-b")
      await Effect.runPromise(Effect.sleep(0))
      expect(attempts).toEqual(["Same Title", "Same Title"])
      expect(applied).toEqual(["Same Title"])
      // Once applied, a third identical suggestion is deduplicated.
      await runTurn("ses-title-b")
      await Effect.runPromise(Effect.sleep(0))
      expect(attempts).toHaveLength(2)
      await bridge.disposeAll()
    })

    test("resetSession lets the same suggestion apply again", async () => {
      const { bridge, applied, runTurn } = makeTitleBridge({
        currentTitle: () => DEFAULT_TITLE,
        updates: ["Reset Title", "Reset Title"],
      })
      await runTurn("ses-title-c")
      await waitFor(() => applied.length === 1)
      expect(applied).toEqual(["Reset Title"])
      await bridge.resetSession("ses-title-c")
      await runTurn("ses-title-c")
      await waitFor(() => applied.length === 2)
      expect(applied).toEqual(["Reset Title", "Reset Title"])
      await bridge.disposeAll()
    })

    test("suggestions that arrive while an update is running are dropped, so an older title cannot overwrite a newer one", async () => {
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      const { bridge, applied, attempts, runTurn } = makeTitleBridge({
        currentTitle: () => DEFAULT_TITLE,
        updates: [["First Title", "First Title", "Second Title"]],
        updateImpl: () => Effect.promise(() => gate),
      })
      await runTurn("ses-title-d")
      await waitFor(() => attempts.length > 0)
      expect(attempts).toEqual(["First Title"])
      release()
      await waitFor(() => applied.length === 1)
      expect(applied).toEqual(["First Title"])
      await bridge.disposeAll()
    })

    test("resetSession clears a stuck title update so new suggestions apply again", async () => {
      let release!: () => void
      const gate = new Promise<void>((r) => (release = r))
      let calls = 0
      const { bridge, applied, attempts, runTurn } = makeTitleBridge({
        currentTitle: () => DEFAULT_TITLE,
        updates: ["Stuck Title", "Fresh Title"],
        updateImpl: () => (calls++ === 0 ? Effect.promise(() => gate) : Effect.void),
      })
      await runTurn("ses-title-e")
      await waitFor(() => attempts.length > 0)
      expect(attempts).toEqual(["Stuck Title"])
      // The first update hangs with the flag set; a reset must not leave the session muted forever.
      await bridge.resetSession("ses-title-e")
      await runTurn("ses-title-e")
      await waitFor(() => applied.length === 1)
      expect(attempts).toEqual(["Stuck Title", "Fresh Title"])
      expect(applied).toEqual(["Fresh Title"])
      release()
      await bridge.disposeAll()
    })
  })
})

describe("session/resume results and errors, cached catalog on empty discovery", () => {
  afterEach(() => {
    resetSharedCatalogForTests()
  })

  const SID = "ses-resume"
  const KEY = `antigravity-acp:session:${SID}`
  const acpError = (code: number, data?: unknown) => Object.assign(new Error(`acp error ${code}`), { acpCode: code, acpData: data })

  function makeResumeBridge(resume: (params: any) => Promise<any>, extra?: { newSession?: () => Promise<any>; onCatalogChanged?: () => void; onSetModel?: (bridge: SessionBridgeManager) => Promise<void>; removeFails?: boolean }) {
    const holder: { bridge?: SessionBridgeManager } = {}
    const store = new Map<string, unknown>([[KEY, stored("acp-stored")]])
    const ctx: any = makeMockCtx()
    ctx.storage = {
      get: (k: string) => Effect.succeed(store.get(k)),
      set: (k: string, v: unknown) => Effect.sync(() => void store.set(k, v)),
      remove: (k: string) => (extra?.removeFails ? Effect.fail(new Error("remove failed")) : Effect.sync(() => void store.delete(k))),
    }
    const calls = { resume: 0, newSession: 0, prompts: [] as string[] }
    const bridge = new SessionBridgeManager(ctx, directory, undefined, {
      onCatalogChanged: extra?.onCatalogChanged,
      createProc: () =>
        ({
          isClosed: false,
          initialize: async () => ({}),
          authenticate: async () => ({}),
          newSession: async () => {
            calls.newSession++
            return extra?.newSession ? extra.newSession() : { sessionId: "acp-fresh" }
          },
          resumeSession: async (params: any) => {
            calls.resume++
            return resume(params)
          },
          setModel: async () => {
            await extra?.onSetModel?.(holder.bridge!)
          },
          setMode: async () => {},
          setConfigOption: async () => {},
          closeSession: async () => {},
          notifyCancel: () => {},
          cancel: async () => {},
          prompt: async (sid: string) => {
            calls.prompts.push(sid)
            return { stopReason: "end_turn" }
          },
          dispose: async () => {},
        }) as any,
    })
    holder.bridge = bridge
    const turn = async () => {
      const lm = bridge.createLanguageModel("gemini-4-neon")
      const res = await lm.doStream({
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
        headers: { "x-opencode-session-id": SID },
      } as any)
      return readAllParts(res.stream)
    }
    return { bridge, store, calls, turn }
  }

  test("an empty `{}` session/resume result keeps the stored session", async () => {
    for (const result of [{}, { sessionId: "" }, { sessionId: undefined }]) {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => result)
      const parts = await turn()
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(calls.newSession).toBe(0)
      expect(calls.prompts).toEqual(["acp-stored"])
      expect(store.get(KEY)).toEqual(stored("acp-stored"))
      await bridge.disposeAll()
    }
  })

  test("a resume result that names a session id uses that id", async () => {
    const { bridge, store, calls, turn } = makeResumeBridge(async () => ({ sessionId: "acp-renamed" }))
    await turn()
    expect(calls.newSession).toBe(0)
    expect(calls.prompts).toEqual(["acp-renamed"])
    expect(store.get(KEY)).toEqual(stored("acp-renamed"))
    await bridge.disposeAll()
  })

  const UNREADABLE = "Failed to read session acp-stored; retry, or load it with session/load"
  for (const [code, message] of [
    [-32002, "Resource not found"],
    [-32601, "Method not found"],
    [-32603, UNREADABLE],
  ] as const) {
    test(`resume error ${code} (${message.slice(0, 22)}...) falls back to session/new`, async () => {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => {
        throw Object.assign(new Error(`${message} (ACP code ${code})`), { acpCode: code })
      })
      const parts = await turn()
      expect(parts.find((p) => p.type === "finish")?.finishReason?.unified).toBe("stop")
      expect(calls.newSession).toBe(1)
      expect(calls.prompts).toEqual(["acp-fresh"])
      expect(store.get(KEY)).toEqual(stored("acp-fresh"))
      await bridge.disposeAll()
    })
  }

  const finalErrors: Array<[string, () => Error]> = [
    ["authentication required (-32000)", () => acpError(-32000)],
    ["an unrelated internal error (-32603)", () => Object.assign(new Error("Internal error (ACP code -32603)"), { acpCode: -32603 })],
    ["structured quota error", () => acpError(-32603, { status: "RESOURCE_EXHAUSTED" })],
    ["request timeout (no ACP code)", () => new Error("ACP request session/resume timed out")],
  ]
  for (const [label, makeErr] of finalErrors) {
    test(`resume failure with ${label} is not turned into a new conversation`, async () => {
      const { bridge, store, calls, turn } = makeResumeBridge(async () => {
        throw makeErr()
      })
      // A rejected stream would make OpenCode Core retry the model call (up to 10 times), so the failure is a local status message.
      const parts = await turn()
      const text = parts.filter((p) => p.type === "text-delta").map((p) => p.delta).join("")
      expect(text).toContain("Could not resume the Antigravity session")
      expect(text).toContain("/agy-reset")
      expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("resume_failed")
      expect(calls.resume).toBe(1)
      expect(calls.newSession).toBe(0)
      expect(calls.prompts).toEqual([])
      expect(store.get(KEY)).toEqual(stored("acp-stored")) // the stored conversation is kept for the next attempt
      await bridge.disposeAll()
    })
  }

  test("a resume failure on the stale-install retry also ends the turn with a local status message", async () => {
    let reset = false
    const { bridge, store, calls, turn } = makeResumeBridge(
      async () => {
        if (calls.resume === 1) return {}
        throw acpError(-32000)
      },
      {
        // A reset that lands during setModel makes the first install stale; its storage removal fails, so the stored id stays.
        removeFails: true,
        onSetModel: async (b) => {
          if (reset) return
          reset = true
          await b.resetSession(SID)
        },
      },
    )
    const parts = await turn()
    expect(parts.find((p) => p.type === "finish")?.finishReason?.raw).toBe("resume_failed")
    expect(calls.resume).toBe(2)
    expect(calls.prompts).toEqual([])
    expect(store.get(KEY)).toEqual(stored("acp-stored"))
    await bridge.disposeAll()
  })

  test("hasLiveModelCatalog is true only for an advertised model list", () => {
    expect(hasLiveModelCatalog(undefined)).toBe(false)
    expect(hasLiveModelCatalog({})).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [] } })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "mode", options: [{ value: "x" }] }] })).toBe(false)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [] }] })).toBe(false)
    expect(hasLiveModelCatalog({ models: { availableModels: [{ modelId: "m1" }] } })).toBe(true)
    expect(hasLiveModelCatalog({ configOptions: [{ id: "model", options: [{ value: "m1" }] }] })).toBe(true)
  })

  test("a resume result without a model list does not replace the live catalog with the fallback list", async () => {
    let changed = 0
    const { bridge, store, turn } = makeResumeBridge(
      async () => ({ sessionId: "acp-stored", configOptions: [{ id: "mode", options: [{ value: "default" }] }] }),
      { onCatalogChanged: () => void changed++ },
    )
    const live: AcpDiscoveredModel[] = [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", family: "gemini-4-neon", defaultAcpModelId: "gemini-4-neon", variants: [] },
    ]
    store.set("antigravity-acp:model-catalog:v1", { updatedAt: Date.now(), models: live })
    await bridge.loadCachedModels()
    expect(bridge.getModels()).toEqual(live)
    await turn()
    expect(changed).toBe(0)
    expect(bridge.getModels()).toEqual(live)
    await bridge.disposeAll()
  })

  test("discoverAcpModels returns no models, not the fallback list, when the session result advertises none", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-discover-"))
    try {
      const bin = path.join(dir, "fake-agy.mjs")
      fs.writeFileSync(
        bin,
        `import readline from "node:readline"
const rl = readline.createInterface({ input: process.stdin })
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n")
rl.on("line", (line) => {
  const m = JSON.parse(line)
  if (m.method === "session/new") reply(m.id, { sessionId: "probe-1" })
  else if (m.method === "initialize") reply(m.id, { protocolVersion: 1, agentCapabilities: {} })
  else reply(m.id, {})
})
`,
      )
      // The runtime that runs the tests runs the stub, so no `bun` or `node` on PATH is needed.
      const launcher = path.join(dir, "fake-agy")
      fs.writeFileSync(launcher, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(bin)}\n`, { mode: 0o755 })
      expect(await discoverAcpModels(dir, { binaryPath: launcher })).toEqual([])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
