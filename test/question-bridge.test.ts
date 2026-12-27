import { expect, test } from "bun:test"
import { elicitationToQuestions, parseQuestionToolAnswers, type OpenCodeQuestion } from "../src/question-bridge.js"

const form = (properties: Record<string, unknown>, required?: string[]) =>
  elicitationToQuestions({ requestedSchema: { type: "object", properties, required } as any })
const choice = { type: "string", oneOf: [{ const: "a", title: "A", description: "First" }] }
const free = { type: "string" }
const multi = (...labels: string[]) => ({ type: "array", items: { type: "string", enum: labels } })
const output = (body: string) =>
  `User has answered your questions: ${body}. You can now continue with the user's answers in mind.`
const answerText = (questions: readonly Pick<OpenCodeQuestion, "question">[], answers: readonly string[]) =>
  output(questions.map((q, index) => `"${q.question}"="${answers[index]}"`).join(", "))

test("numeric order preserves distinct raw keys and pairs only matching other fields", () => {
  const bridge = form({ q10: free, q1: choice, q2: free, q01_other: free, q01: { type: "array", items: choice } })!
  expect(bridge.respond([["A", "custom"], ["A"], ["two"], ["ten"]]))
    .toEqual({ q01: ["a"], q01_other: "custom", q1: "a", q2: "two", q10: "ten" })
})

test("ambiguous label sequences decline while structured answers retain their meaning", () => {
  for (const [raw, labels] of [
    ["A, B", ["A, B", "A", "B"]],
    ["A, B, C", ["A, B", "C", "A", "B, C"]],
  ] as const) {
    const bridge = form({ q1: { type: "array", items: { anyOf: labels.map(value => ({ const: value })) } } })!
    expect(parseQuestionToolAnswers(output(`"${bridge.questions[0].question}"="${raw}"`), bridge.questions)).toBeUndefined()
    expect(bridge.respond([[labels[0]]])).toEqual({ q1: [labels[0]] })
    const pair = labels.slice(-2)
    expect(bridge.respond([pair])).toEqual({ q1: pair })
  }
})

test("answer text containing another question's framing must not silently change the split", () => {
  const { questions } = form({ q1_other: free, q2_other: free })!
  const [a, b] = questions.map(q => q.question)
  expect(parseQuestionToolAnswers(output(`"${a}"="one", "${b}"="two", "${b}"="three"`), questions)).toBeUndefined()
  expect(parseQuestionToolAnswers(output(`"${a}"="one", "${b}"="two"`), questions)).toEqual([["one"], ["two"]])
  const third = { ...questions[1], question: "Third" }
  expect(parseQuestionToolAnswers(output(`"${a}"="one", "${b}"="two", "Third"="three", "${b}"="four"`),
    [...questions, third])).toEqual([["one"], ["two"], [`three", "${b}"="four`]])
})

test("enum, boolean, and free text map back to typed values with schema descriptions", () => {
  const bridge = form({
    color: { type: "string", enum: ["Blue", "Red"], description: "Pick a color" },
    pets: multi("Dog, small", "Cat"), pets_other: free,
    confirm: { type: "boolean" }, notes: { type: "string", description: "Any notes?" },
  }, ["confirm"])!
  expect(bridge.questions[0].question).toContain("Pick a color")
  expect(bridge.questions[0].question).toContain("Listed options only.")
  expect(bridge.questions[0].question).not.toContain("Free text is allowed.")
  expect(bridge.questions[1].multiple).toBe(true)
  expect(bridge.questions[1].question).toContain("Free text is allowed.")
  expect(bridge.questions[1].question).not.toContain("Listed options only.")
  expect(bridge.questions[2].options.map(o => o.label)).toEqual(["Yes", "No"])
  expect(bridge.questions[2].question).toContain("Listed options only.")
  expect(bridge.questions[3].question).toContain("Any notes?")
  expect(bridge.questions[3].question).toContain("Free text is allowed.")
  expect(bridge.respond([["Blue"], ["Dog, small", "Cat", "fish"], ["No"], ["text"]]))
    .toEqual({ color: "Blue", pets: ["Dog, small", "Cat"], pets_other: "fish", confirm: false, notes: "text" })
  expect(bridge.respond([[], [], ["Yes"]])).toEqual({ confirm: true })
  expect(bridge.respond([["Blue"]])).toBeUndefined()
  expect(bridge.respond([[], [], ["Maybe"]])).toBeUndefined()
  // One `_other` string cannot preserve two distinct typed answers.
  expect(bridge.respond([["Blue"], ["Dog, small", "one", "two"], ["Yes"], ["text"]])).toBeUndefined()
  expect(bridge.respond([["Blue"], ["Cat", "one, two"], ["No"], ["  kept  "]]))
    .toEqual({ color: "Blue", pets: ["Cat"], pets_other: "one, two", confirm: false, notes: "  kept  " })
})

test("closed choices show descriptions and reject partial or unsupported answers", () => {
  const bridge = form({ q1: { ...choice, description: "Choose one" }, q2: multi("B"), q3: { type: "boolean" } })!
  expect(bridge.questions[0].question).toContain("Choose one")
  expect(bridge.questions[0].options[0].description).toBe("First")
  for (const q of bridge.questions) expect(q.question).toMatch(/only|no free text/i)
  for (const q of bridge.questions) expect(q.question).not.toContain("Free text is allowed.")
  expect(bridge.respond([["A"], ["B", "unknown"]])).toBeUndefined()
  expect(bridge.respond([["custom"]])).toBeUndefined()
  expect(bridge.respond([["A", "A"]])).toBeUndefined()
})

test("prompts state free text and keep field/option descriptions without extra schema fields", () => {
  const bridge = form({
    q1: { type: "string", title: "Color", description: "Pick one", oneOf: [{ const: "1", title: "Blue", description: "Sky" }] },
    q1_other: { type: "string", title: "Other", description: "Say why" },
    q2: { type: "string", title: "Notes", description: "Anything to add?" },
    q3: { type: "boolean", title: "Sure?", description: "Confirm" },
  })!
  expect(bridge.questions).toEqual([
    {
      header: "Question 1",
      question: "Color\nPick one\nSay why\nFree text is allowed.",
      options: [{ label: "Blue", description: "Sky" }],
    },
    {
      header: "Question 2",
      question: "Notes\nAnything to add?\nFree text is allowed.",
      options: [],
    },
    {
      header: "Question 3",
      question: "Sure?\nConfirm\nListed options only.",
      options: [{ label: "Yes", description: "" }, { label: "No", description: "" }],
    },
  ])
  expect(bridge.questions.map(question => Object.keys(question).sort())).toEqual([
    ["header", "options", "question"],
    ["header", "options", "question"],
    ["header", "options", "question"],
  ])
})

test("parses unambiguous closed and open display answers", () => {
  const closed = form({
    q1: { type: "string", title: "Pick", enum: ["Red", "Blue"] },
    q2: { type: "array", title: "Pick many", items: { type: "string", enum: ["A", "B", "C, D"] } },
  })!
  // Core accepts a single typed "A, B" even when the schema forbids it.
  expect(parseQuestionToolAnswers(answerText(closed.questions, ["Red", "A, B"]), closed.questions)).toBeUndefined()
  expect(closed.respond([["Red"], ["A, B"]])).toBeUndefined()
  expect(closed.respond([["Red"], ["A", "B"]])).toEqual({ q1: "Red", q2: ["A", "B"] })
  expect(parseQuestionToolAnswers(answerText(closed.questions, ["Red", "C, D"]), closed.questions))
    .toEqual([["Red"], ["C, D"]])
  expect(parseQuestionToolAnswers(answerText(closed.questions, ["Other", "A"]), closed.questions)).toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(closed.questions, ["Red", "A, C"]), closed.questions)).toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(closed.questions, ["Unanswered", "Unanswered"]), closed.questions))
    .toBeUndefined()

  const open = form({
    q1: { type: "string", title: "Pick", enum: ["Red"] },
    q1_other: free,
    q2: { type: "array", title: "Pets", items: { type: "string", enum: ["Cat", "Dog, small"] } },
    q2_other: free,
    q3_other: free,
  })!
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "Cat", "hello"]), open.questions))
    .toEqual([["Red"], ["Cat"], ["hello"]])
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "Dog, small", "hello"]), open.questions))
    .toEqual([["Red"], ["Dog, small"], ["hello"]])
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "custom", "a, b"]), open.questions))
    .toEqual([["Red"], ["custom"], ["a, b"]])
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "a fish, really", "hello"]), open.questions))
    .toEqual([["Red"], ["a fish, really"], ["hello"]])
  // Skip marker, label and typed text collide.
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Unanswered", "Cat", "hello"]), open.questions))
    .toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "Unanswered", "hello"]), open.questions))
    .toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "Cat", "Unanswered"]), open.questions))
    .toBeUndefined()
  // Label + typed vs typed whole, and labels vs typed whole.
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "Dog, small, a fish", "hello"]), open.questions))
    .toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(open.questions, ["Red", "Cat, Dog, small", "hello"]), open.questions))
    .toBeUndefined()
})

test("whole label vs label plus typed and comma labels decline only when ambiguous", () => {
  const overlapping = form({
    q1: { type: "array", title: "Pick", items: { type: "string", enum: ["A, B", "A"] } },
    q1_other: free,
  })!
  expect(parseQuestionToolAnswers(answerText(overlapping.questions, ["A, B"]), overlapping.questions)).toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(overlapping.questions, ["A"]), overlapping.questions)).toEqual([["A"]])
  expect(parseQuestionToolAnswers(answerText(overlapping.questions, ["custom"]), overlapping.questions)).toEqual([["custom"]])

  const commaLabel = form({
    q1: { type: "array", title: "Pick", items: { type: "string", enum: ["A, B"] } },
    q1_other: free,
  })!
  expect(parseQuestionToolAnswers(answerText(commaLabel.questions, ["A, B"]), commaLabel.questions))
    .toEqual([["A, B"]])
  expect(parseQuestionToolAnswers(answerText(commaLabel.questions, ["A, B, extra"]), commaLabel.questions))
    .toBeUndefined()
})

test("closed multi-select requires structured answers for long joined rows even with a unique label split", () => {
  const { questions, respond } = form({ q1: multi("A", "B", "C", "B, C") })!
  const row = Array<string>(25_000).fill("A")
  const raw = row.join(", ")
  expect(parseQuestionToolAnswers(answerText(questions, [raw]), questions)).toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(questions, [`${raw}, B, C`]), questions)).toBeUndefined()
  expect(respond([row])).toEqual({ q1: row })
})

test("open multi-select preserves long typed text unless a boundary label permits a split", () => {
  const { questions } = form({ q1: multi("A"), q1_other: free })!
  const raw = "custom, ".repeat(25_000) + "end"
  expect(parseQuestionToolAnswers(answerText(questions, [raw]), questions)).toEqual([[raw]])
  for (const ambiguous of [`A, ${raw}`, `${raw}, A`, "A, ".repeat(25_000) + "custom"]) {
    expect(parseQuestionToolAnswers(answerText(questions, [ambiguous]), questions)).toBeUndefined()
  }
})

test("Unanswered can always be typed in Core; only structured skips are reliable", () => {
  const literal = form({
    q1: { type: "string", title: "One", enum: ["Unanswered"] },
    q2: { type: "array", title: "Two", items: { type: "string", enum: ["Unanswered"] } },
  })!
  expect(parseQuestionToolAnswers(answerText(literal.questions, ["Unanswered", "Unanswered"]), literal.questions))
    .toBeUndefined()
  expect(literal.respond([["Unanswered"], ["Unanswered"]]))
    .toEqual({ q1: "Unanswered", q2: ["Unanswered"] })

  const ordinary = form({
    q1: { type: "string", title: "One", enum: ["A"] },
    q2: multi("A"),
  })!
  for (const row of [["Unanswered", "Unanswered"], ["A", "Unanswered"], ["Unanswered", "A"], ["", "A"]]) {
    expect(parseQuestionToolAnswers(answerText(ordinary.questions, row), ordinary.questions)).toBeUndefined()
  }
  expect(ordinary.respond([[], ["A"]])).toEqual({ q2: ["A"] })
  expect(parseQuestionToolAnswers(answerText(ordinary.questions, ["A, Unanswered", "A"]), ordinary.questions))
    .toBeUndefined()
})

test("structured answers map exact keys and values, and reject lossy rows", () => {
  const bridge = form({
    q1: { type: "string", title: "Pick", oneOf: [{ const: "1", title: "One" }, { const: "2", title: "Two" }] },
    q1_other: free,
    q2: { type: "boolean" },
    q3: { type: "array", items: { type: "string", enum: ["X", "Y, Z"] } },
    q3_other: free,
    q4: { type: "string", title: "Notes" },
  }, ["q2"])!
  expect(bridge.respond([["One"], ["No"], ["Y, Z", "extra, text"], ["  kept  "]]))
    .toEqual({ q1: "1", q2: false, q3: ["Y, Z"], q3_other: "extra, text", q4: "  kept  " })
  expect(bridge.respond([[], ["Yes"]])).toEqual({ q2: true })
  expect(bridge.respond([["One", "typed"], ["Yes"]])).toBeUndefined()
  expect(bridge.respond([["Two"], ["Yes"], ["X", "one", "two"]])).toBeUndefined()
  expect(bridge.respond([["Two"], ["Yes"], ["X", "same", "same"]])).toBeUndefined()
  expect(bridge.respond([["Two"], ["Yes"], ["X", "   "]])).toBeUndefined()
  expect(bridge.respond([["Two"], ["Yes"], [], [], []])).toBeUndefined()
  expect(bridge.respond([["Two"]])).toBeUndefined()
})

test("supports oneOf, anyOf, enum, standalone other, and required text keys", () => {
  const bridge = form({
    q1: { type: "string", title: "One", oneOf: [{ const: "a", title: "A" }] },
    q2: { type: "string", title: "Two", anyOf: [{ const: "b", title: "B" }] },
    q3: { type: "string", title: "Three", enum: ["C"] },
    q4: { type: "array", title: "Four", items: { oneOf: [{ const: "d", title: "D" }] } },
    q5: choice,
    q5_other: free,
  }, ["q5_other"])!
  expect(bridge.questions.map(q => q.multiple ?? false)).toEqual([false, false, false, true, false])
  expect(bridge.respond([["A"], ["B"], ["C"], ["D"], ["custom"]]))
    .toEqual({ q1: "a", q2: "b", q3: "C", q4: ["d"], q5_other: "custom" })
  expect(bridge.questions[4].options).toEqual([])
  expect(bridge.respond([["A"], ["B"], ["C"], ["D"], ["A"]]))
    .toEqual({ q1: "a", q2: "b", q3: "C", q4: ["d"], q5_other: "A" })
  expect(form({ q2_other: free })!.respond([["free"]])).toEqual({ q2_other: "free" })
})

test("single-choice pairs expose only modes that can satisfy required keys", () => {
  const fields = {
    q01: { ...choice, description: "Pick one" },
    q01_other: { ...free, description: "Tell us more" },
  }
  const closed = form(fields, ["q01"])!
  expect(closed.questions[0].question).toBe("q01\nPick one\nListed options only.")
  expect(closed.questions[0].options).toEqual([{ label: "A", description: "First" }])
  expect(closed.respond([["A"]])).toEqual({ q01: "a" })
  expect(closed.respond([["custom"]])).toBeUndefined()
  expect(parseQuestionToolAnswers(answerText(closed.questions, ["custom"]), closed.questions)).toBeUndefined()

  const typed = form(fields, ["q01_other"])!
  expect(typed.questions[0].question).toBe("q01\nPick one\nTell us more\nFree text is allowed.")
  expect(typed.questions[0].options).toEqual([])
  expect(typed.respond([["A"]])).toEqual({ q01_other: "A" })
  expect(form(fields, ["q01", "q01_other"])).toBeUndefined()

  const both = form({ ...fields, q01: multi("A") }, ["q01", "q01_other"])!
  expect(both.questions[0].question).toContain("Select at least one listed option. Include a free-text answer.")
  expect(both.respond([["A", "custom"]])).toEqual({ q01: ["A"], q01_other: "custom" })
  expect(both.respond([["A"]])).toBeUndefined()
  expect(both.respond([["custom"]])).toBeUndefined()
})

test("declines unsupported schema constraints at every level without dropping sibling fields", () => {
  for (const field of [
    { ...free, minLength: 3 },
    { ...choice, pattern: "^z" },
    { ...multi("A", "B"), maxItems: 1 },
    { ...multi("A"), uniqueItems: true },
    { type: "array", items: { ...choice, minLength: 2 } },
    { type: "string", oneOf: [{ const: "A", pattern: "^B" }] },
    { type: "string", oneOf: [{ const: "A" }, { const: "A" }] },
    { type: "array", items: { anyOf: [{ const: "A", not: { const: "A" } }] } },
    { type: "boolean", allOf: [{ const: true }] },
  ]) expect(form({ q1: free, q2: field })).toBeUndefined()
  expect(form({ q1: choice, q1_other: { ...free, pattern: "^other" } })).toBeUndefined()
  expect(form({ q1: choice, q1_other: { ...free, minLength: 5 } }, ["q1"])).toBeUndefined()
  expect(elicitationToQuestions({ requestedSchema: {
    type: "object", properties: { q1: free }, maxProperties: 0,
  } as any })).toBeUndefined()
})

test("unsupported or inconsistent forms are rejected in full", () => {
  for (const field of [
    { type: "number" }, { type: "integer" }, { type: "object" },
    { type: "array" }, { type: "array", items: multi("A") },
    { type: "array", items: { type: "string" } },
    { type: "array", items: { type: "string", const: "A" } },
    { type: "array", items: { type: "boolean" } },
    { type: "array", items: { anyOf: [{ const: "A" }], enum: ["A"] } },
    { type: "array", oneOf: [{ const: "A" }] }, { type: "array", enum: ["A"] },
    { type: "boolean", enum: ["Yes"] }, { type: "boolean", oneOf: [{ const: "Yes" }] },
    { type: "string", oneOf: [{ const: "A" }], enum: ["A"] },
    { type: "string", oneOf: [] }, { type: "string", enum: [] },
    { type: "string", oneOf: [{ const: 1 }] }, { type: "string", enum: ["A", 2] },
    { type: "string", enum: [{ const: "A" }] },
    { type: "string", oneOf: [{ const: "A", type: "number" }] },
    { type: "string", const: "A" },
  ]) {
    expect(form({ q1: choice, q2: field })).toBeUndefined()
  }
  expect(form({ q1: choice }, ["missing"])).toBeUndefined()
  expect(form({ q1: choice, q1_other: free }, ["q1", "q1_other"])).toBeUndefined()
  expect(form({ q1: { type: "boolean" }, q1_other: free })).toBeUndefined()
  expect(form({ q1: free, q1_other: free })).toBeUndefined()
  expect(form({ q1: choice, q1_other: { type: "string", enum: ["X"] } })).toBeUndefined()
  expect(form({ q1: choice, q1_other: { type: "string", const: "X" } })).toBeUndefined()
  expect(form({ q1: choice, q1_other: null })).toBeUndefined()
  expect(form({ q1: choice, q1_other: free, q1_other_other: free })).toBeUndefined()
  expect(form({ q1: choice, q2: null })).toBeUndefined()
  expect(form({ " ": free })).toBeUndefined()
  expect(form({})).toBeUndefined()
  expect(elicitationToQuestions({ requestedSchema: { type: "array", properties: {} } as any })).toBeUndefined()
  expect(elicitationToQuestions({ requestedSchema: { type: "object", properties: [] } as any })).toBeUndefined()
  expect(elicitationToQuestions({
    requestedSchema: { type: "object", properties: { q1: free }, required: ["q1", 2] } as any,
  })).toBeUndefined()
})
