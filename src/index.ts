import { Plugin } from "@opencode/plugin/effect"
import { Media } from "@opencode/ai/effect"
import type { SessionContext, SessionRequest, SessionRequestMessage } from "@opencode/plugin/effect/session"
import { Effect, Schema, Stream } from "effect"
import type { AcpDiscoveredModel } from "./acp-client.js"
import {
  ACP_PROVIDER_ID,
  confirmedHostedTools,
  isLocalStatusPart,
  needsHostedToolLookup,
  sanitizeForAcpModel,
  sanitizeForNonAcpModel,
  type AuxiliaryKind,
} from "./history-sanitizer.js"
import { GuidanceError, harnessPersona, systemUpdate } from "./harness-persona.js"
import { AcpRpc } from "./rpc.js"
import type { HarnessContext } from "./steering.js"
import { SessionBridgeManager } from "./session-bridge.js"
import { HOST_WINDOW, toolEvidence } from "./history-sync.js"

const isAbortedError = Schema.is(Schema.Struct({ error: Schema.Struct({ type: Schema.Literal("aborted") }) }))
type ToolResult = Extract<SessionRequestMessage["content"][number], { type: "tool-result" }>
type AuxiliaryContent = Array<Extract<SessionRequestMessage, { role: "user" }>["content"][number] | ToolResult>

function auxiliaryLocalStatus(value: object) {
  // Core 2.6 uses native where older hosts used providerMetadata.
  return isLocalStatusPart(value) || ("native" in value && isLocalStatusPart({ providerMetadata: value.native }))
}

function visibleAuxiliaryRow<T extends SessionRequestMessage>(row: T): T {
  return { ...row, content: row.content.filter(part => !auxiliaryLocalStatus(part)) }
}

function auxiliaryFiles(part: ToolResult, content: AuxiliaryContent) {
  if (part.result.type !== "content") return
  const files = []
  for (const file of part.result.value) {
    if (file.type !== "file" || !file.mime || !file.uri) continue
    // As in Core's Media.fromToolFile, the declared MIME wins. Only
    // inline payloads cross this boundary; never materialize a URL.
    const data = Media.parseDataUrl(file.uri)?.source
    const base64 = data?.type === "base64" ? data.data : file.uri
    if (!/^[A-Za-z0-9+/_\s-]+={0,2}$/.test(base64.trim())) continue
    files.push({ ...file, uri: `data:${file.mime};base64,${base64}` })
  }
  // Core checks `instanceof` against its own Media.Asset class, not the
  // plugin's copy. Its assistant tool-result path lowers inline files in
  // place, without creating an extra user turn or replaying a tool call.
  if (files.length) content.push({ type: "tool-result", id: part.id, name: part.name,
    result: { type: "content", value: files } })
}

function flagToolError(part: ToolResult): ToolResult {
  if (part.result.type !== "error") return part
  const flags = {
    ...part.providerMetadata?.[ACP_PROVIDER_ID],
    toolError: true,
    toolAborted: isAbortedError(part.result.value),
  }
  return { ...part, providerMetadata: { ...part.providerMetadata, [ACP_PROVIDER_ID]: flags } }
}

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
    // bridge. The SDK hook ignores the marker itself.
    settings: { antigravityBridgeGeneration: bridgeGeneration },
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
    },
    variants: m.variants.map((v) => ({ id: v.id })),
    time: { released: 0 },
    cost: [],
    status: m.hidden ? "deprecated" : "active",
    enabled: true,
    limit: {
      // Core applies explicit per-model config after external plugins.
      ...(m.contextWindow && Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0
        ? { context: m.contextWindow } : HOST_WINDOW),
      output: 0,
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

      // Replaying an ACP prompt can repeat tool effects, even on a transient error.
      yield* ctx.session.hook(
        "retry",
        (event) => Effect.sync(() => { event.decision = { retry: false } }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      yield* (ctx.tool?.hook?.("execute.after", (event) => Effect.sync(() => {
        if (event.tool !== "question" || event.status !== "completed") return
        const answers = (event.result.output as any)?.answers ?? (event.result.metadata as any)?.answers
        if (Array.isArray(answers) && answers.every(row => Array.isArray(row) && row.every(a => typeof a === "string"))) {
          bridge.recordQuestionToolAnswers(event.sessionID, event.id, answers)
        }
      })) ?? Effect.void)

      const sanitizeOtherProvider = ({ sessionID, messages }: SessionRequest) =>
        Effect.gen(function* () {
          const confirmed = sessionID && needsHostedToolLookup(messages)
            ? yield* Effect.suspend(() => ctx.session.context({ sessionID })).pipe(
                Effect.map(rows => confirmedHostedTools(messages, rows)),
                Effect.catchCause(() => Effect.succeed(undefined)),
              )
            : undefined
          sanitizeForNonAcpModel(messages, confirmed)
        })

      // Stage the host role, rendered instructions and live tools before the
      // SDK loses their provenance. Do not serialize the provider request.
      yield* ctx.session.hook("context", (input) =>
        Effect.gen(function* () {
          const { sessionID, messages } = input
          if (input.model.providerID !== ACP_PROVIDER_ID) {
            bridge.steering.leave(sessionID, messages)
            return yield* sanitizeOtherProvider(input)
          }

          // Remove effort-only rows before looking for the last assistant
          // boundary. Preserve tool errors before SDK lowering flattens them.
          sanitizeForAcpModel(messages)
          for (const [i, row] of messages.entries()) {
            if (row.role === "tool") messages[i] = { ...row, content: row.content.map(flagToolError) }
            if (row.role === "assistant") messages[i] = {
              ...row, content: row.content.map(part => part.type === "tool-result" ? flagToolError(part) : part),
            }
          }
          const { request, verify } = bridge.steering.begin(sessionID, messages)
          input.options ??= {}
          input.options.acpRequest = request
          input.options.acpDeliveredUserIds = []
          {
            // Stage on this request; only its owned doStream may commit it.
            const get = ctx.agent?.get
            let snapshot: HarnessContext | null = null
            const resolve = (role?: string): HarnessContext => {
              const data = { agent: input.agent, tools: input.tools }
              try {
                return { ...data,
                  systemText: harnessPersona(role, input.system ?? [], ctx.location.directory) }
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
      const auxiliaryInput = (input: SessionRequest | SessionContext, kind: AuxiliaryKind) =>
        Effect.gen(function* () {
          if (input.model.providerID !== ACP_PROVIDER_ID) return yield* sanitizeOtherProvider(input)
          const compaction = kind === "compaction"
          const auxAgent = "agent" in input && typeof input.agent === "string" ? input.agent : undefined
          const preHistory = kind !== "title"
            ? bridge.snapshotAuxiliaryHistory(kind, input.messages.filter(m => !auxiliaryLocalStatus(m)).map(visibleAuxiliaryRow))
            : undefined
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
                harnessPersona(info?.system, input.system ?? [], ctx.location.directory)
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
          // Remove local markers before sanitization can merge neighboring text.
          input.messages = input.messages.filter(m => !auxiliaryLocalStatus(m)).map(visibleAuxiliaryRow)
          sanitizeForAcpModel(input.messages)
          input.messages = input.messages.flatMap((m): SessionRequest["messages"] => {
            const evidence = toolEvidence(m)
            const content: AuxiliaryContent = []
            if (m.role === "system") content.push({ type: "text", text: systemUpdate(m.content) })
            else for (const part of m.content) {
              if (part.type === "text") content.push({ type: "text", text: part.text })
              if (part.type === "tool-call" || part.type === "tool-result") {
                // Preserve the original role on the flattened evidence.
                const marker = { [ACP_PROVIDER_ID]: { auxiliaryTool: true } }
                content.push({ type: "text", text: evidence.shift()!,
                  ...(m.role === "tool" && { providerMetadata: marker, native: marker }) })
                if (part.type === "tool-result") auxiliaryFiles(part, content)
              }
              if (part.type === "media") content.push(part)
            }
            if (!content.length) return []
            const role = m.role === "system" || m.role === "user" ? "user" : "assistant"
            // Only history is present here. Core appends its request and
            // optional reminder later, with no role change between them.
            if (compaction && role === "user") {
              if (content.every(p => p.type === "text")) {
                const body = content.map(p => p.text).join("\n")
                if (!body.trim()) return []
                return [{ role, id: m.id, content: [{ type: "text", text: `<user>\n${body}\n</user>` }] }]
              }
              content.unshift({ type: "text", text: "<user>\n" })
              content.push({ type: "text", text: "\n</user>" })
            }
            return role === "assistant"
              ? [{ role, id: m.id, content }]
              : [{ role, id: m.id, content: content.filter(p => p.type !== "tool-result") }]
          })
          if (kind !== "title" && input.options.acpAuxiliaryInvalid !== true) {
            input.options.acpAuxFork = preHistory
              ? (bridge.stageAuxiliaryFork(kind, auxAgent, preHistory, input.messages) ?? -1)
              : -1
          }
        })
      yield* ctx.session.hook("compaction", input => auxiliaryInput(input, "compaction"))
      yield* ctx.session.hook("generate", input => auxiliaryInput(input, "generate"))
      yield* ctx.session.hook("title", input => auxiliaryInput(input, "title"))

      // Pass exact sessionID, request kind, and selected variant into LanguageModelV3.doStream via headers
      yield* ctx.session.hook(
        "model.request",
        (input) =>
          Effect.sync(() => {
            input.headers["x-opencode-session-id"] = input.sessionID
            input.headers["x-opencode-request-kind"] = input.kind
            input.headers["x-opencode-variant"] = input.model.variant ?? ""
          }),
        { providerID: ACP_PROVIDER_ID as any },
      )

      const registration = yield* (ctx.rpc?.register?.(AcpRpc, {
        getState: (input) => {
          const { sessionID } = input as { sessionID: string }
          return Effect.sync(() => bridge.getState(sessionID))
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
        reloadModels: () =>
          Effect.gen(function* () {
            const { models, refreshed } = yield* Effect.promise(() => bridge.refreshModels({ force: true }))
            yield* ctx.provider.reload()
            const modelCount = models.filter((m) => !m.hidden).length
            return { modelCount, refreshed }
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

      // Inbox admission is not a turn boundary. Core delivers new rows in
      // the next context alongside tool results or after the answer ends.
      yield* Effect.forkScoped(
        ctx.event
          .subscribe({
            types: [
              "session.renamed",
              "session.tool.called", "session.execution.succeeded",
              "session.execution.interrupted", "session.execution.failed", "session.deleted",
            ],
          })
          .pipe(
            Stream.runForEach((evt) => Effect.sync(() => {
              const sid = evt?.data?.sessionID
              if (typeof sid !== "string" || !sid.trim()) return
              if (evt.durable?.aggregateID !== undefined && evt.durable.aggregateID !== sid) return
              if (evt.type === "session.renamed") return bridge.handleSessionRenamed(sid)
              if (evt.type === "session.deleted") {
                void bridge.deleteSession(sid).catch(() => {})
                return
              }
              if (evt.type === "session.tool.called" || evt.type === "session.execution.succeeded") {
                if (evt.durable?.aggregateID !== sid || !Number.isSafeInteger(evt.durable.seq)) return
                bridge.handleHostToolEvent(
                  sid, evt.type, evt.durable.seq,
                  evt.type === "session.tool.called" ? evt.data.id : undefined,
                )
                return
              }
              if (evt.type === "session.execution.interrupted" && evt.data.reason === "superseded") return
              bridge.steering.invalidate(sid)
              if (!bridge.hasSession(sid)) return
              void bridge.handleInterrupt(sid, evt.type === "session.execution.interrupted"
                ? "Interrupted by user" : "Session execution failed").catch(() => {})
            })),
            Effect.catch(() => Effect.void),
          ),
      )

    }).pipe(Effect.orDie),
})
