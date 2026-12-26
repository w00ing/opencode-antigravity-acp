import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FinishReason,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3Usage,
} from "@ai-sdk/provider"
import type { Plugin } from "@opencode/plugin/effect"
import { createHash } from "node:crypto"
import { Effect } from "effect"
import {
  AcpProcess,
  AcpProtocolError,
  AcpTransportClosedError,
  AgyNotFoundError,
  FALLBACK_MODELS,
  buildModelCatalog,
  discoverAcpModels,
  hasLiveModelCatalog,
  isMeaningfulFirstResponseUpdate,
  isStructuredQuotaError,
  resolveAcpModelTarget,
  type AcpContentBlock,
  type AcpDiscoveredModel,
  type AcpElicitationRequestParams,
  type AcpElicitationResponse,
  type AcpPermissionOutcome,
  type AcpPermissionRequestParams,
  type AcpProcessOptions,
  type AcpPromptResult,
  type AcpSessionUpdate,
} from "./acp-client.js"
import { AcpSessionConfig, findConfigOption } from "./acp-config.js"
import { AuxiliaryRequests } from "./auxiliary.js"
import { logNativeTool } from "./debug-tools-log.js"
import {
  ACP_PROVIDER_ID,
  API_ERROR_ABORT_PATTERN,
  TEXT_ONLY_HANDOFF_HEADER,
  buildTextOnlyHandoffPromptBlocks,
  buildThinAcpPromptBlocks,
  extractToolResultsFromPrompt,
  hasUnseenNonAcpAssistantHistory,
  historyOversize,
  isLocalStatusMessage,
  isSyntheticRestartAfterError,
  stripUnsafeInternalLines,
  UNSAFE_INTERNAL_SIGNATURE,
} from "./history-sanitizer.js"
import { verifyHarnessProfile, harnessProfileId, HARNESS_PROFILE_ID } from "./harness-profile.js"
import { guidanceBlock, type GuidanceNotice } from "./harness-persona.js"
import {
  EXECUTE_DISCOVERY_GUIDANCE,
  McpRelayServer,
  UnsupportedToolSchema,
  mcpSchemaSafe,
  normalizeMcpInputSchema,
  subagentGuidance,
  type McpCallToolResult,
  type McpToolDescriptor,
} from "./mcp-relay.js"
import { mapNativeTool } from "./native-tool-map.js"
import { readAcpPreamble } from "./preamble.js"
import { Steering } from "./steering.js"
import {
  decision, fingerprint, historyPages, historyText, PAGE_BYTES, PAGE_CONTEXT_LIMIT, replyCheckpoint, snapshot, validMessageID, validRecord,
  type Frame, type RecordState,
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
const STEER_STATUS = "Continuing with your new message."
type Delivery = NonNullable<ReturnType<Steering["delivery"]>>

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"

class AcpPreflightError extends Error {}

const TOOL_UNAVAILABLE = "This OpenCode tool is not available for the current step."
const HARNESS_ANOMALY = "Antigravity harness: unexpected or unverified tool activity. Native tool permissions are blocked."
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

const MODE_FAILED = "Antigravity ACP could not apply the requested mode. Select a mode before sending."

function clearModeFailure(s: BridgeSession): void {
  s.modeChangeFailed = undefined
  s.reportedMode = undefined
  if (s.lastError === MODE_FAILED) s.lastError = null
}

function verifiedMode(config: AcpSessionConfig, observed: unknown): AcpMode | undefined {
  if (observed !== "auto" && observed !== "default" && observed !== "plan" && observed !== "accept-edits") return
  try { config.assertMode(observed) } catch { return }
  // Metadata-free legacy sessions accept every assertion; require positive evidence.
  try { config.assertMode(observed === "auto" ? "default" : "auto") } catch { return observed }
}

function genericModeFailure(err: unknown): boolean {
  return err instanceof Error && !(err instanceof AcpProtocolError || err instanceof AcpPreflightError) &&
    (!("acpCode" in err) || err.acpCode === -32603) && !("acpData" in err && err.acpData != null) &&
    !classifyBreakerError(err, err.message) &&
    !/auth|denied|forbidden|permission|quota|rate.?limit|cancel|refus|user.*reject|reject.*user|401|403|429/i.test(err.name + " " + err.message)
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

/**
 * Thrown when an in-flight `ensureAcpSession` start is invalidated by a
 * concurrent `setCodeMode()` / `resetSession()` (mode flip or generation bump).
 * The stale proc is disposed without being installed; the caller retries once
 * with the current mode.
 */
class StaleAcpStartError extends Error {
  constructor() {
    super("ACP session start superseded by a mode change; retrying")
    this.name = "StaleAcpStartError"
  }
}

/** A newer prompt superseded this setup before its turn was dispatched. */
class SetupSupersededError extends Error {
  constructor(readonly steered = false) {
    super("Superseded by new prompt")
    this.name = "SetupSupersededError"
  }
}

export interface SessionContextSnapshot {
  readonly systemText: string
  readonly notices?: readonly GuidanceNotice[]
  readonly agent: string
  readonly toolSignature: string
  readonly tools: Record<string, { readonly description: string; readonly input: any }>
  readonly mcpSafeToOriginal: Map<string, string>
  readonly mcpDescriptors: McpToolDescriptor[]
  readonly unavailableSchemas?: readonly string[]
}

export interface SessionPublicState {
  readonly sessionID: string
  readonly mode: AcpMode
  readonly codeModeEnabled: boolean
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
  readonly cooldownUntil: number | null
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
  /** agy's own pending ask_question call, closed when the question is shown. */
  readonly nativeToolCallId?: string
  /**
   * Question relayed to OpenCode while agy's own ask_question call could not
   * be identified: flush even if other native tools are still open, so the
   * user is actually asked instead of the turn hanging.
   */
  readonly bypassNativeTools?: boolean
}

interface ToolProgress {
  status: string
  progress?: number | string
  fingerprints?: Partial<Record<"content" | "rawOutput" | "output", number>>
}

interface NativeToolStart extends ToolProgress {
  readonly name: string
  readonly kind?: string
  readonly title?: string
  readonly rawInput: unknown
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
  history?: { state: RecordState; output: string; input?: string; messageId?: string; settled: boolean }
  usageSamples?: number
  usageSum?: number
  readonly harness?: HarnessTurn
  usageMetadata?: LanguageModelV3Usage["raw"]
  readonly proc: AcpProcess
  readonly acpSessionId: string
  readonly generation: number
  readonly primary?: boolean
  /** Visible output in this host step (a reasoning block alone does not count). */
  visible?: boolean
  /** Reader yielded at an inbox boundary; no tool pairs cross this boundary. */
  awaitingSteer?: ReturnType<typeof setTimeout>
  writingSteers?: boolean
  /** Owns the completed host batch until its HTTP callers have been released. */
  heldStep?: {
    readonly done: Promise<boolean>
    finish(outcome: "resume" | "halt" | "discard"): void
    check?(): void
    fail?(stop: () => void): void
  }
  hasFollowUp?: boolean
  yieldAfterWrites?: boolean
  readonly modelID: string
  dispatchedAt?: number
  cancelled?: boolean
  controller?: ReadableStreamDefaultController<LanguageModelV3StreamPart>
  controllerCleanup?: () => void
  readonly bufferedParts: LanguageModelV3StreamPart[]
  openTextId?: string
  openReasoningId?: string
  partSeq: number
  readonly activeNativeTools: Map<string, ToolProgress & { name: string }>
  /** Retain native IDs through the turn to ignore duplicate starts and locate ask_question by text. */
  nativeToolText?: Map<string, string>
  questionProgressIds?: Set<string>
  /** Cancels in-flight interactive permission assertions when the turn ends. */
  pendingPermissionCancels?: Set<() => void>
  readonly pendingMcpCalls: Map<string, PendingMcpCall>
  readonly dispatchedCallIds: Set<string>
  flushTimer?: ReturnType<typeof setTimeout>
  guard?: {
    progress(): void
    syncWaits(permissionDelta?: 1 | -1): void
    stop(): void
  }
  promptSettled: boolean
  abortedOnApiError?: boolean
  /** Highest breaker severity tripped for this turn; bounds pool-to-global escalation. */
  breakerSeverity?: "pool" | "global"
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
  readonly modelID: string
  readonly release: () => void
  pending: number
  dispatched: number
  readonly pendingReplies: Set<number>
  /** Dispatched guidance deltas in wire order, including overlapping steers. */
  guidance?: GuidanceWrite[]
  winningDispatch: number
  preamble?: boolean
  cancelTimer?: ReturnType<typeof setTimeout>
}

interface BridgeSession {
  readonly sessionID: string
  cwd: string
  mode: AcpMode
  codeModeEnabled: boolean
  /** Identity of the installed process and any retained in-memory resume ID. */
  profile?: string
  guidance?: GuidanceReceipt
  /** In-memory only. Preserve the original agent file across relay rebinds. */
  launchBody?: string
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
  modeRequest?: { observing?: boolean; observed?: unknown }
  /** Only an explicit selection or confirmation of this requested mode can unblock dispatch. */
  modeChangeFailed?: AcpMode
  reportedMode?: AcpMode
  lastError: string | null
  lastTitleSent?: string
  /** A title lookup/update is running: later suggestions are dropped so they cannot race it. */
  titleUpdating?: boolean
  contextSnapshot?: SessionContextSnapshot
  activeTurn?: ActiveTurn
  /** Failure between yielding a plain host reader and receiving its successor. */
  pendingSteerFailure?: string
  /**
   * Terminal outputs of turns whose tool-calls finish already closed their
   * stream, retained for their matching late tool-result continuation.
   * Multiple turns can be steered/retired before their continuations arrive.
   */
  detachedStops?: Array<{ readonly callIds: Set<string>; readonly parts: LanguageModelV3StreamPart[]; readonly failed: boolean }>
  /** Unblock foreground setup even if it is waiting on storage, not an RPC. */
  stopSetup?: (error: Error, proc?: AcpProcess) => void
  startLock?: Promise<void>
  /** Only this process can interrupt setup before ensureAcpSession returns. */
  startProc?: AcpProcess
  /** session/new can notify before its reply reaction tells us the new ID. */
  setupUpdates?: {
    generation: number
    resumeId?: string
    latest: Map<string, Map<string, AcpSessionUpdate>>
    overflow?: boolean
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
  forceFreshStart?: boolean
  /** A replacement is published only when foreground setup is ready. */
  deferredSessionId?: string
  /** No ActiveTurn, relay authorization or host-visible output during reconstruction. */
  historyPage?: { receive: (update: AcpSessionUpdate) => void; reject: () => void }
  /** Warming can create a session before its first prompt is dispatched. */
  pendingPreambleSessionId?: string
  /**
   * Shared non-rejecting barrier for this owner's replies and writes. A
   * replacement turn cannot dispatch on the same proc while they settle.
   */
  settlingPrompt?: Promise<void>
  /** The turn + proc that currently own `settlingPrompt` (for late API errors). */
  settlingOwner?: PromptOwner
  /** Foreground reservations held by live doStream turns (excluded from idle LRU). */
  foregroundCount?: number
  lastContextUsed?: number
  occupancy?: { contextUsed: number; contextSize: number }
  sync?: RecordState
  /** Last provisioned or successfully re-listed catalog, not a pending offer. */
  acpToolsSignature?: string
}

const STORAGE_KEY_PREFIX = "antigravity-acp:session:"
const PREAMBLE_STORAGE_KEY_PREFIX = "antigravity-acp:preamble:"
const HANDOFF_STORAGE_KEY_PREFIX = "antigravity-acp:handoff:"
const digest = (text: string) => createHash("sha256").update(text).digest("hex")

// Persist only fingerprints, never the persona or host event contents.
interface GuidanceReceipt {
  agent: string
  baseline: string
  through?: string
  pendingCatalog?: string
  partial?: { kind: "baseline" | "notice" | "catalog"; key: string; offset: number }
}

interface GuidanceWrite {
  receipt: GuidanceReceipt
  profile?: string
  confirmed?: boolean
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
const COOLDOWN_STORAGE_KEY = "antigravity-acp:cooldown"
const MODEL_CATALOG_STORAGE_KEY = "antigravity-acp:model-catalog:v1"
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000
// OpenCode's placeholder title: absent, or exactly "New session - <ISO time>" / "Child session - <ISO time>".
const DEFAULT_SESSION_TITLE_RE =
  /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

function isDefaultSessionTitle(title: unknown): boolean {
  return title === undefined || (typeof title === "string" && DEFAULT_SESSION_TITLE_RE.test(title))
}

// `session/resume` may fall back to `session/new` only when the stored session itself is the problem: unknown
// session (-32002) or unsupported method (-32601) per the ACP error codes, or the -32603 "Failed to read session"
// that `agy acp` 1.5.25 answers for a stored session it cannot read. Auth (-32000), quota, timeouts, process exits
// and other internal errors say nothing about the stored session and must not start a new conversation.
function mayFallBackToNewSession(err: unknown): boolean {
  if (isStructuredGlobalBreakerError(err) || isStructuredPoolQuotaError(err)) return false
  const e = err as { acpCode?: unknown; message?: unknown } | null | undefined
  if (e?.acpCode === -32002 || e?.acpCode === -32601) return true
  // AcpProcess normalizes only recognized unreadable-session responses.
  return e?.acpCode === -32603 && e.message === "Failed to read session (ACP code -32603)"
}

/**
 * Thrown when `session/resume` fails for a reason that is not about the stored session. It is turned into a local
 * status message instead of a rejected stream, because OpenCode Core retries a failed model call.
 */
class AcpResumeFailedError extends Error {}

class AcpRefreshFailedError extends Error {
  constructor() {
    super("Antigravity ACP could not refresh the Code Mode tools. Your prompt was not sent. Send a new message to continue.")
    this.name = "AcpRefreshFailedError"
  }
}

/**
 * Upper bound on idle pre-warmed sessions. Clicking across many sessions must
 * not accumulate unbounded `agy acp` children. Evict only idle processes,
 * retaining the stored conversation for resume.
 */
const MAX_IDLE_WARMED_SESSIONS = 2

export type QuotaBucket = "claude-gpt" | "gemini" | "other"

type CooldownBucket = QuotaBucket | "global"

const COOLDOWN_BUCKETS: readonly CooldownBucket[] = ["global", "claude-gpt", "gemini", "other"]

/**
 * Upper bound for waiting on a previously cancelled ACP prompt to settle
 * server-side before a follow-up turn sends a new prompt on the same live
 * proc. If it hangs, the proc is torn down so the replacement starts clean.
 */
const SETTLING_PROMPT_TIMEOUT_MS = 2000

// agy normally retires a superseded prompt within a few milliseconds. A
// peer that needs the tool result to reply must still be able to progress.
const STEER_HANDOFF_CAP_MS = 200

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

function parsePromptTimeout(value: unknown): number | undefined {
  if (typeof value === "string" && /^\d+$/.test(value.trim())) value = Number(value)
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647
    ? value
    : undefined
}

// Remember one small progress sample per open call, never the streamed output.
function progressSample(value: unknown): number | string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && value.length <= 64) return value.trim() || undefined
  return undefined
}

function mixOutput(hash: number, sample: string): number {
  for (let i = 0; i < sample.length; i++) hash = Math.imul(hash ^ sample.charCodeAt(i), 16777619)
  return hash
}

// ACP may repeat full snapshots. Sample bounded leaves through the content
// wrapper, never serialize or retain the result just to detect activity.
function outputFingerprint(value: unknown, depth = 3): number | undefined {
  if (typeof value === "string") {
    const mid = Math.floor(value.length / 2)
    const sample = value.length <= 256
      ? value
      : value.slice(0, 96) + value.slice(mid - 32, mid + 32) + value.slice(-96)
    return sample.trim() ? mixOutput(value.length, sample) : undefined
  }
  if (typeof value === "number" && Number.isFinite(value)) return mixOutput(-1, String(value))
  if (typeof value === "boolean") return value ? -2 : -3
  if (!value || typeof value !== "object" || !depth) return undefined

  const width = 8
  if (Array.isArray(value) && value.length > width) {
    // Cumulative output grows at the tail. Keep original indices so even a
    // repeated line counts when appended, but metadata alone adds nothing.
    let hash: number | undefined
    for (let i = 0; i < width; i++) {
      const index = i < width / 2 ? i : value.length - width + i
      const child = outputFingerprint(value[index], depth - 1)
      if (child === undefined) continue
      hash = Math.imul(mixOutput(hash ?? -4, String(index)) ^ child, 16777619)
    }
    return hash
  }
  const keys: string[] = []
  let inspected = 0
  const data = Array.isArray(value) ? value.slice(0, width) : value
  for (const key in data) {
    // Allow the ten metadata keys below, but never hash an order-dependent subset.
    if (++inspected > width + 10) return undefined
    if (key.length > 64 || !Object.hasOwn(data, key)) continue
    if (/^(type|title|status|_?meta|metadata|annotations|locations|usage|timestamp)$/.test(key)) continue
    if (keys.length === width) return undefined
    keys.push(key)
  }
  let hash: number | undefined
  for (const key of keys.sort()) {
    const child = outputFingerprint((data as Record<string, unknown>)[key], depth - 1)
    if (child === undefined) continue
    hash = Math.imul(mixOutput(hash ?? (Array.isArray(data) ? -4 : -5), key) ^ child, 16777619)
  }
  return hash
}

function recordToolOutputs(tool: ToolProgress, update: AcpSessionUpdate): boolean {
  let changed = false
  for (const field of ["content", "rawOutput", "output"] as const) {
    const sample = outputFingerprint(update[field])
    if (sample === undefined || sample === tool.fingerprints?.[field]) continue
    tool.fingerprints ??= {}
    tool.fingerprints[field] = sample
    changed = true
  }
  return changed
}

/**
 * Maps a model ID to its upstream quota pool. Claude & GPT models share one
 * pool, Gemini & Orchestrator models share another, everything else is "other".
 */
export function quotaBucketForModel(modelID: string): QuotaBucket {
  const id = (modelID ?? "").toLowerCase()
  if (id.includes("claude") || id.includes("gpt")) return "claude-gpt"
  if (id.includes("gemini") || id.includes("orchestrator")) return "gemini"
  return "other"
}

/**
 * Fatal/auth-level errors trip the "global" cooldown (all models blocked).
 * Everything else reaching the breaker is pool quota exhaustion.
 */
function isGlobalBreakerError(message: string): boolean {
  return /\(code 403\)|PERMISSION_DENIED/i.test(message)
}

function isStructuredGlobalBreakerError(err: unknown): boolean {
  if ((err as { acpCode?: unknown } | null)?.acpCode === 403) return true
  const data = (err as { acpData?: unknown } | null | undefined)?.acpData
  if (!data || typeof data !== "object") return false
  const rec = data as { status?: unknown; code?: unknown }
  return rec.status === "PERMISSION_DENIED" || rec.code === 403
}

function isStructuredPoolQuotaError(err: unknown): boolean {
  if ((err as { acpCode?: unknown } | null)?.acpCode === 429) return true
  if (isStructuredQuotaError(err)) return true
  const data = (err as { acpData?: unknown } | null | undefined)?.acpData
  if (!data || typeof data !== "object") return false
  return (data as { code?: unknown }).code === 429
}

function classifyBreakerError(err: unknown, message: string): "global" | "pool" | null {
  if (isStructuredGlobalBreakerError(err) || isGlobalBreakerError(message)) return "global"
  if (isStructuredPoolQuotaError(err) || API_ERROR_ABORT_PATTERN.test(message)) return "pool"
  return null
}

let sharedCatalog: readonly AcpDiscoveredModel[] | undefined
let sharedCatalogUpdatedAt = 0
let sharedDiscoveryPromise: Promise<readonly AcpDiscoveredModel[]> | undefined

export function resetSharedCatalogForTests(): void {
  sharedCatalog = undefined
  sharedCatalogUpdatedAt = 0
  sharedDiscoveryPromise = undefined
}

function isValidCatalog(raw: unknown): raw is readonly AcpDiscoveredModel[] {
  if (!Array.isArray(raw) || raw.length === 0) return false
  return raw.every(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof (item as any).id === "string" &&
      typeof (item as any).name === "string" &&
      typeof (item as any).defaultAcpModelId === "string" &&
      Array.isArray((item as any).variants),
  )
}

function normalizeCatalog(models: readonly AcpDiscoveredModel[]): readonly AcpDiscoveredModel[] {
  return models.map((m) => ({
    ...m,
    family: m.family || m.id,
  }))
}

function catalogSignature(models: readonly AcpDiscoveredModel[]): string {
  return JSON.stringify(models.map((m) => [m.id, m.name, m.family, m.defaultAcpModelId, m.variants]))
}

function primaryUsage(s: BridgeSession, turn: ActiveTurn): LanguageModelV3Usage {
  const raw = turn.promptResult?.usage
  const usage = buildUsage(raw, s.lastContextUsed, turn.usageMetadata)
  const last = s.lastContextUsed
  // agy totals every internal call in session/prompt, including repeated
  // cached prefixes. When the updates reconcile exactly, account for the
  // reply once inside the observed window. There is no per-call cache split.
  if ((turn.usageSamples ?? 0) < 2 || !last || !raw?.totalTokens || raw.totalTokens !== turn.usageSum ||
      !raw.outputTokens || raw.outputTokens >= last || raw.totalTokens <= last) return usage
  const total = last - raw.outputTokens
  return {
    ...usage,
    raw: { ...usage.raw, acpContextUsed: last, acpAggregateInput: raw.totalTokens - raw.outputTokens,
      acpAggregateCacheRead: raw.cachedReadTokens ?? 0, acpAggregateCacheWrite: raw.cachedWriteTokens ?? 0 },
    // Core records the non-overlapping buckets, not `total`. Attribute
    // the unsplit active input once; only raw contains paid aggregate data.
    inputTokens: { total, noCache: total, cacheRead: 0, cacheWrite: 0 },
  }
}

function buildUsage(
  raw?: AcpPromptResult["usage"],
  activeContextUsed?: number,
  metadata?: LanguageModelV3Usage["raw"],
): LanguageModelV3Usage {
  const r = raw as (NonNullable<AcpPromptResult["usage"]> & Record<string, unknown>) | undefined
  const asNum = (v: unknown): number | undefined =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined
  const rawInput = asNum(r?.inputTokens) ?? asNum(r?.input_tokens)
  const rawOutput = asNum(r?.outputTokens) ?? asNum(r?.output_tokens)
  const rawTotal = asNum(r?.totalTokens) ?? asNum(r?.total_tokens)
  const rawCacheRead = asNum(r?.cachedReadTokens) ?? asNum(r?.cached_read_tokens)
  const rawCacheWrite = asNum(r?.cachedWriteTokens) ?? asNum(r?.cached_write_tokens)
  const reasoning = asNum(r?.thoughtTokens) ?? asNum(r?.thought_tokens)
  const derivedInputFromTotal =
    rawTotal !== undefined && rawOutput !== undefined
      ? Math.max(0, rawTotal - rawOutput)
      : undefined
  const fallbackContext =
    typeof activeContextUsed === "number" &&
    Number.isFinite(activeContextUsed) &&
    activeContextUsed > 0
      ? activeContextUsed
      : undefined
  // agy can report uncached input and cache reads separately. Count them
  // together only if the reported total confirms that interpretation.
  const inputTotal = rawInput !== undefined && derivedInputFromTotal === rawInput + (rawCacheRead ?? 0) + (rawCacheWrite ?? 0)
    ? derivedInputFromTotal : rawInput ?? derivedInputFromTotal ?? fallbackContext
  const cacheRead =
    rawCacheRead !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheRead, inputTotal)
      : rawCacheRead
  const cacheWrite =
    rawCacheWrite !== undefined && inputTotal !== undefined
      ? Math.min(rawCacheWrite, Math.max(0, inputTotal - (cacheRead ?? 0)))
      : rawCacheWrite
  const outputTotal = rawOutput
  const noCache =
    inputTotal !== undefined
      ? Math.max(0, inputTotal - (cacheRead ?? 0) - (cacheWrite ?? 0))
      : undefined
  const text =
    outputTotal !== undefined ? Math.max(0, outputTotal - (reasoning ?? 0)) : undefined
  return {
    ...(metadata ? { raw: metadata } : {}),
    inputTokens: {
      total: inputTotal,
      noCache,
      cacheRead,
      cacheWrite,
    },
    outputTokens: {
      total: outputTotal,
      text,
      reasoning,
    },
  }
}

function sanitizeMcpToolName(name: string, used: Set<string>): string {
  let base = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  if (!base) base = "tool"
  let candidate = base
  let n = 2
  while (used.has(candidate)) {
    candidate = `${base}_${n++}`
  }
  used.add(candidate)
  return candidate
}

function enrichMcpToolDescription(toolName: string, rawDescription: string, schema: unknown): string {
  const base = rawDescription.trim() || `OpenCode tool: ${toolName}`
  if (toolName === "subagent") {
    return `${base}\n\n${subagentGuidance(schema)}`
  }
  if (toolName === "execute") {
    return `${base}\n\n${EXECUTE_DISCOVERY_GUIDANCE}`
  }
  return base
}

function registeredName(name: string, input: unknown, used: Set<string>): string | undefined {
  if (!nonBlank(name) || name === ACP_PROVIDER_ID || UNSAFE_INTERNAL_SIGNATURE.test(name) || !mcpSchemaSafe(input)) return
  const safe = sanitizeMcpToolName(name, used)
  return UNSAFE_INTERNAL_SIGNATURE.test(safe) ? undefined : safe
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
      // A too-deep or unsafe schema must not silently remove a normal host
      // tool. Never put a blocked internal name or schema in the notice.
      if (/^[a-zA-Z0-9_-]+$/.test(toolName) && toolName !== ACP_PROVIDER_ID &&
          !UNSAFE_INTERNAL_SIGNATURE.test(toolName)) unavailableSchemas.push(toolName)
      continue
    }
    let inputSchema
    try {
      inputSchema = normalizeMcpInputSchema(info.input)
    } catch (error) {
      if (!(error instanceof UnsupportedToolSchema)) throw error
      unavailableSchemas.push(safeName)
      continue
    }
    mcpSafeToOriginal.set(safeName, toolName)
    mcpDescriptors.push({
      name: safeName,
      description: enrichMcpToolDescription(toolName, info.description || "", info.input),
      inputSchema,
    })
  }
  return { mcpDescriptors, mcpSafeToOriginal, unavailableSchemas }
}

// The context hook runs before the host can disable tools on its final step.
// Never broaden the initial grant, but honor removals through the flush.
function stepTools(options: LanguageModelV3CallOptions): (name: string) => boolean {
  const selectable = (name: string) => {
    const choice = options.toolChoice
    return !choice || choice.type === "auto" || choice.type === "required" ||
      (choice.type === "tool" && choice.toolName === name)
  }
  const initial = new Set(options.tools?.filter(t => t.type === "function" && selectable(t.name)).map(t => t.name))
  return name => initial.has(name) && selectable(name) &&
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
      description: stripUnsafeInternalLines(tool.description) || `Tool: ${tool.name}`,
      inputSchema: tool.inputSchema,
    })),
  }
}

/** Desired registration for the current host snapshot. */
function acpToolsSignatureFor(s: BridgeSession): string {
  if (!s.codeModeEnabled) return "pure"
  const snap = s.contextSnapshot
  if (!snap) return "code:__missing__"
  return `code:${snap.toolSignature}`
}

function extractToolContentText(update: AcpSessionUpdate): unknown {
  if (update.rawOutput !== undefined) return update.rawOutput
  if (Array.isArray(update.content)) {
    const texts: string[] = []
    for (const block of update.content as any[]) {
      if (block?.type === "text" && typeof block.text === "string") texts.push(block.text)
      else if (block?.content?.type === "text" && typeof block.content.text === "string") {
        texts.push(block.content.text)
      } else {
        texts.push(JSON.stringify(block))
      }
    }
    if (texts.length > 0) return texts.join("\n")
  }
  return { status: update.status ?? "completed", title: update.title }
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

function hasImage(inputs: LanguageModelV3Prompt): boolean {
  return inputs.some(m => m.role === "user" &&
    m.content.some(p => p.type === "file" && p.mediaType.startsWith("image/")))
}

function configurationReady(s: BridgeSession, target: ReturnType<typeof resolveAcpModelTarget>): boolean {
  return !!s.config && !s.startLock && !s.pendingModelChange && !s.modeChangeFailed &&
    s.lastModeApplied === s.mode && s.lastModelId === target.acpModelId && s.lastThoughtLevel === target.thoughtLevel
}

const HISTORY_FAILED = "Antigravity did not confirm the complete OpenCode history. Your request was not sent. Retry or run /compact."
const HISTORY_TOO_LARGE = "OpenCode history exceeds the safe Antigravity window. Your request was not sent. Run /compact or reduce the retained tail, then resend."

// A failed multi-prompt catch-up must not contaminate the last good
// conversation. Promote it to a full rebuild on a separate id instead.
function needsRebuild(frame: Frame, plan: ReturnType<typeof decision> | undefined, inlineBytes: number, handoff?: boolean) {
  if (plan?.kind === "changed") return true
  // A warm can have a persisted, unprompted id but no checkpoint ledger.
  const start = handoff ? 0 : plan?.kind === "catch-up" ? plan.start : frame.past.length
  return start < frame.past.length && Buffer.byteLength(historyText(frame.past, start)) > inlineBytes
}

export class SessionBridgeManager {
  private preflight(cwd: string, codeMode: boolean): boolean {
    if (!codeMode) return false
    try {
      verifyHarnessProfile(cwd)
    } catch (err) {
      throw new AcpPreflightError(err instanceof Error ? err.message : "Antigravity harness profile verification failed.")
    }
    return true
  }

  readonly mcpRelay: McpRelayServer
  readonly steering = new Steering()
  private sessions = new Map<string, BridgeSession>()
  private bindingWrites = new Map<string, Promise<void>>()
  private catalog: readonly AcpDiscoveredModel[] = FALLBACK_MODELS
  private onStateChanged?: (sessionID: string) => void
  private onCatalogChanged?: () => void
  private discoverModelsFn: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
  private createProcFn: (options: AcpProcessOptions) => AcpProcess
  private readonly auxiliary = new AuxiliaryRequests(options => this.createProcFn(options), buildUsage)
  private cooldownsByBucket = new Map<CooldownBucket, { until: number; reason: string }>()
  private cooldownLoadPromise?: Promise<void> | null
  private disposed = false
  private activeProcs = new Set<AcpProcess>()
  private intentionallyDisposed = new WeakSet<AcpProcess>()
  /**
   * OpenCode session IDs whose proc was installed by a background warm and
   * which have not run a real turn yet (LRU order, oldest first). Bounded by
   * MAX_IDLE_WARMED_SESSIONS so clicking across sessions can't accumulate
   * unbounded idle `agy acp` children.
   */
  private warmedIdleSessions: string[] = []
  private readonly readPreamble: typeof readAcpPreamble

  constructor(
    private readonly ctx: Plugin.Context,
    private readonly defaultCwd: string,
    onStateChanged?: (sessionID: string) => void,
    options?: {
      readonly onCatalogChanged?: () => void
      readonly discoverModels?: (cwd: string) => Promise<readonly AcpDiscoveredModel[]>
      /** Injectable proc factory for tests; defaults to real `AcpProcess`. */
      readonly createProc?: (options: AcpProcessOptions) => AcpProcess
      readonly readPreamble?: typeof readAcpPreamble
    },
  ) {
    this.onStateChanged = onStateChanged
    this.onCatalogChanged = options?.onCatalogChanged
    this.discoverModelsFn = options?.discoverModels ?? ((cwd) => discoverAcpModels(cwd))
    this.createProcFn = options?.createProc ?? ((opts) => new AcpProcess(opts))
    this.readPreamble = options?.readPreamble ?? readAcpPreamble
    if (sharedCatalog && sharedCatalog.length > 0) {
      this.catalog = sharedCatalog
    }
    this.mcpRelay = new McpRelayServer({
      sessionOwner: (sessionID) => {
        const s = this.sessions.get(sessionID)
        // Session initialization itself needs tools/list before installation.
        const proc = s?.startProc ?? s?.proc
        if (!s || this.disposed || s.resetLock || !proc || proc.isClosed || !this.activeProcs.has(proc)) return
        return s.relayOwner
      },
      turnOwner: (sessionID) => {
        const s = this.sessions.get(sessionID)
        if (!s?.relayOwner || !this.liveTurn(s)) return
        return s.settlingOwner?.harnessStep
      },
      claimRequest: (sessionID, owner, id) => {
        if (!this.isHarnessEnabled(sessionID)) return false
        const current = this.sessions.get(sessionID)?.relayOwner
        const ids = current?.provision.requestIds
        // Never evict claims while the provision's credential is valid.
        if (!ids || current !== owner || ids.size >= 16_384 || ids.has(id) ||
            (typeof id === "string" ? id.length > 512 : !Number.isFinite(id))) return false
        ids.add(id)
        return true
      },
      getTools: (sessionID) => {
        const p = this.sessions.get(sessionID)?.relayOwner?.provision
        return p ? (p.offered ?? p.catalog).descriptors : []
      },
      catalogChanged: (sessionID) => {
        const p = this.sessions.get(sessionID)?.relayOwner?.provision
        if (!p?.offered || p.notified) return false
        p.notified = true
        return true
      },
      toolsListed: (sessionID, owner, tools) => {
        const s = this.sessions.get(sessionID)
        const p = s?.relayOwner?.provision
        if (!s || !p || s.relayOwner !== owner ||
            p.proc !== (s.startProc ?? s.proc) || !this.activeProcs.has(p.proc) || p.proc.isClosed) return
        const next = p.offered ?? p.catalog
        if (tools.length !== next.names.size || JSON.stringify(tools) !== JSON.stringify(next.descriptors)) return
        p.listed = true
        if (p.offered) {
          // Slow POST bodies and permission candidates from the previous
          // catalog cannot acquire a changed same-name contract.
          if (s.settlingOwner?.proc === p.proc) s.settlingOwner.harnessStep = {}
          for (const observed of s.activeTurn?.harness?.observations.values() ?? []) {
            if (!observed) continue
            const name = observed.name.slice(OC_PREFIX.length)
            if (p.catalog.contracts.get(name) !== next.contracts.get(name)) observed.used = true
          }
          p.catalog = next
          p.offered = undefined
          s.acpToolsSignature = next.signature
        }
      },
      callTool: (sessionID, toolName, args, signal) =>
        this.handleIncomingMcpCall(sessionID, toolName, args, signal),
    })
  }

  async start(): Promise<void> {
    // Lazy: only start the loopback relay when at least one session has
    // Code Mode enabled. Pure ACP opt-out sessions never need it.
    for (const s of this.sessions.values()) {
      if (s.codeModeEnabled) {
        await this.mcpRelay.start()
        return
      }
    }
  }

  getModels(): readonly AcpDiscoveredModel[] {
    return this.catalog
  }

  async loadCachedModels(): Promise<{ readonly stale: boolean; readonly changed: boolean }> {
    if (sharedCatalog && sharedCatalog.length > 0) {
      const prevSig = catalogSignature(this.catalog)
      this.catalog = sharedCatalog
      return {
        stale: Date.now() - sharedCatalogUpdatedAt > MODEL_CATALOG_TTL_MS,
        changed: prevSig !== catalogSignature(sharedCatalog),
      }
    }

    try {
      const raw = (await Effect.runPromise(
        this.ctx.storage.get(MODEL_CATALOG_STORAGE_KEY),
      )) as { readonly updatedAt?: unknown; readonly models?: unknown } | undefined
      if (raw && typeof raw === "object" && isValidCatalog(raw.models)) {
        const normalized = normalizeCatalog(raw.models)
        const updatedAt = typeof raw.updatedAt === "number" ? raw.updatedAt : 0
        const prevSig = catalogSignature(this.catalog)
        sharedCatalog = normalized
        sharedCatalogUpdatedAt = updatedAt
        this.catalog = normalized
        return {
          stale: Date.now() - updatedAt > MODEL_CATALOG_TTL_MS,
          changed: prevSig !== catalogSignature(normalized),
        }
      }
    } catch {}

    return { stale: true, changed: false }
  }

  private async persistCatalog(
    models: readonly AcpDiscoveredModel[],
    updatedAt: number,
  ): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(MODEL_CATALOG_STORAGE_KEY, {
          version: 1,
          updatedAt,
          models: models as unknown as any,
        }),
      )
    } catch {}
  }

  async refreshModels(options?: {
    readonly force?: boolean
  }): Promise<{ readonly models: readonly AcpDiscoveredModel[]; readonly changed: boolean }> {
    if (
      !options?.force &&
      sharedCatalog &&
      sharedCatalog.length > 0 &&
      Date.now() - sharedCatalogUpdatedAt <= MODEL_CATALOG_TTL_MS
    ) {
      const changed = catalogSignature(this.catalog) !== catalogSignature(sharedCatalog)
      this.catalog = sharedCatalog
      return { models: this.catalog, changed }
    }

    if (!sharedDiscoveryPromise) {
      sharedDiscoveryPromise = (async () => {
        const discovered = await this.discoverModelsFn(this.defaultCwd)
        const normalized = normalizeCatalog(discovered)
        if (normalized.length > 0) {
          const updatedAt = Date.now()
          sharedCatalog = normalized
          sharedCatalogUpdatedAt = updatedAt
          await this.persistCatalog(normalized, updatedAt)
        }
        return normalized
      })().finally(() => {
        sharedDiscoveryPromise = undefined
      })
    }

    const normalized = await sharedDiscoveryPromise
    if (normalized.length === 0) {
      return { models: this.catalog, changed: false }
    }

    const prevSig = catalogSignature(this.catalog)
    this.catalog = normalized
    const changed = prevSig !== catalogSignature(normalized)
    return { models: normalized, changed }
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

  isHarnessEnabled(sessionID: string): boolean {
    return this.sessions.get(sessionID)?.codeModeEnabled ?? true
  }

  private desiredProfile(s: BridgeSession): string | undefined {
    if (!this.isHarnessEnabled(s.sessionID)) return
    if (s.contextSnapshot?.systemText && typeof process.getuid !== "function") {
      throw new AcpPreflightError("Generated harness personas require POSIX user IDs. Switch to Pure ACP on this platform. Your prompt was not sent.")
    }
    try {
      return harnessProfileId(s.contextSnapshot?.systemText)
    } catch {
      throw new AcpPreflightError("Cannot verify the OpenCode harness persona. Your prompt was not sent.")
    }
  }

  private launchIdentity(s: BridgeSession): string | undefined {
    if (!s.codeModeEnabled) return
    // Domain-separated from the legacy rendered-persona profile. Includes
    // the verified template version and digest even for an empty persona.
    return digest(harnessProfileId(JSON.stringify(["agent", s.contextSnapshot?.agent ?? ""])))
  }

  // The host may move an existing session. Do not reuse an in-memory
  // --add-dir lease, MCP provision, or resume ID across project boundaries.
  private async sessionDirectory(s: BridgeSession): Promise<string> {
    const harness = this.isHarnessEnabled(s.sessionID)
    let dir: unknown
    try {
      const info = await Effect.runPromise(this.ctx.session.get({ sessionID: s.sessionID as any }))
      dir = (info as any)?.location?.directory ?? (info as any)?.directory
    } catch {}
    if (harness && !nonBlank(dir)) throw new AcpPreflightError("Could not verify the OpenCode project. Your prompt was not sent.")
    return nonBlank(dir) ? dir : s.cwd
  }

  private commitHarnessContext(s: BridgeSession, delivery?: Delivery): void {
    if (!this.isHarnessEnabled(s.sessionID) || !delivery) return
    const staged = delivery.harnessContext
    // An independently matched result can complete its old step, but an
    // unverifiable human/media projection cannot change the active persona
    // or authorize another dispatch. Null is a positive lookup failure.
    if (delivery.unverified && delivery.toolErrorIds && staged !== null) return
    if (!staged || delivery.unverified) throw new AcpPreflightError(HARNESS_CONTEXT_FAILED)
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
    const turn = this.liveTurn(s, true)
    if (!turn?.harness || turn.controller || !turn.dispatchedCallIds.size) return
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

  async handleSteer(sessionID: string): Promise<void> {
    await this.yieldActiveTurn(sessionID, "Steered by new prompt", "steered")
  }

  handleAcceptedSteer(sessionID: string): void {
    const s = this.sessions.get(sessionID)
    if (!s || this.disposed) return
    s.stopSetup?.(new SetupSupersededError(true))
    // A dispatched tool owns the next host boundary. It must receive the
    // actual result, not a synthetic cancellation at inbox admission.
    const turn = s.activeTurn
    if (!turn?.controller) return
    if (turn.writingSteers) {
      turn.yieldAfterWrites = true
      return
    }
    // Never split a native call/result or carry an interactive permission
    // into another host step. A plain text/reasoning reader can safely yield
    // while its RPC keeps running until the verified context arrives.
    if (turn.promptSettled) {
      this.clearTurnWaits(turn, "Turn ended before OpenCode tool dispatch.")
      this.finishYieldedStep(s, turn, "steered")
      s.activeTurn = undefined
      this.notifyChanged(sessionID)
      return
    }
    if (this.liveTurn(s) !== turn) return this.rejectLostRelay(s, turn)
    if (!turn.primary || turn.pendingMcpCalls.size || turn.activeNativeTools.size ||
        turn.pendingPermissionCancels?.size) {
      void this.handleSteer(sessionID)
      return
    }
    this.finishYieldedStep(s, turn, "steered", true)
    turn.visible = false
    const markOutputLoss = this.steering.parkOutput(sessionID)
    const timeout = setTimeout(() => {
      if (s.activeTurn !== turn || turn.awaitingSteer !== timeout) return
      // Only output since the yield counts, before cleanup adds any local status.
      if (turn.visible) markOutputLoss()
      if (turn.promptSettled) this.finalizeTurnStop(s, turn)
      else void this.handleSteer(sessionID)
      turn.bufferedParts.length = 0
    }, SETTLING_PROMPT_TIMEOUT_MS)
    timeout.unref?.()
    turn.awaitingSteer = timeout
  }

  /**
   * Loads persisted per-bucket cooldowns once and shares the in-flight read:
   * concurrent callers await the same promise, so nobody proceeds on a
   * half-hydrated map and the storage read happens exactly once.
   */
  private loadPersistedCooldown(): Promise<void> {
    if (!this.cooldownLoadPromise) {
      this.cooldownLoadPromise = (async () => {
        const read = async (key: string): Promise<unknown> => {
          try {
            return await Effect.runPromise(this.ctx.storage.get(key))
          } catch {
            return undefined
          }
        }
        const applyRecord = (bucket: CooldownBucket, val: unknown) => {
          if (val && typeof val === "object") {
            const { until, reason } = val as { readonly until?: unknown; readonly reason?: unknown }
            if (typeof until === "number" && until > Date.now()) {
              const cur = this.cooldownsByBucket.get(bucket)
              if (!cur || until > cur.until) {
                this.cooldownsByBucket.set(bucket, {
                  until,
                  reason: typeof reason === "string" ? reason : "upstream error",
                })
              }
            }
          }
        }
        // Legacy single-key shape (pre-bucket) migrates into the global bucket.
        applyRecord("global", await read(COOLDOWN_STORAGE_KEY))
        for (const bucket of COOLDOWN_BUCKETS) {
          applyRecord(bucket, await read(`${COOLDOWN_STORAGE_KEY}:${bucket}`))
        }
      })()
    }
    return this.cooldownLoadPromise
  }

  private persistCooldownForBucket(bucket: CooldownBucket, until: number, reason: string): void {
    try {
      Effect.runFork(
        this.ctx.storage
          .set(`${COOLDOWN_STORAGE_KEY}:${bucket}`, { until, reason })
          .pipe(Effect.catch(() => Effect.void)),
      )
    } catch {}
  }

  private tripCircuitBreaker(
    reason: string,
    bucket: CooldownBucket = "global",
  ): { until: number; reason: string } {
    const until = Date.now() + 60_000
    const trimmed = reason.trim().slice(0, 180)
    this.cooldownsByBucket.set(bucket, { until, reason: trimmed })
    this.persistCooldownForBucket(bucket, until, trimmed)
    return { until, reason: trimmed }
  }

  /** Effective cooldown for a model: the global breaker wins, else its quota pool. */
  private cooldownForModel(modelID: string): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const b = this.cooldownsByBucket.get(quotaBucketForModel(modelID))
    if (b && b.until > now) return b
    return undefined
  }

  private activeCooldownForSession(s: BridgeSession | undefined): { until: number; reason: string } | undefined {
    const now = Date.now()
    const g = this.cooldownsByBucket.get("global")
    if (g && g.until > now) return g
    const model = s?.lastDispatchedModel ?? s?.lastModelId
    const bucket = model ? quotaBucketForModel(model) : undefined
    if (bucket) {
      const b = this.cooldownsByBucket.get(bucket)
      if (b && b.until > now) return b
    }
    return undefined
  }

  private getOrCreateSession(sessionID: string): BridgeSession {
    let s = this.sessions.get(sessionID)
    if (!s) {
      s = {
        sessionID,
        cwd: this.defaultCwd,
        mode: "auto",
        codeModeEnabled: true,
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
      readonly notices?: readonly GuidanceNotice[]
      readonly agent: string
      readonly tools: Record<string, { readonly description: string; readonly input: any }>
    },
  ): void {
    const s = this.getOrCreateSession(sessionID)
    // Fingerprint keys AND descriptions AND schemas: a same-keyed tool whose
    // description or input schema changed must rebuild the descriptors.
    const toolSignature = s.codeModeEnabled ? harnessSignature(input.tools) : "pure"
    const catalog = s.codeModeEnabled
      ? buildDescriptors(input.tools)
      : { mcpDescriptors: [], mcpSafeToOriginal: new Map<string, string>() }
    s.contextSnapshot = {
      systemText: input.systemText,
      notices: input.notices,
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

  isCircuitOpen(): boolean {
    const now = Date.now()
    for (const rec of this.cooldownsByBucket.values()) {
      if (rec.until > now) return true
    }
    return false
  }

  /** Warm only named sessions. Harness launches require their actual persona and catalog. */
  async warmSession(sessionID?: string): Promise<SessionPublicState> {
    if (this.disposed || !sessionID) return this.getState(sessionID ?? "")
    const owner = this.sessions.get(sessionID)
    if (owner?.resetLock) return this.getState(sessionID)
    const generation = owner?.startGeneration
    const codeMode = owner?.codeModeEnabled
    try {
      await this.loadPersistedCooldown()
    } catch {}
    if (this.disposed || this.isCircuitOpen()) return this.getState(sessionID)
    // A delayed warm must never follow a mode switch, reset or replacement.
    if (this.sessions.get(sessionID) !== owner || owner?.resetLock ||
        owner?.startGeneration !== generation || owner?.codeModeEnabled !== codeMode) return this.getState(sessionID)
    const s = owner ?? this.getOrCreateSession(sessionID)
    if (s.codeModeEnabled && !s.contextSnapshot) return this.getState(sessionID)
    if (!s.proc && !s.startLock && !s.settlingPrompt) {
      // A real turn joins via startLock or reuses the install. Never retry
      // behind a reset. Preserve a failed resume's old stored id until a
      // real turn can deliver the handoff.
      void this.ensureAcpSession(s, { retryOnStale: false })
        .then(() => this.trackWarmedIdle(sessionID))
        .catch(() => {})
    }
    return this.getState(sessionID)
  }

  private createBridgeProc(session: BridgeSession, harnessContext?: string): AcpProcess {
    const owner = (sid?: string): BridgeSession | undefined => {
      // isClosed can precede the final stdout updates; onExit retires ownership.
      if (this.disposed || session.resetLock || this.sessions.get(session.sessionID) !== session ||
          session.proc !== proc || !this.activeProcs.has(proc)) return
      if (!nonBlank(sid) || sid !== session.acpSessionId) return
      return session
    }
    const proc = this.createProcFn({
      cwd: session.cwd,
      ...(harnessContext !== undefined ? { harness: true, harnessContext } : {}),
      dangerouslySkipPermissions: false,
      onUpdate: (sid, update) => {
        const pending = session.setupUpdates
        if (pending && session.startProc === proc && isConfigUpdate(update)) {
          if (this.disposed || !this.activeProcs.has(proc) || !nonBlank(sid) || session.resetLock ||
              pending.generation !== session.startGeneration || (pending.resumeId && pending.resumeId !== sid)) return
          // Keep only the newest of each kind, in receipt order. Never let
          // another ID displace a matching update before we know the owner.
          let latest = pending.latest.get(sid)
          if (!latest) {
            if (pending.latest.size >= 4) {
              pending.overflow = true
              return
            }
            latest = new Map()
            pending.latest.set(sid, latest)
          }
          latest.delete(update.sessionUpdate)
          latest.set(update.sessionUpdate, update)
          return
        }
        const s = owner(sid)
        if (s?.historyPage && !isConfigUpdate(update)) return s.historyPage.receive(update)
        if (s && sid) this.handleAcpUpdate(s, update)
      },
      onPermissionRequest: (params) => {
        const s = owner(params?.sessionId)
        if (s?.historyPage) {
          s.historyPage.reject()
          return Promise.resolve({ outcome: "cancelled" as const })
        }
        return s ? this.handlePermissionRequest(s, params) : Promise.resolve({ outcome: "cancelled" as const })
      },
      onElicitation: (params) => {
        const s = owner(params?.sessionId)
        if (s?.historyPage) {
          s.historyPage.reject()
          return Promise.resolve({ action: "decline" as const })
        }
        return s ? this.handleElicitation(s, params) : Promise.resolve({ action: "decline" as const })
      },
      onExit: (_code, _signal, _tail) => {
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

  private async trackWarmedIdle(sessionID: string): Promise<void> {
    if (this.disposed) return
    const s = this.sessions.get(sessionID)
    // Only genuinely idle warmed sessions count: an in-flight start, a live
    // turn, a foreground reservation, a dead proc, or a torn-down session
    // means there's nothing to bound.
    if (!s || (s.foregroundCount ?? 0) > 0 || !s.proc || s.proc.isClosed || s.activeTurn || s.startLock || !s.acpSessionId) return
    this.untrackWarmedIdle(sessionID)
    this.warmedIdleSessions.push(sessionID)
    while (this.warmedIdleSessions.length > MAX_IDLE_WARMED_SESSIONS) {
      const victimID = this.warmedIdleSessions.find((id) => {
        const v = this.sessions.get(id)
        return (
          !!v &&
          !v.activeTurn &&
          !v.startLock &&
          !(v.foregroundCount && v.foregroundCount > 0) &&
          v.proc &&
          !v.proc.isClosed
        )
      })
      if (!victimID) break
      // Re-verify immediately before teardown so a turn that just started is
      // never interrupted by eviction.
      const victim = this.sessions.get(victimID)
      if (!victim || victim.activeTurn || victim.startLock || (victim.foregroundCount && victim.foregroundCount > 0)) break
      this.untrackWarmedIdle(victimID)
      try {
        // LRU eviction disposes ONLY the in-memory proc and clears s.proc —
        // it must NOT call resetSession / runStorageRemove, which would erase
        // the persisted acpSessionId needed for a later resume.
        const proc = victim.proc
        if (proc) {
          if (victim.proc === proc) {
            victim.relayOwner = undefined
            victim.proc = undefined
          }
          this.disposeRetired(proc)
        }
      } catch {}
    }
  }

  private untrackWarmedIdle(sessionID: string): void {
    const idx = this.warmedIdleSessions.indexOf(sessionID)
    if (idx !== -1) this.warmedIdleSessions.splice(idx, 1)
  }

  getState(sessionID: string): SessionPublicState {
    const s = this.sessions.get(sessionID)
    const dispatch = s?.activeTurn?.promptSettled ? undefined : s?.activeTurn?.dispatchedAt
    const phase = s?.stopSetup ? "preparing" : dispatch === undefined ? null :
      s?.firstUpdateMs === undefined ? "waiting" : "started"
    return {
      sessionID,
      mode: s?.reportedMode ?? s?.mode ?? "auto",
      codeModeEnabled: s?.codeModeEnabled ?? true,
      starting: Boolean(s?.startLock),
      acpSessionId: s?.acpSessionId ?? null,
      connected: Boolean(s?.proc && !s.proc.isClosed && s.acpSessionId),
      busy: Boolean(s?.activeTurn),
      phase,
      waitMs: phase === "waiting" && dispatch !== undefined ? elapsed(dispatch) : null,
      firstUpdateMs: s?.firstUpdateMs ?? null,
      ...(s?.proc && !s.proc.isClosed && s.acpSessionId ? s.occupancy : undefined),
      modelCount: this.catalog.length,
      relayedToolCount: s?.contextSnapshot?.mcpDescriptors.length ?? 0,
      lastError: s?.lastError ?? null,
      cooldownUntil: this.activeCooldownForSession(s)?.until ?? null,
    }
  }

  async setMode(sessionID: string, mode: AcpMode): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    const { proc, acpSessionId, config, startGeneration } = s
    if (!proc || proc.isClosed || !acpSessionId || !config) {
      // Offline preference: setup must still confirm it before dispatch.
      s.mode = mode
      s.reportedMode = undefined
      s.modeChangeFailed = undefined
    } else {
      const request: NonNullable<BridgeSession["modeRequest"]> = {}
      s.modeRequest = request
      const owns = () => !this.disposed && !s.resetLock && s.startGeneration === startGeneration &&
        s.proc === proc && s.config === config && s.modeRequest === request &&
        !proc.isClosed && this.activeProcs.has(proc)
      const check = () => {
        if (!owns()) throw new StaleAcpStartError()
        this.requireOpen(proc)
      }
      const previous = s.pendingModelChange ?? s.startLock
      const change = (async () => {
        await previous
        check()
        s.lastModeApplied = undefined
        s.lastModelId = undefined
        request.observing = true
        const applied = await config.applyMode(proc, acpSessionId, mode, check)
        check()
        confirmMode(s, config, mode, applied)
        s.lastModeApplied = applied
        s.mode = applied
        clearModeFailure(s)
      })()
      const barrier = change.catch(() => {})
      s.pendingModelChange = barrier
      try {
        await change
      } catch (err) {
        if (owns() && !(err instanceof AcpTransportClosedError || err instanceof StaleAcpStartError ||
            err instanceof PluginDisposedError)) {
          const observed = verifiedMode(config, request.observed)
          if (observed === mode && genericModeFailure(err)) {
            // Reconcile the notification, not the rejected RPC. Never retry it.
            s.mode = s.lastModeApplied = observed
            clearModeFailure(s)
          } else {
            if (observed) s.reportedMode = observed
            s.modeChangeFailed = mode
            s.lastError = MODE_FAILED
          }
        }
      } finally {
        if (s.pendingModelChange === barrier) s.pendingModelChange = undefined
        if (s.modeRequest === request) s.modeRequest = undefined
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async setCodeMode(sessionID: string, codeModeEnabled: boolean): Promise<SessionPublicState> {
    const s = this.getOrCreateSession(sessionID)
    s.codeModeEnabled = codeModeEnabled
    const snapshot = s.contextSnapshot
    if (snapshot) {
      s.contextSnapshot = undefined
      this.updateContextSnapshot(sessionID, snapshot)
    }
    // Retire the live launch, not the last durable binding. The new mode
    // will compare its profile before deciding whether resume is safe.
    await this.resetBinding(sessionID, true)
    return this.getState(sessionID)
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
          residual.turn.pendingPermissionCancels?.size || residual.proc !== s.proc ||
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
    return this.resetBinding(sessionID, false)
  }

  private async resetBinding(sessionID: string, keepStored: boolean): Promise<SessionPublicState> {
    this.steering.reset(sessionID)
    const s = this.sessions.get(sessionID)
    if (s) {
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
      s.historyPage?.reject()
      s.relayOwner = undefined
      // A torn-down session is idle-warmed no longer; drop it so stale
      // entries can't inflate the cap or get evicted later.
      this.untrackWarmedIdle(sessionID)
      try {
        // An explicit reset can be the first action after a worker restart.
        // Check storage under the same barrier that protects removal.
        if (verify === "stored" && !(await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`)))) {
          throw new Error("Unknown ACP session")
        }
        if (prevReset) {
          try {
            await prevReset
          } catch {}
        }
        // Invalidate any in-flight ensureAcpSession start, then wait for it to
        // settle so it cannot install a stale proc after we clean up.
        // Note: a foreground turn already awaiting ensureAcpSession transparently
        // retries after this reset and installs with the current mode (seamless
        // setCodeMode handoff) — that post-reset install is by design. Background
        // warms never retry, so a user reset during a pure warm stays torn down.
        s.startGeneration++
        const inFlight = s.startLock
        if (inFlight) {
          try {
            await inFlight
          } catch {}
        }
        await this.handleInterrupt(sessionID, "Session reset by user")
        s.pendingSteerFailure = undefined
        s.detachedStops = undefined
        s.pendingModelChange = undefined
        // Only explicit idle reset can reach this point with a cancelled
        // residual. Hold both barriers until settlement or forced teardown.
        const settling = verify && s.settlingPrompt
        const wedged = settling && await settlementTimedOut(settling) && s.settlingPrompt === settling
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
        s.launchBody = undefined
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
        s.pendingPreambleSessionId = undefined
        s.settlingOwner?.release()
        s.settlingPrompt = undefined
        s.settlingOwner = undefined
        s.lastContextUsed = undefined
        s.occupancy = undefined
        s.firstUpdateMs = undefined
        this.untrackWarmedIdle(sessionID)
        if (!keepStored) await this.runStorageRemove(sessionID)
        if (verify) {
          const remaining = await Effect.runPromise(this.ctx.storage.get(`${STORAGE_KEY_PREFIX}${sessionID}`))
          if (remaining != null) throw new Error("Stored ACP session was not cleared")
        }
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  async deleteSession(sessionID: string): Promise<void> {
    this.steering.clear(sessionID)
    // Unlike a mode reset, deletion must not let a foreground caller
    // transparently restart after the barrier (even during cooldown I/O).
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
   * Soft reset for model-switch handoffs: closes the old ACP session
   * server-side but KEEPS the live `agy` proc (no respawn, no re-auth).
   * The next turn creates a fresh ACP session on the same proc with the
   * current tools and restores history via the plain-text handoff.
   * Full `resetSession` (proc dispose) remains for user resets, mode flips,
   * and error recovery.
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
        s.pendingSteerFailure = undefined
        s.detachedStops = undefined
        // Handoff reuses the proc. Serialize even closeSession behind a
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
        s.pendingPreambleSessionId = undefined
        s.settlingOwner?.release()
        s.settlingPrompt = undefined
        s.settlingOwner = undefined
        s.lastContextUsed = undefined
        s.occupancy = undefined
        s.firstUpdateMs = undefined
        this.untrackWarmedIdle(sessionID)
        // Keep the old binding until a replacement can be published. Read
        // and validate it once under the ordinary session-start lock.
        s.forceFreshStart = true
      } finally {
        if (s.resetLock === resetGate) s.resetLock = undefined
        releaseReset!()
      }
    }
    this.notifyChanged(sessionID)
    return this.getState(sessionID)
  }

  private finishYieldedStep(s: BridgeSession, turn: ActiveTurn, raw: string, parked = false): void {
    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)
    // An empty stop (even with reasoning) triggers a synthetic retry before
    // OpenCode promotes its inbox. Never invent assistant history.
    const local = turn.primary && !turn.visible
    if (local) this.emitStatus(turn, raw === "host_execution_finished"
      ? "OpenCode finished without returning a tool result."
      : STEER_STATUS)
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw },
      // A parked reader is only an intermediate step of the same live prompt.
      usage: parked ? buildUsage() : primaryUsage(s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } },
    })
    const ctrl = this.detachController(turn)
    try { ctrl?.close() } catch {}
  }

  /**
   * Cleanly yield an active turn so a steered prompt or a superseding
   * `doStream` replaces it promptly: close open blocks/tools, finish the
   * stream with a stop `finish` (never an `error` chunk, which OpenCode would
   * surface as a false `provider.unknown` model error), cancel the in-flight
   * `agy` prompt, and keep a settling barrier so the next dispatch waits for
   * the cancelled prompt to settle server-side. Idempotent: a no-op when the
   * session has no active turn (including rapid duplicate steers).
   */
  private async yieldActiveTurn(sessionID: string, mcpReason: string, rawFinish: string): Promise<void> {
    const s = this.sessions.get(sessionID)
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    const detachedCallIds =
      !turn.controller && turn.dispatchedCallIds.size > 0 ? new Set(turn.dispatchedCallIds) : undefined

    this.clearTurnWaits(turn, mcpReason, "halt")
    if (turn.controller || detachedCallIds) {
      this.finishYieldedStep(s, turn, rawFinish)
      if (detachedCallIds) this.recordDetachedStop(s, detachedCallIds, turn.bufferedParts)
    } else {
      // Detached controller with no outstanding tool continuation: drop the
      // buffered partial blocks so the next turn starts clean.
      turn.activeNativeTools.clear()
      this.detachController(turn)
    }

    // Relinquish the turn synchronously before awaiting cancellation so rapid
    // duplicate steers are idempotent no-ops. Never overwrite an existing
    // `settlingPrompt` barrier owned by the in-flight `proc.prompt(...)`.
    turn.cancelled = true
    s.activeTurn = undefined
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
      if (s) s.pendingSteerFailure = undefined
      s?.stopSetup?.(new SetupSupersededError())
    }
    if (!s?.activeTurn) return
    const turn = s.activeTurn
    this.clearTurnWaits(turn, reason)

    // Relinquish the turn before cancellation can settle the prompt or cause
    // an exit. The settlingPrompt barrier still protects the next dispatch.
    this.finishControllerWithError(turn, new Error(reason))
    turn.cancelled = true
    s.activeTurn = undefined
    this.cancelTurn(s, turn)
    this.notifyChanged(sessionID)
  }

  private clearTurnWaits(turn: ActiveTurn, text: string, outcome: "halt" | "discard" = "discard"): void {
    turn.heldStep?.finish(outcome)
    if (turn.awaitingSteer) clearTimeout(turn.awaitingSteer)
    turn.awaitingSteer = undefined
    turn.guard?.stop()
    this.cancelPendingPermissions(turn)
    if (turn.flushTimer) {
      clearTimeout(turn.flushTimer)
      turn.flushTimer = undefined
    }
    this.rejectPendingMcp(turn, text)
    turn.dispatchedCallIds.clear()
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

  private finishTurnCleanStop(
    s: BridgeSession,
    turn: ActiveTurn,
    text: string,
    rawFinish: string,
    local = false,
  ): void {
    if (turn.awaitingSteer) s.pendingSteerFailure = text
    const detachedCallIds =
      !turn.controller && turn.dispatchedCallIds.size > 0 ? new Set(turn.dispatchedCallIds) : undefined
    this.clearTurnWaits(turn, text)
    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)
    this.emitStatus(turn, text, local)
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified: "stop", raw: rawFinish },
      usage: primaryUsage(s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } },
    })
    if (detachedCallIds) {
      this.recordDetachedStop(s, detachedCallIds, turn.bufferedParts, true)
    }
    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
    }
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.auxiliary.dispose()
    this.steering.clear()
    // Close readers before the first await. Initializing processes are
    // already tracked, so dispose them without waiting for RPCs to finish.
    const snapshot = [...this.sessions.values()]
    for (const s of snapshot) {
      s.relayOwner = undefined
      s.stopSetup?.(new PluginDisposedError())
      s.settlingOwner?.release()
      if (s.activeTurn) {
        this.finishTurnCleanStop(
          s,
          s.activeTurn,
          "Plugin reloaded (e.g. file saved during development) — agy sessions were torn down. Send a new message to continue; history restores via text handoff.",
          "plugin_unloaded",
          true,
        )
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
    this.sessions.clear()
    this.warmedIdleSessions.length = 0
    try {
      await this.mcpRelay.stop()
    } catch {}
  }

  private notifyChanged(sessionID: string): void {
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
    // Decode the stored format independently of the requested mode. Only
    // an exact profile match below grants permission to resume the ID.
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
          const g = val.guidance as Partial<GuidanceReceipt> | null
          const hash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)
          if (!profile || !g || !hash(g.agent) || !hash(g.baseline) ||
              (g.through !== undefined && !hash(g.through)) ||
              (g.pendingCatalog !== undefined && !hash(g.pendingCatalog))) throw invalid
          guidance = { agent: g.agent, baseline: g.baseline, ...(g.through && { through: g.through }),
            ...(g.pendingCatalog && { pendingCatalog: g.pendingCatalog }) }
          if (g.partial !== undefined) {
            const part = g.partial
            if (!part || !["baseline", "notice", "catalog"].includes(part.kind) || !hash(part.key) ||
                !Number.isSafeInteger(part.offset) || part.offset < 1 || part.offset > 128 * 1024) throw invalid
            guidance.partial = { kind: part.kind, key: part.key, offset: part.offset }
          }
        }
        if ("sync" in val && !validRecord(val.sync)) throw invalid
        return { id, profile, handoff: val.handoff, project: val.project, guidance,
          ...("sync" in val && { sync: val.sync as RecordState }) }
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
    const previous = this.bindingWrites.get(sessionID)
    const write = previous ? previous.then(action, action) : action()
    this.bindingWrites.set(sessionID, write)
    try { await write } finally {
      if (this.bindingWrites.get(sessionID) === write) this.bindingWrites.delete(sessionID)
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

  private runStorageSet(s: BridgeSession, id: string, { handoff, cleanup, sync = s.sync }: {
    handoff: boolean; cleanup?: boolean; sync?: RecordState
  }): Promise<void> {
    const record = { id, profile: s.profile ?? null, project: digest(s.cwd), handoff,
      ...(sync && { sync }),
      ...(s.guidance && { guidance: { ...s.guidance } }) }
    return this.writeBinding(s.sessionID, async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await Effect.runPromise(this.ctx.storage.set(`${STORAGE_KEY_PREFIX}${s.sessionID}`, record))
          break
        } catch {
          // Acknowledgement is idempotent. Retry it before releasing the turn.
          if (handoff || attempt > 0) throw new AcpPreflightError("Could not save the Antigravity session. Your prompt was not sent. Try again.")
        }
      }
      if (cleanup) await this.removeLegacyMarker(s.sessionID)
    })
  }

  private runStorageRemove(sessionID: string): Promise<void> {
    return this.writeBinding(sessionID, async () => {
      try {
        await Effect.runPromise(this.ctx.storage.remove(`${STORAGE_KEY_PREFIX}${sessionID}`))
      } catch {}
      try {
        await Effect.runPromise(this.ctx.storage.remove(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`))
      } catch {}
      await this.removeLegacyMarker(sessionID)
    })
  }

  private async runPreambleDeliveredGet(sessionID: string): Promise<string | undefined> {
    try {
      const val = await Effect.runPromise(
        this.ctx.storage.get(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`),
      )
      return typeof val === "string" && val.length > 0 ? val : undefined
    } catch {
      return undefined
    }
  }

  private async runPreambleDeliveredSet(sessionID: string, acpSessionId: string): Promise<void> {
    try {
      await Effect.runPromise(
        this.ctx.storage.set(`${PREAMBLE_STORAGE_KEY_PREFIX}${sessionID}`, acpSessionId),
      )
    } catch {}
  }

  /** A closed transport is not a rejected model option or an invalid stored session. */
  private requireOpen(proc: AcpProcess, err?: unknown): void {
    if (this.disposed) throw new PluginDisposedError()
    if (err instanceof AcpTransportClosedError) throw err
    if (proc.isClosed) throw new AcpTransportClosedError("process_exit")
  }

  private trackStart(s: BridgeSession, start: Promise<void>): Promise<void> {
    s.startLock = start.finally(() => {
      s.setupUpdates = undefined
      s.startProc = undefined
      s.startLock = undefined
    })
    return s.startLock
  }

  private async ensureAcpSession(
    s: BridgeSession,
    opts?: { readonly retryOnStale?: boolean; readonly hasHistory?: boolean; readonly frame?: Frame; readonly foreign?: boolean; readonly inlineBytes?: number },
  ): Promise<{ proc: AcpProcess; acpSessionId: string; freshSession: boolean }> {
    if (this.disposed) throw new PluginDisposedError()
    // A cancelled foreground caller can leave a shared start to its successor,
    // but must not start another one after a reset invalidated that work.
    const caller = opts?.retryOnStale === false ? undefined : s.stopSetup
    const superseded = () => caller !== undefined && s.stopSetup !== caller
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
      // A live session owns its original persona. Only project and selected
      // agent are launch-scoped; mutable guidance travels with the prompt.
      const current = s.proc
      const moved = current && await this.sessionDirectory(s) !== s.cwd
      if (this.disposed) throw new PluginDisposedError()
      if (superseded()) throw new StaleAcpStartError()
      if (s.proc !== current || s.resetLock || s.startLock) continue
      const changedTools = s.proc && s.acpSessionId && s.acpToolsSignature !== undefined &&
        s.acpToolsSignature !== acpToolsSignatureFor(s)
      // agy 1.6.4 has no idle SSE channel. Rebind on a *new* child: even
      // close + resume on the old child can still invoke stale wrappers.
      const rebind = changedTools && !s.pristine && s.proc?.supportsResume === true
      if (rebind && s.pendingModelChange) {
        await s.pendingModelChange
        continue
      }
      if (s.proc && (moved || s.guidance?.agent !== this.launchIdentity(s) || rebind)) {
        const previous = s.proc
        s.relayOwner = undefined
        s.proc = undefined
        s.cancelledResumeId = s.acpSessionId ?? s.cancelledResumeId
        s.acpSessionId = undefined
        s.pendingModelChange = undefined
        if (rebind) {
          this.intentionallyDisposed.add(previous)
          this.activeProcs.delete(previous)
          await this.trackStart(s, previous.dispose().catch(() => { previous.killImmediate() }))
          continue
        }
        this.disposeRetired(previous)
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
        s.proc && s.acpSessionId &&
        (!changedTools || !s.pristine)
      ) {
        this.preflight(s.cwd, s.codeModeEnabled)
        return { proc: s.proc, acpSessionId: s.acpSessionId, freshSession: false }
      }
      break
    }
    if (this.disposed) throw new PluginDisposedError()

    // Capture the mode/generation up front: a concurrent setCodeMode() /
    // resetSession() invalidates this start before it installs s.proc.
    const startCodeMode = s.codeModeEnabled
    const startGeneration = s.startGeneration
    const profile = this.desiredProfile(s)
    const identity = this.launchIdentity(s)
    const requested = s.contextSnapshot?.systemText ?? ""
    let context = identity && s.guidance?.agent === identity && (s.proc || !s.forceFreshStart)
      ? s.launchBody ?? requested : requested
    // Only an empty, never dispatched warm session can reach refreshId.
    let installed = s.proc
    const refreshId = installed && s.acpSessionId
    s.startProc = installed
    // Re-checked after every await below: an invalidation landing mid-start
    // must abort before any further side effects (spawn, storage read, resume,
    // session/new), not just before install.
    const checkStart = (err?: unknown) => {
      if (this.disposed) throw new PluginDisposedError()
      if (s.startGeneration !== startGeneration || s.codeModeEnabled !== startCodeMode) {
        throw new StaleAcpStartError()
      }
      if (installed && s.proc !== installed) throw new AcpTransportClosedError("process_exit")
      if (s.startProc) this.requireOpen(s.startProc, err)
      if (profile && (identity !== this.launchIdentity(s) || requested !== (s.contextSnapshot?.systemText ?? ""))) {
        throw new AcpPreflightError("The OpenCode agent changed. Your prompt was not sent.")
      }
    }
    let freshSession = false
    // Boxed so the adoption below survives analysis: assignments made inside
    // the start closure are invisible to outer control-flow narrowing, which
    // would otherwise shrink a plain `let` to its `undefined` initializer.
    const adoption: { winner?: { proc: AcpProcess; acpSessionId: string } } = {}
    const startPromise = (async () => {
      const refreshing = Boolean(refreshId && startCodeMode)
      let proc = refreshing ? installed : undefined
      let relayOwner: BridgeSession["relayOwner"]
      try {
        const dir = await this.sessionDirectory(s)
        checkStart()
        if (dir !== s.cwd) {
          if (installed) throw new AcpPreflightError(PROJECT_CHANGED)
          context = requested
          s.launchBody = undefined
          // Re-read the last durable project binding, including on retry
          // after a failed replacement in a different directory.
          s.acpSessionId = undefined
          s.cancelledResumeId = undefined
        }
        s.cwd = dir
        const codeModeEnabled = s.codeModeEnabled
        const harness = this.preflight(s.cwd, codeModeEnabled)
        // Only a matching launch profile survives a soft handoff.
        if (installed) {
          proc = installed
        } else {
          try {
            proc = this.createBridgeProc(s, harness ? context : undefined)
          } catch (err) {
            if (!harness || err instanceof AgyNotFoundError || err instanceof AcpProtocolError) throw err
            throw new AcpPreflightError("Could not verify or launch the OpenCode harness. Your prompt was not sent.")
          }
        }
        s.startProc = proc

        if (!installed) {
          await proc.initialize()
          checkStart()
          // Only a successful authentication reply authorizes session setup.
          try {
            await proc.authenticate()
          } catch (err) {
            checkStart(err)
            throw new AcpPreflightError("Antigravity authentication failed. Please send your message again.")
          }
        }
        // Unbounded waits above (initialize/authenticate, possibly gated for a
        // long time): re-check before touching storage or the ACP session.
        checkStart()
        if (codeModeEnabled && proc.supportsHttpMcp === false) {
          throw new AcpPreflightError("This agent does not support HTTP MCP. Switch to Pure ACP to send a prompt.")
        }
        if (refreshId) {
          s.relayOwner = undefined
          if (s.pendingModelChange) await s.pendingModelChange
          checkStart()
          await proc.closeSession(refreshId)
        }
        const retained = s.deferredSessionId ? undefined : s.acpSessionId ?? s.cancelledResumeId
        const previous: StoredBinding | undefined = refreshId && !s.deferredSessionId ? undefined :
          retained ? { id: retained, profile: s.profile, guidance: s.guidance, handoff: !!s.pendingFreshHandoff, sync: s.sync } :
            await this.runStorageGet(s.sessionID)
        // A+B stored only a persona hash. Require that exact match once
        // before upgrading to the stable template + selected agent identity.
        const compatible = previous?.guidance
          ? previous.guidance.agent === identity && previous.profile?.split(":")[0] === HARNESS_PROFILE_ID
          : previous?.profile === profile
        const sameLaunch = compatible && (!previous?.project || previous.project === digest(dir))
        const frame = opts?.frame
        const plan = frame && previous?.sync && decision(frame, previous.sync)
        // Pre-sync bindings can resume in place once, except across a
        // checkpoint: no old binding proves it saw a host replacement.
        const changed = (frame && needsRebuild(frame, plan, opts?.inlineBytes ?? PAGE_BYTES, previous?.handoff)) ||
          (!previous?.sync && frame && (opts?.foreign || frame.past.some(g => g.checkpoint)))
        const storedId = previous && sameLaunch && !changed &&
          (!s.forceFreshStart || (!installed && previous.handoff)) && proc.supportsResume !== false
          ? previous.id : undefined
        checkStart()
        if (codeModeEnabled) {
          await this.mcpRelay.start()
          checkStart()
        }
        // Code Mode by default: attaches only the single 'oc' Code Mode MCP server.
        // Pure ACP opt-out uses zero bridged MCPs, 100% native agy acp.
        const provisionRelay = (proc: AcpProcess) => {
          if (!codeModeEnabled) return []
          this.preflight(s.cwd, codeModeEnabled)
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
        if (sameLaunch && previous?.sync && !previous.handoff && plan?.kind === "changed" &&
            plan.proof.length && proc.supportsVerifiedFork) {
          try {
            const branch = await proc.verifiedFork(previous.id, s.cwd, provisionRelay(proc), plan.proof)
            checkStart()
            if (branch) {
              res = branch.session
              resumedSessionId = res.sessionId
              let i = 0
              forked = { groups: previous.sync.groups.slice(0, plan.forkAt).map(g =>
                g.boundary ? { hash: g.hash, boundary: branch.turns[i++] } : g) }
            }
          } catch (err) {
            checkStart(err)
            if ((err as any)?.acpCode === -32000 || err instanceof AcpPreflightError) throw err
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
            if (!mayFallBackToNewSession(err)) throw new AcpResumeFailedError()
            res = undefined
            s.setupUpdates = { generation: startGeneration, latest: new Map() }
          }
          checkStart()
        }

        if (!resumedSessionId) {
          freshSession = true
          try {
            res = await proc.newSession({ cwd: s.cwd, mcpServers: provisionRelay(proc) })
          } catch (err) {
            checkStart(err)
            if (!previous || err instanceof AcpPreflightError || err instanceof AcpProtocolError) throw err
            throw new AcpPreflightError("Could not start the replacement Antigravity session. Your prompt was not sent. Try again.")
          }
        }

        const deliveredPreambleId = resumedSessionId ? await this.runPreambleDeliveredGet(s.sessionID) : undefined
        // Mode flipped (or session reset) while this start was in flight:
        // let the catch block dispose the stale proc without installing it.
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
        if (pending.overflow) throw new AcpProtocolError()
        try {
          for (const update of pending.latest.get(sessionId)?.values() ?? []) applyConfigUpdate(config, update)
        } catch {
          throw new AcpProtocolError()
        }
        s.proc = proc
        installed = proc
        s.occupancy = undefined
        s.sync = forked ?? (resumedSessionId ? previous?.sync : undefined)
        s.profile = resumedSessionId ? previous?.profile : profile && harnessProfileId(context)
        s.launchBody = identity ? context : undefined
        s.guidance = identity ? (resumedSessionId && previous?.guidance
          ? previous.guidance : { agent: identity, baseline: digest(context) }) : undefined
        s.pristine = freshSession
        s.acpSessionId = sessionId
        s.cancelledResumeId = undefined
        s.config = config
        s.acpToolsSignature = toolsSignature
        s.lastModelId = undefined
        s.lastModeApplied = undefined
        if (s.lastError !== MODE_FAILED) s.lastError = null
        // A fresh id can be persisted before the first prompt. Only this
        // in-memory pair distinguishes its resume from a pre-upgrade session.
        const unprompted = freshSession || s.pendingPreambleSessionId === s.acpSessionId
        // Warms don't yet know the transcript. A brand-new foreground
        // conversation with no history has no handoff to commit or retry.
        s.pendingFreshHandoff = (freshSession ? !!previous || opts?.hasHistory !== false : previous?.handoff) || undefined
        s.deferredSessionId = (freshSession || forked) && (previous || frame?.past.length) ? s.acpSessionId : undefined
        s.forceFreshStart = undefined
        if (!unprompted && deliveredPreambleId === undefined) {
          // Pre-upgrade resume: sessions stored before the preamble marker
          // existed have an id but no marker, and already own history — treat
          // the preamble as delivered instead of injecting it mid-conversation.
          s.pendingPreambleSessionId = undefined
          await this.runPreambleDeliveredSet(s.sessionID, s.acpSessionId)
          checkStart()
        } else {
          s.pendingPreambleSessionId =
            unprompted || deliveredPreambleId !== s.acpSessionId ? s.acpSessionId : undefined
        }
        // Replacements wait for a configured foreground request. Brand-new
        // warms persist now for LRU eviction.
        if (!s.deferredSessionId) {
          await this.runStorageSet(s, s.acpSessionId, { handoff: !!s.pendingFreshHandoff, cleanup: previous?.legacyMarker })
          checkStart()
        }

        if (hasLiveModelCatalog(res)) {
          const live = normalizeCatalog(buildModelCatalog(res))
          if (live.length > 0 && catalogSignature(live) !== catalogSignature(this.catalog)) {
            const updatedAt = Date.now()
            this.catalog = live
            sharedCatalog = live
            sharedCatalogUpdatedAt = updatedAt
            void this.persistCatalog(live, updatedAt)
            if (!this.disposed) {
              this.onCatalogChanged?.()
            }
          }
        }

        checkStart()
        {
          const requested = s.modeChangeFailed ?? s.mode
          let applied: AcpMode
          try {
            applied = await s.config.applyMode(proc, s.acpSessionId, requested, checkStart)
          } catch (err) {
            checkStart(err)
            throw selectionFailure(err, "Mode")
          }
          checkStart()
          confirmMode(s, s.config, requested, applied)
          s.lastModeApplied = applied
          if ((s.modeChangeFailed ?? s.mode) === requested) {
            s.mode = applied
            clearModeFailure(s)
          }
        }
      } catch (err) {
        if (s.relayOwner === relayOwner) s.relayOwner = undefined
        if (!proc) throw err
        if (refreshing) {
          // A reset must not turn an uncertain refresh into a retryable cold
          // start for either the owner or a waiter on this same startLock.
          if (this.disposed) err = new PluginDisposedError()
          else if (!(err instanceof PluginDisposedError || err instanceof AcpTransportClosedError || err instanceof AcpPreflightError)) {
            err = proc.isClosed || s.proc !== proc
              ? new AcpTransportClosedError("process_exit")
              : new AcpRefreshFailedError()
          }
        }
        if (s.proc === proc) {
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
      // Our own start was superseded mid-flight (mode flip / reset): the stale
      // proc was already disposed without being installed. Foreground turns
      // retry once with the current mode (each retry needs a fresh
      // invalidation, so no loop); background warms stay quiet so a reset
      // really tears down instead of eagerly reinstalling behind it.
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
      return { proc: winner.proc, acpSessionId: winner.acpSessionId, freshSession: false }
    }
    if (this.disposed) throw new PluginDisposedError()
    const { proc, acpSessionId } = s
    if (!proc || !acpSessionId) throw new AcpTransportClosedError("process_exit")
    this.requireOpen(proc)
    if (!s.stopSetup) this.notifyChanged(s.sessionID)
    return { proc, acpSessionId, freshSession }
  }

  private beginPrompt(s: BridgeSession, turn: ActiveTurn): PromptOwner {
    let resolve!: () => void
    const barrier = new Promise<void>((done) => { resolve = done })
    const { proc, acpSessionId, modelID, generation } = turn
    const owner: PromptOwner = {
      turn, proc, acpSessionId, modelID, generation, pending: 0, dispatched: 0, winningDispatch: 0,
      pendingReplies: new Set(),
      harnessStep: turn.harness ? {} : undefined,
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

  private cancelTurn(s: BridgeSession, turn: ActiveTurn): void {
    const { proc, acpSessionId } = turn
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
  }

  private watchPrompt(s: BridgeSession, turn: ActiveTurn, proc: AcpProcess, acpSessionId: string): void {
    const ms = parsePromptTimeout(this.ctx.options?.promptTimeoutMs) ??
      parsePromptTimeout(process.env.AGY_PROMPT_TIMEOUT_MS) ?? 5_400_000
    if (!ms) return

    let timer: ReturnType<typeof setTimeout> | undefined
    let token = 0
    let permissions = 0
    const clear = () => {
      token++ // A cleared callback may already be queued, even on the same turn.
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    }
    const syncWaits = (permissionDelta = 0) => {
      permissions += permissionDelta
      if (permissions > 0) return clear()
      // Aborted requests leave their dispatched IDs behind for routing only.
      if (!turn.controller) {
        for (const call of turn.pendingMcpCalls.values()) {
          if (call.emittedToOpenCode && !call.resolved) return clear()
        }
      }
      if (timer !== undefined) return
      const armed = token
      timer = setTimeout(() => {
        if (armed !== token) return
        turn.guard?.stop()
        if (
          this.disposed || s.resetLock || s.activeTurn !== turn || turn.promptSettled || turn.abortedOnApiError ||
          s.proc !== proc || s.acpSessionId !== acpSessionId || proc.isClosed || !this.activeProcs.has(proc)
        ) return

        const queued = [...turn.pendingMcpCalls.values()].filter((c) => !c.emittedToOpenCode && !c.resolved).length
        const open = turn.activeNativeTools.size
        const notice = `Antigravity ACP timed out after ${ms} ms of inactivity. The prompt remains unanswered. ` +
          `Open native tools: ${open}. Queued OpenCode calls: ${queued}. ` +
          "Final confirmation was lost; any unfinished tool outcome is unknown. Verify any changes before sending a new message."
        this.retireProc(s, proc, { acpSessionId, notice })
      }, ms)
      timer.unref?.()
    }
    turn.guard = {
      syncWaits,
      progress() {
        if (timer === undefined) return // Still paused; the last wait resumes a full interval.
        clear()
        syncWaits()
      },
      stop() {
        clear()
        turn.guard = undefined
      },
    }
    syncWaits()
  }

  private retireProc(s: BridgeSession, proc: AcpProcess, failure?: {
    acpSessionId: string; notice: string; protocol?: boolean
  }): void {
    this.activeProcs.delete(proc)
    if (this.disposed || this.intentionallyDisposed.has(proc) || s.proc !== proc) return
    this.untrackWarmedIdle(s.sessionID)
    const notice = failure?.notice ?? TRANSPORT_LOST
    s.lastError = notice
    s.relayOwner = undefined
    s.proc = undefined
    // Local timeout and protocol failure retire the transport, not the native session.
    s.acpSessionId = failure?.acpSessionId
    s.acpToolsSignature = undefined
    s.lastModelId = undefined
    s.pendingModelChange = undefined
    s.lastModeApplied = undefined
    s.settlingOwner?.release()
    s.settlingPrompt = undefined
    s.settlingOwner = undefined
    s.deferredSessionId = undefined
    if (failure) {
      // Relinquish ownership before either call can cause an exit. Neither
      // cancellation nor the old prompt may block an explicit session/resume.
      this.intentionallyDisposed.add(proc)
      if (!failure.protocol) {
        try { void Promise.resolve(proc.notifyCancel(failure.acpSessionId)).catch(() => {}) } catch {}
      }
      try { void Promise.resolve(proc.killImmediate()).catch(() => {}) } catch {}
    } else {
      s.stopSetup?.(new AcpTransportClosedError("process_exit"), proc)
    }
    const turn = s.activeTurn
    if (turn) {
      if (turn.promptSettled && !turn.promptError) {
        // A tool-calls finish closed the last controller. Keep only the output
        // for its matching continuation, not the turn or pending MCP requests.
        if (!turn.controller && turn.dispatchedCallIds.size) {
          this.recordDetachedStop(s, new Set(turn.dispatchedCallIds), turn.bufferedParts)
        }
        return this.finalizeTurnStop(s, turn)
      }
      // finishTurnCleanStop records any detached terminal record itself.
      const reason = failure?.protocol ? "acp_protocol_error" : failure ? "acp_prompt_timeout" : "acp_transport_lost"
      this.finishTurnCleanStop(s, turn, notice, reason, true)
    }
    this.notifyChanged(s.sessionID)
  }

  private recordDetachedStop(
    s: BridgeSession,
    callIds: Set<string>,
    parts: LanguageModelV3StreamPart[],
    failed = false,
  ): void {
    const stops = (s.detachedStops ??= [])
    stops.push({ callIds, parts, failed })
    while (stops.length > 32) stops.shift()
  }

  private cancelPendingPermissions(turn: ActiveTurn): void {
    if (!turn.pendingPermissionCancels) return
    for (const cancel of [...turn.pendingPermissionCancels]) {
      try {
        cancel()
      } catch {}
    }
    turn.pendingPermissionCancels.clear()
  }

  /**
   * Trip the circuit breaker for an API error that arrives after the turn was
   * relinquished (steer/supersede) but while its prompt still owns
   * `settlingPrompt`. Must run BEFORE the barrier is released so a waiting
   * follow-up observes the cooldown instead of racing a dead pool.
   */
  private tripSettlingPromptBreaker(
    s: BridgeSession,
    proc: AcpProcess,
    acpSessionId: string,
    modelID: string,
    message: string,
    kind: "global" | "pool",
  ): void {
    if (kind === "global") {
      const rec = this.tripCircuitBreaker(message, "global")
      s.lastError = rec.reason
      void this.runStorageRemove(s.sessionID)
      this.intentionallyDisposed.add(proc)
      this.activeProcs.delete(proc)
      if (s.proc === proc) {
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
      const rec = this.tripCircuitBreaker(message, quotaBucketForModel(modelID))
      s.lastError = rec.reason
      if (!proc.isClosed) {
        try {
          proc.notifyCancel(acpSessionId)
        } catch {}
      }
    }
    this.notifyChanged(s.sessionID)
  }

  /** Draining final stdout is allowed after close; executing tools is not.
   * An already settled turn can still receive a result for a dispatched ID. */
  private liveTurn(s: BridgeSession | undefined, allowSettled = false): ActiveTurn | undefined {
    const turn = s?.activeTurn
    if (!s || !turn || this.disposed || s.resetLock || turn.abortedOnApiError ||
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
      this.finishTurnCleanStop(s, turn, TRANSPORT_LOST, "acp_transport_lost", true)
      this.notifyChanged(s.sessionID)
    })
  }

  private harnessTool(s: BridgeSession, turn: ActiveTurn, name: string): string | undefined {
    const h = turn.harness
    const p = h?.provision
    const snap = s.contextSnapshot
    if (!h || !p || !snap || this.liveTurn(s) !== turn ||
        p !== s.relayOwner?.provision || p.proc !== turn.proc ||
        p.agent !== snap.agent || p.catalog.signature !== s.acpToolsSignature) return
    const original = p.catalog.names.get(name)
    if (!original || original !== snap.mcpSafeToOriginal.get(name) || !h.available(original) ||
        !Object.hasOwn(snap.tools, original)) return
    try {
      const info = snap.tools[original]
      if (p.catalog.contracts.get(name) !== JSON.stringify([original, info.description, info.input])) return
      if (harnessSignature(snap.tools) !== snap.toolSignature || !this.preflight(s.cwd, s.codeModeEnabled)) return
    } catch {
      return
    }
    return original
  }

  private warnHarness(turn: ActiveTurn): void {
    if (!turn.harness || turn.harness.warned) return
    turn.harness.warned = true
    this.emitStatus(turn, HARNESS_ANOMALY)
  }

  // ACP observations describe permission candidates, never execution. There
  // is no shared request ID with HTTP tools/call; do not pair by order, title
  // or arguments, and never hold up an authenticated call for a terminal.
  private observeHarness(s: BridgeSession, turn: ActiveTurn, update: AcpSessionUpdate): void {
    if (this.liveTurn(s) !== turn) return
    const observations = turn.harness!.observations
    const id = update.toolCallId
    if (!nonBlank(id)) return this.warnHarness(turn)
    const old = observations.get(id)
    const start = update.sessionUpdate === "tool_call"
    const name = start || update.name !== undefined ? update.name : old?.name
    const terminal = ["completed", "failed", "error", "cancelled"].includes(update.status ?? "")
    if (!nonBlank(name) || !name.startsWith(OC_PREFIX) || !turn.harness!.provision.catalog.names.has(name.slice(OC_PREFIX.length)) ||
        (start ? observations.has(id) : !old || old.name !== name || old.terminal && !terminal) ||
        (!terminal && update.status !== undefined && update.status !== "pending" && update.status !== "in_progress")) {
      observations.set(id, null)
      return this.warnHarness(turn)
    }
    if (!old || (terminal && !old.terminal)) turn.guard?.progress()
    observations.set(id, { name, used: old?.used ?? false, terminal })
  }

  private async handlePermissionRequest(
    s: BridgeSession,
    params: AcpPermissionRequestParams,
  ): Promise<AcpPermissionOutcome> {
    const turn = this.liveTurn(s)
    const owner = s.settlingOwner
    if (!turn) {
      return { outcome: "cancelled" }
    }
    const { options: opts, toolCall } = params
    const h = turn.harness
    const id = toolCall?.toolCallId
    const observed = h && nonBlank(id) ? h.observations.get(id) : undefined
    const deny = (): AcpPermissionOutcome => {
      if (h) {
        // Don't let a later list or corrected request revive a denied ID.
        if (nonBlank(id)) h.observations.set(id, null)
        this.warnHarness(turn)
      }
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
    if (h) {
      // This only releases agy's MCP wrapper. The host independently decides
      // whether to run the HTTP request and its denial remains an MCP error.
      if (!observed || observed.used || observed.terminal || observed.name !== toolCall.name || !h.provision.listed ||
          ("status" in toolCall && toolCall.status !== undefined && toolCall.status !== "pending" && toolCall.status !== "in_progress") ||
          !this.harnessTool(s, turn, observed.name.slice(OC_PREFIX.length))) return deny()
      observed.used = true
      return { outcome: "selected", optionId: allowOpt }
    }

    const toolName = toolCall.name ?? toolCall.kind ?? toolCall.title ?? toolCall.toolCallId!
    const title = String(params.toolCall?.title ?? toolName)
    const resources: string[] = []
    if (Array.isArray(params.toolCall?.locations)) {
      for (const loc of params.toolCall.locations) {
        if (loc?.path) resources.push(loc.path)
      }
    }
    if (resources.length === 0) resources.push(title)

    let cancelled = false
    let cancelPermission: (() => void) | undefined
    try {
      const ac = new AbortController()
      let resolveCancelled!: (value: "cancelled") => void
      const cancelGate = new Promise<"cancelled">((resolve) => {
        resolveCancelled = resolve
      })
      cancelPermission = () => {
        if (cancelled) return
        cancelled = true
        ac.abort()
        resolveCancelled("cancelled")
      }
      ;(turn.pendingPermissionCancels ??= new Set()).add(cancelPermission)
      let approval: Promise<void>
      try {
        approval = Effect.runPromise(
          this.ctx.permission.assert({
            sessionID: s.sessionID as any,
            agent: (s.contextSnapshot?.agent ?? "build") as any,
            action: `antigravity.${params.toolCall?.kind ?? toolName}`,
            resources,
            metadata: {
              tool: toolName,
              title,
              rawInput: params.toolCall?.rawInput,
            },
          }),
          { signal: ac.signal },
        ).then(() => undefined)
      } catch (err) {
        approval = Promise.reject(err)
      }
      approval.catch(() => {})
      const guard = turn.guard
      guard?.syncWaits(1)
      try {
        await Promise.race([approval.then(() => "approved" as const), cancelGate])
      } finally {
        turn.pendingPermissionCancels?.delete(cancelPermission)
        if (turn.guard === guard) guard?.syncWaits(-1)
      }
      if (cancelled || s.settlingOwner !== owner || this.liveTurn(s) !== turn) {
        return { outcome: "cancelled" }
      }
      return { outcome: "selected", optionId: allowOpt }
    } catch {
      if (cancelled || s.settlingOwner !== owner || this.liveTurn(s) !== turn) {
        return { outcome: "cancelled" }
      }
      return denyOpt
        ? { outcome: "selected", optionId: denyOpt }
        : { outcome: "cancelled" }
    } finally {
      if (cancelPermission) turn.pendingPermissionCancels?.delete(cancelPermission)
    }
  }

  private canAskHarness(turn: ActiveTurn, id?: string): boolean {
    const h = turn.harness
    if (!h?.provision.listed) return false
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
    const turn = this.liveTurn(s)
    const owner = s.settlingOwner
    if (!turn) return { action: "cancel" }
    if (turn.harness) {
      // The transport validates form fields and responses. Only translate
      // agy's qN form, never arbitrary metadata or an associated native call.
      const properties = (params.requestedSchema as { properties?: unknown } | undefined)?.properties
      if (params.mode !== "form" || !nonBlank(params.message) || !properties ||
          !Object.keys(properties).every(key => /^q\d+(_other)?$/.test(key)) ||
          !this.canAskHarness(turn, params.toolCallId) ||
          this.harnessTool(s, turn, OPENCODE_QUESTION_TOOL) !== OPENCODE_QUESTION_TOOL) {
        this.warnHarness(turn)
        return { action: "decline" }
      }
    }
    let bridged
    try {
      bridged = elicitationToQuestions(params)
    } catch (err) {
      this.diag(s, "question bridge: failed to translate elicitation", err)
      return { action: "cancel" }
    }
    if (!bridged) {
      this.diag(s, "question bridge: declined unsupported elicitation form", undefined, {
        mode: params.mode,
      })
      return { action: "decline" }
    }
    const answers = await this.askOpenCodeQuestions(s, bridged.questions, params.toolCallId)
    if (s.settlingOwner !== owner || this.liveTurn(s) !== turn ||
        (turn.harness && !this.canAskHarness(turn, params.toolCallId))) {
      return { action: "cancel" }
    }
    if (!answers) {
      this.diag(s, "question bridge: question cancelled or unavailable")
      return { action: "cancel" }
    }
    const content = bridged.respond(answers)
    if (!content) {
      this.diag(s, "question bridge: no answers, cancelling elicitation")
      return { action: "cancel" }
    }
    return { action: "accept", content }
  }

  /** Non-fatal diagnostic for the question bridge; never surfaces as an error. */
  private diag(
    s: BridgeSession,
    message: string,
    err?: unknown,
    meta?: Record<string, unknown>,
  ): void {
    const detail = err instanceof Error ? err.message : err === undefined ? undefined : String(err)
    try {
      console.warn(
        `[antigravity-acp:${s.sessionID}] ${message}${detail ? ` (${detail})` : ""}`,
        meta ?? "",
      )
    } catch {}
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
  ): Promise<Array<string[] | undefined> | undefined> {
    const turn = this.liveTurn(s)
    if (!turn || !s.contextSnapshot?.tools[OPENCODE_QUESTION_TOOL]) {
      this.diag(s, "question bridge: OpenCode question tool unavailable")
      return undefined
    }
    const nativeToolCallId = turn.harness ? undefined : this.findNativeQuestionCall(turn, questions, toolCallIdHint)
    if (!turn.harness && !nativeToolCallId) {
      this.diag(s, "question bridge: could not identify agy's ask_question call", undefined, {
        openNativeTools: [...turn.activeNativeTools.keys()].length,
      })
    }

    const toolCallId = `oc_question_${++turn.partSeq}_${Math.random().toString(36).slice(2, 8)}`
    const result = await new Promise<McpCallToolResult>((resolve) => {
      turn.pendingMcpCalls.set(toolCallId, {
        toolCallId,
        mcpName: OPENCODE_QUESTION_TOOL,
        openCodeToolName: OPENCODE_QUESTION_TOOL,
        args: { questions },
        contract: turn.harness?.provision.catalog.contracts.get(OPENCODE_QUESTION_TOOL),
        emittedToOpenCode: false,
        resolved: false,
        resolve,
        userQuestion: true,
        elicitationId: toolCallIdHint,
        nativeToolCallId,
        bypassNativeTools: nativeToolCallId === undefined,
      })
      const questionId = nativeToolCallId ?? toolCallIdHint
      if (turn.guard && (!questionId || !turn.questionProgressIds?.has(questionId))) {
        if (questionId) (turn.questionProgressIds ??= new Set()).add(questionId)
        turn.guard.progress()
      }
      this.scheduleFlushToolCalls(s, turn)
    })
    if (result.isError) return undefined
    const parsed = parseQuestionToolAnswers(result.content.map((c) => c.text).join("\n"), questions)
    if (!parsed) this.diag(s, "question bridge: could not parse OpenCode answers")
    return parsed
  }

  /**
   * Identifies agy's open ask_question call: the ACP-provided tool call ID,
   * else the open call whose title/name/input names the question or the
   * ask_question tool. Never guesses an unrelated tool: settling the wrong
   * call would fabricate its result and drop its real output.
   */
  private findNativeQuestionCall(
    turn: ActiveTurn,
    questions: readonly OpenCodeQuestion[],
    hint?: string,
  ): string | undefined {
    if (hint && turn.activeNativeTools.has(hint)) return hint
    const open = [...turn.activeNativeTools.keys()]
    const firstQuestion = questions[0]?.question
    if (firstQuestion) {
      const byText = open.find((id) => turn.nativeToolText?.get(id)?.includes(firstQuestion))
      if (byText) return byText
    }
    return open.find((id) => /ask_question/i.test(turn.nativeToolText?.get(id) ?? ""))
  }

  private async handleIncomingMcpCall(
    sessionID: string,
    mcpToolName: string,
    args: unknown,
    signal: AbortSignal,
  ): Promise<McpCallToolResult> {
    const s = this.sessions.get(sessionID)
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
        contract: turn.harness?.provision.catalog.contracts.get(mcpToolName),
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
          if (entry.emittedToOpenCode) turn.guard?.syncWaits()
          resolve({
            content: [{ type: "text", text: "MCP tool call aborted by ACP host." }],
            isError: true,
          })
        }
      }
      if (signal.aborted) return onAbort()
      signal.addEventListener("abort", onAbort, { once: true })
      entry.abortCleanup = () => signal.removeEventListener("abort", onAbort)

      if (mcpToolName.trim() && s.proc && !s.proc.isClosed && this.activeProcs.has(s.proc)) turn.guard?.progress()
      this.scheduleFlushToolCalls(s, turn)
    })
  }

  private scheduleFlushToolCalls(s: BridgeSession, turn: ActiveTurn): void {
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
    turn.flushTimer = setTimeout(() => {
      turn.flushTimer = undefined
      this.tryFlushToolCalls(s, turn)
    }, 60)
  }

  private tryFlushToolCalls(
    s: BridgeSession,
    turn: ActiveTurn,
    nativeResult?: Extract<LanguageModelV3StreamPart, { type: "tool-result" }>,
  ): void {
    if (this.liveTurn(s, true) !== turn) {
      if (nativeResult) this.emitPart(turn, nativeResult)
      this.rejectLostRelay(s, turn)
      return
    }
    // Don't detach the reader for another tool batch before writes drain.
    let unsent = turn.controller && !turn.writingSteers && !turn.promptSettled
      ? [...turn.pendingMcpCalls.values()].filter((c) => !c.emittedToOpenCode)
      : []
    if (turn.harness) {
      unsent = unsent.filter(call => {
        if ((!call.userQuestion || this.canAskHarness(turn, call.elicitationId)) &&
            call.contract === turn.harness!.provision.catalog.contracts.get(call.mcpName) &&
            this.harnessTool(s, turn, call.mcpName) === call.openCodeToolName) return true
        turn.pendingMcpCalls.delete(call.toolCallId)
        call.abortCleanup?.()
        call.resolved = true
        call.resolve({ content: [{ type: "text", text: TOOL_UNAVAILABLE }], isError: true })
        return false
      })
    }

    // An identified ask_question must not block its own dispatch, but it
    // stays unconfirmed until every unrelated blocker has actually cleared.
    const settleIds = new Set<string>()
    for (const call of unsent) {
      if (call.nativeToolCallId) settleIds.add(call.nativeToolCallId)
    }
    if (unsent.length && [...turn.activeNativeTools.keys()].some((id) => !settleIds.has(id))) {
      // Only the unidentified question may bypass, not its batch mates.
      unsent = unsent.filter((c) => c.userQuestion && c.bypassNativeTools)
      settleIds.clear()
    }
    if (settleIds.size > 0) {
      this.closeOpenBlocks(turn)
      for (const id of settleIds) this.settleNativeToolForUserInput(turn, id)
    }
    // Preserve ask → final native result → dispatch. Always deliver the real
    // result, even when detached or no queued call can run.
    if (nativeResult) this.emitPart(turn, nativeResult)
    if (!unsent.length) return
    if (settleIds.size === 0) this.closeOpenBlocks(turn)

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
    turn.guard?.syncWaits()
    // A local tool roundtrip is not a new ACP dispatch. If no meaningful
    // update arrived before it, don't time the continuation as the first one.
    if (turn.dispatchedAt !== undefined && s.firstUpdateMs === undefined) {
      turn.dispatchedAt = undefined
      this.notifyChanged(s.sessionID)
    }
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
    if (part.type === "tool-call" || part.type === "tool-result" ||
        (part.type === "text-delta" && part.delta.trim())) turn.visible = true
    if (turn.controller) {
      try {
        turn.controller.enqueue(part)
        return
      } catch {}
    }
    turn.bufferedParts.push(part)
  }

  private emitStatus(turn: ActiveTurn, text: string, local = true): void {
    this.closeOpenBlocks(turn)
    const id = `t_${++turn.partSeq}`
    const providerMetadata = { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } }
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

  private handleAcpUpdate(s: BridgeSession, update: AcpSessionUpdate): void {
    const kind = update.sessionUpdate
    if (isConfigUpdate(update)) {
      if (s.resetLock) return
      if (!s.config) return
      const previousMode = s.reportedMode ?? s.mode
      const previousError = s.lastError
      const requested = s.modeChangeFailed ?? s.mode
      const request = s.modeRequest
      if (request?.observing) request.observed = undefined
      try {
        if (applyConfigUpdate(s.config, update)) {
          s.lastModeApplied = undefined
          s.lastModelId = undefined
        }
        const observed = kind === "current_mode_update" ? update.currentModeId :
          findConfigOption(update.configOptions, "mode")?.currentValue
        if (request?.observing) request.observed = observed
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
        s.titleUpdating = true
        Effect.runFork(
          Effect.suspend(() => this.ctx.session.get({ sessionID: s.sessionID as any })).pipe(
            Effect.flatMap((info) => {
              if (!info || typeof info !== "object" || !isDefaultSessionTitle((info as any).title)) {
                return Effect.void
              }
              return this.ctx.session.update({ sessionID: s.sessionID as any, title }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    s.lastTitleSent = title
                  }),
                ),
              )
            }),
            Effect.catchCause(() => Effect.void),
            Effect.ensuring(
              Effect.sync(() => {
                s.titleUpdating = false
              }),
            ),
          ),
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
      if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
        s.lastContextUsed = update.used
      }
      const current = this.liveTurn(s)
      if (current) {
        if (measurement && measurement.contextUsed > 0) {
          current.usageSamples = (current.usageSamples ?? 0) + 1
          current.usageSum = (current.usageSum ?? 0) + measurement.contextUsed
        }
        const { cost } = update
        const metadata: NonNullable<LanguageModelV3Usage["raw"]> = current.usageMetadata ?? {}
        if (typeof size === "number" && Number.isSafeInteger(size) && size >= 0) metadata.acpContextSize = size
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
    if (!turn) {
      if (kind === "agent_message_chunk") {
        const text = (update.content as any)?.text
        const owner = s.settlingOwner
        if (
          owner && owner.turn.breakerSeverity !== "global" && !this.disposed && !s.resetLock &&
          s.startGeneration === owner.generation && s.proc === owner.proc &&
          s.acpSessionId === owner.acpSessionId && this.activeProcs.has(owner.proc) &&
          typeof text === "string" && text.length > 0 && API_ERROR_ABORT_PATTERN.test(text)
        ) {
          // The turn was yielded (steer/supersede) but its cancelled prompt
          // still owns the settling barrier: trip the breaker before release.
          // `isClosed` can precede the final stdout drain before onExit, so it
          // must not gate detection here. A pool breaker may still escalate to
          // global, but a global breaker never re-trips.
          const kind = isGlobalBreakerError(text) ? "global" : "pool"
          if (kind === "global" || owner.turn.breakerSeverity === undefined) {
            owner.turn.abortedOnApiError = true
            owner.turn.breakerSeverity = kind
            this.tripSettlingPromptBreaker(s, owner.proc, owner.acpSessionId, owner.modelID, text, kind)
          }
          return
        }
      }
      return
    }
    if (s.resetLock || turn.abortedOnApiError || turn.promptSettled) return
    if (turn.dispatchedAt !== undefined && s.firstUpdateMs === undefined && isMeaningfulFirstResponseUpdate(update)) {
      s.firstUpdateMs = elapsed(turn.dispatchedAt)
      this.notifyChanged(s.sessionID)
    }

    if (kind === "agent_thought_chunk") {
      const text = (update.content as any)?.text
      if (typeof text !== "string" || text.length === 0) return
      turn.guard?.progress()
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

      if (API_ERROR_ABORT_PATTERN.test(text)) {
        const kind = isGlobalBreakerError(text) ? "global" : "pool"
        turn.heldStep?.finish("halt")
        turn.abortedOnApiError = true
        turn.breakerSeverity = kind
        if (kind === "global") {
          // Fatal/auth-level: trip the global breaker and tear the session down.
          const rec = this.tripCircuitBreaker(text, "global")
          s.lastError = rec.reason
          void this.runStorageRemove(s.sessionID)

          const proc = s.proc
          const sid = s.acpSessionId
          s.relayOwner = undefined
          s.proc = undefined
          s.acpSessionId = undefined
          s.lastModelId = undefined
          s.pendingModelChange = undefined
          s.lastModeApplied = undefined
          s.settlingOwner?.release()
          s.settlingPrompt = undefined
          s.settlingOwner = undefined
          if (proc) {
            this.intentionallyDisposed.add(proc)
            this.activeProcs.delete(proc)
            if (!proc.isClosed) {
              if (sid) proc.notifyCancel(sid)
              proc.killImmediate()
            }
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted immediately after 1st upstream error to prevent retry loops:\n${text.trim()}`,
            "api_error_halted",
          )
        } else {
          // Model-pool quota: trip only this model's bucket and keep the live
          // session intact (proc, acpSessionId, and storage all preserved) so
          // switching to a healthy model in another pool resumes seamlessly.
          const bucket = quotaBucketForModel(turn.modelID)
          const rec = this.tripCircuitBreaker(text, bucket)
          s.lastError = rec.reason
          if (s.proc && !s.proc.isClosed && s.acpSessionId) {
            s.proc.notifyCancel(s.acpSessionId)
          }

          this.finishTurnCleanStop(
            s,
            turn,
            `Antigravity ACP halted this turn on a ${bucket} quota error (60s cooldown for ${bucket} models — other model pools are unaffected, switch models to continue immediately):\n${text.trim()}`,
            "quota_cooldown",
          )
          if (s.settlingOwner) this.boundCancellation(s, s.settlingOwner)
        }
        this.notifyChanged(s.sessionID)
        return
      }

      turn.guard?.progress()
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
      if (turn.harness) return this.observeHarness(s, turn, update)
      const callId = String(update.toolCallId ?? "")
      if (!callId) return

      const status = typeof update.status === "string" ? update.status.trim() : ""
      const progress = turn.guard ? progressSample(update.progress) : undefined
      const terminal = status === "completed" || status === "failed" || status === "error" || status === "cancelled"
      const noteProgress = (tool: ToolProgress) => {
        if (!turn.guard) return
        // Record every field even when a status or progress change already renews the timer.
        const outputsChanged = recordToolOutputs(tool, update)
        if (outputsChanged || (status && status !== tool.status) || (progress !== undefined && progress !== tool.progress)) {
          if (status) tool.status = status
          if (progress !== undefined) tool.progress = progress
          turn.guard.progress()
        }
      }
      // OpenCode requires the result to use the name emitted on the call.
      let native = turn.activeNativeTools.get(callId)
      if (native) {
        noteProgress(native)
      } else {
        if (kind !== "tool_call" || turn.nativeToolText?.has(callId)) return
        const name = String(update.name ?? update.kind ?? "tool")
        if (name.startsWith(OC_PREFIX)) return
        const start = {
          name, kind: update.kind, title: update.title, rawInput: update.rawInput ?? update.args ?? {}, status, progress,
        }
        if (turn.guard) recordToolOutputs(start, update)
        native = this.startNativeTool(turn, callId, start)
      }

      if (terminal) {
        turn.activeNativeTools.delete(callId)
        const isError = status !== "completed"
        const resultPayload = extractToolContentText(update)
        this.tryFlushToolCalls(s, turn, {
          type: "tool-result",
          toolCallId: callId,
          toolName: native.name,
          result: (resultPayload ?? { status }) as any,
          isError,
          providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
        })
      }
    }
  }

  private startNativeTool(turn: ActiveTurn, callId: string, start: NativeToolStart) {
    this.closeOpenBlocks(turn)
    const { name, kind, title, rawInput, status, progress, fingerprints } = start
    const { toolName, input } = mapNativeTool(name, kind, rawInput)
    const native = { name: toolName, status, progress, fingerprints }
    turn.activeNativeTools.set(callId, native)
    turn.guard?.progress()
    logNativeTool(name, kind, rawInput, toolName)
    const jsonInput = JSON.stringify(
      toolName === "bash" && typeof title === "string" && title.trim()
        ? { ...(input as Record<string, unknown>), description: title }
        : input,
    )
    ;(turn.nativeToolText ??= new Map()).set(callId, `${name}\n${title ?? ""}\n${JSON.stringify(rawInput)}`)
    this.emitPart(turn, {
      type: "tool-input-start",
      id: callId,
      toolName,
      providerExecuted: true,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    this.emitPart(turn, { type: "tool-input-delta", id: callId, delta: jsonInput })
    this.emitPart(turn, { type: "tool-input-end", id: callId })
    this.emitPart(turn, {
      type: "tool-call",
      toolCallId: callId,
      toolName,
      input: jsonInput,
      providerExecuted: true,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
    return native
  }

  /** Closes agy's ask_question call; the OpenCode question part shows the answer. */
  private settleNativeToolForUserInput(turn: ActiveTurn, toolCallId: string): void {
    const toolName = turn.activeNativeTools.get(toolCallId)?.name
    if (toolName === undefined) return
    turn.activeNativeTools.delete(toolCallId)
    this.emitPart(turn, {
      type: "tool-result",
      toolCallId,
      toolName,
      result: { status: "asked", message: "Asked the user with OpenCode's question tool." },
      isError: false,
      providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
    })
  }

  private finishUnconfirmedNativeTools(turn: ActiveTurn): void {
    for (const [toolCallId, { name: toolName }] of turn.activeNativeTools) {
      this.emitPart(turn, {
        type: "tool-result",
        toolCallId,
        toolName,
        result: {
          status: "unknown",
          message: "ACP did not report a final status for this tool call.",
        },
        isError: true,
        providerMetadata: { [ACP_PROVIDER_ID]: { acp: true } },
      })
    }
    turn.activeNativeTools.clear()
  }

  // Called immediately before a real prompt, including a steering write.
  // Neither a speculative context hook nor a tool-only continuation consumes
  // the host's chronological updates.
  private addGuidance(s: BridgeSession, owner: PromptOwner, blocks: AcpContentBlock[]): GuidanceWrite | undefined {
    const snap = s.contextSnapshot
    const known = s.guidance
    if (!known || !snap) return
    const baseline = digest(snap.systemText)
    const notes = snap.notices ?? []
    const p = s.relayOwner?.provision
    const pendingCatalog = p?.offered ? digest(p.offered.signature) : undefined
    const prior = owner.guidance?.at(-1)?.receipt ?? known
    const sections: { kind: "baseline" | "notice" | "catalog"; key: string; text: string }[] = []
    if (baseline !== prior.baseline || prior.partial?.kind === "baseline") {
      sections.push({ kind: "baseline", key: baseline, text: snap.systemText
        ? `Updated OpenCode baseline (supersedes the previous baseline):\n${snap.systemText}`
        : "The previous OpenCode baseline guidance has been removed." })
    }
    const start = notes.findLastIndex(n => n.key === prior.through) + 1
    for (const note of notes.slice(start)) sections.push({ kind: "notice", ...note })
    if (p?.offered && pendingCatalog && pendingCatalog !== prior.pendingCatalog) {
      const added = [...p.offered.names.keys()].filter(n => !p.catalog.names.has(n)).slice(0, 40)
      sections.push({ kind: "catalog", key: pendingCatalog,
        text: "The OpenCode tool catalog changed. Removed or changed tools are unavailable until re-listed." +
          (added.length ? ` New host tools (not yet registered): ${added.join(", ")}.` : "") })
    }
    if (!sections.length) return
    const part = prior.partial
    const offset = part && part.kind === sections[0].kind && part.key === sections[0].key ? part.offset : 0
    const block = guidanceBlock(sections.map(section => section.text), offset)
    blocks.unshift({ type: "text", text: block.text })
    const receipt = { ...prior }
    delete receipt.partial
    if (!pendingCatalog) delete receipt.pendingCatalog
    const write: GuidanceWrite = { receipt }
    for (const section of sections.slice(0, block.complete)) {
      if (section.kind === "baseline") {
        receipt.baseline = section.key
        // Older workers use this digest for resume. Advance it only once
        // the entire new baseline has actually been delivered.
        write.profile = harnessProfileId(snap.systemText)
      } else if (section.kind === "notice") receipt.through = section.key
      else receipt.pendingCatalog = section.key
    }
    if (block.offset) {
      const { kind, key } = sections[block.complete]
      receipt.partial = { kind, key, offset: block.offset }
    }
    ;(owner.guidance ??= []).push(write)
    return write
  }

  // Only the original RPC carries the preamble and fresh-session handoff.
  // A steer can independently acknowledge its own guidance, never a stale
  // predecessor's receipt or another session's binding.
  private settleDelivery(s: BridgeSession, owner: PromptOwner, delivered: boolean, initial: boolean,
    guidance?: GuidanceWrite): Promise<void> | undefined {
    const { proc, acpSessionId } = owner
    if (this.disposed || s.resetLock || s.settlingOwner !== owner ||
        s.startGeneration !== owner.generation || s.proc !== proc || s.acpSessionId !== acpSessionId ||
        !this.activeProcs.has(proc)) return
    if (initial && owner.preamble) {
      if (delivered) void this.runPreambleDeliveredSet(s.sessionID, acpSessionId)
      else s.pendingPreambleSessionId = acpSessionId
    }
    // At least once for context, never auto-retry a prompt. Until the first
    // RPC succeeds AND this write commits, a crash leaves history pending.
    let advanced = false
    const queue = owner.guidance
    if (queue && guidance) {
      const index = queue.indexOf(guidance)
      if (index >= 0) {
        // Later deltas assume this write landed. On a gap, recompute that
        // suffix from the last confirmed prefix on the next actual input.
        if (!delivered || !guidance.confirmed) queue.splice(index)
        while (queue[0]?.confirmed) {
          const item = queue.shift()!
          s.guidance = item.receipt
          if (item.profile) s.profile = item.profile
          advanced = true
        }
      }
    }
    const consume = initial && !!s.pendingFreshHandoff
    if (!delivered || (!consume && !advanced)) return
    // An overlapping steer may enqueue its guidance receipt before this
    // write settles. It must not put back a handoff already acknowledged.
    if (consume) s.pendingFreshHandoff = undefined
    return this.runStorageSet(s, acpSessionId, { handoff: !!s.pendingFreshHandoff }).catch(() => {
      // Both attempts failed. Keep history pending for the next explicit
      // turn rather than losing context or retrying a delivered prompt.
      if (consume && s.settlingOwner === owner) s.pendingFreshHandoff = true
    })
  }

  private settlePrompt(s: BridgeSession, owner: PromptOwner): void {
    if (--owner.pending || s.settlingOwner !== owner) return
    const { turn, proc } = owner
    // An adopted proc may not be registered on the session. A replaced or
    // retiring proc, however, must leave release to the cleanup owner.
    if ((s.proc && s.proc !== proc) || this.intentionallyDisposed.has(proc)) return
    owner.release()
    if (s.activeTurn !== turn || this.disposed || s.resetLock || s.startGeneration !== owner.generation) return
    turn.guard?.stop()
    turn.promptSettled = true
    this.cancelPendingPermissions(turn)
    if (!s.modeChangeFailed) s.lastError = null
    // A parked reader can reattach just before the old RPC settles. The
    // continuation still owns its project check and any follow-up dispatch.
    if (turn.controller && !turn.writingSteers && !turn.dispatchedCallIds.size) return this.finalizeTurnStop(s, turn)

    // An already dispatched step can outlive the last reply. Keep its IDs
    // for routing, not an undispatched relay that now has no ACP caller.
    if (turn.flushTimer) clearTimeout(turn.flushTimer)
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

  private promptFailed(s: BridgeSession, owner: PromptOwner, err: unknown, batch?: { warned: boolean }): void {
    if (s.settlingOwner !== owner || this.disposed || s.resetLock || s.startGeneration !== owner.generation) return
    const { turn, proc, acpSessionId, modelID } = owner
    const active = s.activeTurn === turn
    if (err instanceof AcpProtocolError) {
      // A malformed reply cannot tell us whether the prompt landed. Retire
      // even a yielded owner; keep pending context, never replay a prompt.
      this.retireProc(s, proc, { acpSessionId, notice: err.message, protocol: true })
      return
    }
    if (err instanceof AcpTransportClosedError) {
      if (active) this.retireProc(s, proc)
      return
    }
    const error = err instanceof Error ? err : new Error(String(err))
    const kind = classifyBreakerError(err, error.message)
    if (kind) {
      // Replies can arrive after cancellation, and in any order. Apply each
      // severity at most once, before releasing the shared barrier.
      if (turn.breakerSeverity === "global" || turn.breakerSeverity === kind ||
          s.proc !== proc || s.acpSessionId !== acpSessionId || !this.activeProcs.has(proc)) return
      if (active) turn.heldStep?.finish("halt")
      turn.abortedOnApiError = true
      turn.breakerSeverity = kind
      this.tripSettlingPromptBreaker(s, proc, acpSessionId, modelID, error.message, kind)
      if (!active) return
      const global = kind === "global"
      this.finishTurnCleanStop(s, turn, global
        ? `Antigravity ACP halted immediately after upstream API error to prevent retry loops:\n${error.message}`
        : `Antigravity ACP halted this turn on a quota error (60s cooldown for this model pool — other pools are unaffected, switch models to continue immediately):\n${error.message}`,
        global ? "api_error_halted" : "quota_cooldown")
      if (!global) this.boundCancellation(s, owner)
      this.notifyChanged(s.sessionID)
      return
    }
    if (!batch) turn.promptError = error
    if (!active) return
    if (batch) {
      // The original prompt may still send a valid answer. A rejected
      // additional RPC is not grounds to replay the entire host request.
      if (!batch.warned) this.emitStatus(turn, STEER_UNCONFIRMED)
      batch.warned = true
      return
    }
    s.lastError = error.message
    if (turn.hasFollowUp) {
      const stop = () => {
        this.finishTurnCleanStop(s, turn, "Antigravity ACP could not complete the turn. Check the result before resending.", "acp_prompt_failed", true)
        this.cancelTurn(s, turn)
        this.notifyChanged(s.sessionID)
      }
      // The original RPC failed, not the tool that OpenCode already ran.
      // Keep its real result and still surface the terminal prompt failure.
      if (turn.heldStep?.fail) return turn.heldStep.fail(stop)
      return stop()
    } else {
      const detached = !turn.controller && turn.dispatchedCallIds.size ? new Set(turn.dispatchedCallIds) : undefined
      if (turn.awaitingSteer) s.pendingSteerFailure = error.message
      this.clearTurnWaits(turn, error.message, "halt")
      if (detached) {
        this.closeOpenBlocks(turn)
        this.finishUnconfirmedNativeTools(turn)
      }
      this.finishControllerWithError(turn, error)
      if (detached) this.recordDetachedStop(s, detached, turn.bufferedParts, true)
      s.activeTurn = undefined
    }
    this.notifyChanged(s.sessionID)
  }

  private trackReply(s: BridgeSession, owner: PromptOwner, reply: Promise<AcpPromptResult>, batch?: { warned: boolean },
    guidance?: GuidanceWrite): void {
    owner.pending++
    const dispatch = ++owner.dispatched
    owner.pendingReplies.add(dispatch)
    const { turn } = owner
    const settled = () => {
      owner.pendingReplies.delete(dispatch)
      if (s.settlingOwner === owner) turn.heldStep?.check?.()
      this.settlePrompt(s, owner)
    }
    void reply.then(
      async (result) => {
        if (!batch || guidance) {
          // An upstream error chunk can still produce a fulfilled cancellation.
          const halted = turn.abortedOnApiError && (!turn.hasFollowUp || result?.stopReason === "cancelled")
          if (guidance) guidance.confirmed = !halted && result.stopReason !== "cancelled" && result.stopReason !== "refusal"
          const commit = this.settleDelivery(s, owner, !halted && (!batch || result?.stopReason !== "cancelled"), !batch, guidance)
          if (commit) await commit
        }
        if (s.settlingOwner === owner && s.activeTurn === turn) {
          if (batch && result?.stopReason === "cancelled") {
            this.promptFailed(s, owner, "cancelled", batch)
          } else {
            // Usage may be cumulative. Keep it paired with the winning stop:
            // truncation first, then latest dispatch, irrespective of reply order.
            const truncated = result?.stopReason === "max_tokens"
            const wasTruncated = turn.promptResult?.stopReason === "max_tokens"
            if (truncated !== wasTruncated ? truncated : dispatch > owner.winningDispatch) {
              owner.winningDispatch = dispatch
              turn.promptResult = result
            }
          }
        }
        settled()
      },
      (error) => {
        if (!(error instanceof AcpTransportClosedError || error instanceof AcpProtocolError)) {
          this.settleDelivery(s, owner, false, !batch, guidance)
        }
        this.promptFailed(s, owner, error, batch)
        settled()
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
    if (turn.harness && s.settlingOwner?.turn === turn) s.settlingOwner.harnessStep = {}
    return this.createBoundStream(s, turn, options.abortSignal, async (controller) => {
      // C can commit after the host prepared [tool results, B] but before
      // doStream. Deliver that boundary intact, then yield the reader for C.
      turn.yieldAfterWrites = delivery?.steered
      if (turn.awaitingSteer) clearTimeout(turn.awaitingSteer)
      turn.awaitingSteer = undefined
      for (const part of turn.bufferedParts.splice(0)) controller.enqueue(part)
      turn.guard?.syncWaits() // Backpressure, unlike a detached tool wait, is timed.
      const current = () => {
        if (turn.controller !== controller) return false
        if (this.liveTurn(s, true) === turn) return true
        this.rejectLostRelay(s, turn)
        return false
      }
      // Publish ownership before the async project check, not just when the
      // handoff timer starts. A competing reader must not take these IDs.
      let timer: ReturnType<typeof setTimeout> | undefined
      if (turn.harness && turn.dispatchedCallIds.size && results.size) {
        let resolve!: (resumable: boolean) => void
        const held: NonNullable<ActiveTurn["heldStep"]> = {
          done: new Promise<boolean>(done => { resolve = done }),
          finish(outcome) {
            if (turn.heldStep !== held) return
            turn.heldStep = undefined
            if (timer) clearTimeout(timer)
            // A breaker must halt immediately, even before the last write
            // drains. It is not a failure of the already completed tool.
            if (outcome !== "discard") returnResults()
            resolve(outcome === "resume")
          },
        }
        turn.heldStep = held
      }
      if (turn.harness) {
        if (!current()) return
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
          if (turn.harness.provision.agent !== (s.contextSnapshot?.agent ?? "")) {
            throw new AcpPreflightError("The OpenCode agent changed. The previous tool step was stopped.")
          }
          if (await this.sessionDirectory(s) !== s.cwd) throw new AcpPreflightError(PROJECT_CHANGED)
          if (!current()) return
          this.preflight(s.cwd, s.codeModeEnabled)
          if (!delivery?.unverified) turn.harness.available = available
        } catch (err) {
          if (!current()) return
          if (delivery) this.steering.refuseUnsent(s.sessionID, delivery.request)
          const message = err instanceof AcpPreflightError ? err.message : HARNESS_CONTEXT_FAILED
          this.finishTurnCleanStop(s, turn, message, "acp_preflight_failed", true)
          this.cancelTurn(s, turn)
          this.notifyChanged(s.sessionID)
          return
        }
      }
      if (turn.history && delivery?.frame && !delivery.unverified) {
        turn.history = { state: snapshot(delivery.frame, turn.history.state), output: "",
          settled: delivery.frame.groups.at(-1)?.settled !== false }
      } else if (turn.history) {
        // A continuation with no authoritative history is never a fork point.
        turn.history.input = undefined
      }
      function returnResults() {
        for (const id of turn.dispatchedCallIds) {
          const call = turn.pendingMcpCalls.get(id)
          if (!call) continue // Already aborted by the ACP host.
          turn.pendingMcpCalls.delete(id)
          try { call.abortCleanup?.() } catch {}
          call.abortCleanup = undefined
          if (call.resolved) continue
          call.resolved = true
          const result = results.get(id) ?? { text: `Tool result missing for ${id}`, isError: true }
          // V3 may lower a typed host denial to ordinary text. Only an
          // authenticated projection can disambiguate that primary step.
          const isError = result.isError || delivery?.toolErrorIds?.has(id) === true ||
            (!!turn.harness && !!turn.primary && !delivery?.toolErrorIds)
          call.resolve({ content: [{ type: "text", text: result.text }], isError })
        }
        turn.dispatchedCallIds.clear()
      }
      const release = () => {
        if (!current()) return
        turn.writingSteers = false
        if (turn.heldStep) turn.heldStep.finish("resume")
        else returnResults()
        turn.guard?.syncWaits()
        if (turn.yieldAfterWrites) {
          turn.yieldAfterWrites = false
          return this.handleAcceptedSteer(s.sessionID)
        }
        if (turn.promptSettled) return this.finalizeTurnStop(s, turn)
        if (!turn.flushTimer && turn.pendingMcpCalls.size) this.scheduleFlushToolCalls(s, turn)
      }
      if (delivery?.unverified) this.emitStatus(turn, DELIVERY_UNAVAILABLE)
      // A completed step owns its results during preflight even without a
      // steer. Only new, verified inputs below can install a handoff gate.
      if (!delivery || delivery.unverified || !delivery.inputs.length) return release()

      // A local refusal is not a failed transport write. Keep the real tool
      // results flowing to their owner, but never replay refused inputs.
      const configured = () => configurationReady(s, target) &&
        (!turn.harness || turn.harness.provision.agent === (s.contextSnapshot?.agent ?? "")) &&
        s.lastDispatchedModel === turn.modelID && turn.modelID === target.baseModelId
      const refusal = proc.supportsImages === false && hasImage(delivery.inputs)
        ? "This agent does not support image attachments. Remove the image before resending."
        : !configured() ? "The model or mode configuration changed. Check your selection and resend."
        : this.activeCooldownForSession(s) ? "Antigravity ACP cooldown is active. Please resend it later."
        : this.liveTurn(s, true) !== turn ? TRANSPORT_LOST : undefined
      if (refusal) {
        this.steering.refuseUnsent(s.sessionID, delivery.request)
        this.emitStatus(turn, `Your follow-up was not sent. ${refusal}`)
        return release()
      }
      // Keep buffered output, but a new owner on this same live ID must
      // report its own finish reason, timing and usage, not the previous reply's.
      const freshOwner = !s.settlingOwner
      if (freshOwner) {
        turn.promptResult = undefined
        turn.usageMetadata = undefined
        s.lastContextUsed = undefined
        turn.dispatchedAt = performance.now()
        s.firstUpdateMs = undefined
      }
      const owner = s.settlingOwner ?? this.beginPrompt(s, turn)
      turn.promptSettled = false
      turn.hasFollowUp = true
      turn.writingSteers = true
      if (!turn.guard) this.watchPrompt(s, turn, proc, acpSessionId)
      const writes: Promise<void>[] = []
      const batch = { warned: false }
      for (const [i, input] of delivery.inputs.entries()) {
        if (!current()) break
        // The first input passed preflight above. A synchronous update during
        // a write can invalidate the rest; fence only the still-unsent IDs.
        if (i && (!configured() || this.activeCooldownForSession(s))) {
          this.steering.refuseUnsent(s.sessionID, delivery.request)
          this.emitStatus(turn, "Antigravity ACP configuration changed. Remaining follow-ups were not sent. Please resend them.")
          break
        }
        this.steering.sent(s.sessionID, [delivery.ids[i]])
        let reply: Promise<AcpPromptResult>
        let write: Promise<void> | undefined
        const blocks = buildThinAcpPromptBlocks([input])
        const guidance = i === 0 ? this.addGuidance(s, owner, blocks) : undefined
        try {
          reply = proc.prompt(acpSessionId, blocks, {
            onWrite: (written: Promise<void>) => { write = written },
          })
        } catch (err) {
          reply = Promise.reject(err)
        }
        this.trackReply(s, owner, reply, batch, guidance)
        writes.push(write ?? Promise.reject(new Error("Steer write not confirmed")))
      }
      // Stdin and MCP are separate transports. A flushed write alone can
      // race the tool response and let agy start the superseded answer.
      // After *all* writes, wait for all predecessors of the last dispatch
      // (including intermediate steers), never the RPC that owns the result.
      let remaining = writes.length
      owner.pending += remaining
      let written = release
      const held = turn.heldStep
      if (held && remaining) {
        let failure: (() => void) | undefined
        const finish = () => {
          if (turn.heldStep !== held) return
          if (!failure) return release()
          if (!current()) return
          held.finish("halt")
          failure()
        }
        const check = () => {
          if (remaining || turn.heldStep !== held) return
          const pending = owner.pendingReplies
          if (failure || pending.size === 0 || (pending.size === 1 && pending.has(owner.dispatched))) return finish()
          if (!timer) {
            timer = setTimeout(finish, STEER_HANDOFF_CAP_MS)
            timer.unref?.()
          }
        }
        held.check = check
        held.fail = stop => {
          failure = stop
          check()
        }
        written = check
      }
      for (const write of writes) {
        void write.then(
          () => {
            if (--remaining === 0) written()
            this.settlePrompt(s, owner)
          },
          () => {
            if (current()) {
              this.finishTurnCleanStop(s, turn, STEER_UNCONFIRMED, "steer_write_failed", true)
              this.cancelTurn(s, turn)
              this.notifyChanged(s.sessionID)
            }
            this.settlePrompt(s, owner)
          },
        )
      }
      if (freshOwner) this.notifyChanged(s.sessionID)
    }, delivery?.request)
  }

  private finalizeTurnStop(s: BridgeSession, turn: ActiveTurn): void {
    this.clearTurnWaits(turn, "Turn ended before OpenCode tool dispatch.")

    this.closeOpenBlocks(turn)
    this.finishUnconfirmedNativeTools(turn)

    const stopReason = turn.promptResult?.stopReason
    if (turn.history && s.proc === turn.proc && s.acpSessionId === turn.acpSessionId &&
        !s.resetLock && s.startGeneration === turn.generation && !this.disposed) {
      const { state, output, messageId, input, settled } = turn.history
      if (stopReason !== "end_turn" || !settled || turn.promptError) state.interrupted = true
      if (output) state.groups.push(replyCheckpoint(output, messageId, !state.interrupted && !turn.hasFollowUp ? input : undefined))
      s.sync = state
      void this.runStorageSet(s, turn.acpSessionId, { handoff: !!s.pendingFreshHandoff }).catch(() => {
        if (s.sync === state) s.lastError = "Could not save the Antigravity checkpoint. Reopen may require a history rebuild."
      })
    }
    const unified: LanguageModelV3FinishReason["unified"] =
      stopReason === "max_tokens" ? "length" : "stop"

    const local = turn.primary && !turn.visible
    if (local) this.emitStatus(turn, "Antigravity ACP finished without a text response.")
    this.emitPart(turn, {
      type: "finish",
      finishReason: { unified, raw: stopReason ?? "end_turn" },
      usage: primaryUsage(s, turn),
      providerMetadata: { [ACP_PROVIDER_ID]: local ? { localStatus: true } : { acp: true } },
    })

    const ctrl = this.detachController(turn)
    try {
      ctrl?.close()
    } catch {}
    if (s.activeTurn === turn) {
      s.activeTurn = undefined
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

  private createImmediateTextStream(
    text: string,
    rawFinish: string,
  ): ReadableStream<LanguageModelV3StreamPart> {
    // Local harness statuses (cooldown blocks, restarts, missing CLI), not
    // turns that ran through `agy acp`. Tagged with a localStatus marker so
    // hasUnseenNonAcpAssistantHistory skips them: they are neither a completed
    // ACP handoff checkpoint nor a foreign model turn.
    const id = "t_1"
    const localMeta = { providerMetadata: { [ACP_PROVIDER_ID]: { localStatus: true } } } as const
    return new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => {
        controller.enqueue({ type: "stream-start", warnings: [] })
        controller.enqueue({
          type: "text-start",
          id,
          ...localMeta,
        })
        controller.enqueue({ type: "text-delta", id, delta: text })
        controller.enqueue({
          type: "text-end",
          id,
          ...localMeta,
        })
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: rawFinish },
          usage: buildUsage(),
          ...localMeta,
        })
        controller.close()
      },
    })
  }

  createLanguageModel(modelID: string): LanguageModelV3 {
    const bridge = this
    return {
      specificationVersion: "v3",
      provider: ACP_PROVIDER_ID,
      modelId: modelID,
      supportedUrls: {},
      async doGenerate(options: LanguageModelV3CallOptions) {
        const { stream } = await this.doStream(options)
        const reader = stream.getReader()
        const texts: string[] = []
        const reasonings: string[] = []
        let finishReason: LanguageModelV3FinishReason = { unified: "stop", raw: "stop" }
        let usage: LanguageModelV3Usage = buildUsage()

        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          if (value.type === "text-delta") texts.push(value.delta)
          else if (value.type === "reasoning-delta") reasonings.push(value.delta)
          else if (value.type === "finish") {
            finishReason = value.finishReason
            usage = value.usage
          } else if (value.type === "error") {
            throw value.error
          }
        }
        const content: any[] = []
        if (reasonings.length > 0) content.push({ type: "reasoning", text: reasonings.join("") })
        if (texts.length > 0) content.push({ type: "text", text: texts.join("") })
        return {
          content,
          finishReason,
          usage,
          warnings: [],
        }
      },
      async doStream(options: LanguageModelV3CallOptions) {
        const preparingAt = performance.now()
        options.abortSignal?.throwIfAborted()
        const hdrs = options.headers ?? {}
        const variant = String(hdrs["x-opencode-variant"] ?? "") || undefined
        const kind = hdrs["x-opencode-request-kind"]
        // Before *any* interactive lookup, stale-input gate, steering or
        // setup lock. Pure ACP auxiliary calls must be isolated too.
        if (kind === "title" || kind === "generate" || kind === "compaction") {
          return { stream: bridge.auxiliary.stream(kind, modelID, variant, options) }
        }
        const disposedResponse = () => ({
          stream: bridge.createImmediateTextStream(
            "Antigravity ACP plugin was disabled or reloaded. Send a new message to continue.",
            "plugin_disposed",
          ),
        })
        if (bridge.disposed) return disposedResponse()
        const sessionID = String(hdrs["x-opencode-session-id"] ?? "__default__")
        // A direct primary can arrive before the inbox yield. Let B flush
        // and finish its bounded handoff first; verify C *after* the wait so
        // an aborted, reset or superseded request cannot borrow the reader.
        const prior = bridge.sessions.get(sessionID)?.activeTurn
        const held = prior?.heldStep
        if (held && prior) {
          const signal = options.abortSignal
          let abort!: () => void
          const aborted = new Promise<never>((_, reject) => { abort = () => reject(signal?.reason) })
          signal?.addEventListener("abort", abort, { once: true })
          try {
            const ready = await Promise.race([held.done, aborted])
            signal?.throwIfAborted()
            if (bridge.disposed) return disposedResponse()
            const current = bridge.sessions.get(sessionID)
            if (!ready || !current || current.resetLock || current.startGeneration !== prior.generation ||
                (current.activeTurn && current.activeTurn !== prior)) {
              return { stream: bridge.createImmediateTextStream(
                "The previous tool step stopped. Your follow-up was not sent.", "stale_request",
              ) }
            }
          } finally {
            signal?.removeEventListener("abort", abort)
          }
        }
        const delivery = bridge.steering.delivery(sessionID, options)
        const verifiedInput = delivery && !delivery.stale && !delivery.unverified && delivery.inputs.length > 0
        if (!verifiedInput && isSyntheticRestartAfterError(options.prompt)) {
          return {
            stream: bridge.createImmediateTextStream(
              "Skipped auto-resume after server restart because the previous Antigravity turn halted on an API error. Send a new message when ready.",
              "restart_skipped",
            ),
          }
        }
        if (delivery?.stale) {
          return { stream: bridge.createImmediateTextStream("This request is no longer current.", "stale_request") }
        }
        const s = bridge.getOrCreateSession(sessionID)
        const step = latestToolStep(options.prompt, !!delivery)
        const existingTurn = s.activeTurn
        const targetForRequest = () => resolveAcpModelTarget(bridge.catalog, modelID, variant)
        const staged = delivery?.unverified ? undefined : delivery?.harnessContext
        const changedPersona = existingTurn?.harness &&
          existingTurn.harness.provision.agent !== (staged?.agent ?? s.contextSnapshot?.agent ?? "")
        if (step.length && existingTurn?.dispatchedCallIds.size && !existingTurn.controller &&
            !(changedPersona && verifiedInput && delivery.users.length)) {
          const results = extractToolResultsFromPrompt(step, existingTurn.dispatchedCallIds)
          if (results.size) {
            return { stream: bridge.resumeTurn(s, existingTurn, results, delivery, targetForRequest(), options) }
          }
        }
        // The verified human follow-up owns the parked failure even if another
        // steer arrived before dispatch. Don't carry that failure forward.
        if (delivery?.steered && (!delivery.users.length || s.pendingSteerFailure === undefined)) {
          return { stream: bridge.createImmediateTextStream(STEER_STATUS, "steered") }
        }
        // Approved background data can join its matching tool step above or
        // start an idle turn, but cannot take over a reader or setup.
        if (verifiedInput && !delivery.users.length && !delivery.frame?.automatic && (existingTurn || s.stopSetup)) {
          return { stream: bridge.createImmediateTextStream("Antigravity ACP is busy. Background results were not sent.", "acp_busy") }
        }
        if (delivery && (delivery.inputs.length || delivery.unverified) && s.pendingSteerFailure !== undefined) {
          const failure = s.pendingSteerFailure
          s.pendingSteerFailure = undefined
          if (!delivery.unverified) bridge.steering.invalidate(sessionID, delivery.request)
          return { stream: bridge.createImmediateTextStream(
            `The previous Antigravity ACP turn failed: ${failure}\nYour follow-up was not sent. Please resend it.`,
            "acp_prompt_failed",
          ) }
        }
        const detachedStops = s.detachedStops
        if (step.length && detachedStops) {
          const matchIndex = detachedStops.findIndex((entry) => extractToolResultsFromPrompt(step, entry.callIds).size > 0)
          if (matchIndex !== -1) {
            const [detached] = detachedStops.splice(matchIndex, 1)
            if (detachedStops.length === 0) s.detachedStops = undefined
            const terminal = detached.parts.at(-1)
            // A retired stop is not a reason to eat new input. On actual
            // detached failure surface both outcomes, with no implicit retry.
            if (!delivery?.inputs.length || delivery.unverified || detached.failed) {
              const notice = delivery?.unverified ? DELIVERY_UNAVAILABLE :
                delivery?.inputs.length ? "Your follow-up was not sent. Please resend it." : undefined
              if (delivery && !delivery.unverified && notice) bridge.steering.invalidate(sessionID, delivery.request)
              return {
                stream: new ReadableStream<LanguageModelV3StreamPart>({
                  start(controller) {
                    controller.enqueue({ type: "stream-start", warnings: [] })
                    for (const part of detached.parts) {
                      if (notice && part === terminal) {
                        const id = "acp_not_sent"
                        const providerMetadata = { [ACP_PROVIDER_ID]: { localStatus: true } }
                        controller.enqueue({ type: "text-start", id, providerMetadata })
                        controller.enqueue({ type: "text-delta", id, delta: notice })
                        controller.enqueue({ type: "text-end", id, providerMetadata })
                      }
                      controller.enqueue(part)
                    }
                    controller.close()
                  },
                }),
              }
            }
          }
        }
        if (delivery?.unverified) {
          if (bridge.isHarnessEnabled(sessionID) && delivery.harnessContext === null) {
            return { stream: bridge.createImmediateTextStream(HARNESS_CONTEXT_FAILED, "acp_preflight_failed") }
          }
          return { stream: bridge.createImmediateTextStream(DELIVERY_UNAVAILABLE, "delivery_unavailable") }
        }
        // No fresh verified input = no ownership transfer, even after the
        // bounded detached-output cache evicted this step. Legacy tool-only
        // continuations likewise cannot re-dispatch their historical user.
        if (delivery ? !delivery.inputs.length : step.length || !options.prompt.some((m) => m.role === "user")) {
          return { stream: delivery
            ? bridge.createImmediateTextStream("No new user message to send.", "stale_tool_step")
            : bridge.createImmediateStopStream("stale_tool_step") }
        }
        const history = delivery?.history ?? options.prompt
        const frame = delivery?.frame
        const foreign = hasUnseenNonAcpAssistantHistory(history)
        const needsHandoff = foreign && !frame
        const hasHistory = delivery
          ? history.some((m) => m.role === "assistant" && m.content.length > 0 && !isLocalStatusMessage(m))
          : history.filter((m) => m.role !== "system").length > 1
        if (delivery && existingTurn && (existingTurn.awaitingSteer || (held && existingTurn === prior)) &&
            !needsHandoff && !changedPersona && !s.resetLock && s.proc && !s.proc.isClosed) {
          const target = targetForRequest()
          if (s.lastDispatchedModel === modelID && s.lastModelId === target.acpModelId && s.lastThoughtLevel === target.thoughtLevel) {
            if (!existingTurn.awaitingSteer) bridge.handleAcceptedSteer(sessionID)
            if (existingTurn.awaitingSteer) {
              return { stream: bridge.resumeTurn(s, existingTurn, new Map(), delivery, target, options) }
            }
          }
        }

        // An unload can happen while waiting on a non-ACP operation (e.g.
        // storage). Race setup only; a live prompt has its own turn/controller.
        // Setup ownership is established BEFORE any await so a concurrently
        // arriving prompt supersedes this request's setup (C wins over B).
        let setupProc: AcpProcess | undefined
        let pagingProc: AcpProcess | undefined
        let setupGeneration: number | undefined
        let setupError: Error | undefined
        let stopSetup!: NonNullable<BridgeSession["stopSetup"]>
        const stopped = new Promise<never>((_, reject) => {
          stopSetup = (error, owner) => {
            if (setupError || (owner && owner !== (setupProc ?? s.startProc))) return
            setupError = error
            reject(error)
          }
        })
        const wait = <T>(task: Promise<T>) => Promise.race([task, stopped])
        const checkSetup = () => {
          options.abortSignal?.throwIfAborted()
          if (bridge.disposed) throw new PluginDisposedError()
          if (setupError) throw setupError
          if (delivery && bridge.isHarnessEnabled(sessionID) && !delivery.harnessContext) {
            throw new AcpPreflightError(HARNESS_CONTEXT_FAILED)
          }
        }
        const onAbort = () => {
          if (delivery && !setupError && s.stopSetup === stopSetup) bridge.steering.invalidate(sessionID, delivery.request)
          stopSetup(options.abortSignal!.reason)
        }
        s.stopSetup?.(new SetupSupersededError())
        s.stopSetup = stopSetup
        const finishSetup = delivery ? bridge.steering.setup(sessionID, delivery.request) : undefined
        s.firstUpdateMs = undefined
        options.abortSignal?.addEventListener("abort", onAbort, { once: true })
        // Reserve the proc against idle-LRU eviction until a turn owns it.
        s.foregroundCount = (s.foregroundCount ?? 0) + 1
        bridge.notifyChanged(sessionID)
        try {
        if (existingTurn) {
          // A mismatched or non-continuation turn (user interrupted & sent a
          // new prompt): cleanly yield the stale activeTurn before dispatch.
          await wait(bridge.yieldActiveTurn(sessionID, "Superseded by new prompt", "superseded"))
          checkSetup()
        }

        await wait(bridge.loadPersistedCooldown())
        checkSetup()

        // Per-pool breaker: the global cooldown blocks everything, otherwise
        // only the current turn's quota pool is gated — switching pools works
        // with zero lockout.
        const activeCooldown = bridge.cooldownForModel(modelID)
        if (activeCooldown) {
          const secs = Math.ceil((activeCooldown.until - Date.now()) / 1000)
          return {
            stream: bridge.createImmediateTextStream(
              `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${activeCooldown.reason}) to protect your account from retry loops.`,
              "circuit_open",
            ),
          }
        }

        // A real turn is starting on this session: it is no longer an idle
        // warmed session, so drop it from the LRU pool (eviction only bounds
        // sessions that never ran a turn).
        bridge.untrackWarmedIdle(sessionID)

        // Cancellation owns the timeout, not this (also supersedable) waiter.
        if (s.settlingPrompt) await wait(s.settlingPrompt)

        // The settling prompt may have tripped a pool breaker while we waited:
        // recheck AFTER the barrier (and before ensureAcpSession) so the
        // follow-up is blocked for that pool while unrelated pools proceed.
        {
          checkSetup()
          const postSettleCooldown = bridge.cooldownForModel(modelID)
          if (postSettleCooldown) {
            const secs = Math.ceil((postSettleCooldown.until - Date.now()) / 1000)
            return {
              stream: bridge.createImmediateTextStream(
                `Antigravity ACP cooldown active (${secs}s remaining) after upstream API error (${postSettleCooldown.reason}) to protect your account from retry loops.`,
                "circuit_open",
              ),
            }
          }
        }

        // Preparing another context isn't an ownership transfer. Only publish
        // after this request owns setup and any earlier shared start is done.
        if (delivery && bridge.isHarnessEnabled(sessionID)) {
          if (s.startLock) {
            try { await wait(s.startLock) } catch (err) {
              if (!(err instanceof StaleAcpStartError)) throw err
            }
            checkSetup()
          }
          bridge.commitHarnessContext(s, delivery)
        }

        // Only switch an idle binding after any earlier prompt has settled.
        // A changed history can branch at a verified settled boundary;
        // otherwise the replacement receives a text-only reconstruction.
        const thin = frame && delivery?.inputs.flatMap(input => buildThinAcpPromptBlocks([input]))
        // Leave space for guidance added at the point of dispatch.
        const inlineBytes = PAGE_BYTES - 24 * 1024 - (thin ?? []).reduce((n, b) =>
          n + (b.type === "text" ? Buffer.byteLength(b.text) : 0), 0)
        const changed = frame && s.proc && (
          needsRebuild(frame, s.sync && decision(frame, s.sync), inlineBytes, s.pendingFreshHandoff) ||
          (!s.pristine && !s.sync && (frame.past.some(g => g.checkpoint) || foreign)))
        if ((needsHandoff || changed) && !(s.proc && s.deferredSessionId && s.deferredSessionId === s.acpSessionId)) {
          const cwd = bridge.isHarnessEnabled(sessionID) ? await wait(bridge.sessionDirectory(s)) : s.cwd
          checkSetup()
          bridge.preflight(cwd, s.codeModeEnabled)
          await wait(bridge.softResetForHandoff(sessionID))
        }
        checkSetup()

        // Retry setup once for an intentional reset or project move, never
        // for transport loss. No prompt has been dispatched at this point.
        let ensured: Awaited<ReturnType<typeof bridge.ensureAcpSession>>
        let freshSession = false
        let replaced = false
        for (let attempt = 0; ; attempt++) {
          setupGeneration = s.startGeneration
          ensured = await wait(bridge.ensureAcpSession(s, { hasHistory: hasHistory || !!frame?.past.length, frame, foreign, inlineBytes }))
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
            freshSession ||= ensured.freshSession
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
                  s.lastModelId = undefined
                  await awaitModelRpc(config.applyMode(proc, acpSessionId, requested, checkOwner).then(applied => {
                    checkOwner()
                    confirmMode(s, config, requested, applied)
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
                  await awaitModelRpc(config.applyModel(proc, acpSessionId, target, checkOwner))
                  checkOwner()
                  confirmMode(s, config, expectedMode)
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
            // A concurrent mode RPC can queue behind the model gate. Never
            // dispatch with an unconfirmed mode or a newly invalidated model.
            if (!configurationReady(s, target)) {
              throw new AcpPreflightError("Antigravity ACP configuration changed. Your prompt was not sent.")
            }
            if (bridge.isHarnessEnabled(sessionID)) {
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
        const hadFreshStart = freshSession || s.pendingFreshHandoff === true
        const sendsHandoff = needsHandoff || (hadFreshStart && hasHistory)
        const sync = frame && decision(frame, s.sync)
        if (sync?.kind === "changed") throw new AcpPreflightError("Antigravity history changed during setup. Send the request again.")
        const replay = frame && sync && (hadFreshStart || sync.kind === "catch-up")
          ? historyText(frame.past, hadFreshStart ? 0 : sync.start) : ""
        const promptBlocks = thin ?? (!frame && sendsHandoff
          ? buildTextOnlyHandoffPromptBlocks(delivery ? [
              ...history,
              { role: "user", content: delivery.inputs.flatMap((input) => input.role === "user" ? input.content : []) },
            ] : options.prompt, { maxChars: 16_000 })
          : delivery
            ? delivery.inputs.flatMap((input) => buildThinAcpPromptBlocks([input]))
            : buildThinAcpPromptBlocks(options.prompt))
        if (replay) {
          const bytes = Buffer.byteLength(replay)
          if (historyOversize(replay.length, bytes)) {
            if (s.deferredSessionId === acpSessionId) pagingProc = proc
            throw new AcpPreflightError(HISTORY_TOO_LARGE)
          }
          if (frame?.past.at(-1)?.settled === false) {
            throw new AcpPreflightError("OpenCode history contains outstanding tools. Finish them before resending. Nothing was sent.")
          }
          if (bytes <= inlineBytes) promptBlocks.unshift({ type: "text", text: replay })
          else {
            if (s.deferredSessionId !== acpSessionId) throw new AcpPreflightError(HISTORY_FAILED)
            pagingProc = proc
            // Hold the setup barrier across receipts; never register a
            // primary turn or consume the user's delivery IDs for a page.
            let release!: () => void
            s.startLock = new Promise<void>(resolve => { release = resolve })
            let answer = "", used = 0
            const reject = () => stopSetup(new AcpPreflightError(HISTORY_FAILED), proc)
            s.historyPage = { reject, receive(update) {
              const kind = update.sessionUpdate
              if (kind === "tool_call" || kind === "tool_call_update") return reject()
              if (kind === "usage_update" && typeof update.used === "number") {
                if (update.used < used || !Number.isSafeInteger(update.used)) return reject()
                used = update.used
              }
              if (kind !== "agent_message_chunk") return
              const part = update.content
              if (!part || !("text" in part) || part.type !== "text" || typeof part.text !== "string" ||
                  answer.length + part.text.length > 256) return reject()
              answer += part.text
            } }
            try {
              for (const { message, code } of historyPages(replay)) {
                answer = ""
                const previous = used
                const result = await wait(proc.prompt(acpSessionId, [{ type: "text", text: message }],
                  { signal: options.abortSignal, timeoutMs: 120_000 }))
                checkSetup()
                if (s.resetLock || s.proc !== proc || s.acpSessionId !== acpSessionId || s.startGeneration !== generation ||
                    s.pendingModelChange || !s.lastModelId || result.stopReason !== "end_turn" || answer.trim() !== code) {
                  throw new AcpPreflightError(HISTORY_FAILED)
                }
                if (used === previous) used = result.usage?.totalTokens ?? previous + Buffer.byteLength(message)
                if (used > PAGE_CONTEXT_LIMIT) throw new AcpPreflightError(HISTORY_TOO_LARGE)
              }
            } catch (err) {
              checkSetup()
              throw err instanceof AcpPreflightError ? err : new AcpPreflightError(HISTORY_FAILED)
            } finally {
              s.historyPage = undefined
              s.startLock = undefined
              release()
            }
          }
        }
        if (s.pendingPreambleSessionId === acpSessionId && !(s.profile && s.launchBody)) {
          const preamble = bridge.readPreamble(s.sessionID, s.cwd, undefined, s.contextSnapshot?.agent)
          if (preamble !== undefined) promptBlocks.unshift({ type: "text", text: preamble })
        }
        const saved = frame && snapshot(frame, s.sync)
        replaced = s.deferredSessionId === acpSessionId
        if (saved || replaced) {
          // Publish only after reconstruction, atomically with the interrupted
          // marker. Never make a partial bootstrap the restart target.
          const pending = saved ? { groups: s.sync?.groups ?? [], interrupted: true } : s.sync
          const persist = bridge.runStorageSet(s, acpSessionId, {
            handoff: replaced || !!s.pendingFreshHandoff, sync: pending, cleanup: replaced,
          }).then(() => {
            if (s.proc !== proc || s.acpSessionId !== acpSessionId) return
            s.deferredSessionId = undefined
            s.sync = pending
          })
          if (replaced) s.startProc = proc
          await wait(replaced ? bridge.trackStart(s, persist) : persist)
          checkSetup()
          if (s.startGeneration !== generation || s.proc !== proc || s.acpSessionId !== acpSessionId) throw new StaleAcpStartError()
        }
        checkSetup()
        bridge.requireOpen(proc)
        if (s.resetLock || s.startGeneration !== generation || bridge.intentionallyDisposed.has(proc) ||
            (s.proc !== undefined && s.proc !== proc) || (s.acpSessionId !== undefined && s.acpSessionId !== acpSessionId) ||
            !configurationReady(s, targetForRequest())) {
          throw new AcpPreflightError("Antigravity ACP configuration changed. Your prompt was not sent.")
        }

        const harness = bridge.preflight(s.cwd, s.codeModeEnabled)
        const provision = s.relayOwner?.provision
        if (harness && (!provision || provision.proc !== proc || s.guidance?.agent !== bridge.launchIdentity(s) ||
            (provision.offered ?? provision.catalog).signature !== acpToolsSignatureFor(s))) {
          throw new AcpPreflightError("OpenCode harness tools changed. Your prompt was not sent.")
        }
        const turn: ActiveTurn = {
          proc, acpSessionId, generation,
          history: frame && saved ? { state: saved, output: "", settled: frame.groups.at(-1)?.settled !== false } : undefined,
          harness: harness && provision ? {
            provision, available: stepTools(options), observations: new Map(), called: new Map(),
          } : undefined,
          primary: !!delivery,
          modelID,
          bufferedParts: [],
          partSeq: 0,
          activeNativeTools: new Map(),
          pendingMcpCalls: new Map(),
          dispatchedCallIds: new Set(),
          promptSettled: false,
        }
        s.lastContextUsed = undefined
        s.lastDispatchedModel = turn.modelID
        s.activeTurn = turn
        pagingProc = undefined

        const stream = bridge.createBoundStream(s, turn, options.abortSignal, () => {
          if (options.abortSignal?.aborted) return
          // Consumed here but persisted only after the prompt settles
          // successfully: a failed first prompt retries with the preamble.
          const owner = bridge.beginPrompt(s, turn)
          if (s.pendingPreambleSessionId === acpSessionId) {
            owner.preamble = true
            s.pendingPreambleSessionId = undefined
          }
          let pending: Promise<AcpPromptResult>
          bridge.watchPrompt(s, turn, proc, acpSessionId)
          if (s.stopSetup === stopSetup) {
            s.stopSetup = undefined
          }
          if (delivery) {
            bridge.steering.sent(sessionID, delivery.ids)
            if (bridge.steering.takeOutputLoss(sessionID)) {
              bridge.emitStatus(turn, "The previous response may be incomplete. Verify any tool effects before repeating work.")
            }
          }
          if (replaced && sendsHandoff && promptBlocks.some(b => b.type === "text" && b.text.startsWith(TEXT_ONLY_HANDOFF_HEADER))) {
            bridge.emitStatus(turn, "Carried over recent conversation text.\n")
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
          const guidance = bridge.addGuidance(s, owner, promptBlocks)
          try {
            if (turn.history && promptBlocks.length === 1 && promptBlocks[0].type === "text") {
              turn.history.input = fingerprint(promptBlocks[0].text)
            }
            s.pristine = false
            pending = proc.prompt(acpSessionId, promptBlocks)
          } catch (err) {
            pending = Promise.reject(err)
          }
          bridge.trackReply(s, owner, pending, undefined, guidance)
          bridge.notifyChanged(sessionID)
        }, delivery?.request)

        return { stream }
        } catch (err) {
          options.abortSignal?.throwIfAborted()
          if (bridge.disposed || err instanceof PluginDisposedError) return disposedResponse()
          if (err instanceof SetupSupersededError) {
            return { stream: delivery
              ? bridge.createImmediateTextStream(STEER_STATUS, err.steered ? "steered" : "superseded")
              : bridge.createImmediateStopStream("superseded") }
          }
          // A timeout before resume (e.g. initialize), or an auth refusal
          // during replacement, must not escape into Core's automatic retries.
          const rpc = err as { acpTimeout?: unknown; acpCode?: unknown } | undefined
          if (rpc?.acpTimeout === true || rpc?.acpCode === -32000) {
            err = new AcpPreflightError("Could not connect to Antigravity. Please send your message again.")
          }
          // A reset can finish before a shared refresh rejection reaches this caller.
          const ownsSetup = !s.resetLock && s.startGeneration === setupGeneration && s.stopSetup === stopSetup
          if (err instanceof AcpPreflightError || err instanceof AcpProtocolError) {
            if (ownsSetup) s.lastError = err.message
            const raw = err instanceof AcpProtocolError ? "acp_protocol_error" : "acp_preflight_failed"
            return { stream: bridge.createImmediateTextStream(err.message, raw) }
          }
          if (err instanceof AcpTransportClosedError) {
            if (setupProc) bridge.retireProc(s, setupProc)
            else if (!s.proc && ownsSetup && s.lastError !== TRANSPORT_LOST) {
              s.lastError = TRANSPORT_LOST
              bridge.notifyChanged(sessionID)
            }
            return { stream: bridge.createImmediateTextStream(TRANSPORT_LOST, "acp_transport_lost") }
          }
          if (err instanceof AcpRefreshFailedError) {
            if (!s.proc && ownsSetup) {
              s.lastError = err.message
              bridge.notifyChanged(sessionID)
            }
            return { stream: bridge.createImmediateTextStream(err.message, "acp_refresh_failed") }
          }
          // A failed resume must stay local: OpenCode Core retries rejected streams.
          if (err instanceof AcpResumeFailedError) {
            const msg = "Could not resume the Antigravity session. Please send your message again."
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return { stream: bridge.createImmediateTextStream(msg, "resume_failed") }
          }
          if (err instanceof AgyNotFoundError || (err as NodeJS.ErrnoException)?.code === "ENOENT") {
            const msg = err instanceof Error ? err.message : String(err)
            s.lastError = msg
            bridge.notifyChanged(sessionID)
            return { stream: bridge.createImmediateTextStream(msg, "agy_unavailable") }
          }
          throw err
        } finally {
          if (pagingProc && s.proc === pagingProc) {
            // No resume from a partially acknowledged page sequence. Re-read
            // the old durable binding on the next explicit foreground request.
            s.relayOwner = undefined
            s.proc = undefined
            s.acpSessionId = s.cancelledResumeId = s.deferredSessionId = undefined
            s.pendingFreshHandoff = s.pristine = undefined
            s.sync = undefined
            bridge.disposeRetired(pagingProc)
          }
          finishSetup?.()
          options.abortSignal?.removeEventListener("abort", onAbort)
          if (s.stopSetup === stopSetup) {
            s.stopSetup = undefined
            bridge.notifyChanged(sessionID)
          }
          s.foregroundCount = Math.max(0, (s.foregroundCount ?? 1) - 1)
        }
      },
    }
  }
}
