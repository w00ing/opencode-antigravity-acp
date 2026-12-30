import { APICallError } from "@ai-sdk/provider"
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import type { SessionRequestMessage } from "@opencode/plugin/effect/session"
import { createHash, randomUUID } from "node:crypto"
import { DateTime, Effect } from "effect"
import {
  AcpProcess,
  AcpStartupBudget,
  AcpProtocolError,
  AcpTransportClosedError,
  AgyNotFoundError,
  resolveAcpAccountScope,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  isMeaningfulFirstResponseUpdate,
  isStructuredQuotaError,
  resolveAcpModelTarget,
  type AcpDiscoveredModel,
  type AcpContentBlock,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpMcpServerHttp,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import { AcpSessionConfig, findConfigOption } from "./acp-config.js"
import { AuxiliaryRequests, type AuxiliaryForkPlan } from "./auxiliary.js"
import {
  createNotifyAttemptTracker, detectMobileNotificationPrompt, isNotifyDiagEnabled,
  type NotifyDiagOptions, type NotifyForkFallbackReason, type NotifyStageMismatchReason,
} from "./notify-diag.js"
import { createSteerBatchTracker, isSteerDiagEnabled, type SteerItemTracker } from "./steer-diag.js"
import { logNativeTool } from "./debug-tools-log.js"
import {
  ACP_PROVIDER_ID,
  AUXILIARY_MESSAGE_BYTES,
  auxiliaryRequestBlocks,
  auxiliarySystem,
  buildThinAcpPromptBlocks,
  primaryHistoryMessages,
  splitAutomaticCheckpoint,
  extractToolResultsFromPrompt,
  toolAttachment,
  missingMedia,
  hasUnseenNonAcpAssistantHistory,
  isLocalStatusMessage,
  sanitizeForAcpModel,
  type AuxiliaryKind,
} from "./history-sanitizer.js"
import { HARNESS_PROFILE_ID, verifyHarnessProfile, harnessProfileId } from "./harness-profile.js"
import { GuidanceError, instructionTransportError, systemUpdate } from "./harness-persona.js"
import {
  McpRelayServer,
  mcpSchemaSafe,
  normalizeMcpInputSchema,
  type McpCallToolResult,
  type McpToolDescriptor,
} from "./mcp-relay.js"
import { Steering } from "./steering.js"
import {
  auxiliaryPromptHistoryMatch, buildAuxiliaryHistory, loweredRowFingerprint, matchAuxiliaryHistory, projectedRowFingerprint,
  decision, historyBlocks, replyCheckpoint, snapshot, validMessageID, restoreRecord,
  type AuxiliaryForkMatch, type AuxiliaryHistoryGroup, type Frame, type RecordState,
} from "./history-sync.js"
import {
  elicitationToQuestions,
  parseQuestionToolAnswers,
  type OpenCodeQuestion,
} from "./question-bridge.js"

/** OpenCode's built-in tool that asks the user questions. */
const OPENCODE_QUESTION_TOOL = "question"
const TRANSPORT_LOST = "The connection to Antigravity ACP closed. Please send your message again."
const DELIVERY_UNAVAILABLE = "Could not verify the new message for Antigravity ACP. Please resend it."
const STEER_UNCONFIRMED = "Antigravity ACP could not confirm delivery of your follow-up. Check the result before resending."
const INCOMPLETE = "Antigravity ACP could not complete the turn. Check the result before resending."
const STOP_REASONS = new Set(["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"])
type Delivery = NonNullable<ReturnType<Steering["delivery"]>>

type AcpMode = "auto" | "accept-edits" | "default" | "plan"

class AcpPreflightError extends Error {}

const TOOL_UNAVAILABLE = "This OpenCode tool is not available for the current step."
const HARNESS_ANOMALY = "Antigravity harness: unexpected or unverified tool activity. Native tool permissions are blocked."
type HarnessDenial = "relay_unlisted" | "relay_stale" | "observation_missing" | "observation_spent" |
  "wrapper_mismatch" | "invalid_observation" | "invalid_permission" | "tool_unavailable" | "invalid_form"
const HARNESS_CONTEXT_FAILED = "Could not verify the OpenCode agent for this request. Your prompt was not sent."
const PROJECT_CHANGED = "The OpenCode project changed during this step. Please send your message again."
const OC_PREFIX = "mcp_oc_"

const SELECTION_DIAGNOSTICS = [
  "ACP thought level is not available for this model.",
  "ACP model is not available for this session.",
  "ACP session does not advertise a selectable thought level option.",
  "ACP mode is not available for this session.",
] as const

function selectionFailure(err: unknown, stage: "Mode" | "Model"): AcpPreflightError {
  // Return only a fixed local diagnostic, never the error or RPC details.
  const diagnostic = err instanceof Error && !("acpCode" in err) && !("acpData" in err)
    ? SELECTION_DIAGNOSTICS.find(message => message === err.message)
    : undefined
  const reason = diagnostic ?? `${stage} selection request failed. Check your model or mode settings.`
  return new AcpPreflightError(`${reason} Your prompt was not sent.`)
}

const MODE_FAILED = "Antigravity ACP could not verify the default approval mode. Your prompt was not sent."

function clearModeFailure(s: BridgeSession): void {
  s.modeChangeFailed = undefined
  s.reportedMode = undefined
  if (s.lastError === MODE_FAILED) s.lastError = null
}

function confirmMode(s: BridgeSession, config: AcpSessionConfig, requested: AcpMode, applied = requested): void {
  // Ask/default is the conservative fallback when Auto is unavailable.
  if (requested !== applied && !(requested === "auto" && applied === "default")) {
    throw new AcpPreflightError(MODE_FAILED)
  }
  try {
    config.assertMode(applied)
  } catch {
    // A disagreement must not make the UI claim Ask while the agent is
    // actually in Auto. These are local assertions only, never mutations.
    s.modeChangeFailed = requested
    s.reportedMode = (["auto", "default", "plan", "accept-edits"] as const).find(candidate => {
      if (candidate === applied) return false
      try { config.assertMode(candidate); return true } catch { return false }
    })
    throw new AcpPreflightError(MODE_FAILED)
  }
}

function elapsed(since: number): number {
  return Math.max(0, Math.round(performance.now() - since))
}

function nonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function validStop(reason: unknown): reason is string {
  return typeof reason === "string" && STOP_REASONS.has(reason)
}

function isConfigUpdate(update: AcpSessionUpdate): boolean {
  return update.sessionUpdate === "config_option_update" || update.sessionUpdate === "current_mode_update"
}

function applyConfigUpdate(config: AcpSessionConfig, update: AcpSessionUpdate): boolean {
  return update.sessionUpdate === "current_mode_update"
    ? config.updateMode(update.currentModeId)
    : config.update(update.configOptions)
}

class PluginDisposedError extends Error {
  constructor() {
    super("Antigravity ACP plugin instance was disposed")
    this.name = "PluginDisposedError"
  }
}

/** An explicit reset invalidated a start. Only its foreground owner may retry. */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a reset")
    this.name = "StaleAcpStartError"
  }
}

/** A newer prompt superseded this setup before its turn was dispatched. */
class SetupSupersededError extends Error {
  constructor() {
    super("Superseded by new prompt")
    this.name = "SetupSupersededError"
  }
}

interface SessionContextSnapshot {
  readonly systemText: string
  readonly agent: string
  readonly toolSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
  readonly unavailableSchemas?: readonly string[]
}

interface AuxiliaryHistorySnapshot {
  readonly groups: readonly AuxiliaryHistoryGroup[]
}

interface StagedAuxFork {
  readonly kind: "generate" | "compaction"
  readonly agent: string
  readonly groups: readonly AuxiliaryHistoryGroup[]
  readonly rowFingerprints: readonly string[]
}

interface SessionPublicState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly starting: boolean
  readonly acpSessionId: string | null
  readonly connected: boolean
  readonly busy: boolean
  readonly phase: "preparing" | "waiting" | "started" | null
  readonly waitMs: number | null
  readonly firstUpdateMs: number | null
  readonly contextUsed?: number
  readonly contextSize?: number
  readonly modelCount: number
  readonly relayedToolCount: number
  readonly lastError: string | null
}

interface PendingMcpCall {
  readonly toolCallId: string
  readonly mcpName: string
  readonly openCodeToolName: string
  readonly args: unknown
  readonly contract?: string
  emittedToOpenCode: boolean
  resolved: boolean
  readonly resolve: (res: McpCallToolResult) => void
  abortCleanup?: () => void
  readonly userQuestion?: boolean
  readonly elicitationId?: string
}

interface HarnessCatalog {
  readonly signature: string
  readonly names: ReadonlyMap<string, string>
  readonly contracts: ReadonlyMap<string, string>
  readonly descriptors: McpToolDescriptor[]
}

interface HarnessProvision {
  readonly proc: AcpProcess
  readonly requestIds: Set<string | number>
  readonly agent: string
  catalog: HarnessCatalog
  offered?: HarnessCatalog
  notified?: boolean
  listed: boolean
  stale?: boolean
}

interface HarnessTurn {
  readonly provision: HarnessProvision
  available: (name: string) => boolean
  // Null tombstones prevent a conflicting or malformed ID from reviving.
  readonly observations: Map<string, { name: string; used: boolean; terminal: boolean } | null>
  readonly called: Map<string, number>
  warned?: boolean
}

interface ActiveTurn {
  /** A reader exists during replay, but no live prompt or tool owner yet. */
  stopReplay?: (error: Error) => void
  history?: { state: RecordState; output: string; messageId?: string; settled: boolean; wasInterrupted?: boolean }
  /** The first RPC owns this receipt across all parked steps and steers. */
  readonly dispatch: {
    readonly profile: string
    readonly project: string
    readonly guidance: Readonly<GuidanceReceipt>
  }
  originalStop?: AcpPromptResult["stopReason"]
  readonly harness: HarnessTurn
  usageMetadata?: LanguageModelV3Usage["raw"]
  readonly proc: AcpProcess
  readonly acpSessionId: string
  readonly generation: number
  readonly primary?: boolean
  /** Visible output in this host step (a reasoning block alone does not count). */
  visible?: boolean
  writingSteers?: boolean
  /** Owns the completed host batch until its HTTP callers have been released. */
  heldStep?: {
    readonly done: Promise<boolean>
    finish(outcome: "resume" | "halt" | "discard"): void
    fail?(stop: () => void): void
  }
  hasFollowUp?: boolean
  /** A rejected update remains OpenCode history, not an acknowledged ACP prefix. */
  unconfirmedBackground?: boolean
  /** Only an accepted stop transfers from the RPC callbacks to the turn. */
  steerDiagItem?: SteerItemTracker
  /** A later dispatch alone cannot prove this cancellation was superseded. */
  provisionalCancellation?: SteerItemTracker
  readonly modelID: string
  dispatchedAt?: number
  cancelled?: boolean
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  flushTimer?: ReturnType<typeof setImmediate>
  promptSettled: boolean
  abortedOnApiError?: boolean
  /** Report each typed request failure once. */
  requestFailure?: "quota" | "permission"
  promptResult?: AcpPromptResult
  promptError?: Error
}

/** One barrier covers the main prompt and all overlapping steering RPCs and writes. */
interface PromptOwner {
  readonly turn: ActiveTurn
  harnessStep?: object
  readonly proc: AcpProcess
  readonly acpSessionId: string
  readonly generation: number
  readonly release: () => void
  pending: number
  pendingBackground: number
  dispatched: number
  lastValidReply: number
  /** An ordinary dispatch claims the stop immediately; an overlapping
   * background update claims it only on a valid reply (including cancellation). */
  stopCandidate: { dispatch: number; result?: AcpPromptResult }
  cancelTimer?: ReturnType<typeof setTimeout>
}

interface SteerWrite {
  readonly write: Promise<void>
  readonly missingReceipt: boolean
  readonly syncThrow: boolean
  readonly tracker?: SteerItemTracker
  readonly background?: "overlap" | "standalone"
  confirmed: boolean
}

interface BridgeSession {
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  /** Identity of the installed process and any retained in-memory resume ID. */
  profile?: string
  guidance?: GuidanceReceipt
  /** Only a never-dispatched session/new can be replaced for free. */
  pristine?: boolean
  acpSessionId?: string
  /** Resume-only ID after retiring a wedged cancellation, never a live binding. */
  cancelledResumeId?: string
  proc?: AcpProcess
  /** Opaque identity for one MCP provisioning, not a credential. */
  relayOwner?: { readonly provision: HarnessProvision }
  hostToolSeq?: number
  config?: AcpSessionConfig
  lastDispatchedModel?: string
  firstUpdateMs?: number
  lastModelId?: string
  /** Valid only while lastModelId is set; v1 effort variants can share an ID. */
  lastThoughtLevel?: string
  /** Non-rejecting barrier for an in-flight model/config mutation RPC on `proc`. */
  pendingModelChange?: Promise<void>
  lastModeApplied?: AcpMode
  /** Do not dispatch if the agent has changed its advertised approval mode. */
  modeChangeFailed?: AcpMode
  reportedMode?: AcpMode
  lastError: string | null
  lastTitleSent?: string
  /** A title lookup/update is running: later suggestions are dropped so they cannot race it. */
  titleUpdating?: AbortController
  questionAnswers?: Map<string, string[][]>
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  /** Primary readers queued by the host before the previous step closes. */
  boundaryWaiters?: Set<() => void>
  /**
   * Terminal outputs of turns whose tool-calls finish already closed their
   * stream, retained for their matching late tool-result continuation.
   */
  detachedStops?: Array<{ readonly callIds: Set<string>; readonly parts: LanguageModelV3StreamPart[] }>
  /** Unblock foreground setup even if it is waiting on storage, not an RPC. */
  stopSetup?: (error: Error, proc?: AcpProcess) => void
  startLock?: Promise<void>
  /** Publication may still be rolling back after its reader is gone. */
  replayPublication?: Promise<void>
  /** Only this process can interrupt setup before ensureAcpSession returns. */
  startProc?: AcpProcess
  /** session/new can notify before its reply reaction tells us the new ID. */
  setupUpdates?: {
    generation: number
    resumeId?: string
    latest: Map<string, Map<string, AcpSessionUpdate>>
  }
  /** Bumped by resetSession to invalidate in-flight ensureAcpSession starts. */
  startGeneration: number
  /**
   * Settles when the latest resetSession cleanup (including runStorageRemove)
   * finishes. Joiners and stale-start retries await it before reading storage
   * or spawning, so a replacement session never resumes a half-torn-down id.
   */
  resetLock?: Promise<void>
  verifyReset?: "known" | "stored"
  /** Armed at fresh install, consumed only after the first prompt succeeds. */
  pendingFreshHandoff?: boolean
  /** A provider handoff needs session/new, not destructive storage removal. */
  forceFreshStart?: true | "retired"
  /** A replacement is published only when foreground setup is ready. */
  deferredSessionId?: string
  /**
   * Shared non-rejecting barrier for this owner's replies and writes. A
   * replacement turn cannot dispatch on the same proc while they settle.
   */
  settlingPrompt?: Promise<void>
  /** The turn + proc that currently own `settlingPrompt` (for late API errors). */
  settlingOwner?: PromptOwner
  /** Keep the child alive until foreground setup hands it to the turn. */
  foregroundCount?: number
  lastContextUsed?: number
  occupancy?: { contextUsed: number; contextSize: number }
  sync?: RecordState
  /** Last provisioned or successfully re-listed catalog, not a pending offer. */
  acpToolsSignature?: string
}

const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
const HANDOFF_STORAGE_KEY_PREFIX = "antigravity-acp:handoff:"
const digest = (text: string) => createHash("sha256").update(text).digest("hex")

// Domain-separated from the legacy rendered-persona profile. Includes
// the verified template version and digest even for an empty persona.
function agentIdentity(agent: string): string {
  return digest(harnessProfileId(JSON.stringify(["agent", agent])))
}

// Persist only fingerprints, never the persona or host event contents.
interface GuidanceReceipt {
  agent: string
  baseline: string
  pending?: string
  /** Earliest safe fork boundary after a confirmed instruction update. */
  at?: number
  partial?: { kind: "baseline" | "catalog"; key: string; offset: number }
}

function isCurrentHarnessProfile(profile: string | undefined): profile is string {
  return typeof profile === "string" && (profile === HARNESS_PROFILE_ID ||
    (profile.startsWith(`${HARNESS_PROFILE_ID}:`) && /^[a-f0-9]{64}$/.test(profile.slice(HARNESS_PROFILE_ID.length + 1))))
}

function estimatedBlockBytes(blocks: readonly AcpContentBlock[]): number {
  return blocks.reduce((sum, block) => sum + (block.type === "text" ? Buffer.byteLength(block.text) : 8_000), 0)
}

interface GuidanceTarget {
  readonly profile: string
  readonly agent: string
  readonly baseline: string
  /** Present only for a verified primary with a nonempty escaped revision. */
  readonly updateBytes?: number
}

// Decide only launch/guidance compatibility. A compatible launch can still
// require a branch when Core rewinds history; a revision cannot cross a fork.
function decideGuidance(input: {
  readonly previous?: Pick<StoredBinding, "profile" | "guidance" | "project">
  readonly project: string
  readonly target: GuidanceTarget
  readonly prefix?: ReturnType<typeof decision>
}): "resume" | "update" | "fresh" {
  const { previous, project, target, prefix } = input
  if (!previous || (previous.project !== project && (previous.guidance || previous.project !== undefined))) return "fresh"
  const { profile, guidance } = previous
  // A pre-guidance binding proves only an exact rendered profile.
  if (!guidance) return profile === target.profile ? "resume" : "fresh"
  if (!isCurrentHarnessProfile(profile) || guidance.partial || guidance.agent !== target.agent) return "fresh"
  if (!guidance.pending && guidance.baseline === target.baseline) return "resume"
  // decision() returns a positive start only for a fully matched, settled,
  // uninterrupted prefix. Reassert even a reverted revision while pending.
  return prefix?.start && target.updateBytes !== undefined && target.updateBytes <= AUXILIARY_MESSAGE_BYTES
    ? "update" : "fresh"
}

interface StoredBinding {
  id: string
  sync?: RecordState
  profile?: string
  project?: string
  guidance?: GuidanceReceipt
  handoff: boolean
  legacyMarker?: boolean
}
function isDefaultSessionTitle(title: unknown, created: unknown): boolean {
  if (title === undefined) return true
  const ms = created instanceof Date ? created.getTime() :
    DateTime.isDateTime(created) ? DateTime.toEpochMillis(created) : created
  if (typeof ms !== "number" || !Number.isSafeInteger(ms) || !Number.isFinite(new Date(ms).getTime())) return false
  const iso = new Date(ms).toISOString()
  return title === `New session - ${iso}` || title === `Child session - ${iso}`
}

// A replacement needs evidence of a missing session (-32002), an unsupported fork (-32601),
// or the -32603 "Failed to read session"
// that `agy acp` 1.5.25 answers for a stored session it cannot read. Auth (-32000), quota, timeouts, process exits
// and other internal errors say nothing about the stored session and must not start a new conversation.
function mayFallBackToNewSession(err: unknown, fork = false): boolean {
  if (isPermissionError(err) || isQuotaError(err)) return false
  const e = err as { acpCode?: unknown; message?: unknown } | null | undefined
  if (e?.acpCode === -32002 || (fork && e?.acpCode === -32601)) return true
  // AcpProcess normalizes only recognized unreadable-session responses.
  return e?.acpCode === -32603 && e.message === "Failed to read session (ACP code -32603)"
}

/** A resume error that does not establish that the stored conversation is missing. */
class AcpResumeFailedError extends Error {}

class AcpRefreshFailedError extends Error {
  constructor() {
    super("Antigravity ACP could not refresh the Code Mode tools. Your prompt was not sent. Send a new message to continue.")
    this.name = "AcpRefreshFailedError"
  }
}

const IDLE_MS = 5 * 60_000

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 10_000

async function settlementTimedOut(settling: Promise<void>): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      settling.then(() => false, () => false),
      new Promise<true>((resolve) => {
        timer = setTimeout(() => resolve(true), SETTLING_PROMPT_TIMEOUT_MS)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

function isPermissionError(err: unknown): boolean {
  if ((err as { acpCode?: unknown } | null)?.acpCode === 403) return true
  const data = (err as { acpData?: unknown } | null | undefined)?.acpData
  if (!data || typeof data !== "object") return false
  const rec = data as { status?: unknown; code?: unknown }
  return rec.status === "PERMISSION_DENIED" || rec.code === 403
}

function isQuotaError(err: unknown): boolean {
  if ((err as { acpCode?: unknown } | null)?.acpCode === 429) return true
  if (isStructuredQuotaError(err)) return true
  const data = (err as { acpData?: unknown } | null | undefined)?.acpData
  if (!data || typeof data !== "object") return false
  return (data as { code?: unknown }).code === 429
}

function classifyRequestError(err: unknown): "permission" | "quota" | null {
  if (isPermissionError(err)) return "permission"
  if (isQuotaError(err)) return "quota"
  return null
}

function apiFailure(statusCode: 403 | 422 | 429 | 502 | 503, message: string, retryAfterMs?: number) {
  const code = statusCode === 429 ? "insufficient_quota" : statusCode === 403 ? "permission_denied" : undefined
  return new APICallError({
    message, url: "https://ai-sdk.local/antigravity/acp", requestBodyValues: {}, statusCode,
    responseHeaders: {
      "content-type": "application/json", "x-should-retry": "false",
      ...(retryAfterMs !== undefined && { "retry-after-ms": String(retryAfterMs) }),
    },
    responseBody: JSON.stringify({ error: { code, message } }),
    isRetryable: false,
  })
}

// Never reflect peer error text, relay headers or binary paths into history.
function requestFailure(err: unknown, fallback = INCOMPLETE, status: 422 | 502 | 503 = 502): APICallError {
  const kind = classifyRequestError(err)
  if (kind === "permission") return apiFailure(403, "Antigravity ACP permission denied. Check your account access.")
  if (kind === "quota") {
    const retry = (err as { acpData?: { retryAfterMs?: number } })?.acpData?.retryAfterMs
    return apiFailure(429, "Antigravity ACP quota exhausted.",
      typeof retry === "number" && Number.isSafeInteger(retry) && retry > 0 ? retry : undefined)
  }
  if (err instanceof AcpPreflightError || err instanceof GuidanceError) return apiFailure(422, err.message)
  if (err instanceof AcpProtocolError) return apiFailure(502, err.message)
  if (err instanceof AcpTransportClosedError) return apiFailure(502, TRANSPORT_LOST)
  if (err instanceof AcpResumeFailedError) return apiFailure(503, "Could not resume the Antigravity session. Please send your message again.")
  if (err instanceof AcpRefreshFailedError) return apiFailure(503, err.message)
  if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
    return apiFailure(503, "Antigravity CLI was not found. Install agy and check PATH or AGY_BIN.")
  }
  if ((err as { acpTimeout?: unknown })?.acpTimeout) return apiFailure(503, "The Antigravity ACP request timed out.")
  return apiFailure(status, fallback)
}

interface CatalogCache {
  models?: readonly AcpDiscoveredModel[]
  discovery?: Promise<readonly AcpDiscoveredModel[]>
  writing?: Promise<void>
}
const sharedCatalogs = new Map<string, CatalogCache>()

export function resetSharedCatalogForTests(): void {
  sharedCatalogs.clear()
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  const validMetadata = (m: AcpDiscoveredModel) =>
    (m.contextWindow === undefined || (Number.isSafeInteger(m.contextWindow) && m.contextWindow > 0)) &&
    (m.hidden === undefined || typeof m.hidden === "boolean")
  return raw.every(m => m && typeof m === "object" && !Array.isArray(m) &&
    nonBlank(m.id) && nonBlank(m.name) && nonBlank(m.defaultAcpModelId) &&
    (m.family === undefined || typeof m.family === "string") && validMetadata(m) &&
    Array.isArray(m.variants) && m.variants.every((v: any) => v && typeof v === "object" && !Array.isArray(v) &&
      nonBlank(v.id) && nonBlank(v.acpModelId) && (v.thoughtLevel === undefined || typeof v.thoughtLevel === "string") &&
      validMetadata(v)))
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants, m.contextWindow, !!m.hidden]))
}

function withEfforts(model: AcpDiscoveredModel, levels: readonly string[]): AcpDiscoveredModel {
  const variants = levels.map(id => {
    const combined = model.variants.find(v => v.acpModelId !== model.id && v.thoughtLevel === id)
    return combined ?? { id, acpModelId: model.id, thoughtLevel: id }
  })
  const defaultAcpModelId = variants.some(v => v.acpModelId === model.defaultAcpModelId)
    ? model.defaultAcpModelId : model.id
  return { ...model, variants, defaultAcpModelId }
}

function primaryUsage(s: BridgeSession, turn: ActiveTurn): LanguageModelV3Usage {
  return buildUsage(turn.promptResult?.usage, s.lastContextUsed, turn.usageMetadata)
}

function buildUsage(
  raw?: AcpPromptResult["usage"],
  activeContextUsed?: number,
  metadata?: LanguageModelV3Usage["raw"],
): LanguageModelV3Usage {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens)
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens)
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens)
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens)
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens)
  const rawCacheSum = (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens)
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  const last =
    typeof activeContextUsed === "number" &&
    Number.isFinite(activeContextUsed) &&
    activeContextUsed > 0
      ? activeContextUsed
      : undefined
  // For a single call, count cache separately only when the total confirms it.
  const inputTotal = rawInput !== undefined && derivedInputFromTotal === rawInput + rawCacheSum
    ? derivedInputFromTotal : rawInput ?? derivedInputFromTotal ?? last
  const outputTokens = {
    total: rawOutput,
    text: rawOutput !== undefined ? Math.max(0, rawOutput - (reasoning ?? 0)) : undefined,
    reasoning,
  }

  // agy sums repeated prefixes across internal calls. When the cache alone
  // exceeds reported input it must be separate, even without total or output.
  const minObservedInput =
    rawInput !== undefined && rawCacheSum > rawInput
      ? rawInput + rawCacheSum
      : Math.max(inputTotal ?? 0, rawCacheSum)
  // Updates may be incomplete. Compare input to the last measured window,
  // not the sum of samples or a total that includes the reply.
  const aggregateInput = Math.max(minObservedInput, derivedInputFromTotal ?? 0)
  if (last !== undefined && aggregateInput > last) {
    // The window includes the reply. Subtract it once only if it fits;
    // cumulative output must not erase Core's positive prompt anchor.
    const total = rawOutput !== undefined && rawOutput > 0 && rawOutput < last ? last - rawOutput : last
    return {
      raw: { ...metadata, acpContextUsed: last, acpAggregateInput: aggregateInput,
        acpAggregateCacheRead: rawCacheRead ?? 0, acpAggregateCacheWrite: rawCacheWrite ?? 0 },
      // Core sums the buckets, and ACP supplies no per-call cache split.
      inputTokens: { total, noCache: total, cacheRead: 0, cacheWrite: 0 },
      outputTokens,
    }
  }

  const cacheRead =
    rawCacheRead !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheRead, inputTotal)
      : rawCacheRead
  const cacheWrite =
    rawCacheWrite !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
      : rawCacheWrite
  const noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  return {
    ...(metadata ? { raw: metadata } : {}),
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens,
  }
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  const base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

function registeredName(name: string, input: unknown, used: Set<string>): string | undefined {
  if (!nonBlank(name) || !mcpSchemaSafe(input)) return
  return sanitizeMcpToolName(name, used)
}

function buildDescriptors(
  tools: Record<string, { readonly description: string; readonly input: any }>,
) {
  const used = new Set<string>()
  const mcpSafeToOriginal = new Map<string, string>()
  const mcpDescriptors: McpToolDescriptor[] = []
  const unavailableSchemas: string[] = []

  for (const [toolName, info] of Object.entries(tools)) {
    const safeName = registeredName(toolName, info.input, used)
    if (!safeName) {
      unavailableSchemas.push(toolName.replace(/[^a-zA-Z0-9_-]/g, "_") || "(unnamed)")
      continue
    }
    const inputSchema = normalizeMcpInputSchema(info.input)
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: info.description,
      inputSchema,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal, unavailableSchemas }
}

// The context hook runs before the host can disable tools on its final step.
// Never broaden the initial grant, but honor removals through the flush.
function stepTools(options: LanguageModelV3CallOptions): (name: string) => boolean {
  const initial = new Set(options.toolChoice?.type === "none" ? [] :
    options.tools?.filter(t => t.type === "function").map(t => t.name))
  return name => initial.has(name) && options.toolChoice?.type !== "none" &&
    options.tools?.some(t => t.type === "function" && t.name === name) === true
}

// Name sanitization allocates collision suffixes in insertion order. Include
// that mapping as well as schemas/descriptions in the registration identity.
function harnessSignature(tools: SessionContextSnapshot["tools"]): string {
  const used = new Set<string>()
  const entries: string[] = []
  for (const [name, info] of Object.entries(tools)) {
    const safe = registeredName(name, info.input, used)
    if (safe) entries.push(JSON.stringify([safe, name, info.description, info.input]))
  }
  return JSON.stringify(entries.sort())
}

function catalogFor(snap: SessionContextSnapshot | undefined, signature: string): HarnessCatalog {
  const names = new Map(snap?.mcpSafeToOriginal)
  const contracts = new Map<string, string>()
  for (const [name, original] of names) {
    const info = snap!.tools[original]
    contracts.set(name, JSON.stringify([original, info.description, info.input]))
  }
  return {
    signature, names, contracts,
    descriptors: structuredClone(snap?.mcpDescriptors ?? []).map(tool => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
  }
}

/** Desired registration for the current host snapshot. */
function acpToolsSignatureFor(s: BridgeSession): string {
  const snap = s.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.toolSignature}`
}

// A primary projection can append both tool media and real inbox users to
// the result batch. Never search past its assistant into earlier batches.
function latestToolStep(prompt: LanguageModelV3Prompt, primary: boolean): LanguageModelV3Prompt {
  let end = prompt.length
  if (primary) while (end && prompt[end - 1].role === "user") end--
  let start = end
  while (start && prompt[start - 1].role === "tool") start--
  const assistant = prompt[start - 1]
  if (assistant?.role === "assistant" && assistant.content.some((part) => part.type === "tool-result")) start--
  return prompt.slice(start, end)
}

function collectStep(step: LanguageModelV3Prompt, waiting: ReadonlySet<string>, delivery?: Delivery) {
  const results = extractToolResultsFromPrompt(step, waiting)
  let aborted = false
  // The context hook's matched IDs survive lossy SDK lowering. Direct SDK
  // callers may instead carry the same flags on the tool result itself.
  for (const row of step) {
    if (row.role !== "assistant" && row.role !== "tool") continue
    for (const part of row.content) {
      if (part.type !== "tool-result") continue
      const result = results.get(part.toolCallId)
      if (!result) continue
      const flags = !delivery ? part.providerOptions?.[ACP_PROVIDER_ID] : undefined
      result.isError ||= flags?.toolError === true || delivery?.toolErrorIds?.has(part.toolCallId) === true
      aborted ||= flags?.toolAborted === true || delivery?.toolAbortedIds?.has(part.toolCallId) === true
    }
  }
  return { results, aborted, missing: results.size !== waiting.size }
}

function hasImage(inputs: LanguageModelV3Prompt): boolean {
  return inputs.some(m => m.role === "user" &&
    m.content.some(p => p.type === "file" && toolAttachment(p.mediaType, p.data, p.filename).type === "image"))
}

function returnToolResults(turn: ActiveTurn, results: ReturnType<typeof extractToolResultsFromPrompt>, delivery?: Delivery) {
  for (const id of turn.dispatchedCallIds) {
    const call = turn.pendingMcpCalls.get(id)
    if (!call) continue
    turn.pendingMcpCalls.delete(id)
    try { call.abortCleanup?.() } catch {}
    call.abortCleanup = undefined
    if (call.resolved) continue
    call.resolved = true
    const result = results.get(id)! // Only complete batches enter this function.
    // The SDK can lower a typed host denial to text. Keep its verified ID.
    const isError = result.isError || (!!turn.primary && !delivery?.toolErrorIds)
    const files = delivery?.toolMedia?.get(id) ?? []
    const positions = delivery?.toolMediaPositions?.get(id)
    const content = result.blocks ? [...result.blocks] :
      files.length && result.text === "Media attached in the following user message." ? [] :
        [{ type: "text" as const, text: result.text }]
    for (const [i, file] of files.entries()) content.splice(positions?.[i] ?? content.length, 0, file)
    call.resolve({ content: content.map(block => block.type !== "text" &&
      delivery?.unverified ? missingMedia() : block), isError })
  }
  turn.dispatchedCallIds.clear()
}

function configurationReady(s: BridgeSession, target: ReturnType<typeof resolveAcpModelTarget>): boolean {
  return !!s.config && !s.startLock && !s.pendingModelChange && !s.modeChangeFailed &&
    s.lastModeApplied === s.mode && s.lastModelId === target.acpModelId && s.lastThoughtLevel === target.thoughtLevel
}

export class SessionBridgeManager {
  private preflight(cwd: string): void {
    try {
      verifyHarnessProfile(cwd)
    } catch (err) {
      throw new AcpPreflightError(err instanceof Error ? err.message : "Antigravity harness profile verification failed.")
    }
  }

  readonly mcpRelay: McpRelayServer
  readonly steering = new Steering()
  private sessions = new Map<string, BridgeSession>()
  private bindingWrites = new Map<string, Promise<void>>()
  private readonly catalogScope = resolveAcpAccountScope()
  private readonly catalogKey = `antigravity-acp:model-catalog:v2:${this.catalogScope}`
  private readonly cache: CatalogCache
  private catalog: readonly AcpDiscoveredModel[] = []
  private onStateChanged?: (sessionID: string) => void
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private readonly auxiliary = new AuxiliaryRequests(options => this.createProcFn(options), buildUsage, requestFailure)
  private readonly notifyDiagOptions?: NotifyDiagOptions
  private readonly sideRelays = new Map<string, {
    readonly owner: object
    readonly tools: readonly McpToolDescriptor[]
    readonly onRejectedCall: () => void
  }>()
  private readonly auxForkStages = new Map<number, StagedAuxFork>()
  private auxForkSeq = 0
  private disposed = false
  private activeProcs = new Set<AcpProcess>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  /** Idle retirement is time-based, not an eviction of active owners. */
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: {
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly notifyDiag?: NotifyDiagOptions
    },
  ) {
    this.onStateChanged = onStateChanged
    this.notifyDiagOptions = options?.notifyDiag
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? ((cwd) => discoverAcpModels(cwd))
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    this.cache = sharedCatalogs.get(this.catalogScope) ?? {}
    sharedCatalogs.set(this.catalogScope, this.cache)
    this.catalog = this.cache.models ?? []
    this.mcpRelay = new McpRelayServer({
      sessionOwner: (sessionID) => {
        const side = this.sideRelays.get(sessionID)
        if (side) return this.disposed ? undefined : side.owner
        const s = this.sessions.get(sessionID)
        // Session initialization itself needs tools/list before installation.
        const proc = s?.startProc ?? s?.proc
        if (!s || this.disposed || s.resetLock || !proc || proc.isClosed || !this.activeProcs.has(proc)) return
        return s.relayOwner
      },
      turnOwner: (sessionID) => {
        if (this.sideRelays.has(sessionID)) return undefined
        const s = this.sessions.get(sessionID)
        if (!s?.relayOwner || !this.liveTurn(s)) return
        return s.settlingOwner?.harnessStep
      },
      onRejectedToolCall: (sessionID, owner) => {
        const side = this.sideRelays.get(sessionID)
        if (side && side.owner === owner) side.onRejectedCall()
        const s = this.sessions.get(sessionID)
        if (s && s.relayOwner === owner) this.rejectReplayTool(s)
      },
      claimRequest: (sessionID, owner, id) => {
        if (this.sideRelays.has(sessionID)) return false
        const current = this.sessions.get(sessionID)?.relayOwner
        const ids = current?.provision.requestIds
        // Never evict claims while the provision's credential is valid.
        if (!ids || current !== owner || ids.has(id) || (typeof id !== "string" && !Number.isFinite(id))) return false
        ids.add(id)
        return true
      },
      getTools: (sessionID) => {
        const side = this.sideRelays.get(sessionID)
        // The relay types this as mutable but only reads and compares catalog identity.
        if (side) return side.tools as McpToolDescriptor[]
        const p = this.sessions.get(sessionID)?.relayOwner?.provision
        return p ? (p.offered ?? p.catalog).descriptors : []
      },
      catalogChanged: (sessionID) => {
        if (this.sideRelays.has(sessionID)) return false
        const p = this.sessions.get(sessionID)?.relayOwner?.provision
        if (!p?.offered || p.notified) return false
        p.notified = true
        return true
      },
      toolsListed: (sessionID, owner, tools) => {
        if (this.sideRelays.has(sessionID)) return
        const s = this.sessions.get(sessionID)
        const p = s?.relayOwner?.provision
        if (!s || !p || s.relayOwner !== owner ||
            p.proc !== (s.startProc ?? s.proc) || !this.activeProcs.has(p.proc) || p.proc.isClosed) return
        const next = p.offered ?? p.catalog
        if (tools.length !== next.names.size || JSON.stringify(tools) !== JSON.stringify(next.descriptors)) return
        p.listed = true
        p.stale = false
        if (p.offered) {
          // Slow POST bodies and permission candidates from the previous
          // catalog cannot acquire a changed same-name contract.
          if (s.settlingOwner?.proc === p.proc) s.settlingOwner.harnessStep = {}
          for (const observed of s.activeTurn?.harness.observations.values() ?? []) {
            if (!observed) continue
            const name = observed.name.slice(OC_PREFIX.length)
            if (p.catalog.contracts.get(name) !== next.contracts.get(name)) observed.used = true
          }
          p.catalog = next
          p.offered = undefined
          s.acpToolsSignature = next.signature
        }
      },
      callTool: (sessionID, toolName, args, signal) => {
        const side = this.sideRelays.get(sessionID)
        if (side) {
          side.onRejectedCall()
          return Promise.reject(new Error("Antigravity side requests cannot execute tools."))
        }
        return this.handleIncomingMcpCall(sessionID, toolName, args, signal)
      },
    })
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean }> {
    if (!this.cache.models) {
      try {
        const raw = await Effect.runPromise(this.ctx.storage.get(this.catalogKey)) as { models?: unknown } | undefined
        if (isValidCatalog(raw?.models)) this.cache.models ??= normalizeCatalog(raw.models)
      } catch {}
    }
    if (!this.cache.models) return { stale: true }
    this.catalog = this.cache.models
    return { stale: false }
  }

  private persistCatalog(models: readonly AcpDiscoveredModel[]): Promise<void> {
    this.cache.models = models
    // Discovery and usage notifications can arrive during a previous write.
    const write = async () => {
      try {
        await Effect.runPromise(this.ctx.storage.set(this.catalogKey, {
          version: 2, updatedAt: Date.now(), models: models as any,
        }))
      } catch {}
    }
    return this.cache.writing = this.cache.writing ? this.cache.writing.then(write) : write()
  }

  private mergeCatalog(discovered: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
    const prior = new Map((this.cache.models ?? this.catalog).map(m => [m.id, m]))
    const models = normalizeCatalog(discovered).map(m => {
      const previous = prior.get(m.id)
      prior.delete(m.id)
      if (!previous) return m
      const next = previous.contextWindow ? { ...m, contextWindow: previous.contextWindow } : m
      // A config-only peer advertises levels for just one model. Absence
      // elsewhere is not a revocation of previously verified choices.
      if (previous.variants.length && m.variants.every(v => v.acpModelId === m.id && v.id === v.thoughtLevel)) {
        const retained = { ...next, variants: previous.variants, defaultAcpModelId: previous.defaultAcpModelId }
        return m.variants.length ? withEfforts(retained, m.variants.map(v => v.id)) : retained
      }
      return next
    })
    for (const m of prior.values()) models.push({ ...m, hidden: true })
    return models
  }

  private publishEfforts(
    config: AcpSessionConfig,
    before: AcpSessionConfig["advertisedEfforts"],
    live?: readonly AcpDiscoveredModel[],
  ): void {
    const observed = config.advertisedEfforts
    if (observed && observed !== before) {
      const catalog = live ?? this.cache.models ?? this.catalog
      this.publishCatalog(catalog.map(m => m.id === observed.model ? withEfforts(m, observed.levels) : m))
    } else if (live) {
      this.publishCatalog(live)
    }
  }

  private publishCatalog(models: readonly AcpDiscoveredModel[]): void {
    if (this.disposed || catalogSignature(models) === catalogSignature(this.catalog)) return
    this.catalog = models
    void this.persistCatalog(models)
    this.onCatalogChanged?.()
  }

  async refreshModels(options?: {
    readonly force?: boolean
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean; readonly refreshed: boolean }> {
    if (!options?.force && this.cache.models) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(this.cache.models)
      this.catalog = this.cache.models
      return { models: this.catalog, changed, refreshed: false }
    }

    if (!this.cache.discovery) {
      this.cache.discovery = (async () => {
        const discovered = await this.discoverModelsFn(this.defaultCwd)
        if (!isValidCatalog(discovered)) return []
        await this.persistCatalog(this.mergeCatalog(discovered))
        return this.cache.models!
      })().finally(() => {
        this.cache.discovery = undefined
      })
    }

    const normalized = await this.cache.discovery
    if (normalized.length === 0) {
      return { models: this.catalog, changed: false, refreshed: false }
    }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    const changed = prevSig !== catalogSignature(normalized)
    return { models: this.catalog, changed, refreshed: true }
  }

  async refreshModelsInBackground(): Promise<boolean> {
    try {
      const { changed } = await this.refreshModels({ force: false })
      if (!this.disposed && changed) {
        this.onCatalogChanged?.()
      }
      return changed
    } catch {
      return false
    }
  }

  hasSession(sessionID: string): boolean {
    return this.sessions.has(sessionID)
  }

  private desiredProfile(s: BridgeSession): string {
    if (s.contextSnapshot?.systemText && typeof process.getuid !== "function") {
      throw new AcpPreflightError("Generated harness personas require POSIX user IDs. Your prompt was not sent.")
    }
    try {
      return harnessProfileId(s.contextSnapshot?.systemText)
    } catch {
      throw new AcpPreflightError("Cannot verify the OpenCode harness persona. Your prompt was not sent.")
    }
  }

  private launchIdentity(s: BridgeSession): string {
    return agentIdentity(s.contextSnapshot?.agent ?? "")
  }

  // The host may move an existing session. Do not reuse an in-memory
  // --add-dir lease, MCP provision, or resume ID across project boundaries.
  private async sessionDirectory(s: BridgeSession): Promise<string> {
    let dir: unknown
    try {
      const info = await Effect.runPromise(this.ctx.session.get({ sessionID: s.sessionID as any }))
      dir = (info as any)?.location?.directory ?? (info as any)?.directory
    } catch {}
    if (!nonBlank(dir)) throw new AcpPreflightError("Could not verify the OpenCode project. Your prompt was not sent.")
    return dir
  }

  private commitHarnessContext(s: BridgeSession, delivery?: Delivery): void {
    if (!delivery) return
    const staged = delivery.harnessContext
    // An independently matched result can complete its old step, but an
    // unverifiable human/media projection cannot change the active persona
    // or authorize another dispatch. Null is a positive lookup failure.
    if (delivery.unverified && delivery.toolErrorIds && staged !== null) return
    if (!staged || delivery.unverified) throw new AcpPreflightError(HARNESS_CONTEXT_FAILED)
    if (staged.instructionError) throw new AcpPreflightError(staged.instructionError)
    this.updateContextSnapshot(s.sessionID, staged)
  }

  hasActiveTurn(sessionID: string): boolean {
    return this.sessions.get(sessionID)?.activeTurn !== undefined
  }

  handleHostToolEvent(
    sessionID: string,
    type: "session.tool.called" | "session.execution.succeeded",
    seq: number,
    callId?: string,
  ): void {
    const s = this.sessions.get(sessionID)
    if (!s || !Number.isSafeInteger(seq) || seq < 0 || seq <= (s.hostToolSeq ?? -1)) return
    s.hostToolSeq = seq
    if (type === "session.execution.succeeded") s.detachedStops = undefined
    const turn = this.liveTurn(s, true)
    if (!turn || turn.controller || !turn.dispatchedCallIds.size) return
    const { called } = turn.harness
    if (type === "session.tool.called") {
      if (callId && turn.dispatchedCallIds.has(callId)) called.set(callId, seq)
      return
    }
    // A success by itself says nothing about this reader. At least one
    // dispatched ID in this detached batch must have entered host execution.
    if (![...called].some(([id, at]) => at < seq && turn.dispatchedCallIds.has(id))) return
    void this.yieldActiveTurn(sessionID, "OpenCode finished without returning a tool result.", "host_execution_finished")
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        mode: "auto",
        lastError: null,
        startGeneration: 0,
      }
      this.sessions.set(sessionID, s)
    }
    return s
  }

  updateContextSnapshot(
    sessionID: string,
    input: {
      readonly systemText: string
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = harnessSignature(input.tools)
    const catalog = buildDescriptors(input.tools)
    s.contextSnapshot = {
      systemText: input.systemText,
      agent: input.agent,
      toolSignature,
      tools: input.tools,
      ...catalog,
    }
    const p = s.relayOwner?.provision
    if (p && p.proc === s.proc && p.agent === input.agent) {
      const signature = acpToolsSignatureFor(s)
      if (signature === p.offered?.signature) return
      p.notified = false
      p.offered = signature === p.catalog.signature ? undefined : catalogFor(s.contextSnapshot, signature)
    }
  }

  private createBridgeProc(session: BridgeSession, startupBudget: AcpStartupBudget, harnessContext?: string): AcpProcess {
    const owner = (sid?: string): BridgeSession | undefined => {
      // isClosed can precede the final stdout updates; onExit retires ownership.
      if (this.disposed || session.resetLock || this.sessions.get(session.sessionID) !== session ||
          session.proc !== proc || !this.activeProcs.has(proc)) return
      if (!nonBlank(sid) || sid !== session.acpSessionId) return
      return session
    }
    const proc = this.createProcFn({
      cwd: session.cwd,
      startupBudget,
      harness: true, harnessContext,
      onUpdate: (sid, update) => {
        const pending = session.setupUpdates
        if (pending && session.startProc === proc && isConfigUpdate(update)) {
          if (this.disposed || !this.activeProcs.has(proc) || !nonBlank(sid) || session.resetLock ||
              pending.generation !== session.startGeneration || (pending.resumeId && pending.resumeId !== sid)) return
          // Keep only the newest of each kind, in receipt order. Never let
          // another ID displace a matching update before we know the owner.
          let latest = pending.latest.get(sid)
          if (!latest) {
            latest = new Map()
            pending.latest.set(sid, latest)
          }
          latest.delete(update.sessionUpdate)
          latest.set(update.sessionUpdate, update)
          return
        }
        const s = owner(sid)
        if (s && sid) this.handleAcpUpdate(s, update)
      },
      onPermissionRequest: (params) => {
        const s = owner(params?.sessionId)
        return s ? this.handlePermissionRequest(s, params) : Promise.resolve({ outcome: "cancelled" as const })
      },
      onElicitation: (params) => {
        const s = owner(params?.sessionId)
        return s ? this.handleElicitation(s, params) : Promise.resolve({ action: "decline" as const })
      },
      onExit: () => {
        this.activeProcs.delete(proc)
        if (session.proc !== proc) return
        // A final reply may already have resolved the prompt in this same tick.
        if (session.activeTurn || session.settlingOwner) queueMicrotask(() => this.retireProc(session, proc))
        else this.retireProc(session, proc)
      },
    })
    this.activeProcs.add(proc)
    return proc
  }

  /** Revoke ownership synchronously. The transport owns its own shutdown
   * deadline; a wedged child must not hold the next session hostage. */
  private disposeRetired(proc: AcpProcess): void {
    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
    try { void Promise.resolve(proc.dispose()).catch(() => {}) } catch {}
  }

  /** A Code Mode child may cache its first oc client across session/close.
   * Detach before disposal so even a synchronous exit cannot retire the
   * replacement. The caller owns the start/reset barrier throughout. */
  private async retireRelayChild(proc: AcpProcess): Promise<void> {
    this.intentionallyDisposed.add(proc)
    this.activeProcs.delete(proc)
    try { await proc.dispose() } catch { try { proc.killImmediate() } catch {} }
  }

  // Same idle interval as ClaudeSessions.IDLE_MS. Only retire the child,
  // never an active reader, a pending setup or its persisted conversation.
  private isIdle(s: BridgeSession): boolean {
    return !s.activeTurn && !s.stopSetup && !s.foregroundCount && !s.startLock && !s.resetLock &&
      !s.settlingPrompt && !s.settlingOwner && !s.pendingModelChange
  }

  private maybeTrackIdle(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (s?.proc && this.isIdle(s)) this.trackWarmedIdle(sessionID)
  }

  private trackWarmedIdle(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    const proc = s?.proc
    if (!s || !proc || this.disposed || proc.isClosed) return
    this.untrackWarmedIdle(sessionID)
    const timer = setTimeout(() => {
      if (this.idleTimers.get(sessionID) !== timer) return
      this.idleTimers.delete(sessionID)
      if (this.sessions.get(sessionID) !== s || s.proc !== proc || this.disposed) return
      if (!this.isIdle(s)) return this.trackWarmedIdle(sessionID)
      s.relayOwner = undefined
      s.proc = undefined
      this.disposeRetired(proc)
      this.notifyChanged(sessionID)
    }, IDLE_MS)
    timer.unref?.()
    this.idleTimers.set(sessionID, timer)
  }

  private untrackWarmedIdle(sessionID: string): void {
    clearTimeout(this.idleTimers.get(sessionID))
    this.idleTimers.delete(sessionID)
  }

  getState(sessionID: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    const dispatch = s?.activeTurn?.promptSettled ? undefined : s?.activeTurn?.dispatchedAt
    const phase = s?.stopSetup || s?.activeTurn?.stopReplay ? "preparing" : dispatch === undefined ? null :
      s?.firstUpdateMs === undefined ? "waiting" : "started"
    return {
      sessionID,
      mode: s?.reportedMode ?? s?.mode ?? "auto",
      starting: Boolean(s?.startLock),
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      phase,
      waitMs: phase === "waiting" && dispatch !== undefined ? elapsed(dispatch) : null,
      firstUpdateMs: s?.firstUpdateMs ?? null,
      ...(s?.proc && !s.proc.isClosed && s.acpSessionId ? s.occupancy : undefined),
      modelCount: this.catalog.filter((m) => !m.hidden).length,
      relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
      lastError: s?.lastError ?? null,
    }
  }

  /** Public changes must never interrupt a prompt, including a detached tool roundtrip. */
  assertIdleForChange(sessionID: string, allowCancelledSettlement = false): void {
    if (this.disposed || !nonBlank(sessionID) || sessionID.trim() !== sessionID) {
      throw new Error("Antigravity ACP session is unavailable.")
    }
    const s = this.sessions.get(sessionID)
    if (!s) return
    const residual = s.settlingOwner
    if (s.activeTurn || s.stopSetup || s.foregroundCount || s.startLock || s.startProc || s.resetLock ||
        (!allowCancelledSettlement && (s.settlingPrompt || residual)) ||
        s.pendingModelChange || s.verifyReset || (residual && (!residual.turn.cancelled ||
          residual.proc !== s.proc ||
          residual.generation !== s.startGeneration || residual.acpSessionId !== s.acpSessionId))) {
      throw new Error("Antigravity ACP is busy. Wait until the session is idle before making changes.")
    }
  }

  async resetIdleSession(sessionID: string): Promise<SessionPublicState> {
    this.assertIdleForChange(sessionID, true)
    const known = this.sessions.has(sessionID)
    const s = this.getOrCreateSession(sessionID)
    // No await between the idle check and publishing resetSession's lock.
    s.verifyReset = known ? "known" : "stored"
    try {
      return await this.resetSession(sessionID)
    } catch {
      if (!known && !s.startLock && !s.resetLock && !s.foregroundCount && !s.proc && this.sessions.get(sessionID) === s) {
        this.sessions.delete(sessionID)
      }
      throw new Error("Antigravity ACP could not confirm the reset. Check session storage and try again.")
    } finally {
      s.verifyReset = undefined
    }
  }

  async resetSession(sessionID: string): Promise<SessionPublicState> {
    return this.resetBinding(sessionID)
  }

  private async resetBinding(sessionID: string): Promise<SessionPublicState> {
    if (this.disposed) throw new PluginDisposedError()
    this.steering.reset(sessionID)
    const s = this.sessions.get(sessionID)
    if (!s) {
      // No local owner: the write queue itself fences a concurrent start.
      await this.runStorageRemove(sessionID)
    } else {
      const verify = s.verifyReset
      // Publish a completion barrier BEFORE doing anything async: joiners in
      // ensureAcpSession (and its stale-start retry) await this lock, so a
      // replacement session never reads storage or spawns until our cleanup —
      // including runStorageRemove below — has fully finished.
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      // Reserve removal before yielding. Unload drains the binding queue,
      // not a potentially stalled startup or session/close. Only an idle
      // reset's already-cancelled prompt delays removal, with the usual bound.
      const settling = verify && s.settlingPrompt
      const timeout = settling && settlementTimedOut(settling)
      const removal = this.runStorageRemove(sessionID, verify, timeout)
      // Verification can fail while process teardown is still pending.
      void removal.catch(() => {})
      s.relayOwner = undefined
      this.handleSessionRenamed(sessionID)
      s.questionAnswers = undefined
      this.untrackWarmedIdle(sessionID)
      try {
        if (verify === "stored") await removal
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        // Invalidate any in-flight ensureAcpSession start, then wait for it to
        // settle so it cannot install a stale proc after we clean up.
        // A foreground request may retry once after this barrier clears.
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset by user")
        s.detachedStops = undefined
        s.pendingModelChange = undefined
        // Only explicit idle reset can reach this point with a cancelled
        // residual. Hold both barriers until settlement or forced teardown.
        const wedged = timeout && await timeout && s.settlingPrompt === settling
        if (s.proc) {
          const proc = s.proc
          const acpSid = s.acpSessionId
          this.intentionallyDisposed.add(proc)
          s.proc = undefined
          s.acpSessionId = undefined
          this.activeProcs.delete(proc)
          // A rejected optional close must not strand the child or prevent
          // removal and verification of the local resume ID.
          try {
            if (wedged) proc.killImmediate()
            else if (acpSid) await proc.closeSession(acpSid)
          } catch {}
          try {
            await proc.dispose()
          } catch {
            try { proc.killImmediate() } catch {}
          }
        }
        s.acpSessionId = undefined
        s.cancelledResumeId = undefined
        s.profile = undefined
        s.guidance = undefined
        s.sync = undefined
        s.pristine = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastDispatchedModel = undefined
        s.lastModeApplied = undefined
        s.modeChangeFailed = undefined
        s.reportedMode = undefined
        s.lastTitleSent = undefined
        s.titleUpdating = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.forceFreshStart = undefined
        s.deferredSessionId = undefined
        s.settlingOwner?.release()
        s.settlingPrompt = undefined
        s.settlingOwner = undefined
        s.lastContextUsed = undefined
        s.occupancy = undefined
        s.firstUpdateMs = undefined
        this.untrackWarmedIdle(sessionID)
        await removal
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async deleteSession(sessionID: string): Promise<void> {
    if (this.disposed) throw new PluginDisposedError()
    this.steering.clear(sessionID)
    // Unlike an explicit reset, deletion must not let a foreground caller
    // transparently restart after the barrier.
    const setup = this.sessions.get(sessionID)
    if (setup?.stopSetup) {
      setup.stopSetup(new SetupSupersededError())
      setup.stopSetup = undefined
    }
    await this.resetSession(sessionID)
    const s = this.sessions.get(sessionID)
    if (s) {
      s.detachedStops = undefined
      if (!s.activeTurn && !s.startLock) {
        this.sessions.delete(sessionID)
      }
    }
    this.notifyChanged(sessionID)
  }

  /**
   * Close the old conversation but preserve its durable binding until the
   * replacement is ready. Each replacement uses a fresh relay provision.
   */
  async softResetForHandoff(sessionID: string): Promise<SessionPublicState> {
    const s = this.sessions.get(sessionID)
    if (s) {
      let releaseReset!: () => void
      const resetGate = new Promise<void>((r) => {
        releaseReset = r
      })
      const prevReset = s.resetLock
      s.resetLock = resetGate
      s.relayOwner = undefined
      this.untrackWarmedIdle(sessionID)
      try {
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset for handoff")
        this.handleSessionRenamed(sessionID)
        s.detachedStops = undefined
        // Serialize even closeSession behind a
        // superseded setup's outstanding model/config RPC.
        if (s.pendingModelChange) await s.pendingModelChange
        const settling = s.settlingPrompt
        if (settling) {
          const wedged = s.proc
          const hung = await settlementTimedOut(settling)
          if (hung && s.settlingPrompt === settling && s.proc === wedged) {
            s.proc = undefined
            s.acpSessionId = undefined
            s.pendingModelChange = undefined
            // The reset generation invalidated this owner's cancellation timer.
            s.settlingOwner?.release()
            if (wedged) this.disposeRetired(wedged)
          }
        }
        if (s.proc && !s.proc.isClosed && s.acpSessionId) {
          try {
            await s.proc.closeSession(s.acpSessionId)
          } catch {}
        }
        if (s.proc) {
          const previous = s.proc
          s.proc = undefined
          s.relayOwner = undefined
          // A closed, unprompted ID can still have handoff:true.
          // Do not mistake that ID for a restart after atomic publication.
          s.forceFreshStart = "retired"
          await this.retireRelayChild(previous)
        }
        s.acpSessionId = undefined
        s.cancelledResumeId = undefined
        s.acpToolsSignature = undefined
        s.lastModelId = undefined
        s.lastDispatchedModel = undefined
        s.pendingModelChange = undefined
        s.lastModeApplied = undefined
        s.lastTitleSent = undefined
        s.titleUpdating = undefined
        s.lastError = null
        s.pendingFreshHandoff = undefined
        s.deferredSessionId = undefined
        s.settlingOwner?.release()
        s.settlingPrompt = undefined
        s.settlingOwner = undefined
        s.lastContextUsed = undefined
        s.occupancy = undefined
        s.firstUpdateMs = undefined
        this.untrackWarmedIdle(sessionID)
        // Keep the old binding until a replacement can be published. Read
        // and validate it once under the ordinary session-start lock.
        s.forceFreshStart ??= true
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset!()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  private finishYieldedStep(s: BridgeSession, turn: ActiveTurn, raw: string): void {
    this.closeOpenBlocks(turn)
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw },
      usage: primaryUsage(s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } },
    })
    const ctrl = this.detachController(turn)
    try { ctrl?.close() } catch {}
  }

  private finishSteerDiag(turn: ActiveTurn, ok = false, stopReason?: string): void {
    const item = turn.steerDiagItem
    const cancelled = turn.provisionalCancellation
    turn.steerDiagItem = undefined
    turn.provisionalCancellation = undefined
    try {
      cancelled?.noteFinalReplyCancelled()
      if (item && !item.finished) item.noteFinalized({ ok, stopReason, hadPromptError: Boolean(turn.promptError) })
    } catch {
      // Never block turn cleanup on diagnostics.
    }
  }

  /** Clean replacement or host completion, never an inbox notification. */
  private async yieldActiveTurn(sessionID: string, mcpReason: string, rawFinish: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    const detachedCallIds = rawFinish !== "host_execution_finished" &&
      !turn.controller && turn.dispatchedCallIds.size > 0 ? new Set(turn.dispatchedCallIds) : undefined

    this.clearTurnWaits(s, turn, mcpReason, "halt")
    if (turn.controller || detachedCallIds) {
      this.finishYieldedStep(s, turn, rawFinish)
      if (detachedCallIds) this.recordDetachedStop(s, detachedCallIds, turn.bufferedParts)
    } else {
      // Detached controller with no outstanding tool continuation: drop the
      // buffered partial blocks so the next turn starts clean.
      this.detachController(turn)
    }

    // Relinquish ownership before cancellation can settle the old prompt.
    turn.cancelled = true
    s.activeTurn = undefined
    this.finishSteerDiag(turn)
    this.cancelTurn(s, turn)
    this.notifyChanged(sessionID)
  }

  async handleInterrupt(sessionID: string, reason = "Cancelled", reader?: { request: number | undefined }): Promise<void> {
    if (reason === "Superseded by new prompt") {
      await this.yieldActiveTurn(sessionID, reason, "superseded")
      return
    }
    const s = this.sessions.get(sessionID)
    if (reader) {
      // A legacy reader owns its turn, not a prepared primary request.
      if (reader.request !== undefined) this.steering.invalidate(sessionID, reader.request)
    } else if (reason !== "Session reset for handoff" && reason !== "Session reset by user") {
      this.steering.invalidate(sessionID)
      s?.stopSetup?.(new SetupSupersededError())
    }
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    this.clearTurnWaits(s, turn, reason)

    // Relinquish the turn before cancellation can settle the prompt or cause
    // an exit. The settlingPrompt barrier still protects the next dispatch.
    if (turn.controller) this.finishControllerWithError(turn, new DOMException(reason, "AbortError"))
    turn.cancelled = true
    s.activeTurn = undefined
    this.finishSteerDiag(turn)
    this.cancelTurn(s, turn)
    this.notifyChanged(sessionID)
  }

  private clearTurnWaits(s: BridgeSession, turn: ActiveTurn, text: string, outcome: "halt" | "discard" = "discard"): void {
    turn.heldStep?.finish(outcome)
    if (turn.flushTimer) {
      clearImmediate(turn.flushTimer)
      turn.flushTimer = undefined
    }
    this.rejectPendingMcp(turn, text)
    turn.dispatchedCallIds.clear()
    turn.harness.called.clear()
    turn.harness.observations.clear()
    turn.harness.available = () => false
    this.maybeTrackIdle(s.sessionID)
  }

  private rejectPendingMcp(turn: ActiveTurn, text: string): void {
    for (const call of turn.pendingMcpCalls.values()) {
      try { call.abortCleanup?.() } catch {}
      call.abortCleanup = undefined
      if (!call.resolved) {
        call.resolved = true
        call.resolve({
          content: [{ type: "text", text }],
          isError: true,
        })
      }
    }
    turn.pendingMcpCalls.clear()
  }

  private failTurn(s: BridgeSession, turn: ActiveTurn, error: APICallError): void {
    if (s.activeTurn !== turn) return
    if (turn.stopReplay || s.deferredSessionId === turn.acpSessionId) this.discardReplay(s, turn)
    s.lastError = error.message
    const detachedCallIds =
      !turn.controller && turn.dispatchedCallIds.size > 0 ? new Set(turn.dispatchedCallIds) : undefined
    this.clearTurnWaits(s, turn, error.message, "halt")
    this.closeOpenBlocks(turn)
    this.finishControllerWithError(turn, error)
    if (detachedCallIds) this.recordDetachedStop(s, detachedCallIds, turn.bufferedParts)
    turn.history = undefined
    turn.bufferedParts.length = 0
    s.activeTurn = undefined
    this.finishSteerDiag(turn)
    this.maybeTrackIdle(s.sessionID)
    this.notifyChanged(s.sessionID)
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.auxiliary.dispose()
    this.sideRelays.clear()
    this.auxForkStages.clear()
    this.steering.clear()
    // Close readers before the first await. Initializing processes are
    // already tracked, so dispose them without waiting for RPCs to finish.
    const snapshot = [...this.sessions.values()]
    // No successor may inherit the store while an old write (or its
    // rollback) can still land. Close readers first, without awaiting I/O.
    const publications = snapshot.flatMap(s => s.replayPublication ? [s.replayPublication] : [])
    const writes = [...this.bindingWrites.values()]
    for (const s of snapshot) {
      s.relayOwner = undefined
      this.handleSessionRenamed(s.sessionID)
      for (const resume of s.boundaryWaiters ?? []) resume()
      s.questionAnswers = undefined
      s.detachedStops = undefined
      s.stopSetup?.(new PluginDisposedError())
      s.settlingOwner?.release()
      if (s.activeTurn) {
        const turn = s.activeTurn
        turn.stopReplay?.(new PluginDisposedError())
        this.clearTurnWaits(s, turn, "Plugin unloaded.")
        if (turn.controller) this.finishYieldedStep(s, turn, "plugin_unloaded")
        turn.bufferedParts.length = 0
        turn.history = undefined
        s.activeTurn = undefined
        this.finishSteerDiag(turn)
      }
    }
    const procs = new Set(this.activeProcs)
    this.activeProcs.clear()
    for (const s of snapshot) {
      if (s.proc) {
        const proc = s.proc
        const acpSid = s.acpSessionId
        procs.add(proc)
        s.proc = undefined
        s.acpSessionId = undefined
        if (!proc.isClosed && acpSid) {
          try {
            proc.notifyCancel(acpSid)
          } catch {}
        }
      }
    }
    await Promise.allSettled(
      [...procs].map(async (proc) => {
        this.intentionallyDisposed.add(proc)
        await proc.dispose()
      }),
    )
    await Promise.allSettled([...publications, ...writes])
    this.sessions.clear()
    for (const id of this.idleTimers.keys()) this.untrackWarmedIdle(id)
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private waitForBoundary(s: BridgeSession, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
      const waiters = s.boundaryWaiters ??= new Set()
      const resume = () => {
        signal?.removeEventListener("abort", resume)
        waiters.delete(resume)
        if (!waiters.size) s.boundaryWaiters = undefined
        resolve()
      }
      waiters.add(resume)
      signal?.addEventListener("abort", resume, { once: true })
    })
  }

  private notifyChanged(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (s?.boundaryWaiters && !s.stopSetup && !s.activeTurn?.controller) {
      for (const resume of s.boundaryWaiters) resume()
    }
    try {
      this.onStateChanged?.(sessionID)
    } catch {}
  }

  private async runStorageGet(sessionID: string): Promise<StoredBinding | undefined> {
    let val: unknown
    try {
      await this.bindingWrites.get(sessionID)
      val = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
    } catch {
      throw new AcpPreflightError("Could not verify the stored Antigravity ACP session. Your prompt was not sent.")
    }
    if (val === undefined) return
    // Decode the stored format independently of the requested mode.
    // Session setup verifies launch identity before using the ID.
    const validId = (id: unknown): id is string =>
      nonBlank(id) && id === id.trim() && !/[\u0000-\u001f\u007f]/.test(id)
    const invalid = new AcpPreflightError("The stored Antigravity session is invalid. Your prompt was not sent. Start a new OpenCode conversation.")
    let id: string, profile: string | undefined
    if (val !== null && typeof val === "object" && !Array.isArray(val) && "profile" in val && "id" in val &&
        validId(val.id) && (val.profile === null || typeof val.profile === "string" &&
        /^opencode-harness-v(?:0|[1-9]\d*)(?::[a-f0-9]{64})?$/.test(val.profile))) {
      id = val.id
      profile = val.profile ?? undefined
      if ("handoff" in val || "project" in val || "guidance" in val) {
        if (!("handoff" in val) || typeof val.handoff !== "boolean" || !("project" in val) ||
            typeof val.project !== "string" || !/^[a-f0-9]{64}$/.test(val.project)) throw invalid
        let guidance: GuidanceReceipt | undefined
        if ("guidance" in val) {
          // Validate legacy fingerprints on read without carrying them into new receipts.
          const g = val.guidance as (Partial<GuidanceReceipt> & { through?: unknown; pendingCatalog?: unknown }) | null
          const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
          if (!profile || !g || !hash(g.agent) || !hash(g.baseline) ||
              (g.pending !== undefined && !hash(g.pending)) ||
              (g.at !== undefined && (!Number.isSafeInteger(g.at) || g.at < 1)) ||
              (g.through !== undefined && !hash(g.through)) ||
              (g.pendingCatalog !== undefined && !hash(g.pendingCatalog))) throw invalid
          guidance = { agent: g.agent, baseline: g.baseline,
            ...(g.pending !== undefined && { pending: g.pending }), ...(g.at !== undefined && { at: g.at }) }
          if (g.partial !== undefined) {
            const part = g.partial
            if (!part || !["baseline", "notice", "catalog"].includes(part.kind) || !hash(part.key) ||
                !Number.isSafeInteger(part.offset) || part.offset < 1 || part.offset > 128 * 1024) throw invalid
            guidance.partial = { kind: part.kind, key: part.key, offset: part.offset }
          }
        }
        return { id, profile, handoff: val.handoff, project: val.project, guidance,
          ...("sync" in val && { sync: restoreRecord(val.sync) }) }
      }
      if (!profile) throw invalid
    } else if (validId(val)) id = val
    else throw invalid

    // Only pre-upgrade bindings consult the separate marker. Once imported,
    // even a stale marker with the same id cannot override the new record.
    try {
      const marker = await Effect.runPromise(this.ctx.storage.get(`${HANDOFF_STORAGE_KEY_PREFIX}${sessionID}`))
      if (marker !== undefined && !validId(marker)) throw invalid
      return { id, profile, handoff: marker === id, legacyMarker: marker !== undefined }
    } catch {
      throw new AcpPreflightError("Could not verify the stored Antigravity handoff. Your prompt was not sent. Try again.")
    }
  }

  // A late prompt settlement must never republish an id after reset or
  // replacement. Serialize all writes, including cleanup, per conversation.
  private async writeBinding(sessionID: string, action: () => Promise<void>): Promise<void> {
    if (this.disposed) throw new PluginDisposedError()
    const previous = this.bindingWrites.get(sessionID)
    // Publish the barrier before even a synchronous storage hook can run.
    const write = (previous ?? Promise.resolve()).then(action)
    // Only the writer observes failure. Joiners wait for restoration and
    // make their own decision from the resulting record.
    const barrier = write.catch(() => {})
    this.bindingWrites.set(sessionID, barrier)
    try { await write } finally {
      if (this.bindingWrites.get(sessionID) === barrier) this.bindingWrites.delete(sessionID)
    }
  }

  private async removeLegacyMarker(sessionID: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await Effect.runPromise(this.ctx.storage.remove(`${HANDOFF_STORAGE_KEY_PREFIX}${sessionID}`))
        return
      } catch { /* obsolete after publication; retry a transient remove once */ }
    }
  }

  private bindingRecord(s: BridgeSession, id: string, handoff: boolean, sync?: RecordState, guidance = s.guidance) {
    return { id, profile: s.profile ?? null, project: digest(s.cwd), handoff,
      ...(sync && { sync }),
      ...(guidance && { guidance: { ...guidance } }) }
  }

  /** Keep the prior value, the write, the ownership check and publication
   * in one queue slot. A rejected storage.set can still have landed. */
  private runStorageSet(s: BridgeSession, id: string, {
    handoff, cleanup, sync = s.sync, guidance = s.guidance, guard, validate, commit,
  }: {
    handoff: boolean; cleanup?: boolean; sync?: RecordState; guidance?: GuidanceReceipt
    guard?: () => boolean; validate?: () => Promise<void>; commit?: () => void
  }): Promise<void> {
    const key = `${STORAGE_KEY_PREFIX}${s.sessionID}`
    const record = this.bindingRecord(s, id, handoff, sync, guidance)
    const generation = s.startGeneration
    const check = () => {
      if (this.disposed) throw new PluginDisposedError()
      if (s.resetLock || generation !== s.startGeneration || this.sessions.get(s.sessionID) !== s ||
          (guard && !guard())) throw new StaleAcpStartError()
    }
    return this.writeBinding(s.sessionID, async () => {
      check()
      const previous = await Effect.runPromise(this.ctx.storage.get(key))
      check()
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            await Effect.runPromise(this.ctx.storage.set(key, record))
            break
          } catch {
            // Only retry an idempotent acknowledgement, not a guarded
            // promotion, dispatch fence or replacement publication.
            if (guard || handoff || attempt) throw new AcpPreflightError("Could not save the Antigravity session. Your prompt was not sent. Try again.")
            check()
          }
        }
        check()
        if (validate) {
          await validate()
          check()
        }
        commit?.()
      } catch (err) {
        // Restore even an absent binding or pre-upgrade ID verbatim. No
        // reset, replacement or new reader can pass the queue until done.
        for (let attempt = 0; ; attempt++) {
          try {
            if (previous === undefined) await Effect.runPromise(this.ctx.storage.remove(key))
            else await Effect.runPromise(this.ctx.storage.set(key, previous))
            break
          } catch (rollback) {
            if (attempt) throw rollback
          }
        }
        throw err
      }
      // Rollback may still need a separate legacy marker until commit.
      if (cleanup) await this.removeLegacyMarker(s.sessionID)
    })
  }

  private ownsDispatch(s: BridgeSession, turn: ActiveTurn): boolean {
    const { dispatch } = turn
    return s.startGeneration === turn.generation && s.proc === turn.proc && s.acpSessionId === turn.acpSessionId &&
      s.relayOwner?.provision === turn.harness.provision && s.profile === dispatch.profile &&
      digest(s.cwd) === dispatch.project && s.guidance === dispatch.guidance &&
      this.launchIdentity(s) === dispatch.guidance.agent
  }

  /** A parked step may have staged newer instructions for the next turn.
   * Publish only the launch and guidance that actually owned this split. */
  private publishReplay(s: BridgeSession, turn: ActiveTurn, sync?: RecordState): Promise<void> {
    const { proc, acpSessionId, dispatch } = turn
    const signature = acpToolsSignatureFor(s)
    return this.runStorageSet(s, acpSessionId, {
      handoff: false, cleanup: true, sync, guidance: dispatch.guidance,
      guard: () => this.ownsDispatch(s, turn) && s.activeTurn === turn && !proc.isClosed &&
        s.deferredSessionId === acpSessionId && acpToolsSignatureFor(s) === signature &&
        !!s.lastModelId && s.lastModeApplied === s.mode && !s.modeChangeFailed,
      commit: () => {
        s.sync = sync
        s.pendingFreshHandoff = undefined
        s.deferredSessionId = undefined
      },
    })
  }

  private runStorageRemove(
    sessionID: string, verify?: BridgeSession["verifyReset"], cancellation?: Promise<boolean>,
  ): Promise<void> {
    const key = `${STORAGE_KEY_PREFIX}${sessionID}`
    // writeBinding rejects new work after disposal. An accepted removal
    // must still run, after any prior publication has finished rolling back.
    return this.writeBinding(sessionID, async () => {
      if (verify === "stored" && !(await Effect.runPromise(this.ctx.storage.get(key)))) {
        throw new Error("Unknown ACP session")
      }
      if (cancellation) await cancellation
      try {
        await Effect.runPromise(this.ctx.storage.remove(key))
      } catch {}
      await this.removeLegacyMarker(sessionID)
      if (verify && (await Effect.runPromise(this.ctx.storage.get(key))) != null) {
        throw new Error("Stored ACP session was not cleared")
      }
    })
  }

  /** A closed transport is not a rejected model option or an invalid stored session. */
  private requireOpen(proc: AcpProcess, err?: unknown): void {
    if (this.disposed) throw new PluginDisposedError()
    if (err instanceof AcpTransportClosedError || err instanceof AcpProtocolError || err instanceof AgyNotFoundError ||
        classifyRequestError(err) || (err as any)?.acpTimeout || (err as NodeJS.ErrnoException)?.code === "ENOENT") throw err
    if (proc.isClosed) throw new AcpTransportClosedError("process_exit")
  }

  private trackStart(s: BridgeSession, start: Promise<void>): Promise<void> {
    s.startLock = start.finally(() => {
      s.setupUpdates = undefined
      s.startProc = undefined
      s.startLock = undefined
      this.maybeTrackIdle(s.sessionID)
    })
    return s.startLock
  }

  private async ensureAcpSession(
    s: BridgeSession,
    opts: {
      readonly retryOnStale?: boolean; readonly hasHistory?: boolean; readonly frame?: Frame; readonly foreign?: boolean
      readonly splitHandoff?: () => boolean; readonly signal?: AbortSignal
      readonly target: GuidanceTarget
    },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; guidance: ReturnType<typeof decideGuidance> }> {
    if (this.disposed) throw new PluginDisposedError()
    const { target, frame } = opts
    // A cancelled foreground caller can leave a shared start to its successor,
    // but must not start another one after a reset invalidated that work.
    const caller = opts?.retryOnStale === false ? undefined : s.stopSetup
    const superseded = () => opts?.signal?.aborted || (caller !== undefined && s.stopSetup !== caller)
    // Join in-flight work instead of fanning out: every waiter that survives a
    // superseded lock re-reads state, so only one spawner ever exists and no
    // orphan procs are left behind. Each continue follows a settled await, so
    // the loop always terminates (return or single-spawner break).
    for (;;) {
      if (this.disposed) throw new PluginDisposedError()
      if (superseded()) throw new StaleAcpStartError()
      // A reset in progress tears down proc + storage; wait for its completion
      // barrier before reading storage or spawning a replacement.
      const reset = s.resetLock
      if (reset) {
        try {
          await reset
        } catch {}
        continue
      }
      const lock = s.startLock
      if (lock) {
        try {
          await lock
        } catch (err) {
          if (!(err instanceof StaleAcpStartError)) throw err
        }
        continue
      }
      // Parked tool steps never reach process setup. Only a proven prefix
      // for this agent and project can carry a revision in the live prompt.
      const current = s.proc
      const directory = current ? await this.sessionDirectory(s) : s.cwd
      if (this.disposed) throw new PluginDisposedError()
      if (superseded()) throw new StaleAcpStartError()
      if (s.proc !== current || s.resetLock || s.startLock) continue
      const changedTools = s.proc && s.acpSessionId && s.acpToolsSignature !== undefined &&
        s.acpToolsSignature !== acpToolsSignatureFor(s)
      // agy 1.6.4 has no idle SSE channel. Rebind on a *new* child: even
      // close + resume on the old child can still invoke stale wrappers.
      const rebind = s.relayOwner?.provision.stale || (changedTools && !s.pristine && s.proc?.supportsResume === true)
      if (rebind && s.pendingModelChange) {
        await s.pendingModelChange
        continue
      }
      const prefix = frame && s.sync && decision(frame, s.sync)
      const live = current && decideGuidance({
        previous: { profile: s.profile, project: digest(s.cwd), guidance: s.guidance },
        project: digest(directory), target,
        prefix: s.pendingFreshHandoff || s.deferredSessionId ? undefined : prefix,
      })
      // An unprompted fork can outlive setup, but it cannot be rebased.
      // Reconsider its durable predecessor if the new request diverged.
      const staleFork = s.deferredSessionId && s.sync && (!prefix || prefix.kind === "changed")
      // An ID-only handoff has no prefix proof. Never append replay chunks
      // to an already published peer, even one warmed by a prior setup.
      if (s.proc && (live === "fresh" || staleFork || s.forceFreshStart || rebind ||
          (s.pendingFreshHandoff && !s.deferredSessionId && opts.splitHandoff?.()))) {
        const previous = s.proc
        s.relayOwner = undefined
        s.proc = undefined
        if (!this.forgetDeferredBinding(s)) s.cancelledResumeId = s.acpSessionId ?? s.cancelledResumeId
        s.acpSessionId = undefined
        s.pendingModelChange = undefined
        await this.trackStart(s, this.retireRelayChild(previous))
        continue
      }
      // A closed child may still owe us onExit. Unlink it before publishing
      // a replacement start; retain the conversation id for session/resume.
      if (s.proc?.isClosed) {
        this.activeProcs.delete(s.proc)
        s.relayOwner = undefined
        s.proc = undefined
        s.lastModelId = undefined
        s.pendingModelChange = undefined
        s.lastModeApplied = undefined
      }
      if (
        live && s.proc && s.acpSessionId &&
        (!changedTools || !s.pristine)
      ) {
        this.preflight(s.cwd)
        return { proc: s.proc, acpSessionId: s.acpSessionId, guidance: live }
      }
      break
    }
    if (this.disposed) throw new PluginDisposedError()

    const startGeneration = s.startGeneration
    const { profile, agent: identity, baseline: desiredBase } = target
    const context = s.contextSnapshot?.systemText ?? ""
    if (this.desiredProfile(s) !== profile || this.launchIdentity(s) !== identity) {
      throw new AcpPreflightError("The OpenCode agent changed. Your prompt was not sent.")
    }
    // A startup that failed pre-dispatch can have an unprompted binding.
    let installed = s.proc
    const refreshId = installed && s.acpSessionId
    s.startProc = installed
    // Re-checked after every await below: an invalidation landing mid-start
    // must abort before any further side effects (spawn, storage read, resume,
    // session/new), not just before install.
    const checkStart = (err?: unknown) => {
      if (this.disposed) throw new PluginDisposedError()
      if (s.startGeneration !== startGeneration) {
        throw new StaleAcpStartError()
      }
      if (installed && s.proc !== installed) throw new AcpTransportClosedError("process_exit")
      if (s.startProc) this.requireOpen(s.startProc, err)
      if (identity !== this.launchIdentity(s) || context !== (s.contextSnapshot?.systemText ?? "")) {
        throw new AcpPreflightError("The OpenCode agent changed. Your prompt was not sent.")
      }
    }
    let selected: ReturnType<typeof decideGuidance> = "fresh"
    // Boxed so the adoption below survives analysis: assignments made inside
    // the start closure are invisible to outer control-flow narrowing, which
    // would otherwise shrink a plain `let` to its `undefined` initializer.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      const refreshing = Boolean(refreshId)
      let proc = refreshing ? installed : undefined
      let relayOwner: BridgeSession["relayOwner"]
      try {
        const dir = await this.sessionDirectory(s)
        checkStart()
        if (dir !== s.cwd) {
          if (installed) throw new AcpPreflightError(PROJECT_CHANGED)
          // Re-read the last durable project binding, including on retry
          // after a failed replacement in a different directory.
          s.acpSessionId = undefined
          s.cancelledResumeId = undefined
        }
        s.cwd = dir
        this.preflight(s.cwd)
        let startupBudget: AcpStartupBudget | undefined
        const launch = async () => {
          startupBudget ??= new AcpStartupBudget()
          if (!startupBudget.remainingMs()) throw Object.assign(new Error("ACP startup timed out."), { acpTimeout: true })
          try {
            proc = this.createBridgeProc(s, startupBudget, context)
          } catch (err) {
            if (err instanceof AgyNotFoundError || err instanceof AcpProtocolError || classifyRequestError(err) ||
                (err as NodeJS.ErrnoException)?.code === "ENOENT" || (err as any)?.acpTimeout) throw err
            throw new AcpPreflightError("Could not verify or launch the OpenCode harness. Your prompt was not sent.")
          }
          s.startProc = proc
          await proc.initialize()
          checkStart()
          // Only a successful authentication reply authorizes session setup.
          try {
            await proc.authenticate()
          } catch (err) {
            checkStart(err)
            throw new AcpPreflightError("Antigravity authentication failed. Please send your message again.")
          }
          checkStart()
          if (proc.supportsHttpMcp === false) {
            throw new AcpPreflightError("This agent does not support HTTP MCP. OpenCode tools require it.")
          }
          return proc
        }
        if (refreshId && installed) {
          s.relayOwner = undefined
          if (s.pendingModelChange) await s.pendingModelChange
          checkStart()
          await installed.closeSession(refreshId)
          checkStart()
          {
            const previous = installed
            installed = s.proc = s.startProc = undefined
            s.acpSessionId = undefined
            await this.retireRelayChild(previous)
            checkStart()
          }
        }
        proc = installed ?? await launch()
        checkStart()
        const retained = s.deferredSessionId ? undefined : s.acpSessionId ?? s.cancelledResumeId
        const previous: StoredBinding | undefined = refreshId && !s.deferredSessionId ? undefined :
          retained ? { id: retained, profile: s.profile, project: digest(s.cwd), guidance: s.guidance,
            handoff: !!s.pendingFreshHandoff, sync: s.sync } :
            await this.runStorageGet(s.sessionID)
        const plan = frame && previous?.sync && decision(frame, previous.sync)
        const choice = decideGuidance({
          previous, project: digest(dir), target, prefix: previous?.handoff ? undefined : plan,
        })
        // Without a recorded prefix, an existing transcript cannot be
        // assumed to belong to this native conversation.
        const changed = plan?.kind === "changed" || (!frame && previous?.sync?.interrupted) ||
          (!previous?.sync && frame && (opts?.foreign || frame.past.length > 0))
        const storedId = previous && proc.supportsResume !== false && choice !== "fresh" &&
          !changed && !(previous.handoff && opts.splitHandoff?.()) &&
          (!s.forceFreshStart || (s.forceFreshStart === true && !installed && previous.handoff))
          ? previous.id : undefined
        checkStart()
        await this.mcpRelay.start()
        checkStart()
        const provisionRelay = (proc: AcpProcess) => {
          this.preflight(s.cwd)
          // Even a fallback from resume to new is a separate authorization.
          const snap = s.contextSnapshot
          if (toolsSignature !== acpToolsSignatureFor(s) || (snap && harnessSignature(snap.tools) !== snap.toolSignature)) {
            throw new AcpPreflightError("OpenCode harness tools changed. Your prompt was not sent.")
          }
          // Snapshot the wire catalog, not a mutable reference to the next
          // context hook. tools/list may arrive during new/resume itself.
          relayOwner = { provision: {
            proc, agent: snap?.agent ?? "", listed: false, requestIds: new Set(),
            catalog: catalogFor(snap, toolsSignature),
          } }
          s.relayOwner = relayOwner
          return [{
            type: "http" as const,
            name: "oc",
            url: this.mcpRelay.urlForSession(s.sessionID),
            headers: this.mcpRelay.authHeaders(s.sessionID),
          }]
        }

        const toolsSignature = acpToolsSignatureFor(s)
        let res: any
        let resumedSessionId: string | undefined
        let forked: RecordState | undefined
        s.setupUpdates = { generation: startGeneration, resumeId: storedId, latest: new Map() }
        if (choice === "resume" && previous?.sync && !previous.handoff && plan?.kind === "changed" &&
            plan.forkPoint && plan.forkAt >= (previous.guidance?.at ?? 0) && proc.supportsFork) {
          // The owner's stopped promise carries its private cancellation.
          // Joiners only need to know this shared start is no longer usable.
          try {
            const branch = await proc.forkSession(previous.id, s.cwd, provisionRelay(proc), plan.forkPoint, opts?.signal)
            if (opts?.signal?.aborted) throw new StaleAcpStartError()
            checkStart()
            if (branch) {
              res = branch
              resumedSessionId = branch.sessionId
              // The new conversation owns its own native message IDs.
              forked = { groups: previous.sync.groups.slice(0, plan.forkAt).map(({ hash }) => ({ hash })) }
            }
          } catch (err) {
            if (opts?.signal?.aborted) throw new StaleAcpStartError()
            checkStart(err)
            if ((err as any)?.acpCode === -32602) throw new AcpPreflightError("agy rejected session/fork parameters while registering the OpenCode MCP catalog (ACP -32602).")
            if (!mayFallBackToNewSession(err, true)) throw err
          }
          if (!forked) s.setupUpdates = { generation: startGeneration, latest: new Map() }
        }
        if (storedId) {
          try {
            res = await proc.resumeSession({
              sessionId: storedId,
              cwd: s.cwd,
              mcpServers: provisionRelay(proc),
            })
            // ACP allows session/resume to succeed with `{}` without echoing the sessionId.
            if (!res || typeof res !== "object" || Array.isArray(res) ||
                (res.sessionId !== undefined && res.sessionId !== "" && !nonBlank(res.sessionId))) {
              throw new Error("Invalid ACP session/resume result")
            }
            resumedSessionId = res.sessionId || storedId
          } catch (err) {
            checkStart(err)
            if (err instanceof AcpPreflightError) throw err
            if ((err as any)?.acpCode === -32602) throw new AcpPreflightError("agy rejected session/resume parameters while registering the OpenCode MCP catalog (ACP -32602).")
            if (!mayFallBackToNewSession(err)) throw new AcpResumeFailedError()
            res = undefined
            s.setupUpdates = { generation: startGeneration, latest: new Map() }
          }
          checkStart()
        }

        const freshSession = !resumedSessionId
        if (freshSession) {
          // Even an unsuccessful load/resume may have initialized oc.
          // Never give a child a second relay provision with a new bearer.
          if (relayOwner) {
            s.relayOwner = s.startProc = undefined
            await this.retireRelayChild(proc)
            checkStart()
            proc = await launch()
            checkStart()
          }
          try {
            res = await proc.newSession({ cwd: s.cwd, mcpServers: provisionRelay(proc) })
          } catch (err) {
            checkStart(err)
            // Remote messages may echo the private relay bearer. Report the
            // rejected operation and its protocol code without reflecting it.
            const code = (err as { acpCode?: unknown })?.acpCode
            if (typeof code === "number" && code !== -32000) {
              throw new AcpPreflightError(`agy rejected session/new while registering the OpenCode MCP catalog (ACP ${code}). Your prompt was not sent.`)
            }
            if (!previous || err instanceof AcpPreflightError || err instanceof AcpProtocolError) throw err
            throw new AcpPreflightError("Could not start the replacement Antigravity session. Your prompt was not sent. Try again.")
          }
        } else selected = choice

        // A reset during the RPC must prevent installation.
        checkStart()
        if (freshSession && !nonBlank(res?.sessionId)) {
          throw new AcpPreflightError("Antigravity ACP returned an invalid session ID. Your prompt was not sent.")
        }
        if (s.proc && s.proc !== proc && !s.proc.isClosed && s.acpSessionId) {
          // Lost a concurrent-start race after the entry check (defense in
          // depth — the join loop above normally prevents this): dispose our
          // just-created proc and adopt the winner instead of orphaning it.
          if (s.relayOwner === relayOwner) s.relayOwner = undefined
          this.disposeRetired(proc)
          if (this.disposed) throw new PluginDisposedError()
          if (s.startGeneration !== startGeneration) throw new StaleAcpStartError()
          adoption.winner = { proc: s.proc, acpSessionId: s.acpSessionId }
          return
        }
        const sessionId = resumedSessionId ?? String(res.sessionId)
        const config = new AcpSessionConfig(res)
        const pending = s.setupUpdates
        s.setupUpdates = undefined
        try {
          for (const update of pending.latest.get(sessionId)?.values() ?? []) applyConfigUpdate(config, update)
        } catch {
          throw new AcpProtocolError()
        }
        s.proc = proc
        installed = proc
        s.occupancy = undefined
        s.sync = forked ?? (resumedSessionId ? previous?.sync : undefined)
        // A new --agent profile does not replace the native system prompt
        // on resume or fork. Preserve the conversation's actual receipts.
        s.profile = freshSession ? profile : previous?.profile ?? profile
        s.guidance = !freshSession && previous?.guidance
          ? { ...previous.guidance } : { agent: identity, baseline: desiredBase }
        s.pristine = freshSession
        s.acpSessionId = sessionId
        s.cancelledResumeId = undefined
        s.config = config
        s.acpToolsSignature = toolsSignature
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        if (s.lastError !== MODE_FAILED) s.lastError = null
        // A brand-new conversation with no history has no handoff to commit.
        s.pendingFreshHandoff = (freshSession ? !!previous || opts?.hasHistory !== false : previous?.handoff) || undefined
        s.deferredSessionId = (freshSession || forked) && (previous || frame?.past.length || opts?.splitHandoff?.())
          ? s.acpSessionId : undefined
        s.forceFreshStart = undefined
        // Replacements wait for a configured foreground request.
        if (!s.deferredSessionId) {
          await this.runStorageSet(s, s.acpSessionId, { handoff: !!s.pendingFreshHandoff, cleanup: previous?.legacyMarker })
          checkStart()
        }

        // Keep explicit combined IDs from setup, but take config-only levels
        // from the accepted snapshot after replay, not the raw setup reply.
        const live = hasLiveModelCatalog(res) ? buildModelCatalog(res).map(m => ({
          ...m, variants: m.variants.filter(v => v.acpModelId !== m.id),
        })) : []
        this.publishEfforts(config, undefined, isValidCatalog(live) ? this.mergeCatalog(live) : undefined)

        checkStart()
        {
          const requested = "auto"
          const before = config.advertisedEfforts
          let applied: AcpMode
          try {
            applied = await s.config.applyMode(proc, s.acpSessionId, requested, checkStart)
          } catch (err) {
            checkStart(err)
            throw selectionFailure(err, "Mode")
          }
          checkStart()
          confirmMode(s, s.config, requested, applied)
          this.publishEfforts(config, before)
          s.lastModeApplied = applied
          s.mode = applied
          clearModeFailure(s)
        }
      } catch (err) {
        if (s.relayOwner === relayOwner) s.relayOwner = undefined
        if (!proc) throw err
        if (refreshing && !(err instanceof StaleAcpStartError && opts?.signal?.aborted)) {
          // A reset must not turn an uncertain refresh into a retryable cold
          // start for either the owner or a waiter on this same startLock.
          if (this.disposed) err = new PluginDisposedError()
          else if (!(err instanceof PluginDisposedError || err instanceof AcpTransportClosedError || err instanceof AcpPreflightError ||
            err instanceof AcpProtocolError || classifyRequestError(err))) {
            err = proc.isClosed || (installed && s.proc !== proc)
              ? new AcpTransportClosedError("process_exit")
              : new AcpRefreshFailedError()
          }
        }
        if (s.proc === proc) {
          this.forgetDeferredBinding(s)
          s.relayOwner = undefined
          s.proc = undefined
          s.acpSessionId = undefined
          s.acpToolsSignature = undefined
        }
        if (this.activeProcs.has(proc)) this.disposeRetired(proc)
        throw err
      }
    })()

    try {
      await this.trackStart(s, startPromise)
    } catch (err) {
      // Each retry requires a fresh generation change and a surviving owner.
      if (err instanceof StaleAcpStartError && !this.disposed) {
        if (opts?.retryOnStale === false || superseded()) throw err
        return this.ensureAcpSession(s, opts)
      }
      throw err
    }
    // Adopted a concurrent winner that installed while we were in flight
    // (defense-in-depth; the join loop above normally prevents this).
    const winner = adoption.winner
    if (winner) {
      if (this.disposed) throw new PluginDisposedError()
      if (!s.stopSetup) this.notifyChanged(s.sessionID)
      return this.ensureAcpSession(s, opts)
    }
    if (this.disposed) throw new PluginDisposedError()
    const { proc, acpSessionId } = s
    if (!proc || !acpSessionId) throw new AcpTransportClosedError("process_exit")
    this.requireOpen(proc)
    if (!s.stopSetup) this.notifyChanged(s.sessionID)
    return { proc, acpSessionId, guidance: selected }
  }

  private beginPrompt(s: BridgeSession, turn: ActiveTurn): PromptOwner {
    let resolve!: () => void
    const barrier = new Promise<void>((done) => { resolve = done })
    const { proc, acpSessionId, generation } = turn
    const owner: PromptOwner = {
      turn, proc, acpSessionId, generation, pending: 0, pendingBackground: 0, dispatched: 0,
      lastValidReply: 0, stopCandidate: { dispatch: 0 },
      harnessStep: {},
      release() {
        if (owner.cancelTimer) clearTimeout(owner.cancelTimer)
        if (s.settlingPrompt === barrier) {
          s.settlingOwner = undefined
          s.settlingPrompt = undefined
        }
        resolve()
      },
    }
    s.settlingOwner = owner
    s.settlingPrompt = barrier
    return owner
  }

  /** A cancellation notification is not a server-side prompt reply. Bound
   * both waits even if the user never sends another message. */
  private boundCancellation(s: BridgeSession, owner: PromptOwner): void {
    if (owner.cancelTimer) return
    owner.cancelTimer = setTimeout(() => {
      const { proc, acpSessionId } = owner
      if (this.disposed || s.resetLock || s.settlingOwner !== owner || s.proc !== proc ||
          s.acpSessionId !== acpSessionId || s.activeTurn || s.startGeneration !== owner.generation) return
      s.relayOwner = undefined
      s.proc = undefined
      s.lastModelId = undefined
      s.lastModeApplied = undefined
      s.pendingModelChange = undefined
      // Unpublish the retired binding without deleting the conversation.
      // Recover the same ID on explicit resume even if persistence failed.
      s.cancelledResumeId = acpSessionId
      s.acpSessionId = undefined
      s.lastError = "Previous Antigravity prompt did not settle in time. Send a new message to reconnect."
      this.disposeRetired(proc)
      owner.release()
      this.notifyChanged(s.sessionID)
    }, SETTLING_PROMPT_TIMEOUT_MS)
    owner.cancelTimer.unref?.()
  }

  /** Drop all receipts belonging to an unpublished candidate. The next
   * setup must evaluate the last durable binding, not force another new ID. */
  private forgetDeferredBinding(s: BridgeSession): boolean {
    if (!s.deferredSessionId) return false
    s.deferredSessionId = s.cancelledResumeId = undefined
    s.pendingFreshHandoff = s.forceFreshStart = undefined
    s.sync = undefined
    s.pristine = undefined
    s.profile = s.acpToolsSignature = s.lastModelId = s.lastDispatchedModel = undefined
    s.guidance = undefined
    s.config = undefined
    s.lastModeApplied = undefined
    return true
  }

  private discardReplay(s: BridgeSession, turn: ActiveTurn): void {
    const { proc, acpSessionId } = turn
    turn.stopReplay?.(new SetupSupersededError())
    if (s.proc !== proc || s.acpSessionId !== acpSessionId) return
    if (!this.forgetDeferredBinding(s)) {
      // An in-place catch-up already fenced the old prefix in storage.
      s.forceFreshStart = "retired"
      s.pendingFreshHandoff = undefined
      s.sync = undefined
    }
    s.relayOwner = undefined
    s.proc = undefined
    s.acpSessionId = s.cancelledResumeId = undefined
    if (s.settlingOwner?.turn === turn) s.settlingOwner.release()
    if (turn.stopReplay || turn.dispatchedAt !== undefined) {
      try { proc.notifyCancel(acpSessionId) } catch {}
    }
    this.disposeRetired(proc)
  }

  private cancelTurn(s: BridgeSession, turn: ActiveTurn): void {
    turn.bufferedParts.length = 0
    turn.history = undefined
    const { proc, acpSessionId } = turn
    if (turn.stopReplay || s.deferredSessionId === acpSessionId) return this.discardReplay(s, turn)
    if (s.proc !== proc || s.acpSessionId !== acpSessionId ||
        (s.settlingOwner && s.settlingOwner.turn !== turn)) return
    const owner = s.settlingOwner ?? this.beginPrompt(s, turn)
    this.boundCancellation(s, owner)
    owner.pending++
    const done = () => this.settlePrompt(s, owner)
    try {
      if (proc.isClosed) return done()
      void Promise.resolve(proc.cancel(acpSessionId)).then(done, done)
    } catch { done() }
    finally { this.maybeTrackIdle(s.sessionID) }
  }

  private retireProc(s: BridgeSession, proc: AcpProcess, failure?: {
    acpSessionId: string; notice: string
  }): void {
    this.activeProcs.delete(proc)
    if (this.disposed || this.intentionallyDisposed.has(proc) || s.proc !== proc) return
    // Let replay handle retirement, including a typed rejection already
    // queued from this child's final stdout frame.
    if (s.activeTurn?.stopReplay) return s.activeTurn.stopReplay(new AcpTransportClosedError("process_exit"))
    this.untrackWarmedIdle(s.sessionID)
    const notice = failure?.notice ?? TRANSPORT_LOST
    s.lastError = notice
    s.relayOwner = undefined
    s.proc = undefined
    // Protocol failure retires the transport, not the native session.
    s.acpSessionId = this.forgetDeferredBinding(s) ? undefined : failure?.acpSessionId
    s.acpToolsSignature = undefined
    s.lastModelId = undefined
    s.pendingModelChange = undefined
    s.lastModeApplied = undefined
    s.settlingOwner?.release()
    s.settlingPrompt = undefined
    s.settlingOwner = undefined
    if (failure) {
      // Relinquish ownership before terminating the malformed transport.
      this.intentionallyDisposed.add(proc)
      try { void Promise.resolve(proc.killImmediate()).catch(() => {}) } catch {}
    } else {
      s.stopSetup?.(new AcpTransportClosedError("process_exit"), proc)
    }
    const turn = s.activeTurn
    if (turn) {
      if (s.replayPublication) return
      if (turn.promptSettled && !turn.promptError && !failure) {
        return this.finalizeTurnStop(s, turn)
      }
      return this.failTurn(s, turn, apiFailure(502, notice))
    }
    this.notifyChanged(s.sessionID)
  }

  private recordDetachedStop(
    s: BridgeSession,
    callIds: Set<string>,
    parts: LanguageModelV3StreamPart[],
  ): void {
    const stops = (s.detachedStops ??= [])
    stops.push({ callIds, parts: parts.splice(0) })
    if (stops.length > 8) stops.shift()
  }

  // Only the failing request receives the typed upstream reset hint.
  private stopFailedRequest(
    s: BridgeSession,
    proc: AcpProcess,
    acpSessionId: string,
    message: string,
    kind: "permission" | "quota",
  ): void {
    const turn = s.activeTurn
    if (turn?.proc === proc && turn.history && !turn.history.wasInterrupted && !turn.history.state.interrupted &&
        !turn.partSeq && !turn.hasFollowUp && s.sync?.interrupted) {
      // The server rejected this prompt before any visible work. Remove
      // only our own provisional marker, never a prior tool interruption.
      s.sync = { groups: s.sync.groups }
      void this.runStorageSet(s, acpSessionId, { handoff: !!s.pendingFreshHandoff }).catch(() => {})
    }
    if (kind === "permission") {
      s.lastError = message
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      if (s.proc === proc) {
        this.forgetDeferredBinding(s)
        s.relayOwner = undefined
        s.proc = undefined
        s.acpSessionId = undefined
      }
      s.lastModelId = undefined
      s.pendingModelChange = undefined
      s.lastModeApplied = undefined
      if (s.settlingOwner?.proc === proc) {
        s.settlingOwner.release()
        s.settlingPrompt = undefined
        s.settlingOwner = undefined
      }
      if (!proc.isClosed) {
        try {
          proc.notifyCancel(acpSessionId)
        } catch {}
        try {
          proc.killImmediate()
        } catch {}
      }
    } else {
      s.lastError = message
      if (!proc.isClosed) {
        try {
          proc.notifyCancel(acpSessionId)
        } catch {}
      }
    }
    this.notifyChanged(s.sessionID)
  }

  private rejectReplayTool(s: BridgeSession): void {
    s.activeTurn?.stopReplay?.(new AcpPreflightError("Unexpected tool activity during Antigravity history replay. Your prompt was not sent."))
  }

  /** Draining final stdout is allowed after close; executing tools is not.
   * An already settled turn can still receive a result for a dispatched ID. */
  private liveTurn(s: BridgeSession | undefined, allowSettled = false): ActiveTurn | undefined {
    const turn = s?.activeTurn
    if (!s || !turn || turn.stopReplay || this.disposed || s.resetLock || turn.abortedOnApiError ||
        this.sessions.get(s.sessionID) !== s || s.startGeneration !== turn.generation ||
        !s.proc || s.proc !== turn.proc || !nonBlank(s.acpSessionId) || s.acpSessionId !== turn.acpSessionId ||
        s.proc.isClosed || !this.activeProcs.has(s.proc)) return
    if (turn.promptSettled ? !allowSettled || s.settlingOwner : s.settlingOwner?.turn !== turn) return
    return turn
  }

  private rejectLostRelay(s: BridgeSession, turn: ActiveTurn): void {
    this.rejectPendingMcp(turn, TRANSPORT_LOST)
    // Keep routing IDs until retirement and allow the last stdout reply to
    // settle first. Don't strand a reader if no onExit reaches the bridge.
    if (s.activeTurn !== turn || this.disposed || s.resetLock) return
    setImmediate(() => {
      if (s.activeTurn !== turn || this.disposed || s.resetLock || this.liveTurn(s, true) === turn) return
      if (s.proc === turn.proc && s.acpSessionId === turn.acpSessionId && s.startGeneration === turn.generation) {
        return this.retireProc(s, turn.proc)
      }
      if (s.settlingOwner?.turn === turn) s.settlingOwner.release()
      this.failTurn(s, turn, apiFailure(502, TRANSPORT_LOST))
    })
  }

  private harnessTool(s: BridgeSession, turn: ActiveTurn, name: string): string | undefined {
    const h = turn.harness
    const p = h.provision
    const snap = s.contextSnapshot
    if (!snap || this.liveTurn(s) !== turn ||
        p !== s.relayOwner?.provision || p.proc !== turn.proc ||
        p.agent !== snap.agent || p.catalog.signature !== s.acpToolsSignature) return
    const original = p.catalog.names.get(name)
    if (!original || original !== snap.mcpSafeToOriginal.get(name) || !h.available(original) ||
        !Object.hasOwn(snap.tools, original)) return
    try {
      const info = snap.tools[original]
      if (p.catalog.contracts.get(name) !== JSON.stringify([original, info.description, info.input])) return
      if (harnessSignature(snap.tools) !== snap.toolSignature) return
      this.preflight(s.cwd)
    } catch {
      return
    }
    return original
  }

  private warnHarness(turn: ActiveTurn, reason: HarnessDenial): void {
    const h = turn.harness
    if (reason === "relay_unlisted" || reason === "relay_stale") h.provision.stale = true
    // Never include a name, arguments, session/call IDs or upstream text.
    logNativeTool("harness_denial", reason, null, "blocked")
    if (h.warned) return
    h.warned = true
    this.emitStatus(turn, `${HARNESS_ANOMALY} [${reason}]`)
  }

  // ACP observations describe permission candidates, never execution. There
  // is no shared request ID with HTTP tools/call; do not pair by order, title
  // or arguments, and never hold up an authenticated call for a terminal.
  private observeHarness(s: BridgeSession, turn: ActiveTurn, update: AcpSessionUpdate): void {
    if (this.liveTurn(s) !== turn) return
    const observations = turn.harness.observations
    const id = update.toolCallId
    if (!nonBlank(id)) return this.warnHarness(turn, "invalid_observation")
    const old = observations.get(id)
    const start = update.sessionUpdate === "tool_call"
    const name = start || update.name !== undefined ? update.name : old?.name
    const terminal = ["completed", "failed", "error", "cancelled"].includes(update.status ?? "")
    if (!nonBlank(name) || !name.startsWith(OC_PREFIX) || !turn.harness.provision.catalog.names.has(name.slice(OC_PREFIX.length)) ||
        (start ? observations.has(id) : !old || old.name !== name || old.terminal && !terminal) ||
        (!terminal && update.status !== undefined && update.status !== "pending" && update.status !== "in_progress")) {
      observations.set(id, null)
      return this.warnHarness(turn, "invalid_observation")
    }
    observations.set(id, { name, used: old?.used ?? false, terminal })
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    this.rejectReplayTool(s)
    const turn = this.liveTurn(s)
    if (!turn) {
      return { outcome: "cancelled" }
    }
    const { options: opts, toolCall } = params
    const h = turn.harness
    const id = toolCall?.toolCallId
    const observed = nonBlank(id) ? h.observations.get(id) : undefined
    const deny = (reason: HarnessDenial = "invalid_permission"): AcpPermissionOutcome => {
      // Don't let a later list or corrected request revive a denied ID.
      if (nonBlank(id)) h.observations.set(id, null)
      this.warnHarness(turn, reason)
      return { outcome: "cancelled" }
    }
    if (!Array.isArray(opts) || !toolCall ||
        ![toolCall.name, toolCall.kind, toolCall.title, toolCall.toolCallId].some(nonBlank) ||
        [toolCall.name, toolCall.kind, toolCall.title, toolCall.toolCallId].some(v => v !== undefined && !nonBlank(v)) ||
        (toolCall.locations !== undefined &&
          (!Array.isArray(toolCall.locations) || toolCall.locations.some(loc => !nonBlank(loc?.path))))) {
      return deny()
    }
    const ids = new Set<string>()
    let allowOpt: string | undefined
    let denyOpt: string | undefined
    for (const opt of opts) {
      if (!nonBlank(opt?.optionId) || ids.has(opt.optionId) || (opt.name !== undefined && !nonBlank(opt.name)) ||
          !["allow_once", "reject_once", "allow_always", "reject_always"].includes(opt.kind)) {
        return deny()
      }
      ids.add(opt.optionId)
      if (opt.kind === "allow_once") {
        if (allowOpt) return deny()
        allowOpt = opt.optionId
      } else if (opt.kind === "reject_once") {
        if (denyOpt) return deny()
        denyOpt = opt.optionId
      }
    }
    if (!allowOpt) return deny()
    // This only releases agy's MCP wrapper. The host independently decides
    // whether to run the HTTP request and its denial remains an MCP error.
    if (!observed) return deny("observation_missing")
    if (observed.used || observed.terminal) return deny("observation_spent")
    if (observed.name !== toolCall.name ||
        ("status" in toolCall && toolCall.status !== undefined && toolCall.status !== "pending" && toolCall.status !== "in_progress")) {
      return deny("wrapper_mismatch")
    }
    if (!h.provision.listed) return deny("relay_unlisted")
    if (h.provision !== s.relayOwner?.provision || h.provision.proc !== turn.proc ||
        h.provision.catalog.signature !== s.acpToolsSignature) return deny("relay_stale")
    if (!this.harnessTool(s, turn, observed.name.slice(OC_PREFIX.length))) return deny("tool_unavailable")
    observed.used = true
    return { outcome: "selected", optionId: allowOpt }
  }

  private canAskHarness(turn: ActiveTurn, id?: string): boolean {
    const h = turn.harness
    if (!h.provision.listed) return false
    if (id === undefined) return true
    if (!nonBlank(id)) return false
    const observation = h.observations.get(id)
    return observation === undefined ||
      (observation !== null && !observation.terminal && observation.name === `${OC_PREFIX}${OPENCODE_QUESTION_TOOL}`)
  }

  private async handleElicitation(
    s: BridgeSession,
    params: AcpElicitationRequestParams,
  ): Promise<AcpElicitationResponse> {
    this.rejectReplayTool(s)
    const turn = this.liveTurn(s)
    const owner = s.settlingOwner
    if (!turn) return { action: "cancel" }
    if (params.mode !== "form" || !nonBlank(params.message) || !this.canAskHarness(turn, params.toolCallId) ||
        this.harnessTool(s, turn, OPENCODE_QUESTION_TOOL) !== OPENCODE_QUESTION_TOOL) {
      this.warnHarness(turn, turn.harness.provision.listed ? "invalid_form" : "relay_unlisted")
      return { action: "decline" }
    }
    let bridged
    try {
      bridged = elicitationToQuestions(params)
    } catch {
      return { action: "cancel" }
    }
    if (!bridged) return { action: "decline" }
    const answers = await this.askOpenCodeQuestions(s, bridged.questions, params.toolCallId)
    if (s.settlingOwner !== owner || this.liveTurn(s) !== turn ||
        !this.canAskHarness(turn, params.toolCallId) || !answers) {
      return { action: "cancel" }
    }
    const content = bridged.respond(answers)
    if (!content) return { action: "cancel" }
    return { action: "accept", content }
  }

  recordQuestionToolAnswers(sessionID: string, callId: string, answers: string[][]): void {
    const s = this.sessions.get(sessionID)
    const pending = s?.activeTurn?.pendingMcpCalls.get(callId)
    if (this.disposed || !s || !pending?.userQuestion || !pending.emittedToOpenCode || pending.resolved) return
    const recorded = s.questionAnswers ??= new Map<string, string[][]>()
    recorded.set(callId, answers.map(row => [...row]))
    if (recorded.size > 64) recorded.delete(recorded.keys().next().value!)
  }

  /**
   * Asks through OpenCode's native `question` tool by emitting a tool call in
   * the active turn, like a relayed MCP call. Resolves with one answer list per
   * question, or `undefined` when the question is unavailable or dismissed.
   */
  private async askOpenCodeQuestions(
    s: BridgeSession,
    questions: readonly OpenCodeQuestion[],
    toolCallIdHint?: string,
  ): Promise<string[][] | undefined> {
    const turn = this.liveTurn(s)
    if (!turn || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      return undefined
    }
    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        contract: turn.harness.provision.catalog.contracts.get(OPENCODE_QUESTION_TOOL),
        emittedToOpenCode: false,
        resolved: false,
        resolve,
        userQuestion: true,
        elicitationId: toolCallIdHint,
      })
      this.scheduleFlushToolCalls(s, turn)
    })
    const answers = s.questionAnswers?.get(toolCallId)
    s.questionAnswers?.delete(toolCallId)
    if (!s.questionAnswers?.size) s.questionAnswers = undefined
    if (result.isError) return undefined
    return answers ?? parseQuestionToolAnswers(result.content.flatMap(c => c.type === "text" ? [c.text] : []).join("\n"), questions)
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const s = this.sessions.get(sessionID)
    if (s) this.rejectReplayTool(s)
    const turn = this.liveTurn(s)
    if (!s || !turn) {
      return {
        content: [{ type: "text", text: "No active Antigravity turn to execute OpenCode tool." }],
        isError: true,
      }
    }

    const openCodeToolName = this.harnessTool(s, turn, mcpToolName)
    if (!openCodeToolName) return { content: [{ type: "text", text: TOOL_UNAVAILABLE }], isError: true }
    // Keep arguments intact. The host owns schema decoding and permissions;
    // the bridge fences the actual registration again at flush instead.
    const toolCallId = `oc_relay_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`

    return new Promise<McpCallToolResult>((resolve) => {
      const entry: PendingMcpCall = {
        toolCallId,
        mcpName: mcpToolName,
        openCodeToolName,
        args,
        contract: turn.harness.provision.catalog.contracts.get(mcpToolName),
        emittedToOpenCode: false,
        resolved: false,
        resolve,
      }
      turn.pendingMcpCalls.set(toolCallId, entry)

      const onAbort = () => {
        if (!entry.resolved) {
          entry.resolved = true
          entry.abortCleanup = undefined
          turn.pendingMcpCalls.delete(toolCallId)
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) return
    turn.flushTimer = setImmediate(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    })
  }

  private tryFlushToolCalls(
    s: BridgeSession,
    turn: ActiveTurn,
  ): void {
    if (this.liveTurn(s, true) !== turn) {
      this.rejectLostRelay(s, turn)
      return
    }
    // Don't detach the reader for another tool batch before writes drain.
    if (!turn.controller || turn.writingSteers || turn.promptSettled) return
    const unsent = [...turn.pendingMcpCalls.values()].filter(call => {
      if (call.emittedToOpenCode) return false
      if ((!call.userQuestion || this.canAskHarness(turn, call.elicitationId)) &&
          call.contract === turn.harness.provision.catalog.contracts.get(call.mcpName) &&
          this.harnessTool(s, turn, call.mcpName) === call.openCodeToolName) return true
      turn.pendingMcpCalls.delete(call.toolCallId)
      call.abortCleanup?.()
      call.resolved = true
      call.resolve({ content: [{ type: "text", text: TOOL_UNAVAILABLE }], isError: true })
      return false
    })

    if (!unsent.length) return
    this.closeOpenBlocks(turn)

    for (const call of unsent) {
      call.emittedToOpenCode = true
      turn.dispatchedCallIds.add(call.toolCallId)
      const jsonInput = JSON.stringify(call.args ?? {})
      this.emitPart(turn, {
        type: "tool-input-start",
        id: call.toolCallId,
        toolName: call.openCodeToolName,
        providerExecuted: false,
      })
      this.emitPart(turn, {
        type: "tool-input-delta",
        id: call.toolCallId,
        delta: jsonInput,
      })
      this.emitPart(turn, {
        type: "tool-input-end",
        id: call.toolCallId,
      })
      this.emitPart(turn, {
        type: "tool-call",
        toolCallId: call.toolCallId,
        toolName: call.openCodeToolName,
        input: jsonInput,
        providerExecuted: false,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }

    const finishReason: LanguageModelV3FinishReason = {
      unified: "tool-calls",
      raw: "tool_calls",
    }
    this.emitPart(turn, {
      type: "finish",
      finishReason,
      usage: buildUsage(),
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    const ctrl = this.detachController(turn)
    turn.visible = false
    // A local tool roundtrip is not a new ACP dispatch. If no meaningful
    // update arrived before it, don't time the continuation as the first one.
    if (turn.dispatchedAt !== undefined && s.firstUpdateMs === undefined) {
      turn.dispatchedAt = undefined
    }
    this.notifyChanged(s.sessionID)
    try {
      ctrl?.close()
    } catch {}
  }

  private detachController(turn: ActiveTurn): ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined {
    const ctrl = turn.controller
    turn.controller = undefined
    const cleanup = turn.controllerCleanup
    turn.controllerCleanup = undefined
    cleanup?.()
    return ctrl
  }

  private createBoundStream(
    s: BridgeSession,
    turn: ActiveTurn,
    abortSignal: AbortSignal | undefined,
    onStart: (controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>) => void | Promise<void>,
    readerRequest?: number,
  ): ReadableStream<LanguageModelV3StreamPart> {
    let stepController: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        stepController = controller
        turn.controller = controller
        controller.enqueue({ type: "stream-start", warnings: [] })
        if (abortSignal) {
          const onAbort = () => {
            if (s.activeTurn === turn && turn.controller === stepController) {
              void this.handleInterrupt(s.sessionID, "Aborted", { request: readerRequest })
            }
          }
          if (abortSignal.aborted) {
            return onAbort()
          } else {
            abortSignal.addEventListener("abort", onAbort, { once: true })
            turn.controllerCleanup = () => abortSignal.removeEventListener("abort", onAbort)
          }
        }
        return onStart(controller)
      },
      cancel: () => {
        if (s.activeTurn === turn && turn.controller === stepController) {
          void this.handleInterrupt(s.sessionID, "Stream cancelled", { request: readerRequest })
        }
      },
    })
  }

  private emitPart(turn: ActiveTurn, part: LanguageModelV3StreamPart): void {
    if (part.type === "tool-call" ||
        (part.type === "text-delta" && part.delta.trim())) turn.visible = true
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private emitStatus(turn: ActiveTurn, text: string): void {
    this.closeOpenBlocks(turn)
    const id = `t_${++turn.partSeq}`
    const providerMetadata = { [ACP_PROVIDER_ID]: { localStatus: true } }
    this.emitPart(turn, { type: "text-start", id, providerMetadata })
    this.emitPart(turn, { type: "text-delta", id, delta: text })
    this.emitPart(turn, { type: "text-end", id, providerMetadata })
  }

  private closeOpenBlocks(turn: ActiveTurn): void {
    if (turn.openReasoningId) {
      const id = turn.openReasoningId
      turn.openReasoningId = undefined
      this.emitPart(turn, {
        type: "reasoning-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    if (turn.openTextId) {
      const id = turn.openTextId
      turn.openTextId = undefined
      this.emitPart(turn, {
        type: "text-end",
        id,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
  }

  private finishControllerWithError(turn: ActiveTurn, error: Error): void {
    const ctrl = this.detachController(turn)
    if (!ctrl) {
      turn.bufferedParts.push({ type: "error", error })
      return
    }
    try {
      ctrl.enqueue({ type: "error", error })
      ctrl.close()
    } catch {}
  }

  handleSessionRenamed(sessionID: string): void {
    this.sessions.get(sessionID)?.titleUpdating?.abort()
  }

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (s.activeTurn?.stopReplay && !isConfigUpdate(update)) {
      if (kind === "tool_call" || kind === "tool_call_update") this.rejectReplayTool(s)
      return
    }
    if (isConfigUpdate(update)) {
      if (s.resetLock) return
      if (!s.config) return
      const previousMode = s.reportedMode ?? s.mode
      const previousError = s.lastError
      const requested = s.modeChangeFailed ?? s.mode
      try {
        const before = s.config.advertisedEfforts
        if (applyConfigUpdate(s.config, update)) {
          s.lastModeApplied = undefined
          s.lastModelId = undefined
        }
        this.publishEfforts(s.config, before)
        const observed = kind === "current_mode_update" ? update.currentModeId :
          findConfigOption(update.configOptions, "mode")?.currentValue
        // In-flight mutations verify the newest list after their RPC.
        if (!s.startLock && !s.pendingModelChange) {
          confirmMode(s, s.config, requested)
          // Metadata-free legacy assertions are permissive, not confirmation.
          if (s.modeChangeFailed && observed === requested) {
            s.mode = requested
            clearModeFailure(s)
          }
        }
      } catch {
        s.lastModeApplied = undefined
        s.lastModelId = undefined
        s.modeChangeFailed = requested
        s.lastError = MODE_FAILED
      }
      if (previousMode !== (s.reportedMode ?? s.mode) || previousError !== s.lastError) this.notifyChanged(s.sessionID)
      return
    }
    if (kind === "session_info_update" && typeof update.title === "string" && update.title.trim()) {
      const title = update.title.trim()
      if (s.lastTitleSent !== title && !s.titleUpdating) {
        // Only replace OpenCode's placeholder title, never one the user set, and remember the
        // suggestion only once the update succeeded so a failed update can be retried.
        const pending = s.titleUpdating = new AbortController()
        Effect.runFork(
          Effect.suspend(() => this.ctx.session.get({ sessionID: s.sessionID as any })).pipe(
            Effect.flatMap((info) => {
              if (!info || typeof info !== "object" || pending.signal.aborted || s.titleUpdating !== pending ||
                  !isDefaultSessionTitle(info.title, info.time?.created)) {
                return Effect.void
              }
              return this.ctx.session.update({ sessionID: s.sessionID as any, title }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    if (!pending.signal.aborted) s.lastTitleSent = title
                  }),
                ),
              )
            }),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                if (s.titleUpdating === pending) s.titleUpdating = undefined
              }),
            ),
          ), { signal: pending.signal },
        )
      }
      return
    }

    if (kind === "usage_update") {
      const { used, size } = update
      const measurement = typeof used === "number" && Number.isSafeInteger(used) && used >= 0 &&
        typeof size === "number" && Number.isSafeInteger(size) && size > 0 && used <= size
        ? { contextUsed: used, contextSize: size } : undefined
      if (measurement?.contextUsed !== s.occupancy?.contextUsed || measurement?.contextSize !== s.occupancy?.contextSize) {
        s.occupancy = measurement
        this.notifyChanged(s.sessionID)
      }
      if (typeof used === "number" && Number.isFinite(used) && used >= 0 &&
          (size === undefined || (typeof size === "number" && Number.isFinite(size) && size > 0 && used <= size))) {
        s.lastContextUsed = used
      }
      const current = this.liveTurn(s)
      if (current) {
        const { cost } = update
        const metadata: NonNullable<LanguageModelV3Usage["raw"]> = current.usageMetadata ?? {}
        if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
          metadata.acpContextSize = size
          const catalog = this.cache.models ?? this.catalog
          const model = catalog.find(m => m.id === current.modelID)
          if (model && model.contextWindow !== size) {
            this.publishCatalog(catalog.map(m => m === model ? { ...m, contextWindow: size } : m))
          }
        }
        if (cost && typeof cost === "object" && "amount" in cost && "currency" in cost &&
            typeof cost.amount === "number" && Number.isFinite(cost.amount) && cost.amount >= 0 &&
            typeof cost.currency === "string" && /^(?:[A-Z]{3}|credits)$/.test(cost.currency)) {
          // Cumulative session observation, not a charge for this host step.
          metadata.acpSessionCost = { amount: cost.amount, currency: cost.currency }
        }
        if (Object.keys(metadata).length) current.usageMetadata = metadata
      }
      return
    }

    const turn = s.activeTurn
    if (!turn) return
    if (s.resetLock || turn.abortedOnApiError || turn.promptSettled) return
    if (turn.dispatchedAt !== undefined && s.firstUpdateMs === undefined && isMeaningfulFirstResponseUpdate(update)) {
      s.firstUpdateMs = elapsed(turn.dispatchedAt)
      this.notifyChanged(s.sessionID)
    }

    if (kind === "agent_thought_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      if (turn.openTextId) {
        const tid = turn.openTextId
        turn.openTextId = undefined
        this.emitPart(turn, {
          type: "text-end",
          id: tid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openReasoningId) {
        turn.openReasoningId = `r_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "reasoning-start",
          id: turn.openReasoningId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "reasoning-delta",
        id: turn.openReasoningId,
        delta: text,
      })
      return
    }

    if (kind === "agent_message_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      if (turn.history) {
        turn.history.output += text
        if (validMessageID(update.messageId)) turn.history.messageId = update.messageId
      }

      if (turn.openReasoningId) {
        const rid = turn.openReasoningId
        turn.openReasoningId = undefined
        this.emitPart(turn, {
          type: "reasoning-end",
          id: rid,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      if (!turn.openTextId) {
        turn.openTextId = `t_${++turn.partSeq}`
        this.emitPart(turn, {
          type: "text-start",
          id: turn.openTextId,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
      this.emitPart(turn, {
        type: "text-delta",
        id: turn.openTextId,
        delta: text,
      })
      return
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      this.observeHarness(s, turn, update)
    }
  }

  private settleDelivery(s: BridgeSession, owner: PromptOwner): Promise<void> | undefined {
    const { proc, acpSessionId } = owner
    if (this.disposed || s.resetLock || s.settlingOwner !== owner ||
        s.startGeneration !== owner.generation || s.proc !== proc || s.acpSessionId !== acpSessionId ||
        !this.activeProcs.has(proc)) return
    // At least once for context, never auto-retry a prompt. Until the first
    // RPC succeeds AND this write commits, a crash leaves history pending.
    if (s.deferredSessionId || !s.pendingFreshHandoff || s.activeTurn !== owner.turn) return
    s.pendingFreshHandoff = undefined
    return this.runStorageSet(s, acpSessionId, { handoff: false }).then(() => undefined, () => {
      // Both attempts failed. Keep history pending for the next explicit
      // turn rather than losing context or retrying a delivered prompt.
      if (s.settlingOwner === owner) s.pendingFreshHandoff = true
    })
  }

  private settlePrompt(s: BridgeSession, owner: PromptOwner): void {
    if (--owner.pending || s.settlingOwner !== owner) return
    const { turn, proc } = owner
    // An adopted proc may not be registered on the session. A replaced or
    // retiring proc, however, must leave release to the cleanup owner.
    if ((s.proc && s.proc !== proc) || this.intentionallyDisposed.has(proc)) return
    owner.release()
    this.maybeTrackIdle(s.sessionID)
    if (s.activeTurn !== turn || this.disposed || s.resetLock || s.startGeneration !== owner.generation) return
    turn.promptSettled = true
    // A rejected background steer has no stop of its own. Only after *all*
    // writes and replies drain may the previous dispatch own the stop again.
    // Never reach past a cancelled steer to manufacture a successful answer.
    const prior = owner.stopCandidate
    if (turn.unconfirmedBackground && !turn.promptResult && prior.result && prior.dispatch < owner.dispatched &&
        prior.result.stopReason !== "cancelled") turn.promptResult = prior.result
    if (!s.modeChangeFailed) s.lastError = null
    // A parked reader can reattach just before the old RPC settles. The
    // continuation still owns its project check and any follow-up dispatch.
    if (turn.controller && !turn.writingSteers && !turn.dispatchedCallIds.size) return this.finalizeTurnStop(s, turn)

    // An already dispatched step can outlive the last reply. Keep its IDs
    // for routing, not an undispatched relay that now has no ACP caller.
    if (turn.flushTimer) clearImmediate(turn.flushTimer)
    turn.flushTimer = undefined
    for (const [id, call] of turn.pendingMcpCalls) {
      if (call.emittedToOpenCode) continue
      turn.pendingMcpCalls.delete(id)
      try { call.abortCleanup?.() } catch {}
      call.abortCleanup = undefined
      if (call.resolved) continue
      call.resolved = true
      call.resolve({ content: [{ type: "text", text: "Turn ended before OpenCode tool dispatch." }], isError: true })
    }
    this.notifyChanged(s.sessionID)
  }

  private promptFailed(s: BridgeSession, owner: PromptOwner, err: unknown, followUp?: SteerWrite): void {
    if (s.settlingOwner !== owner || this.disposed || s.resetLock || s.startGeneration !== owner.generation) return
    const { turn, proc, acpSessionId } = owner
    const active = s.activeTurn === turn
    if (err instanceof AcpProtocolError) {
      // A malformed reply cannot tell us whether the prompt landed. Retire
      // even a yielded owner; keep pending context, never replay a prompt.
      this.retireProc(s, proc, { acpSessionId, notice: err.message })
      return
    }
    if (err instanceof AcpTransportClosedError) {
      if (active) this.retireProc(s, proc)
      return
    }
    const error = requestFailure(err, followUp ? STEER_UNCONFIRMED : INCOMPLETE)
    const kind = classifyRequestError(err)
    if (kind) {
      // Replies can arrive after cancellation, and in any order. Apply each
      // severity at most once, before releasing the shared barrier.
      if (turn.requestFailure === "permission" || turn.requestFailure === kind ||
          s.proc !== proc || s.acpSessionId !== acpSessionId || !this.activeProcs.has(proc)) return
      if (active) turn.heldStep?.finish("halt")
      turn.abortedOnApiError = true
      turn.requestFailure = kind
      this.stopFailedRequest(s, proc, acpSessionId, error.message, kind)
      if (!active) return
      this.failTurn(s, turn, error)
      if (kind === "quota" && s.settlingOwner === owner) this.boundCancellation(s, owner)
      return
    }
    // -32603 is not proof that the peer never consumed this input. Don't
    // replay it or cancel an independent live prompt. Keep the rejection in
    // diagnostics and warn on completion; typed errors above still win.
    if (followUp?.background === "overlap" && followUp.confirmed &&
        (err as { acpCode?: unknown } | null)?.acpCode === -32603 && error.message === STEER_UNCONFIRMED) {
      turn.unconfirmedBackground = true
      return
    }
    if (!active) return
    turn.promptError = error
    const stop = () => {
      if (s.activeTurn !== turn) return
      this.failTurn(s, turn, error)
      if (turn.hasFollowUp) this.cancelTurn(s, turn)
      this.maybeTrackIdle(s.sessionID)
    }
    // Keep the host's real, completed tool result if an earlier prompt
    // failed while the follow-up write was still draining.
    if (!followUp && turn.heldStep?.fail) return turn.heldStep.fail(stop)
    stop()
  }

  private trackReply(
    s: BridgeSession, owner: PromptOwner, reply: Promise<AcpPromptResult>, followUp?: SteerWrite,
  ): void {
    const steerDiag = followUp?.tracker
    owner.pending++
    const dispatch = ++owner.dispatched
    const { turn } = owner
    if (followUp?.background) owner.pendingBackground++
    const claimStop = (result?: AcpPromptResult) => {
      turn.steerDiagItem?.noteSupersededByNewDispatch()
      turn.steerDiagItem = undefined
      owner.stopCandidate = { dispatch, result }
    }
    if (followUp?.background !== "overlap") claimStop()
    void reply.then(
      async (result) => {
        if (followUp?.background) owner.pendingBackground--
        const stopReason = result?.stopReason
        if (!validStop(stopReason)) {
          const turnActive = s.settlingOwner === owner && !this.disposed && !s.resetLock &&
            s.startGeneration === owner.generation && s.activeTurn === turn
          this.promptFailed(s, owner, undefined, followUp)
          steerDiag?.noteReplyInvalidStop(stopReason, turnActive)
          return this.settlePrompt(s, owner)
        }
        // The stream's winning stop may belong to a later steer, even when
        // the original reply arrives last. It cannot acknowledge that RPC.
        if (!followUp && s.settlingOwner === owner && s.activeTurn === turn) {
          turn.originalStop = stopReason
          if (!turn.abortedOnApiError && stopReason !== "cancelled") {
            const commit = this.settleDelivery(s, owner)
            if (commit) await commit
          }
        }
        const active = s.settlingOwner === owner && s.activeTurn === turn
        // A rejection is not a replacement stop. Only a valid reply from
        // a later dispatch can supersede a provisional cancellation.
        if (active && dispatch > owner.lastValidReply) {
          owner.lastValidReply = dispatch
          turn.provisionalCancellation?.noteReplySuperseded("cancelled")
          turn.provisionalCancellation = undefined
        }
        // Keep the winning diagnostic open with its candidate. A later
        // background rejection can leave this reply in charge at settlement.
        const candidate = active && dispatch >= owner.stopCandidate.dispatch
        if (candidate) claimStop(result)
        if (followUp && stopReason === "cancelled") {
          if (dispatch < owner.lastValidReply) steerDiag?.noteReplySuperseded(stopReason)
          else if (!active) steerDiag?.noteLateCallback()
          else if (dispatch === owner.dispatched) {
            this.promptFailed(s, owner, "cancelled", followUp)
            steerDiag?.noteFinalReplyCancelled()
          } else turn.provisionalCancellation = steerDiag
        } else if (candidate) {
          if (dispatch === owner.dispatched) turn.promptResult = result
          turn.steerDiagItem = steerDiag
          steerDiag?.noteReplyAccepted(stopReason)
        } else if (steerDiag) {
          if (dispatch !== owner.dispatched) steerDiag.noteReplySuperseded(stopReason)
          else steerDiag.noteLateCallback()
        }
        this.settlePrompt(s, owner)
      },
      (error) => {
        if (followUp?.background) owner.pendingBackground--
        const settlingActive = s.settlingOwner === owner && !this.disposed && !s.resetLock &&
          s.startGeneration === owner.generation
        const turnActive = settlingActive && s.activeTurn === turn
        this.promptFailed(s, owner, error, followUp)
        steerDiag?.noteReplyRejected(error, { turnActive, settlingActive })
        this.settlePrompt(s, owner)
      },
    )
  }

  private resumeTurn(
    s: BridgeSession,
    turn: ActiveTurn,
    results: ReturnType<typeof extractToolResultsFromPrompt>,
    delivery: Delivery | undefined,
    target: ReturnType<typeof resolveAcpModelTarget>,
    options: LanguageModelV3CallOptions,
  ): ReadableStream<LanguageModelV3StreamPart> {
    const { proc, acpSessionId } = turn
    // Fence incomplete HTTP bodies even when the same prompt spans steps.
    // Fully received calls stay queued for the normal flush-time recheck.
    if (s.settlingOwner?.turn === turn) s.settlingOwner.harnessStep = {}
    return this.createBoundStream(s, turn, options.abortSignal, async (controller) => {
      for (const part of turn.bufferedParts.splice(0)) controller.enqueue(part)
      const current = () => {
        if (turn.controller !== controller) return false
        if (this.liveTurn(s, true) === turn) return true
        this.rejectLostRelay(s, turn)
        return false
      }
      // Publish ownership before the async project check. A competing reader
      // must not take these IDs while the host result is held.
      if (turn.dispatchedCallIds.size && results.size) {
        let resolve!: (resumable: boolean) => void
        const held: NonNullable<ActiveTurn["heldStep"]> = {
          done: new Promise<boolean>(done => { resolve = done }),
          finish(outcome) {
            if (turn.heldStep !== held) return
            turn.heldStep = undefined
            // A breaker must halt immediately, even before the last write
            // drains. It is not a failure of the already completed tool.
            if (outcome !== "discard") returnToolResults(turn, results, delivery)
            resolve(outcome === "resume")
          },
        }
        turn.heldStep = held
      }
      if (!current()) return
      const reject = (message: string) => {
        if (!current()) return
        if (delivery) this.steering.refuseUnsent(s.sessionID, delivery.request)
        this.failTurn(s, turn, apiFailure(422, message))
        this.cancelTurn(s, turn)
      }
      const available = stepTools(options)
      turn.harness.called.clear()
      turn.harness.available = () => false
      turn.writingSteers = true
      for (const observation of turn.harness.observations.values()) {
        if (observation) observation.used = true
      }
      try {
        if (turn.primary && !delivery) throw new AcpPreflightError(HARNESS_CONTEXT_FAILED)
        this.commitHarnessContext(s, delivery)
        if (await this.sessionDirectory(s) !== s.cwd) throw new AcpPreflightError(PROJECT_CHANGED)
        if (!current()) return
        this.preflight(s.cwd)
        if (!delivery?.unverified) turn.harness.available = available
      } catch (err) {
        // Do not release host results to a project we could not verify.
        turn.heldStep?.finish("discard")
        return reject(err instanceof AcpPreflightError ? err.message : HARNESS_CONTEXT_FAILED)
      }
      if (turn.history) {
        // Returning the host result does not certify rewritten history.
        // Once the dispatched prefix stops matching, no later tool step
        // in this turn can repair it, even if the edit is reverted.
        const frame = delivery?.frame
        const { state, wasInterrupted } = turn.history
        if (frame && !delivery.unverified && decision(frame, state).start) {
          turn.history = { state: snapshot(frame, state), output: "",
            settled: frame.groups.at(-1)?.settled !== false, wasInterrupted }
        } else state.interrupted = true
      }
      const release = () => {
        if (!current()) return
        turn.writingSteers = false
        if (turn.heldStep) turn.heldStep.finish("resume")
        else returnToolResults(turn, results, delivery)
        if (turn.promptSettled) return this.finalizeTurnStop(s, turn)
        if (!turn.flushTimer && turn.pendingMcpCalls.size) this.scheduleFlushToolCalls(s, turn)
      }
      if (delivery?.unverified) return reject(DELIVERY_UNAVAILABLE)
      // A completed step owns its results during preflight even without a
      // steer. Only new, verified inputs below can install a handoff gate.
      if (!delivery || !delivery.inputs.length) return release()

      const trackBatch = (freshOwner: boolean) => {
        try {
          if (turn.primary && isSteerDiagEnabled(this.notifyDiagOptions?.env)) {
            return createSteerBatchTracker({
              sessionID: s.sessionID, freshOwner, hadHeldStep: Boolean(turn.heldStep),
              items: delivery.inputs.map((input, i) => {
                const cls = delivery.inputClassifications.get(delivery.ids[i])
                const origin = cls?.origin ?? delivery.inputOrigins[i] ?? "unknown"
                const human = cls?.human ?? (origin === "user")
                const hasAttachment = Array.isArray(input.content) && input.content.some(p => p.type === "file")
                return { origin, human, hasAttachment }
              }),
            }, this.notifyDiagOptions)
          }
        } catch {
          // Diagnostic metadata must never prevent delivery.
        }
      }
      // A local refusal is not a failed transport write. Keep the real tool
      // results flowing to their owner, but never replay refused inputs.
      const configured = () => configurationReady(s, target) &&
        s.lastDispatchedModel === turn.modelID && turn.modelID === target.baseModelId
      const skillError = delivery.skillError
      const refusal = skillError != null ? { reason: "preflight_skill_error" as const, message: skillError }
        : proc.supportsImages === false && hasImage(delivery.inputs) ? {
          reason: "preflight_image_unsupported" as const,
          message: "This agent does not support image attachments. Remove the image before resending.",
        } : !configured() ? {
          reason: "preflight_config_changed" as const,
          message: "The model or mode configuration changed. Check your selection and resend.",
        } : this.liveTurn(s, true) !== turn ? { reason: "preflight_transport_lost" as const, message: TRANSPORT_LOST } : undefined
      if (refusal?.message) {
        const batch = trackBatch(!s.settlingOwner)
        if (batch) for (const i of delivery.inputs.keys()) {
          batch.item(i).finishNotDispatched("preflight_refusal", refusal.reason)
        }
        return reject(`Your follow-up was not sent. ${refusal.message}`)
      }
      // Only a new owner resets timing, context usage and metadata.
      turn.promptResult = undefined
      const freshOwner = !s.settlingOwner
      if (freshOwner) {
        turn.usageMetadata = undefined
        s.lastContextUsed = undefined
        turn.dispatchedAt = performance.now()
        s.firstUpdateMs = undefined
      }
      const owner = s.settlingOwner ?? this.beginPrompt(s, turn)
      turn.promptSettled = false
      turn.hasFollowUp = true
      const steerBatch = trackBatch(freshOwner)
      const writeEntries: SteerWrite[] = []
      for (const [i, input] of delivery.inputs.entries()) {
        if (!current()) {
          if (steerBatch) for (let j = i; j < delivery.inputs.length; j++) {
            steerBatch.item(j).finishNotDispatched("mid_batch_aborted", "turn_inactive")
          }
          break
        }
        // The first input passed preflight above. A synchronous update during
        // a write can invalidate the rest; fence only the still-unsent IDs.
        if (i && (!configured())) {
          if (steerBatch) for (let j = i; j < delivery.inputs.length; j++) {
            steerBatch.item(j).finishNotDispatched("mid_batch_config_changed", "preflight_config_changed")
          }
          reject("Antigravity ACP configuration changed. Remaining follow-ups were not sent. Please resend them.")
          break
        }
        this.steering.sent(s.sessionID, [delivery.ids[i]])
        let reply: Promise<AcpPromptResult>
        let write: Promise<void> | undefined
        const blocks = buildThinAcpPromptBlocks([input])
        const itemTracker = steerBatch?.item(i)
        itemTracker?.recordDispatch()
        let syncThrow = false
        try {
          reply = proc.prompt(acpSessionId, blocks, {
            onWrite: (written: Promise<void>) => { write = written },
          })
        } catch (err) {
          syncThrow = true
          reply = Promise.reject(err)
        }
        if (write === undefined) itemTracker?.markMissingWriteReceipt(syncThrow)
        const cls = delivery.inputClassifications.get(delivery.ids[i])
        const background = turn.primary && cls?.human === false && (cls.origin === "system" || cls.origin === "synthetic")
        const entry: SteerWrite = {
          write: write ?? Promise.reject(new Error("Steer write not confirmed")),
          missingReceipt: write === undefined, syncThrow, tracker: itemTracker,
          background: !background ? undefined : !freshOwner && turn.heldStep && !syncThrow ? "overlap" : "standalone",
          confirmed: false,
        }
        this.trackReply(s, owner, reply, entry)
        writeEntries.push(entry)
      }
      // Flush every follow-up before releasing MCP. A peer may queue prompts
      // behind the waiting tool, so replies gate settlement, not this result.
      let remaining = writeEntries.length
      owner.pending += remaining
      const held = turn.heldStep
      let deferredFailure: (() => void) | undefined
      if (held) held.fail = stop => { deferredFailure = stop }
      for (const entry of writeEntries) {
        const { write, missingReceipt, syncThrow, tracker } = entry
        void write.then(
          () => {
            entry.confirmed = true
            tracker?.noteWriteConfirmed()
            if (--remaining === 0 && turn.heldStep === held) {
              if (!deferredFailure) release()
              else if (current()) deferredFailure() // failTurn returns the completed result before stopping.
            }
            this.settlePrompt(s, owner)
          },
          (writeErr) => {
            const active = current()
            // A reply can beat its write. Preserve the more specific failure
            // before failTurn closes any accepted stop.
            try { tracker?.noteWriteFailed({ missingReceipt, syncThrow, err: writeErr, turnActive: active }) } catch {}
            if (active) {
              this.failTurn(s, turn, apiFailure(502, STEER_UNCONFIRMED))
              this.cancelTurn(s, turn)
            }
            this.settlePrompt(s, owner)
          },
        )
      }
      if (freshOwner) this.notifyChanged(s.sessionID)
    }, delivery?.request)
  }

  private saveCheckpoint(s: BridgeSession, turn: ActiveTurn, state: RecordState): void {
    const { guidance } = turn.dispatch
    const promoted = guidance.pending && !state.interrupted && state.groups.length
      ? { agent: guidance.agent, baseline: guidance.pending, at: state.groups.length } : undefined
    s.sync = state
    // A failed or superseded checkpoint must leave the update pending.
    void this.runStorageSet(s, turn.acpSessionId, {
      handoff: !!s.pendingFreshHandoff, sync: state, guidance: promoted ?? guidance,
      guard: () => s.sync === state && this.ownsDispatch(s, turn),
      commit: () => { if (promoted) s.guidance = promoted },
    }).catch(() => {
      if (s.sync === state) s.lastError = "Could not save the Antigravity checkpoint. Reopen may require a history rebuild."
    })
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    if (s.replayPublication) return
    const stopReason = turn.promptResult?.stopReason
    if (!validStop(stopReason) || turn.promptError) {
      this.finishSteerDiag(turn, false, stopReason)
      return this.failTurn(s, turn, apiFailure(502, turn.hasFollowUp ? STEER_UNCONFIRMED : INCOMPLETE))
    }
    const detached = !turn.controller && turn.dispatchedCallIds.size ? new Set(turn.dispatchedCallIds) : undefined
    this.clearTurnWaits(s, turn, "Turn ended before OpenCode tool dispatch.")
    this.closeOpenBlocks(turn)
    let checkpoint: RecordState | undefined
    if (turn.history && s.proc === turn.proc && s.acpSessionId === turn.acpSessionId &&
        !s.resetLock && s.startGeneration === turn.generation && !this.disposed) {
      const { state, output, messageId, settled } = turn.history
      if (stopReason !== "end_turn" || !settled || turn.unconfirmedBackground ||
          (turn.dispatch.guidance.pending && turn.originalStop !== "end_turn")) state.interrupted = true
      if (output) state.groups.push(replyCheckpoint(output, !state.interrupted && !turn.hasFollowUp ? messageId : undefined))
      checkpoint = state
    }
    if (s.deferredSessionId === turn.acpSessionId) {
      if (turn.originalStop === "end_turn" && stopReason === "end_turn" && !turn.unconfirmedBackground && !checkpoint?.interrupted &&
          (!turn.history || checkpoint)) {
        // Only this reader receives a publication failure. A joiner waits
        // for rollback, then selects a binding afresh without retrying it.
        let committed = true
        const write = this.publishReplay(s, turn, checkpoint).catch(() => { committed = false })
        // Include terminal routing in the barrier, not only the storage RPC.
        s.replayPublication = this.trackStart(s, write).then(() => {
          s.replayPublication = undefined
          if (s.activeTurn !== turn || s.resetLock || this.disposed) return
          if (!committed) {
            if (detached) for (const id of detached) turn.dispatchedCallIds.add(id)
            this.failTurn(s, turn, apiFailure(502, "Antigravity answered but its session could not be saved. Check the result before resending."))
            return
          }
          this.emitTurnStop(s, turn, stopReason, detached)
        })
        return
      }
      this.discardReplay(s, turn)
    } else if (checkpoint) {
      this.saveCheckpoint(s, turn, checkpoint)
    }
    this.emitTurnStop(s, turn, stopReason, detached)
  }

  private emitTurnStop(s: BridgeSession, turn: ActiveTurn, stopReason: string, detached?: Set<string>): void {
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" ? "length" : "stop"

    const local = turn.primary && !turn.visible
    if (turn.unconfirmedBackground) {
      const warning = "Antigravity ACP could not confirm delivery of a background update."
      this.emitStatus(turn, local ? `${warning} No text response was received.` : `\n\n${warning} This answer may not reflect it.`)
    } else if (local) this.emitStatus(turn, "Antigravity ACP finished without a text response.")
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason },
      usage: primaryUsage(s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } },
    })
    this.finishSteerDiag(turn, true, stopReason)

    if (detached) this.recordDetachedStop(s, detached, turn.bufferedParts)
    turn.bufferedParts.length = 0
    turn.history = undefined
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
      this.maybeTrackIdle(s.sessionID)
    }
    this.notifyChanged(s.sessionID)
  }

  private createImmediateStopStream(rawFinish: string): ReadableStream<LanguageModelV3StreamPart> {
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(),
          providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } },
        })
        controller.close()
      },
    })
  }

  private errorStream(error: APICallError): ReadableStream<LanguageModelV3StreamPart> {
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({ type: "error", error })
        controller.close()
      },
    })
  }

  snapshotAuxiliaryHistory(
    kind: "generate" | "compaction",
    messages: readonly SessionRequestMessage[],
  ): AuxiliaryHistorySnapshot | undefined {
    const copy = messages.map(m => ({ ...m, content: [...m.content] })) as SessionRequestMessage[]
    sanitizeForAcpModel(copy)
    if (kind === "generate" && (copy.length < 2 || copy.at(-1)?.role !== "user")) return
    const historyRows = kind === "generate" ? copy.slice(0, -1) : copy
    const groups = buildAuxiliaryHistory(historyRows)
    return groups.length ? { groups } : undefined
  }

  stageAuxiliaryFork(
    kind: "generate" | "compaction",
    agent: string | undefined,
    snapshot: AuxiliaryHistorySnapshot,
    renderedMessages: readonly SessionRequestMessage[],
  ): number | undefined {
    if (this.disposed) return
    if (kind === "generate" && (renderedMessages.length < 2 || renderedMessages.at(-1)?.role !== "user")) return
    const historyRendered = kind === "generate" ? renderedMessages.slice(0, -1) : renderedMessages
    if (!historyRendered.length) return
    const rowFingerprints = historyRendered.map(projectedRowFingerprint)
    const token = ++this.auxForkSeq
    // Core reuses the prepared request for a nudged compaction retry. Evict
    // by insertion order only, never consume a stage on the first doStream.
    this.auxForkStages.set(token, { kind, agent: agentIdentity(agent ?? ""), groups: snapshot.groups, rowFingerprints })
    if (this.auxForkStages.size > 64) this.auxForkStages.delete(this.auxForkStages.keys().next().value!)
    return token
  }

  private resolveAuxiliaryFork(
    kind: AuxiliaryKind,
    sessionID: string | undefined,
    options: LanguageModelV3CallOptions,
  ): {
    readonly plan?: AuxiliaryForkPlan
    readonly fallbackReason: NotifyForkFallbackReason
    readonly stageMismatchReason: NotifyStageMismatchReason
  } {
    const fallback = (fallbackReason: NotifyForkFallbackReason, stageMismatchReason: NotifyStageMismatchReason = "none") =>
      ({ fallbackReason, stageMismatchReason })
    if (this.disposed) return fallback("disposed")
    if (kind !== "generate" && kind !== "compaction") return fallback("none")
    if (!nonBlank(sessionID)) return fallback("missing_session_id")
    if (options.providerOptions?.[ACP_PROVIDER_ID]?.acpAuxiliaryInvalid === true) return fallback("invalid_auxiliary")
    const s = this.sessions.get(sessionID)
    if (!s) return fallback("no_session")
    if (!s.proc || s.proc.isClosed || !this.activeProcs.has(s.proc) || !nonBlank(s.acpSessionId)) return fallback("proc_unavailable")
    if (s.proc.supportsFork !== true) return fallback("fork_unsupported")
    if (s.proc.supportsHttpMcp === false) return fallback("http_mcp_unsupported")
    if (s.activeTurn || s.stopSetup || s.foregroundCount || s.startLock || s.startProc || s.resetLock ||
        s.settlingPrompt || s.settlingOwner || s.pendingModelChange || s.verifyReset) return fallback("session_busy")
    if (s.pendingFreshHandoff || s.deferredSessionId || s.forceFreshStart) return fallback("pending_handoff")
    if (!s.sync || s.sync.interrupted || !s.sync.groups.length) return fallback("sync_unavailable")
    if (!s.guidance || s.guidance.partial || s.guidance.pending) return fallback("guidance_unavailable")
    if (!s.contextSnapshot) return fallback("context_unavailable")
    try {
      harnessProfileId(s.contextSnapshot.systemText)
    } catch {
      return fallback("profile_mismatch")
    }
    if (!isCurrentHarnessProfile(s.profile) || s.guidance.agent !== this.launchIdentity(s) ||
        s.guidance.baseline !== digest(s.contextSnapshot.systemText)) return fallback("profile_mismatch")
    const auxiliaryContext = auxiliarySystem(options.prompt)
    if (instructionTransportError(auxiliaryContext)) return fallback("context_invalid")
    if (digest(auxiliaryContext) !== s.guidance.baseline) return fallback("context_mismatch")

    const token = options.providerOptions?.[ACP_PROVIDER_ID]?.acpAuxFork
    const staged = typeof token === "number" ? this.auxForkStages.get(token) : undefined
    let match: AuxiliaryForkMatch | undefined
    let suffixRows: LanguageModelV3Prompt | undefined
    if (staged) {
      if (staged.kind !== kind) return fallback("stage_mismatch", "kind_or_agent")
      if (staged.agent !== s.guidance.agent) return fallback("stage_mismatch", "kind_or_agent")
      const nonSystemRows = options.prompt.filter(r => r.role !== "system" && !isLocalStatusMessage(r))
      let prefixRows = 0
      while (prefixRows < staged.rowFingerprints.length && prefixRows < nonSystemRows.length &&
          loweredRowFingerprint(nonSystemRows[prefixRows]) === staged.rowFingerprints[prefixRows]) {
        prefixRows++
      }
      if (kind === "generate") {
        if (nonSystemRows.length !== staged.rowFingerprints.length + 1) return fallback("stage_mismatch", "row_count")
        if (nonSystemRows[staged.rowFingerprints.length].role !== "user") return fallback("stage_mismatch", "final_role")
        if (prefixRows !== staged.rowFingerprints.length) return fallback("stage_mismatch", "row_fingerprint")
        suffixRows = [nonSystemRows[prefixRows]]
        match = matchAuxiliaryHistory(staged.groups, s.sync)
      } else {
        if (!prefixRows) return fallback("stage_mismatch", nonSystemRows.length === 0 ? "row_count" : "row_fingerprint")
        if (nonSystemRows.length <= prefixRows) return fallback("stage_mismatch", "row_count")
        const tail = nonSystemRows.slice(prefixRows)
        if (prefixRows === staged.rowFingerprints.length) {
          if (!tail.every(r => r.role === "user")) return fallback("stage_mismatch", "final_role")
          match = matchAuxiliaryHistory(staged.groups, s.sync)
        } else if (staged.rowFingerprints.length === staged.groups.length) {
          // Core can trim history with withoutTail. A shorter prefix is
          // mappable only when rendered rows correspond one-to-one to groups.
          if (!tail.every(r => r.role === "user")) return fallback("stage_mismatch", "row_fingerprint")
          const hasWrappedUser = tail.some(row =>
            row.role === "user" && row.content.some(p => p.type === "text" && p.text.startsWith("<user>\n")),
          )
          if (tail.length > 2 || hasWrappedUser) return fallback("stage_mismatch", hasWrappedUser ? "row_fingerprint" : "row_count")
          match = matchAuxiliaryHistory(staged.groups.slice(0, prefixRows), s.sync)
        } else return fallback("stage_mismatch", tail.every(r => r.role === "user") ? "row_count" : "row_fingerprint")
        suffixRows = tail
      }
    } else {
      if (typeof token === "number") return fallback("stage_mismatch", token === -1 ? "sentinel" : "evicted_token")
      if (s.guidance.agent !== agentIdentity("")) return fallback("stage_mismatch", "missing_token")
      const direct = auxiliaryPromptHistoryMatch(kind, options.prompt, s.sync)
      if (!direct) return fallback("history_mismatch")
      match = direct.match
      suffixRows = direct.suffix
    }
    if (!match || !suffixRows?.length) return fallback("history_mismatch")
    if (s.guidance.at !== undefined && match.forkAt < s.guidance.at) return fallback("guidance_unavailable")
    const suffixBlocks = auxiliaryRequestBlocks(suffixRows)
    if (!suffixBlocks.length) return fallback("suffix_empty")
    const prompt = match.catchUp.length
      ? [...match.catchUp, { type: "text" as const, text: "\n\n" }, ...suffixBlocks]
      : suffixBlocks

    // Capture the binding and catalog before the worker starts. Its relay
    // owns a separate discovery credential and never acquires a turn.
    const sourceSessionId = s.acpSessionId
    const cwd = s.cwd
    const harnessContext = s.contextSnapshot.systemText
    const tools = s.relayOwner?.provision
      ? s.relayOwner.provision.catalog.descriptors
      : s.contextSnapshot.mcpDescriptors
    const frozenTools = Object.freeze([...tools])
    const plan: AuxiliaryForkPlan = {
      sourceSessionId,
      cwd,
      harnessContext,
      forkPoint: match.forkPoint,
      prompt,
      acquireRelay: async (onRejectedCall) => {
        if (this.disposed) throw new PluginDisposedError()
        if (await this.sessionDirectory(s) !== cwd) throw new AcpPreflightError(PROJECT_CHANGED)
        if (this.disposed) throw new PluginDisposedError()
        this.preflight(cwd)
        await this.mcpRelay.start()
        if (this.disposed) throw new PluginDisposedError()
        const routeKey = `aux-fork-${randomUUID()}`
        this.sideRelays.set(routeKey, { owner: {}, tools: frozenTools, onRejectedCall })
        const servers: readonly AcpMcpServerHttp[] = [{
          type: "http",
          name: "oc",
          url: this.mcpRelay.urlForSession(routeKey),
          headers: this.mcpRelay.authHeaders(routeKey),
        }]
        return {
          servers,
          release: () => { this.sideRelays.delete(routeKey) },
        }
      },
    }
    return { plan, fallbackReason: "none", stageMismatchReason: "none" }
  }

  private notifyTracker(
    options: LanguageModelV3CallOptions,
    plannedMode: "fork" | "replay",
    fallbackReason: NotifyForkFallbackReason,
    stageMismatchReason: NotifyStageMismatchReason = "none",
  ) {
    try {
      const detected = detectMobileNotificationPrompt(options.prompt)
      if (!detected || !isNotifyDiagEnabled(this.notifyDiagOptions?.env)) return
      const sid = options.headers?.["x-opencode-session-id"]
      return createNotifyAttemptTracker({
        detected, sessionID: typeof sid === "string" ? sid : undefined,
        plannedMode, fallbackReason, stageMismatchReason, promptRows: options.prompt.length,
      }, this.notifyDiagOptions)
    } catch {
      return undefined
    }
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate() {
        throw new Error("Antigravity ACP models only support streaming")
      },
      async doStream(options: LanguageModelV3CallOptions) {
        const preparingAt = performance.now()
        if (options.abortSignal?.aborted && options.headers?.["x-opencode-request-kind"] === "generate") {
          try {
            const tracker = bridge.notifyTracker(options, "replay", "none")
            tracker?.recordStart()
            tracker?.finishAborted(options.abortSignal.reason)
          } catch {
            // Preserve the caller's original abort reason.
          }
        }
        options.abortSignal?.throwIfAborted()
        const hdrs = options.headers ?? {}
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        const kind = hdrs["x-opencode-request-kind"]
        // Side requests must never attach to the interactive session.
        if (kind === "title" || kind === "generate" || kind === "compaction") {
          const sid = typeof hdrs["x-opencode-session-id"] === "string" ? hdrs["x-opencode-session-id"] : undefined
          const fork = bridge.resolveAuxiliaryFork(kind, sid, options)
          const tracker = kind === "generate"
            ? bridge.notifyTracker(options, fork.plan ? "fork" : "replay", fork.fallbackReason, fork.stageMismatchReason)
            : undefined
          return { stream: bridge.auxiliary.stream(kind, modelID, variant, options, fork.plan, tracker) }
        }
        const disposedResponse = () => ({ stream: bridge.createImmediateStopStream("plugin_disposed") })
        if (bridge.disposed) return disposedResponse()
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
        // Core normally serializes primary steps. If it starts the next
        // one early, wait without detaching the reader or aborting setup.
        const running = bridge.sessions.get(sessionID)
        while (running && (running.stopSetup || running.activeTurn?.controller) &&
            bridge.steering.pendingHuman(sessionID, options)) {
          await bridge.waitForBoundary(running, options.abortSignal)
          if (options.abortSignal?.aborted) {
            const request = options.providerOptions?.[ACP_PROVIDER_ID]?.acpRequest
            if (typeof request === "number") bridge.steering.invalidate(sessionID, request)
          }
          options.abortSignal?.throwIfAborted()
          if (bridge.disposed) return disposedResponse()
          if (bridge.sessions.get(sessionID) !== running) return { stream: bridge.createImmediateStopStream("stale_request") }
        }
        // A tool handoff can lead directly into replay publication. Do not
        // consume delivery IDs or look for detached stops in between.
        const prior = running?.activeTurn
        const generationAtEntry = running?.startGeneration
        while (running) {
          const boundary = running.replayPublication ?? prior?.heldStep?.done
          if (!boundary) break
          const signal = options.abortSignal
          let abort!: () => void
          const aborted = new Promise<never>((_, reject) => { abort = () => reject(signal?.reason) })
          signal?.addEventListener("abort", abort, { once: true })
          try {
            await Promise.race([boundary, aborted])
            signal?.throwIfAborted()
            if (bridge.disposed) return disposedResponse()
            const current = bridge.sessions.get(sessionID)
            if (current !== running || current.resetLock || current.startGeneration !== generationAtEntry ||
                (current.activeTurn && current.activeTurn !== prior)) {
              return { stream: bridge.createImmediateStopStream("stale_request") }
            }
          } finally {
            signal?.removeEventListener("abort", abort)
            if (signal?.aborted) {
              const request = options.providerOptions?.[ACP_PROVIDER_ID]?.acpRequest
              if (typeof request === "number") bridge.steering.invalidate(sessionID, request)
            }
          }
        }
        const delivery = bridge.steering.delivery(sessionID, options)
        const verifiedInput = delivery && !delivery.stale && !delivery.unverified && delivery.inputs.length > 0
        if (delivery?.stale) {
          return { stream: bridge.createImmediateStopStream("stale_request") }
        }
        // Only Core's promoted checkpoint may be split as a live input.
        // A refused checkpoint can disappear during delivery matching; a
        // newly projected terminal control must then never run on its own.
        let checkpoint: ReturnType<typeof splitAutomaticCheckpoint>
        if (delivery?.frame?.automatic) {
          const origins = delivery.inputOrigins
          if (origins[0] === "terminal_step") {
            bridge.steering.refuseUnsent(sessionID, delivery.request)
            return { stream: bridge.createImmediateStopStream("stale_request") }
          }
          if (origins[0] === "checkpoint" &&
              (origins.length === 1 || (origins.length === 2 && origins[1] === "terminal_step"))) {
            checkpoint = splitAutomaticCheckpoint(delivery.inputs.flatMap(input => buildThinAcpPromptBlocks([input])))
            if (checkpoint === null) {
              bridge.steering.refuseUnsent(sessionID, delivery.request)
              return { stream: bridge.errorStream(apiFailure(422, "The automatic checkpoint and terminal control cannot fit. Your prompt was not sent.")) }
            }
          }
        }
        const s = bridge.getOrCreateSession(sessionID)
        const step = latestToolStep(options.prompt, !!delivery)
        // A late result belongs only to the retired batch. A new user in
        // that same context takes precedence over a previous turn's error.
        const stops = s.detachedStops
        if (step.length && stops) {
          const index = stops.findIndex(entry => extractToolResultsFromPrompt(step, entry.callIds).size > 0)
          if (index !== -1) {
            const [detached] = stops.splice(index, 1)
            if (!stops.length) s.detachedStops = undefined
            if (!verifiedInput) {
              return { stream: new ReadableStream<LanguageModelV3StreamPart>({
                start(controller) {
                  controller.enqueue({ type: "stream-start", warnings: [] })
                  for (const part of detached.parts.splice(0)) controller.enqueue(part)
                  controller.close()
                },
              }) }
            }
          }
        }
        let existingTurn = s.activeTurn
        const targetForRequest = () => resolveAcpModelTarget(bridge.catalog, modelID, variant)
        let recovering = false
        let setupPrefix = () => s.sync
        if (existingTurn?.dispatchedCallIds.size && !existingTurn.controller && !s.resetLock &&
            (!delivery?.unverified || delivery.toolErrorIds)) {
          const staged = delivery?.harnessContext ?? s.contextSnapshot
          const changedAgent = existingTurn.harness.provision.agent !== (staged?.agent ?? "")
          const { pending, baseline } = existingTurn.dispatch.guidance
          const changedGuidance = (pending ?? baseline) !== digest(staged?.systemText ?? "")
          const offered = options.toolChoice?.type !== "none" && options.tools?.some(t => t.type === "function")
          const { results, aborted, missing } = collectStep(step, existingTurn.dispatchedCallIds, delivery)
          // A guidance revision can wait through a live tool loop. A different
          // agent can never use the old agent's relay provision or history ID.
          // Replay cannot run as overlapping steers on a parked tool RPC.
          // Retire its relay and reconstruct the result as evidence instead.
          if (!checkpoint && !missing && !aborted && !changedAgent && (!changedGuidance || offered)) {
            return { stream: bridge.resumeTurn(s, existingTurn, results, delivery, targetForRequest(), options) }
          }

          // No partial or aborted result goes back into the parked prompt.
          // Authorize exactly this continuation to reconstruct even without
          // another user row; subsequent duplicates still hit the stale gate.
          recovering = true
          const previous = existingTurn
          existingTurn = s.activeTurn = undefined
          bridge.finishSteerDiag(previous)
          previous.cancelled = true
          if (checkpoint || missing || changedAgent || changedGuidance) {
            s.relayOwner = undefined
            bridge.disposeRetired(previous.proc)
            s.settlingOwner?.release()
            s.proc = undefined
            s.acpSessionId = s.cancelledResumeId = undefined
            s.sync = undefined
            // A deferred child never owned the previous durable binding.
            if (!bridge.forgetDeferredBinding(s)) {
              s.forceFreshStart = "retired"
              if (missing) void bridge.runStorageRemove(sessionID).catch(() => {})
            }
          } else {
            // Only this recovery on the same live binding knows the prompt
            // prefix. Leave the shared and durable interruption in place if
            // setup exits early, or another request takes over.
            const { proc, acpSessionId, generation } = previous
            const prefix = previous.history?.state
            const interrupted = s.sync
            // The prefix includes dispatched inputs, not just acknowledged
            // ones. A pending background RPC may still reject after detach.
            if (prefix && interrupted?.interrupted && !previous.unconfirmedBackground && !s.settlingOwner?.pendingBackground) {
              setupPrefix = () => s.proc === proc && s.acpSessionId === acpSessionId &&
                s.startGeneration === generation && s.sync === interrupted ? prefix : s.sync
            }
            bridge.cancelTurn(s, previous)
          }
          bridge.clearTurnWaits(s, previous, "OpenCode stopped the tool step.")
          previous.bufferedParts.length = 0
          previous.history = undefined
        }
        // Approved background data can join its matching tool step above or
        // start an idle turn, but cannot take over a reader or setup.
        if (verifiedInput && !delivery.users.length && !delivery.frame?.automatic && (existingTurn || s.stopSetup)) {
          bridge.steering.defer(sessionID, delivery.request)
          return { stream: bridge.createImmediateStopStream("acp_busy") }
        }
        if (delivery?.unverified) {
          return { stream: bridge.errorStream(apiFailure(422,
            delivery.harnessContext === null ? HARNESS_CONTEXT_FAILED : DELIVERY_UNAVAILABLE)) }
        }
        // A duplicate tool step never re-dispatches its historical user.
        if (!recovering && (delivery ? !delivery.inputs.length : step.length || !options.prompt.some(m => m.role === "user"))) {
          return { stream: bridge.createImmediateStopStream("stale_tool_step") }
        }
        if (delivery?.skillError) {
          bridge.steering.refuseUnsent(sessionID, delivery.request)
          return { stream: bridge.errorStream(apiFailure(422, delivery.skillError)) }
        }
        const history = delivery?.history ?? options.prompt
        const frame = delivery?.frame
        // Older SDKs can supply tool evidence for reconstruction, not an
        // authoritative frame for resume, fork or checkpoint decisions.
        const recovery = recovering && !frame ? delivery?.recoveryFrame : undefined
        const foreign = hasUnseenNonAcpAssistantHistory(history)
        const hasHistory = delivery
          ? history.some((m) => m.role === "assistant" && m.content.length > 0 && !isLocalStatusMessage(m))
          : history.filter((m) => m.role !== "system").length > 1
        const promptBlocks = checkpoint ? checkpoint.live
          : recovering && !delivery?.inputs.length && (delivery || step.length)
          ? buildThinAcpPromptBlocks([])
          : delivery ? delivery.inputs.flatMap(input => buildThinAcpPromptBlocks([input]))
          : buildThinAcpPromptBlocks(options.prompt)
        // Only render ID-only history if this binding might actually need
        // a handoff. The resume decision and wire dispatch share one plan.
        let legacy: { blocks: AcpContentBlock[]; chunks: AcpContentBlock[][] } | undefined
        const legacyPlan = () => {
          if (legacy) return legacy
          if (recovery) {
            const blocks = historyBlocks(recovery.past, 0)
            return legacy = { blocks, chunks: primaryHistoryMessages(blocks, promptBlocks) }
          }
          const prior = delivery || (recovering && step.length) ? history : history.slice(0, history.findLastIndex(m => m.role === "user"))
          const records = prior.flatMap(m => {
            if (m.role === "system" || isLocalStatusMessage(m)) return []
            const body = m.content.flatMap(p => p.type === "text" ? [p.text] : []).join("")
            return body ? [`<${m.role}>\n${body}\n</${m.role}>`] : []
          })
          const blocks: AcpContentBlock[] = records.length
            ? [{ type: "text", text: `<conversation-checkpoint>\n${records.join("\n")}\n</conversation-checkpoint>` }] : []
          return legacy = { blocks, chunks: primaryHistoryMessages(blocks, promptBlocks) }
        }
        const needsHandoff = !frame && (foreign || (!!recovery && !!legacyPlan().chunks.length))
        const splitHandoff = () => !!checkpoint || (!frame && (hasHistory || needsHandoff) && !!legacyPlan().chunks.length)

        // An unload can happen while waiting on a non-ACP operation (e.g.
        // storage). Race setup only; a live prompt has its own turn/controller.
        // Setup ownership is established BEFORE any await so a concurrently
        // arriving prompt supersedes this request's setup (C wins over B).
        let setupProc: AcpProcess | undefined
        const setupAbort = new AbortController()
        let setupGeneration: number | undefined
        let setupError: Error | undefined
        let stopSetup!: NonNullable<BridgeSession["stopSetup"]>
        const stopped = new Promise<never>((_, reject) => {
          stopSetup = (error, owner) => {
            if (setupError || (owner && owner !== (setupProc ?? s.startProc))) return
            setupError = error
            setupAbort.abort(error)
            reject(error)
          }
        })
        const wait = <T>(task: Promise<T>) => Promise.race([task, stopped])
        const checkSetup = () => {
          options.abortSignal?.throwIfAborted()
          if (bridge.disposed) throw new PluginDisposedError()
          if (setupError) throw setupError
          if (delivery && !delivery.harnessContext) {
            throw new AcpPreflightError(HARNESS_CONTEXT_FAILED)
          }
        }
        const onAbort = () => {
          if (delivery && !setupError && s.stopSetup === stopSetup) bridge.steering.invalidate(sessionID, delivery.request)
          stopSetup(options.abortSignal!.reason)
        }
        s.stopSetup?.(new SetupSupersededError())
        s.stopSetup = stopSetup
        let finishSetup = delivery ? bridge.steering.setup(sessionID, delivery.request) : undefined
        s.firstUpdateMs = undefined
        options.abortSignal?.addEventListener("abort", onAbort, { once: true })
        // Reserve the child against idle retirement until the turn owns it.
        s.foregroundCount = (s.foregroundCount ?? 0) + 1
        bridge.notifyChanged(sessionID)
        try {
        if (existingTurn) {
          // A mismatched or non-continuation turn (user interrupted & sent a
          // new prompt): cleanly yield the stale activeTurn before dispatch.
          await wait(bridge.yieldActiveTurn(sessionID, "Superseded by new prompt", "superseded"))
          checkSetup()
        }

        bridge.untrackWarmedIdle(sessionID)
        if (s.settlingPrompt) await wait(s.settlingPrompt)
        checkSetup()
        // The prior reader can close before its checkpoint confirms the
        // update. On a failed write, keep the pending receipt for this turn.
        const pendingWrite = bridge.bindingWrites.get(sessionID)
        if (pendingWrite) {
          await wait(pendingWrite)
          checkSetup()
        }

        // Preparing another context isn't an ownership transfer. Only publish
        // after this request owns setup and any earlier shared start is done.
        if (delivery) {
          if (s.startLock) {
            try { await wait(s.startLock) } catch (err) {
              if (!(err instanceof StaleAcpStartError)) throw err
            }
            checkSetup()
          }
          bridge.commitHarnessContext(s, delivery)
        }

        // Budget the escaped update with the live request, never with a
        // replay chunk. Keep the original blocks for fresh and legacy plans.
        const currentContext = s.contextSnapshot?.systemText ?? ""
        const fullUpdateText = currentContext ? systemUpdate([{ type: "text", text: currentContext }]) : ""
        // Only a proven live Core row can carry the revision on our behalf.
        // Preserve its position, even after other inputs in this batch.
        const candidateLiveBlocks = fullUpdateText && !delivery?.projectedSystemUpdates?.has(fullUpdateText)
          ? [{ type: "text" as const, text: fullUpdateText }, ...promptBlocks] : promptBlocks
        const guidanceTarget: GuidanceTarget = {
          profile: bridge.desiredProfile(s), agent: bridge.launchIdentity(s), baseline: digest(currentContext),
          updateBytes: verifiedInput && frame && !checkpoint && !recovering && fullUpdateText
            ? estimatedBlockBytes(candidateLiveBlocks) : undefined,
        }

        // Only switch an idle binding after any earlier prompt has settled.
        // A changed history can branch at a verified settled boundary;
        // otherwise the replacement receives a projected reconstruction.
        const beforeSetup = setupPrefix()
        const changed = frame && s.proc && (
          (beforeSetup && decision(frame, beforeSetup).kind === "changed") ||
          (!recovering && !s.pristine && !beforeSetup && (frame.past.length > 0 || foreign)))
        if ((needsHandoff || changed) && !(s.proc && s.deferredSessionId && s.deferredSessionId === s.acpSessionId)) {
          const cwd = await wait(bridge.sessionDirectory(s))
          checkSetup()
          bridge.preflight(cwd)
          await wait(bridge.softResetForHandoff(sessionID))
        }
        checkSetup()

        // Retry setup once for an intentional reset or project move, never
        // for transport loss. No prompt has been dispatched at this point.
        let ensured: Awaited<ReturnType<typeof bridge.ensureAcpSession>>
        for (let attempt = 0; ; attempt++) {
          setupGeneration = s.startGeneration
          ensured = await wait(bridge.ensureAcpSession(s, {
            hasHistory: hasHistory || !!frame?.past.length, frame, foreign, splitHandoff, target: guidanceTarget,
            signal: setupAbort.signal,
          }))
          const { proc, acpSessionId } = ensured
          setupProc = proc
          const generation = s.startGeneration
          const checkOwner = (err?: unknown) => {
            checkSetup()
            if (s.resetLock || s.startLock || s.startGeneration !== generation || bridge.intentionallyDisposed.has(proc)) {
              throw new StaleAcpStartError()
            }
            bridge.requireOpen(proc, err)
            if ((s.proc !== undefined && s.proc !== proc) ||
                (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId)) {
              throw new StaleAcpStartError()
            }
          }
          try {
            checkOwner()
            const currentUser = options.prompt.findLast(m => m.role === "user")
            if (proc.supportsImages === false && hasImage(delivery?.inputs ?? (currentUser ? [currentUser] : []))) {
              throw new AcpPreflightError("This agent does not support image attachments. Remove the image before sending.")
            }
            const target = targetForRequest()
            const targetApplied = () =>
              s.lastModelId === target.acpModelId && s.lastThoughtLevel === target.thoughtLevel
            // Serialize behind any in-flight model/config mutation on this proc
            // before trusting the cached model id.
            while (s.pendingModelChange) {
              await wait(s.pendingModelChange)
              checkOwner()
            }
            if (s.modeChangeFailed) throw new AcpPreflightError(MODE_FAILED)
            if (!targetApplied() || s.lastModeApplied !== s.mode) {
              let releaseModel!: () => void
              const modelGate = new Promise<void>((resolve) => {
                releaseModel = resolve
              })
              s.pendingModelChange = modelGate
              let handedOff = false
              const awaitModelRpc = async (rpc: Promise<unknown>): Promise<void> => {
                // Attach a swallow handler so a late rejection is never unhandled.
                const settled = rpc.then(() => undefined, () => undefined)
                try {
                  await wait(rpc)
                } catch (err) {
                  if (
                    err instanceof SetupSupersededError ||
                    err instanceof PluginDisposedError ||
                    options.abortSignal?.aborted
                  ) {
                    // Hand the barrier off to the still-in-flight RPC so the
                    // winner serializes behind it until it actually finishes.
                    handedOff = true
                    void settled.finally(() => {
                      if (s.pendingModelChange === modelGate) s.pendingModelChange = undefined
                      releaseModel()
                      bridge.maybeTrackIdle(sessionID)
                    })
                  }
                  throw err
                }
              }
              let stage: "Mode" | "Model" = "Mode"
              try {
                const config = s.config!
                if (s.lastModeApplied !== s.mode) {
                  const requested = s.mode
                  const before = config.advertisedEfforts
                  s.lastModelId = undefined
                  await awaitModelRpc(config.applyMode(proc, acpSessionId, requested, checkOwner).then(applied => {
                    checkOwner()
                    confirmMode(s, config, requested, applied)
                    bridge.publishEfforts(config, before)
                    s.lastModeApplied = applied
                    if (s.mode === requested) s.mode = applied
                  }))
                  checkOwner()
                }
                if (!targetApplied()) {
                  // A model/effort RPC can also change approval mode. Invalidate
                  // both before awaiting and check the returned list without retry.
                  s.lastModelId = undefined
                  const expectedMode = s.mode
                  s.lastModeApplied = undefined
                  stage = "Model"
                  const before = config.advertisedEfforts
                  await awaitModelRpc(config.applyModel(proc, acpSessionId, target, checkOwner))
                  checkOwner()
                  confirmMode(s, config, expectedMode)
                  bridge.publishEfforts(config, before)
                  s.lastModeApplied = expectedMode
                  s.lastModelId = target.acpModelId
                  s.lastThoughtLevel = target.thoughtLevel
                }
              } catch (err) {
                checkOwner(err)
                if (err instanceof StaleAcpStartError || err instanceof SetupSupersededError ||
                    err instanceof PluginDisposedError || err instanceof AcpProtocolError || err instanceof AcpPreflightError) throw err
                throw selectionFailure(err, stage)
              } finally {
                if (!handedOff) {
                  if (s.pendingModelChange === modelGate) s.pendingModelChange = undefined
                  releaseModel()
                }
              }
            }
            // Never dispatch with an unconfirmed mode or an invalidated model.
            if (!configurationReady(s, target)) {
              throw new AcpPreflightError("Antigravity ACP configuration changed. Your prompt was not sent.")
            }
            proc.finishStartup?.()
            {
              const cwd = await wait(bridge.sessionDirectory(s))
              checkOwner()
              if (cwd !== s.cwd) {
                if (attempt !== 0) throw new AcpPreflightError(PROJECT_CHANGED)
                setupProc = undefined
                continue
              }
            }
            break
          } catch (err) {
            if (!(err instanceof StaleAcpStartError) || attempt !== 0) throw err
            setupProc = undefined
          }
        }
        const { proc, acpSessionId } = ensured
        const generation = s.startGeneration

        // Core's transcript is authoritative. Only old SDKs without a
        // durable projection need the legacy recent-text handoff.
        const hadFreshStart = ensured.guidance === "fresh" || s.pendingFreshHandoff === true
        const update = ensured.guidance === "update"
        const liveBlocks = [...(update ? candidateLiveBlocks : promptBlocks)]
        const sendsHandoff = !!recovery || needsHandoff || (hadFreshStart && hasHistory)
        const prefix = setupPrefix()
        const sync = frame && decision(frame, prefix)
        if (sync?.kind === "changed") throw new AcpPreflightError("Antigravity history changed during setup. Send the request again.")
        const replayStart = frame && sync && (hadFreshStart || sync.kind === "catch-up")
          ? hadFreshStart ? 0 : sync.start : undefined
        const handoff = !frame && sendsHandoff ? legacyPlan() : undefined
        const replay = handoff?.blocks ?? (frame && replayStart !== undefined ? historyBlocks(frame.past, replayStart) : [])
        if (checkpoint) replay.push(checkpoint.prefix)
        if (replay.length) {
          if (!recovering && frame?.past.at(-1)?.settled === false) {
            throw new AcpPreflightError("OpenCode history contains outstanding tools. Finish them before resending. Nothing was sent.")
          }
          if (replay.some(b => b.type === "image") && proc.supportsImages === false) {
            throw new AcpPreflightError("The selected agent cannot replay historical images. Your prompt was not sent.")
          }
        }
        const chunks = handoff?.chunks ?? primaryHistoryMessages(replay, liveBlocks)
        if (!chunks.length && replay.length) liveBlocks.unshift(...replay)
        const saved = frame && snapshot(frame, prefix)
        // Even a rejected live prompt cannot undo preceding replay RPCs.
        const wasInterrupted = !!chunks.length || s.sync?.interrupted
        const replaced = s.deferredSessionId === acpSessionId
        if (chunks.length && !frame && !replaced) {
          throw new AcpPreflightError("Cannot safely replay history on a published legacy session. Your prompt was not sent.")
        }
        // An ID-only turn can mutate native history but cannot prove a new
        // prefix. Keep earlier fork points, never the old clean resume proof.
        const fence = saved || (s.sync && !s.sync.interrupted)
          ? { groups: s.sync?.groups ?? [], interrupted: true } : undefined
        const prior = s.guidance
        if (!isCurrentHarnessProfile(s.profile) || !prior || prior.partial) throw new AcpPreflightError(HARNESS_CONTEXT_FAILED)
        const receipt: ActiveTurn["dispatch"] = Object.freeze({
          profile: s.profile, project: digest(s.cwd),
          guidance: Object.freeze(update ? { ...prior, pending: guidanceTarget.baseline } : prior),
        })
        const ownsBinding = () => s.startGeneration === generation && s.proc === proc && s.acpSessionId === acpSessionId &&
          s.profile === receipt.profile && digest(s.cwd) === receipt.project
        const ownsSetup = () => ownsBinding() && (!replaced || s.deferredSessionId === acpSessionId) &&
          s.guidance === prior && !setupError &&
          !options.abortSignal?.aborted && s.stopSetup === stopSetup
        const validateProject = async () => {
          if (await wait(bridge.sessionDirectory(s)) !== s.cwd) throw new AcpPreflightError(PROJECT_CHANGED)
        }
        // A legacy migration deliberately survives pre-dispatch abort as a
        // pending handoff. Framed replacements use the dispatch fence below.
        if (replaced && !frame && !chunks.length) {
          s.startProc = proc
          await wait(bridge.trackStart(s, bridge.runStorageSet(s, acpSessionId, {
            handoff: true, sync: fence, cleanup: true,
            guard: () => s.deferredSessionId === acpSessionId && ownsBinding(),
            commit: () => {
              s.deferredSessionId = undefined
              s.sync = fence
            },
          })))
          await validateProject()
          checkSetup()
          if (!ownsBinding()) throw new StaleAcpStartError()
        }
        const checkReady = () => {
          checkSetup()
          bridge.requireOpen(proc)
          if (s.resetLock || !ownsBinding() || bridge.intentionallyDisposed.has(proc) ||
              !configurationReady(s, targetForRequest())) {
            throw new AcpPreflightError("Antigravity ACP configuration changed. Your prompt was not sent.")
          }

          bridge.preflight(s.cwd)
          const provision = s.relayOwner?.provision
          if (!provision || provision.proc !== proc ||
              bridge.desiredProfile(s) !== guidanceTarget.profile || bridge.launchIdentity(s) !== guidanceTarget.agent ||
              provision.agent !== (s.contextSnapshot?.agent ?? "") || receipt.guidance.agent !== guidanceTarget.agent ||
              (s.guidance !== prior && s.guidance !== receipt.guidance) ||
              (provision.offered ?? provision.catalog).signature !== acpToolsSignatureFor(s)) {
            throw new AcpPreflightError("OpenCode harness tools changed. Your prompt was not sent.")
          }
          return provision
        }
        const provision = checkReady()
        const turn: ActiveTurn = {
          proc, acpSessionId, generation,
          stopReplay: chunks.length ? stopSetup : undefined,
          dispatch: receipt,
          history: frame && saved ? { state: saved, output: "", settled: frame.groups.at(-1)?.settled !== false, wasInterrupted } : undefined,
          harness: { provision, available: stepTools(options), observations: new Map(), called: new Map() },
          primary: !!delivery,
          modelID,
          bufferedParts: [],
          partSeq: 0,
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          promptSettled: false,
        }
        const dispatch = () => {
          if (options.abortSignal?.aborted) return
          s.lastDispatchedModel = turn.modelID
          const owner = bridge.beginPrompt(s, turn)
          if (s.stopSetup === stopSetup) {
            s.stopSetup = undefined
          }
          const unavailable = s.contextSnapshot?.unavailableSchemas
          if (unavailable?.length) {
            bridge.emitStatus(turn, `Unsupported ACP input schema; tools unavailable: ${unavailable.join(", ")}.\n`)
          }
          turn.dispatchedAt = performance.now()
          if (process.env.ANTIGRAVITY_ACP_TIMING === "1") {
            try {
              process.stderr.write(`[acp-timing] prepare=${elapsed(preparingAt)}ms\n`)
            } catch {}
          }
          let pending: Promise<AcpPromptResult>
          try {
            s.pristine = false
            pending = proc.prompt(acpSessionId, liveBlocks)
            if (delivery) bridge.steering.sent(sessionID, delivery.ids)
          } catch (err) {
            pending = Promise.reject(err)
          }
          bridge.trackReply(s, owner, pending)
          bridge.notifyChanged(sessionID)
        }
        const onStart = () => {
          if (!chunks.length) return dispatch()
          // Return the reader now so stream.cancel() can stop even a stalled
          // peer. Transfer the steering setup token until live dispatch; the
          // existing setup race also observes late rejections after abort.
          const finish = finishSetup
          finishSetup = undefined
          const run = async () => {
            try {
              for (const chunk of chunks) {
                checkSetup()
                s.pristine = false
                const result = await wait(proc.prompt(acpSessionId, chunk, { signal: setupAbort.signal }))
                checkReady()
                if (result?.stopReason !== "end_turn") {
                  throw new AcpPreflightError("Antigravity history replay was incomplete. Your prompt was not sent.")
                }
              }
              await validateProject()
              if (checkReady() !== provision || s.activeTurn !== turn) throw new StaleAcpStartError()
              s.sync = fence
              turn.stopReplay = undefined
              dispatch()
            } catch (err) {
              if (s.activeTurn !== turn) return
              bridge.failTurn(s, turn, requestFailure(err, "Antigravity history replay failed. Your prompt was not sent."))
            } finally {
              finish?.()
            }
          }
          void run()
        }
        const start = () => {
          s.lastContextUsed = undefined
          s.activeTurn = turn
          return bridge.createBoundStream(s, turn, options.abortSignal, onStart, delivery?.request)
        }
        // Split replacements stay private through the live RPC.
        if (!fence || (replaced && chunks.length)) return { stream: start() }

        // Recheck the host project after storage I/O, then validate the
        // owner and dispatch synchronously. Marker cleanup stays in the
        // queue but must not delay access to the live reader.
        const opening = new Promise<ReadableStream<LanguageModelV3StreamPart>>((resolve, reject) => {
          void bridge.runStorageSet(s, acpSessionId, {
            handoff: replaced || !!s.pendingFreshHandoff, cleanup: replaced, sync: fence, guidance: receipt.guidance,
            guard: ownsSetup, validate: validateProject,
            commit: () => {
              if (checkReady() !== provision) throw new StaleAcpStartError()
              s.deferredSessionId = undefined
              s.sync = fence
              s.guidance = receipt.guidance
              resolve(start())
            },
          }).catch(reject)
        })
        try {
          return { stream: await wait(opening) }
        } catch (err) {
          if (replaced && !s.activeTurn && !s.resetLock && s.startGeneration === generation &&
              s.deferredSessionId === acpSessionId) bridge.discardReplay(s, turn)
          throw err
        }
        } catch (err) {
          options.abortSignal?.throwIfAborted()
          if (bridge.disposed || err instanceof PluginDisposedError) return disposedResponse()
          if (err instanceof SetupSupersededError) {
            return { stream: bridge.createImmediateStopStream("superseded") }
          }
          const error = requestFailure(err, "Could not connect to Antigravity. Please send your message again.", 503)
          if (err instanceof AcpTransportClosedError && setupProc) bridge.retireProc(s, setupProc)
          if (!s.resetLock && (setupGeneration === undefined || s.startGeneration === setupGeneration) && s.stopSetup === stopSetup) {
            const kind = classifyRequestError(err)
            if (kind && setupProc && s.proc === setupProc && s.acpSessionId) {
              bridge.stopFailedRequest(s, setupProc, s.acpSessionId, error.message, kind)
            }
            s.lastError = error.message
            bridge.notifyChanged(sessionID)
          }
          return { stream: bridge.errorStream(error) }
        } finally {
          finishSetup?.()
          options.abortSignal?.removeEventListener("abort", onAbort)
          if (s.stopSetup === stopSetup) {
            s.stopSetup = undefined
            bridge.notifyChanged(sessionID)
          }
          s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
          bridge.maybeTrackIdle(sessionID)
        }
      },
    }
  }
}
