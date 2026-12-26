import { expect, mock, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough } from "node:stream"
import { setImmediate as tick } from "node:timers/promises"
import {
  AcpProcess, AcpProtocolError, buildModelCatalog, discoverAcpModels, hasLiveModelCatalog, resolveAcpModelTarget, type AcpProcessOptions,
} from "../src/acp-client.js"
import { AcpSessionConfig } from "../src/acp-config.js"

const cwd = "/synthetic"
const sessionId = "session-α"
const server = { type: "http", name: "oc", url: "http://example.invalid/mcp", headers: [] } as const
const image = { type: "image", data: "YQ==", mimeType: "image/png" } as const
const agentCapabilities = {
  mcpCapabilities: { http: true },
  promptCapabilities: { image: true },
  sessionCapabilities: { resume: {}, close: {} },
}
const permission = {
  sessionId,
  toolCall: { toolCallId: "tool-1", title: "Edit" },
  options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }],
}
const form = {
  mode: "form", sessionId, message: "Choose",
  requestedSchema: {
    type: "object",
    properties: { q1: { type: "array", items: { anyOf: [{ const: "x", title: "X" }] } } },
  },
}
const selected = { outcome: "selected", optionId: "yes" } as const
const cancelled = { outcome: { outcome: "cancelled" } }
const answer = { action: "accept" as const, content: { q1: ["x"] } }

function wire(options: Partial<AcpProcessOptions> = {}) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null,
    kill: mock((): boolean => { child.emit("exit", 0, null); return true }),
  })
  const sent: any[] = []
  child.stdin.on("data", (line) => sent.push(JSON.parse(line.toString())))
  const proc = new AcpProcess({ cwd, ...options }, child as unknown as ChildProcessWithoutNullStreams)
  function bytes(text: string) {
    const buffer = Buffer.from(text)
    for (let i = 0; i < buffer.length; i += 3) child.stdout.write(buffer.subarray(i, i + 3))
  }
  const send = (fields: object) => bytes(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n")
  const reply = (id: number | string, result: unknown) => send({ id, result })
  async function init(caps: unknown = agentCapabilities) {
    const p = proc.initialize()
    reply(1, { protocolVersion: 1, agentCapabilities: caps })
    await p
  }
  return { proc, child, sent, bytes, send, reply, init }
}

test("fragmented v1 transcript negotiates HTTP, image, close and resume; drains a late final update", async () => {
  const onUpdate = mock((_id: string, _update: unknown) => {})
  const { proc, child, sent, init, reply, bytes } = wire({ onUpdate })
  await init()
  expect(sent[0]).toMatchObject({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } },
  } })
  expect(sent[0].params.clientCapabilities).toEqual({ elicitation: { form: {} } })
  const create = proc.newSession({ cwd, mcpServers: [server] })
  reply(2, { sessionId })
  expect(await create).toEqual({ sessionId })
  const close = proc.closeSession(sessionId)
  reply(3, {})
  await close
  const resume = proc.resumeSession({ cwd, sessionId, mcpServers: [server] })
  reply(4, {})
  expect(await resume).toEqual({})
  const prompt = proc.prompt(sessionId, [image])
  reply(5, { stopReason: "end_turn" })
  await prompt
  const update = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "끝 🎉" } }
  bytes(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }))
  child.stdout.emit("end")
  expect(onUpdate).toHaveBeenCalledWith(sessionId, update)
  expect(sent.slice(1).map(({ method, params }) => [method, params])).toEqual([
    ["session/new", { cwd, mcpServers: [server] }],
    ["session/close", { sessionId }],
    ["session/resume", { sessionId, cwd, mcpServers: [server] }],
    ["session/prompt", { sessionId, prompt: [image] }],
  ])
})

test("incompatible or absent versions close the connection before any next request", async () => {
  for (const protocolVersion of [2, 1.1, "1", undefined, null]) {
    const { proc, child, sent, reply } = wire()
    const pending = proc.initialize()
    reply(1, { protocolVersion, agentCapabilities })
    await expect(pending).rejects.toBeInstanceOf(AcpProtocolError)
    expect(proc.isClosed).toBe(true)
    expect(child.kill).toHaveBeenCalledTimes(1)
    await expect(proc.newSession({ cwd })).rejects.toBeInstanceOf(AcpProtocolError)
    expect(sent).toHaveLength(1)
  }
})

test("unadvertised and incorrectly typed features are disabled, including on a fresh connection", async () => {
  for (const caps of [{}, {
    mcpCapabilities: { http: 1 }, promptCapabilities: { image: "true" },
    sessionCapabilities: { resume: true, close: [] }, loadSession: true,
  }]) {
    const { proc, init, sent } = wire()
    await init(caps)
    expect([proc.supportsResume, proc.supportsClose, proc.supportsImages, proc.supportsHttpMcp])
      .toEqual([false, false, false, false])
    await expect(proc.resumeSession({ cwd, sessionId })).rejects.toBeInstanceOf(AcpProtocolError)
    await expect(proc.newSession({ cwd, mcpServers: [server] })).rejects.toBeInstanceOf(AcpProtocolError)
    await expect(proc.prompt(sessionId, [image])).rejects.toBeInstanceOf(AcpProtocolError)
    await proc.closeSession(sessionId)
    expect(sent).toHaveLength(1)
  }
})

test("session methods reject invalid identifiers, relative paths and malformed results", async () => {
  const { proc, init, sent, reply } = wire()
  await init()
  await expect(proc.newSession({ cwd: "relative" })).rejects.toBeInstanceOf(AcpProtocolError)
  await expect(proc.resumeSession({ cwd, sessionId: " " })).rejects.toBeInstanceOf(AcpProtocolError)
  await expect(proc.prompt("", [])).rejects.toBeInstanceOf(AcpProtocolError)
  expect(sent).toHaveLength(1)
  for (const result of [null, [], {}, { sessionId: 1 }, { sessionId: "  " }]) {
    const p = proc.newSession({ cwd })
    reply(sent.length, result)
    await expect(p).rejects.toBeInstanceOf(AcpProtocolError)
  }
  for (const result of [false, [], { sessionId: "other" }]) {
    const p = proc.resumeSession({ cwd, sessionId })
    reply(sent.length, result)
    await expect(p).rejects.toBeInstanceOf(AcpProtocolError)
  }
  const p = proc.prompt(sessionId, [])
  reply(sent.length, {})
  await expect(p).rejects.toBeInstanceOf(AcpProtocolError)
})

test("grouped selects and legacy model values compose without coercing malformed options", () => {
  const model = { id: "model", type: "select", options: [
    { group: "family", name: "Family", options: [{ value: "base", name: "Base" }] },
  ] }
  const result = {
    configOptions: [model, { id: "thought_level", options: [{ value: "medium" }, { value: "low" }] }],
    models: { availableModels: [{ modelId: "base-low" }, { modelId: "base-medium" }] },
  }
  expect(hasLiveModelCatalog(result)).toBe(true)
  expect(buildModelCatalog(result).map((m) => [m.id, ...m.variants.map((v) => v.id)]))
    .toEqual([["base", "medium", "low"]])
  expect(hasLiveModelCatalog({ configOptions: [{ ...model, options: [{ name: "bad" }] }] })).toBe(false)
})

function configOnly(effort: string) {
  return [
    { type: "select", category: "model", id: "engine", name: "Model", currentValue: "main",
      options: [{ value: "main", name: "Main" }, { value: "other", name: "Other" }] },
    { type: "select", category: "thought_level", id: "budget", name: "Thinking", currentValue: effort,
      options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
  ]
}

test("config-only efforts belong to the current model and use the advertised custom ID", async () => {
  const { proc, init, reply, sent } = wire()
  await init()
  const create = proc.newSession({ cwd })
  reply(2, { sessionId, configOptions: configOnly("high") })
  const setup = await create
  expect(hasLiveModelCatalog(setup)).toBe(true)
  const models = buildModelCatalog(setup)
  expect(models.map((m) => [m.id, ...m.variants.map((v) => v.id)])).toEqual([["main", "low", "high"], ["other"]])
  expect(resolveAcpModelTarget(models, "main").thoughtLevel).toBeUndefined()
  const target = resolveAcpModelTarget(models, "main", "low")
  expect(target).toEqual({ baseModelId: "main", acpModelId: "main", thoughtLevel: "low" })
  const cfg = new AcpSessionConfig(setup)
  const applied = cfg.applyModel(proc, sessionId, target, () => {})
  expect(sent[2]).toMatchObject({ method: "session/set_config_option", params: { sessionId, configId: "budget", value: "low" } })
  reply(3, { configOptions: configOnly("low") })
  await applied
  const unknown = resolveAcpModelTarget(models, "main", "unsupported")
  expect(unknown).toEqual({ baseModelId: "main", acpModelId: "main", thoughtLevel: "unsupported" })
  await expect(cfg.applyModel(proc, sessionId, unknown, () => {})).rejects.toThrow()
  expect(sent).toHaveLength(3)
})

test("mixed catalogs keep advertised AGY IDs without inventing IDs for separate effort choices", () => {
  const models = buildModelCatalog({
    configOptions: configOnly("high"),
    models: { availableModels: [{ modelId: "main-low" }, { modelId: "other-medium" }] },
  })
  expect(resolveAcpModelTarget(models, "main", "low").acpModelId).toBe("main-low")
  expect(resolveAcpModelTarget(models, "main", "high").acpModelId).toBe("main")
  expect(models[1].variants.map((v) => v.id)).toEqual(["medium"])
  for (const baseModelId of ["other", "unlisted"]) {
    expect(resolveAcpModelTarget(models, baseModelId, "high"))
      .toEqual({ baseModelId, acpModelId: baseModelId, thoughtLevel: "high" })
  }
})

test("legacy exact config IDs outrank category aliases when building the catalog", () => {
  const configOptions = [
    ...configOnly("low"),
    { id: "model", currentValue: "legacy", options: [{ value: "legacy" }] },
    { id: "thought_level", currentValue: "medium", options: [{ value: "medium" }] },
  ]
  const catalog = buildModelCatalog({ configOptions })
  expect(catalog.map((m) => [m.id, ...m.variants.map((v) => v.id)])).toEqual([["legacy", "medium"]])
})

test("only an advertised combined legacy model is sent for an explicit effort", async () => {
  const { proc, init, sent, reply } = wire()
  await init()
  const create = proc.newSession({ cwd })
  reply(2, {
    sessionId,
    configOptions: [configOnly("high")[0]],
    models: { currentModelId: "main", availableModels: [{ modelId: "main" }, { modelId: "main-low" }] },
  })
  const setup = await create
  const models = buildModelCatalog(setup)
  const cfg = new AcpSessionConfig(setup)
  const apply = (level: string) => cfg.applyModel(proc, sessionId, resolveAcpModelTarget(models, "main", level), () => {})
  await expect(apply("unknown")).rejects.toThrow()
  expect(sent).toHaveLength(2)
  const applying = apply("low")
  expect(sent[2]).toMatchObject({ method: "session/set_model", params: { sessionId, modelId: "main-low" } })
  reply(3, {})
  await applying
})

test("a same-chunk config notification reverting the setter wins before its promise continuation", async () => {
  const cfg = new AcpSessionConfig({ configOptions: configOnly("high") })
  const { proc, init, child, sent } = wire({
    onUpdate: (sid, update) => {
      if (sid === sessionId && update.sessionUpdate === "config_option_update") cfg.update(update.configOptions)
    },
  })
  await init()
  const target = { baseModelId: "main", acpModelId: "main", thoughtLevel: "low" }
  const applying = cfg.applyModel(proc, sessionId, target, () => {})
  expect(sent[1]).toMatchObject({ method: "session/set_config_option", params: { sessionId, configId: "budget", value: "low" } })
  const response = { id: 2, result: { configOptions: configOnly("low") } }
  const update = { sessionUpdate: "config_option_update", configOptions: configOnly("high") }
  const notification = { method: "session/update", params: { sessionId, update } }
  child.stdout.write([response, notification].map((m) => JSON.stringify({ jsonrpc: "2.0", ...m })).join("\n") + "\n")
  await expect(applying).rejects.toThrow()
  const verify = cfg.applyModel(proc, sessionId, { ...target, thoughtLevel: "high" }, () => {})
  expect(sent).toHaveLength(2)
  await verify
})

test("string IDs never resolve numeric RPCs; malformed input and unknown calls do not leak", async () => {
  const logs: unknown[] = []
  const onUpdate = mock(() => {})
  const { proc, sent, bytes, send, reply } = wire({ onLog: (...args) => logs.push(args), onUpdate })
  const p = proc.prompt(sessionId, [])
  bytes("null\n[]\n42\n{private-fixture\n")
  reply("1", { stopReason: "cancelled" })
  send({ method: "private-fixture" })
  send({ method: "session/update", params: { sessionId: 1, update: { sessionUpdate: "x" } } })
  send({ id: "1", method: "private-fixture" })
  send({ id: 1, method: "private-fixture" })
  expect(proc["pending"].size).toBe(1)
  expect(sent.slice(1)).toEqual(["1", 1].map((id) => ({
    id, jsonrpc: "2.0", error: { code: -32601, message: "Method not found" },
  })))
  expect(onUpdate).not.toHaveBeenCalled()
  expect(JSON.stringify(logs)).not.toContain("private-fixture")
  reply(1, { stopReason: "end_turn" })
  expect(await p).toEqual({ stopReason: "end_turn" })
})

test("malformed live responses reject synchronously at the wire boundary", async () => {
  for (const fields of [{}, { jsonrpc: "1.0", result: {} }, { error: "private-fixture" },
    { error: { code: "1", message: "private-fixture" } }, { result: {}, error: null },
    { method: "x", result: {} }]) {
    const { proc, send } = wire()
    const p = proc.prompt(sessionId, [])
    send({ id: 1, ...fields })
    expect(proc["pending"].size).toBe(0)
    await expect(p).rejects.toBeInstanceOf(AcpProtocolError)
  }
})

test("authentication errors cannot impersonate success or echo agent data", async () => {
  for (const code of [-32000, -32601, -1]) {
    const { proc, send, sent } = wire()
    const p = proc.authenticate({ methodId: "oauth-personal" })
    send({ id: 1, error: { code, message: "already authenticated private-fixture", data: "private-fixture" } })
    await expect(p).rejects.toBeInstanceOf(AcpProtocolError)
    const error = await p.catch((e) => e)
    expect(String(error) + JSON.stringify(error)).not.toContain("private-fixture")
    expect(sent).toHaveLength(1)
  }
})

test("only session/close treats an unknown session as already closed", async () => {
  const { proc, init, sent, send } = wire()
  await init()
  const missing = { code: -32002, message: "Session not found" }
  const closed = proc.closeSession(sessionId)
  send({ id: 2, error: missing })
  expect(await closed).toEqual({})
  for (const code of [-32000, -32601, -32603]) {
    const p = proc.closeSession(sessionId)
    send({ id: sent.length, error: { code, message: "Session not found" } })
    await expect(p).rejects.toMatchObject({ acpCode: code })
  }
  const p = proc.resumeSession({ cwd, sessionId })
  send({ id: sent.length, error: missing })
  await expect(p).rejects.toMatchObject({ acpCode: -32002 })
})

test("discovery keeps its catalog after a failed optional close", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-discovery-"))
  try {
    const binaryPath = path.join(dir, "fake-discovery")
    fs.writeFileSync(binaryPath, `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin })
rl.on("line", line => {
  const { id, method } = JSON.parse(line)
  const reply = { jsonrpc: "2.0", id }
  if (method === "initialize") {
    reply.result = { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } }
  } else if (method === "session/new") {
    reply.result = { sessionId: "discovery", models: { availableModels: [{ modelId: "synthetic" }] } }
  } else if (method === "session/close") {
    require("node:fs").writeFileSync("close-attempted", "yes")
    reply.error = { code: -32603, message: "Close failed" }
  }
  process.stdout.write(JSON.stringify(reply) + "\\n")
})
`, { mode: 0o755 })
    const catalog = await discoverAcpModels(dir, { binaryPath })
    expect(catalog.map((m) => m.id)).toEqual(["synthetic"])
    expect(fs.existsSync(path.join(dir, "close-attempted"))).toBe(true)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test("an advertised auth list restricts methods before any auth request; absent list retains explicit auth", async () => {
  for (const authMethods of [[{ id: "oauth-personal", name: "Google" }], []]) {
    const { proc, sent, reply } = wire()
    const pending = proc.initialize()
    reply(1, { protocolVersion: 1, agentCapabilities, authMethods })
    await pending
    await expect(proc.authenticate({ methodId: "gemini-api-key", apiKey: "synthetic-only" }))
      .rejects.toThrow("does not offer the selected authentication method")
    expect(sent).toHaveLength(1)
  }
  for (const authMethods of [undefined, [{ id: "oauth-personal", name: "Google" }]]) {
    const { proc, sent, reply } = wire()
    const pending = proc.initialize()
    reply(1, { protocolVersion: 1, agentCapabilities, authMethods })
    await pending
    const auth = proc.authenticate({ methodId: "oauth-personal" })
    expect(sent[1].params).toEqual({ methodId: "oauth-personal" })
    reply(2, {})
    expect(await auth).toEqual({})
  }
})

test("a matching terminal-only method cannot be invoked through authenticate", async () => {
  const { proc, sent, reply } = wire()
  const pending = proc.initialize()
  reply(1, { protocolVersion: 1, agentCapabilities, authMethods: [
    { type: "terminal", id: "oauth-personal", name: "Terminal sign in", args: ["--login"] },
  ] })
  await pending
  await expect(proc.authenticate({ methodId: "oauth-personal" })).rejects.toBeInstanceOf(AcpProtocolError)
  expect(sent).toHaveLength(1)
})

test("ordinary OAuth prompt makes synchronous and later RPC errors private without losing breaker signals", async () => {
  const { proc, child, sent, init, reply, send } = wire()
  await init()
  const auth = proc.authenticate({ methodId: "oauth-personal" })
  reply(2, {})
  await auth
  const create = proc.newSession({ cwd, mcpServers: [] })
  reply(3, { sessionId })
  await create
  expect(sent[1].params).toEqual({ methodId: "oauth-personal" })
  expect(sent[2].params.mcpServers).toEqual([])

  const text = "synthetic-prompt-marker"
  const echo = `${text} ${cwd}/example ${sessionId}`
  async function fail(request: () => Promise<unknown>, code: number, prefix = "", fields = {}) {
    child.stdin.once("data", (line) => send({
      id: JSON.parse(line.toString()).id,
      error: { code, message: prefix + echo, data: { detail: echo, code: 88888777, status: text, ...fields } },
    }))
    const err = await request().catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    for (const value of [String(err), JSON.stringify(err)]) {
      for (const marker of [text, cwd, sessionId, "88888777"]) expect(value).not.toContain(marker)
    }
    return err
  }
  const prompt = () => proc.prompt(sessionId, [{ type: "text", text }])
  const mode = () => proc.setMode(sessionId, "default")
  expect((await fail(prompt, 88888777)).message).toBe("ACP request failed")
  expect((await fail(mode, 88888777)).message).toBe("ACP request failed")
  // Batch 4: unrelated data must not veto a valid current_mode_update.
  expect((await fail(mode, -32603)).acpData).toBeUndefined()
  expect((await fail(mode, -32603, "Permission denied: ")).message).toMatch(/refus/i)
  for (const code of [403, 429]) {
    const err = await fail(prompt, code, code === 429 ? "PERMISSION_DENIED " : "RESOURCE_EXHAUSTED ")
    expect(err.acpData).toEqual({ code })
    expect(err.message).toContain(`(code ${code})`)
    const conflict = await fail(prompt, code, "", { code: code === 403 ? 429 : 403 })
    expect(conflict.acpData).toEqual({ code: 403 })
    expect(conflict.message).toContain("(code 403)")
  }
  const quota = { status: "RESOURCE_EXHAUSTED", code: 429 }
  const err = await fail(prompt, -32603, "PERMISSION_DENIED ", quota)
  expect(err.acpData).toEqual(quota)
  expect(err.message).not.toMatch(/PERMISSION_DENIED|\(code 403\)/i)
  expect((await fail(mode, -32601)).acpCode).toBe(-32601)
  expect(await fail(mode, -32000)).toBeInstanceOf(AcpProtocolError)
  expect((await fail(mode, -32002)).acpCode).toBe(-32002)
})

test("private auth and relay values never surface in later errors; breaker fields survive", async () => {
  for (const source of ["auth", "relay"]) {
    const { proc, send, reply, init } = wire()
    await init()
    const marker = "synthetic-private-value"
    const setup = source === "auth"
      ? proc.authenticate({ methodId: "gemini-api-key", apiKey: marker })
      : proc.newSession({ cwd, mcpServers: [{ ...server, headers: [{ name: "Authorization", value: `Bearer ${marker}` }] }] })
    reply(2, source === "auth" ? {} : { sessionId })
    await setup
    const p = proc.prompt(sessionId, [])
    send({ id: 3, error: {
      code: -32603, message: `failed: ${marker}`,
      data: { status: "RESOURCE_EXHAUSTED", code: 429, [marker]: [{ detail: marker }] },
    } })
    const err = await p.catch((e) => e)
    expect(err).toBeInstanceOf(Error)
    expect(err.acpCode).toBe(-32603)
    expect(err.acpData).toEqual({ status: "RESOURCE_EXHAUSTED", code: 429 })
    expect(String(err) + JSON.stringify(err)).not.toContain(marker)
    const next = proc.prompt(sessionId, [])
    send({ id: 4, error: { code: 88888777, message: marker, data: { status: "PERMISSION_DENIED", code: 403 } } })
    const rejected = await next.catch((e) => e)
    expect(rejected.acpData).toEqual({ status: "PERMISSION_DENIED", code: 403 })
    expect(String(rejected) + JSON.stringify(rejected)).not.toMatch(/synthetic-private-value|88888777/)
  }
})

test("permission requires an owned live turn, valid request and explicit offered option", async () => {
  for (const choice of [undefined, { ...selected, optionId: "unknown" }, selected]) {
    const handler = mock(async () => choice!)
    const { proc, send, sent, reply } = wire({ onPermissionRequest: choice ? handler : undefined })
    const method = "session/request_permission"
    send({ id: 0, method, params: permission })
    const p = proc.prompt(sessionId, [])
    send({ id: 1, method, params: { ...permission, sessionId: "other" } })
    send({ id: 2, method, params: { ...permission, options: [...permission.options, ...permission.options] } })
    send({ id: "1", method, params: permission })
    await tick()
    expect(handler).toHaveBeenCalledTimes(choice ? 1 : 0)
    const results = sent.filter((m) => m.result).map((m) => m.result)
    expect(results).toEqual([cancelled, cancelled, cancelled, choice === selected ? { outcome: selected } : cancelled])
    reply(1, { stopReason: "end_turn" })
    await p
  }
})

test("direct permission handlers cannot select a persistent allow or deny", async () => {
  const handler = mock(async () => selected)
  const { proc, send, sent, reply } = wire({ onPermissionRequest: handler })
  const p = proc.prompt(sessionId, [])
  for (const kind of ["allow_always", "reject_always"]) {
    const options = [{ ...permission.options[0], kind }]
    send({ id: kind, method: "session/request_permission", params: { ...permission, options } })
  }
  await tick()
  expect(sent.slice(1).map((m) => m.result)).toEqual([cancelled, cancelled])
  expect(handler).not.toHaveBeenCalled()
  const options = [{ ...permission.options[0], kind: "allow_always" },
    { optionId: "no", name: "Deny", kind: "reject_once" }]
  send({ id: "mixed", method: "session/request_permission", params: { ...permission, options } })
  await tick()
  expect(handler).toHaveBeenCalledTimes(1)
  expect(sent[3].result).toEqual(cancelled)
  reply(1, { stopReason: "end_turn" })
  await p
})

test("request-scoped forms cancel without forwarding; malformed scopes and URL mode reject", async () => {
  const onElicitation = mock(async () => answer)
  const onLog = mock(() => {})
  const { proc, sent, send, reply } = wire({ onElicitation, onLog })
  const p = proc.prompt(sessionId, [])
  const method = "elicitation/create"
  const params = { mode: form.mode, message: form.message, requestedSchema: form.requestedSchema }
  for (const requestId of [1, "private-request-id"]) {
    send({ id: sent.length, method, params: { ...params, requestId } })
  }
  const invalid = [{}, { requestId: false }, { requestId: " " }, { requestId: 2, sessionId },
    { requestId: 2, toolCallId: "tool" }, { requestId: 2, mode: "url" }]
  for (const scope of invalid) send({ id: sent.length, method, params: { ...params, ...scope } })
  await tick()
  expect(sent.slice(1, 3).map((m) => m.result)).toEqual([{ action: "cancel" }, { action: "cancel" }])
  expect(sent.slice(3).map((m) => m.error.code)).toEqual(invalid.map(() => -32602))
  expect(JSON.stringify(sent)).not.toContain("private-request-id")
  expect(onElicitation).not.toHaveBeenCalled()
  expect(onLog).not.toHaveBeenCalled()
  reply(1, { stopReason: "end_turn" })
  await p
})

test("elicitation accepts only explicit forms, and only returns supported answers", async () => {
  const onElicitation = mock(async () => answer)
  const { proc, send, sent, reply } = wire({ onElicitation })
  const p = proc.prompt(sessionId, [])
  const method = "elicitation/create"
  for (const mode of ["url", undefined]) send({ id: sent.length, method, params: { ...form, mode } })
  send({ id: "valid", method, params: form })
  await tick()
  expect(onElicitation).toHaveBeenCalledTimes(1)
  expect(sent.slice(1, 3).map((m) => m.error.code)).toEqual([-32602, -32602])
  expect(sent[3].result).toEqual(answer)
  onElicitation.mockImplementation(async () => ({ ...answer, content: { q1: ["unknown"] } }))
  send({ id: "invalid", method, params: form })
  await tick()
  expect(sent[4].result).toEqual({ action: "cancel" })
  reply(1, { stopReason: "end_turn" })
  await p
})

test("cancel is a notification; pending permission and form each cancel once despite late success", async () => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { proc, send, sent, reply } = wire({
    onPermissionRequest: async () => { await gate; return selected },
    onElicitation: async () => { await gate; return answer },
  })
  const p = proc.prompt(sessionId, [])
  send({ id: "1", method: "session/request_permission", params: permission })
  send({ id: 1, method: "elicitation/create", params: form })
  expect(sent).toHaveLength(1)
  expect(await proc.cancel(sessionId)).toBe(true)
  release()
  await tick()
  expect(sent.slice(1)).toEqual([
    { jsonrpc: "2.0", id: "1", result: cancelled },
    { jsonrpc: "2.0", id: 1, result: { action: "cancel" } },
    { jsonrpc: "2.0", method: "session/cancel", params: { sessionId } },
  ])
  send({ id: 2, method: "session/request_permission", params: permission })
  expect(sent[4].result).toEqual(cancelled)
  reply(1, { stopReason: "cancelled" })
  expect(await p).toEqual({ stopReason: "cancelled" })
})
