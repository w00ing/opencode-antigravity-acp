import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"

const id = "antigravity-acp"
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
  const calls: any[] = [], messages: string[] = [], replies: (() => any)[] = []
  const commands: Record<string, any> = {}
  const Disposing = signal()
  const Server = {
    async RpcAsync(rpc: string, method: string, input: any, options: any) {
      calls.push({ rpc, method, input, options })
      if (replies.length) return replies.shift()!()
      return { ok: true, json: { output: { sessionID: session.id, modelCount: 3 } } }
    },
  }
  const toast = (...args: string[]) => messages.push(args.join(" "))
  const mod = { exports: null as any }
  // Evaluate the shipped CommonJS entry without loading a real plugin host.
  new Function("require", "module", "task", source)((name: string) => {
    expect(name).toBe("@opencode/plugin")
    return { defineWindow: (setup: any) => setup }
  }, mod, undefined)
  mod.exports({
    Disposing,
    services: {
      Server, Sessions: { Routed: () => session },
      Composer: { Model: () => model }, Toast: { Info: toast, Error: toast, Success: toast },
    },
    AddCommand(spec: any) { commands[spec.slash.name] = spec },
  })
  return { session, model, calls, messages, replies, commands, Disposing }
}

test("package exports the shipped native command manifest", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
  expect(pkg.files).toContain("gui")
  expect(pkg.exports["./gui-experimental"]).toBe("./gui/plugin.toml")
  const manifest = Bun.TOML.parse(readFileSync(new URL("../gui/plugin.toml", import.meta.url), "utf8"))
  expect(manifest).toMatchObject({ id, contract: "1.22", entry: "init.js", capabilities: ["server-rpc"] })
})

test("commands work without a composer contribution, timers, events or warm-up", async () => {
  const h = host()
  expect(Object.keys(h.commands)).toEqual(["agy-reset", "agy-reload"])
  expect(h.commands["agy-reset"].description).toContain("OpenCode history")
  expect(h.commands["agy-reset"].enabled()).toBe(true)
  expect(h.calls).toEqual([])
  await h.commands["agy-reset"].run()
  await h.commands["agy-reload"].run()
  const options = { server: "remote", directory: "/project", timeout: 30 }
  expect(h.calls).toEqual([
    { rpc: id, method: "resetSession", input: { sessionID: "one" }, options },
    { rpc: id, method: "reloadModels", input: {}, options },
  ])
  expect(h.messages[0]).toMatch(/session reset.*history.*attachments.*excluded/)
  expect(h.messages[1]).toContain("3 Antigravity models")
})

test("reload remains available outside ACP, reset does not", async () => {
  const h = host()
  h.model.providerId = "other"
  expect(h.commands["agy-reset"].enabled()).toBe(false)
  expect(h.commands["agy-reload"].enabled()).toBe(true)
  await h.commands["agy-reset"].run()
  h.replies.push(() => ({ ok: true, json: { data: { output: { modelCount: 7 } } } }))
  await h.commands["agy-reload"].run()
  expect(h.calls.map(c => c.method)).toEqual(["reloadModels"])
  expect(h.messages.at(-1)).toContain("7 Antigravity models")
})

test("busy host prevents reset; server refusals and mismatched replies never report success", async () => {
  const h = host()
  const reset = h.commands["agy-reset"].run
  for (const status of ["busy", "waiting-permission", "waiting-question"]) {
    h.session.status = status
    await reset()
    expect(h.messages.at(-1)).toContain("idle")
  }
  expect(h.calls).toHaveLength(0)
  h.session.status = "idle"
  h.replies.push(() => ({ ok: false }), () => ({ ok: true, json: { sessionID: "other" } }))
  await reset()
  await reset()
  expect(h.calls).toHaveLength(2)
  expect(h.messages.slice(-2).every(m => m.includes("failed"))).toBe(true)
})

test.each(["route", "dispose"])("ignore duplicate reset and late result after %s", async change => {
  const h = host()
  const pending = Promise.withResolvers<any>()
  h.replies.push(() => pending.promise)
  const first = h.commands["agy-reset"].run()
  await h.commands["agy-reset"].run()
  expect(h.calls).toHaveLength(1)
  if (change === "route") h.session.id = "two"
  else h.Disposing.fire()
  pending.resolve({ ok: true, json: { sessionID: "one" } })
  await first
  expect(h.messages).toHaveLength(1)
  expect(h.messages[0]).toContain("not ready")
})
