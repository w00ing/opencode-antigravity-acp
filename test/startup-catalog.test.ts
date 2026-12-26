import { expect, spyOn, test } from "bun:test"
import { Effect, Stream } from "effect"
import { buildModelCatalog, FALLBACK_MODELS } from "../src/acp-client.js"
import plugin from "../src/index.js"
import { resetSharedCatalogForTests, SessionBridgeManager } from "../src/session-bridge.js"

const liveID = "gemini-4-carbon"
const models = { availableModels: [{ modelId: liveID, name: "Gemini 4 Carbon" }] }
const directory = "/mock/startup"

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
  const spy = spyOn(proto, "refreshModelsInBackground").mockImplementation(function (this: SessionBridgeManager) {
    this["discoverModelsFn"] = async () => {
      discoveries++
      await gate
      return buildModelCatalog({ models })
    }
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
    Object.assign(bridge["mcpRelay"], { start: async () => {}, urlForSession: () => "http://mock.invalid", authHeaders: () => [] })
    const session = bridge["getOrCreateSession"]("startup")
    session.codeModeEnabled = codeMode
    expect(bridge.getModels().some((m) => m.id === liveID)).toBe(false)
    await bridge["ensureAcpSession"](session)
    expect(calls).toEqual(["initialize", "authenticate", "new", "changed"])
    expect(names).toEqual(codeMode ? ["oc"] : [])
    expect(bridge.getModels().map((m) => m.id)).toEqual([liveID])
  } finally {
    await bridge.disposeAll()
    resetSharedCatalogForTests()
  }
})
