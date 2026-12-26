import { expect, test } from "bun:test"
import { Projection, decision, historyText, replyCheckpoint, snapshot, validRecord } from "../src/history-sync.js"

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
  state.groups[1] = replyCheckpoint("first", "step-1", state.groups[0].hash)
  state.groups[2].boundary = state.groups[1].boundary
  expect(decision(project(true), state)).toEqual({ kind: "continue", start: 4 })
  expect(decision(project(true, true), state)).toMatchObject({ kind: "changed", forkAt: 2 })
  const rendered = historyText(original.past, 0)
  expect(rendered).toContain("settled result")
  expect(rendered).not.toMatch(/reasoning|private|"a":1/)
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
