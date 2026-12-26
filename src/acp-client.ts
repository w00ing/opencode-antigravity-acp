import { execFile, spawn, type ChildProcessWithoutNullStreams, type SpawnOptions } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { performance as monotonicPerformance } from "node:perf_hooks"
import { findConfigOption, markConfigReceipt, selectValues } from "./acp-config.js"
import { AUXILIARY_PROFILE_ID, HARNESS_PROFILE_ID, leaseAuxiliaryProfile, leaseHarnessProfile } from "./harness-profile.js"

const protocolMessages = {
  invalid: "Invalid ACP v1 request or response.",
  version: "Antigravity did not negotiate ACP protocol version 1. Check the installed CLI version.",
  http: "The ACP agent does not advertise HTTP MCP support.",
  image: "The ACP agent does not advertise image prompt support.",
  resume: "The ACP agent does not advertise session resume support.",
  auth: "ACP authentication failed. Check your Antigravity sign-in and authentication method.",
  authMethod: "The ACP agent does not offer the selected authentication method. Check your Antigravity authentication settings.",
}

export class AcpProtocolError extends Error {
  constructor(reason: keyof typeof protocolMessages = "invalid") {
    super(protocolMessages[reason])
    this.name = "AcpProtocolError"
  }
}

function record(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function nonblank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0
}

function validCwd(value: unknown): boolean {
  return nonblank(value) && !value.includes("\0") && path.isAbsolute(value)
}

// After private material crosses the wire, any later error may echo it. Keep
// only fixed diagnostics used for resume classification and circuit breakers.
function safeRpcMessage(code: number, message: string, data: ReturnType<typeof breakerData>): string {
  // Echoed text must not turn a structured pool failure into a global one.
  if (data?.code === 403 || data?.status === "PERMISSION_DENIED") return "ACP permission denied (code 403)"
  if (data?.code === 429 || data?.status === "RESOURCE_EXHAUSTED") return "ACP quota exhausted (code 429)"
  // Keep refusals ineligible for generic approval-mode reconciliation.
  if (code === -32603 && /auth|denied|denial|forbidden|permission|quota|rate.?limit|cancel|refus|user.*reject|reject.*user|401|403|429/i.test(message)) {
    return "ACP request refused"
  }
  // Don't turn "Failed to read session: operation timed out" into evidence
  // of a permanently unreadable session when stripping private RPC details.
  if (code === -32603 && /^failed to read session(?: [^\s;]+; retry, or load it with session\/load)?$/i.test(message)) {
    return "Failed to read session"
  }
  if (code === -32002) return "ACP session not found"
  return "ACP request failed"
}

function breakerData(data: unknown, code: number) {
  const result: { status?: string; code?: number; retryAfterMs?: number } = {}
  if (code === 429 || code === 403) result.code = code
  if (!record(data)) return result.code ? result : undefined
  if (data.status === "RESOURCE_EXHAUSTED" || data.status === "PERMISSION_DENIED") result.status = data.status
  if (data.code === 403 || (data.code === 429 && code !== 403)) result.code = data.code
  if ((result.code || result.status) && typeof data.retryAfterMs === "number" &&
      Number.isSafeInteger(data.retryAfterMs) && data.retryAfterMs > 0) {
    result.retryAfterMs = data.retryAfterMs
  }
  return result.code || result.status ? result : undefined
}

export class AgyNotFoundError extends Error {
  constructor(binary: string) {
    super(
      `Antigravity CLI ("${binary}") was not found. Install Antigravity CLI, sign in with "agy", and ensure "agy" is in PATH (or set AGY_BIN=/path/to/agy).`,
    )
    this.name = "AgyNotFoundError"
  }
}

export class AcpTransportClosedError extends Error {
  constructor(
    readonly reason:
      | "stdout_end"
      | "stdout_close"
      | "stdout_error"
      | "stdin_close"
      | "stdin_error"
      | "stdin_write"
      | "process_exit",
  ) {
    super("ACP transport closed")
    this.name = "AcpTransportClosedError"
  }
}

// Quota is recognised only from the structured ACP error (data.status), never from message text or a bare code.
export function isStructuredQuotaError(err: unknown): boolean {
  const data = (err as { acpData?: unknown } | null | undefined)?.acpData
  return !!data && typeof data === "object" && (data as { status?: unknown }).status === "RESOURCE_EXHAUSTED"
}

function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return false
    fs.accessSync(
      filePath,
      process.platform === "win32" ? fs.constants.F_OK : fs.constants.X_OK,
    )
    return true
  } catch {
    return false
  }
}

export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.AGY_BIN?.trim()
  if (override) return override

  const candidates = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"]
  const pathDirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean)
  for (const dir of pathDirs) {
    for (const name of candidates) {
      const candidate = path.join(dir, name)
      if (isExecutableFile(candidate)) return candidate
    }
  }

  const home = env.HOME || env.USERPROFILE || os.homedir()
  const fallbackPaths =
    process.platform === "win32"
      ? [
          ...(env.LOCALAPPDATA
            ? [path.join(env.LOCALAPPDATA, "Programs", "Antigravity", "bin", "agy.exe")]
            : []),
          ...(home ? [path.join(home, ".local", "bin", "agy.exe")] : []),
        ]
      : [
          ...(home
            ? [path.join(home, ".local", "bin", "agy"), path.join(home, "bin", "agy")]
            : []),
          "/opt/homebrew/bin/agy",
          "/usr/local/bin/agy",
          "/opt/Antigravity/bin/agy",
          "/usr/bin/agy",
        ]

  for (const candidate of fallbackPaths) {
    if (isExecutableFile(candidate)) return candidate
  }

  return "agy"
}

export interface AcpDiscoveredModel {
  readonly id: string
  readonly name: string
  readonly family?: string
  readonly variants: readonly {
    readonly id: string
    readonly acpModelId: string
    readonly thoughtLevel?: string
  }[]
  readonly defaultAcpModelId: string
}

export interface AcpMcpServerHttp {
  readonly type: "http"
  readonly name: string
  readonly url: string
  readonly headers?: ReadonlyArray<{ readonly name: string; readonly value: string }>
}

export interface AcpPermissionOption {
  readonly optionId: string
  readonly name?: string
  readonly kind?: string
}

export interface AcpPermissionRequestParams {
  readonly sessionId?: string
  readonly toolCall?: {
    readonly toolCallId?: string
    readonly title?: string
    readonly name?: string
    readonly kind?: string
    readonly rawInput?: unknown
    readonly locations?: ReadonlyArray<{ readonly path?: string; readonly line?: number }>
  }
  readonly options?: ReadonlyArray<AcpPermissionOption>
}

export interface AcpElicitationRequestParams {
  readonly sessionId?: string
  readonly mode?: string
  readonly message?: string
  readonly requestedSchema?: unknown
  readonly toolCallId?: string
  readonly [key: string]: unknown
}

export type AcpElicitationResponse =
  | { readonly action: "accept"; readonly content: Record<string, unknown> }
  | { readonly action: "decline" }
  | { readonly action: "cancel" }

export type AcpPermissionOutcome =
  | { readonly outcome: "selected"; readonly optionId: string }
  | { readonly outcome: "cancelled" }

export type AcpContentBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "image"; readonly data: string; readonly mimeType: string }
  | { readonly type: "resource_link"; readonly uri: string; readonly name: string; readonly mimeType?: string }
  | { readonly type: "resource"; readonly resource: { readonly uri: string; readonly mimeType: string; readonly blob: string } }

export interface AcpSessionUpdate {
  readonly sessionUpdate: string
  readonly content?: { readonly type?: string; readonly text?: string } | ReadonlyArray<unknown>
  readonly toolCallId?: string
  readonly name?: string
  readonly title?: string
  readonly kind?: string
  readonly status?: string
  readonly args?: unknown
  readonly rawInput?: unknown
  readonly rawOutput?: unknown
  readonly locations?: unknown
  readonly used?: number
  readonly size?: number
  readonly [key: string]: unknown
}

export interface AcpPromptResult {
  readonly stopReason?: string
  readonly usage?: {
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly cachedReadTokens?: number
    readonly cachedWriteTokens?: number
    readonly thoughtTokens?: number
    readonly totalTokens?: number
    readonly input_tokens?: number
    readonly output_tokens?: number
    readonly cached_read_tokens?: number
    readonly cached_write_tokens?: number
    readonly thought_tokens?: number
    readonly total_tokens?: number
  }
}

export const FALLBACK_MODELS: readonly AcpDiscoveredModel[] = [
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    family: "gemini-4-neon",
    defaultAcpModelId: "gemini-4-neon-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-neon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-neon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-neon-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-neon-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-4-argon",
    name: "Gemini 4 Argon",
    family: "gemini-4-argon",
    defaultAcpModelId: "gemini-4-argon-medium",
    variants: [
      { id: "low", acpModelId: "gemini-4-argon-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-argon-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-argon-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    family: "gemini-4-hydrogen",
    defaultAcpModelId: "gemini-4-hydrogen-high",
    variants: [
      { id: "low", acpModelId: "gemini-4-hydrogen-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-4-hydrogen-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-4-hydrogen-high", thoughtLevel: "high" },
      { id: "xhigh", acpModelId: "gemini-4-hydrogen-xhigh", thoughtLevel: "xhigh" },
    ],
  },
  {
    id: "gemini-pro-orchestrator-neon",
    name: "Orchestrator (Neon)",
    family: "gemini-pro-orchestrator-neon",
    defaultAcpModelId: "gemini-pro-orchestrator-neon",
    variants: [],
  },
  {
    id: "gemini-pro-orchestrator-g1-pro",
    name: "Orchestrator (Argon)",
    family: "gemini-pro-orchestrator-g1-pro",
    defaultAcpModelId: "gemini-pro-orchestrator-g1-pro",
    variants: [],
  },
  {
    id: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
    family: "gemini-3.8-flash",
    defaultAcpModelId: "gemini-3.8-flash-medium",
    variants: [
      { id: "low", acpModelId: "gemini-3.8-flash-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "gemini-3.8-flash-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "gemini-3.8-flash-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    family: "claude-opus-5-5",
    defaultAcpModelId: "claude-opus-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-opus-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-opus-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-opus-5-5-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "claude-sonnet-5-5",
    name: "Claude Sonnet 5.5",
    family: "claude-sonnet-5-5",
    defaultAcpModelId: "claude-sonnet-5-5-medium",
    variants: [
      { id: "low", acpModelId: "claude-sonnet-5-5-low", thoughtLevel: "low" },
      { id: "medium", acpModelId: "claude-sonnet-5-5-medium", thoughtLevel: "medium" },
      { id: "high", acpModelId: "claude-sonnet-5-5-high", thoughtLevel: "high" },
    ],
  },
  {
    id: "gpt-oss-120b-medium",
    name: "GPT-OSS 120B (Medium)",
    family: "gpt-oss-120b-medium",
    defaultAcpModelId: "gpt-oss-120b-medium",
    variants: [],
  },
]

function cleanDisplayName(raw: string | undefined, fallback: string): string {
  return (raw ?? fallback).replace(/\s*\(ACP\)\s*$/i, "").trim() || fallback
}

function catalogOptions(sessionResult: any) {
  const models = sessionResult?.models?.availableModels
  const availableModels: Array<{ modelId: string; name?: string }> = Array.isArray(models)
    ? models.filter((m) => record(m) && nonblank(m.modelId) && (m.name == null || typeof m.name === "string"))
    : []
  const configOptions: Array<any> = Array.isArray(sessionResult?.configOptions)
    ? sessionResult.configOptions
    : []
  const modelOpt = findConfigOption(configOptions, "model")
  return { availableModels, configOptions, baseList: selectValues(modelOpt), current: modelOpt?.currentValue }
}

export function hasLiveModelCatalog(sessionResult: any): boolean {
  const { availableModels, baseList } = catalogOptions(sessionResult)
  return availableModels.length > 0 || baseList.length > 0
}

export function buildModelCatalog(sessionResult: any): readonly AcpDiscoveredModel[] {
  const { availableModels, configOptions, baseList, current } = catalogOptions(sessionResult)
  const thoughtOpt = findConfigOption(configOptions, "thought_level")
  const efforts = selectValues(thoughtOpt).map((o) => o.value)
  const thoughtOrder = efforts.length ? efforts : ["low", "medium", "high", "xhigh"]

  if (baseList.length === 0 && availableModels.length === 0) {
    return FALLBACK_MODELS
  }

  if (baseList.length === 0) {
    return availableModels.map((m) => ({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    }))
  }

  const availIds = new Set(availableModels.map((m) => m.modelId))
  const baseIds = new Set(baseList.map((b) => b.value))
  const matchedAvailIds = new Set<string>()

  const catalog: AcpDiscoveredModel[] = baseList.map((base) => {
    const variants: Array<{ id: string; acpModelId: string; thoughtLevel?: string }> = []
    if (availIds.has(base.value)) {
      matchedAvailIds.add(base.value)
    }

    for (const level of thoughtOrder) {
      const candidate = `${base.value}-${level}`
      if (availIds.has(candidate) && !baseIds.has(candidate)) {
        variants.push({ id: level, acpModelId: candidate, thoughtLevel: level })
        matchedAvailIds.add(candidate)
      }
    }

    const prefix = `${base.value}-`
    for (const m of availableModels) {
      if (!m.modelId.startsWith(prefix) || matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) {
        continue
      }
      const suffix = m.modelId.slice(prefix.length)
      if (!suffix) continue
      variants.push({ id: suffix, acpModelId: m.modelId, thoughtLevel: suffix })
      matchedAvailIds.add(m.modelId)
    }

    const defaultAcpModelId = availIds.has(base.value)
      ? base.value
      : variants.find((v) => v.id === "medium")?.acpModelId ??
        variants.find((v) => v.id === "high")?.acpModelId ??
        variants[0]?.acpModelId ??
        base.value

    // A separate effort select describes the current model only. Its values
    // are not model IDs; retain combined IDs only where AGY advertised them.
    if (base.value === current) {
      for (const level of efforts) {
        if (!variants.some((v) => v.id === level)) {
          variants.push({ id: level, acpModelId: base.value, thoughtLevel: level })
        }
      }
    }

    return {
      id: base.value,
      name: cleanDisplayName(base.name, base.value),
      family: base.value,
      variants,
      defaultAcpModelId,
    }
  })

  for (const m of availableModels) {
    if (matchedAvailIds.has(m.modelId) || baseIds.has(m.modelId)) continue
    catalog.push({
      id: m.modelId,
      name: cleanDisplayName(m.name, m.modelId),
      family: m.modelId,
      defaultAcpModelId: m.modelId,
      variants: [],
    })
  }

  return catalog
}

export function resolveAcpModelTarget(
  models: readonly AcpDiscoveredModel[],
  baseModelId: string,
  variant?: string,
): { acpModelId: string; baseModelId: string; thoughtLevel?: string } {
  const found = models.find((m) => m.id === baseModelId)
  // OpenCode can forward "default" even when no variant override was applied.
  if (variant && variant !== "default") {
    const matched = found?.variants.find((v) => v.id === variant)
    return {
      baseModelId,
      acpModelId: matched?.acpModelId ?? baseModelId,
      thoughtLevel: matched?.thoughtLevel ?? variant,
    }
  }
  if (!found) return { baseModelId, acpModelId: baseModelId }
  return {
    baseModelId: found.id,
    acpModelId: found.defaultAcpModelId,
    thoughtLevel: found.defaultAcpModelId === found.id ? undefined
      : found.variants.find((v) => v.acpModelId === found.defaultAcpModelId)?.thoughtLevel,
  }
}

export interface AcpProcessOptions {
  readonly cwd: string
  /** Supply the original budget if setup needs a replacement process. */
  readonly startupBudget?: AcpStartupBudget
  readonly auxiliary?: boolean
  readonly auxiliaryContext?: string
  readonly harness?: boolean
  readonly harnessContext?: string
  readonly binaryPath?: string
  readonly extraDirs?: readonly string[]
  readonly dangerouslySkipPermissions?: boolean
  readonly onUpdate?: (sessionId: string, update: AcpSessionUpdate) => void
  readonly onPermissionRequest?: (
    params: AcpPermissionRequestParams,
  ) => Promise<AcpPermissionOutcome>
  /** Answers form elicitations such as `ask_question`. Without it, forms are declined. */
  readonly onElicitation?: (params: AcpElicitationRequestParams) => Promise<AcpElicitationResponse>
  readonly onExit?: (code: number | null, signal: NodeJS.Signals | null, stderrTail: string) => void
  readonly onLog?: (level: "warn" | "debug", message: string, meta?: Record<string, unknown>) => void
}

interface PendingRpc {
  readonly method: string
  readonly budget?: AcpStartupBudget
  readonly sessionId?: string
  cancelled?: boolean
  readonly resolve: (value: any) => void
  readonly reject: (reason?: any) => void
  readonly timer?: ReturnType<typeof setTimeout>
  readonly signal?: AbortSignal
  readonly onAbort?: () => void
}

/**
 * A reply can arrive before the stdin callback. Keep the flush receipt's
 * timeout and abort listener alive independently until the write settles.
 */
class PendingWrite {
  readonly promise: Promise<void>
  settled = false
  private timer: ReturnType<typeof setTimeout> | undefined
  private removeAbort: (() => void) | undefined
  private resolveWritten!: () => void
  private rejectWritten!: (err: unknown) => void

  constructor(
    private readonly active: Set<PendingWrite>,
    signal: AbortSignal | undefined,
    abortError: () => unknown,
    timeoutMs: number | undefined,
    method: string,
  ) {
    this.promise = new Promise<void>((resolve, reject) => {
      this.resolveWritten = resolve
      this.rejectWritten = reject
    })
    // An ignored observer promise must never surface as an unhandled rejection.
    this.promise.catch(() => {})
    this.active.add(this)

    if (timeoutMs && timeoutMs > 0) {
      this.timer = setTimeout(() => {
        const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)
        ;(err as any).acpTimeout = true
        this.reject(err)
      }, timeoutMs)
    }

    if (signal) {
      const onAbort = () => this.reject(abortError())
      try {
        signal.addEventListener("abort", onAbort, { once: true })
        this.removeAbort = () => {
          try {
            signal.removeEventListener("abort", onAbort)
          } catch {}
        }
      } catch {}
    }
  }

  resolve(): void {
    if (this.settled) return
    this.cleanup()
    this.resolveWritten()
  }

  reject(err: unknown): void {
    if (this.settled) return
    this.cleanup()
    this.rejectWritten(err)
  }

  private cleanup(): void {
    this.settled = true
    if (this.timer) clearTimeout(this.timer)
    this.removeAbort?.()
    this.removeAbort = undefined
    this.active.delete(this)
  }
}

function rejectBeforeWrite(err: unknown, onWrite?: (written: Promise<void>) => void): Promise<never> {
  if (onWrite) {
    const written = Promise.reject(err)
    written.catch(() => {})
    try {
      onWrite(written)
    } catch {}
  }
  return Promise.reject(err)
}


export type AcpAuthMethodId =
  | "oauth-personal"
  | "oauth-business"
  | "gemini-api-key"
  | "agent-platform"

const KNOWN_AUTH_METHODS: readonly string[] = [
  "oauth-personal",
  "oauth-business",
  "gemini-api-key",
  "agent-platform",
]

/**
 * Resolves which ACP auth method to use.
 * Explicit `ANTIGRAVITY_ACP_AUTH_METHOD` wins; otherwise `GEMINI_API_KEY`
 * selects `gemini-api-key`; otherwise thin consumer default `oauth-personal`.
 */
export function resolveAcpAuthMethod(env: NodeJS.ProcessEnv = process.env): AcpAuthMethodId {
  const override = env.ANTIGRAVITY_ACP_AUTH_METHOD?.trim()
  if (override && (KNOWN_AUTH_METHODS as readonly string[]).includes(override)) {
    return override as AcpAuthMethodId
  }
  if (env.GEMINI_API_KEY?.trim()) return "gemini-api-key"
  return "oauth-personal"
}

export interface AcpAuthenticateParams {
  readonly methodId?: string
  readonly apiKey?: string
}

const OAUTH_COLLIDING_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
] as const

/**
 * Builds the child-process env for spawning `agy acp`.
 * When the effective auth method is an OAuth browser flow (`oauth-personal`
 * or `oauth-business`), ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` /
 * `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide
 * with the OAuth login. Kept when `gemini-api-key` or `agent-platform` is selected.
 * On Windows the match is case-insensitive (env vars are case-insensitive
 * there); exact match everywhere else.
 */
export function buildAgySpawnEnv(
  source: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...source }
  const method = resolveAcpAuthMethod(source)
  if (method === "oauth-personal" || method === "oauth-business") {
    if (platform === "win32") {
      const doomed = new Set(OAUTH_COLLIDING_ENV_KEYS.map((k) => k.toLowerCase()))
      for (const key of Object.keys(env)) {
        if (doomed.has(key.toLowerCase())) delete env[key]
      }
    } else {
      for (const key of OAUTH_COLLIDING_ENV_KEYS) {
        delete env[key]
      }
    }
  }
  return env
}

/**
 * Builds the spawn options for `agy acp`.
 *
 * `windowsHide` keeps the console window hidden on Windows: `agy.exe` is a
 * console-subsystem binary, and OpenCode commonly runs as a headless
 * background service, so Windows otherwise allocates a visible console per
 * ACP process. Node ignores the flag on other platforms. `detached` stays
 * false on Windows so the process remains tied to the plugin lifecycle.
 */
export function buildAgySpawnOptions(
  options: AcpProcessOptions,
  platform: NodeJS.Platform = process.platform,
): SpawnOptions {
  return {
    cwd: options.cwd,
    stdio: ["pipe", "pipe", "pipe"],
    // Highest documented per-model threshold, not an "off" switch. Never
    // change the caller's environment or the CLI's persisted settings.
    env: { ...buildAgySpawnEnv(), AGY_CLI_AUTO_COMPACT_OVERRIDE: "100%" },
    detached: platform !== "win32",
    windowsHide: true,
  }
}

type AcpTimingPhase = "initialize" | "authenticate" | "session/new" | "session/resume" | "first_update"

type TimingTurn = { startedAt: number; emitted: boolean; ids: Set<number> }

type PromptTimingIntent = { readonly sessionId: string; id?: number }

const monotonicNow = (): number => monotonicPerformance.now()

const DEFAULT_STARTUP_MS = 60_000

/** One monotonic deadline, including time between RPCs and any fallback. */
export class AcpStartupBudget {
  private deadline: number
  constructor(ms = Number(process.env.ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS)) {
    this.deadline = monotonicNow() + (
      Number.isInteger(ms) && ms > 0 && ms <= 2_147_483_647 ? ms : DEFAULT_STARTUP_MS
    )
  }

  remainingMs(): number {
    return Math.max(0, Math.ceil(this.deadline - monotonicNow()))
  }

  /** Forking history is not process startup. Resume the same allowance afterwards. */
  async duringFork<T>(fork: () => Promise<T>): Promise<T> {
    const start = monotonicNow()
    try { return await fork() }
    finally { this.deadline += monotonicNow() - start }
  }
}

function startupTimeout(method: string): Error {
  return Object.assign(new Error(`ACP startup timed out during ${method}`), { acpTimeout: true })
}

function oneShotPermissionIds(params: any): Set<string> | undefined {
  if (!record(params?.toolCall) || !nonblank(params.toolCall.toolCallId) ||
      !Array.isArray(params.options) || !params.options.length) return
  const { title, name, kind, locations } = params.toolCall
  if ([title, name, kind].some((v) => v != null && !nonblank(v)) ||
      (locations != null && (!Array.isArray(locations) || locations.some((loc) =>
        !record(loc) || !nonblank(loc.path) || (loc.line != null && !Number.isSafeInteger(loc.line)))))) return
  const ids = new Set<string>()
  const once = new Set<string>()
  for (const option of params.options) {
    if (!record(option) || !nonblank(option.optionId) || ids.has(option.optionId) ||
        !nonblank(option.name) || !["allow_once", "allow_always", "reject_once", "reject_always"].includes(option.kind)) return
    ids.add(option.optionId)
    if (option.kind === "allow_once" || option.kind === "reject_once") once.add(option.optionId)
  }
  return once.size ? once : undefined
}

function validFormField(field: unknown): boolean {
  if (!record(field)) return false
  if (["number", "integer", "boolean"].includes(field.type)) return true
  if (field.type !== "string" && field.type !== "array") return false
  const choices = field.type === "array" ? field.items : field
  if (!record(choices) || (choices.type != null && choices.type !== "string")) return false
  if (choices.enum != null) {
    return Array.isArray(choices.enum) && choices.enum.length > 0 && choices.enum.every((v) => typeof v === "string")
  }
  const variants = choices.oneOf ?? choices.anyOf
  if (variants == null) return field.type === "string"
  return Array.isArray(variants) && variants.length > 0 && variants.every((v) => typeof v?.const === "string")
}

function validForm(params: any): boolean {
  if (!record(params) || params.mode !== "form" || !nonblank(params.message)) return false
  // Request-scoped forms are valid but have no session turn to own the interaction.
  if ("requestId" in params) {
    if ("sessionId" in params || "toolCallId" in params ||
        !(Number.isSafeInteger(params.requestId) || nonblank(params.requestId))) return false
  } else if (!nonblank(params.sessionId) || (params.toolCallId != null && !nonblank(params.toolCallId))) {
    return false
  }
  const schema = params.requestedSchema
  return schema?.type === "object" && record(schema.properties) &&
    Object.values(schema.properties).every(validFormField) &&
    (schema.required == null || (Array.isArray(schema.required) &&
      schema.required.every((key: unknown) => nonblank(key) && Object.hasOwn(schema.properties, key))))
}

function validFormContent(schema: any, content: unknown): content is Record<string, unknown> {
  if (!record(content) || schema.required?.some((key: string) => !Object.hasOwn(content, key))) return false
  return Object.entries(content).every(([key, value]) => {
    if (!Object.hasOwn(schema.properties, key)) return false
    const field = schema.properties[key]
    if (field.type === "boolean") return typeof value === "boolean"
    if (field.type === "number") return Number.isFinite(value)
    if (field.type === "integer") return Number.isSafeInteger(value)
    const multiple = field.type === "array"
    const choices = multiple ? field.items : field
    const variants = choices.oneOf ?? choices.anyOf
    const validChoice = (v: unknown) => typeof v === "string" &&
      (choices.enum == null || (Array.isArray(choices.enum) && choices.enum.includes(v))) &&
      (variants == null || (Array.isArray(variants) && variants.some((item: any) => item?.const === v)))
    return multiple ? Array.isArray(value) && value.every(validChoice) : validChoice(value)
  })
}

export function isMeaningfulFirstResponseUpdate(update: AcpSessionUpdate): boolean {
  const kind = update.sessionUpdate
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const text = (update.content as { text?: unknown } | undefined)?.text
    return typeof text === "string" && text.trim().length > 0
  }
  if (kind !== "tool_call" && kind !== "tool_call_update") return false
  return [update.toolCallId, update.name, update.title].some((v) => typeof v === "string" && v.trim().length > 0)
}

export class AcpProcess {
  private proc: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<number, PendingRpc>()
  private pendingWrites = new Set<PendingWrite>()
  private interactions = new Map<string | number, { sessionId: string; cancel: () => void }>()
  private capabilities?: { http: boolean; images: boolean; resume: boolean; close: boolean; fork: boolean }
  private authMethodIds?: Set<string>
  get supportsFork(): boolean {
    return !this.options.auxiliary && this.capabilities?.fork === true
  }
  private sentPrivateParams: boolean

  get supportsHttpMcp(): boolean { return this.capabilities?.http === true }
  get supportsImages(): boolean { return this.capabilities?.images === true }
  get supportsResume(): boolean { return this.capabilities?.resume === true }
  get supportsClose(): boolean { return this.capabilities?.close === true }
  private frame = Buffer.alloc(0)
  private frameBytes = 0
  private startup?: AcpStartupBudget
  private forking = false
  private closeError?: Error
  private exited = false
  private exitNotified = false
  private binary: string
  private readonly injected: boolean
  private readonly harness?: ReturnType<typeof leaseHarnessProfile>
  private readonly timingEnabled = process.env.ANTIGRAVITY_ACP_TIMING === "1"
  private readonly timingTurns = new Map<string, TimingTurn>()
  private readonly promptTimingIntents = new WeakMap<object, PromptTimingIntent>()

  constructor(private readonly options: AcpProcessOptions, child?: ChildProcessWithoutNullStreams) {
    if (!validCwd(options.cwd)) throw new AcpProtocolError()
    const args = ["acp", "--stdio"]
    if (process.env.ANTIGRAVITY_ACP_PROCESS_PER_SESSION === "1") args.push("--process-per-session")
    const binary = options.binaryPath ?? (child ? "agy" : resolveAgyBinary())
    this.binary = binary
    this.injected = child !== undefined
    // A generated profile is visible to the child even before the first RPC.
    this.sentPrivateParams = !!options.auxiliary || !!(options.harness && options.harnessContext) ||
      (!this.injected && ["gemini-api-key", "agent-platform"].includes(resolveAcpAuthMethod()))
    if (options.auxiliary) {
      if (options.harness || options.harnessContext || options.extraDirs?.length || options.dangerouslySkipPermissions) {
        throw new AcpProtocolError()
      }
      this.harness = leaseAuxiliaryProfile(options.cwd, options.auxiliaryContext)
      args.push("--agent", AUXILIARY_PROFILE_ID, "--add-dir", this.harness.directory)
    } else if (options.harness === true) {
      this.harness = leaseHarnessProfile(options.cwd, options.harnessContext)
      args.push("--agent", HARNESS_PROFILE_ID, "--add-dir", this.harness.directory)
    } else {
      if (options.dangerouslySkipPermissions) args.push("--dangerously-skip-permissions")
      for (const dir of options.extraDirs ?? []) {
        if (dir) args.push("--add-dir", dir)
      }
    }

    this.startup = options.startupBudget ?? new AcpStartupBudget()
    try {
      this.proc = child ?? (spawn(binary, args, buildAgySpawnOptions(options)) as ChildProcessWithoutNullStreams)
    } catch (err) {
      this.harness?.release()
      if (this.harness) throw new Error("Could not start the OpenCode harness.")
      throw err
    }

    this.proc.stdin.on("error", () => this.transportLost("stdin_error"))
    this.proc.stdin.on("close", () => this.transportLost("stdin_close"))
    this.proc.stdout.on("error", () => this.transportLost("stdout_error"))
    this.proc.stdout.on("end", () => this.transportLost("stdout_end"))
    this.proc.stdout.on("close", () => this.transportLost("stdout_close"))
    this.proc.stderr.on("error", () => {})

    this.proc.stdout.on("data", (chunk: Buffer) => this.readFrames(chunk))

    // Stderr is private, unstructured and potentially unbounded. Drain it
    // without retaining a second transcript or classifying model prose.
    this.proc.stderr.resume()

    this.proc.on("error", (err) => {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.close(new AgyNotFoundError(binary))
      } else if (!this.injected && this.proc.pid === undefined) {
        this.close(this.harness ? new Error("Could not start the OpenCode harness.") : err)
      } else {
        this.transportLost("process_exit")
      }
    })

    this.proc.on("exit", (code, signal) => this.drainExit(code, signal))
    this.proc.on("close", (code, signal) => this.finishExit(code, signal))
  }

  get isClosed(): boolean {
    return this.exited || !!this.closeError
  }

  private drainExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return
    this.harness?.release()
    // Node can deliver the last stdout reply after exit. Stop accepting writes
    // now, but give queued reads a turn even if inherited pipes never close.
    this.exited = true
    setImmediate(() => this.finishExit(code, signal))
  }

  private finishExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitNotified) return
    this.exited = true
    this.exitNotified = true
    if (!this.closeError) {
      this.close(new AcpTransportClosedError("process_exit"))
      this.destroyStreams()
    }
    queueMicrotask(() => this.options.onExit?.(code, signal, ""))
  }

  private transportLost(reason: AcpTransportClosedError["reason"]): void {
    if (this.isClosed) return
    // A failed spawn may have unusable pipes before Node delivers ENOENT.
    if (!this.injected && this.proc.pid === undefined) {
      this.close(new AgyNotFoundError(this.binary))
      return
    }
    if (this.hasExited) {
      this.drainExit(this.proc.exitCode, this.proc.signalCode)
      return
    }
    void this.retire(new AcpTransportClosedError(reason))
  }

  private get hasExited(): boolean {
    return this.exited || this.proc.exitCode !== null || this.proc.signalCode !== null
  }

  private signalProcess(sig: NodeJS.Signals): void {
    if (this.hasExited) return
    const pid = this.proc.pid
    if (this.injected) {
      try {
        this.proc.kill(sig)
      } catch {}
      return
    }
    if (pid === undefined || pid <= 1) return
    if (process.platform === "win32") {
      if (sig === "SIGKILL") {
        try {
          execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => {})
          return
        } catch {}
      }
      try {
        this.proc.kill(sig)
      } catch {}
      return
    }
    try {
      process.kill(-pid, sig)
    } catch {
      try {
        this.proc.kill(sig)
      } catch {}
    }
  }

  private destroyStreams(): void {
    try {
      this.proc.stdin.end?.()
    } catch {}
    for (const stream of [this.proc.stdin, this.proc.stdout, this.proc.stderr] as const) {
      try {
        ;(stream as unknown as { destroy?: () => void }).destroy?.()
      } catch {}
    }
  }

  private readFrames(chunk: Buffer): void {
    // LF cannot occur inside a UTF-8 code point. Decode only completed records,
    // and copy fragments so a short tail never pins a large input chunk.
    for (let start = 0; !this.closeError && start < chunk.length;) {
      const nl = chunk.indexOf(10, start)
      const end = nl < 0 ? chunk.length : nl
      const size = this.frameBytes + end - start
      let line: string
      if (nl >= 0 && !this.frameBytes) {
        line = chunk.toString("utf8", start, end)
      } else {
        if (size > this.frame.length) {
          const capacity = Math.max(size, 4096, this.frame.length * 2)
          const next = Buffer.allocUnsafe(capacity)
          this.frame.copy(next, 0, 0, this.frameBytes)
          this.frame = next
        }
        chunk.copy(this.frame, this.frameBytes, start, end)
        this.frameBytes = size
        if (nl < 0) return
        line = this.frame.toString("utf8", 0, size)
        this.frameBytes = 0
        if (this.frame.length > 64 * 1024) this.frame = Buffer.alloc(0)
      }
      start = nl + 1
      if (line.trim()) this.handleLine(line)
    }
  }

  private close(err: Error): void {
    if (this.closeError) return
    this.closeError = err
    this.harness?.release()
    // A complete final JSON reply or session/update may be missing only the newline.
    if (err instanceof AcpTransportClosedError && this.frameBytes) {
      try {
        this.handleLine(this.frame.toString("utf8", 0, this.frameBytes), true)
      } catch {}
    }
    this.frameBytes = 0
    this.frame = Buffer.alloc(0)
    this.interactions.clear()
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      this.pending.delete(id)
      entry.reject(err)
    }
    for (const entry of [...this.pendingWrites]) entry.reject(err)
  }

  private handleLine(line: string, final = false): void {
    let msg: any
    try {
      msg = JSON.parse(line)
    } catch {
      if (!final) this.options.onLog?.("warn", "Ignoring malformed ACP JSON line")
      return
    }
    if (!record(msg)) return

    // Requests in the opposite direction have their own ID space.
    if (typeof msg.method !== "string" || "result" in msg || "error" in msg) {
      if (!Number.isSafeInteger(msg.id)) return
      const entry = this.pending.get(msg.id)
      if (!entry) return
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener("abort", entry.onAbort)
        } catch {}
      }
      this.finishRequest(msg.id, entry)
      // A busy event loop may dispatch a late reply before the timer, even
      // a resume "not found" that would otherwise authorize a fresh session.
      if (entry.budget?.remainingMs() === 0) {
        entry.reject(startupTimeout(entry.method))
        return
      }
      const invalid = msg.jsonrpc !== "2.0" || "method" in msg || "params" in msg ||
        ("result" in msg) === ("error" in msg) ||
        ("error" in msg && (!record(msg.error) || !Number.isSafeInteger(msg.error.code) ||
          typeof msg.error.message !== "string"))
      const failure = invalid ? new AcpProtocolError() : !msg.error && this.validateReply(entry, msg.result)
      if (failure) {
        entry.reject(failure)
        if (entry.method === "initialize") void this.retire(failure)
      } else if (msg.error) {
        const { code, message, data } = msg.error
        if (entry.method === "session/close" && code === -32002) {
          // A missing session is already closed (ACP v1 session setup).
          entry.resolve({})
          return
        }
        const acpCode = !this.sentPrivateParams || [-32700, -32600, -32601, -32602, -32603, -32000, -32002].includes(code)
          ? code : undefined
        const details = { acpCode, acpData: breakerData(data, code) }
        if (entry.method === "authenticate" || code === -32000 || code === -32601) {
          const err = entry.method === "authenticate" || code === -32000
            ? new AcpProtocolError("auth") : new Error("Unsupported ACP method")
          entry.reject(Object.assign(err, details))
        } else {
          const summary = code === -32602 && entry.method === "session/prompt"
            ? "agy rejected the ACP prompt or its attachments: invalid parameters"
            : this.sentPrivateParams || entry.method === "session/resume"
            ? safeRpcMessage(code, message, details.acpData) : message
          const suffix = acpCode === undefined ? "" : ` (ACP code ${acpCode})`
          entry.reject(Object.assign(new Error(summary + suffix), details))
        }
      } else {
        if (Array.isArray(msg.result?.configOptions)) markConfigReceipt(msg.result.configOptions)
        entry.resolve(msg.result)
      }
      return
    }

    if (msg.jsonrpc !== "2.0" || !nonblank(msg.method)) return
    if ("id" in msg) {
      if (!final && (typeof msg.id === "string" || Number.isSafeInteger(msg.id))) {
        void this.handleServerRequest(msg.id, msg.method, msg.params)
      }
      return
    }

    if (msg.method === "session/update" && record(msg.params) && nonblank(msg.params.sessionId) &&
        record(msg.params.update) && nonblank(msg.params.update.sessionUpdate)) {
      const sid = msg.params.sessionId
      const update = msg.params.update as AcpSessionUpdate
      if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
        markConfigReceipt(update.configOptions)
      }
      if (this.timingEnabled) this.recordFirstUpdate(sid, update)
      this.options.onUpdate?.(sid, update)
    }
  }

  // Validate before settling the original promise, including synchronous replies and EOF.
  private validateReply(entry: PendingRpc, result: any): AcpProtocolError | undefined {
    if (entry.method === "initialize") {
      if (!record(result) || result.protocolVersion !== 1) return new AcpProtocolError("version")
      const caps = result.agentCapabilities
      if (caps != null && !record(caps)) return new AcpProtocolError()
      const methods = result.authMethods
      if (methods != null && (!Array.isArray(methods) ||
          !methods.every((method) => record(method) && nonblank(method.id)))) return new AcpProtocolError("authMethod")
      // Terminal methods require a separate interactive invocation, not authenticate.
      this.authMethodIds = methods == null ? undefined : new Set(methods
        .filter((method: { type?: string }) => method.type !== "terminal")
        .map((method: { id: string }) => method.id))
      this.capabilities = {
        http: caps?.mcpCapabilities?.http === true,
        images: caps?.promptCapabilities?.image === true,
        resume: record(caps?.sessionCapabilities?.resume),
        close: record(caps?.sessionCapabilities?.close),
        fork: record(caps?.sessionCapabilities?.fork),
      }
    } else if (entry.method === "authenticate") {
      if (!record(result)) return new AcpProtocolError("auth")
    } else if (entry.method.startsWith("session/")) {
      if (!record(result)) return new AcpProtocolError()
      if (entry.method === "session/new" || entry.method === "session/fork") {
        if (!nonblank(result.sessionId) || result.sessionId === entry.sessionId) return new AcpProtocolError()
      } else if ("sessionId" in result && result.sessionId !== entry.sessionId) return new AcpProtocolError()
      if (entry.method === "session/prompt" &&
          (!["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"].includes(result.stopReason) ||
            (result.usage != null && !record(result.usage)))) return new AcpProtocolError()
    }
  }

  private reportTiming(phase: AcpTimingPhase, startedAt: number): void {
    try {
      const ms = Math.max(0, Math.round(monotonicNow() - startedAt)) || 0
      process.stderr.write(`[acp-timing] ${phase}=${ms}ms\n`)
    } catch {}
  }

  private observe<T>(pending: Promise<T>, done: () => void): Promise<T> {
    if (!this.timingEnabled) return pending
    const safe = () => {
      try { done() } catch {}
    }
    pending.then(safe, safe)
    return pending
  }

  private activateTimingTurn(payload: unknown): void {
    if (typeof payload !== "object" || payload === null) return
    const msg = payload as { id?: unknown; method?: unknown; params?: unknown }
    if (msg.method !== "session/prompt" || typeof msg.id !== "number") return
    const params = msg.params
    if (typeof params !== "object" || params === null) return
    const intent = this.promptTimingIntents.get(params)
    if (!intent) return
    intent.id = msg.id
    this.promptTimingIntents.delete(params)
    if (!this.pending.has(msg.id)) return
    let turn = this.timingTurns.get(intent.sessionId)
    if (turn) {
      for (const tracked of [...turn.ids]) if (!this.pending.has(tracked)) turn.ids.delete(tracked)
      if (turn.ids.size === 0) turn = undefined
    }
    if (!turn) {
      turn = { startedAt: monotonicNow(), emitted: false, ids: new Set<number>() }
      this.timingTurns.set(intent.sessionId, turn)
    }
    turn.ids.add(msg.id)
  }

  private trackTimedPrompt(
    params: object,
    intent: PromptTimingIntent,
    pending: Promise<AcpPromptResult>,
  ): Promise<AcpPromptResult> {
    if (this.promptTimingIntents.delete(params)) return pending
    const id = intent.id
    if (id === undefined) return pending
    const sessionId = intent.sessionId
    if (!this.pending.has(id)) {
      const turn = this.timingTurns.get(sessionId)
      if (turn && turn.ids.delete(id) && turn.ids.size === 0 && this.timingTurns.get(sessionId) === turn) {
        this.timingTurns.delete(sessionId)
      }
      return pending
    }
    const entry = this.timingTurns.get(sessionId)
    if (!entry?.ids.has(id)) return pending
    return this.observe(pending, () => {
      entry.ids.delete(id)
      if (entry.ids.size === 0 && this.timingTurns.get(sessionId) === entry) {
        this.timingTurns.delete(sessionId)
      }
    })
  }

  private recordFirstUpdate(sessionId: string, update: AcpSessionUpdate): void {
    const turn = this.timingTurns.get(sessionId)
    if (!turn || turn.emitted || !isMeaningfulFirstResponseUpdate(update)) return
    let live = false
    for (const id of [...turn.ids]) {
      if (this.pending.has(id)) live = true
      else turn.ids.delete(id)
    }
    if (!live) {
      if (this.timingTurns.get(sessionId) === turn) this.timingTurns.delete(sessionId)
      return
    }
    turn.emitted = true
    this.reportTiming("first_update", turn.startedAt)
  }

  private livePrompt(sessionId: string): boolean {
    for (const rpc of this.pending.values()) {
      if (rpc.method === "session/prompt" && rpc.sessionId === sessionId && !rpc.cancelled) return true
    }
    return false
  }

  private finishRequest(id: number, entry: PendingRpc): void {
    this.pending.delete(id)
    // An AGY steering prompt can finish while the original prompt is still live.
    if (entry.method === "session/prompt" && entry.sessionId && !this.livePrompt(entry.sessionId)) {
      this.cancelInteractions(entry.sessionId)
    }
  }

  private cancelInteractions(sessionId: string): void {
    for (const item of this.interactions.values()) if (item.sessionId === sessionId) item.cancel()
  }

  private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
    if (this.interactions.has(id)) return
    const envelope = { jsonrpc: "2.0", id }
    const permission = method === "session/request_permission"
    if (!permission && method !== "elicitation/create") {
      this.write({ ...envelope, error: { code: -32601, message: "Method not found" } })
      return
    }
    if (!permission && !validForm(params)) {
      this.write({ ...envelope, error: { code: -32602, message: "Invalid params" } })
      return
    }
    const sessionId = params?.sessionId
    const cancelled = permission ? { outcome: { outcome: "cancelled" } } : { action: "cancel" }
    if (!nonblank(sessionId) || !this.livePrompt(sessionId)) {
      this.write({ ...envelope, result: cancelled })
      return
    }
    // Use object identity so a late handler cannot answer a subsequently reused ID.
    const finish = (result: unknown) => {
      if (this.interactions.get(id) !== item) return
      this.interactions.delete(id)
      this.write({ ...envelope, result })
    }
    const item = { sessionId, cancel: () => finish(cancelled) }
    this.interactions.set(id, item)
    try {
      if (permission) {
        const ids = oneShotPermissionIds(params)
        if (!ids && this.harness) {
          // Tombstone the observed call even when transport must deny it.
          const toolCallId = params.toolCall?.toolCallId
          await this.options.onPermissionRequest?.({
            sessionId, toolCall: nonblank(toolCallId) ? { toolCallId } : {}, options: [],
          })
          return
        }
        const choice = ids && await this.options.onPermissionRequest?.(params)
        if (!this.options.auxiliary && choice?.outcome === "selected" && ids?.has(choice.optionId)) {
          finish({ outcome: { outcome: "selected", optionId: choice.optionId } })
        }
      } else {
        const answer = this.options.onElicitation ? await this.options.onElicitation(params) : { action: "decline" as const }
        if (answer?.action === "decline") finish({ action: "decline" })
        if (!this.options.auxiliary && answer?.action === "accept" && validFormContent(params.requestedSchema, answer.content)) {
          finish({ action: "accept", content: answer.content })
        }
      }
    } catch {
      this.options.onLog?.("warn", "ACP interaction failed; cancelling")
    } finally {
      item.cancel()
    }
  }

  private write(payload: unknown, writeState?: PendingWrite): boolean {
    // On transport loss, close() rejects pending writes and RPCs with one
    // error after draining any final reply, even if stdin fails during exit.
    if (this.isClosed) return false
    if (this.hasExited || !this.proc.stdin.writable || this.proc.stdin.destroyed) {
      this.transportLost("stdin_write")
      return false
    }
    let line: string
    try {
      line = `${JSON.stringify(payload)}\n`
    } catch {
      return false
    }
    if (this.harness && record(payload) &&
        ["session/new", "session/resume", "session/prompt"].includes(payload.method)) {
      try {
        this.harness.verify()
      } catch (err) {
        void this.retire(err as Error)
        return false
      }
    }
    try {
      if (this.timingEnabled) this.activateTimingTurn(payload)
    } catch {}
    try {
      // A false return is backpressure, not failure. The callback can fail
      // asynchronously without a corresponding stream error.
      this.proc.stdin.write(line, (err) => {
        if (err) this.transportLost("stdin_write")
        else writeState?.resolve()
      })
      return !this.isClosed
    } catch {
      this.transportLost("stdin_write")
      return false
    }
  }

  request<T = any>(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
    onWrite?: (written: Promise<void>) => void,
    budget?: AcpStartupBudget,
  ): Promise<T> {
    if (this.isClosed) {
      return rejectBeforeWrite(this.closeError ?? new AcpTransportClosedError("process_exit"), onWrite)
    }
    if (signal?.aborted) {
      const err = (signal.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`)
      return rejectBeforeWrite(err, onWrite)
    }
    const sessionId = record(params) ? params.sessionId : undefined
    if (method === "session/prompt" || (record(params) && (
      (method === "authenticate" && (params._meta != null ||
        params.methodId === "gemini-api-key" || params.methodId === "agent-platform")) ||
      (Array.isArray(params.mcpServers) && params.mcpServers.some((server) => server?.headers?.length))
    ))) {
      this.sentPrivateParams = true
    }
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let writeState: PendingWrite | undefined
      let abortErr: Error | undefined
      const abortError = () => {
        abortErr ??= (signal?.reason as Error | undefined) ?? new Error(`ACP request ${method} aborted`)
        return abortErr
      }
      const onAbort = () => {
        if (this.pending.has(id)) {
          if (timer) clearTimeout(timer)
          this.finishRequest(id, entry)
          try {
            signal?.removeEventListener("abort", onAbort)
          } catch {}
          reject(abortError())
        }
      }
      const cleanup = () => {
        if (timer) clearTimeout(timer)
        if (signal && onAbort) {
          try {
            signal.removeEventListener("abort", onAbort)
          } catch {}
        }
      }
      timer =
        timeoutMs && timeoutMs > 0
          ? setTimeout(() => {
              this.finishRequest(id, entry)
              try {
                signal?.removeEventListener("abort", onAbort)
              } catch {}
              const err = new Error(`ACP request ${method} timed out after ${timeoutMs}ms`)
              ;(err as any).acpTimeout = true
              writeState?.reject(err)
              reject(err)
            }, timeoutMs)
          : undefined
      const entry = { method, sessionId, resolve, reject, timer, signal, onAbort, budget }
      this.pending.set(id, entry)
      if (signal) {
        try {
          signal.addEventListener("abort", onAbort, { once: true })
        } catch {}
      }
      if (onWrite) {
        writeState = new PendingWrite(this.pendingWrites, signal, abortError, timeoutMs, method)
        try {
          onWrite(writeState.promise)
        } catch {}
        // A synchronous observer may abort or dispose; don't send a lost request.
        if (!this.pending.has(id) || writeState.settled) return
      }
      const ok = this.write({ jsonrpc: "2.0", id, method, params }, writeState)
      if (!ok && !this.isClosed && this.pending.delete(id)) {
        cleanup()
        const err = new Error(`Cannot serialize ACP request ${method}`)
        writeState?.reject(err)
        reject(err)
      }
    })
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params })
  }

  /** Warm sessions can sit idle indefinitely before their first prompt. */
  finishStartup(): void {
    this.startup = undefined
  }

  private setupRequest<T = any>(method: string, params: unknown, safetyMs = DEFAULT_STARTUP_MS): Promise<T> {
    const budget = this.startup
    if (!budget || this.isClosed) return this.request<T>(method, params, safetyMs)
    const remaining = budget.remainingMs()
    // Never pass zero (unlimited), or wrap the original RPC promise: its
    // reactions must run before onExit when a child replies then exits.
    if (!remaining) return Promise.reject(startupTimeout(method))
    return this.request<T>(method, params, remaining, undefined, undefined, budget)
  }

  initialize(): Promise<any> {
    const startedAt = this.timingEnabled ? monotonicNow() : 0
    const pending = this.setupRequest(
      "initialize",
      {
        protocolVersion: 1,
        // Form elicitation makes agy send `ask_question` as `elicitation/create`,
        // which supports multiple questions, multi-select and typed answers.
        clientCapabilities: this.options.auxiliary ? {} : { elicitation: { form: {} } },
        clientInfo: { name: "acp-bridge", version: "0.2.2" },
      },
    )
    return this.observe(pending, () => this.reportTiming("initialize", startedAt))
  }

  private sessionPayload(cwd: string, servers?: readonly AcpMcpServerHttp[]) {
    if (this.options.auxiliary) {
      if (cwd !== this.options.cwd || servers?.length) return
      return { cwd, mcpServers: [] }
    }
    if (!this.harness) return { cwd, mcpServers: servers ? [...servers] : [] }
    if (cwd !== this.options.cwd || !Array.isArray(servers) || servers.length !== 1) return
    const server = servers[0]
    if (server?.name !== "oc" || server.type !== "http") return
    // The bridge supplies the full relay URL; transport checks only its loopback shape.
    const url = server.url
    if (!nonblank(url) || !/^http:\/\/127\.0\.0\.1:\d+\/mcp\/[^/?#\s\\]+$/.test(url) || !URL.canParse(url)) return
    return {
      cwd,
      mcpServers: [{ name: "oc", type: "http", url, headers: server.headers }],
      _meta: { antigravity: { eagerMcpServers: ["oc"] } },
    }
  }

  newSession(params: {
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
  }): Promise<any> {
    if (!this.capabilities || !validCwd(params?.cwd)) return Promise.reject(new AcpProtocolError())
    if (params.mcpServers?.length && !this.supportsHttpMcp) return Promise.reject(new AcpProtocolError("http"))
    const payload = this.sessionPayload(params.cwd, params.mcpServers)
    if (!payload) return Promise.reject(new AcpProtocolError())
    const startedAt = this.timingEnabled ? monotonicNow() : 0
    const pending = this.setupRequest("session/new", payload)
    return this.observe(pending, () => this.reportTiming("session/new", startedAt))
  }

  /** The fork reply is the new active session. Attach oc on that RPC, not
   * by closing and loading the branch a second time to inspect its text. */
  async forkSession(source: string, cwd: string, servers: readonly AcpMcpServerHttp[], messageId: string, signal?: AbortSignal) {
    const session = this.sessionPayload(cwd, servers)
    if (!session || !this.supportsFork || !messageId || this.forking) return
    const fork = () => this.request<{ sessionId: string }>("session/fork", {
      ...session, sessionId: source,
      _meta: { ...session._meta, jetbrains: { air: { fork: { messageId } } } },
    }, undefined, signal)
    this.forking = true
    try { return await (this.startup ? this.startup.duringFork(fork) : fork()) }
    finally { this.forking = false }
  }

  resumeSession(params: {
    readonly sessionId: string
    readonly cwd: string
    readonly mcpServers?: readonly AcpMcpServerHttp[]
  }): Promise<any> {
    if (this.options.auxiliary || !this.supportsResume) return Promise.reject(new AcpProtocolError("resume"))
    if (!validCwd(params?.cwd) || !nonblank(params.sessionId)) return Promise.reject(new AcpProtocolError())
    if (params.mcpServers?.length && !this.supportsHttpMcp) return Promise.reject(new AcpProtocolError("http"))
    const session = this.sessionPayload(params.cwd, params.mcpServers)
    if (!session) return Promise.reject(new AcpProtocolError())
    const payload = { sessionId: params.sessionId, ...session }
    const startedAt = this.timingEnabled ? monotonicNow() : 0
    const pending = this.setupRequest("session/resume", payload)
    return this.observe(pending, () => this.reportTiming("session/resume", startedAt))
  }

  setModel(sessionId: string, modelId: string): Promise<any> {
    if (!nonblank(sessionId)) return Promise.reject(new AcpProtocolError())
    return this.setupRequest("session/set_model", { sessionId, modelId })
  }

  setMode(sessionId: string, modeId: string): Promise<any> {
    if (!nonblank(sessionId)) return Promise.reject(new AcpProtocolError())
    return this.setupRequest("session/set_mode", { sessionId, modeId })
  }

  setConfigOption(sessionId: string, configId: string, value: string): Promise<any> {
    if (!nonblank(sessionId)) return Promise.reject(new AcpProtocolError())
    return this.setupRequest("session/set_config_option", { sessionId, configId, value })
  }

  /**
   * Explicit ACP authentication against the local `agy acp` server.
   * Uses the official `authenticate` method with `{ methodId }`:
   * explicit `ANTIGRAVITY_ACP_AUTH_METHOD` wins, else `GEMINI_API_KEY`
   * selects `gemini-api-key`, else thin consumer default `oauth-personal`.
   * Never infer success from agent error text.
   */
  async authenticate(params?: AcpAuthenticateParams): Promise<any | undefined> {
    const methodId = params?.methodId ?? resolveAcpAuthMethod()
    if (!KNOWN_AUTH_METHODS.includes(methodId) || (this.authMethodIds && !this.authMethodIds.has(methodId)) ||
        (params?.apiKey && methodId !== "gemini-api-key")) {
      throw new AcpProtocolError("authMethod")
    }
    if (
      methodId === "gemini-api-key" &&
      !process.env.GEMINI_API_KEY?.trim() &&
      !params?.apiKey?.trim()
    ) {
      throw new Error(
        'ACP auth method "gemini-api-key" requires GEMINI_API_KEY to be set (or pass apiKey). Set GEMINI_API_KEY or choose another method via ANTIGRAVITY_ACP_AUTH_METHOD (oauth-personal | oauth-business | gemini-api-key | agent-platform).',
      )
    }
    const payload: any = { methodId }
    if (params?.apiKey) {
      payload._meta = { apiKey: params.apiKey }
    }
    const startedAt = this.timingEnabled ? monotonicNow() : 0
    const pending = this.setupRequest("authenticate", payload)
    return this.observe(pending, () => this.reportTiming("authenticate", startedAt))
  }

  prompt(
    sessionId: string,
    prompt: readonly AcpContentBlock[],
    options?: {
      readonly signal?: AbortSignal
      readonly timeoutMs?: number
      readonly onWrite?: (written: Promise<void>) => void
    },
  ): Promise<AcpPromptResult> {
    const onWrite = options?.onWrite
    if (!nonblank(sessionId) || !Array.isArray(prompt)) return rejectBeforeWrite(new AcpProtocolError(), onWrite)
    if (!this.supportsImages && prompt.some((block) => block?.type === "image")) {
      return rejectBeforeWrite(new AcpProtocolError("image"), onWrite)
    }
    this.finishStartup()
    const params = { sessionId, prompt }
    const intent: PromptTimingIntent | undefined = this.timingEnabled ? { sessionId } : undefined
    if (intent) this.promptTimingIntents.set(params, intent)
    let pending: Promise<AcpPromptResult>
    try {
      const timeoutMs = options?.timeoutMs ?? 0
      const signal = options?.signal
      pending = onWrite
        ? this.request<AcpPromptResult>("session/prompt", params, timeoutMs, signal, onWrite)
        : this.request<AcpPromptResult>("session/prompt", params, timeoutMs, signal)
    } catch (err) {
      if (intent) this.promptTimingIntents.delete(params)
      throw err
    }
    if (!intent) return pending
    return this.trackTimedPrompt(params, intent, pending)
  }

  notifyCancel(sessionId: string): void {
    this.sendCancel(sessionId)
  }

  cancel(sessionId: string): Promise<boolean> {
    return Promise.resolve(this.sendCancel(sessionId))
  }

  private sendCancel(sessionId: string): boolean {
    if (!nonblank(sessionId)) return false
    for (const rpc of this.pending.values()) {
      if (rpc.method === "session/prompt" && rpc.sessionId === sessionId) rpc.cancelled = true
    }
    this.cancelInteractions(sessionId)
    return this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } })
  }

  killImmediate(): void {
    void this.retire(new Error("AcpProcess halted immediately"))
  }

  closeSession(sessionId: string): Promise<any> {
    if (!this.supportsClose) return Promise.resolve(undefined)
    if (!nonblank(sessionId)) return Promise.reject(new AcpProtocolError())
    return this.request("session/close", { sessionId }, 5_000)
  }

  dispose(): Promise<void> {
    return this.retire(new Error("AcpProcess disposed"), true)
  }

  private async retire(err: Error, graceful = false): Promise<void> {
    if (this.isClosed) return
    this.close(err)
    if (this.hasExited) {
      this.destroyStreams()
      return
    }
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.proc.off("exit", done)
        this.proc.off("close", done)
        this.destroyStreams()
        resolve()
      }
      const timer = setTimeout(() => {
        this.signalProcess("SIGKILL")
        done()
      }, 1_000)
      timer.unref?.()
      this.proc.once("exit", done)
      this.proc.once("close", done)
      if (graceful) {
        try {
          this.proc.stdin.end()
        } catch {}
      }
      this.signalProcess("SIGTERM")
    })
  }
}

export async function discoverAcpModels(
  cwd: string,
  options?: { readonly binaryPath?: string },
): Promise<readonly AcpDiscoveredModel[]> {
  const proc = new AcpProcess({ cwd, binaryPath: options?.binaryPath, startupBudget: new AcpStartupBudget(30_000) })
  try {
    await proc.initialize()
    const sess = await proc.newSession({ cwd, mcpServers: [] })
    // An empty answer must not become FALLBACK_MODELS, which would replace a valid cached catalog.
    const catalog = hasLiveModelCatalog(sess) ? buildModelCatalog(sess) : []
    if (sess?.sessionId) {
      // Discovery owns this disposable process; optional cleanup cannot invalidate its catalog.
      await proc.closeSession(sess.sessionId).catch(() => undefined)
    }
    return catalog
  } finally {
    await proc.dispose()
  }
}
