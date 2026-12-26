import type { LanguageModelV3CallOptions, LanguageModelV3Prompt } from "@ai-sdk/provider"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { createHash } from "node:crypto"
import { instructionTransportError, systemUpdate } from "./harness-persona.js"
import { Projection, visibleHash, type Frame } from "./history-sync.js"
import {
  ACP_PROVIDER_ID,
  hasAcpMarker,
  isLocalStatusMessage,
  isLocalStatusPart,
  missingMedia,
  toolAttachment,
  type ToolAttachment,
} from "./history-sanitizer.js"

type RawMessage = {
  readonly id: string
  readonly type: string
  readonly text?: string
  readonly status?: string
  readonly reason?: string
  readonly sessionID?: string
}
type Message = LanguageModelV3Prompt[number]
type ToolMedia = { result: number; size: number; files: { position: number; digest: string }[] }
type Slot =
  | { role: "user"; id: string; live: boolean; parts: number; resemblesMedia: boolean; nonHuman?: boolean; instruction?: boolean }
  | { role: "assistant"; results: readonly string[] }
  | { role: "tool"; media: ToolMedia[]; results: readonly string[] }

export type HarnessContext = {
  systemText: string
  instructionError?: string
  agent: string
  tools: Record<string, { description: string; input: any }>
}

type ToolStep = {
  readonly rows: readonly { readonly role: "tool" | "assistant"; readonly results: readonly string[] }[]
  readonly errorIds: readonly string[]
}

interface Request {
  number: number
  frame?: Frame
  revisions?: Map<string, string>
  projected: Map<string, boolean>
  candidates: Set<string>
  pending: Set<string>
  steered: boolean
  started: boolean
  refused?: boolean
  setup?: symbol
  ids?: string[]
  userIds: string[]
  toolStep?: ToolStep
  harnessContext?: HarnessContext | null
  slots: Slot[]
}

interface Session {
  current?: Request
  deferred?: Set<string>
  output?: { lost: boolean }
  sent: Set<string>
  revisions?: Map<string, string>
  refused: Set<string>
  carry: Set<string>
}

interface Inbox {
  seq: number
  items: Map<string, "queue" | "steer" | "closed">
}

interface Admission {
  readonly sessionID: string
  readonly inboxID: string
  readonly item?: { readonly type: string; readonly delivery: string }
  readonly delivery?: string
}

type Delivery = {
  request: number
  skillError?: string
  frame?: Frame
  stale: boolean
  steered: boolean
  unverified: boolean
  ids: string[]
  users: LanguageModelV3Prompt
  inputs: LanguageModelV3Prompt
  history: LanguageModelV3Prompt
  toolErrorIds?: ReadonlySet<string>
  toolMedia?: ReadonlyMap<string, ToolAttachment[]>
  toolMediaPositions?: ReadonlyMap<string, number[]>
  harnessContext?: HarnessContext | null
}

function validID(id: unknown): id is string {
  return typeof id === "string" && !!id.trim() && !/[\r\n\0]/.test(id)
}

// A failed transport must not automatically retry an unsent row as a live
// request. It remains in OpenCode's history, including on a fresh handoff.
function refuseUnsent(session: Session, ids: Iterable<string>) {
  for (const id of ids) if (!session.sent.has(id)) session.refused.add(id)
}

function mediaEnvelope(parts: readonly { type: string; text?: string }[]) {
  return Array.isArray(parts) && parts.length > 1 &&
    parts[0]?.type === "text" && parts[0].text === "Attached media from tool result:" &&
    parts.slice(1).every((p) => p?.type === "media" || p?.type === "file")
}

function mediaDigest(mime: string, data: unknown) {
  const value = data instanceof Uint8Array ? Buffer.from(data).toString("base64") :
    data instanceof URL ? data.href : typeof data === "string" ?
      (data.startsWith(`data:${mime};base64,`) ? data.slice(data.indexOf(",") + 1) : data) : ""
  return createHash("sha256").update(mime).update("\0").update(value).digest("hex")
}

type Extracted = { id: string; count: number; files: ToolMedia["files"] }
// OpenCode's media limits replace files with text in place. Only the SDK's
// extraction into an extra user row actually shortens a tool result.
function extractedFiles(media: ToolMedia[], row: Extract<Message, { role: "tool" }>, pending: Extracted[]) {
  for (const { result, size, files } of media) {
    const part = row.content[result]
    if (part?.type !== "tool-result") return
    const output = part.output
    if (output?.type === "content" && Array.isArray(output.value)) {
      const extracted = size - output.value.length
      if (extracted < 0 || extracted > files.length) return
      if (!extracted && !files.every(({ position }) => output.value[position]?.type === "text")) return
      if (extracted) pending.push({ id: part.toolCallId, count: extracted, files })
    } else if (output?.type === "text" && files.length === size &&
        output.value === "Media attached in the following user message.") {
      // aisdk.ts uses this placeholder when it extracted the entire result.
      pending.push({ id: part.toolCallId, count: size, files })
    } else return
  }
  return true
}

// SessionRunner appends an ID-less Message.assistant at the step limit.
// Other ID-less assistants (e.g. a compaction boundary) must stay intact.
const LAST_STEP = "This is your last step: tools won't run. Reply with what you did, what's left, and what to do next."
const STRUCTURED_LAST_STEP = /^This is your last step: only ([A-Za-z_]\w*) will run\. Call \1 now with your result\.$/

function terminalInstruction(row?: SessionRequestMessage) {
  if (row?.role !== "assistant" || row.id !== undefined || !Array.isArray(row.content) || row.content.length !== 1) return false
  const part = row.content[0]
  return part?.type === "text" && typeof part.text === "string" &&
    (part.text === LAST_STEP || STRUCTURED_LAST_STEP.test(part.text)) &&
    Object.entries(row).every(([k, v]) => v === undefined || k === "role" || k === "content") &&
    Object.entries(part).every(([k, v]) => v === undefined || k === "type" || k === "text")
}

function resultIds(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const ids: string[] = []
  for (const part of content) {
    if (part?.type === "tool-result" && typeof part.id === "string") ids.push(part.id)
  }
  return ids
}

// The latest tool step as the bridge sees it: trailing users do not belong,
// and an assistant row with provider tool-results can close the step.
function currentToolStep(messages: readonly SessionRequestMessage[]) {
  let end = messages.length
  while (end > 0 && messages[end - 1]?.role === "user") end--
  let start = end
  while (start > 0 && messages[start - 1]?.role === "tool") start--
  const prior = start > 0 ? messages[start - 1] : undefined
  if (prior?.role === "assistant" && Array.isArray(prior.content) &&
      prior.content.some((part) => part?.type === "tool-result")) start--
  return { start, end }
}

function loweredToolStep(prompt: LanguageModelV3Prompt) {
  let end = prompt.length
  while (end > 0 && prompt[end - 1]?.role === "user") end--
  let start = end
  while (start > 0 && prompt[start - 1]?.role === "tool") start--
  const prior = start > 0 ? prompt[start - 1] : undefined
  if (prior?.role === "assistant" && prior.content.some((part) => part?.type === "tool-result")) start--
  const rows: { role: "tool" | "assistant"; results: string[] }[] = []
  for (let i = start; i < end; i++) {
    const row = prompt[i]
    if (!row || !Array.isArray(row.content)) return
    if (row.role === "tool") {
      const results: string[] = []
      for (const part of row.content) {
        if (part?.type !== "tool-result") return
        results.push(part.toolCallId)
      }
      rows.push({ role: "tool", results })
    } else if (row.role === "assistant") {
      const results: string[] = []
      for (const part of row.content) if (part?.type === "tool-result") results.push(part.toolCallId)
      if (!results.length) return
      rows.push({ role: "assistant", results })
    } else return
  }
  return rows.length ? rows : undefined
}

function verifiedToolStep(step: ToolStep | undefined, prompt: LanguageModelV3Prompt): ReadonlySet<string> | undefined {
  if (!step?.rows.length) return
  const actual = loweredToolStep(prompt)
  if (!actual || actual.length !== step.rows.length) return
  for (const [i, row] of actual.entries()) {
    const expected = step.rows[i]
    if (!expected || row.role !== expected.role || row.results.length !== expected.results.length) return
    for (const [j, id] of row.results.entries()) if (id !== expected.results[j]) return
  }
  return new Set(step.errorIds)
}

// Delivery keys only. OpenCode, not the bridge, decides what a row means.
const resultDigest = (text: string) => createHash("sha256").update(text, "utf16le").digest("hex")

// Reconstruct only the fields the thin prompt and text-only handoff consume.
// In particular, neither stored metadata nor a tool's files are forwarded.
function userMessage(row: Extract<Message, { role: "user" }>) {
  const content: typeof row.content = []
  for (const part of row.content) {
    if (part?.type === "text" && typeof part.text === "string") {
      content.push({ type: "text", text: part.text })
    } else if (part?.type === "file" && typeof part.mediaType === "string" &&
        !/[\r\n\0]/.test(part.mediaType)) {
      const { data, mediaType, filename } = part
      content.push({
        type: "file", data, mediaType,
        ...(typeof filename === "string" && !/[\r\n\0]/.test(filename)
          ? { filename } : {}),
      })
    }
  }
  return { role: "user" as const, content }
}

function assistantHistory(row: Extract<Message, { role: "assistant" }>): Message {
  const localStatus = isLocalStatusMessage(row)
  const acp = localStatus || hasAcpMarker(row)
  const content: typeof row.content = localStatus ? [] : row.content.flatMap((p) =>
    p?.type === "text" && !isLocalStatusPart(p) && typeof p.text === "string"
      ? [{ type: "text", text: p.text }] : [])
  // Preserve the provider boundary of a nonempty turn for handoff detection,
  // without replaying tool or reasoning content as historical text.
  if (!content.length && row.content.length) content.push({ type: "text", text: "" })
  return {
    role: "assistant",
    content,
    ...(acp ? { providerOptions: { [ACP_PROVIDER_ID]: { localStatus } } } : {}),
  }
}

/** Match the SDK's ID-less rows against this request's projection, never against text for deduplication. */
function match(slots: Slot[], prompt: LanguageModelV3Prompt, sent: Set<string>) {
  const users: LanguageModelV3Prompt = []
  const inputs: LanguageModelV3Prompt = []
  const history: LanguageModelV3Prompt = []
  const ids: string[] = []
  let cursor = 0
  const pending: Extracted[] = []
  const toolMedia = new Map<string, ToolAttachment[]>()
  const toolMediaPositions = new Map<string, number[]>()
  let skillError: string | undefined
  // A historical tool with a reused ID must never supply an image for a
  // current result. Consume old envelopes structurally without replaying.
  const lastStep = slots.findLastIndex(s => s.role !== "user")
  for (const [i, slot] of slots.entries()) {
    const row = prompt[cursor++]
    if (row?.role !== slot.role || !Array.isArray(row.content)) return
    if (slot.role === "user" && row.role === "user") {
      if (row.content.length !== slot.parts || ("id" in row && row.id !== slot.id)) return
      if (slots[i - 1]?.role === "tool" && !slot.resemblesMedia && mediaEnvelope(row.content)) return
      if (slot.instruction && slot.live && !sent.has(slot.id)) {
        for (const part of row.content) if (part.type === "text") skillError ??= instructionTransportError(part.text)
      }
      const user = userMessage(row)
      if (!slot.live) history.push(user)
      else if (!sent.has(slot.id)) {
        if (!user.content.length) return
        ids.push(slot.id)
        inputs.push(user)
        if (!slot.nonHuman) users.push(user)
      }
    } else if (row.role === "assistant") {
      if (slot.role !== "assistant") return
      const results = row.content.filter((part) => part?.type === "tool-result")
      if (results.length !== slot.results.length) return
      for (const [i, part] of results.entries()) {
        if (part.type !== "tool-result" || part.toolCallId !== slot.results[i]) return
      }
      history.push(assistantHistory(row))
    } else if (slot.role === "tool" && row.role === "tool") {
      if (row.content.length !== slot.results.length) return
      for (const [i, part] of row.content.entries()) {
        if (part?.type !== "tool-result" || part.toolCallId !== slot.results[i]) return
      }
      if (!extractedFiles(slot.media, row, pending)) return
      if (!pending.length || slots[i + 1]?.role === "tool") continue
      // One mandatory envelope per tool group, never a substitute for a
      // missing human. With zero extracted files, only projected users fit.
      const extra = prompt[cursor++]
      if (extra?.role !== "user" || !mediaEnvelope(extra.content) ||
          extra.content.length !== pending.reduce((n, group) => n + group.count, 1)) return
      // Core appends one combined envelope after adjacent tool rows.
      // Verify each result's ordered subsequence: host modality limits can
      // have replaced some (but not necessarily all) of its files with text.
      let file = 1
      for (const { id, count, files } of i === lastStep ? pending : []) {
        if (!validID(id) || toolMedia.has(id)) return
        let index = 0
        const attachments: ToolAttachment[] = []
        const positions: number[] = []
        for (let n = 0; n < count; n++) {
          const part = extra.content[file++]
          if (part?.type !== "file" || typeof part.mediaType !== "string") return
          const digest = mediaDigest(part.mediaType, part.data)
          while (index < files.length && files[index].digest !== digest) index++
          if (index >= files.length) return
          positions.push(files[index++].position)
          attachments.push(toolAttachment(part.mediaType, part.data, part.filename))
        }
        toolMedia.set(id, attachments)
        toolMediaPositions.set(id, positions)
      }
      pending.length = 0
      const first = slots[i + 1]
      const human = prompt[cursor]
      if (first?.role === "user" && first.resemblesMedia &&
          (human?.role !== "user" || !mediaEnvelope(human.content))) return
    }
  }
  if (cursor === prompt.length) return { ids, users, inputs, history, toolMedia, toolMediaPositions, ...(skillError && { skillError }) }
}

export class Steering {
  private next = 0
  private readonly sessions = new Map<string, Session>()
  private readonly inboxes = new Map<string, Inbox>()

  /** Called synchronously on entry to the primary context hook. */
  begin(sessionID: string, messages: SessionRequestMessage[]) {
    const session: Session = this.sessions.get(sessionID) ?? { sent: new Set(), refused: new Set(), carry: new Set() }
    const old = session.current
    if (old?.ids && (old.steered || (!old.started && old.pending.size))) {
      for (const id of old.ids) if (!session.sent.has(id) && !session.refused.has(id)) session.carry.add(id)
    } else if (old?.started && !old.setup) {
      // A local terminal response may have returned before setup was needed.
      refuseUnsent(session, old.ids ?? [])
    }
    const boundary = messages.findLastIndex((m, i) => m.role === "tool" ||
      (m.role === "assistant" && !(i === messages.length - 1 && terminalInstruction(m))))
    const projected: Request["projected"] = new Map()
    const candidates = new Set<string>()
    for (const [i, m] of messages.entries()) {
      if (m.role !== "user" || !validID(m.id)) continue
      // A repeated ID makes *both* rows ambiguous; never trust the first one.
      const foreign = "sessionID" in m && m.sessionID !== sessionID
      projected.set(m.id, !foreign && !projected.has(m.id))
      if (!projected.get(m.id)) candidates.delete(m.id)
      else if (i > boundary || session.carry.has(m.id) || session.deferred?.has(m.id)) candidates.add(m.id)
    }
    session.current = {
      number: ++this.next,
      projected, candidates, pending: new Set(), steered: false, started: false, userIds: [], slots: [],
    }
    this.sessions.set(sessionID, session)
    return { request: session.current.number, verify: candidates.size > 0 || messages.some(m => m.role === "tool" || m.role === "system" || (m.role === "user" && m.id === undefined)) }
  }

  leave(sessionID: string, messages: readonly SessionRequestMessage[]) {
    const inbox = this.inboxes.get(sessionID)
    if (inbox) {
      for (const [id, state] of inbox.items) if (state === "closed") inbox.items.delete(id)
      if (!inbox.items.size) this.inboxes.delete(sessionID)
    }
    const session = this.sessions.get(sessionID)
    if (!session) return
    session.output = undefined
    this.invalidate(sessionID)
    for (const m of messages) if (m.role === "user" && validID(m.id)) session.sent.add(m.id)
  }

  /** Capture projected rows before the SDK erases their delivery IDs. */
  project(sessionID: string, number: number, messages: SessionRequestMessage[], raw?: readonly RawMessage[]): string[] {
    const session = this.sessions.get(sessionID)
    const owner = session?.current
    if (!session || !owner || owner.number !== number) return []
    const tail = terminalInstruction(messages.at(-1)) ? messages.pop()?.content[0] : undefined
    const boundary = messages.findLastIndex(m => m.role === "assistant" || m.role === "tool")
    const occurrences = new Map<string, number>()
    const stored = new Map<string, number>()
    let rawBoundary = -1
    let lastAssistant = -1
    if (Array.isArray(raw)) {
      for (const [i, m] of raw.entries()) {
        if (m?.type === "assistant" || m?.type === "tool") lastAssistant = i
        if (!validID(m?.id)) continue
        // Empty assistants can be absent from the projection. Ignore any
        // later step that appeared only while the context read was in flight.
        if (owner.projected.has(m.id)) rawBoundary = lastAssistant
        const local = m.sessionID === undefined || m.sessionID === sessionID
        const eligible = local && (m.type === "user" || m.type === "synthetic" || m.type === "skill" ||
          m.type === "location-switched" || m.type === "shell" || m.type === "system" ||
          (m.type === "compaction" && m.status === "completed"))
        stored.set(m.id, eligible && !stored.has(m.id) ? i : -1)
      }
    }
    const ids: string[] = []
    // Older SDKs can expose only delivery IDs. Never infer a rewind from
    // that partial view. Core 2.6.7 supplies the durable text and checkpoints.
    const projection = raw?.some(r => ((r.type === "user" || r.type === "synthetic" || r.type === "skill") && typeof r.text === "string") ||
      r.type === "shell" || r.type === "location-switched" ||
      (r.type === "compaction" && r.status === "completed")) ? new Projection() : undefined
    let automatic: string | undefined
    let checkpoint = ""
    let kept = 0
    for (const [position, m] of messages.entries()) {
      // Cross-session notices are ordinary ID-less projected user rows.
      // Preserve the host's wording, not a label synthesized from metadata.
      if ((m.role === "system" || m.role === "user") && "sessionID" in m && m.sessionID !== sessionID) continue
      if (m.role === "system" || (m.role === "user" && m.id === undefined)) {
        const system = m.role === "system"
        const content = system ? [{ type: "text" as const, text: systemUpdate(m.content) }] : m.content
        const text = content.flatMap(p => p.type === "text" ? [p.text] : []).join("")
        const key = `${m.role}:${visibleHash(content)}`
        const occurrence = occurrences.get(key) ?? 0
        occurrences.set(key, occurrence + 1)
        const id = `projected:${key}:${occurrence}`
        projection?.input(id, system ? "System" : "User", text,
          content.flatMap(part => part.type === "media" ? [{ ...part.media, filename: part.filename }] : []), content)
        const live = !session.refused.has(id) && (position > boundary || session.carry.has(id) || !!session.deferred?.has(id))
        if (live && session.sent.has(id)) continue
        if (live) ids.push(id)
        owner.slots.push({ role: "user", id, live, parts: content.length, resemblesMedia: mediaEnvelope(content),
          nonHuman: true, instruction: system })
        messages[kept++] = { role: "user", content }
        continue
      }
      if (m.role === "user") {
        const id = m.id
        if (!validID(id) || !owner.projected.get(id)) continue
        const index = stored.get(id)
        if (index !== undefined && index < 0) continue
        stored.delete(id)
        const source = index === undefined ? undefined : raw?.[index]
        if (source?.type === "compaction") {
          const part = m.content[0]
          if (part?.type !== "text" || m.content.length !== 1 || typeof part.text !== "string") continue
          projection?.input(id, "Checkpoint", part.text)
          if (source.reason === "auto" && index !== undefined && index > lastAssistant && !session.sent.has(id)) {
            automatic = id
            checkpoint = part.text
          }
          continue
        }
        // Missing storage metadata does not erase a projected row. Only a
        // known user is advertised as a human to the steering transport.
        const human = source?.type === "user"
        const role = human ? "User" : source?.type === "skill" ? "Skill" : source?.type === "synthetic" ? "Background" : "User"
        projection?.input(id, role,
          m.content.flatMap(part => part.type === "text" ? [part.text] : []).join(""),
          m.content.flatMap(part => part.type === "media" ? [{ ...part.media, filename: part.filename }] : []), m.content)
        const after = source?.type === "synthetic" ? lastAssistant : rawBoundary
        const live = !session.refused.has(id) && (session.carry.has(id) || !!session.deferred?.has(id) ||
          (owner.candidates.has(id) && (index === undefined || index > after)))
        // One ID can be edited in place, including attachments and skills.
        if (live) {
          const hash = visibleHash(m.content)
          const prior = session.revisions?.get(id)
          if (prior && prior !== hash) session.sent.delete(id)
          ;(owner.revisions ??= new Map()).set(id, hash)
        }
        if (live && session.sent.has(id)) continue
        if (live) {
          ids.push(id)
          if (human) owner.userIds.push(id)
        }
        owner.slots.push({ role: "user", id, live, parts: m.content.length, resemblesMedia: mediaEnvelope(m.content),
          nonHuman: !human, instruction: source?.type === "skill" })
      } else if (m.role === "tool") {
        projection?.response(m)
        const media: ToolMedia[] = []
        for (const [result, p] of m.content.entries()) {
          if (p.type !== "tool-result" || p.result?.type !== "content") continue
          const files = p.result.value.flatMap((v, position) =>
            v.type === "file" && (/^(image|audio|video)\//.test(v.mime) || v.mime === "application/pdf")
              ? [{ position, digest: mediaDigest(v.mime, v.uri) }] : [])
          if (files.length) media.push({ result, size: p.result.value.length, files })
        }
        owner.slots.push({ role: "tool", media, results: resultIds(m.content) })
      } else {
        projection?.response(m)
        owner.slots.push({ role: "assistant", results: resultIds(m.content) })
      }
      messages[kept++] = m
    }
    messages.length = kept
    // Core may compact *after* admitting the user's input, leaving just
    // the checkpoint as the whole next prompt. Never promote a manual
    // control, a failed summary or a user-written lookalike into a turn.
    if (automatic && !ids.length && projection?.groups.at(-1)?.checkpoint) {
      projection.groups.at(-1)!.inputID = automatic
      owner.slots.push({ role: "user", id: automatic, live: true, parts: 1, resemblesMedia: false, nonHuman: true })
      messages.push({ role: "user", id: automatic, content: [{ type: "text", text: checkpoint }] })
      ids.push(automatic)
    }
    owner.frame = projection?.frame(ids, !!automatic && ids.includes(automatic))
    const step = currentToolStep(messages)
    const rows: ToolStep["rows"][number][] = []
    const toolErrors = new Set<string>()
    for (let i = step.start; i < step.end; i++) {
      const m = messages[i]
      if (m?.role !== "tool" && m?.role !== "assistant") continue
      const results = resultIds(m.content)
      if (m.role === "assistant" && !results.length) continue
      rows.push({ role: m.role, results })
      for (const part of m.content) {
        if (part?.type === "tool-result" && part.result?.type === "error" && validID(part.id)) {
          toolErrors.add(part.id)
        }
      }
    }
    owner.toolStep = rows.length ? { rows, errorIds: [...toolErrors] } : undefined
    // This assistant control is appended by Core after the latest real
    // input. It must not obscure the preceding tool step or mint a human.
    if (tail?.type === "text" && (ids.length || rows.length)) {
      const id = `terminal:${resultDigest(JSON.stringify([ids, rows, tail.text]))}`
      if (!session.sent.has(id)) {
        ids.push(id)
        owner.slots.push({ role: "user", id, live: true, parts: 1, resemblesMedia: false, nonHuman: true })
        messages.push({ role: "user", id, content: [tail] })
      }
    }
    if (Array.isArray(raw)) owner.ids = ids
    else refuseUnsent(session, owner.candidates)
    session.carry.clear()
    owner.candidates.clear()
    return [...owner.userIds] // Only humans are disclosed in the mutable provider options.
  }

  delivery(sessionID: string, options: LanguageModelV3CallOptions): Delivery | undefined {
    const meta = options.providerOptions?.[ACP_PROVIDER_ID]
    if (options.headers?.["x-opencode-request-kind"] !== "primary" &&
        (!meta || (!Object.hasOwn(meta, "acpRequest") && !Object.hasOwn(meta, "acpDeliveredUserIds")))) return
    const request = typeof meta?.acpRequest === "number" && Number.isSafeInteger(meta.acpRequest) && meta.acpRequest > 0
      ? meta.acpRequest : 0
    const session = this.sessions.get(sessionID)
    const owner = session?.current
    const rejected: Delivery = {
      request, stale: !!request && request !== owner?.number, steered: false, unverified: true,
      ids: [], users: [], inputs: [], history: [],
    }
    const ids = meta?.acpDeliveredUserIds
    if (!session || owner?.number !== request) return rejected
    if (owner.refused) return { ...rejected, stale: true }
    const valid = owner.ids && Array.isArray(ids) && Array.isArray(options.prompt) &&
      owner.userIds.length === ids.length && owner.userIds.every((id, i) => id === ids[i])
    const verified = valid && match(owner.slots, options.prompt, session.sent)
    if (!verified) {
      // Independently classify the current tool step even if an unrelated
      // SDK user/media envelope failed full delivery verification.
      const toolErrorIds = verifiedToolStep(owner.toolStep, options.prompt)
      // An invalid duplicate must not invalidate a legitimate running setup.
      if (!owner.started) this.invalidate(sessionID)
      if (!toolErrorIds) return rejected
      const toolMedia = new Map<string, ToolAttachment[]>()
      for (let i = owner.slots.findLastIndex(s => s.role !== "user"); i >= 0; i--) {
        const slot = owner.slots[i]
        if (slot.role !== "tool") break
        for (const { result } of slot.media) toolMedia.set(slot.results[result], [missingMedia()])
      }
      return {
        ...rejected,
        toolErrorIds,
        toolMedia,
        ...(owner.harnessContext === null ||
          (owner.ids?.length === 0 && owner.harnessContext !== undefined)
          ? { harnessContext: owner.harnessContext } : {}),
      }
    }
    // Commit this decision even for a tool-only continuation: the bridge
    // releases its matching results before yielding to the next admission.
    if (!owner.started && owner.pending.size) owner.steered = true
    owner.started = true
    const frame = owner.frame
    if (!owner.ids?.length) owner.frame = undefined
    return {
      request, stale: false, steered: owner.steered, unverified: false, ...verified,
      frame,
      toolErrorIds: new Set(owner.toolStep?.errorIds ?? []),
      ...(owner.harnessContext !== undefined ? { harnessContext: owner.harnessContext } : {}),
    }
  }

  /** Only the bridge knows whether a verified delivery actually entered setup. */
  setup(sessionID: string, request: number): () => void {
    const session = this.sessions.get(sessionID)
    const owner = session?.current
    if (!session || owner?.number !== request || !owner.started || owner.steered) return () => {}
    const token = Symbol()
    owner.setup = token
    return () => {
      if (this.sessions.get(sessionID)?.current !== owner || owner.setup !== token) return
      owner.setup = undefined
      if (!owner.steered && owner.ids?.some((id) => !session.sent.has(id))) this.invalidate(sessionID)
    }
  }

  /** Fence duplicate SDK calls and future projections, but keep observing
   * admissions for the older reader that this request reattached. */
  refuseUnsent(sessionID: string, request: number): void {
    const session = this.sessions.get(sessionID)
    const owner = session?.current
    if (!session || owner?.number !== request || !owner.ids?.some((id) => !session.sent.has(id))) return
    refuseUnsent(session, owner.ids)
    owner.refused = true
  }

  /** A background-only request cannot evict a live reader. Deliver its
   * pending rows when Core next projects them instead of marking them lost. */
  defer(sessionID: string, request: number): void {
    const session = this.sessions.get(sessionID)
    const owner = session?.current
    if (!session || owner?.number !== request || owner.userIds.length) return
    const pending = session.deferred ??= new Set()
    for (const slot of owner.slots) if (slot.role === "user" && slot.live && slot.nonHuman && !session.sent.has(slot.id)) {
      pending.add(slot.id)
    }
    owner.ids = []
    owner.refused = true
  }

  /** Stage a persona snapshot on this exact request; stale requests are ignored. */
  stageHarnessContext(sessionID: string, request: number, snapshot: HarnessContext | null): void {
    const owner = this.sessions.get(sessionID)?.current
    if (!owner || owner.number !== request) return
    owner.harnessContext = snapshot
  }

  sent(sessionID: string, ids: readonly string[]): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    if (session.current?.started) session.current.frame = undefined
    for (const id of ids) {
      const hash = session.current?.revisions?.get(id)
      if (hash) (session.revisions ??= new Map()).set(id, hash)
      session.sent.add(id)
      session.deferred?.delete(id)
      session.refused.delete(id)
      session.carry.delete(id)
    }
  }

  /** A queue may predate the first model call. Keep only IDs and
   * sequence watermarks, never the event or its untrusted payload. */
  observe(type: string, data: Admission, seq: number, active: boolean, accept: (sid: string) => void) {
    const { sessionID, inboxID } = data
    if (!validID(sessionID) || !validID(inboxID)) return
    const inbox: Inbox = this.inboxes.get(sessionID) ?? { seq: -1, items: new Map() }
    if (!Number.isSafeInteger(seq) || seq <= inbox.seq) return
    inbox.seq = seq
    this.inboxes.set(sessionID, inbox)
    const previous = inbox.items.get(inboxID)
    const session = this.sessions.get(sessionID)
    const owner = session?.current
    let delivery: string | undefined
    if (type === "session.inbox.enqueued") {
      if (previous || data.item?.type !== "user") return
      delivery = data.item.delivery
    } else if (type === "session.inbox.delivery.changed") {
      if (!previous || previous === "closed" || previous === data.delivery) return
      delivery = data.delivery
    } else {
      if (owner || active) inbox.items.set(inboxID, "closed")
      else {
        inbox.items.delete(inboxID)
        if (!inbox.items.size) this.inboxes.delete(sessionID)
      }
      // Delivery retires the inbox authorization, not an accepted steer.
      if (type === "session.inbox.cancelled") owner?.pending.delete(inboxID)
      return
    }
    if (delivery !== "queue" && delivery !== "steer") return
    inbox.items.set(inboxID, delivery)
    if (delivery === "queue") {
      owner?.pending.delete(inboxID)
      return
    }
    if (!owner || !session || owner.steered || owner.projected.has(inboxID) ||
        session.sent.has(inboxID) || session.refused.has(inboxID) ||
        (!active && owner.ids?.every((id) => session.sent.has(id)))) return
    if (!owner.started) {
      // This context does not own a reader yet. Keep the admission revocable
      // until delivery rather than acting on a previous, possibly detached turn.
      owner.pending.add(inboxID)
      return
    }
    if (owner.setup) {
      // A setup already in progress may dispatch before the next macrotask.
      owner.steered = true
      accept(sessionID)
      return
    }
    // A local refusal can also leave an older reader active. Yield that
    // reader if needed, but never carry the refused request along with it.
    if (owner.ids) refuseUnsent(session, owner.ids)
    if (!active) return
    owner.pending.add(inboxID)
    if (owner.pending.size === 1) {
      // Coalesce same-turn withdrawals/reclassification for this reader only.
      setImmediate(() => {
        if (this.sessions.get(sessionID)?.current !== owner || owner.steered || !owner.pending.size) return
        owner.steered = true
        accept(sessionID)
      })
    }
  }

  /** Capture only the lifecycle's loss bit. Reset, leave and clear detach
   * the cell, so a late timeout cannot signal a replacement session. */
  parkOutput(sessionID: string): () => void {
    const session = this.sessions.get(sessionID)
    if (!session) return () => {}
    const output = session.output ??= { lost: false }
    return () => { output.lost = true }
  }

  takeOutputLoss(sessionID: string): boolean {
    const output = this.sessions.get(sessionID)?.output
    if (!output?.lost) return false
    output.lost = false
    return true
  }

  /** An intentional reset retries the same setup unless it already yielded. */
  reset(sessionID: string): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    session.output = undefined
    const owner = session.current
    if (owner?.setup && !owner.steered) session.carry.clear()
    else this.invalidate(sessionID)
  }

  /** Abort ends ownership, not the durable session's delivery ledger. */
  invalidate(sessionID: string, expectedRequest?: number): void {
    const session = this.sessions.get(sessionID)
    if (!session) return
    const owner = session.current
    if (expectedRequest !== undefined && owner?.number !== expectedRequest) return
    if (owner) refuseUnsent(session, owner.ids ?? owner.candidates)
    refuseUnsent(session, session.carry)
    session.current = undefined
    session.carry.clear()
  }

  clear(sessionID?: string): void {
    if (sessionID === undefined) {
      this.sessions.clear()
      this.inboxes.clear()
    } else {
      this.sessions.delete(sessionID)
      this.inboxes.delete(sessionID)
    }
  }
}
