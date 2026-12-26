import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Stream } from "effect"
import * as acpClient from "../src/acp-client.js"
import plugin from "../src/index.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../src/session-bridge.js"

const { buildModelCatalog, FALLBACK_MODELS } = acpClient
const liveID = "gemini-4-carbon"
const models = { availableModels: [{ modelId: liveID, name: "Gemini 4 Carbon" }] }
const homeKey = process.platform === "win32" ? "USERPROFILE" : "HOME"
let directory: string
let root: string
let previous: Record<string, string | undefined>
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-startup-"))
  directory = path.join(root, "workspace")
  fs.mkdirSync(path.join(directory, ".git"), { recursive: true })
  previous = { [homeKey]: process.env[homeKey], AGY_BIN: process.env.AGY_BIN }
  process.env[homeKey] = root
  process.env.AGY_BIN = path.join(root, "missing-binary")
})
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  fs.rmSync(root, { recursive: true, force: true })
})

function context(cache?: unknown) {
  return {
    location: { directory },
    storage: {
      get: (key: string) => Effect.succeed(key === "antigravity-acp:model-catalog:v1" ? cache : undefined),
      set: () => Effect.void,
      remove: () => Effect.void,
    },
    session: { get: () => Effect.succeed({ location: { directory } }), hook: () => Effect.void },
    aisdk: { hook: () => Effect.void },
    rpc: { register: () => Effect.void },
    event: { subscribe: () => Stream.empty },
  }
}

test.each(["missing", "stale", "fresh"])("%s catalog at plugin startup", async (state) => {
  resetSharedCatalogForTests()
  const fresh = state === "fresh"
  const cached = { updatedAt: fresh ? Date.now() : 0, models: [FALLBACK_MODELS[0]] }
  let discoveries = 0
  let reloads = 0
  let transform!: (editor: any) => void
  const visible = () => {
    let ids: string[] = []
    transform({ get: () => undefined, add: ({ models }: any) => { ids = models.map((m: any) => m.id) } })
    return ids
  }
  const ctx = {
    ...context(state === "missing" ? undefined : cached),
    provider: {
      transform: (fn: typeof transform) => Effect.sync(() => { transform = fn }),
      reload: () => Effect.sync(() => { reloads++ }),
    },
  }
  const proto = SessionBridgeManager.prototype
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  let pending: Promise<boolean> | undefined
  const refresh = proto.refreshModelsInBackground
  const discover = spyOn(acpClient, "discoverAcpModels").mockImplementation(async () => {
    discoveries++
    await gate
    return buildModelCatalog({ models })
  })
  const spy = spyOn(proto, "refreshModelsInBackground").mockImplementation(function (this: SessionBridgeManager) {
    return pending = refresh.call(this)
  })
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* (plugin as any).effect(ctx)
      yield* Effect.sleep(0)
      expect(visible()).toEqual((state === "missing" ? FALLBACK_MODELS : cached.models).map((m) => m.id))
      release()
      yield* Effect.promise(async () => await pending)
      yield* Effect.sleep(0)
      expect(discoveries).toBe(fresh ? 0 : 1)
      expect(reloads).toBe(fresh ? 0 : 1)
      expect(visible()).toEqual([fresh ? FALLBACK_MODELS[0].id : liveID])
    })))
  } finally {
    release()
    await pending
    spy.mockRestore()
    discover.mockRestore()
    resetSharedCatalogForTests()
  }
})

test.each(["Code Mode", "Pure ACP"])("session/new updates live catalog in %s", async (mode) => {
  const codeMode = mode === "Code Mode"
  resetSharedCatalogForTests()
  const calls: string[] = []
  let names: string[] | undefined
  const bridge = new SessionBridgeManager(context() as any, directory, undefined, {
    onCatalogChanged: () => calls.push("changed"),
    createProc: () => ({
      supportsHttpMcp: true,
      initialize: async () => calls.push("initialize"),
      authenticate: async () => calls.push("authenticate"),
      newSession: async ({ mcpServers }: any) => {
        calls.push("new")
        names = mcpServers.map((server: any) => server.name)
        return { sessionId: "live", models }
      },
      setMode: async () => {},
      closeSession: async () => {},
      dispose: async () => {},
    }) as any,
  })
  try {
    if (!codeMode) await bridge.setCodeMode("startup", false)
    bridge.updateContextSnapshot("startup", { agent: "build", systemText: "", tools: {} })
    expect(bridge.getModels().some((m) => m.id === liveID)).toBe(false)
    await bridge.warmSession("startup")
    const deadline = Date.now() + 2000
    while (bridge.getState("startup").starting && Date.now() < deadline) await new Promise(r => setTimeout(r, 5))
    expect(bridge.getState("startup")).toMatchObject({ starting: false, connected: true, acpSessionId: "live" })
    expect(calls).toEqual(["initialize", "authenticate", "new", "changed"])
    expect(names).toEqual(codeMode ? ["oc"] : [])
    expect(bridge.getModels().map((m) => m.id)).toEqual([liveID])
  } finally {
    await bridge.disposeAll()
    resetSharedCatalogForTests()
  }
})
