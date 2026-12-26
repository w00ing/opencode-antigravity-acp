import { expect, test } from "bun:test"
import { Projection, decision, historyText, replyCheckpoint, snapshot, validRecord } from "../src/history-sync.js"
import * as sync from "../src/history-sync.js"
import { auxiliaryPrompt, extractToolResultsFromPrompt, toolAttachment } from "../src/history-sanitizer.js"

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
    expect(auxiliaryPrompt(kind, [{ role: "assistant", content: [text(past)] }, { role: "user", content: [text(request)] }]))
      .toBe(`[Historical assistant]: ${past}\n\n[Final request]\n${request}`)
  }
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
