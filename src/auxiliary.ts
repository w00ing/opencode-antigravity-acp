import {
  APICallError,
  type LanguageModelV3CallOptions,
  type LanguageModelV3StreamPart,
  type LanguageModelV3Usage,
} from "@ai-sdk/provider"
import {
  buildModelCatalog,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpMcpServerHttp,
  type AcpProcess,
  type AcpProcessOptions,
  type AcpPromptResult,
} from "./acp-client.js"
import { AcpSessionConfig } from "./acp-config.js"
import { ACP_PROVIDER_ID, auxiliaryBlocks, auxiliaryMessages, auxiliarySystem, type AuxiliaryKind } from "./history-sanitizer.js"
import { instructionTransportError } from "./harness-persona.js"
import { leaseAuxiliaryWorkspace } from "./harness-profile.js"

export interface AuxiliaryForkPlan {
  readonly sourceSessionId: string
  readonly cwd: string
  readonly harnessContext: string
  readonly forkPoint: string
  readonly prompt: readonly AcpContentBlock[]
  readonly acquireRelay: (onRejectedCall: () => void) => Promise<{
    readonly servers: readonly AcpMcpServerHttp[]
    readonly release: () => void
  }>
}

class ForkFallback extends Error {}
type Workspace = ReturnType<typeof leaseAuxiliaryWorkspace>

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
  private readonly retiring = new Set<() => void>()
  private disposed = false

  constructor(
    private readonly createProc: (options: AcpProcessOptions) => AcpProcess,
    private readonly usage: (raw?: AcpPromptResult["usage"]) => LanguageModelV3Usage,
    private readonly requestFailure: (err: unknown, fallback: string, status: 422) => APICallError,
  ) {}

  dispose(): void {
    this.disposed = true
    for (const stop of this.active) stop()
    for (const force of this.retiring) force()
    this.retiring.clear()
  }

  private retireProc(p: AcpProcess, sid?: string, closeFirst = false, ws?: Workspace) {
    const release = () => {
      try { ws?.release(); ws = undefined } catch {}
    }
    const force = () => {
      try { p.killImmediate() } catch {}
      release()
    }
    if (this.disposed) return force()
    this.retiring.add(force)
    void (async () => {
      try {
        if (closeFirst && sid && !p.isClosed) {
          try { await p.closeSession(sid) } catch {}
        }
        // Initiate shutdown synchronously for isolated workers. Only the
        // process exit wait belongs in the background.
        const disposing = Promise.resolve(p.dispose())
        await disposing
      } catch {
        force()
      } finally {
        this.retiring.delete(force)
        release()
      }
    })()
  }

  stream(
    kind: AuxiliaryKind,
    model: string,
    variant: string | undefined,
    options: LanguageModelV3CallOptions,
    forkPlan?: AuxiliaryForkPlan,
  ) {
    let cancel: (() => void) | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: controller => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const abort = new AbortController()
        const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, abort.signal]) : abort.signal
        let cleanup: ((cancelFork: boolean) => void) | undefined
        const retire = (cancelFork: boolean) => {
          const current = cleanup
          cleanup = undefined
          current?.(cancelFork)
        }
        let done = false
        const finish = (cause?: unknown, success = false) => {
          if (done) return
          done = true
          signal.removeEventListener("abort", onAbort)
          this.active.delete(stop)
          retire(!success)
          abort.abort()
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
          if (done || this.disposed) throw new Error("Auxiliary worker stopped")
        }
        const run = async () => {
          if (options.providerOptions?.[ACP_PROVIDER_ID]?.acpAuxiliaryInvalid === true) {
            return finish(failure("Could not verify the OpenCode side request's role or instructions."))
          }
          const auxiliaryContext = auxiliarySystem(options.prompt)
          const invalidContext = instructionTransportError(auxiliaryContext)
          if (invalidContext) return finish(failure(invalidContext))
          const fallbackPrompt = auxiliaryBlocks(kind, options.prompt)
          if (!fallbackPrompt.length) return finish(failure(`Antigravity ${kind} requires a request.`))
          check()
          if (forkPlan) {
            let dispatched = false
            try {
              return await attempt(forkPlan.prompt, auxiliaryContext, forkPlan, () => { dispatched = true })
            } catch (err) {
              if (dispatched) throw err
              retire(false)
              if (done || signal.aborted || this.disposed) throw err
              const classified = this.requestFailure(err, "", 422)
              if (classified.statusCode === 403 || classified.statusCode === 429) throw err
            }
          }
          return attempt(fallbackPrompt, auxiliaryContext)
        }
        // Each worker owns its callbacks and evidence. A retiring fork's
        // late updates cannot invalidate or contribute to a replay.
        const attempt = async (prompt: readonly AcpContentBlock[], auxiliaryContext: string,
          plan?: AuxiliaryForkPlan, onDispatch?: () => void) => {
          let proc: AcpProcess | undefined
          let workspace: Workspace | undefined
          let relay: Awaited<ReturnType<AuxiliaryForkPlan["acquireRelay"]>> | undefined
          let sessionId: string | undefined
          let config: AcpSessionConfig | undefined
          let accepting = false
          let prompting = false
          let invalid = false
          let answer = ""
          cleanup = cancelFork => {
            try { relay?.release() } catch {}
            relay = undefined
            if (proc) {
              if (plan && cancelFork && sessionId && !proc.isClosed) {
                try { proc.notifyCancel(sessionId) } catch {}
              }
              this.retireProc(proc, plan ? sessionId : undefined, !!plan, workspace)
              proc = undefined
            } else {
              try { workspace?.release() } catch {}
            }
            workspace = undefined
          }
          const checkWorker = () => {
            check()
            if (proc?.isClosed) throw new Error("Auxiliary worker stopped")
          }
          if (plan) {
            relay = await plan.acquireRelay(() => { invalid = true })
            if (done) {
              relay.release()
              return
            }
            check()
          } else workspace = leaseAuxiliaryWorkspace()
          const cwd = plan?.cwd ?? workspace!.directory
          proc = this.createProc({
            cwd, dangerouslySkipPermissions: false,
            ...(plan ? { harness: true, harnessContext: plan.harnessContext } : { auxiliary: true, auxiliaryContext }),
            onPermissionRequest: async () => { invalid = true; return { outcome: "cancelled" } },
            onElicitation: async () => { invalid = true; return { action: "decline" } },
            onUpdate: (id, update) => {
              if (done || id !== sessionId) return
              const type = update.sessionUpdate
              if (type === "tool_call" || type === "tool_call_update") invalid = true
              if (type === "config_option_update" && config) {
                try { if (config.update(update.configOptions) && prompting) invalid = true } catch { invalid = true }
              }
              if (!accepting || invalid || type !== "agent_message_chunk") return
              const part = update.content
              if (part && typeof part === "object" && "text" in part && part.type === "text" && typeof part.text === "string") answer += part.text
            },
          })
          // A synchronous abort during spawn fires before proc is assigned.
          if (done) return proc.killImmediate()
          await proc.initialize()
          checkWorker()
          await proc.authenticate()
          checkWorker()
          if (plan && (!proc.supportsFork || proc.supportsHttpMcp === false)) throw new ForkFallback()
          const setup: { sessionId: string } | undefined = plan
            ? await proc.forkSession(plan.sourceSessionId, cwd, relay!.servers, plan.forkPoint, signal)
            : await proc.newSession({ cwd, mcpServers: [] })
          checkWorker()
          if (!setup?.sessionId) throw new ForkFallback()
          sessionId = setup.sessionId
          config = new AcpSessionConfig(setup)
          const catalog = buildModelCatalog(setup)
          const effort = variant && variant !== "default" ? variant : undefined
          await config.applyModel(proc, sessionId, resolveAcpModelTarget(catalog, model, effort), checkWorker)
          checkWorker()
          if (invalid) throw new ForkFallback("Invalid auxiliary setup")
          const messages = auxiliaryMessages(prompt)
          if (!messages.length) return finish(failure(`Antigravity ${kind} requires a request.`))
          onDispatch?.()
          let result: AcpPromptResult | undefined
          prompting = true
          for (const [i, message] of messages.entries()) {
            // Only the message carrying the request is answered; earlier
            // parts of an oversized replay are acknowledged and discarded.
            accepting = i === messages.length - 1
            result = await proc.prompt(sessionId, message, { signal })
            accepting = false
            checkWorker()
            if (invalid || result.stopReason !== "end_turn") break
          }
          prompting = false
          if (!result) return finish(failure(`Antigravity ${kind} requires a request.`))
          if (invalid || result.stopReason !== "end_turn" || !answer.trim()) {
            return finish(failure(`Antigravity ${kind} did not return a complete text answer.`))
          }
          const usage = this.usage(result.usage)
          finish(undefined, true)
          const id = "auxiliary"
          controller.enqueue({ type: "text-start", id })
          controller.enqueue({ type: "text-delta", id, delta: answer })
          controller.enqueue({ type: "text-end", id })
          controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage })
          controller.close()
        }
        void run().catch(err => {
          if (done) return
          const code = (err as { acpCode?: number })?.acpCode
          const fallback = typeof code === "number" ? `agy rejected the ${kind} request (ACP ${code}).` :
            `Antigravity ${kind} could not complete.`
          finish(this.requestFailure(err, fallback, 422))
        })
      },
      cancel: () => cancel?.(),
    })
  }
}
