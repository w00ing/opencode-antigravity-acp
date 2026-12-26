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
import { AcpSessionConfig } from "./acp-config.js"
import { ACP_PROVIDER_ID, auxiliaryBlocks, auxiliarySystem, type AuxiliaryKind } from "./history-sanitizer.js"
import { instructionTransportError } from "./harness-persona.js"
import { leaseAuxiliaryWorkspace } from "./harness-profile.js"

// A failed side request must neither retry a whole agent loop nor leave
// partial output that OpenCode could mistake for a completed summary.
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
    let cancel: (() => void) | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: controller => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const abort = new AbortController()
        const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, abort.signal]) : abort.signal
        let proc: AcpProcess | undefined
        let workspace: ReturnType<typeof leaseAuxiliaryWorkspace> | undefined
        let done = false
        const finish = (cause?: unknown) => {
          if (done) return
          done = true
          signal.removeEventListener("abort", onAbort)
          this.active.delete(stop)
          abort.abort()
          if (proc && !proc.isClosed) {
            try { proc.killImmediate() } catch {}
          }
          workspace?.release()
          if (cause !== undefined) {
            controller.enqueue({ type: "error", error: cause })
            controller.close()
          }
        }
        const stop = () => finish(failure("Antigravity auxiliary worker stopped."))
        const onAbort = () => finish(signal.reason ?? new DOMException("Aborted", "AbortError"))
        if (this.disposed) return stop()
        if (signal.aborted) return onAbort()
        this.active.add(stop)
        signal.addEventListener("abort", onAbort, { once: true })
        cancel = () => finish()
        const check = () => {
          signal.throwIfAborted()
          if (done || proc?.isClosed) throw new Error("Auxiliary worker stopped")
        }
        const run = async () => {
          if (options.providerOptions?.[ACP_PROVIDER_ID]?.acpAuxiliaryInvalid === true) {
            return finish(failure("Could not verify the OpenCode side request's role or instructions."))
          }
          const auxiliaryContext = auxiliarySystem(options.prompt)
          const invalidContext = instructionTransportError(auxiliaryContext)
          if (invalidContext) return finish(failure(invalidContext))
          const prompt = auxiliaryBlocks(kind, options.prompt)
          if (!prompt.length) return finish(failure(`Antigravity ${kind} requires a request.`))
          check()
          workspace = leaseAuxiliaryWorkspace()
          const cwd = workspace.directory
          let sessionId: string | undefined
          let config: AcpSessionConfig | undefined
          let accepting = false
          let invalid = false
          let answer = ""
          proc = this.createProc({
            cwd, auxiliary: true, auxiliaryContext, dangerouslySkipPermissions: false,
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
              if (part && typeof part === "object" && "text" in part && part.type === "text" && typeof part.text === "string") answer += part.text
            },
          })
          // A synchronous abort during spawn fires before proc is assigned.
          if (done) return proc.killImmediate()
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
          // An unscoped thought_level select describes only the initial model.
          const low = catalog.find(m => m.id === model)?.variants.some(v => v.id === "low")
          const effort = variant && variant !== "default" ? variant : low ? "low" : undefined
          await config.applyModel(proc, sessionId, resolveAcpModelTarget(catalog, model, effort), check)
          check()
          if (invalid) throw new Error("Invalid auxiliary setup")
          accepting = true
          const result = await proc.prompt(sessionId, prompt, { signal })
          accepting = false
          check()
          if (invalid || result.stopReason !== "end_turn" || !answer.trim()) {
            return finish(failure(`Antigravity ${kind} did not return a complete text answer.`))
          }
          const usage = this.usage(result.usage)
          await proc.dispose()
          if (done) return
          finish()
          const id = "auxiliary"
          controller.enqueue({ type: "text-start", id })
          controller.enqueue({ type: "text-delta", id, delta: answer })
          controller.enqueue({ type: "text-end", id })
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage })
          controller.close()
        }
        void run().catch(err => {
          const code = (err as { acpCode?: number })?.acpCode
          finish(failure(typeof code === "number" ? `agy rejected the ${kind} request (ACP ${code}).` :
            `Antigravity ${kind} could not complete.`))
        })
      },
      cancel: () => cancel?.(),
    })
  }
}
