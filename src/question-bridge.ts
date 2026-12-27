import type { AcpElicitationRequestParams } from "./acp-client.js"

/**
 * Bridges Antigravity questions (`ask_question`) to OpenCode's native
 * `question` tool. Answers follow OpenCode's semantics: a single choice is
 * either one option or typed text, and a multiple choice is the selected
 * options plus optional typed text.
 */

/** Input shape of one entry in OpenCode's `question` tool. */
export interface OpenCodeQuestion {
  readonly question: string
  readonly header: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description: string }>
  readonly multiple?: boolean
}

/** Internal only: never add fields outside the Core question tool schema. */
const questionMeta = new WeakMap<OpenCodeQuestion, { readonly textAllowed: boolean }>()

interface BridgedQuestions {
  readonly questions: readonly OpenCodeQuestion[]
  /**
   * Maps answers (labels or typed text, per question) back to elicitation
   * content. Empty or invalid submissions return `undefined`.
   */
  readonly respond: (answers: ReadonlyArray<readonly string[] | undefined>) => AcpElicitationContent | undefined
}

type AcpElicitationContent = Record<string, string | string[] | boolean>

interface Choice {
  readonly label: string
  readonly value: string
  readonly description: string
}

interface QuestionPlan {
  readonly question: string
  /** `qN`: the selected option ID(s). Absent for free-form questions. */
  readonly choiceKey?: string
  /** `qN_other`: typed text. */
  readonly textKey?: string
  readonly choices: readonly Choice[]
  readonly multiple: boolean
  readonly boolean?: boolean
}

/** agy names questions `qN` (choices) and `qN_other` (typed text). */
const QUESTION_KEY = /^q(\d+)$/
const FREE_TEXT_ALLOWED = "Free text is allowed."
const LISTED_OPTIONS_ONLY = "Listed options only."

function asRecord(value: unknown): Record<string, any> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, any>) : undefined
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined
}

const choiceForms = ["oneOf", "anyOf", "enum"]

// Only accept keywords whose effect we can preserve. Apply this at every
// schema level, including array items and individual const alternatives.
function supported(schema: Record<string, any>, ...keys: string[]): boolean {
  return Object.keys(schema).every(key =>
    key === "type" || key === "title" || key === "description" || keys.includes(key))
}

function readChoices(schema: Record<string, any> | undefined): Choice[] | undefined {
  if (!schema || !supported(schema, ...choiceForms) || ("type" in schema && schema.type !== "string")) return
  const forms = choiceForms.filter(key => key in schema)
  if (forms.length !== 1) return
  const variants = schema[forms[0]]
  if (!Array.isArray(variants) || !variants.length) return
  // Labels are the answer identity in OpenCode, so they must be unique.
  const seen = new Set<string>()
  const values = new Set<string>()
  const choices: Choice[] = []
  for (const item of variants) {
    const variant = forms[0] === "enum" ? { const: item } : asRecord(item)
    if (!variant || !supported(variant, "const") || ("type" in variant && variant.type !== "string")) return
    const value = variant.const
    // Repeated const values match more than one branch of oneOf.
    if (typeof value !== "string" || (forms[0] === "oneOf" && values.has(value))) return
    values.add(value)
    const label = nonEmpty(variant.title) ?? value
    let unique = label
    for (let n = 2; seen.has(unique); n++) unique = `${label} (${n})`
    seen.add(unique)
    choices.push({ label: unique, value, description: nonEmpty(variant.description) ?? "" })
  }
  return choices
}

function freeText(field: Record<string, any>): boolean {
  return field.type === "string" && supported(field)
}

function planQuestion(key: string, field: Record<string, any>, required: readonly string[], other?: Record<string, any>): QuestionPlan | undefined {
  if (other && !freeText(other)) return
  const multiple = field.type === "array"
  const choiceRequired = required.includes(key)
  const textRequired = required.includes(`${key}_other`)
  // Core single-select can submit a choice OR custom text, never both.
  if (other && !multiple && choiceRequired && textRequired) return
  const textKey = other && (multiple || !choiceRequired) ? `${key}_other` : undefined
  const title = nonEmpty(field.title) ?? key
  const hint = textKey ? nonEmpty(other?.description) : undefined
  const prompt = [title, nonEmpty(field.description), hint === `Optional free-form answer to: ${title}` ? undefined : hint]
    .filter(Boolean).join("\n")
  if (freeText(field)) {
    if (other) return
    return { question: `${prompt}\n${FREE_TEXT_ALLOWED}`, textKey: key, choices: [], multiple: false }
  }
  const boolean = field.type === "boolean"
  if (!multiple && !boolean && field.type !== "string") return
  if (multiple && !supported(field, "items")) return
  if (boolean && (other || !supported(field))) return
  const choices = boolean ? ["Yes", "No"].map(label => ({ label, value: label, description: "" }))
    : readChoices(multiple ? asRecord(field.items) : field)
  if (!choices) return
  if (!multiple && textRequired) {
    return { question: `${prompt}\n${FREE_TEXT_ALLOWED}`, textKey, choices: [], multiple: false }
  }
  const instructions = [textKey ? FREE_TEXT_ALLOWED : LISTED_OPTIONS_ONLY]
  if (multiple && textKey && choiceRequired) instructions.push("Select at least one listed option.")
  if (multiple && textRequired) instructions.push("Include a free-text answer.")
  return {
    question: `${prompt}\n${instructions.join(" ")}`,
    choiceKey: key, textKey, choices, multiple, boolean,
  }
}

/**
 * Converts the form `agy acp` sends for `ask_question` into OpenCode
 * questions. Returns `undefined` for any other form.
 */
export function elicitationToQuestions(params: AcpElicitationRequestParams): BridgedQuestions | undefined {
  if (params.mode !== undefined && params.mode !== "form") return undefined
  const schema = asRecord(params.requestedSchema)
  const properties = asRecord(schema?.properties)
  if (!schema || schema.type !== "object" || !properties) return
  if (!supported(schema, "properties", "required", "additionalProperties", "$schema")) return
  if ("additionalProperties" in schema && typeof schema.additionalProperties !== "boolean") return
  const required = schema.required === undefined ? [] : schema.required
  if (!Array.isArray(required) || required.some(k => typeof k !== "string" || !Object.hasOwn(properties, k))) return

  // A standalone qN_other is a free-text question. Pair by spelling, not number.
  const keys = Object.keys(properties).filter(k => !k.endsWith("_other") || !Object.hasOwn(properties, k.slice(0, -6)))
  const order = (key: string) => QUESTION_KEY.exec(key.replace(/_other$/, ""))?.[1]
  keys.sort((a, b) => {
    const x = order(a), y = order(b)
    if (!x || !y) return x ? -1 : y ? 1 : 0
    const difference = BigInt(x) - BigInt(y)
    return difference < 0n ? -1 : difference > 0n ? 1 : a < b ? -1 : a > b ? 1 : 0
  })
  const plans: QuestionPlan[] = []
  for (const key of keys) {
    const field = asRecord(properties[key])
    const paired = Object.hasOwn(properties, `${key}_other`)
    const other = paired ? asRecord(properties[`${key}_other`]) : undefined
    if (!key.trim() || !field || (paired && (!other || Object.hasOwn(properties, `${key}_other_other`)))) return
    const plan = planQuestion(key, field, required, other)
    if (!plan) return undefined
    plans.push(plan)
  }
  if (plans.length === 0) return undefined

  return {
    questions: plans.map((plan, index) => {
      const question: OpenCodeQuestion = {
        header: plans.length > 1 ? `Question ${index + 1}` : "Question",
        question: plan.question,
        options: plan.choices.map(({ label, description }) => ({ label, description })),
        ...(plan.multiple ? { multiple: true } : {}),
      }
      questionMeta.set(question, { textAllowed: Boolean(plan.textKey) })
      return question
    }),
    respond: (answers) => {
      if (answers.length > plans.length) return
      const content: AcpElicitationContent = Object.create(null)
      for (const [index, plan] of plans.entries()) {
        const answer = answers[index] ?? []
        if (!Array.isArray(answer) || (!plan.multiple && answer.length > 1)) return
        const values: string[] = []
        const typed: string[] = []
        for (const entry of answer) {
          if (typeof entry !== "string") return
          const choice = plan.choices.find((c) => c.label === entry)
          if (choice) values.push(choice.value)
          else if (plan.textKey && entry.trim()) typed.push(entry)
          else return
        }
        // One `_other` string cannot represent several distinct typed answers.
        if (typed.length > 1) return
        if (plan.choiceKey && values.length > 0) {
          content[plan.choiceKey] = plan.boolean ? values[0] === "Yes" : plan.multiple ? values : values[0]
        }
        if (plan.textKey && typed.length === 1) {
          content[plan.textKey] = typed[0]
        }
      }
      if (!Object.keys(content).length || required.some(key => !Object.hasOwn(content, key))) return
      return content
    },
  }
}

const ANSWER_PREFIX = "User has answered your questions: "
const ANSWER_SUFFIX = ". You can now continue with the user's answers in mind."
const UNANSWERED = "Unanswered"

/**
 * Matches the `"<question>"="` head, including titles with escaped quotes.
 */
function matchHead(body: string, position: number, question: string): number | undefined {
  const strict = `"${question}"="`
  if (body.startsWith(strict, position)) return position + strict.length
  const escaped = `"${question.replaceAll('"', '\\"')}"="`
  if (body.startsWith(escaped, position)) return position + escaped.length
}

/** Finds the `", "<next question>"="` separator, tolerating quotes in titles. */
function findSeparator(body: string, from: number, nextQuestion: string, limit: number): number | undefined {
  let at = body.indexOf('", "', from)
  while (at >= 0 && at < limit) {
    const head = matchHead(body, at + 3, nextQuestion)
    if (head !== undefined && head <= limit) return at
    at = body.indexOf('", "', at + 1)
  }
  return undefined
}

/**
 * Parses the model-facing text of OpenCode's `question` tool:
 * `User has answered your questions: "Q1"="a, b", "Q2"="c". You can now ...`.
 * Uses known question boundaries; never reconstructs a joined multi-select.
 * Returns `undefined` for the whole response on malformed or ambiguous input.
 * One answer row is returned only when the known schema admits exactly one.
 */
export function parseQuestionToolAnswers(
  text: string,
  questions: readonly OpenCodeQuestion[],
): string[][] | undefined {
  if (!text.startsWith(ANSWER_PREFIX) || !text.endsWith(ANSWER_SUFFIX)) return undefined
  const body = text.slice(ANSWER_PREFIX.length, text.length - ANSWER_SUFFIX.length)
  if (!body.endsWith('"') || !questions.length) return
  const answers: string[][] = []
  let position = 0
  for (let i = 0; i < questions.length; i++) {
    const head = matchHead(body, position, questions[i].question)
    if (head === undefined || head >= body.length) return
    const next = questions[i + 1]
    const end = next ? findSeparator(body, head, next.question, body.length - 1) : body.length - 1
    if (end === undefined) return
    // The last differing split in any alternative framing must fit before
    // this same end marker. Later repeats beyond it cannot complete that suffix.
    if (i && findSeparator(body, position - 2, questions[i].question, end) !== undefined) return
    const answer = splitAnswer(body.slice(head, end), questions[i])
    if (!answer) return
    answers.push(answer)
    position = end + 3
  }
  return answers
}

function splitAnswer(raw: string, question: OpenCodeQuestion): string[] | undefined {
  // Core enables custom input even for listed-only schemas. A typed literal
  // can look exactly like a skipped question or a joined selection. With at
  // most one custom entry, any split must start or end with an option.
  if (!raw || raw === UNANSWERED) return
  if (question.multiple && raw.includes(", ") && question.options.some(({ label }) =>
    raw.startsWith(`${label}, `) || raw.endsWith(`, ${label}`))) return
  if (question.options.some(({ label }) => label === raw)) return [raw]
  const textAllowed = questionMeta.get(question)?.textAllowed ?? true
  return textAllowed && raw.trim() ? [raw] : undefined
}
