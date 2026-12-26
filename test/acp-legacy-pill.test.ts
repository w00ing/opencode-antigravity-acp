import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Rpc } from "@opencode/plugin/rpc"
import { createSignal, untrack } from "solid-js"

// Exercise only the exported contribution with synthetic host services.
// No window, network, renderer, actual clock, or global module/timer patches.
function fixture(withEvents = true) {
  const timers = new Map<number, { due: number; fn: () => void }>()
  let id = 0
  let now = 0
  function timer(fn: () => void, delay: number) {
    timers.set(++id, { due: now + delay, fn })
    return id
  }
  const clear = (key: number) => timers.delete(key)
  const gui = { Plugin: { define: (value: unknown) => value }, ComposerPill: "pill", Command: "command" }
  let cleanup: (() => void) | undefined
  const modules: Record<string, unknown> = {
    "@opencode/plugin/gui": gui,
    "@opencode/plugin/rpc": { Rpc },
    "solid-js": { createSignal, untrack, onCleanup: (fn: () => void) => { cleanup = fn } },
    "solid-js/web": { template: () => {}, delegateEvents: () => {} },
  }
  const bundle = readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8")
  const exports: any = {}
  new Function("exports", "require", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", bundle)(
    exports, (name: string) => modules[name], { now: () => now }, timer, clear, timer, clear,
  )
  const sessionID = "synthetic"
  const directory = "/mock"
  const counts = { reads: 0, warms: 0, resets: 0, off: 0 }
  const host = { providerID: "other", status: "idle", connected: true }
  const state: any = { sessionID, connected: true, busy: false, mode: "auto", phase: null }
  let listener: ((event: unknown) => void) | undefined
  const rpc = {
    events: withEvents ? {
      on(name: string, fn: typeof listener) {
        expect(name).toBe("stateChanged")
        listener = fn
        return () => { counts.off++; listener = undefined }
      },
    } : undefined,
    getState: async (_: unknown, opts: any) => {
      expect(opts.location.directory).toBe(directory)
      counts.reads++
      return { ...state }
    },
    warmSession: async () => { counts.warms++; return { ...state } },
    resetSession: async () => { counts.resets++; return { ...state } },
  }
  const session = {
    id: sessionID, directory,
    server: { get connected() { return host.connected }, data: { session: { status: () => host.status } } },
  }
  const screen = { composer: { model: () => host } }
  let pill: any
  let reset: any
  const dispose = exports.default.setup({
    add(key: string, value: any) {
      if (key === "pill") pill = value
      if (key === "command" && value().id === "reset") reset = value()
    },
    client: { rpc: () => rpc }, sessions: { current: () => session },
    signal: new AbortController().signal, toast: { show: () => {} },
  })
  return {
    state, host, counts, timers, dispose, reset, rpc,
    show() {
      cleanup?.()
      cleanup = undefined
      return pill.show({ session, screen })
    },
    emit(dir = directory, sid = sessionID) {
      listener?.({ type: "rpc.antigravity-acp.stateChanged", location: { directory: dir }, data: { sessionID: sid } })
    },
    tick(ms = 1000) {
      now += ms
      for (const [key, entry] of [...timers]) {
        if (entry.due > now || !timers.delete(key)) continue
        entry.fn()
      }
    },
  }
}

async function flush() {
  await new Promise<void>((resolve) => queueMicrotask(() => queueMicrotask(resolve)))
}

test("legacy pill follows host activity after warm, even without RPC events", async () => {
  const f = fixture(false)
  expect(f.show()).toBeUndefined()
  expect(f.counts.reads + f.counts.warms).toBe(0)
  f.host.providerID = "antigravity-acp"
  f.show()
  await flush()
  expect(f.show().label).toContain("Connected")
  const initial = f.counts.reads
  f.host.status = "running"
  Object.assign(f.state, { busy: true, phase: "waiting", waitMs: 19_000 })
  for (let i = 0; i < 50; i++) f.show()
  await flush()
  expect(f.show().label).toContain("Waiting · 19s")
  expect(f.counts.reads).toBe(initial + 1)
  f.tick()
  expect(f.show().tone).not.toBe("warning")
  await flush()
  expect(f.counts.reads).toBe(initial + 2)
  expect(f.show().label).toContain("Waiting · 19s")
  f.tick()
  await flush()
  expect(f.counts.reads).toBe(initial + 2)
  f.state.waitMs = 20_000
  f.tick(2000)
  await flush()
  expect(f.show()).toMatchObject({ label: "ACP · Slow start · 20s+", tone: "warning" })
  await f.reset.run()
  expect(f.counts.resets).toBe(0)
  expect(f.counts.reads).toBe(initial + 3)
  f.host.status = "idle"
  Object.assign(f.state, { busy: false, phase: null, waitMs: null })
  f.show()
  await flush()
  expect(f.show().label).toContain("Connected")
  expect(f.timers.size).toBe(0)
  await f.reset.run()
  expect(f.counts.resets).toBe(1)
  expect(f.counts.warms).toBe(1)
  f.dispose()
})

test.each([true, false])("active checks stop after seven reads despite repeated show (events: %s)", async (events) => {
  const f = fixture(events)
  f.host.providerID = "antigravity-acp"
  f.host.status = events ? "running" : ""
  Object.assign(f.state, { busy: true, phase: "waiting", waitMs: 19_000 })
  f.show()
  await flush()
  const initial = f.counts.reads
  for (let i = 0; i < 20; i++) {
    f.tick(60_000)
    await flush()
    expect(f.show().label).toContain("Waiting · 19s")
    await flush()
  }
  expect(f.counts.reads).toBe(initial + 7)
  expect(f.timers.size).toBe(0)
  Object.assign(f.state, { busy: false, phase: null, waitMs: null })
  if (events) f.emit()
  else f.host.status = "running"
  f.show()
  await flush()
  expect(f.counts.reads).toBe(initial + 8)
  f.host.status = "idle"
  f.show()
  await flush()
  expect(f.show().label).toContain("Connected")
  expect(f.timers.size).toBe(0)
  f.dispose()
})

test("events are scoped, coalesced, and released on disconnect or provider switch", async () => {
  const f = fixture()
  f.host.providerID = "antigravity-acp"
  f.show()
  await flush()
  const initial = f.counts.reads
  f.emit("/elsewhere")
  f.emit("/mock", "other")
  await flush()
  expect(f.counts.reads).toBe(initial)
  Object.assign(f.state, { phase: "preparing", waitMs: null, contextUsed: 32768, contextSize: 131072 })
  for (let i = 0; i < 100; i++) f.emit()
  await flush()
  expect(f.show().label).toContain("Preparing")
  expect(f.show().label).toContain("25%")
  expect(f.counts.reads).toBe(initial + 1)
  f.host.connected = false
  expect(f.show().label).toContain("Offline")
  expect(f.counts.off).toBe(1)
  expect(f.timers.size).toBe(0)
  f.host.connected = true
  f.state.phase = "started"
  f.show()
  await flush()
  expect(f.show().label).toContain("Running")
  f.host.providerID = "other"
  expect(f.show()).toBeUndefined()
  await flush()
  expect(f.counts.off).toBe(2)
  expect(f.timers.size).toBe(0)
  f.dispose()
})

test("a disconnected read cannot overwrite the next connection", async () => {
  const f = fixture()
  f.host.providerID = "antigravity-acp"
  const read = f.rpc.getState
  const pending = Promise.withResolvers<any>()
  let signal!: AbortSignal
  f.rpc.getState = async (_, options) => {
    signal = options.signal
    return pending.promise
  }
  f.show()
  await flush()
  f.host.connected = false
  f.show()
  expect(signal.aborted).toBe(true)
  f.host.connected = true
  f.rpc.getState = read
  f.show()
  await flush()
  pending.resolve({ ...f.state, phase: "waiting", waitMs: 45_000 })
  await flush()
  expect(f.show().label).toContain("Connected")
  expect(f.timers.size).toBe(0)
  f.dispose()
})

test("older hosts without events or status refresh only on a later show", async () => {
  const f = fixture(false)
  f.host.status = ""
  f.host.providerID = "antigravity-acp"
  f.show()
  await flush()
  const initial = f.counts.reads
  expect(f.timers.size).toBe(0)
  f.state.busy = true
  f.tick()
  f.tick()
  expect(f.counts.reads).toBe(initial)
  f.show()
  await flush()
  expect(f.show().label).toContain("Running")
  f.dispose()
  expect(f.timers.size).toBe(0)
})
