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
  const toasts: { kind: string; args: string[] }[] = []
  const commands: Record<string, any> = {}
  const Disposing = signal()
  const Server = {
    async RpcAsync(rpc: string, method: string, input: any, options: any) {
      calls.push({ rpc, method, input, options })
      if (replies.length) return replies.shift()!()
      return { ok: true, json: { output: { sessionID: session.id, modelCount: 3 } } }
    },
  }
  const toast = (kind: string) => (...args: string[]) => {
    messages.push(args.join(" "))
    toasts.push({ kind, args })
  }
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
      Composer: { Model: () => model }, Toast: { Info: toast("info"), Error: toast("error"), Success: toast("success") },
    },
    AddCommand(spec: any) { commands[spec.slash.name] = spec },
  })
  return { session, model, calls, messages, toasts, replies, commands, Disposing }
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

test("reload reports verified discovery as success, inside and outside ACP", async () => {
  for (const active of [true, false]) {
    const h = host()
    if (!active) h.model.providerId = "other"
    h.replies.push(() => ({ ok: true, json: { output: { modelCount: 5, refreshed: true } } }))
    await h.commands["agy-reload"].run()
    expect(h.toasts).toEqual([{ kind: "success", args: ["5 Antigravity models available"] }])
  }
})

test("reload reports unverified discovery without success, inside and outside ACP", async () => {
  for (const active of [true, false]) {
    const h = host()
    if (!active) h.model.providerId = "other"
    h.replies.push(() => ({ ok: true, json: { data: { output: { modelCount: 3, refreshed: false } } } }))
    await h.commands["agy-reload"].run()
    expect(h.toasts).toEqual([{
      kind: "info",
      args: [
        "Could not verify a new model list; using the previous list",
        "3 Antigravity models available",
      ],
    }])
    expect(h.toasts.some(t => t.kind === "success")).toBe(false)
  }
})

test("reload rejects a non-boolean refreshed flag, inside and outside ACP", async () => {
  for (const active of [true, false]) {
    const h = host()
    if (!active) h.model.providerId = "other"
    h.replies.push(() => ({ ok: true, json: { output: { modelCount: 3, refreshed: "yes" } } }))
    await h.commands["agy-reload"].run()
    expect(h.toasts).toEqual([{
      kind: "error",
      args: active
        ? ["ACP action failed", "Check the session status and try again when idle."]
        : ["Could not reload Antigravity models"],
    }])
  }
})

test("reload with zero models is accurate Info, never Success, inside and outside ACP", async () => {
  for (const refreshed of [true, false, undefined] as const) {
    for (const active of [true, false]) {
      const h = host()
      if (!active) h.model.providerId = "other"
      const output: Record<string, unknown> = { modelCount: 0 }
      if (refreshed !== undefined) output.refreshed = refreshed
      h.replies.push(() => ({ ok: true, json: active ? { output } : { data: { output } } }))
      await h.commands["agy-reload"].run()
      expect(h.toasts).toEqual([{
        kind: "info",
        args: [
          "No verified Antigravity models available",
          refreshed === false
            ? "Could not verify a model list; check the Antigravity CLI sign-in and try /agy-reload again."
            : "Check the Antigravity CLI sign-in and try /agy-reload again.",
        ],
      }])
      expect(h.toasts.some(t => t.kind === "success")).toBe(false)
      expect(h.messages.join(" ")).not.toContain("using the previous list")
    }
  }
})

test("reload rejects counts that are not nonnegative integers, inside and outside ACP", async () => {
  const outputs: Record<string, unknown>[] = [
    { modelCount: -1, refreshed: true },
    { modelCount: 1.5, refreshed: true },
    { modelCount: 0.5, refreshed: true },
    { modelCount: Number.NaN, refreshed: true },
    { modelCount: Number.POSITIVE_INFINITY, refreshed: true },
    { modelCount: "3", refreshed: true },
    { modelCount: null, refreshed: true },
    { refreshed: true },
  ]
  for (const output of outputs) {
    for (const active of [true, false]) {
      const h = host()
      if (!active) h.model.providerId = "other"
      h.replies.push(() => ({ ok: true, json: { output } }))
      await h.commands["agy-reload"].run()
      expect(h.toasts).toEqual([{
        kind: "error",
        args: active
          ? ["ACP action failed", "Check the session status and try again when idle."]
          : ["Could not reload Antigravity models"],
      }])
    }
  }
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
