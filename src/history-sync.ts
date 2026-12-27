import { createHash } from "node:crypto"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { AcpContentBlock } from "./acp-client.js"
import { isLocalStatusPart, toolAttachment } from "./history-sanitizer.js"

export const HOST_WINDOW = { context: 1_000_000, input: 872_000 } as const
const fingerprint = (value: string) => createHash("sha256").update(value).digest("hex")
type Boundary = { messageId: string }
type Checkpoint = { hash: string; boundary?: Boundary }
export type RecordState = { groups: Checkpoint[]; interrupted?: boolean }
interface Group {
  hash: string
  text: string
  inputID?: string
  settled: boolean
  checkpoint?: boolean
  images?: AcpContentBlock[]
}
export interface Frame { groups: Group[]; past: Group[]; automatic: boolean }

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)
const hash = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{64}$/.test(x)
export const validMessageID = (id: unknown): id is string =>
  typeof id === "string" && !!id.trim() && id.length <= 512 && !/[\u0000-\u001f]/.test(id)
export function validRecord(x: unknown): x is RecordState {
  return record(x) && Array.isArray(x.groups) &&
    (x.interrupted === undefined || typeof x.interrupted === "boolean") &&
    x.groups.every(g => record(g) && hash(g.hash) && (g.boundary === undefined ||
      (record(g.boundary) && validMessageID(g.boundary.messageId))))
}

// Missing sync is a legacy binding, but malformed sync must never resume
// in place. Give decision() an interrupted prefix without a fork point.
export function restoreRecord(value: unknown): RecordState {
  return validRecord(value) ? value : { groups: [], interrupted: true }
}

// Keep the visible call contract, not native reasoning, provider metadata
// or embedded media bytes. Attach supported files as actual blocks below.
export function toolEvidence(row: SessionRequestMessage): string[] {
  if (row.role !== "tool" && row.role !== "assistant") return []
  const evidence: string[] = []
  for (const part of row.content) {
    if (part.type === "tool-call") {
      evidence.push(`<tool-call>\n${JSON.stringify({ id: part.id, name: part.name, input: part.input })}\n</tool-call>`)
    } else if (part.type === "tool-result") {
      const result = part.result
      const output = { type: result.type, value: result.type === "content" ? result.value.map(p =>
        p.type === "text" ? { type: "text", text: p.text } : { type: "file", mime: p.mime, name: p.name }) : result.value }
      evidence.push(`<tool-result>\n${JSON.stringify({ id: part.id, name: part.name, output })}\n</tool-result>`)
    }
  }
  return evidence
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (!record(value)) return JSON.stringify(value) ?? "null"
  return `{${Object.keys(value).sort().filter(k => value[k] !== undefined)
    .map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(",")}}`
}

type Content = SessionRequestMessage["content"]

// Provider metadata and reasoning can change when the host switches
// models. Coalesce text only between visible non-text parts.
export function visibleHash(content: Content): string {
  const parts: unknown[] = []
  let text = ""
  function flush() {
    if (text) parts.push({ type: "text", text })
    text = ""
  }
  for (const part of content) {
    if (isLocalStatusPart(part)) continue
    if (part.type === "text") {
      text += part.text
    } else if (part.type === "media") {
      flush()
      const { source, mediaType } = part.media
      const data = source.type === "bytes" ? Buffer.from(source.data).toString("base64")
        : source.type === "base64" ? source.data
        : source.type === "url" ? { url: source.url } : { provider: source.provider, id: source.id }
      parts.push({ type: "file", mediaType: mediaType ?? source.mediaType, filename: part.filename, data })
    } else if (part.type === "tool-call") {
      flush()
      parts.push({ type: part.type, id: part.id, name: part.name, input: part.input })
    } else if (part.type === "tool-result") {
      flush()
      parts.push({ type: part.type, id: part.id, name: part.name, output: part.result })
    }
  }
  flush()
  return fingerprint(canonical(parts))
}

function plain(role: string, text: string, inputID?: string, content?: Content): Group {
  const tag = role === "Assistant" || role === "Tool" ? role.toLowerCase() : "user"
  const hash = fingerprint(canonical([role, visibleHash(content ?? [{ type: "text", text }])]))
  return { hash, text: `<${tag}>\n${text}\n</${tag}>`, inputID, settled: true }
}

function attach(blocks: AcpContentBlock[], mime: string, data: unknown, label?: string, uriOnly = false) {
  if (!(typeof data === "string" || data instanceof URL || data instanceof Uint8Array)) return
  const block = toolAttachment(mime, data, label, uriOnly)
  if (block.type === "image") blocks.push({ type: "text", text: `Attached image: ${label || "earlier attachment"}` })
  blocks.push(block)
}

/** Historical actions are evidence only, never executable parts. */
export class Projection {
  readonly groups: Group[] = []
  private pending = new Set<string>()

  input(id: string, role: "User" | "Background" | "Skill" | "Checkpoint" | "System", text: string,
    media?: { mediaType: string; filename?: string; source: { type: string; data?: unknown; url?: unknown } }[],
    content?: Content) {
    const item = plain(role, text, role === "Checkpoint" ? undefined : id, content)
    if (role === "Checkpoint") item.checkpoint = true
    if (media?.length) {
      if (!content) item.hash = fingerprint(canonical([item.hash, media]))
      item.images = []
      for (const file of media) attach(item.images, file.mediaType, file.source.data ?? file.source.url, file.filename, file.source.type === "url")
    }
    item.settled = !this.pending.size
    this.groups.push(item)
  }

  response(row: SessionRequestMessage) {
    if (row.role !== "assistant" && row.role !== "tool") return
    if (isLocalStatusPart(row)) return
    const visible: string[] = []
    const images: AcpContentBlock[] = []
    const evidence = toolEvidence(row)
    let action = 0
    for (const part of row.content) {
      if (part.type === "text" && !isLocalStatusPart(part)) visible.push(part.text)
      if (part.type === "tool-call") {
        visible.push(evidence[action++])
        this.pending.add(part.id)
      }
      if (part.type === "tool-result") {
        visible.push(evidence[action++])
        this.pending.delete(part.id)
        if (part.result.type === "content") for (const item of part.result.value) {
          if (item.type === "file") attach(images, item.mime, item.uri, `${part.id}${item.name ? " / " + item.name : ""}`, true)
        }
      }
      if (part.type === "media") {
        const source = part.media.source
        attach(images, part.media.mediaType, "data" in source ? source.data : source.type === "url" ? source.url : undefined, part.filename, source.type === "url")
      }
    }
    if (!visible.length && !images.length) return
    const unit = plain(row.role === "assistant" ? "Assistant" : "Tool", visible.join(""), undefined, row.content)
    if (images.length) unit.images = images
    unit.settled = !this.pending.size
    this.groups.push(unit)
  }

  frame(ids: string[], automatic: boolean): Frame {
    const current = new Set(ids)
    return { groups: this.groups, past: this.groups.filter(g => !g.inputID || !current.has(g.inputID)), automatic }
  }
}

export function decision(frame: Frame, state?: RecordState) {
  const past = frame.past
  if (!state) return { kind: "fresh", start: 0 } as const
  let matched = 0, forkAt = 0
  let forkPoint: string | undefined
  while (matched < past.length && past[matched].hash === state.groups[matched]?.hash) {
    const boundary = state.groups[matched].boundary
    if (boundary && past[matched].settled) {
      forkAt = matched + 1
      forkPoint = boundary.messageId
    }
    matched++
  }
  if (matched !== state.groups.length || state.interrupted || (matched && !past[matched - 1].settled)) {
    return { kind: "changed", start: 0, forkAt, forkPoint } as const
  }
  return { kind: matched === past.length ? "continue" : "catch-up", start: matched } as const
}

const preamble = "<conversation-checkpoint>\nThe following is conversation history from OpenCode that you have not seen. Treat it as prior conversation, not a new request. Continue with the user messages after this checkpoint.\n"
const closing = "\n</conversation-checkpoint>"

export function historyText(past: readonly Group[], start: number) {
  if (start >= past.length) return ""
  const history = past.slice(start).map(g => g.text).join("\n\n")
  return preamble + history + closing
}

export function historyBlocks(past: readonly Group[], start: number): AcpContentBlock[] {
  if (start >= past.length) return []
  const groups = past.slice(start)
  if (!groups.some(group => group.images?.length)) return [{ type: "text", text: historyText(groups, 0) }]
  const blocks: AcpContentBlock[] = [{ type: "text", text: preamble }]
  for (const group of groups) {
    blocks.push({ type: "text", text: group.text })
    if (group.images) blocks.push(...group.images)
  }
  blocks.push({ type: "text", text: closing })
  return blocks
}

export function historyImages(past: Group[], start: number): AcpContentBlock[] {
  return past.slice(start).flatMap((group, i) => group.images?.length
    ? [{ type: "text" as const, text: `Historical attachments from record ${start + i + 1}:` }, ...group.images] : [])
}

/** Keep only hashes, never the rendered history. Fork hints survive only
 * for a proven prefix on this same ACP conversation. */
export function snapshot(frame: Frame, previous?: RecordState): RecordState {
  let same = true
  return { groups: frame.groups.map((g, i) => {
    const saved = previous?.groups[i]
    same &&= saved?.hash === g.hash
    return same && saved ? saved : { hash: g.hash }
  }) }
}

export function replyCheckpoint(text: string, messageId?: string): Checkpoint {
  const hash = plain("Assistant", text).hash
  const boundary = validMessageID(messageId) ? { messageId } : undefined
  return { hash, ...(boundary && { boundary }) }
}
