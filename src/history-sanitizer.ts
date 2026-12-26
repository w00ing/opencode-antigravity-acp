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

/**
 * Rewrites Antigravity providerExecuted (hosted) tool calls/results into plain text blocks
 * when a non-Antigravity model runs next, preventing Anthropic/OpenAI protocol serializers
 * from rejecting unfamiliar server-executed tool names.
 */
export function sanitizeForNonAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue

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

      if (msg.role === "assistant") {
        const toolName = String(part.name ?? part.toolName ?? "")
        const isAcpHosted =
          (part.type === "tool-call" || part.type === "tool-result") &&
          part.providerExecuted === true &&
          (Boolean(part.providerMetadata?.[ACP_PROVIDER_ID]) ||
            part.providerOptions?.[ACP_PROVIDER_ID]?.acp === true ||
            toolName.startsWith("acp_"))

        if (isAcpHosted) {
          changed = true
          if (part.type === "tool-call") {
            nextContent.push({
              type: "text",
              text: `[Antigravity tool call \`${toolName}\`: ${hostedText(part.input)}]`,
            })
          } else {
            nextContent.push({
              type: "text",
              text: `[Antigravity tool \`${toolName}\` result: ${hostedText(part.result)}]`,
            })
          }
          continue
        }
      }

      nextContent.push(part)
    }

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      messages[i] =
        merged.length > 0
          ? { ...msg, content: merged }
          : {
              ...msg,
              content: [{
                type: "text",
                text: msg.role === "assistant" ? "[Antigravity turn completed]" : "[Checkpoint]",
              }],
            }
    }
  }
}

/**
 * Rewrites native compaction parts, effort parts, and provider media refs before
 * OpenCode's AI SDK adapter serializes history into LanguageModelV3Prompt.
 */
export function sanitizeForAcpModel(messages: any[]): void {
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]
    if (!msg || !Array.isArray(msg.content)) continue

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

    if (changed) {
      const merged = mergeAdjacentTextParts(nextContent)
      messages[i] =
        msg.role === "assistant" && merged.length === 0
          ? { ...msg, content: [{ type: "text", text: "[Prior assistant step]" }] }
          : { ...msg, content: merged }
    }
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
    default:
      return { text: hostedText(output), isError: false }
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

/**
 * Detects OpenCode session history produced by non-ACP models.
 * In Thin ACP Mode Antigravity owns its own session history, so a thread that
 * already contains non-ACP assistant turns must not be replayed into `agy acp`
 * — the user should start a fresh session or run `/agy-reset`.
 */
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

/**
 * Local plugin status replies (restart-skip, missing
 * CLI) are emitted by `createImmediateTextStream` with a
 * `{ [ACP_PROVIDER_ID]: { localStatus: true } }` marker. They are neither ACP
 * turns nor foreign model turns and must be skipped when scanning history.
 */
export function isLocalStatusMessage(msg: LanguageModelV3Prompt[number]): boolean {
  if (msg.role !== "assistant") return false
  if (isLocalStatusPart(msg)) return true
  if (isLocalStatusPart((msg as any).providerOptions)) return true
  if (isLocalStatusPart((msg as any).providerMetadata)) return true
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

function extractHistoryText(msg: LanguageModelV3Prompt[number]): string {
  const chunks: string[] = []
  for (const part of msg.content) {
    if (!part || typeof part !== "object") continue
    if (msg.role === "assistant" && isLocalStatusPart(part)) continue
    if (part.type === "text" && typeof part.text === "string") {
      chunks.push(part.text)
    }
  }
  return chunks.join("\n")
}

export type AuxiliaryKind = "title" | "generate" | "compaction"

/** No session lookup or thin-prompt assumptions. A host summary must not
 * silently replace a large transcript with a summary of just its tail. */
export function auxiliarySystem(prompt: LanguageModelV3Prompt) {
  return prompt.flatMap(m => m.role === "system" ? [m.content] : []).join("\n\n")
}

export function auxiliaryPrompt(kind: AuxiliaryKind, prompt: LanguageModelV3Prompt): string | undefined {
  const end = prompt.findLastIndex(m => m.role !== "system")
  const request = prompt[end]
  if (request?.role !== "user") return
  const text = extractHistoryText(request)
  if (!text) return
  const final = `[Final request]\n${text}`
  const history: string[] = []
  for (let i = 0; i < end; i++) {
    const row = prompt[i]
    if ((row.role !== "user" && row.role !== "assistant") || isLocalStatusMessage(row)) continue
    const body = extractHistoryText(row)
    if (!body) continue
    history.push(`[Historical ${row.role}]: ${body}\n\n`)
  }
  if (kind === "compaction" && !history.length) return
  return history.join("") + final
}

/** Text-only requests stay a single block; media keeps its relative
 * position in a single ACP prompt rather than becoming a placeholder. */
export function auxiliaryBlocks(kind: AuxiliaryKind, prompt: LanguageModelV3Prompt): AcpContentBlock[] {
  const rows = prompt.filter(row => row.role !== "system" && !isLocalStatusMessage(row))
  if (!rows.some(row => row.role !== "system" && row.content.some(p => p.type === "file"))) {
    const text = auxiliaryPrompt(kind, prompt)
    return text ? [{ type: "text", text }] : []
  }
  if (rows.at(-1)?.role !== "user") return []
  const blocks: AcpContentBlock[] = []
  for (const [i, row] of rows.entries()) {
    if (row.role !== "user" && row.role !== "assistant") continue
    blocks.push({ type: "text", text: i === rows.length - 1 ? "[Final request]\n" : `[Historical ${row.role}]: ` })
    for (const part of row.content) {
      if (part.type === "text" && !isLocalStatusPart(part)) blocks.push({ type: "text", text: part.text })
      if (part.type === "file") blocks.push(toolAttachment(part.mediaType, part.data, part.filename))
    }
  }
  return blocks
}
