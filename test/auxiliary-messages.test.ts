import { expect, test } from "bun:test"
import { auxiliaryMessages, AUXILIARY_MESSAGE_BYTES } from "../src/history-sanitizer.js"

const text = (t: string) => ({ type: "text" as const, text: t })
const joined = (chunks: ReturnType<typeof auxiliaryMessages>) =>
  chunks.map(c => c.slice(1).flatMap(b => b.type === "text" ? [b.text] : []).join("")).join("")

test("small auxiliary requests stay one unchanged message", () => {
  const blocks = [text("history"), text("\n\n"), text("REQUEST")]
  expect(auxiliaryMessages(blocks)).toEqual([blocks])
})

test("oversized replay is split in order and the request stays last, whole", () => {
  const line = "가나다라마바사 Korean and English history line\n"
  const history = line.repeat(Math.ceil((AUXILIARY_MESSAGE_BYTES * 2.6) / Buffer.byteLength(line)))
  const request = "You MUST summarize the conversation above.\n## Objective"
  const image = { type: "image" as const, data: "Ag==", mimeType: "image/png" }
  const chunks = auxiliaryMessages([text(history), image, text("\n\n"), text(request)])
  expect(chunks.length).toBeGreaterThanOrEqual(3)
  for (const chunk of chunks) {
    const bytes = chunk.reduce((n, b) => n + (b.type === "text" ? Buffer.byteLength(b.text) : 8_000), 0)
    expect(bytes).toBeLessThanOrEqual(AUXILIARY_MESSAGE_BYTES)
  }
  expect(chunks.slice(0, -1).every(c => c[0].type === "text" && c[0].text.includes('reply only with "OK"'))).toBe(true)
  const last = chunks.at(-1)!
  expect(last[0].type === "text" && last[0].text).toContain("followed by the request")
  expect(last.at(-1)).toEqual(text(request))
  expect(chunks.flat().filter(b => b.type === "image")).toEqual([image])
  expect(joined(chunks).replace(request, "")).toBe(history + "\n\n")
})

test("splitting never breaks a surrogate pair", () => {
  const history = "😀".repeat(AUXILIARY_MESSAGE_BYTES / 2)
  const chunks = auxiliaryMessages([text(history), text("REQ")])
  for (const chunk of chunks) for (const b of chunk) if (b.type === "text") expect(b.text.isWellFormed()).toBe(true)
  expect(joined(chunks)).toBe(history + "REQ")
})
