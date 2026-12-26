import {
  APICallError,
  type LanguageModelV3CallOptions,
  type LanguageModelV3StreamPart,
  type LanguageModelV3Usage,
} from "@ai-sdk/provider"
import {
  buildModelCatalog,
  resolveAcpModelTarget,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
} from "./acp-client.js"
import { AcpSessionConfig, findConfigOption, selectValues } from "./acp-config.js"
import { ACP_PROVIDER_ID, API_ERROR_ABORT_PATTERN, auxiliaryPrompt, SummaryOversize, type AuxiliaryKind } from "./history-sanitizer.js"
import { leaseAuxiliaryWorkspace } from "./harness-profile.js"
import { historyPages, PAGE_BYTES, PAGE_CONTEXT_LIMIT } from "./history-sync.js"

// Admission is shared only by side requests. Queued calls reserve no child,
// workspace or primary resources. Keep 4s for the notification caller.
const RUN_MS = 22_000
const WAIT_MS = 12_000
const TOTAL_MS = 26_000
const SUMMARY_MS = 900_000
const OVERSIZE = "The transcript exceeds the safe Antigravity summary limit. OpenCode kept the transcript."
const MAX_WORKERS = 2
const waiting: Array<() => void> = []
let running = 0

// Core's generic provider errors retry up to ten times. Report an explicit
// non-retryable SDK failure, never a successful diagnostic or partial summary.
function failure(message: string) {
  return new APICallError({
    message, url: "https://ai-sdk.local/antigravity/auxiliary", requestBodyValues: undefined,
    statusCode: 422, responseHeaders: { "x-should-retry": "false" }, responseBody: message, isRetryable: false,
  })
}

export class AuxiliaryRequests {
  private readonly active = new Set<() => void>()
  private disposed = false

  constructor(
    private readonly createProc: (options: AcpProcessOptions) => AcpProcess,
    private readonly usage: (raw?: AcpPromptResult["usage"]) => LanguageModelV3Usage,
  ) {}

  dispose(): void {
    this.disposed = true
    for (const stop of this.active) stop()
  }

  stream(kind: AuxiliaryKind, model: string, variant: string | undefined, options: LanguageModelV3CallOptions) {
    const arrival = performance.now()
    let deadline = arrival + WAIT_MS
    let cancel: (() => void) | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: controller => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const error = (cause: unknown) => {
          controller.enqueue({ type: "error", error: cause })
          controller.close()
        }
        if (kind === "compaction" && options.providerOptions?.[ACP_PROVIDER_ID]?.acpSummaryOversize === true) {
          return error(failure(OVERSIZE))
        }
        if (this.disposed) return error(failure("Antigravity auxiliary worker is unavailable."))
        if (waiting.length >= MAX_WORKERS) return error(failure("Antigravity auxiliary queue is full."))

        let proc: AcpProcess | undefined
        let workspace: ReturnType<typeof leaseAuxiliaryWorkspace> | undefined
        let admitted = false
        let done = false
        const signal = options.abortSignal
        const finish = (cause?: unknown) => {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener("abort", abort)
          this.active.delete(stop)
          if (proc && !proc.isClosed) {
            try { proc.killImmediate() } catch {}
          }
          workspace?.release()
          if (admitted) {
            running--
            waiting.shift()?.()
          } else {
            const index = waiting.indexOf(admit)
            if (index >= 0) waiting.splice(index, 1)
          }
          if (cause !== undefined) error(cause)
        }
        const stop = () => finish(failure("Antigravity auxiliary worker stopped."))
        const abort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"))
        const timeout = () => finish(failure("Antigravity auxiliary request exceeded its deadline."))
        let timer = setTimeout(timeout, WAIT_MS)
        this.active.add(stop)
        signal?.addEventListener("abort", abort, { once: true })
        cancel = () => finish()

        const check = () => {
          if (performance.now() >= deadline) timeout()
          if (done || proc?.isClosed) throw new Error("Auxiliary worker stopped")
        }
        const run = async () => {
          check()
          let prompt = auxiliaryPrompt(kind, options.prompt)
          if (!prompt) return finish(failure(`Antigravity ${kind} requires a text request within the auxiliary input limit.`))
          check()
          workspace = leaseAuxiliaryWorkspace()
          const cwd = workspace.directory
          let sessionId: string | undefined
          let config: AcpSessionConfig | undefined
          let accepting = false
          let invalid = false
          let answer = ""
          let used = 0
          proc = this.createProc({
            cwd, auxiliary: true, dangerouslySkipPermissions: false,
            onPermissionRequest: async () => { invalid = true; return { outcome: "cancelled" } },
            onElicitation: async () => { invalid = true; return { action: "decline" } },
            onUpdate: (id, update) => {
              if (done || id !== sessionId) return
              const type = update.sessionUpdate
              if (kind === "compaction" && type === "usage_update" && typeof update.used === "number") {
                if (update.used < used || update.used > PAGE_CONTEXT_LIMIT) invalid = true
                used = update.used
              }
              if (type === "tool_call" || type === "tool_call_update") invalid = true
              if (type === "config_option_update" && config) {
                try { if (config.update(update.configOptions) && accepting) invalid = true } catch { invalid = true }
              }
              if (!accepting || invalid || type !== "agent_message_chunk") return
              const part = update.content
              if (!part || typeof part !== "object" || !("text" in part) ||
                  part.type !== "text" || typeof part.text !== "string") return
              if (answer.length + part.text.length > 256_000) invalid = true
              else answer += part.text
            },
          })
          // A synchronous abort during spawn fires before `proc` is assigned.
          if (done) return proc.killImmediate()
          check()
          await proc.initialize()
          check()
          await proc.authenticate()
          check()
          const setup = await proc.newSession({ cwd, mcpServers: [] })
          check()
          sessionId = setup.sessionId
          if (!sessionId) throw new Error("Missing auxiliary session")
          config = new AcpSessionConfig(setup)
          const catalog = buildModelCatalog(setup)
          const low = catalog.find(m => m.id === model)?.variants.some(v => v.id === "low") ||
            selectValues(findConfigOption(setup.configOptions ?? [], "thought_level")).some(v => v.value === "low")
          const effort = variant && variant !== "default" ? variant : low ? "low" : undefined
          await config.applyModel(proc, sessionId, resolveAcpModelTarget(catalog, model, effort), check)
          check()
          if (invalid) throw new Error("Invalid auxiliary setup")
          accepting = true
          const receipts: NonNullable<AcpPromptResult["usage"]>[] = []
          // agy can silently cut one oversized user message at ~100k
          // tokens. Feed only the isolated, tool-less summary session,
          // requiring a fresh end-of-page witness before sending more.
          if (kind === "compaction" && Buffer.byteLength(prompt) > PAGE_BYTES) {
            const final = auxiliaryPrompt("generate", [options.prompt.at(-1)!])
            if (!final || !prompt.endsWith(final) || Buffer.byteLength(final) > PAGE_BYTES) throw new SummaryOversize()
            for (const { message, code } of historyPages(prompt.slice(0, -final.length))) {
              const reply = await proc.prompt(sessionId, [{ type: "text", text: message }], { signal })
              check()
              if (used > PAGE_CONTEXT_LIMIT) throw new SummaryOversize()
              if (invalid || reply.stopReason !== "end_turn" || answer.trim() !== code) {
                return finish(failure("Antigravity did not confirm the full history. OpenCode kept the transcript."))
              }
              if (reply.usage) receipts.push(reply.usage)
              answer = ""
            }
            prompt = final
          }
          const result = await proc.prompt(sessionId, [{ type: "text", text: prompt }], { signal })
          accepting = false
          check()
          // A generic refusal or an echoed empty template is not a usable
          // checkpoint. Core v2.6.7 accepts even a single matching heading.
          const badSummary = kind === "compaction" && (!/^## Objective\s*$/m.test(answer) ||
            !/^[ \t]*[-*][ \t]+[^\s\[]/m.test(answer) || answer.includes("<template>"))
          if (invalid || badSummary || result.stopReason !== "end_turn" || !answer.trim() || API_ERROR_ABORT_PATTERN.test(answer)) {
            return finish(failure(`Antigravity ${kind} did not return a complete text answer.`))
          }
          // Buffer until a successful end_turn so a failed compaction can
          // never leave host-visible partial text or a successful empty stop.
          await proc.dispose()
          if (performance.now() >= deadline) return timeout()
          if (done) return
          finish()
          const id = "auxiliary"
          controller.enqueue({ type: "text-start", id })
          controller.enqueue({ type: "text-delta", id, delta: answer })
          controller.enqueue({ type: "text-end", id })
          const usage = this.usage(result.usage)
          for (const receipt of receipts) {
            const page = this.usage(receipt)
            for (const key of ["total", "noCache", "cacheRead", "cacheWrite"] as const) {
              if (page.inputTokens[key] !== undefined) usage.inputTokens[key] = (usage.inputTokens[key] ?? 0) + page.inputTokens[key]
            }
            for (const key of ["total", "text", "reasoning"] as const) {
              if (page.outputTokens[key] !== undefined) usage.outputTokens[key] = (usage.outputTokens[key] ?? 0) + page.outputTokens[key]
            }
          }
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage })
          controller.close()
        }
        const admit = () => {
          if (done) return
          admitted = true
          running++
          if (this.disposed) return stop()
          if (signal?.aborted) return abort()
          const now = performance.now()
          if (now >= deadline) return timeout()
          clearTimeout(timer)
          deadline = kind === "compaction" ? arrival + SUMMARY_MS : Math.min(now + RUN_MS, arrival + TOTAL_MS)
          timer = setTimeout(timeout, deadline - now)
          void run().catch(err => finish(failure(err instanceof SummaryOversize ? OVERSIZE : `Antigravity ${kind} could not complete.`)))
        }
        if (running < MAX_WORKERS) admit()
        else waiting.push(admit)
      },
      cancel: () => cancel?.(),
    })
  }
}
