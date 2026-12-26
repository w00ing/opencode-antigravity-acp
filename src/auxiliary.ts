import {
  APICallError,
  type LanguageModelV3CallOptions,
  type LanguageModelV3StreamPart,
  type LanguageModelV3Usage,
} from "@ai-sdk/provider"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  buildModelCatalog,
  resolveAcpModelTarget,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
} from "./acp-client.js"
import { AcpSessionConfig, findConfigOption, selectValues } from "./acp-config.js"
import { API_ERROR_ABORT_PATTERN, auxiliaryPrompt, type AuxiliaryKind } from "./history-sanitizer.js"

// No backlog: a slow auxiliary must not reserve another user's interactive
// process, model selection, MCP provision, storage or cancellation barrier.
const DEADLINE_MS = 22_000
const MAX_WORKERS = 2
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
    const deadline = performance.now() + DEADLINE_MS
    let cancel: (() => void) | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: controller => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const error = (cause: unknown) => {
          controller.enqueue({ type: "error", error: cause })
          controller.close()
        }
        if (this.disposed) return error(failure("Antigravity auxiliary worker is unavailable."))
        if (running >= MAX_WORKERS) return error(failure("Antigravity auxiliary worker limit reached."))

        let proc: AcpProcess | undefined
        let cwd: string | undefined
        let done = false
        const signal = options.abortSignal
        const finish = (cause?: unknown) => {
          if (done) return
          done = true
          clearTimeout(timer)
          signal?.removeEventListener("abort", abort)
          this.active.delete(stop)
          running--
          if (proc && !proc.isClosed) {
            try { proc.killImmediate() } catch {}
          }
          if (cwd) {
            try { fs.rmSync(cwd, { recursive: true, force: true }) } catch {}
          }
          if (cause !== undefined) error(cause)
        }
        const stop = () => finish(failure("Antigravity auxiliary worker stopped."))
        const abort = () => finish(signal?.reason ?? new DOMException("Aborted", "AbortError"))
        const timeout = () => finish(failure("Antigravity auxiliary request exceeded its deadline."))
        const timer = setTimeout(timeout, DEADLINE_MS)
        this.active.add(stop)
        running++
        signal?.addEventListener("abort", abort, { once: true })
        cancel = () => finish()

        const check = () => {
          if (performance.now() >= deadline) timeout()
          if (done || proc?.isClosed) throw new Error("Auxiliary worker stopped")
        }
        const run = async () => {
          check()
          const prompt = auxiliaryPrompt(kind, options.prompt)
          if (!prompt) return finish(failure(`Antigravity ${kind} requires a text request within the auxiliary input limit.`))
          check()
          cwd = fs.mkdtempSync(path.join(os.tmpdir(), "oc-aux-"))
          let sessionId: string | undefined
          let config: AcpSessionConfig | undefined
          let accepting = false
          let invalid = false
          let answer = ""
          proc = this.createProc({
            cwd, auxiliary: true, dangerouslySkipPermissions: false,
            onPermissionRequest: async () => { invalid = true; return { outcome: "cancelled" } },
            onElicitation: async () => { invalid = true; return { action: "decline" } },
            onUpdate: (id, update) => {
              if (done || id !== sessionId) return
              const type = update.sessionUpdate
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
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage: this.usage(result.usage) })
          controller.close()
        }
        void run().catch(() => finish(failure(`Antigravity ${kind} could not complete.`)))
      },
      cancel: () => cancel?.(),
    })
  }
}
