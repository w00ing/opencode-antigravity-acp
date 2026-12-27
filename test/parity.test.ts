import { expect, test } from "bun:test"
import { Steering } from "../src/steering.js"
import { Projection, historyBlocks, historyText, snapshot } from "../src/history-sync.js"
import { auxiliaryPrompt, auxiliarySystem, buildThinAcpPromptBlocks, extractToolResultsFromPrompt, sanitizeForNonAcpModel } from "../src/history-sanitizer.js"
import { harnessPersona } from "../src/harness-persona.js"

const text = (text: string) => ({ type: "text", text } as const)
const human = (id: string, value: string) => ({ id, role: "user", content: [text(value)] })
const sid = "ses_local"
function project(messages: any[], raw: any[]) {
  const steering = new Steering()
  const { request } = steering.begin(sid, messages)
  steering.stageHarnessContext(sid, request, { agent: "build", systemText: "", tools: {} })
  const ids = steering.project(sid, request, messages, raw)
  return steering.delivery(sid, { prompt: messages, headers: { "x-opencode-request-kind": "primary" },
    providerOptions: { "antigravity-acp": { acpRequest: request, acpDeliveredUserIds: ids } } })!
}
const content = (delivery: any) => delivery.inputs.flatMap((m: any) => m.content.map((p: any) => p.text))
test("provider departure invalidates the old projection without suppressing new input", () => {
  const s = new Steering()
  const rows: any[] = [human("old", "already handled")]
  const old = s.begin(sid, rows)
  s.leave(sid, rows)
  rows.push(human("new", "next"))
  const raw = rows.map(m => ({ type: "user", id: m.id, text: m.content[0].text }))
  expect(s.project(sid, old.request, rows, raw)).toEqual([])
  expect(s.project(sid, s.begin(sid, rows).request, rows, raw)).toEqual(["new"])
})
test("parity: chronological updates are escaped in place without checking durable system text", () => {
  const value = "Change <&> now."
  const sys = { role: "system", content: [text(value)] }
  const rows = [human("x", "one"), sys, human("y", "two")]
  const raw = [{ type: "user", id: "x", text: "one" }, { type: "system", id: "s", text: value }, { type: "user", id: "y", text: "two" }]
  expect(content(project([...rows], raw))).toEqual(["one", "<system-update>\nChange &lt;&amp;&gt; now.\n</system-update>", "two"])
  expect(content(project([...rows], [raw[0], raw[2]]))).toEqual(["one", "<system-update>\nChange &lt;&amp;&gt; now.\n</system-update>", "two"])
  expect(content(project([human("x", value)], [{ type: "user", id: "x", text: value }]))).toEqual([value])
})
test("parity: projected shell, location and synthetic events survive whole and in order", () => {
  const shell = "The following shell command was executed by the user:\n\nCommand:\necho marker\n\nOutput:\nmarker"
  const location = "The working directory has been changed to /new."
  const values = ["reminder", "automation", "image", "video", "shell", "subagent"].map(source =>
    `host-${source}\n<background-result description="full">nested\nBackground work still running:\n- shell (one): command`)
  const rows = [human("a", shell), human("b", location), ...values.map((v, i) => human(`s${i}`, v))]
  const raw = [{ type: "shell", id: "a", command: "echo marker", output: { output: "marker" } },
    { type: "location-switched", id: "b", location: { directory: "/new" } },
    ...values.map((v, i) => ({ type: "synthetic", id: `s${i}`, text: v }))]
  const result = project([...rows], raw)
  expect(content(result)).toEqual([shell, location, ...values])
  expect(result.users).toHaveLength(0)
  expect(content(project([human("s0", "revised projection")], raw))).toEqual(["revised projection"])
})
test("parity: preserve terminal host step and supplied automatic checkpoint without invented task", () => {
  const limit = "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."
  expect(content(project([human("x", "one"), { role: "assistant", content: [text(limit)] }],
    [{ type: "user", id: "x", text: "one" }]))).toEqual(["one", limit])
  const value = "A checkpoint in a new host format"
  const d = project([human("cp", value)], [{ id: "cp", type: "compaction", status: "completed", reason: "auto", summary: value }])
  expect(content(d)).toEqual([value])
  expect(d.frame?.automatic).toBe(true)
})
test("parity: keep empty text parts, image names and structurally valid short or path-shaped base64", () => {
  for (const data of ["AQ==", "/tmp/abc"]) {
    const file = { type: "file" as const, filename: "a.png", data, mediaType: "image/png" }
    expect(buildThinAcpPromptBlocks([{ role: "user", content: [text(""), file, text("end")] }]))
      .toEqual([text(""), text("Attached image: a.png"), { type: "image", mimeType: "image/png", data }, text("end")])
  }
})
test("parity: typed denial reason and ordered text/media content", () => {
  const result = (output: any) => extractToolResultsFromPrompt([{ role: "tool", content: [
    { type: "tool-result", toolName: "read", toolCallId: "id", output },
  ] }], new Set(["id"])).get("id")!
  expect(result({ type: "execution-denied", reason: "no" })).toEqual({ text: "no", isError: true })
  expect(result({ type: "content", value: [text("before"), { type: "image-data", mediaType: "image/png", data: "AQ==" }, text("after")] }).blocks)
    .toEqual([text("before"), { type: "image", mimeType: "image/png", data: "AQ==" }, text("after")])
})
test("parity: history carries original call and result evidence, not executable calls or hidden state", () => {
  const p = new Projection()
  p.response({ role: "assistant", content: [{ type: "tool-call", name: "read", id: "a", input: { path: "marker" } }] } as any)
  p.response({ role: "tool", content: [{ type: "tool-result", name: "read", id: "a", result: { type: "text", value: "answer" } }] } as any)
  const rendered = historyText(p.groups, 0)
  expect(rendered).toContain('<tool-call>\n{"id":"a","name":"read","input":{"path":"marker"}}')
  expect(rendered).toContain('<tool-result>\n{"id":"a","name":"read","output":{"type":"text","value":"answer"}}')
  expect(rendered).not.toContain("never repeat")
  expect(JSON.stringify(snapshot(p.frame([], false)))).not.toContain("marker")
})
test("parity: switching away retains full hosted input and output and native host parts", () => {
  const value = "data".repeat(5000) + "END"
  const tool = { name: "read", id: "x", providerExecuted: true }
  const native = [{ ...tool, name: "acp_legacy", type: "tool-call" }, { type: "compaction" }, { type: "effort" }]
  const rows: any[] = [{ role: "assistant", content: [
    { ...tool, type: "tool-call", input: { value }, providerMetadata: { "antigravity-acp": {} } },
    { ...tool, type: "tool-result", result: { type: "text", value }, providerOptions: { "antigravity-acp": { acp: true } } },
    ...native,
  ] }]
  sanitizeForNonAcpModel(rows)
  expect(rows[0].content).toHaveLength(2 + native.length)
  const [callText, resultText, ...rest] = rows[0].content
  expect(callText).toEqual({ type: "text", text: `[Antigravity tool call \`read\`: ${JSON.stringify({ value })}]` })
  expect(resultText).toEqual({ type: "text", text: `[Antigravity tool \`read\` result: ${JSON.stringify({ type: "text", value })}]` })
  expect(rest).toEqual(native)
  expect(rest.every((part: any, i: number) => part === native[i])).toBe(true)
})
test("parity: auxiliary inputs keep system text and do not silently crop long history", () => {
  const prompt = [{ role: "system" as const, content: "role and instructions" }, { role: "user" as const, content: [text("query")] }]
  expect(auxiliarySystem(prompt)).toBe("role and instructions")
  expect(auxiliaryPrompt("generate", prompt)).toBe("query")
  const history = "z".repeat(100_000)
  expect(auxiliaryPrompt("generate", [{ role: "assistant", content: [text(history)] }, ...prompt]))
    .toBe(`<assistant>\n${history}\n</assistant>\n\nquery`)
  expect(harnessPersona("role", [])).toBe("# Agent role (from OpenCode)\nrole")
})
test("parity: deferred reports survive a missing projection and rejoin only after revalidation", () => {
  const steering = new Steering()
  const project = (rows: any[], raw: any[]) => {
    const { request } = steering.begin(sid, rows)
    const ids = steering.project(sid, request, rows, raw)
    return steering.delivery(sid, { prompt: rows, headers: { "x-opencode-request-kind": "primary" },
      providerOptions: { "antigravity-acp": { acpRequest: request, acpDeliveredUserIds: ids } } })!
  }
  const report = human("report", "unmodified")
  const raw = { id: report.id, type: "synthetic", text: "unmodified" }
  const first = project([report], [raw])
  steering.defer(sid, first.request)
  project([], [])
  const next = () => project([report, { role: "assistant", id: "a", content: [text("prior")] }, human("ask", "next")],
    [raw, { id: "a", type: "assistant" }, { id: "ask", type: "user", text: "next" }])
  const actual = next()
  expect(content(actual)).toEqual(["unmodified", "next"])
  steering.sent(sid, actual.ids)
  expect(next().inputs).toEqual([])
})
test("parity: historical user and result images replay as real labeled blocks, not storage bytes", () => {
  const p = new Projection()
  p.input("user", "User", "photo", [{ mediaType: "image/png", filename: "photo.png", source: { type: "base64", data: "AQ==" } }])
  p.response({ role: "tool", content: [{ type: "tool-result", name: "read", id: "id", result: {
    type: "content", value: [{ type: "file", name: "result.png", mime: "image/png", uri: "data:image/png;base64,Ag==" }],
  } }] } as any)
  const images = historyBlocks(p.groups, 0)
  expect(images.filter(x => x.type === "image").map(x => x.data)).toEqual(["AQ==", "Ag=="])
  expect(JSON.stringify(images)).toMatch(/photo\.png.*AQ==.*tool-result.*result\.png.*Ag==/)
  expect(JSON.stringify(snapshot(p.frame([], false)))).not.toMatch(/AQ==|Ag==|photo|result/)
})
