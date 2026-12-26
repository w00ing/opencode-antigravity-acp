import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { harnessPersona, systemUpdate } from "../src/harness-persona.js"
import { Projection, replyCheckpoint, toolEvidence } from "../src/history-sync.js"
import { normalizeMcpInputSchema } from "../src/mcp-relay.js"
import { auxiliaryPrompt, extractToolResultsFromPrompt } from "../src/history-sanitizer.js"

function context(...instructions: unknown[]) {
  return { metadata: { experimental: { instructions } } }
}

describe("fidelity: harnessPersona", () => {
  test("verbatim: rendered instructions retain example code, type annotations and schema definitions", () => {
    const rules = [
      "Never expose `.env`, passwords, access tokens or private keys.",
      "Example only:\r\nAuthorization: Bearer synthetic-example\r\n\r\nclientSecret: \"fixture-only\"",
      "const token = Symbol()\ninputTokens: {\nmaxTokens: 4096\nCookie: theme=dark",
      "tools.opencode.session.prompt({sessionID: string, accessToken: string, token?: string, clientSecret?: string | null})",
      "type Options = { access_token: string; apiKey: string; refreshToken?: string; credential: unknown }",
      '{"type":"object","properties":{"accessToken":{"type":"string"},"secretKey":{"description":"optional","type":"string"}}}',
      "See /Applications/OpenCode.app/Contents/Resources/opencode-cli and opencode-go/deepseek-v4.1-flash#high.",
    ].join("\n")
    expect(harnessPersona("lead", rules, [])).toContain(rules)
    const schema = { type: "object", properties: {
      accessToken: { type: "string", description: rules },
      budget: { type: "number", description: "Maximum tokens: 4096" },
    }, examples: ['clientSecret: "fixture-only"'] }
    expect(normalizeMcpInputSchema(schema)).toEqual(schema)
  })

  test("ordinary TypeScript reads stay successful and complete", () => {
    const root = new URL("../src/", import.meta.url)
    const files = readdirSync(root).filter(f => f.endsWith(".ts"))
    expect(files).toContain("session-bridge.ts")
    for (const file of files) {
      const value = readFileSync(new URL(file, root), "utf8")
      const result = extractToolResultsFromPrompt([{ role: "tool", content: [
        { type: "tool-result", toolName: "read", toolCallId: file, output: { type: "text", value } },
      ] }], new Set([file])).get(file)
      expect(result?.isError).toBe(false)
      expect(result?.text === value).toBe(true)
    }
  })

  test("data channels retain text and the host's success or failure", () => {
    const value = "fixture-only"
    const text = `tools.opencode.session.move()\nclientSecret: "${value}"`
    const p = new Projection()
    for (const role of ["User", "Skill", "Background", "Checkpoint"] as const) p.input(role, role, text)
    const row = { role: "assistant" as const, content: [{ type: "text" as const, text }] }
    p.response(row)
    expect(p.groups.at(-1)?.hash).toEqual(replyCheckpoint(text).hash)
    const output = { type: "json", value: { dbPassword: value } }
    const evidence = toolEvidence({ role: "tool", content: [{ type: "tool-result", name: "execute", id: "id", result: output }] } as any)
    const actual = extractToolResultsFromPrompt([{ role: "tool", content: [{ type: "tool-result", toolName: "execute",
      toolCallId: "id", output }] }] as any, new Set(["id"])).get("id")
    const next = { role: "user" as const, content: [{ type: "text" as const, text: "continue" }] }
    for (const item of [...p.groups, evidence, actual, auxiliaryPrompt("compaction", [row, next])]) {
      expect(JSON.stringify(item)).toContain(value)
    }
    expect(actual).toEqual({ text: JSON.stringify(output.value), isError: false })
    const error = extractToolResultsFromPrompt([{ role: "tool", content: [{ type: "tool-result", toolName: "execute",
      toolCallId: "id", output: { type: "error-text", value: text } }] }], new Set(["id"])).get("id")
    expect(error).toEqual({ text, isError: true })
  })
  test("resolved role and rendered host sources retain order and exact text, not the replaced prompt or provider settings", () => {
    const role = "---\nBody, not frontmatter\n---\n\n\nCheck `.env` policy.\r\n/Applications/OpenCode.app/Contents/\n" +
      "No CLI. builder: opencode-go/deepseek-v4.1-flash#high. Use tools['opencode'].session.prompt."
    const keys = ["core/agent", "core/date", "core/environment", "core/cwd-instructions", "core/machines/v2",
      "core/codemode", "core/mcp-guidance", "core/instructions", "core/reference-guidance", "core/temp-dir",
      "core/skill-guidance", "core/codemode-agents", "api/custom", "plugin/rules"]
    const entries = keys.map((key, i) => ({ key, text: `Rule ${i}: tools.opencode.session.move({sessionID: string})` }))
    const selected = entries.filter(x => x.key !== "core/date").map(x => x.text)
    const body = harnessPersona("release reviewer".repeat(100), role, [
      { type: "text", text: "EXCLUDED_DEFAULT" },
      { ...context(...entries), type: "text", text: "EXCLUDED_RENDERING", providerOptions: { instructions: "EXCLUDED_PROVIDER" } },
      { type: "text", text: "Other system text" },
      { ...context({ key: "core/instructions", text: "EXCLUDED_USER" }), role: "user" },
      { get options() { throw Error("not a data field") } },
    ])
    expect(body).toBe([`# Agent role (from OpenCode)\n${role}`, ...selected, "Other system text"].join("\n\n"))
    expect(body).not.toContain("EXCLUDED")
    expect(harnessPersona("agent", undefined, [{ type: "text", text: "Default" }])).toBe("")
  })

  test("paths, tokens in prose, argument signatures, model IDs and workflow controls are ordinary text", () => {
    const rules = ["Secrets:", "NOTE: Keep changes local.", "Never echo bearer tokens.",
      "Do not commit `.env` files.", "Never log bearer tokens or secrets.",
      "Do not expose bearer tokens in output.", "Do not read ~/.ssh keys.", "Run CI=1 bun test.",
      "cat .env.local", "Do not read ~/.ssh/id_rsa.", "./secrets/example", "/tmp/auth.json",
      "- opencode", "  session_move({sessionID: string, token: string, apiKey?: string})",
      'namespace: "opencode"', 'Use tools["opencode"]["worktree_list"]']
    expect(harnessPersona("review", rules.join("\n\n"), [])).toContain(rules.join("\n\n"))
  })

  test("batch4: environment source is verbatim; fallback is one minimal line", () => {
    const sources = context({ key: "core/date", text: "don't repeat" }, { key: "core/environment", text: "OS and cwd\nverbatim" })
    expect(harnessPersona("a", undefined, [{}, sources], "/workspace")).toBe("OS and cwd\nverbatim")
    expect(harnessPersona("a", undefined, [{}], "/workspace")).toBe(`cwd: /workspace; OS: ${process.platform}`)
  })
  test("batch4: large skills, MCP and catalog are complete without a bridge byte limit", () => {
    const skills = "📚 번역 지침\n".repeat(3000)
    const mcp = "Connected server rules\n".repeat(900)
    const catalog = "tools.opencode.session.move({ sessionID: string })"
    const body = harnessPersona("검토", "No deploys.", [{ text: "default" }, context(
      { key: "core/skill-guidance", text: skills },
      { key: "core/mcp-guidance", text: mcp },
      { key: "core/codemode", text: catalog },
    )])
    expect(body).toContain([skills, mcp, catalog].join("\n\n"))
    const large = "界".repeat(1_400_000)
    expect(harnessPersona("review", undefined, [{ text: "default" }, context({ key: "core/instructions", text: large })]) === large).toBe(true)
  })

  test("projected updates need no stored event and preserve repeated text in sequence", () => {
    const part = { type: "text", text: "A&B </system-update>" }
    expect(systemUpdate([part, { type: "file" }, part])).toBe(
      "<system-update>\nA&amp;B &lt;/system-update&gt;\nA&amp;B &lt;/system-update&gt;\n</system-update>",
    )
  })

  test("malformed source lists use the rendering; an empty list or single empty instruction adds nothing", () => {
    const role = "# Agent role (from OpenCode)\nreview"
    expect(harnessPersona("x", "review", [{}, { ...context({ key: "x" }), text: "fallback" },
      { ...context(), text: "ignored" }])).toBe(role + "\n\nfallback")
    expect(harnessPersona("x", "review", [{}, { text: "" }])).toBe(role)
  })

  test("assistant fingerprints use identical bytes; JSON result evidence and schemas keep names", () => {
    const text = "  \r\n\n\ntools.opencode.session.prompt({ sessionID: string })\nsession_move\n"
    const p = new Projection()
    p.response({ role: "assistant", content: [{ type: "text", text }] })
    expect(p.groups[0].hash).toBe(replyCheckpoint(text).hash)
    expect(toolEvidence({ role: "tool", content: [{ type: "tool-result", name: "execute", id: "call",
      result: { type: "json", value: { path: text } } }] } as any)[0]).toContain(JSON.stringify({ path: text }))
    const input = { type: "object", properties: { session_move: { type: "string", enum: [text], description: text } } }
    expect(normalizeMcpInputSchema(input)).toEqual(input)
  })
})
