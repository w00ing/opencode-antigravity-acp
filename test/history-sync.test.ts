import { expect, test } from "bun:test"
import { Projection, decision, historyText, replyCheckpoint, snapshot, validRecord } from "../src/history-sync.js"
import * as sync from "../src/history-sync.js"
import { ACP_PROVIDER_ID, auxiliaryBlocks, auxiliaryPrompt, extractToolResultsFromPrompt,
  sanitizeForAcpModel, sanitizeForNonAcpModel, toolAttachment } from "../src/history-sanitizer.js"

const text = (text: string) => ({ type: "text" as const, text })
const image = (data: string | Uint8Array) => ({ type: "media", media: {
  mediaType: "image/png", source: { type: typeof data === "string" ? "base64" : "bytes", data },
} })

test("batch4: image URLs never throw and the data URI decides the MIME", () => {
  const urls = ["", "/tmp/relative.jpg", "http://[", "https://example.org/x", "data:image/svg+xml,<svg/>"]
  const result = extractToolResultsFromPrompt([{ role: "tool", content: [{
    type: "tool-result", toolName: "read", toolCallId: "id", output: { type: "content", value: [
      ...urls.map(url => ({ type: "image-url" as const, url })),
      { type: "image-url", url: "data:image/webp;name=example;base64,AQ==" },
      { type: "file-url", mediaType: "application/pdf", url: "file:///tmp/doc.pdf" },
    ] },
  }] }], new Set(["id"])).get("id")!
  expect(result.blocks?.slice(0, urls.length).map((p: any) => p.uri)).toEqual(urls)
  expect(result.blocks?.at(-2)).toEqual({ type: "image", mimeType: "image/webp", data: "AQ==" })
  expect(result.blocks?.at(-1)).toMatchObject({ type: "resource_link", uri: "file:///tmp/doc.pdf", mimeType: "application/pdf" })
})

test("batch4: historical URL attachments are links; documents retain inline bytes", () => {
  const p = new Projection()
  const urls = ["https://example.org/x", "file:///tmp/y", "data:image/svg+xml,%3Csvg%2F%3E"]
  p.input("q", "User", "look", [{ mediaType: "image/png", source: { type: "url", url: urls[0] } }])
  p.response({ role: "tool", content: [{ type: "tool-result", name: "read", id: "id", result: {
    type: "content", value: urls.slice(1).map(uri => ({ type: "file", mime: "image/png", uri })),
  } }] } as any)
  const media = sync.historyImages(p.groups, 0).filter(b => b.type !== "text")
  expect(media.map((b: any) => b.uri)).toEqual(urls)
  expect(media.every(b => b.type === "resource_link" && !("data" in b))).toBe(true)
  expect(toolAttachment("application/pdf", new Uint8Array([1]))).toMatchObject({
    type: "resource", resource: { mimeType: "application/pdf", blob: "AQ==" },
  })
})

test("visible identity joins text chunks, ignores reasoning and provider state, and preserves file position and bytes", () => {
  const hash = (...parts: any[]) => sync.visibleHash(parts)
  const original = hash(text("ab"), image("YQ=="))
  expect(hash({ ...text("a"), providerMetadata: { test: {} } }, { type: "reasoning", text: "private" },
    text("b"), image(Uint8Array.of(97)))).toBe(original)
  expect(hash(text("a"), image("YQ=="), text("b"))).not.toBe(original)
  expect(hash(text("ab"), image("Yg=="))).not.toBe(original)
  const remote = (url: string) => ({ type: "media", media: { mediaType: "image/png", source: { type: "url", url } } })
  expect(hash(remote("https://example.org/a"))).not.toBe(hash(remote("https://example.org/b")))
})

test("multipart edits rebuild even with identical joined text and attachment lists", () => {
  function project(role: "user" | "assistant", edited: boolean) {
    const p = new Projection()
    const file = image("Ag==")
    const content = edited ? [text("a"), file, text("b")] : [text("ab"), file]
    if (role === "user") p.input("q", "User", "ab", [file.media], content as any)
    else p.response({ role, content } as any)
    return p.frame([], false)
  }
  for (const role of ["user", "assistant"] as const) {
    expect(decision(project(role, true), snapshot(project(role, false))).kind).toBe("changed")
  }
})

test("rebuilt and lowered history use Core tool labels without XML, clipping or inline media bytes", () => {
  const p = new Projection()
  const body = "line\n".repeat(10_000) + "END"
  const data = "QUJDRA=="
  const tool = { id: "private-id", name: "read" }
  const input = '{"path":"marker"}'
  const rows = [
    { role: "assistant", content: [{ type: "tool-call", ...tool, input }] },
    { role: "tool", content: [{ type: "tool-result", ...tool, result: { type: "content", value: [
      text(body), { type: "file", mime: "application/pdf", name: "doc.pdf", uri: `data:application/pdf;base64,${data}` },
      text("after"),
    ] } }] },
  ] as const
  for (const row of rows) p.response(row)
  const evidence = rows.flatMap(sync.toolEvidence)
  expect(evidence).toEqual([`[Assistant tool call]: read(${input})`, `[Tool result (read)]: ${body}\n[Attached application/pdf: doc.pdf]\nafter`])

  const lowered = { toolName: tool.name, toolCallId: tool.id }
  const fork = sync.auxiliaryPromptHistoryMatch("generate", [
    { role: "assistant", content: [text("prior")] },
    { role: "assistant", content: [{ type: "tool-call", ...lowered, input }] },
    { role: "tool", content: [{ type: "tool-result", ...lowered, output: { type: "content", value: [
      text(body), { type: "file-data", mediaType: "application/pdf", filename: "doc.pdf", data }, text("after"),
    ] } }] },
    { role: "user", content: [text("continue")] },
  ], { groups: [replyCheckpoint("prior", "boundary")] })
  const catchUp = fork!.match.catchUp.flatMap(block => block.type === "text" ? [block.text] : []).join("\n")
  for (const rendered of [historyText(p.groups, 0), evidence.join("\n"), catchUp]) {
    for (const line of evidence) expect(rendered).toContain(line)
    expect(rendered).not.toMatch(/<\/?tool-(call|result)>/)
    expect(rendered).not.toContain(data)
    expect(rendered).not.toContain(tool.id)
  }
})

test("moving a tool across text changes history; model prose stays visible", () => {
  const call = { type: "tool-call", id: "x", name: "read", input: {} }
  const reply = text("Quota exceeded. Permission denied. HTTP 429")
  function frame(content: unknown[]) {
    const p = new Projection()
    p.response({ role: "assistant", content } as any)
    return p.frame([], false)
  }
  expect(frame([call, reply]).groups[0].hash).not.toBe(frame([reply, call]).groups[0].hash)
  expect(frame([reply]).groups[0].hash).toBe(replyCheckpoint(reply.text).hash)
})

test("large valid records survive; invalid sync forces an isolated rebuild", () => {
  const groups = Array(50_001).fill(replyCheckpoint("ok"))
  expect(validRecord({ groups })).toBe(true)
  expect(sync.restoreRecord({ groups }).groups).toBe(groups)
  const state = sync.restoreRecord({ groups: [{ hash: "broken" }] })
  expect(decision(new Projection().frame([], false), state)).toEqual({ kind: "changed", start: 0, forkAt: 0, forkPoint: undefined })
})

test("title and generation preserve large history and final request in one prompt", () => {
  const past = "古".repeat(100_000)
  const request = "x".repeat(300_000)
  for (const kind of ["title", "generate"] as const) {
    const prompt = [{ role: "assistant" as const, content: [text(past)] }, { role: "user" as const, content: [text(request)] }]
    expect(auxiliaryPrompt(kind, prompt)).toBe(`<assistant>\n${past}\n</assistant>\n\n${request}`)
    expect(auxiliaryBlocks(kind, prompt)).toEqual([
      text(`<assistant>\n${past}\n</assistant>`), text("\n\n"), text(request),
    ])
  }
})

test("non-ACP sanitizer requires assistant hosted tool provenance, not a name prefix", () => {
  const call = { type: "tool-call", name: "acp_foreign", providerExecuted: true, input: {} }
  const hosted = { ...call, name: "native", providerMetadata: { [ACP_PROVIDER_ID]: {} } }
  const result = { type: "tool-result", providerExecuted: true, providerOptions: { [ACP_PROVIDER_ID]: { acp: true } }, result: "done" }
  const rows = [{ role: "assistant", content: [call, { ...hosted, providerExecuted: false }, { type: "compaction" }] },
    { role: "system", content: [{ type: "effort" }] }, { role: "tool", content: [result] }]
  const before = structuredClone(rows)
  sanitizeForNonAcpModel(rows)
  expect(rows).toEqual(before)
  const mixed = [{ role: "assistant", content: [hosted, call, result] }]
  sanitizeForNonAcpModel(mixed)
  expect(mixed[0].content).toMatchObject([{ type: "text" }, call, { type: "text" }])
})

test("non-ACP sanitizer keeps adjacent native text and metadata object-exact beside hosted tools", () => {
  const lead = { type: "text", text: "LEAD", providerOptions: { keep: { lead: true } } }
  const next = { type: "text", text: "NEXT", providerMetadata: { keep: { next: true } } }
  const tail = { type: "text", text: "TAIL" }
  const call = { type: "tool-call", name: "native", providerExecuted: true, input: { CommandLine: "echo CMD" },
    providerMetadata: { [ACP_PROVIDER_ID]: {} } }
  const result = { type: "tool-result", name: "native", providerExecuted: true,
    result: { type: "text", value: "OUT" }, providerOptions: { [ACP_PROVIDER_ID]: { acp: true } } }
  const rows = [{ role: "assistant", content: [lead, next, call, tail, result] }]
  sanitizeForNonAcpModel(rows)
  expect(rows[0].content).toHaveLength(5)
  expect(rows[0].content[0]).toBe(lead)
  expect(rows[0].content[1]).toBe(next)
  expect(rows[0].content[2]).toEqual({ type: "text",
    text: `[Antigravity tool call \`native\`: {"CommandLine":"echo CMD"}]` })
  expect(rows[0].content[3]).toBe(tail)
  expect(rows[0].content[4]).toEqual({ type: "text",
    text: `[Antigravity tool \`native\` result: {"type":"text","value":"OUT"}]` })
  expect(lead).toEqual({ type: "text", text: "LEAD", providerOptions: { keep: { lead: true } } })
  expect(next).toEqual({ type: "text", text: "NEXT", providerMetadata: { keep: { next: true } } })
  expect(tail).toEqual({ type: "text", text: "TAIL" })
})

test("ACP sanitizer drops effort-only rows but keeps mixed and already empty rows", () => {
  const effort = { type: "effort" }
  const rows = [...["system", "assistant", "user"].map(role => ({ role, content: [effort, effort] })),
    { role: "user", content: [effort, text("keep")] }, { role: "assistant", content: [] }]
  sanitizeForAcpModel(rows)
  expect(rows).toEqual([{ role: "user", content: [text("keep")] }, { role: "assistant", content: [] }])
})

test("auxiliary requests stay bare alone and preserve multimodal history in role order", () => {
  const file = (data: string) => ({ type: "file" as const, mediaType: "image/png", data })
  const user = { role: "user" as const, content: [text("ask"), file("Ag=="), text("now")] }
  expect(auxiliaryPrompt("title", [user])).toBe("ask\nnow")
  expect(auxiliaryBlocks("generate", [user])).toEqual([text("ask"), toolAttachment("image/png", "Ag=="), text("now")])
  const split = { role: "user" as const, content: [text("first"), text("second")] }
  expect(auxiliaryPrompt("generate", [split])).toBe("first\nsecond")
  expect(auxiliaryBlocks("generate", [split])).toEqual([text("first"), text("second")])
  expect(auxiliaryBlocks("compaction", [user])).toEqual([])
  const rows = [{ role: "assistant" as const, content: [text("past"), file("AQ==")] },
    { role: "tool" as const, content: [{ type: "tool-result" as const, toolName: "read", toolCallId: "x",
      output: { type: "text" as const, value: "result" } }] }, user]
  const blocks = auxiliaryBlocks("compaction", rows)
  expect(blocks.map(b => b.type === "text" ? b.text : `[${b.type}]`).join(""))
    .toBe("<assistant>\npast[image]\n</assistant>\n\n<tool>\nresult\n</tool>\n\nask[image]now")
  expect(blocks.slice(-3)).toEqual([text("ask"), toolAttachment("image/png", "Ag=="), text("now")])
  expect(auxiliaryBlocks("generate", [...rows, { role: "user", content: [] }])).toEqual([])
})

test("compaction keeps terminal user rows unwrapped, separate and in order through a nudge", () => {
  const template = "Fill this template:\n<template>\n## Objective\n## Work State\n</template>"
  const nudge = "The previous response did not fill in the required summary template. Do not call tools. " +
    "Return the summary as text using the exact section headings from the template."
  const rows = [
    { role: "assistant" as const, content: [text("past answer")] },
    { role: "tool" as const, content: [{ type: "tool-result" as const, toolName: "read", toolCallId: "x",
      output: { type: "text" as const, value: "result" } }] },
    { role: "user" as const, content: [text(template)] },
    { role: "user" as const, content: [text(nudge)] },
  ]
  const blocks = auxiliaryBlocks("compaction", rows)
  expect(blocks).toEqual([
    text("<assistant>\npast answer\n</assistant>\n\n<tool>\nresult\n</tool>"),
    text("\n\n"), text(template), text("\n\n"), text(nudge),
  ])
  expect(blocks.some(block => block.type === "text" && /<\/?user>|\[Historical |\[Final request\]/.test(block.text))).toBe(false)
  expect(auxiliaryPrompt("compaction", rows)).toBe(
    `<assistant>\npast answer\n</assistant>\n\n<tool>\nresult\n</tool>\n\n${template}\n\n${nudge}`)
})

test("compaction text fallback keeps the terminal user history and request rows raw and separate", () => {
  const transcript = "[previous compaction]\nUser: first question\nAssistant: first answer"
  const template = "Summarize the conversation above."
  const nudge = "The previous response did not fill in the required summary template."
  const rows = [
    { role: "user" as const, content: [text(transcript)] },
    { role: "user" as const, content: [text(template)] },
    { role: "user" as const, content: [text(nudge)] },
  ]
  expect(auxiliaryBlocks("compaction", rows)).toEqual([
    text(transcript), text("\n\n"), text(template), text("\n\n"), text(nudge),
  ])
  expect(auxiliaryPrompt("compaction", rows)).toBe(`${transcript}\n\n${template}\n\n${nudge}`)
})

test("generate keeps a historical user turn tagged and its final request blocks raw", () => {
  const rows = [
    { role: "user" as const, content: [text("earlier question")] },
    { role: "assistant" as const, content: [text("earlier answer")] },
    { role: "user" as const, content: [
      text("final request"), text("second part"), { type: "file" as const, mediaType: "image/png", data: "Ag==" },
    ] },
  ]
  expect(auxiliaryBlocks("generate", rows)).toEqual([
    text("<user>\nearlier question\n</user>\n\n<assistant>\nearlier answer\n</assistant>"),
    text("\n\n"), text("final request"), text("second part"), toolAttachment("image/png", "Ag=="),
  ])
})

test("auxiliary guards never promote an earlier user turn when the last row is local or empty", () => {
  const local = { role: "assistant" as const, content: [{ ...text("STATUS"),
    providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } }] }
  const rows = [{ role: "user" as const, content: [text("earlier")] }, { role: "user" as const, content: [text("request")] }]
  expect(auxiliaryBlocks("generate", [...rows, local] as any)).toEqual([])
  expect(auxiliaryBlocks("compaction", [...rows, local] as any)).toEqual([])
  expect(auxiliaryPrompt("generate", [...rows, local] as any)).toBeUndefined()
  expect(auxiliaryBlocks("compaction", [...rows, { role: "user" as const, content: [text("  ")] }] as any)).toEqual([])
})

function auxiliaryCheckpoints() {
  const rows = ["first", "second", "steered"].map(value => ({ role: "assistant" as const, content: [text(value)] }))
  const p = new Projection()
  for (const row of rows) p.response(row as any)
  const state = snapshot(p.frame([], false))
  state.groups[0].boundary = { messageId: "native-1" }
  state.groups[1].boundary = { messageId: "native-2" }
  return { rows, p, state }
}

test("auxiliary history catches up from the latest settled boundary before a boundaryless reply", () => {
  const { rows, p, state } = auxiliaryCheckpoints()
  p.input("new", "User", "unseen")
  const groups = sync.buildAuxiliaryHistory([...rows, { role: "user", id: "new", content: [text("unseen")] }] as any)
  expect(sync.matchAuxiliaryHistory(groups, state)).toEqual({
    forkAt: 2, forkPoint: "native-2", catchUp: sync.historyBlocks(p.groups, 2),
  })
})

for (const earlier of [true, false]) {
  test(`auxiliary history skips a pending tool boundary ${earlier ? "with" : "without"} an earlier settled boundary`, () => {
    const p = new Projection()
    const rows = [
      ...(earlier ? [{ role: "assistant", content: [text("done")] }] : []),
      { role: "assistant", content: [{ type: "tool-call", id: "c", name: "run", input: {} }] },
    ]
    for (const row of rows) p.response(row as any)
    const state = snapshot(p.frame([], false))
    if (earlier) state.groups[0].boundary = { messageId: "done" }
    state.groups.at(-1)!.boundary = { messageId: "pending" }
    const groups = sync.buildAuxiliaryHistory(rows as any)
    expect(groups.at(-1)?.settled).toBe(false)
    expect(sync.matchAuxiliaryHistory(groups, state)).toEqual(earlier
      ? { forkAt: 1, forkPoint: "done", catchUp: sync.historyBlocks(p.groups, 1) }
      : undefined)
  })
}

test("auxiliary history rejects divergence after a settled boundary", () => {
  const { rows, state } = auxiliaryCheckpoints()
  rows[1].content = [text("edited")]
  expect(sync.matchAuxiliaryHistory(sync.buildAuxiliaryHistory(rows as any), state)).toBeUndefined()
})

test("auxiliary history rejects interrupted state despite earlier settled boundaries", () => {
  const { rows, state } = auxiliaryCheckpoints()
  state.groups[2].boundary = { messageId: "native-3" }
  state.interrupted = true
  expect(sync.matchAuxiliaryHistory(sync.buildAuxiliaryHistory(rows as any), state)).toBeUndefined()
})

test("checkpoint interleaves each group's attachments, respects start and closes after the last file", () => {
  const groups = ["skip", "first", "second"].map((text, i) => ({
    text, hash: text, settled: true, images: [toolAttachment("image/png", String(i))],
  }))
  const blocks = sync.historyBlocks(groups, 1)
  expect(blocks.map(b => b.type === "text" ? b.text : b.type === "image" ? `[${b.data}]` : "").join(""))
    .toMatch(/^<conversation-checkpoint>[^]*first\[1\]\s*second\[2\]\s*<\/conversation-checkpoint>$/)
  expect(JSON.stringify(blocks)).not.toContain("skip")
  expect(sync.historyBlocks(groups, 4)).toEqual([])
})

test("tool image payloads are not validated, padded or clipped by the bridge", () => {
  for (const data of ["Ag", "bad shape!", "A".repeat(28 * 1024 * 1024)]) {
    const block = toolAttachment("image/png", data)
    expect(block.type).toBe("image")
    if (block.type === "image") expect(block.data === data).toBe(true)
  }
  const result = extractToolResultsFromPrompt([{ role: "tool", content: [{
    type: "tool-result", toolName: "read", toolCallId: "id", output: { type: "content", value: [
      text("caption"), { type: "image-data", mediaType: "image/png", data: "Ag" },
      { type: "file-data", mediaType: "image/jpeg", data: "data:image/jpeg;base64,A!" },
    ] },
  }] }], new Set(["id"])).get("id")
  expect(result?.blocks).toEqual([text("caption"), { type: "image", mimeType: "image/png", data: "Ag" },
    { type: "image", mimeType: "image/jpeg", data: "A!" }])
})

test("host history: canonical tool pairs, no reasoning, no action replay or orphan fork", () => {
  function project(reverse: boolean, changed = false) {
    const p = new Projection()
    p.input("q", "User", "question")
    p.response({ role: "assistant", content: [{ type: "text", text: "first" }] } as any)
    p.response({ role: "assistant", content: [
      { type: "reasoning", text: reverse ? "private" : "other reasoning" },
      { type: "tool-call", id: "call", name: "execute", input: reverse ? { b: 2, a: 1 } : { a: 1, b: 2 } },
    ] } as any)
    p.response({ role: "tool", content: [{ type: "tool-result", id: "call", name: "execute",
      result: { type: "text", value: changed ? "revised result" : "settled result" } }] } as any)
    return p.frame([], false)
  }
  const original = project(false)
  const state = snapshot(original)
  state.groups[1] = replyCheckpoint("first", "step-1")
  state.groups[2].boundary = state.groups[1].boundary
  expect(decision(project(true), state)).toEqual({ kind: "continue", start: 4 })
  expect(decision(project(true, true), state)).toMatchObject({ kind: "changed", forkAt: 2 })
  const rendered = historyText(original.past, 0)
  expect(rendered).toContain("settled result")
  expect(rendered).not.toMatch(/reasoning|private/)
  expect(rendered).toContain('"a":1')
  expect(validRecord(state)).toBe(true)
  expect(validRecord({ groups: [{ hash: "not a hash" }] })).toBe(false)
  expect(JSON.stringify(state)).not.toMatch(/question|first|result/)
})

test("host history: checkpoint identity survives text chunking but not a changed answer", () => {
  const p = new Projection()
  p.input("q", "User", "hello")
  p.response({ role: "assistant", content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } as any)
  const f = p.frame([], false)
  expect(f.groups[1].hash).toBe(replyCheckpoint("ab").hash)
  expect(f.groups[1].hash).not.toBe(replyCheckpoint("a").hash)
  expect(decision(f, { groups: [f.groups[0]] })).toEqual({ kind: "catch-up", start: 1 })
  expect(decision(f, undefined).kind).toBe("fresh")
})
