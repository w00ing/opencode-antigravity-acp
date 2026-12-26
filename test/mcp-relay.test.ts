import { expect, test } from "bun:test"
import { McpRelayServer, mcpSchemaSafe, normalizeMcpInputSchema } from "../src/mcp-relay.js"

test("tools/list retains full role guidance, deep schemas and unresolved or recursive references", async () => {
  const roles = Array.from({ length: 40 }, (_, i) => `role-${i}-${"a".repeat(120)}`)
  const description = `Available agents: ${roles.join(", ")}`
  let deep: object = { $ref: "#" }
  for (let i = 0; i < 60; i++) deep = { type: "array", items: deep }
  const tools = [
    { name: "subagent", description, inputSchema: { type: "object", properties: { agent: { enum: roles }, deep } } },
    { name: "external", description, inputSchema: { $ref: "https://example.invalid/tool.json" } },
    { name: "recursive", description, inputSchema: { type: "object", properties: { child: { $ref: "#" } } } },
    { name: "missing", description, inputSchema: { $ref: "#/$defs/absent" } },
  ]
  const server = new McpRelayServer({ getTools: () => tools, callTool: async () => ({ content: [] }) })
  await server.start()
  try {
    const response = await fetch(server.urlForSession("session"), {
      method: "POST", headers: { Authorization: server.authHeaders()[0].value, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    })
    expect(response.status).toBe(200)
    expect((await response.json() as any).result.tools).toEqual(tools)
  } finally {
    await server.stop()
  }
})

test("large catalogs do not expand nested references or impose a node budget", () => {
  const input = {
    type: "object", $defs: { item: { description: "x".repeat(1024 * 1024 + 1) } },
    properties: Object.fromEntries(Array.from({ length: 8200 }, (_, i) => [`f${i}`, { $ref: "#/$defs/item" }])),
  }
  expect(normalizeMcpInputSchema(input)).toBe(input)
  expect(normalizeMcpInputSchema({ type: "object", properties: input.properties }).properties).toBe(input.properties)
})

test("project only argument unions, following local references and guarding cycles", () => {
  const union = { oneOf: [{ properties: { x: { type: "string" } } }, { properties: { y: { type: "number" } } }] }
  const input = { $defs: { union }, $ref: "#/$defs/union" }
  const projected = normalizeMcpInputSchema(input)
  expect(Object.keys(projected.properties)).toEqual(["x", "y"])
  expect(projected.oneOf).toBeUndefined()
  expect(normalizeMcpInputSchema(projected)).toEqual(projected)
  const cycle = { $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } }, $ref: "#/$defs/a" }
  for (const original of [cycle, { anyOf: [cycle, {}], $defs: cycle.$defs },
    { oneOf: [{ $ref: "https://example.invalid/other" }, {}] }, { allOf: [{ type: "object" }] }]) {
    expect(mcpSchemaSafe(original)).toBe(true)
    expect(normalizeMcpInputSchema(original)).toBe(original)
  }
  const circular: any = {}
  circular.self = circular
  expect(mcpSchemaSafe(circular)).toBe(false)
})
