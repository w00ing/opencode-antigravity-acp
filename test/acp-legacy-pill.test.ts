import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { Rpc } from "@opencode/plugin/rpc"

test("legacy bundle contributes only commands and never starts status work", async () => {
  const modules: Record<string, unknown> = {
    "@opencode/plugin/gui": { Plugin: { define: (value: unknown) => value }, Command: "command" },
    "@opencode/plugin/rpc": { Rpc },
  }
  const bundle = readFileSync(new URL("../dist/gui-experimental.cjs", import.meta.url), "utf8")
  const exports: any = {}
  new Function("exports", "require", "setTimeout", "setInterval", bundle)(
    exports, (name: string) => modules[name], undefined, undefined,
  )
  const commands: Record<string, any> = {}
  const calls: any[] = []
  const messages: any[] = []
  const controller = new AbortController()
  const signal = controller.signal
  let status = "running"
  const session = {
    id: "synthetic", directory: "/mock",
    server: { data: { session: { status: () => status } } },
  }
  exports.default.setup({
    add(key: string, value: any) {
      expect(key).toBe("command")
      const command = value()
      commands[command.slash.name] = command
    },
    client: { rpc: () => ({
      resetSession: async (...args: any[]) => { calls.push(["reset", ...args]) },
      reloadModels: async (...args: any[]) => {
        if (signal.aborted) throw new Error("aborted")
        calls.push(["reload", ...args])
        return { modelCount: 5 }
      },
    }) },
    sessions: { current: () => session }, signal,
    toast: { show: (message: any) => messages.push(message) },
  })
  expect(Object.keys(commands)).toEqual(["agy-reset", "agy-reload"])
  await commands["agy-reset"].run()
  expect(calls).toEqual([])
  expect(messages[0].title).toContain("Wait")
  status = "idle"
  await commands["agy-reset"].run()
  await commands["agy-reload"].run()
  const options = { location: { directory: "/mock" }, signal }
  expect(calls).toEqual([
    ["reset", { sessionID: "synthetic" }, options],
    ["reload", {}, options],
  ])
  expect(messages[1].description).toContain("OpenCode history")
  expect(messages[2].description).toContain("5 models")
  controller.abort()
  await commands["agy-reload"].run()
  expect(messages[3]).toMatchObject({ variant: "error", description: "Try /agy-reload again." })
})
