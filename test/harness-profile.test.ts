import { afterEach, beforeEach, expect, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { harnessProfileId, leaseHarnessProfile, verifyHarnessProfile } from "../src/harness-profile.js"

let root: string, cwd: string, home: string
let originalHome: string | undefined
beforeEach(() => {
  originalHome = process.env.HOME
  root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-test-"))
  cwd = path.join(root, "project")
  home = path.join(root, "home")
  fs.mkdirSync(cwd)
  fs.mkdirSync(home)
  process.env.HOME = home
})
afterEach(() => {
  if (originalHome === undefined) delete process.env.HOME
  else process.env.HOME = originalHome
  fs.rmSync(root, { recursive: true, force: true })
})

function write(relative: string, text = "", base = cwd) {
  const file = path.join(base, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

function blocked() {
  expect(() => verifyHarnessProfile(cwd)).toThrow(/Cannot verify the OpenCode harness profile/)
  expect(() => leaseHarnessProfile(cwd)).toThrow(/Cannot verify the OpenCode harness profile/)
}

test("unrelated workspace and personal agents and valid settings coexist with the lease", () => {
  write(".agents/agents/other.md")
  write(".agents/agents/helper/agent.md")
  write(".agent/agents.json", '{"agents":{"reviewer":{}}}')
  write("_agents/agents/agents.json", '[{"name":"helper"}]')
  write(".gemini/config.json", '{"theme":"light"}')
  write(".gemini/config/agents/helper.md", "", home)
  write(".gemini/config.json", '{"personal_customization_dir":null}', home)
  verifyHarnessProfile(cwd)
  const lease = leaseHarnessProfile(cwd, "role")
  try {
    lease.verify()
    write(".agents/agents/opencode-harness-v2.md")
    expect(lease.verify).toThrow(/harness profile/)
  } finally { lease.release() }
})

test.each([
  [".agents/agents/opencode-harness-v2.md", ""],
  [".agent/agents/opencode-harness-v2/agent.md", ""],
  ["_agent/agents/opencode-auxiliary-v1.md", ""],
  ["_agents/agents/OpenCode-Harness-V2.md", ""],
  [".agents/agents.json", '{"opencode-harness-v2":{}}'],
  [".agents/agents/agents.json", '[{"name":"OpenCode-Auxiliary-\\u00761"}]'],
  [".agents/agents.json", "invalid"],
  [".gemini/config.json", "invalid"],
])("blocks conflicting or invalid %s", (file, text) => {
  write(file, text)
  blocked()
})

test.each([".agents/agents", ".agents/agents/OpenCode-Harness-V2", ".agents/agents/opencode-auxiliary-v1.md",
  ".agents/agents.json", ".agents/agents/agents.json", ".gemini/config.json"])("blocks symlink %s", relative => {
  const link = path.join(cwd, relative)
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(write("target", "{}"), link)
  blocked()
})

test.each(["workspace", "home"])("checks only conflicting agents in the %s redirect", scope => {
  const redirect = path.join(root, "custom")
  write(".gemini/config.json", JSON.stringify({ personal_customization_dir: redirect }), scope === "home" ? home : cwd)
  write("agents/helper.md", "", redirect)
  verifyHarnessProfile(cwd)
  write("agents/opencode-harness-v2.md", "", redirect)
  blocked()
})

test.each([".agents/agents", ".agents/agents.json", ".gemini/config.json"])("blocks unreadable %s", relative => {
  if (process.getuid?.() === 0) return // root can still read mode 000
  const entry = relative.endsWith(".json") ? write(relative, "{}") : path.dirname(write(`${relative}/other.md`))
  const mode = fs.statSync(entry).mode & 0o777
  fs.chmodSync(entry, 0)
  try { blocked() } finally { fs.chmodSync(entry, mode) }
})

test("checks personal agent aliases even when home is outside the repository", () => {
  write("_agents/agents/other.md", "", home)
  verifyHarnessProfile(cwd)
  write("_agents/agents/OpenCode-Auxiliary-V1/Agent.md", "", home)
  blocked()
})

test("private leases enforce ownership, permissions, link count, exact layout and content", () => {
  const lease = leaseHarnessProfile(cwd, "context")
  try {
    const dir = path.join(lease.directory, ".agents/agents")
    const file = path.join(dir, "opencode-harness-v2.md")
    for (const [entry, mode] of [[dir, 0o700], [file, 0o600]] as const) {
      const stat = fs.statSync(entry)
      expect(stat.uid).toBe(process.getuid!())
      expect(stat.mode & 0o7777).toBe(mode)
      fs.chmodSync(entry, mode | 0o004)
      expect(lease.verify).toThrow(/harness profile/)
      fs.chmodSync(entry, mode)
    }
    const link = path.join(root, "link")
    fs.linkSync(file, link)
    expect(lease.verify).toThrow(/harness profile/)
    fs.unlinkSync(link)
    const extra = write("extra", "", dir)
    expect(lease.verify).toThrow(/harness profile/)
    fs.unlinkSync(extra)
    lease.verify()
    fs.writeFileSync(file, Buffer.alloc(fs.statSync(file).size))
    expect(lease.verify).toThrow(/harness profile/)
  } finally { lease.release() }
})

test("profile identities reject NUL and non-roundtrippable UTF-8", () => {
  for (const invalid of ["a\0b", "\ud800"]) expect(() => harnessProfileId(invalid)).toThrow(/harness profile/)
})

test.each([
  "---\nname: opencode-harness-v2\n---\n",
  "---\nname: OpenCode-Auxiliary-V1\n---\n",
  '---\nname: "opencode-harness-v2"\n---\n',
  "---\nname: 'opencode-auxiliary-v1'\n---\n",
  "---\nname: opencode-harness-v2 # comment\n---\n",
  '---\nname: "opencode-harness-\\u0076\\u0032"\n---\n',
  '---\nname: "opencode-harness-\\x76\\x32"\n---\n',
  '---\n"N\\u0061ME": "OpenCode-Harness-V2"\n---\n',
  "\uFEFF---\r\nname: opencode-auxiliary-v1\r\n---\r\nbody\r\n",
  "---\nname: >-\n  opencode-harness-v2\n---\n",
  "---\nbase: &role opencode-harness-v2\nname: *role\n---\n",
])("blocks conflicting unrelated frontmatter %#", text => {
  write(".agents/agents/other.md", text)
  blocked()
})

test.each([".agents", ".agent", "_agents", "_agent"])("blocks conflicting nested frontmatter in %s", alias => {
  write(`${alias}/agents/helper/agent.md`, "---\nname: opencode-harness-v2\n---\n")
  blocked()
})

test.each([".agents", ".agent", "_agents", "_agent"])("blocks conflicting top-level frontmatter in %s", alias => {
  write(`${alias}/agents/Other.MD`, "---\nname: OpenCode-Auxiliary-V1\n---\n")
  blocked()
})

test("blocks conflicting frontmatter in a home alias root", () => {
  write("_agent/agents/helper/agent.md", "---\nname: opencode-auxiliary-v1\n---\n", home)
  blocked()
})

test("checks conflicting frontmatter in ancestor workspace directories", () => {
  const repo = path.join(root, "repo")
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true })
  const nested = path.join(repo, "packages", "app")
  fs.mkdirSync(nested, { recursive: true })
  write(".agents/agents/helper/agent.md", "---\nname: helper\n---\n", repo)
  verifyHarnessProfile(nested)
  write(".agents/agents/helper/agent.md", "---\nname: opencode-harness-v2\n---\n", repo)
  expect(() => verifyHarnessProfile(nested)).toThrow(/harness profile/)
})

test.each(["workspace", "home"])("checks conflicting frontmatter in the %s redirect", scope => {
  const redirect = path.join(root, "custom-fm")
  write(".gemini/config.json", JSON.stringify({ personal_customization_dir: redirect }), scope === "home" ? home : cwd)
  write("agents/helper.md", "---\nname: helper\n---\n", redirect)
  write("agents/helper/agent.md", "---\nname: helper\n---\n", redirect)
  verifyHarnessProfile(cwd)
  write("agents/renamed.md", "---\nname: opencode-auxiliary-v1\n---\n", redirect)
  blocked()
})

test.each([
  ["---\nname: helper\n---\n", ".agents/agents/other.md", "workspace"],
  ["---\nname: helper\ndescription: mentions opencode-harness-v2 and opencode-auxiliary-v1\n---\n", ".agents/agents/other.md", "workspace"],
  ["---\n# name: opencode-harness-v2\nname: helper\n---\n", ".agents/agents/other.md", "workspace"],
  ["plain body mentions opencode-harness-v2\n---\nname: opencode-auxiliary-v1\n---\n", ".agents/agents/other.md", "workspace"],
  ["---\nname: helper\n---\n---\nname: opencode-harness-v2\n---\n", ".agents/agents/other.md", "workspace"],
  ["---\r\nname: helper\r\n---\r\nbody\r\n", ".agent/agents/note.MD", "home"],
  ["\uFEFF---\nname: helper\n---\n", "_agents/agents/helper/agent.md", "workspace"],
  ["---\nbase: &n helper\nname: *n\n---\n", "_agent/agents/helper/agent.md", "home"],
  ["---\nname: helper\ndescription: |\n  name: opencode-harness-v2\ntools:\n  - read\n  - write\n---\n", ".agents/agents/helper.md", "home"],
  ["---\nname: helper\ntools:\n- read\n- write\n---\n", ".agents/agents/helper.md", "workspace"],
  ["---\nname: helper\ntools: [\n  read,\n  write\n]\n---\n", ".agents/agents/helper.md", "workspace"],
  ["", ".agents/agents/helper/agent.md", "workspace"],
  ["---\n---\n", ".agents/agents/other.md", "workspace"],
  ["# only a comment\n", ".agents/agents/other.md", "workspace"],
  ["body only\n", ".agents/agents/other.md", "workspace"],
])("allows verifiably unrelated frontmatter %#", (text, relative, scope) => {
  write(relative, text, scope === "home" ? home : cwd)
  verifyHarnessProfile(cwd)
})

test.each([
  ["flow mapping", "config: {\n  a: 1\n}"],
  ["commented flow close", 'config: {\n  note: "first\n  second"\n} # config: complete'],
  ["plain continuation", "description: first\n  second"],
  ["quoted continuation", 'description: "first\n  name: opencode-harness-v2"'],
  ["quoted paragraph break", "description: 'first\n\n  second'"],
])("Neon #6: unrelated %s permits launch and does not hide a later role change", (_, fields) => {
  const agent = ".agents/agents/helper/agent.md"
  const header = (name: string) => `---\n${fields}\nname: ${name}\n---\n`
  write(agent, header("helper"))
  verifyHarnessProfile(cwd)
  const lease = leaseHarnessProfile(cwd, "role")
  try {
    lease.verify()
    write(agent, header("opencode-auxiliary-v1"))
    expect(lease.verify).toThrow(/harness profile/)
  } finally { lease.release() }
})

test.each(["'", '"'])("Neon #6: column-zero %s continuation follows the native mapping parser", quote => {
  const yaml = `name: helper\ndescription: ${quote}first\nsecond${quote}\n`
  write(".agents/agents/other.md", `---\n${yaml}---\n`)
  // Bun 1.3.13 accepts a standalone quoted scalar here, but not a mapping value.
  let parsed: unknown
  try { parsed = Bun.YAML.parse(yaml) } catch {
    blocked()
    return
  }
  expect(parsed).toEqual({ name: "helper", description: "first second" })
  verifyHarnessProfile(cwd)
})

test.each([
  ["conflicting name after flow close", "config: {\n  a: 1\n}\nname: opencode-harness-v2"],
  ["escaped duplicate", 'name: opencode-harness-v2\n"n\\u0061me": helper'],
  ["alias key duplicate", "key: &k name\n*k : opencode-auxiliary-v1\nname: helper"],
  ["escaped merge", 'base: &b {name: opencode-harness-v2}\n"\\x3c\\x3c": *b\nname: helper'],
  ["merge that preserves key count", 'base: &b {name: opencode-harness-v2, extra: 1}\n"\\x3c\\x3c": *b\nname: helper'],
  ["duplicate around a flow close", "name: opencode-harness-v2\nconfig: {\n  a: 1\n}\nname: helper"],
  ["duplicate after quoted continuation", 'name: opencode-harness-v2\ndescription: "first\n  second"\nname: helper'],
  ["ambiguous root flow mapping", "{name: opencode-harness-v2,\n  name: helper\n}"],
  ["anchored root flow duplicate", "&agent {name: opencode-harness-v2, name: helper}"],
  ["unterminated flow mapping", "config: {\n  a: 1\nname: helper"],
])("Neon #6: blocks %s", (_, yaml) => {
  write(".agents/agents/other.md", `---\n${yaml}\n---\n`)
  blocked()
})

test.each([
  "---\nname: opencode-harness-v2\n",
  "---\nname: helper\n",
  "---\nname: [\n---\n",
  "---\n- name: opencode-harness-v2\n---\n",
  "---\nhello\n---\n",
  "---\nname: 123\n---\n",
  "---\nname: null\n---\n",
  "---\nname: [opencode-harness-v2]\n---\n",
  "---\nname: opencode-harness-v2\nname: helper\n---\n",
  "---\nname: helper\n\"name\": opencode-harness-v2\n---\n",
  "---\nname: helper\nNAME: other\n---\n",
  "---\nname: *missing\n---\n",
  "---\nbase: &b {name: opencode-harness-v2}\n<<: *b\n---\n",
  "---foo\nname: helper\n---\n",
  "---\nname: helper\n...\nname: opencode-harness-v2\n---\n",
])("blocks invalid or ambiguous frontmatter %#", text => {
  write(".agents/agents/other.md", text)
  blocked()
})

test.each([".agents/agents/other.md", ".agents/agents/helper/agent.md"])("blocks symlinked unrelated agent %s", relative => {
  const target = write("target-agent.md", "---\nname: helper\n---\n")
  const link = path.join(cwd, relative)
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(target, link)
  blocked()
})

test("blocks symlinked nested agent directory without following it", () => {
  write("target-agents/agent.md", "---\nname: helper\n---\n", root)
  const link = path.join(cwd, ".agents/agents/helper")
  fs.mkdirSync(path.dirname(link), { recursive: true })
  fs.symlinkSync(path.join(root, "target-agents"), link)
  blocked()
})

test("reads only bounded frontmatter even with a large body", () => {
  const large = "x".repeat(256 * 1024)
  write(".agents/agents/other.md", `---\nname: helper\ndescription: benign\n---\n${large}\nopencode-harness-v2\n`)
  write(".agents/agents/helper/agent.md", `no frontmatter\n${large}`)
  verifyHarnessProfile(cwd)
  write(".agents/agents/other.md", `---\nname: opencode-harness-v2\n---\n${large}`)
  blocked()
})

test("blocks oversized frontmatter instead of reading an unbounded header", () => {
  write(".agents/agents/other.md", `---\nname: helper\ndescription: ${"x".repeat(100 * 1024)}\n---\n`)
  blocked()
})

test("accepts a closing delimiter at the cap only if the line is complete", () => {
  const header = "---\nname: helper\ndescription: ".padEnd(64 * 1024 - 4, "x") + "\n---"
  write(".agents/agents/other.md", header)
  verifyHarnessProfile(cwd)
  write(".agents/agents/other.md", `${header}continued\n---\n`)
  blocked()
})

for (const scope of ["workspace", "home"]) {
  test.each([false, 0, {}, [], ["x"]].map(value => ({ value })))(
    `blocks non-string personal_customization_dir in ${scope} %j`, ({ value }) => {
      write(".gemini/config.json", JSON.stringify({ personal_customization_dir: value }), scope === "home" ? home : cwd)
      blocked()
    })
}

test("live verification catches newly added conflicting frontmatter", () => {
  write(".agents/agents/other.md", "---\nname: helper\n---\n")
  const lease = leaseHarnessProfile(cwd, "role")
  try {
    lease.verify()
    write(".agents/agents/other.md", "---\nname: opencode-harness-v2\n---\n")
    expect(lease.verify).toThrow(/harness profile/)
  } finally { lease.release() }
})
