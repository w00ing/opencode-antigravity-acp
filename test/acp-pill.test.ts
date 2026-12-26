import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const id = "antigravity-acp"
const type = `rpc.${id}.stateChanged`
const source = readFileSync(new URL("../gui/init.js", import.meta.url), "utf8")

function signal() {
  const listeners = new Set<(arg: any) => void>()
  return {
    listeners,
    Connect(fn: (arg: any) => void) {
      listeners.add(fn)
      return { Disconnect: () => listeners.delete(fn) }
    },
    fire(arg?: any) {
      for (const fn of listeners) fn(arg)
    },
  }
}

function host() {
  const session = { id: "one", directory: "/project", serverId: "remote", busy: false, status: "idle" }
  const model = { providerId: id }
  const state = {
    mode: "auto", busy: false, connected: true, modelCount: 3,
    phase: null as string | null, waitMs: null as number | null, firstUpdateMs: null as number | null,
  }
  const Changed = signal(), RoutedChanged = signal(), Connected = signal(), events = signal(), Disposing = signal()
  const calls: any[] = [], messages: string[] = [], replies: (() => any)[] = []
  const commands: Record<string, any> = {}
  const jobs = new Map<() => any, number>()
  const task = {
    defer(fn: () => any) { return task.delay(0, fn) },
    delay(seconds: number, fn: () => any) { jobs.set(fn, seconds); return fn },
    cancel(fn: () => any) { jobs.delete(fn) },
  }
  async function step() {
    const fn = jobs.keys().next().value
    if (!fn) throw Error("No pending task")
    jobs.delete(fn)
    await fn()
  }
  async function flush() {
    for (let i = 0; i < 10 && [...jobs.values()].includes(0); i++) await step()
    expect([...jobs.values()]).not.toContain(0)
  }
  const Server = {
    Connected,
    OnEvent(prefix: string, options: any) {
      expect(prefix).toBe(type)
      expect(options.server).toBe(session.serverId)
      return events
    },
    async RpcAsync(rpc: string, method: string, input: any, options: any) {
      calls.push({ rpc, method, input, options })
      if (replies.length) return replies.shift()!()
      if (method === "setMode") state.mode = input.mode
      if (method === "resetSession") state.firstUpdateMs = null
      return { ok: true, json: { output: { sessionID: session.id, ...state } } }
    },
  }
  const toast = (...args: string[]) => messages.push(args.join(" "))
  let pill: any, redraws = 0
  const mod = { exports: null as any }
  // Evaluate the shipped CommonJS entry without loading a real plugin host.
  new Function("require", "module", "task", source)((name: string) => {
    expect(name).toBe("@opencode/plugin")
    return { defineWindow: (setup: any) => setup }
  }, mod, task)
  mod.exports({
    Disposing,
    services: {
      Server, Sessions: { Routed: () => session, Changed, RoutedChanged },
      Composer: { Model: () => model }, Toast: { Info: toast, Error: toast, Success: toast },
    },
    AddComposerPill(spec: any) { pill = spec; return { Refresh: () => redraws++ } },
    AddCommand(spec: any) { commands[spec.slash.name] = spec },
  })
  const show = () => pill.show({ sessionId: session.id, directory: session.directory })
  const row = (key: string) => show().rows.find((item: any) => item.id === key)
  const emit = (patch = {}) => events.fire({
    type, serverId: session.serverId, directory: session.directory, data: { sessionID: session.id }, ...patch,
  })
  return { show, row, emit, session, model, state, calls, messages, replies, jobs, commands, step, flush,
    Changed, RoutedChanged, Connected, events, Disposing, redraws: () => redraws }
}

test("package exports the shipped native pill manifest", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(pkg.files).toContain("gui")
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
  const manifest = Bun.TOML.parse(readFileSync(new URL("../gui/plugin.toml", import.meta.url), "utf8"))
  expect(manifest).toMatchObject({ id, contract: "1.22", entry: "init.js", capabilities: ["server-rpc"] })
})

test("pending warm never gates reads or overwrites a newer or released session", async () => {
  for (const release of [false, true]) {
    const h = host()
    const warm = Promise.withResolvers<any>()
    h.replies.push(() => warm.promise)
    h.show()
    const pending = h.step()
    await h.flush()
    expect(h.show().label).toContain("Connected")
    h.session.busy = h.state.busy = true
    h.Changed.fire(h.session)
    await h.flush()
    expect(h.show().label).toContain("Running")
    Object.assign(h.state, { phase: "waiting", waitMs: 21000 })
    for (let i = 0; i < 20; i++) h.emit()
    await h.flush()
    expect(h.show().label).toContain("Waiting · 21s+")
    h.session.busy = false
    Object.assign(h.state, { busy: false, phase: null, waitMs: null, firstUpdateMs: 22000 })
    h.Changed.fire(h.session)
    await h.flush()
    expect(h.show().label).toContain("Connected")
    if (release) {
      h.model.providerId = "other"
      h.show()
    }
    const redraws = h.redraws()
    warm.resolve({ ok: true, json: { output: { sessionID: "one", busy: true, mode: "plan" } } })
    await pending
    expect(h.redraws()).toBe(redraws)
    expect(h.show()?.label).toBe(release ? undefined : "ACP · Auto · Connected")
    expect(h.jobs.size).toBe(0)
    expect(h.calls.map(c => c.method)).toEqual(["warmSession", "getState", "getState", "getState", "getState"])
  }
})

test("native pill: only ACP warms, repeated renders coalesce, no idle polling", async () => {
  const h = host()
  h.model.providerId = "other"
  expect(h.show()).toBeUndefined()
  expect(h.commands["agy-reset"].enabled()).toBe(false)
  expect(h.jobs.size + h.calls.length + h.events.listeners.size).toBe(0)
  h.model.providerId = id
  for (let i = 0; i < 50; i++) h.show()
  expect(h.calls).toHaveLength(0)
  await h.flush()
  expect(h.calls.map(c => c.method)).toEqual(["warmSession", "getState"])
  expect(h.calls[0]).toMatchObject({ rpc: id, input: { sessionID: "one" }, options: { directory: "/project", server: "remote" } })
  expect(h.show().label).toContain("Connected")
  expect(h.show().title).toContain("Connected")
  expect(h.jobs.size).toBe(0)
  h.model.providerId = "other"
  h.show()
  h.emit()
  h.Connected.fire(true)
  expect(h.events.listeners.size + h.jobs.size).toBe(0)
})

test("native pill shows measured agy occupancy and accepts decreases after a checkpoint", async () => {
  const h = host()
  Object.assign(h.state, { contextUsed: 900000, contextSize: 1000000 })
  h.show()
  await h.flush()
  expect(h.show().label).toContain("90%")
  expect(h.row("context").detail).toContain("900000 / 1000000")
  Object.assign(h.state, { contextUsed: 10000 })
  h.emit()
  await h.flush()
  expect(h.show().label).toContain("1%")
  Object.assign(h.state, { contextUsed: undefined, contextSize: undefined })
  h.emit()
  await h.flush()
  expect(h.show().label).not.toContain("%")
})

test("early slash commands give retry guidance; explicit reload off-provider never warms or subscribes", async () => {
  const h = host()
  await h.commands["agy-reset"].run()
  await h.commands["agy-reload"].run()
  expect(h.messages).toHaveLength(2)
  expect(h.messages.every(message => message.includes("try again"))).toBe(true)
  expect(h.calls).toHaveLength(0)
  h.model.providerId = "other"
  expect(h.commands["agy-reload"].enabled()).toBe(true)
  await h.commands["agy-reload"].run()
  expect(h.calls).toHaveLength(1)
  expect(h.calls[0]).toMatchObject({ method: "reloadModels", input: {}, options: { server: "remote", directory: "/project" } })
  expect(h.jobs.size + h.events.listeners.size).toBe(0)
})

test("without opening a menu or receiving RPC events: connected → host busy → server busy → idle", async () => {
  const h = host()
  h.show()
  await h.flush()
  expect(h.show().label).toContain("Connected")
  h.session.busy = true
  for (let i = 0; i < 100; i++) h.Changed.fire(h.session)
  await h.flush()
  expect(h.calls.length).toBe(3)
  expect(h.show().label).toContain("Running")
  expect(h.show().title).toContain("Running")
  h.state.busy = true
  h.state.phase = "preparing"
  await h.step()
  await h.flush()
  expect(h.show().label).toContain("Preparing")
  h.state.busy = h.session.busy = false
  h.state.phase = null
  h.Changed.fire(h.session)
  await h.flush()
  expect(h.show().label).toContain("Connected")
  expect(h.jobs.size).toBe(0)
  expect(h.redraws()).toBeGreaterThanOrEqual(3)
})

test("scoped event envelopes, measured wait without a threshold, idle-only reset", async () => {
  const h = host()
  h.show()
  await h.flush()
  const stale = h.row("reset")
  expect(stale).toMatchObject({ label: "Restart from OpenCode history", detail: "/agy-reset" })
  expect(h.row("help").label).toBe("What /agy-reset keeps")
  h.row("help").run()
  expect(h.messages[0]).toMatch(/OpenCode history.*tool results and attachments.*transcript.*not executed again.*reasoning is excluded/)
  expect(h.calls.some(c => c.method === "resetSession")).toBe(false)
  h.emit({ serverId: "local" })
  h.emit({ directory: "/elsewhere" })
  h.emit({ data: { sessionID: "other" } })
  expect(h.jobs.size).toBe(0)
  Object.assign(h.state, { phase: "waiting", waitMs: 19000, busy: true })
  h.emit({ data: { data: { sessionID: "one" } } })
  await h.flush()
  expect(h.show().label).toContain("Waiting")
  expect(h.row("help").detail).toBe("Info")
  h.state.waitMs = 20000
  await h.step()
  await h.flush()
  expect(h.show().label).toContain("Waiting · 20s+")
  expect(h.row("help").detail).toBe("Info")
  expect(h.jobs.size).toBe(0)
  h.row("help").run()
  expect(h.messages[1]).toMatch(/agy-reset.*idle.*OpenCode history.*attachments.*transcript.*excluded/)
  expect(h.row("reset").run).toBeUndefined()
  await stale.run()
  await h.commands["agy-reset"].run()
  expect(h.calls.some(c => c.method === "resetSession")).toBe(false)
  Object.assign(h.state, { phase: null, busy: false, waitMs: null, firstUpdateMs: 21000 })
  h.emit()
  await h.flush()
  expect(h.row("first").detail).toBe("21.0s")
  expect(h.row("help").detail).toBe("Info")
  h.session.status = "waiting-permission"
  await stale.run()
  expect(h.row("reset").run).toBeUndefined()
  h.session.status = "idle"
  await h.row("reset").run()
  await h.flush()
  expect(h.calls.filter(c => c.method === "resetSession")).toHaveLength(1)
  expect(h.row("help").detail).toBe("Info")
})

test("menu modes and slash reload use the scoped RPC contract", async () => {
  const h = host()
  h.show()
  await h.flush()
  expect(h.row("auto").detail).toContain("ask")
  expect(h.show().rows.map((item: any) => item.label)).toEqual([
    "Auto", "Ask", "Accept edits", "Plan", "What /agy-reset keeps",
    "Restart from OpenCode history", "Reload models", "Refresh ACP status",
  ])
  for (const key of ["default", "accept-edits", "plan", "auto"]) {
    await h.row(key).run()
    await h.flush()
    expect(h.row(key).icon).toBe("check")
  }
  await h.commands["agy-reload"].run()
  expect(h.calls.at(-1)).toMatchObject({ method: "reloadModels", input: {} })
})

test("rejected warm/read recover, fallback bounded, reconnect invalidates an in-flight read", async () => {
  const h = host()
  h.replies.push(() => Promise.reject(Error("abort")), () => Promise.reject(Error("abort")))
  h.show()
  await h.flush()
  expect(h.show().label).toContain("Unavailable")
  h.state.busy = true
  expect([...h.jobs.values()]).toEqual([5])
  await h.step()
  await h.flush()
  expect(h.show().label).toContain("Running")
  for (let i = 0; i < 100; i++) h.show()
  expect(h.calls.length).toBe(3)
  expect(h.jobs.size).toBe(0)
  const late = Promise.withResolvers<any>()
  h.replies.push(() => late.promise)
  h.emit()
  const pending = h.step()
  h.Connected.fire(false)
  h.Connected.fire(true)
  h.replies.push(() => ({ ok: true, json: { ...h.state, sessionID: "one", busy: false, mode: "plan" } }))
  await h.flush()
  late.resolve({ ok: true, json: { output: { ...h.state, sessionID: "one" } } })
  await pending
  expect(h.show().label).toContain("Plan · Connected")
  h.Disposing.fire()
  expect(h.events.listeners.size + h.jobs.size).toBe(0)
})

test("events mid-read trigger one trailing snapshot; tab changes discard old answers and handlers", async () => {
  const h = host()
  h.show()
  await h.flush()
  const old = h.row("reset")
  const late = Promise.withResolvers<any>()
  h.replies.push(() => late.promise)
  h.emit()
  const pending = h.step()
  for (let i = 0; i < 50; i++) h.emit()
  late.resolve({ ok: true, json: { output: { ...h.state, sessionID: "one", mode: "plan" } } })
  await pending
  expect(h.show().label).not.toContain("Plan")
  await h.flush()
  expect(h.calls.length).toBe(4)
  const previous = Promise.withResolvers<any>()
  h.replies.push(() => previous.promise)
  h.emit()
  const read = h.step()
  h.session.serverId = "local"
  h.RoutedChanged.fire(h.session)
  h.show()
  await h.flush()
  await old.run()
  previous.resolve({ ok: true, json: { output: { ...h.state, sessionID: "one", mode: "plan" } } })
  await read
  expect(h.show().label).toContain("Auto")
  expect(h.calls.length).toBe(7)
})
