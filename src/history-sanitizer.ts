import type {
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultOutput,
} from "@ai-sdk/provider"
import type { AcpContentBlock } from "./acp-client.js"
import { createHash } from "node:crypto"
import type { McpCallToolResult } from "./mcp-relay.js"

export const ACP_PROVIDER_ID = "antigravity-acp"

function hostedText(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value) ?? ""
}

function isToolPart(part: any) {
  return part?.type === "tool-call" || part?.type === "tool-result"
}

function markedHostedTool(part: any) {
  return Boolean(part.providerMetadata?.[ACP_PROVIDER_ID]) ||
    part.providerOptions?.[ACP_PROVIDER_ID]?.acp === true
}

function strippedHostedTool(part: any) {
  return isToolPart(part) && part.providerExecuted === true &&
    typeof part.id === "string" && part.id.length > 0 &&
    typeof part.name === "string" && part.name.length > 0 &&
    part.native === undefined && part.providerMetadata === undefined && part.providerOptions === undefined
}

export function needsHostedToolLookup(messages: readonly any[]): boolean {
  return messages.some(row => row?.role === "assistant" && typeof row.id === "string" && row.id.length > 0 &&
    Array.isArray(row.content) && row.content.some(strippedHostedTool))
}

function uniqueById<T extends { readonly id?: string }>(items: readonly T[]) {
  const index = new Map<string, T | undefined>()
  for (const item of items) {
    if (typeof item?.id === "string" && item.id) index.set(item.id, index.has(item.id) ? undefined : item)
  }
  return index
}

// Core drops native data on provider switches. Match the projected pair to
// one stored tool in one assistant message, never to a session-wide call ID.
export function confirmedHostedTools(messages: readonly any[], stored: unknown) {
  const confirmed = new Map<string, Set<string>>()
  if (!Array.isArray(stored)) return confirmed
  const history = uniqueById(stored)
  for (const [id, row] of uniqueById(messages)) {
    if (row?.role !== "assistant" || !Array.isArray(row.content)) continue
    const source = history.get(id)
    if (source?.type !== "assistant" || source.model?.providerID !== ACP_PROVIDER_ID ||
        !Array.isArray(source.content)) continue
    const tools = uniqueById<{ id: string; name: string; executed?: boolean }>(
      source.content.filter((item: any) => item?.type === "tool"),
    )
    const calls = new Set<string>()
    const results = new Set<string>()
    const matches = new Set<string>()
    for (const part of row.content) {
      if (!isToolPart(part)) continue
      const tool = tools.get(part.id)
      const seen = part.type === "tool-call" ? calls : results
      if (tool?.executed !== true || tool.name !== part.name || part.providerExecuted !== true ||
          seen.has(part.id) || (!strippedHostedTool(part) && !markedHostedTool(part))) {
        tools.delete(part.id)
        matches.delete(part.id)
      } else if (strippedHostedTool(part)) matches.add(part.id)
      seen.add(part.id)
    }
    if (matches.size) confirmed.set(id, matches)
  }
  return confirmed
}

/**
 * Rewrites Antigravity providerExecuted (hosted) tool calls/results into plain text blocks
 * when a non-Antigravity model runs next, preventing Anthropic/OpenAI protocol serializers
 * from rejecting unfamiliar server-executed tool names.
 */
export function sanitizeForNonAcpModel(messages: any[], confirmed?: Map<string, Set<string>>): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue

    let changed = false
    const content = msg.content.map((part: any) => {
      if (!isToolPart(part) || part.providerExecuted !== true) return part
      if (!markedHostedTool(part) &&
          !(confirmed?.get(msg.id)?.has(part.id) && strippedHostedTool(part))) return part
      changed = true
      const name = String(part.name ?? part.toolName ?? "")
      return { type: "text", text: part.type === "tool-call"
        ? `[Antigravity tool call \`${name}\`: ${hostedText(part.input)}]`
        : `[Antigravity tool \`${name}\` result: ${hostedText(part.result)}]` }
    })
    if (changed) messages[i] = { ...msg, content }
  }
}

/**
 * Rewrites native compaction parts, effort parts, and provider media refs before
 * OpenCode's AI SDK adapter serializes history into LanguageModelV3Prompt.
 */
export function sanitizeForAcpModel(messages: any[]): void {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue
    if (msg.content.length && msg.content.every((part: any) => part?.type === "effort")) {
      messages.splice(i, 1)
      continue
    }

    let changed = false
    const nextContent: any[] = []
    for (const part of msg.content) {
      if (!part || typeof part !== "object") {
        nextContent.push(part)
        continue
      }
      if (part.type === "compaction") {
        changed = true
        nextContent.push({
          type: "text",
          text: part.text
            ? `[Prior conversation summary]\n${String(part.text)}`
            : "[Prior conversation checkpoint]",
        })
        continue
      }
      if (part.type === "effort") {
        changed = true
        continue
      }
      if (part.type === "media" && part.media?.source?.type === "ref") {
        changed = true
        nextContent.push({
          type: "text",
          text: `[Provider media ref ${String(part.media.source.provider ?? "")}:${String(part.media.source.id ?? "")}]`,
        })
        continue
      }
      nextContent.push(part)
    }

    if (changed) messages[i] = { ...msg, content: mergeAdjacentTextParts(nextContent) }
  }
}

function mergeAdjacentTextParts(parts: any[]): any[] {
  const out: any[] = []
  for (const part of parts) {
    const prev = out[out.length - 1]
    if (
      part?.type === "text" &&
      prev?.type === "text" &&
      !part.providerMetadata &&
      !prev.providerMetadata
    ) {
      out[out.length - 1] = {
        ...prev,
        text: `${prev.text}\n${part.text}`,
      }
    } else {
      out.push(part)
    }
  }
  return out
}

export type ToolAttachment = McpCallToolResult["content"][number]
export const missingMedia = (): ToolAttachment =>
  ({ type: "text", text: "[Tool attachment unavailable: could not match it to this call.]" })

/** ACP and MCP share these content blocks. Only strip an explicit base64
 * envelope. A URL is never fetched, parsed relative to our cwd or used as
 * image bytes; even malformed URL-only inputs are left for the peer. */
export function toolAttachment(mimeType: string | undefined, data: string | URL | Uint8Array,
  filename?: string, uriOnly = false): ToolAttachment {
  const value = data instanceof Uint8Array ? Buffer.from(data).toString("base64") :
    typeof data === "string" ? data : data instanceof URL ? data.href : ""
  const comma = /^data:/i.test(value) ? value.indexOf(",") : -1
  const header = comma >= 0 ? value.slice(5, comma) : undefined
  const mime = header?.split(";", 1)[0] || mimeType
  const inline = header !== undefined && /;base64$/i.test(header)
  if (!inline && (uriOnly || data instanceof URL || /^[a-z][a-z0-9+.-]*:/i.test(value))) {
    return { type: "resource_link", uri: value, name: filename || "attachment", ...(mime && { mimeType: mime }) }
  }
  const blob = inline ? value.slice(comma + 1) : value
  if (mime && /^image\//i.test(mime)) return { type: "image", mimeType: mime, data: blob }
  // Embedded resources require a URI. An opaque URN avoids inventing a
  // local path or repeating the entire document in a second data URI.
  const uri = `urn:opencode:attachment:${createHash("sha256").update(blob).digest("hex")}`
  return { type: "resource", resource: { uri, mimeType: mime || "application/octet-stream", blob } }
}

export function extractToolResultsFromPrompt(
  prompt: LanguageModelV3Prompt,
  expectedCallIds: ReadonlySet<string>,
): Map<string, ReturnType<typeof formatToolResultOutput>> {
  const results = new Map<string, ReturnType<typeof formatToolResultOutput>>()
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i]
    if (msg.role !== "tool" && msg.role !== "assistant") continue
    for (const part of msg.content) {
      if (part.type !== "tool-result") continue
      if (!expectedCallIds.has(part.toolCallId) || results.has(part.toolCallId)) continue
      results.set(part.toolCallId, formatToolResultOutput(part.output))
    }
    if (results.size >= expectedCallIds.size) break
  }
  return results
}

function formatToolResultOutput(output: LanguageModelV3ToolResultOutput): {
  text: string
  isError: boolean
  blocks?: ToolAttachment[]
} {
  switch (output.type) {
    case "text":
      return { text: output.value, isError: false }
    case "json":
      return { text: JSON.stringify(output.value), isError: false }
    case "error-text":
      return { text: output.value, isError: true }
    case "error-json":
      return { text: JSON.stringify(output.value), isError: true }
    case "execution-denied":
      return {
        text: output.reason ?? "Tool execution was denied by the user.",
        isError: true,
      }
    case "content": {
      const blocks = output.value.map((c): ToolAttachment => c.type === "text" ? { type: "text", text: c.text } :
        c.type === "file-data" || c.type === "image-data" ? toolAttachment(c.mediaType, c.data, c.type === "file-data" ? c.filename : undefined) :
        c.type === "image-url" || c.type === "file-url" ? toolAttachment(c.type === "file-url" ? c.mediaType : undefined, c.url, undefined, true) :
        { type: "text", text: `[The ACP tool relay does not support ${c.type} tool output.]` })
      const text = output.value.flatMap(c => c.type === "text" ? [c.text] : []).join("\n")
      return { text, isError: false, blocks }
    }
  }
}

export function hasAcpMarker(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "assistant" || isLocalStatusMessage(msg)) return false
  const msgOpts = (msg as any).providerOptions
  if (msgOpts && ACP_PROVIDER_ID in msgOpts) return true
  const msgMeta = (msg as any).providerMetadata
  if (msgMeta && ACP_PROVIDER_ID in msgMeta) return true
  return (msg.content as any[]).some((part) => {
    if (!part || typeof part !== "object" || isLocalStatusPart(part)) return false
    const partOpts = (part as any).providerOptions
    if (partOpts && ACP_PROVIDER_ID in partOpts) return true
    const partMeta = (part as any).providerMetadata
    return !!(partMeta && ACP_PROVIDER_ID in partMeta)
  })
}

/**
 * Convert one projected input to wire blocks. The bridge orders these and
 * handles host instructions and history synchronization separately.
 */
export function buildThinAcpPromptBlocks(prompt: LanguageModelV3Prompt): AcpContentBlock[] {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) {
    return [{ type: "text", text: "Continue." }]
  }
  // Latest human user message is the only turn trigger.
  let lastUserIdx = nonSystem.length - 1
  while (lastUserIdx >= 0 && nonSystem[lastUserIdx].role !== "user") {
    lastUserIdx--
  }
  const currentUserMsg = lastUserIdx >= 0 ? nonSystem[lastUserIdx] : undefined
  const blocks: AcpContentBlock[] = []
  if (currentUserMsg && currentUserMsg.role === "user") {
    for (const part of currentUserMsg.content) {
      if (part.type === "text") {
        blocks.push({ type: "text", text: part.text })
      } else if (part.type === "file") {
        const attachment = toolAttachment(part.mediaType, part.data, part.filename)
        if (part.filename && attachment.type !== "resource_link") {
          blocks.push({ type: "text", text: `Attached ${attachment.type === "image" ? "image" : "file"}: ${part.filename}` })
        }
        blocks.push(attachment)
      }
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "Continue." })
  }
  return blocks
}

/** Detect foreign assistant turns anywhere in the projected history. */
export function hasNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  for (const msg of prompt) {
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0 || isLocalStatusMessage(msg)) continue
    if (!hasAcpMarker(msg)) return true
  }
  return false
}

export function isLocalStatusPart(holder: unknown): boolean {
  if (!holder || typeof holder !== "object") return false
  const { providerMetadata, providerOptions } = holder as {
    providerMetadata?: Record<string, { localStatus?: unknown }>
    providerOptions?: Record<string, { localStatus?: unknown }>
  }
  return providerMetadata?.[ACP_PROVIDER_ID]?.localStatus === true ||
    providerOptions?.[ACP_PROVIDER_ID]?.localStatus === true
}

/** Local status replies are neither ACP nor foreign turns. Keep mixed model prose. */
export function isLocalStatusMessage(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "assistant") return false
  if (isLocalStatusPart(msg)) return true
  if (!Array.isArray(msg.content)) return false
  let hasStatus = false
  for (const part of msg.content) {
    if (isLocalStatusPart(part)) {
      hasStatus = true
    } else if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
      return false
    }
  }
  return hasStatus
}

/**
 * T3-Code-style `create_with_handoff` detector.
 * Returns true only when there are UNSEEN non-ACP assistant turns since the
 * last ACP turn (i.e. the user switched to a normal model and back).
 * Normal ACP-to-ACP flow (only ACP assistant turns + latest user) returns false.
 *
 * Local plugin status replies (`localStatus: true`) are skipped entirely:
 * they are neither a completed ACP handoff checkpoint nor a foreign model turn.
 */
export function hasUnseenNonAcpAssistantHistory(prompt: LanguageModelV3Prompt): boolean {
  const nonSystem = prompt.filter((m) => m.role !== "system")
  if (nonSystem.length === 0) return false
  let lastAcpIdx = -1
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    const msg = nonSystem[i] as any
    if (isLocalStatusMessage(msg)) continue
    if (hasAcpMarker(nonSystem[i])) {
      lastAcpIdx = i
      break
    }
  }
  const unseen = nonSystem.slice(lastAcpIdx + 1)
  for (const msg of unseen) {
    if (isLocalStatusMessage(msg as any)) continue
    if (msg.role !== "assistant" || !Array.isArray(msg.content)) continue
    if (msg.content.length === 0) continue
    if (!hasAcpMarker(msg)) return true
  }
  return false
}

export type AuxiliaryKind = "title" | "generate" | "compaction"

/** No session lookup or thin-prompt assumptions. A host summary must not
 * silently replace a large transcript with a summary of just its tail. */
export function auxiliarySystem(prompt: LanguageModelV3Prompt) {
  return prompt.flatMap(m => m.role === "system" ? [m.content] : []).join("\n\n")
}

/** Test helper: all text blocks of the rendered request in order. */
export function auxiliaryPrompt(kind: AuxiliaryKind, prompt: LanguageModelV3Prompt): string | undefined {
  const text = renderAuxiliary(kind, prompt, false)
    .flatMap(block => block.type === "text" ? [block.text] : []).join("")
  return text || undefined
}

/** Emit one ordered block list for a single ACP prompt; media keeps its
 * relative position rather than becoming a placeholder. */
export function auxiliaryBlocks(kind: AuxiliaryKind, prompt: LanguageModelV3Prompt): AcpContentBlock[] {
  return renderAuxiliary(kind, prompt, true)
}

function auxiliaryRowBlocks(row: Exclude<LanguageModelV3Prompt[number], { role: "system" }>, media: boolean) {
  const blocks: AcpContentBlock[] = []
  for (const part of row.content) {
    if (isLocalStatusPart(part)) continue
    if (part.type === "text") blocks.push({ type: "text", text: part.text })
    if (media && part.type === "file") blocks.push(toolAttachment(part.mediaType, part.data, part.filename))
    if (part.type === "tool-result") {
      const result = formatToolResultOutput(part.output)
      if (media && result.blocks) blocks.push(...result.blocks)
      else blocks.push({ type: "text", text: result.text })
    }
  }
  return blocks
}

/** Raw user suffix, including any Core reminder, in original order. */
export function auxiliaryRequestBlocks(rows: LanguageModelV3Prompt): AcpContentBlock[] {
  const blocks: AcpContentBlock[] = []
  for (const row of rows) {
    if (row.role !== "user") return []
    const content = auxiliaryRowBlocks(row, true)
    if (!content.some(b => b.type !== "text" || b.text.trim())) return []
    if (blocks.length) blocks.push({ type: "text", text: "\n\n" })
    blocks.push(...content)
  }
  return blocks
}

function renderAuxiliary(kind: AuxiliaryKind, prompt: LanguageModelV3Prompt, media: boolean): AcpContentBlock[] {
  const rows = prompt.filter(row => row.role !== "system")
  if (rows.at(-1)?.role !== "user") return []
  const turns: { role: string; blocks: AcpContentBlock[] }[] = []
  for (const row of rows) {
    if (isLocalStatusMessage(row)) continue
    const blocks = auxiliaryRowBlocks(row, media)
    if (!media && blocks.length) {
      const text = blocks.flatMap(b => b.type === "text" ? [b.text] : []).join("\n")
      blocks.length = 0
      if (text) blocks.push({ type: "text", text })
    }
    const role = row.role === "assistant" && row.content.some(part =>
      part.type === "text" && part.providerOptions?.[ACP_PROVIDER_ID]?.auxiliaryTool === true) ? "tool" : row.role
    if (blocks.some(b => b.type !== "text" || b.text.trim())) turns.push({ role, blocks })
    else if (row === rows.at(-1)) return []
  }
  if (kind === "compaction" && turns.length < 2) return []
  // The compaction hook already framed every historical user row before
  // Core appended the template and optional nudge. Never infer that boundary
  // from the text or number of consecutive user messages.
  const blocks: AcpContentBlock[] = []
  let framedText: string[] = []
  function append(content: AcpContentBlock[]) {
    if (blocks.length) blocks.push({ type: "text", text: "\n\n" })
    blocks.push(...content)
  }
  function flush() {
    if (framedText.length) append([{ type: "text", text: framedText.join("\n\n") }])
    framedText = []
  }
  for (const [i, { role, blocks: content }] of turns.entries()) {
    if (role === "user" && (kind === "compaction" || i === turns.length - 1)) {
      flush()
      append(content)
    } else if (content.every(block => block.type === "text")) {
      framedText.push(`<${role}>\n${content.map(block => block.text).join("\n")}\n</${role}>`)
    } else {
      flush()
      append([{ type: "text", text: `<${role}>\n` }, ...content, { type: "text", text: `\n</${role}>` }])
    }
  }
  flush()
  return blocks
}

/** agy silently drops the tail of a single user message past roughly 100k
 * tokens, losing the newest history and the primary or compaction request.
 * Korean text costs about one token per three UTF-8 bytes, so a replay is
 * split into messages of at most this many estimated bytes. */
export const AUXILIARY_MESSAGE_BYTES = 200_000
// An image costs a bounded number of tokens regardless of its payload size.
const MEDIA_BYTES = 8_000

const blockBytes = (block: AcpContentBlock) => block.type === "text" ? Buffer.byteLength(block.text) : MEDIA_BYTES
const messageBytes = (blocks: readonly AcpContentBlock[]) => blocks.reduce((sum, block) => sum + blockBytes(block), 0)

/** Find the largest UTF-8 prefix or suffix that fits without cutting a surrogate pair. */
function textBoundary(text: string, budget: number, side: "prefix" | "suffix"): number {
  let lo = 0, hi = Math.min(budget, text.length)
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(side === "prefix" ? text.slice(0, mid) : text.slice(-mid)) <= budget) lo = mid
    else hi = mid - 1
  }
  const cut = side === "prefix" ? lo : text.length - lo
  if (/[\uD800-\uDBFF]/.test(text[cut - 1] ?? "") && /[\uDC00-\uDFFF]/.test(text[cut] ?? "")) {
    return cut + (side === "prefix" ? -1 : 1)
  }
  return cut
}

function splitText(text: string, budget: number): string[] {
  const pieces: string[] = []
  let rest = text
  while (rest.length > budget || Buffer.byteLength(rest) > budget) {
    let cut = textBoundary(rest, budget, "prefix")
    const newline = rest.lastIndexOf("\n", cut - 1)
    if (newline > cut / 2) cut = newline + 1
    pieces.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) pieces.push(rest)
  return pieces
}

function splitBlocks(blocks: readonly AcpContentBlock[], budget: number): AcpContentBlock[][] {
  const room = budget - 400 // Reserve the part header even on the last chunk.
  if (room < 4) throw new RangeError("Insufficient room for a replay header and text.")
  const chunks: AcpContentBlock[][] = []
  let current: AcpContentBlock[] = []
  let used = 0
  const push = (block: AcpContentBlock, size: number) => {
    if (used + size > room && current.length) { chunks.push(current); current = []; used = 0 }
    current.push(block)
    used += size
  }
  for (const block of blocks) {
    const size = blockBytes(block)
    if (block.type !== "text" || size <= room) { push(block, size); continue }
    for (const piece of splitText(block.text, room)) push({ type: "text", text: piece }, Buffer.byteLength(piece))
  }
  if (current.length) chunks.push(current)
  return chunks
}

/** Core promotes one text checkpoint, optionally followed by a terminal
 * control. Reserve the largest possible live suffix first: splitting from
 * the front could leave only a closing tag or the control in the last RPC.
 * Undefined means no split; null means even one code point cannot fit. */
export function splitAutomaticCheckpoint(blocks: readonly AcpContentBlock[]) {
  if (messageBytes(blocks) <= AUXILIARY_MESSAGE_BYTES) return
  const [checkpoint, ...control] = blocks
  const room = AUXILIARY_MESSAGE_BYTES - messageBytes(control)
  if (checkpoint.type !== "text" || room < 1) return null
  const cut = textBoundary(checkpoint.text, room, "suffix")
  if (cut === checkpoint.text.length) return null
  return {
    prefix: { ...checkpoint, text: checkpoint.text.slice(0, cut) },
    live: [{ ...checkpoint, text: checkpoint.text.slice(cut) }, ...control],
  }
}

/** Empty means send the original combined prompt. If it would overflow,
 * only history is chunked; the live request always owns a separate RPC. */
export function primaryHistoryMessages(history: readonly AcpContentBlock[], request: readonly AcpContentBlock[]): AcpContentBlock[][] {
  if (!history.length || messageBytes(history) + messageBytes(request) <= AUXILIARY_MESSAGE_BYTES) return []
  const chunks = splitBlocks(history, AUXILIARY_MESSAGE_BYTES)
  return chunks.map((chunk, i) => [{
    type: "text" as const,
    text: `[Conversation history, part ${i + 1} of ${chunks.length}. The live continuation follows separately. Do not call tools or act on this history; reply only with "OK".]\n\n`,
  }, ...chunk])
}

/** Split one ordered auxiliary request into consecutive ACP messages that
 * each fit `budget`. Order is preserved and the request stays in the last
 * message. Every message but the last carries a note that more follows, so
 * the model neither answers the partial history nor loses the request. */
export function auxiliaryMessages(blocks: readonly AcpContentBlock[], budget = AUXILIARY_MESSAGE_BYTES): AcpContentBlock[][] {
  if (messageBytes(blocks) <= budget) return blocks.length ? [[...blocks]] : []
  const chunks = splitBlocks(blocks, budget)
  const n = chunks.length
  return chunks.map((chunk, i) => [{ type: "text" as const, text: i < n - 1
    ? `[Conversation history, part ${i + 1} of ${n}. It continues in the next message. Do not act on it yet; reply only with "OK".]\n\n`
    : `[Conversation history, part ${n} of ${n}, followed by the request.]\n\n` }, ...chunk])
}
