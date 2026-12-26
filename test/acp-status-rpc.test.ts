import { expect, spyOn, test } from "bun:test"
import { Effect, JsonSchema, Schema, SchemaRepresentation, Stream } from "effect"
import plugin from "../src/index.js"
import { AcpRpc } from "../src/rpc.js"
import { SessionBridgeManager } from "../src/session-bridge.js"

const sessionID = "synthetic-session"
const location = { directory: "/synthetic" }
const call = { error: (type: string, message: string, data: unknown) => ({ type, message, data }) }

// The v2.6.7 core RPC implementation uses Effect's draft 2020-12 codec.
function encode(schema: JsonSchema.JsonSchema, value: unknown) {
  const doc = JsonSchema.fromSchemaDraft2020_12(schema)
  return Schema.encodeSync(Schema.make(SchemaRepresentation.fromJsonSchemaDocument(doc).ast))(value)
}

async function fixture(
  run: (bridge: SessionBridgeManager, handlers: any, hooks: Map<string, Function>, events: unknown[]) => Promise<void>,
  support: "events" | "missing" | "reject" = "events",
  observe: {
    storageGet?: (key: string) => Effect.Effect<unknown>
    sessionGet?: () => void
  } = {},
) {
  let bridge!: SessionBridgeManager
  let handlers: any
  const hooks = new Map<string, Function>()
  const events: unknown[] = []
  const cache = spyOn(SessionBridgeManager.prototype, "loadCachedModels").mockImplementation(async function (
    this: SessionBridgeManager,
  ) {
    bridge = this
    return { stale: false, changed: false }
  })
  const ctx = {
    location,
    storage: {
      get: (key: string) => observe.storageGet ? observe.storageGet(key) : Effect.succeed(undefined),
      remove: () => Effect.void,
      set: () => Effect.void,
    },
    provider: { transform: () => Effect.void },
    aisdk: { hook: () => Effect.void },
    session: {
      hook: (name: string, fn: Function) => Effect.sync(() => { hooks.set(name, fn) }),
      ...(observe.sessionGet
        ? { get: () => { observe.sessionGet?.(); return Effect.succeed({ location }) } }
        : {}),
    },
    event: { subscribe: () => Stream.empty },
    rpc: {
      register: (definition: typeof AcpRpc, methods: unknown) => {
        expect(definition).toBe(AcpRpc)
        handlers = methods
        if (support === "missing") return Effect.void
        return Effect.succeed({
          events: {
            emit: (name: keyof typeof AcpRpc.events, data: unknown) => support === "reject"
              ? Effect.fail("offline")
              : Effect.sync(() => {
                  events.push({
                    type: `rpc.${definition.id}.${name}`,
                    location,
                    data: encode(definition.events[name].schema, data),
                  })
                }),
          },
        })
      },
    },
  }
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      yield* (plugin as any).effect(ctx)
      yield* Effect.promise(() => run(bridge, handlers, hooks, events))
    })))
  } finally {
    cache.mockRestore()
  }
}

test("registered status snapshots and session-only invalidations use the public RPC contract", async () => {
  await fixture(async (bridge, rpc, hooks, events) => {
    const input = { sessionID, kind: "prompt", agent: "mock", headers: {}, model: { variant: "test" } }
    await Effect.runPromise(hooks.get("model.request")!(input))
    expect(input.headers).toMatchObject({ "x-opencode-session-id": sessionID, "x-opencode-variant": "test" })
    await Effect.runPromise(rpc.setMode({ sessionID, mode: "plan" }, call))
    await Effect.runPromise(Effect.sleep(0))
    expect(events).toEqual([{ type: "rpc.antigravity-acp.stateChanged", location, data: { sessionID } }])
    const state = async () => encode(AcpRpc.methods.getState.output, await Effect.runPromise(rpc.getState({ sessionID }, call)))
    expect(await state()).toMatchObject({ phase: null, waitMs: null, firstUpdateMs: null, mode: "plan" })
    const session = (bridge as any).sessions.get(sessionID)
    try {
      session.proc = { isClosed: false }
      session.acpSessionId = "test"
      session.occupancy = { contextUsed: 937500, contextSize: 1000000 }
      expect(await state()).toMatchObject(session.occupancy)
      session.proc.isClosed = true
      expect((await state()).contextUsed).toBeUndefined()
      session.proc = session.acpSessionId = undefined
      session.stopSetup = () => {}
      expect(await state()).toMatchObject({ phase: "preparing", waitMs: null })
      session.stopSetup = undefined
      session.activeTurn = { dispatchedAt: performance.now() }
      expect(await state()).toMatchObject({ phase: "waiting", waitMs: expect.any(Number), firstUpdateMs: null })
      session.firstUpdateMs = 123
      expect(await state()).toMatchObject({ phase: "started", waitMs: null, firstUpdateMs: 123 })
    } finally {
      session.stopSetup = undefined
      session.activeTurn = undefined
    }
    expect(await state()).toMatchObject({ phase: null, waitMs: null, firstUpdateMs: 123 })
    const reset = await Effect.runPromise(rpc.resetSession({ sessionID }, call))
    expect(reset).toMatchObject({ phase: null, firstUpdateMs: null, busy: false })
    expect("setCodeMode" in AcpRpc.methods).toBe(false)
  })
})

test("reset refuses a live turn without interruption", async () => {
  await fixture(async (bridge, rpc) => {
    const session = (bridge as any).getOrCreateSession(sessionID)
    const turn = { dispatchedAt: performance.now() }
    const request = rpc.resetSession({ sessionID }, call)
    session.activeTurn = turn
    try {
      const failure = await Effect.runPromise(Effect.flip(request))
      expect(failure).toEqual({ type: "unavailable", message: expect.stringContaining("stop it first"), data: {} })
      expect(encode(AcpRpc.methods.resetSession.errors.unavailable, {})).toEqual({})
      expect(session.activeTurn).toBe(turn)
      expect(session.startGeneration).toBe(0)
    } finally {
      session.activeTurn = undefined
      session.settlingOwner = undefined
    }
  })
})

test.each(["missing", "reject"] as const)("event support: %s does not break hooks or RPC", async (support) => {
  await fixture(async (_, rpc, hooks, events) => {
    const input = { sessionID, kind: "primary", agent: "mock", headers: {}, model: { variant: "test" } }
    await Effect.runPromise(hooks.get("model.request")!(input))
    expect(input.headers).toMatchObject({
      "x-opencode-session-id": sessionID,
      "x-opencode-request-kind": "primary",
      "x-opencode-variant": "test",
    })
    const state = await Effect.runPromise(rpc.setMode({ sessionID, mode: "plan" }, call))
    expect(state).toMatchObject({ sessionID, mode: "plan" })
    expect(events).toEqual([])
  }, support)
})

test("warmSession RPC leaves a cached harness snapshot alone", async () => {
  await fixture(async (bridge, rpc) => {
    bridge.updateContextSnapshot(sessionID, {
      systemText: "cached stale persona",
      agent: "build",
      tools: { execute: { description: "Run code", input: { type: "object" } } },
    })
    expect(bridge.getState(sessionID).relayedToolCount).toBe(1)
    const warm = spyOn(bridge, "warmSession").mockImplementation(async () => bridge.getState(sessionID))
    try {
      const harnessState = await Effect.runPromise(rpc.warmSession({ sessionID }, call))
      expect(warm.mock.calls).toEqual([])
      expect(harnessState).toMatchObject({ sessionID, starting: false, connected: false, acpSessionId: null })
      expect(encode(AcpRpc.methods.warmSession.output, harnessState)).toMatchObject({ sessionID, starting: false })
    } finally {
      warm.mockRestore()
    }
  })
})
