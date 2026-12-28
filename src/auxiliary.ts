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
import type { NotifyAttemptTracker, NotifyForkFallbackReason } from "./notify-diag.js"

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

class ForkFallback extends Error {
  constructor(message?: string, readonly reason?: NotifyForkFallbackReason) { super(message) }
}
type Workspace = ReturnType<typeof leaseAuxiliaryWorkspace>

// Diagnostics must not change worker selection, stream output or cleanup.
function safeTrack(track: () => void): void {
  try { track() } catch {}
}

// Some peers ignore the signal. Race each chunk separately so a stalled
// prompt cannot keep the replay running or retain listeners from earlier chunks.
async function waitForPrompt(pending: Promise<AcpPromptResult>, signal: AbortSignal) {
  let onAbort!: () => void
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    // The peer may have triggered a synchronous abort during prompt().
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  })
  try {
    // The race observes pending's rejection even if abort wins first.
    return await Promise.race([aborted, pending])
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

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
      const current = ws
      ws = undefined
      try { current?.release() } catch {}
    }
    let forced = false
    const force = () => {
      if (forced) return
      forced = true
      try { p.killImmediate() } catch {}
      release()
    }
    if (this.disposed) return force()
    void (async () => {
      try {
        this.retiring.add(force)
        if (closeFirst && sid && !p.isClosed) {
          try { await p.closeSession(sid) } catch {}
        }
        // Initiate shutdown synchronously for isolated workers. Only the
        // process exit wait belongs in the background.
        await p.dispose()
      } catch {
        force()
      } finally {
        try { this.retiring.delete(force) } catch {}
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
    tracker?: NotifyAttemptTracker,
  ) {
    let cancel: (() => void) | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: controller => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        const abort = new AbortController()
        const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, abort.signal]) : abort.signal
        safeTrack(() => tracker?.recordStart())
        let cleanup: ((cancelWork: boolean) => void) | undefined
        const retire = (cancelWork: boolean) => {
          const current = cleanup
          cleanup = undefined
          current?.(cancelWork)
        }
        let done = false
        const finish = (cause?: unknown, success = false, onFinish?: () => void): boolean => {
          if (done) return false
          done = true
          try { signal.removeEventListener("abort", onAbort) } catch {}
          this.active.delete(stop)
          try { abort.abort() } catch {}
          try { retire(!success) } catch {}
          if (cause !== undefined) {
            try { controller.enqueue({ type: "error", error: cause }) } catch {}
            try { controller.close() } catch {}
          }
          if (onFinish) safeTrack(onFinish)
          return true
        }
        const stop = () => {
          finish(failure("Antigravity auxiliary worker stopped."), false,
            () => tracker?.finishFailure(undefined, 422, "worker_stopped"))
        }
        const onAbort = () => {
          const reason = signal.reason
          finish(reason ?? new DOMException("Aborted", "AbortError"), false, () => tracker?.finishAborted(reason))
        }
        if (this.disposed) return stop()
        if (signal.aborted) return onAbort()
        this.active.add(stop)
        signal.addEventListener("abort", onAbort, { once: true })
        cancel = () => {
          finish(undefined, false, () => tracker?.finishConsumerCancelled())
        }
        const check = () => {
          signal.throwIfAborted()
          if (done || this.disposed) throw new Error("Auxiliary worker stopped")
        }
        const preflightError = (message: string, reason: "preflight_error" | "invalid_auxiliary" = "preflight_error") => {
          finish(failure(message), false, () => tracker?.finishFailure(undefined, 422, reason))
        }
        const run = async () => {
          safeTrack(() => tracker?.setStage("preflight"))
          if (options.providerOptions?.[ACP_PROVIDER_ID]?.acpAuxiliaryInvalid === true) {
            return preflightError("Could not verify the OpenCode side request's role or instructions.", "invalid_auxiliary")
          }
          const auxiliaryContext = auxiliarySystem(options.prompt)
          const invalidContext = instructionTransportError(auxiliaryContext)
          if (invalidContext) return preflightError(invalidContext)
          const fallbackPrompt = auxiliaryBlocks(kind, options.prompt)
          if (!fallbackPrompt.length) return preflightError(`Antigravity ${kind} requires a request.`)
          check()
          if (forkPlan) {
            let dispatched = false
            safeTrack(() => tracker?.noteForkAttemptStart())
            try {
              return await attempt(forkPlan.prompt, auxiliaryContext, forkPlan, () => { dispatched = true })
            } catch (err) {
              if (dispatched) throw err
              retire(false)
              if (done || signal.aborted || this.disposed) throw err
              const classified = this.requestFailure(err, "", 422)
              if (classified.statusCode === 403 || classified.statusCode === 429) throw err
              safeTrack(() => tracker?.noteForkFallback(err instanceof ForkFallback && err.reason ? err.reason : "fork_setup_failed"))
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
          let activityTracker = tracker
          const invalidate = (reason: "invalid_tool_activity" | "invalid_config_change") => {
            invalid = true
            safeTrack(() => activityTracker?.noteInvalidActivity(reason))
          }
          const invalidTool = () => invalidate("invalid_tool_activity")
          cleanup = cancelWork => {
            // Late callbacks from a retired fork must not taint replay.
            activityTracker = undefined
            try { relay?.release() } catch {}
            relay = undefined
            if (proc) {
              const currentProc = proc
              proc = undefined
              const currentWs = workspace
              workspace = undefined
              try {
                if (cancelWork && sessionId && !currentProc.isClosed) currentProc.notifyCancel(sessionId)
              } catch {}
              // Only a clean fork or pre-dispatch fallback can wait for
              // session/close. Cancellation must start disposal immediately.
              try {
                this.retireProc(currentProc, plan && !cancelWork ? sessionId : undefined, !!plan && !cancelWork, currentWs)
              } catch {
                try { currentProc.killImmediate() } catch {}
                try { currentWs?.release() } catch {}
              }
            } else {
              try { workspace?.release() } catch {}
              workspace = undefined
            }
          }
          const checkWorker = () => {
            check()
            if (proc?.isClosed) throw new Error("Auxiliary worker stopped")
          }
          if (plan) {
            safeTrack(() => tracker?.setStage("fork_relay"))
            relay = await plan.acquireRelay(invalidTool)
            if (done) {
              relay.release()
              return
            }
            check()
          } else {
            safeTrack(() => tracker?.setStage("replay_workspace"))
            workspace = leaseAuxiliaryWorkspace()
          }
          const cwd = plan?.cwd ?? workspace!.directory
          safeTrack(() => tracker?.setStage(plan ? "fork_spawn" : "replay_spawn"))
          proc = this.createProc({
            cwd, dangerouslySkipPermissions: false,
            ...(plan ? { harness: true, harnessContext: plan.harnessContext } : { auxiliary: true, auxiliaryContext }),
            onPermissionRequest: async () => { invalidTool(); return { outcome: "cancelled" } },
            onElicitation: async () => { invalidTool(); return { action: "decline" } },
            onUpdate: (id, update) => {
              if (done || id !== sessionId) return
              const type = update.sessionUpdate
              if (type === "tool_call" || type === "tool_call_update") invalidTool()
              if (type === "config_option_update" && config) {
                try {
                  if (config.update(update.configOptions) && prompting) invalidate("invalid_config_change")
                } catch { invalidate("invalid_config_change") }
              }
              if (!accepting || invalid || type !== "agent_message_chunk") return
              const part = update.content
              if (part && typeof part === "object" && "text" in part && part.type === "text" && typeof part.text === "string") answer += part.text
            },
          })
          // A synchronous abort during spawn fires before proc is assigned.
          if (done) return proc.killImmediate()
          safeTrack(() => tracker?.setStage(plan ? "fork_init" : "replay_init"))
          await proc.initialize()
          checkWorker()
          safeTrack(() => tracker?.setStage(plan ? "fork_auth" : "replay_auth"))
          await proc.authenticate()
          checkWorker()
          if (plan && (!proc.supportsFork || proc.supportsHttpMcp === false)) {
            throw new ForkFallback(undefined, "fork_setup_unsupported")
          }
          safeTrack(() => tracker?.setStage(plan ? "fork_session" : "replay_session"))
          const setup: { sessionId: string } | undefined = plan
            ? await proc.forkSession(plan.sourceSessionId, cwd, relay!.servers, plan.forkPoint, signal)
            : await proc.newSession({ cwd, mcpServers: [] })
          checkWorker()
          if (!setup?.sessionId) throw new ForkFallback(undefined, "fork_setup_unsupported")
          sessionId = setup.sessionId
          safeTrack(() => tracker?.setStage(plan ? "fork_model" : "replay_model"))
          config = new AcpSessionConfig(setup)
          const catalog = buildModelCatalog(setup)
          const effort = variant && variant !== "default" ? variant : undefined
          await config.applyModel(proc, sessionId, resolveAcpModelTarget(catalog, model, effort), checkWorker)
          checkWorker()
          if (invalid) throw new ForkFallback("Invalid auxiliary setup", "fork_setup_invalid")
          const messages = auxiliaryMessages(prompt)
          if (!messages.length) return preflightError(`Antigravity ${kind} requires a request.`)
          onDispatch?.()
          safeTrack(() => tracker?.notePromptStart(plan ? "fork" : "replay", messages.length))
          safeTrack(() => tracker?.setStage(plan ? "fork_prompt" : "replay_prompt"))
          let result: AcpPromptResult | undefined
          prompting = true
          try {
            for (const [i, message] of messages.entries()) {
              checkWorker()
              // Only the message carrying the request is answered; earlier
              // parts of an oversized replay are acknowledged and discarded.
              accepting = i === messages.length - 1
              try {
                result = await waitForPrompt(proc.prompt(sessionId, message, { signal }), signal)
              } finally {
                accepting = false
              }
              checkWorker()
              if (invalid || result.stopReason !== "end_turn") break
            }
          } finally {
            prompting = false
          }
          if (!result) return preflightError(`Antigravity ${kind} requires a request.`)
          const { stopReason } = result
          const answerEmpty = !answer.trim()
          if (invalid || stopReason !== "end_turn" || answerEmpty) {
            finish(failure(`Antigravity ${kind} did not return a complete text answer.`), false,
              () => tracker?.finishIncomplete(stopReason, answerEmpty))
            return
          }
          const usage = this.usage(result.usage)
          if (!finish(undefined, true)) return
          try {
            const id = "auxiliary"
            controller.enqueue({ type: "text-start", id })
            controller.enqueue({ type: "text-delta", id, delta: answer })
            controller.enqueue({ type: "text-end", id })
            controller.enqueue({ type: "finish", finishReason: { unified: "stop", raw: "end_turn" }, usage })
            controller.close()
          } catch {
            // The consumer may already have closed the stream.
          } finally {
            safeTrack(() => tracker?.finishSuccess(answer))
          }
        }
        void run().catch(err => {
          if (done) return
          const fallback = `Antigravity ${kind} could not complete.`
          let classified: APICallError
          try {
            const code = (err as { acpCode?: number })?.acpCode
            const message = typeof code === "number" ? `agy rejected the ${kind} request (ACP ${code}).` : fallback
            classified = this.requestFailure(err, message, 422)
          } catch {
            // A rejection can itself have throwing accessors.
            classified = failure(fallback)
          }
          const aborted = signal.aborted // finish also aborts the worker on ordinary failures.
          finish(classified, false, () => {
            if (aborted) tracker?.finishAborted(signal.reason)
            else tracker?.finishFailure(err, classified.statusCode)
          })
        })
      },
      cancel: () => cancel?.(),
    })
  }
}
