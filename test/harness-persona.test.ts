import { describe, expect, test } from "bun:test"
import { harnessPersona } from "../src/harness-persona.js"

function context(...instructions: unknown[]) {
  return { metadata: { experimental: { instructions } } }
}

describe("harnessPersona", () => {
  test("combines live agent rules and approved guidance without promoting raw or user input", () => {
    const body = harnessPersona("release reviewer", "Never push. Run bun test.", [
      { ...context({ key: "core/instructions", text: "excluded user" }), role: "user" },
      {
        ...context(
          { key: "plugin/instructions", text: "excluded plugin" },
          { key: "core/environment", text: "excluded environment" },
          { key: "core/instructions", text: "AGENTS.md: Run CI=1 bun run build" },
          { key: "core/skill-guidance", text: "<skills><name>release-audit</name></skills>" },
          { key: "core/mcp-guidance", text: "Read the tracker." },
          { key: "core/codemode", text: "await tools.tracker.list()" },
        ),
        text: "excluded raw system",
        providerOptions: { instructions: "excluded provider" },
      },
    ])
    for (const rule of ["release reviewer", "Never push. Run bun test.", "CI=1 bun run build",
      "<name>release-audit</name>", "Read the tracker.", "tools.tracker.list"]) {
      expect(body).toContain(rule)
    }
    expect(body).not.toContain("excluded")
    expect(body).toMatch(/registered tools.*permissions.*delegat/i)
  })

  test("removes private controls from both sources without dropping adjacent workspace rules", () => {
    const body = harnessPersona("bad\nidentity", "Check types.\ntools [ 'opencode' ].session.create()", [
      context({
        key: "core/skill-guidance",
        text: "- `opencode`: controls\n  hidden operation\nUse tools[\"opencode\"][\"worktree_list\"]\nRun tests.",
      }),
    ])
    expect(body).toContain("Check types.")
    expect(body).toContain("Run tests.")
    expect(body).not.toMatch(/identity|session|hidden|worktree|controls/)
  })

  test("rejects credential-bearing sources in full, allowing fallback or an independent safe source", () => {
    const marker = "synthetic-example"
    const rejected = [
      `password: ${marker}`, `CLIENT_SECRET=${marker}`, `Authorization: Bearer ${marker}`,
      `X-Api-Key: ${marker}`, `AKIA${"Z".repeat(16)}`, `sk-${marker}`,
      `-----BEGIN OPENSSH PRIVATE KEY-----\n${marker}\n-----END OPENSSH PRIVATE KEY-----`,
      `cat .env.local\nCUSTOM_NAME=${marker}`, `~/.ssh/id_ed25519`, `./secrets/${marker}`,
      `https://example:${marker}@example.invalid`, `CUSTOM_NAME=${marker}`,
    ]
    for (const text of rejected) {
      const entry = context({ key: "core/instructions", text })
      expect(harnessPersona("review", text, [entry]).length).toBe(0)
      const body = harnessPersona("review", undefined, [entry, context({ key: "core/instructions", text: "Run lint." })])
      expect(body.includes(text)).toBe(false)
      expect(body).toContain("Run lint.")
    }
  })

  test("identity alone cannot suppress fallback; malformed entries and huge sources are skipped", () => {
    const oversized = "a".repeat(1024 * 1024)
    const invalid = [null, "raw", context(null, { key: "core/instructions", text: oversized },
      { key: "core/instructions", get text() { throw new Error("not a data field") } })]
    expect(harnessPersona("review", oversized, invalid)).toBe("")
    expect(harnessPersona("review", undefined, [...invalid, context({ key: "core/instructions", text: "Keep this." })]))
      .toContain("Keep this.")
  })

  test("rejects quoted, shell and structured assignments even amid policy prose", () => {
    const sample = "synthetic example"
    const cases = [
      `{"BUILD_KEY":"${sample}"}`, `export DB_PASS='${sample}' # local`,
      String.raw`{\"db_pwd\":\"${sample}\"}`, `“http_auth”: “${sample}”`,
      `\`password\` = ${sample}`, `CUSTOM_NAME = "${sample}"`,
      `{"env":{"CUSTOM_NAME":"${sample}"}}`, `- 'BUILD_TARGET': ${sample}`,
      `Never log bearer tokens or secrets: ${sample}`, `Do not expose bearer ${sample} in output.`,
      "Do not commit `.env` files.\ncat .env.local",
      "Do not read ~/.ssh/id_rsa.", "Do not commit .env.production files.", 'cat".env"',
    ]
    const leaked = cases.filter((line) => harnessPersona("review", `Never push.\n${line}`, []))
    expect(leaked.length).toBe(0)
  })

  test("ordinary non-disclosure rules do not suppress project guidance", () => {
    const rules = ["Secrets:", "NOTE: Keep changes local.", "Never echo bearer tokens.",
      "Do not commit `.env` files.", "Never log bearer tokens or secrets.",
      "Do not expose bearer tokens in output.", "Do not read ~/.ssh keys.", "Run bun test."]
    const body = harnessPersona("review", rules.join("\n\n"), [])
    for (const rule of rules) expect(body).toContain(rule)
  })

  test("strips frontmatter and nested private namespace listings regardless of guidance key", () => {
    const keys = ["core/instructions", "core/skill-guidance", "core/mcp-guidance", "core/codemode"]
    const body = harnessPersona("review", "---\ntools: [hidden]\n---\nKeep agent.", [context(
      ...keys.map((key, i) => ({
        key, text: [
          "---", "name: hidden", "---", "- opencode -", `  nested ${i}`,
          'namespace: "opencode"', `  child ${i}`, '{"opencode": "private"}',
          "### opencode", "  hidden heading", "**opencode**", "  hidden emphasis",
          "1. __opencode__", "  hidden list", '"opencode",', "  hidden array",
          'namespaces: ["opencode", "hidden"]', `Keep ${i}.`,
        ].join("\n"),
      })),
    )])
    expect(body).toContain("Keep agent.")
    for (const i of keys.keys()) expect(body).toContain(`Keep ${i}.`)
    expect(body).not.toMatch(/---|hidden|nested|namespace:|child|private/)
  })

  test("a line that cannot fit does not spend the remaining budget", () => {
    const body = harnessPersona("review", `Keep agent.\n${"界".repeat(9000)}`, [
      context({ key: "core/instructions", text: "Keep project." }),
    ])
    expect(body).toContain("Keep agent.")
    expect(body).toContain("Keep project.")
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(24 * 1024)
  })

  test("large low-priority or rejected entries cannot exhaust the scan budget for project rules", () => {
    const large = "a".repeat(128 * 1024)
    for (const entry of [
      { key: "core/skill-guidance", text: large },
      { key: "core/instructions", text: `cat .env\n${large.slice(9)}` },
    ]) {
      const body = harnessPersona("review", undefined, [context(...Array(8).fill(entry),
        { key: "core/instructions", text: "Run smoke tests." })])
      expect(body.includes("Run smoke tests.")).toBe(true)
    }
  })

  test("large skills indexes cannot crowd out live agent or project rules or split UTF-8", () => {
    const body = harnessPersona("검토", "No deploys.", [context(
      { key: "core/skill-guidance", text: "📚 번역 지침\n".repeat(3000) },
      { key: "core/instructions", text: "Use the local compiler." },
    )])
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(24 * 1024)
    expect(body).toContain("검토")
    expect(body).toContain("No deploys.")
    expect(body).toContain("Use the local compiler.")
    expect(body).toContain("📚 번역 지침")
    expect(body).not.toContain("\uFFFD")
  })
})
