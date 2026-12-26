import { Plugin } from "@opencode/plugin/effect"
import type { SessionContext, SessionRequest } from "@opencode/plugin/effect/session"
import { Effect, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import {
  ACP_PROVIDER_ID,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
} from "./history-sanitizer.js"
import { GuidanceError, harnessPersona, systemUpdate } from "./harness-persona.js"
import { AcpRpc } from "./rpc.js"
import type { HarnessContext } from "./steering.js"
import { SessionBridgeManager } from "./session-bridge.js"
import { HOST_WINDOW, toolEvidence } from "./history-sync.js"

function buildModelEntries(models: readonly AcpDiscoveredModel[], bridgeGeneration: string): any[] {
  return models.map((m) => ({
    id: m.id,
    modelID: m.id,
    providerID: ACP_PROVIDER_ID,
    type: "chat",
    family: m.family ?? m.id,
    name: m.name,
    package: "aisdk:antigravity-acp",
    // Per-bridge-generation marker. OpenCode caches LanguageModelV3 objects
    // keyed by {providerID, id, modelID, package, settings, headers, body,
    // limit} and never evicts on plugin reload, so a reloaded plugin would
    // otherwise keep resolving to the disposed bridge's stale LM. Bumping this
    // inert settings field forces a cache miss so turns resolve to the live
    // bridge. Ignored semantically (our sdk/language hooks override everything).
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: "active",
    enabled: true,
    limit: {
      // Core applies explicit per-model config after external plugins.
      ...HOST_WINDOW,
      output: 65536,
    },
  }))
}

export default Plugin.define({
  id: ACP_PROVIDER_ID,
  effect: (ctx) =>
    Effect.gen(function* () {
      const bridgeGeneration = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
      let notify: ((sessionID: string) => void) | undefined
      const bridge = new SessionBridgeManager(ctx, ctx.location.directory, (id) => notify?.(id), {
        onCatalogChanged: () => {
          Effect.runFork(ctx.provider.reload().pipe(Effect.catch(() => Effect.void)))
        },
      })

      yield* Effect.addFinalizer(() => Effect.promise(() => bridge.disposeAll()))

      const cacheStatus = yield* Effect.promise(() => bridge.loadCachedModels())

      yield* ctx.provider.transform((editor) => {
        if (editor.get(ACP_PROVIDER_ID as any)) {
          editor.remove(ACP_PROVIDER_ID as any)
        }
        editor.add({
          info: {
            id: ACP_PROVIDER_ID as any,
            name: "Antigravity (ACP)",
            activation: "enabled",
            package: "aisdk:antigravity-acp",
          } as any,
          models: buildModelEntries(bridge.getModels(), bridgeGeneration) as any,
        })
      })

      // Both sdk and language AISDK hooks are required when using "aisdk:antigravity-acp"
      yield* ctx.aisdk.hook(
        "sdk",
        (input) =>
          Effect.sync(() => {
            input.sdk = {
              languageModel: (id: string) => bridge.createLanguageModel(id),
            }
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* ctx.aisdk.hook(
        "language",
        (input) =>
          Effect.sync(() => {
            const id = String(input.model.modelID ?? input.model.id)
            input.language = bridge.createLanguageModel(id)
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      // Stage the host role, rendered instructions and live tools before the
      // SDK loses their provenance. Do not serialize the provider request.
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          const { sessionID, messages } = input
          if (input.model.providerID !== ACP_PROVIDER_ID) {
            bridge.steering.leave(sessionID, messages)
            sanitizeForNonAcpModel(messages)
            return
          }

          // Claim the request before the context read: an inbox commit can race
          // both that read and the subsequent handoff to LanguageModelV3.
          const { request, verify } = bridge.steering.begin(sessionID, messages)
          input.options ??= {}
          input.options.acpRequest = request
          input.options.acpDeliveredUserIds = []
          sanitizeForAcpModel(messages)
          {
            // Stage on this request; only its owned doStream may commit it.
            const system = input.system
            const get = ctx.agent?.get
            let snapshot: HarnessContext | null = null
            const resolve = (role?: string): HarnessContext => {
              const data = { agent: input.agent, tools: input.tools }
              try {
                return { ...data,
                  systemText: harnessPersona(input.agent, role, Array.isArray(system) ? system : [], ctx.location.directory) }
              } catch (error) {
                if (!(error instanceof GuidanceError)) throw error
                return { ...data, systemText: "", instructionError: error.message }
              }
            }
            if (typeof get === "function") {
              const lookup = Effect.suspend(() => {
                try {
                  return get.call(ctx.agent, { agentID: input.agent })
                } catch (err) {
                  return Effect.fail(err)
                }
              })
              const reply = yield* lookup.pipe(
                Effect.map((value) => ({ ok: true as const, value })),
                Effect.catchCause(() => Effect.succeed({ ok: false as const })),
              )
              const data = reply.ok && reply.value && typeof reply.value === "object"
                ? (reply.value as { data?: unknown }).data : undefined
              const info = data && typeof data === "object"
                ? data as { id?: unknown; system?: unknown } : undefined
              if (info?.id === input.agent &&
                  (info.system === undefined || typeof info.system === "string")) {
                snapshot = resolve(info.system)
              }
            } else {
              // Older SDK hosts may omit agent.get; keep persona fallback.
              snapshot = resolve()
            }
            bridge.steering.stageHarnessContext(sessionID, request, snapshot)
          }
          input.system = []

          const raw = verify
            ? yield* Effect.suspend(() => ctx.session.context({ sessionID })).pipe(
                Effect.catchCause(() => Effect.succeed(undefined)),
              )
            : []
          input.options.acpDeliveredUserIds = bridge.steering.project(sessionID, request, messages, raw)
        }),
      )

      // Side requests have no live relay. Retain their system text and
      // visible transcript; historical calls are evidence, not dispatches.
      const auxiliaryInput = (input: SessionRequest | SessionContext) =>
        Effect.gen(function* () {
          if (input.model.providerID !== ACP_PROVIDER_ID) return sanitizeForNonAcpModel(input.messages)
          input.options ??= {}
          if ("agent" in input && typeof input.agent === "string") {
            const get = ctx.agent?.get
            const info = typeof get === "function" ? yield* Effect.suspend(() =>
              get.call(ctx.agent, { agentID: input.agent })).pipe(
                Effect.map(response => response.data),
                Effect.catchCause(() => Effect.succeed(undefined)),
              ) : undefined
            if (typeof get === "function" && (!info || info.id !== input.agent ||
                (info.system !== undefined && typeof info.system !== "string"))) input.options.acpAuxiliaryInvalid = true
            try {
              const body = input.options.acpAuxiliaryInvalid === true ? "" :
                harnessPersona(input.agent, info?.system, input.system ?? [], ctx.location.directory)
              input.system = body ? [{ type: "text", text: body }] : []
            } catch (error) {
              if (!(error instanceof GuidanceError)) throw error
              input.options.acpAuxiliaryInvalid = true
              input.system = []
            }
          } else {
            input.system = (input.system ?? []).flatMap(p => typeof p?.text === "string" ? [{ type: "text" as const, text: p.text }] : [])
          }
          if ("tools" in input) input.tools = {}
          sanitizeForAcpModel(input.messages)
          input.messages = input.messages.flatMap((m): SessionRequest["messages"] => {
            if (m.role === "system") {
              return [{ role: "user", content: [{ type: "text", text: systemUpdate(m.content) }] }]
            }
            const evidence = toolEvidence(m)
            const content: Array<Extract<SessionRequest["messages"][number], { role: "user" }>["content"][number]> = []
            for (const part of m.content) {
              if (part.type === "text") content.push({ type: "text", text: part.text })
              if (part.type === "tool-call" || part.type === "tool-result") content.push({ type: "text", text: evidence.shift()! })
              if (part.type === "media") content.push(part)
            }
            return content.length ? [{ role: m.role === "user" ? "user" : "assistant", id: m.id, content }] : []
          })
        })
      yield* ctx.session.hook("compaction", auxiliaryInput)
      yield* ctx.session.hook("generate", auxiliaryInput)
      yield* ctx.session.hook("title", auxiliaryInput)

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-agent"] = input.agent
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      const registration = yield* (ctx.rpc?.register?.(AcpRpc, {
        getState: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.sync(() => bridge.getState(sessionID))
        },
        setMode: (input) => {
          const { sessionID, mode } = input as {
            sessionID: string
            mode: "auto" | "accept-edits" | "default" | "plan"
          }
          return Effect.promise(() => bridge.setMode(sessionID, mode))
        },
        resetSession: (input, context) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.tryPromise({
            try: () => bridge.resetIdleSession(sessionID),
            catch: () => context.error(
              "unavailable",
              "ACP reset unavailable. Wait for the turn to finish or stop it first.",
              {},
            ),
          })
        },
        warmSession: (input) => {
          const { sessionID } = input as { sessionID?: string }
          return Effect.sync(() => bridge.getState(sessionID ?? ""))
        },
        reloadModels: () =>
          Effect.gen(function* () {
            const { models } = yield* Effect.promise(() => bridge.refreshModels({ force: true }))
            yield* ctx.provider.reload()
            return { modelCount: models.length }
          }).pipe(Effect.orDie),
      }) ?? Effect.succeed(undefined))

      if (typeof registration?.events?.emit === "function") {
        const lifetime = new AbortController()
        notify = (sessionID) => {
          // Status is best effort: a disconnected subscriber must never affect a turn.
          Effect.runFork(
            Effect.suspend(() => registration.events.emit("stateChanged", { sessionID })).pipe(Effect.ignoreCause),
            { signal: lifetime.signal },
          )
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => {
          notify = undefined
          lifetime.abort()
        }))
      }

      if (cacheStatus.stale) {
        yield* Effect.forkScoped(
          Effect.promise(() => bridge.refreshModelsInBackground()).pipe(
            Effect.catch(() => Effect.void),
          ),
        )
      }

      // `prompt` is an editable draft. Only the committed inbox can authorize
      // a yield. Keep consuming admissions while a previous cancel settles.
      const yieldToUser = (sessionID: string) => bridge.handleAcceptedSteer(sessionID)
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.inbox.enqueued", "session.inbox.delivery.changed",
              "session.inbox.delivered", "session.inbox.cancelled",
              "session.tool.called", "session.execution.succeeded",
              "session.execution.interrupted", "session.execution.failed", "session.deleted",
            ],
          })
          .pipe(
            Stream.runForEach((evt) => Effect.sync(() => {
              const sid = evt?.data?.sessionID
              if (typeof sid !== "string" || !sid.trim()) return
              if (evt.type !== "session.deleted" && evt.type !== "session.execution.failed" &&
                  evt.type !== "session.execution.interrupted") {
                if (evt.durable?.aggregateID !== sid || !Number.isSafeInteger(evt.durable.seq)) return
                if (evt.type === "session.tool.called" || evt.type === "session.execution.succeeded") {
                  bridge.handleHostToolEvent(
                    sid, evt.type, evt.durable.seq,
                    evt.type === "session.tool.called" ? evt.data.id : undefined,
                  )
                  return
                }
                bridge.steering.observe(evt.type, evt.data, evt.durable.seq, bridge.hasActiveTurn(sid), yieldToUser)
                return
              }
              if (evt.durable?.aggregateID !== undefined && evt.durable.aggregateID !== sid) return
              if (evt.type === "session.execution.interrupted" && evt.data.reason === "superseded") return
              if (evt.type === "session.deleted") bridge.steering.clear(sid)
              else bridge.steering.invalidate(sid)
              if (!bridge.hasSession(sid)) return
              const cleanup = evt.type === "session.deleted"
                ? bridge.deleteSession(sid)
                : bridge.handleInterrupt(sid, evt.type === "session.execution.interrupted"
                    ? "Interrupted by user"
                    : "Session execution failed")
              void cleanup.catch(() => {})
            })),
            Effect.catch(() => Effect.void),
          ),
      )

      yield* Effect.logInfo("Antigravity ACP plugin loaded", {
        directory: ctx.location.directory,
        models: bridge.getModels().length,
      })
    }).pipe(Effect.orDie),
})
