import { createHash } from "node:crypto"
import type { LanguageModelV3Prompt, LanguageModelV3ToolResultOutput } from "@ai-sdk/provider"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import type { AcpContentBlock } from "./acp-client.js"
import { systemUpdate } from "./harness-persona.js"
import { ACP_PROVIDER_ID, isLocalStatusMessage, isLocalStatusPart, toolAttachment } from "./history-sanitizer.js"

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

export interface AuxiliaryHistoryGroup {
  readonly role: "User" | "System" | "Assistant" | "Tool"
  readonly contentHash: string
  readonly text: string
  readonly settled: boolean
  readonly images?: AcpContentBlock[]
}

export interface AuxiliaryForkMatch {
  readonly forkAt: number
  readonly forkPoint: string
  readonly catchUp: AcpContentBlock[]
}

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

// Match Core's recent-text labels without clipping historical evidence.
function callText(name: string, input: unknown) {
  return `[Assistant tool call]: ${name}(${typeof input === "string" ? input : JSON.stringify(input)})`
}

type ProjectedResult = Extract<Content[number], { type: "tool-result" }>["result"]

function resultText(name: string, output: ProjectedResult | LanguageModelV3ToolResultOutput) {
  const error = output.type === "execution-denied" || output.type.startsWith("error")
  const value = output.type === "execution-denied" ? output.reason ?? "Execution denied"
    : output.type !== "content" ? output.value
    : output.value.map(item => {
      if (item.type === "text") return item.text
      const mime = (item.type === "file" ? item.mime : ("mediaType" in item && item.mediaType) ||
        ("url" in item && /^data:([^;,]+)/i.exec(item.url)?.[1]) ||
        (item.type.startsWith("image-") ? "image/*" : undefined)) || "application/octet-stream"
      const filename = item.type === "file" ? item.name : item.type === "file-data" ? item.filename : undefined
      return `[Attached ${mime}${filename ? `: ${filename}` : ""}]`
    }).join("\n")
  return `[Tool ${error ? "error" : "result"} (${name})]: ${typeof value === "string" ? value : JSON.stringify(value)}`
}

// Keep the visible call contract, not native reasoning, provider metadata
// or embedded media bytes. Attach supported files as actual blocks below.
export function toolEvidence(row: SessionRequestMessage): string[] {
  if (row.role !== "tool" && row.role !== "assistant") return []
  const evidence: string[] = []
  for (const part of row.content) {
    if (part.type === "tool-call") {
      evidence.push(callText(part.name, part.input))
    } else if (part.type === "tool-result") {
      evidence.push(resultText(part.name, part.result))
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

const checkpointHash = (role: string, contentHash: string) => fingerprint(canonical([role, contentHash]))

function plain(role: string, text: string, inputID?: string, content?: Content): Group {
  const tag = role === "Assistant" || role === "Tool" ? role.toLowerCase() : "user"
  const hash = checkpointHash(role, visibleHash(content ?? [{ type: "text", text }]))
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
    const group = responseGroup(row, this.pending)
    if (!group) return
    const { role, contentHash, ...rest } = group
    this.groups.push({ ...rest, hash: checkpointHash(role, contentHash) })
  }

  frame(ids: string[], automatic: boolean): Frame {
    const current = new Set(ids)
    return { groups: this.groups, past: this.groups.filter(g => !g.inputID || !current.has(g.inputID)), automatic }
  }
}

function responseGroup(row: SessionRequestMessage, pending: Set<string>): AuxiliaryHistoryGroup | undefined {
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
      pending.add(part.id)
    }
    if (part.type === "tool-result") {
      visible.push(evidence[action++])
      pending.delete(part.id)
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
  const role = row.role === "assistant" ? "Assistant" : "Tool"
  return { role, contentHash: visibleHash(row.content), text: `<${row.role}>\n${visible.join("")}\n</${row.role}>`,
    settled: !pending.size, ...(images.length ? { images } : {}) }
}

export function buildAuxiliaryHistory(rows: readonly SessionRequestMessage[]): AuxiliaryHistoryGroup[] {
  const pending = new Set<string>()
  const groups: AuxiliaryHistoryGroup[] = []
  for (const row of rows) {
    if (isLocalStatusPart(row) || ("native" in row && isLocalStatusPart({ providerMetadata: row.native }))) continue
    if (row.role === "system" || row.role === "user") {
      const content = row.role === "system" ? [{ type: "text" as const, text: systemUpdate(row.content) }] : row.content
      const text = content.flatMap(p => p.type === "text" ? [p.text] : []).join("")
      const images: AcpContentBlock[] = []
      for (const part of content) {
        if (part.type !== "media") continue
        const { source, mediaType } = part.media
        attach(images, mediaType, "data" in source ? source.data : source.type === "url" ? source.url : undefined,
          part.filename, source.type === "url")
      }
      groups.push({ role: row.role === "system" ? "System" : "User", contentHash: visibleHash(content),
        text: `<user>\n${text}\n</user>`, settled: !pending.size, ...(images.length ? { images } : {}) })
    } else {
      const group = responseGroup(row, pending)
      if (group) groups.push(group)
    }
  }
  return groups
}

function matchesCheckpoint(group: AuxiliaryHistoryGroup, expectedHash: string): boolean {
  const roles = group.role === "User" ? ["User", "Skill", "Background", "Checkpoint"] : [group.role]
  return roles.some(role => checkpointHash(role, group.contentHash) === expectedHash)
}

export function matchAuxiliaryHistory(groups: readonly AuxiliaryHistoryGroup[], state?: RecordState): AuxiliaryForkMatch | undefined {
  if (!state || state.interrupted || !state.groups.length || !groups.length) return
  let matched = 0, forkAt = 0
  let forkPoint: string | undefined
  while (matched < groups.length && matched < state.groups.length &&
      matchesCheckpoint(groups[matched], state.groups[matched].hash)) {
    const boundary = state.groups[matched].boundary?.messageId
    if (validMessageID(boundary) && groups[matched].settled) {
      forkAt = matched + 1
      forkPoint = boundary
    }
    matched++
  }
  if (!matched || (matched < groups.length && matched < state.groups.length)) return
  if (!forkPoint || !forkAt) return
  return { forkAt, forkPoint, catchUp: renderHistory(groups.slice(forkAt)) }
}

function loweredData(data: unknown) {
  if (data instanceof Uint8Array) return Buffer.from(data).toString("base64")
  if (data instanceof URL) return { url: data.href }
  return typeof data === "string" ? (/^https?:\/\//i.test(data) ? { url: data } : data) : ""
}

function projectedMarker(meta: unknown) {
  const options = record(meta) && meta[ACP_PROVIDER_ID]
  return record(options) && options.auxiliaryTool === true
}

// Staging compares exact lowered part boundaries, unlike checkpoint hashes.
export function projectedRowFingerprint(row: SessionRequestMessage): string {
  const parts: unknown[] = []
  const content = typeof row.content === "string" ? [{ type: "text" as const, text: row.content }] : row.content
  for (const part of content) {
    if (isLocalStatusPart(part) || ("native" in part && isLocalStatusPart({ providerMetadata: part.native }))) continue
    if (part.type === "text") {
      const auxTool = ("providerMetadata" in part && projectedMarker(part.providerMetadata)) ||
        ("native" in part && projectedMarker(part.native))
      parts.push({ type: "text", text: part.text, ...(auxTool && { auxTool }) })
    } else if (part.type === "media") {
      const { source, mediaType } = part.media
      const data = source.type === "bytes" ? Buffer.from(source.data).toString("base64")
        : source.type === "base64" ? source.data
        : source.type === "url" ? { url: String(source.url) } : { provider: source.provider, id: source.id }
      parts.push({ type: "file", mediaType: mediaType ?? source.mediaType ?? "", filename: part.filename ?? "", data })
    } else if (part.type === "tool-result" && part.result.type === "content") {
      const value = part.result.value.map(item => {
        if (item.type === "text") return { type: "text", text: item.text }
        const data = /^data:[^;,]+(?:;[^,]*)?;base64,(.*)$/s.exec(item.uri)?.[1]
        if (data === undefined) return { type: "url", url: item.uri }
        const mediaType = item.mime.toLowerCase()
        return mediaType.startsWith("image/") ? { type: "file", mediaType, data }
          : { type: "file", mediaType, filename: item.name ?? "", data }
      })
      parts.push({ type: part.type, id: part.id, name: part.name, value })
    } else if (part.type !== "reasoning") {
      parts.push({ type: part.type, part })
    }
  }
  return fingerprint(canonical({ role: row.role, parts }))
}

export function loweredRowFingerprint(row: LanguageModelV3Prompt[number]): string {
  const parts: unknown[] = []
  const content = typeof row.content === "string" ? [{ type: "text" as const, text: row.content }] : row.content
  for (const part of content) {
    if (isLocalStatusPart(part)) continue
    if (part.type === "text") {
      const auxTool = "providerOptions" in part && projectedMarker(part.providerOptions)
      parts.push({ type: "text", text: part.text, ...(auxTool && { auxTool }) })
    } else if (part.type === "file") {
      parts.push({ type: "file", mediaType: part.mediaType ?? "", filename: part.filename ?? "", data: loweredData(part.data) })
    } else if (part.type === "tool-result" && part.output.type === "content") {
      const value = part.output.value.map(item => {
        if (item.type === "text") return { type: "text", text: item.text }
        if (item.type === "image-url" || item.type === "file-url") return { type: "url", url: item.url }
        if (item.type === "image-data") return { type: "file", mediaType: item.mediaType.toLowerCase(), data: item.data }
        if (item.type === "file-data") return { type: "file", mediaType: item.mediaType.toLowerCase(),
          filename: item.filename ?? "", data: item.data }
        return item
      })
      parts.push({ type: part.type, id: part.toolCallId, name: part.toolName, value })
    } else if (part.type !== "reasoning") {
      parts.push({ type: part.type, part })
    }
  }
  return fingerprint(canonical({ role: row.role, parts }))
}

type LoweredRow = Exclude<LanguageModelV3Prompt[number], { role: "system" }>

function loweredToGroup(row: LoweredRow, pending: Set<string>): AuxiliaryHistoryGroup {
  const parts: unknown[] = []
  const visible: string[] = []
  const images: AcpContentBlock[] = []
  let role: AuxiliaryHistoryGroup["role"] = row.role === "user" ? "User" : row.role === "tool" ? "Tool" : "Assistant"
  let text = ""
  function flush() {
    if (text) parts.push({ type: "text", text })
    text = ""
  }
  for (const part of row.content) {
    if (isLocalStatusPart(part)) continue
    if (part.type === "text") {
      if (row.role === "assistant" && projectedMarker(part.providerOptions)) role = "Tool"
      text += part.text
      visible.push(part.text)
    } else if (part.type === "file") {
      flush()
      parts.push({ type: "file", mediaType: part.mediaType, filename: part.filename, data: loweredData(part.data) })
      attach(images, part.mediaType, part.data, part.filename)
    } else if (part.type === "tool-call" || part.type === "tool-result") {
      flush()
      const id = part.toolCallId, name = part.toolName
      if (part.type === "tool-call") {
        pending.add(id)
        const call = { id, name, input: part.input }
        parts.push({ type: part.type, ...call })
        visible.push(callText(name, part.input))
      } else {
        pending.delete(id)
        const output = part.output
        parts.push({ type: part.type, id, name, output })
        visible.push(resultText(name, output))
        if (output.type === "content") {
          for (const item of output.value) {
            if (item.type === "image-data" || item.type === "file-data") attach(images, item.mediaType, item.data, id)
            if (item.type === "image-url" || item.type === "file-url") attach(images, item.type === "file-url" ? item.mediaType ?? "" : "", item.url, id, true)
          }
        }
      }
    }
  }
  flush()
  const tag = role.toLowerCase()
  return { role, contentHash: fingerprint(canonical(parts)), text: `<${tag}>\n${visible.join("")}\n</${tag}>`,
    settled: !pending.size, ...(images.length ? { images } : {}) }
}

export function auxiliaryPromptHistoryMatch(kind: "generate" | "compaction", prompt: LanguageModelV3Prompt, state?: RecordState):
  { readonly match: AuxiliaryForkMatch; readonly suffix: LanguageModelV3Prompt } | undefined {
  const rows = prompt.filter((r): r is LoweredRow => r.role !== "system" && !isLocalStatusMessage(r))
  if (!state || rows.length < 2 || rows.at(-1)?.role !== "user") return
  const split = kind === "generate" ? rows.length - 1 : state.groups.length
  const suffix = rows.slice(split)
  if (!suffix.length || suffix.some(row => row.role !== "user")) return
  if (kind === "compaction" && (suffix.length > 2 ||
    suffix.some(row => row.content.some(part => part.type === "text" && part.text.startsWith("<user>\n"))))) return
  const pending = new Set<string>()
  const match = matchAuxiliaryHistory(rows.slice(0, split).map(row => loweredToGroup(row, pending)), state)
  if (match) return { match, suffix }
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
  return renderHistoryText(past.slice(start))
}

export function historyBlocks(past: readonly Group[], start: number): AcpContentBlock[] {
  return renderHistory(past.slice(start))
}

function renderHistoryText(groups: readonly Pick<Group, "text">[]) {
  return groups.length ? preamble + groups.map(g => g.text).join("\n\n") + closing : ""
}

function renderHistory(groups: readonly Pick<Group, "text" | "images">[]): AcpContentBlock[] {
  if (!groups.length) return []
  if (!groups.some(group => group.images?.length)) return [{ type: "text", text: renderHistoryText(groups) }]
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
