import {
  For,
  Show,
  createEffect,
  createSignal,
  createUniqueId,
  onCleanup,
  untrack,
  type Accessor,
  type Setter,
} from "solid-js"
import {
  Command,
  ComposerPill,
  Plugin,
  Style,
  type ComposerPillMenuProps,
  type ComposerPillTone,
  type ComposerPillView,
} from "@opencode/plugin/gui"
import { AcpRpc, type AcpMode, type AcpSessionState } from "./rpc.js"

const ACP_PROVIDER_ID = "antigravity-acp"
const CHECK_DELAYS_MS = [1000, 3000, 6000, 10_000, 20_000, 40_000, 60_000]
const RESET_DETAIL = "The next prompt starts a fresh native ACP session with up to 16k characters of recent text and current supported attachments. OpenCode history stays intact. Reattach old media and recreate tool results as needed."
const RESET_HELP = `Use /agy-reset after the turn finishes, or stop it first. ${RESET_DETAIL}`

function activity(state?: AcpSessionState) {
  if (state?.phase === "preparing") return "Preparing"
  if (state?.phase === "waiting") {
    if (state.waitMs == null) return "Waiting"
    return `${state.waitMs >= 20_000 ? "Slow start" : "Waiting"} · ${Math.floor(state.waitMs / 1000)}s+`
  }
  if (state?.phase === "started" || state?.busy) return "Running"
  if (state?.starting) return "Starting…"
}

const MODE_LABELS: Record<AcpMode, string> = {
  auto: "Auto",
  "accept-edits": "Accept edits",
  default: "Ask",
  plan: "Plan",
}

const MODE_OPTIONS: ReadonlyArray<{
  readonly id: AcpMode
  readonly label: string
  readonly detail: string
}> = [
  { id: "auto", label: "Auto", detail: "AGY may still ask for permission in Auto mode." },
  {
    id: "accept-edits",
    label: "Accept edits",
    detail: "Approves file edits; prompts before shell commands.",
  },
  { id: "default", label: "Ask", detail: "Prompts before file edits and shell commands." },
  { id: "plan", label: "Plan", detail: "Creates a plan before executing changes." },
]

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

const css = `
.agy-pop {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 2px 4px 4px;
  box-sizing: border-box;
  color: var(--v2-text-text-base, #fafafa);
  font-family: var(--v2-font-family-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.04px;
  font-variant-numeric: tabular-nums;
}

.agy-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-status-main {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.agy-dot {
  width: 7px;
  height: 7px;
  flex-shrink: 0;
  border-radius: 999px;
  background: var(--v2-text-text-faint, #777777);
}
.agy-dot[data-state="connected"] { background: var(--v2-state-fg-success, #4ade80); }
.agy-dot[data-state="busy"] {
  background: var(--v2-state-fg-info, #60a5fa);
  animation: agy-pulse 1.5s ease-in-out infinite;
}
.agy-dot[data-state="cooldown"] { background: var(--v2-state-fg-warning, #f59e0b); }
.agy-dot[data-state="error"] { background: var(--v2-state-fg-danger, #f87171); }

@keyframes agy-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.42; }
}
:root[data-motion="reduce"] .agy-dot[data-state="busy"] { animation: none; }
@media (prefers-reduced-motion: reduce) {
  .agy-dot[data-state="busy"] { animation: none; }
}

.agy-status-text {
  font-size: 12.5px;
  font-weight: 530;
  color: var(--v2-text-text-base, #fafafa);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agy-meta-chips {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.agy-chip {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  border-radius: 5px;
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-muted, #aeaeae);
  font-size: 11px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
}

.agy-alert {
  display: flex;
  align-items: flex-start;
  gap: 7px;
  padding: 7px 9px;
  border-radius: 7px;
  font-size: 12px;
  line-height: 16px;
  word-break: break-word;
  border: 0.5px solid var(--v2-state-border-danger, rgba(248, 113, 113, 0.3));
  background: var(--v2-state-bg-danger, rgba(127, 29, 29, 0.35));
  color: var(--v2-state-fg-danger, #fca5a5);
}
.agy-alert[data-tone="warning"] {
  border-color: var(--v2-state-border-warning, rgba(245, 158, 11, 0.35));
  background: var(--v2-state-bg-warning, rgba(120, 53, 15, 0.35));
  color: var(--v2-state-fg-warning, #fcd34d);
}
.agy-alert-icon {
  flex-shrink: 0;
  margin-top: 1px;
}
.agy-alert-body {
  min-width: 0;
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.agy-sec {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.agy-sec-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.agy-sec-title {
  font-size: 11px;
  font-weight: 530;
  line-height: 15px;
  color: var(--v2-text-text-faint, #888888);
  user-select: none;
}

.agy-sec-badge {
  font-size: 11px;
  font-weight: 500;
  line-height: 15px;
  color: var(--v2-text-text-muted, #aeaeae);
}

.agy-mode-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
}

.agy-seg-btn {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-block-size: 30px;
  padding: 5px 9px;
  border-radius: 6px;
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
  background: var(--v2-background-bg-base, #161616);
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 480;
  line-height: 16px;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease, border-color 100ms ease, color 100ms ease;
}
.agy-seg-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-seg-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  border-color: var(--v2-border-border-strong, rgba(255, 255, 255, 0.2));
  color: var(--v2-text-text-base, #fafafa);
  font-weight: 540;
}
.agy-seg-btn[aria-pressed="true"] .agy-check-icon {
  color: var(--v2-state-fg-success, #4ade80);
}
.agy-seg-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-seg-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-bridge-seg {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 3px;
  padding: 3px;
  border-radius: 7px;
  background: var(--v2-background-bg-base, #161616);
  border: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-bridge-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  min-block-size: 28px;
  padding: 4px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--v2-text-text-muted, #aeaeae);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  line-height: 16px;
  white-space: nowrap;
  cursor: pointer;
  transition: background-color 100ms ease, color 100ms ease;
}
.agy-bridge-btn:hover:not(:disabled, [aria-pressed="true"]) {
  background: var(--v2-overlay-simple-overlay-hover, rgba(255, 255, 255, 0.06));
  color: var(--v2-text-text-base, #fafafa);
}
.agy-bridge-btn[aria-pressed="true"] {
  background: var(--v2-background-bg-layer-02, #2e2e2e);
  color: var(--v2-text-text-base, #fafafa);
  box-shadow: var(--v2-elevation-elements, inset 0 0 0 0.5px rgba(255, 255, 255, 0.14));
  font-weight: 540;
}
.agy-bridge-btn:focus-visible {
  outline: 2px solid var(--v2-border-border-focus, #3b82f6);
  outline-offset: 1px;
}
.agy-bridge-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.agy-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 15px;
  color: var(--v2-text-text-muted, #9a9a9a);
}

.agy-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
  padding-top: 8px;
  border-top: 0.5px solid var(--v2-border-border-muted, rgba(255, 255, 255, 0.08));
}

.agy-action-btn {
  width: 100%;
  min-width: 0;
  justify-content: center;
}
`

interface RpcCallOptions {
  readonly location?: { readonly directory: string }
  readonly signal?: AbortSignal
}

interface AcpRpcClient {
  events?: {
    on(name: "stateChanged", handler: (event: {
      location?: { directory?: string }
      data?: { sessionID?: string }
    }) => void): () => void
  }
  getState(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  setMode(
    input: { readonly sessionID: string; readonly mode: AcpMode },
    options?: RpcCallOptions,
  ): Promise<AcpSessionState>
  setCodeMode(
    input: {
      readonly sessionID: string
      readonly codeModeEnabled: boolean
    },
    options?: RpcCallOptions,
  ): Promise<AcpSessionState>
  resetSession(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  warmSession(input: { readonly sessionID?: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  reloadModels(
    input: Record<string, never>,
    options?: RpcCallOptions,
  ): Promise<{ readonly modelCount: number }>
}

export default Plugin.define({
  setup(ctx) {
    ctx.add(Style, css)

    const getRpc = () => ctx.client.rpc(AcpRpc) as unknown as AcpRpcClient
    const signals = new Map<string, [Accessor<AcpSessionState | undefined>, Setter<AcpSessionState | undefined>]>()
    interface Watch {
      directory: string
      client: typeof ctx.client
      running: boolean
      refs: number
      dirty: boolean
      reading: boolean
      attempt: number
      thresholdChecked: boolean
      lastRead: number
      controller: AbortController
      timer?: ReturnType<typeof setTimeout>
      off?: () => void
    }
    const watches = new Map<string, Watch>()
    // Per-session request ordering: every state-changing RPC captures a
    // generation at issue time; only the newest generation may install state.
    // A late response cannot overwrite a newer change or a reconnected visit.
    const requestGen = new Map<string, number>()
    const appliedGen = new Map<string, number>()

    const nextGen = (sessionID: string): number => {
      const g = (requestGen.get(sessionID) ?? 0) + 1
      requestGen.set(sessionID, g)
      return g
    }

    const getSessionSignal = (sessionID: string) => {
      let entry = signals.get(sessionID)
      if (!entry) {
        entry = createSignal<AcpSessionState | undefined>(undefined)
        signals.set(sessionID, entry)
      }
      return entry
    }

    const buildOpts = (directory?: string): RpcCallOptions => ({
      ...(directory ? { location: { directory } } : {}),
      signal: ctx.signal,
    })

    const updateSessionState = (sessionID: string, next: AcpSessionState, gen: number) => {
      const watch = watches.get(sessionID)
      if (!watch || ctx.signal.aborted || next.sessionID !== sessionID || gen < (appliedGen.get(sessionID) ?? 0)) return
      appliedGen.set(sessionID, gen)
      const [, setState] = getSessionSignal(sessionID)
      setState(next)
    }

    // At most one snapshot in flight and one trailing read for invalidations
    // received during it. No periodic requests for an idle, connected session.
    const fetchState = (sessionID: string, directory?: string) => {
      const watch = watches.get(sessionID)
      if (!watch || watch.directory !== directory || ctx.signal.aborted || watch.dirty) return
      watch.attempt = 0
      watch.thresholdChecked = false
      watch.dirty = true
      clearTimeout(watch.timer)
      if (!watch.reading) queueMicrotask(() => read(sessionID, watch))
    }

    const read = async (sessionID: string, watch: Watch) => {
      if (watches.get(sessionID) !== watch || ctx.signal.aborted) return
      watch.dirty = false
      watch.reading = true
      watch.timer = undefined
      watch.lastRead = performance.now()
      const gen = nextGen(sessionID)
      try {
        const next = await getRpc().getState({ sessionID }, {
          location: { directory: watch.directory },
          signal: watch.controller.signal,
        })
        if (!watch.dirty && watches.get(sessionID) === watch) updateSessionState(sessionID, next, gen)
      } catch {
        if (watches.get(sessionID) === watch && gen >= (appliedGen.get(sessionID) ?? 0)) {
          getSessionSignal(sessionID)[1](undefined)
        }
      } finally {
        watch.reading = false
        if (watches.get(sessionID) !== watch || ctx.signal.aborted) return
        const state = untrack(getSessionSignal(sessionID)[0])
        if (watch.dirty) watch.timer = setTimeout(() => read(sessionID, watch), 100)
        else if ((!state || watch.running || activity(state)) && watch.attempt < CHECK_DELAYS_MS.length) {
          // A missed event gets a finite recovery window. The threshold check
          // uses one of those reads; only a server snapshot can confirm a slow start.
          let delay = CHECK_DELAYS_MS[watch.attempt++]
          if (!watch.thresholdChecked && state?.phase === "waiting" && state.waitMs != null && state.waitMs < 20_000) {
            const remaining = 20_000 - state.waitMs
            if (remaining <= delay) {
              delay = Math.max(250, remaining)
              watch.thresholdChecked = true
            }
          }
          watch.timer = setTimeout(() => read(sessionID, watch), delay)
        }
      }
    }

    function release(sessionID: string, watch: Watch) {
      if (watches.get(sessionID) !== watch) return
      watches.delete(sessionID)
      watch.controller.abort()
      clearTimeout(watch.timer)
      watch.off?.()
      appliedGen.set(sessionID, nextGen(sessionID))
      getSessionSignal(sessionID)[1](undefined)
    }

    function observe(session: ComposerPillMenuProps["session"]) {
      const { id: sessionID, directory } = session
      const client = ctx.client
      const status = session.server?.data?.session?.status?.(sessionID)
      const running = status === "running"
      let watch = watches.get(sessionID)
      if (!watch || watch.directory !== directory || watch.client !== client) {
        if (watch) release(sessionID, watch)
        watch = {
          directory, client, running, refs: 0, reading: false, dirty: false,
          attempt: 0, thresholdChecked: false, lastRead: performance.now(), controller: new AbortController(),
        }
        watches.set(sessionID, watch)
        const rpc = getRpc()
        const refresh = () => {
          if (watches.get(sessionID) === watch) fetchState(sessionID, directory)
        }
        try {
          watch.off = rpc.events?.on?.("stateChanged", (event) => {
            if (event?.location?.directory === directory && event.data?.sessionID === sessionID) refresh()
          })
        } catch {
          // Older clients still refresh on host execution edges and menu open.
        }
        void rpc.warmSession({ sessionID }, { location: { directory }, signal: watch.controller.signal })
          .then(refresh, refresh)
        refresh()
      } else if (watch.running !== running) {
        watch.running = running
        fetchState(sessionID, directory)
      } else if (!status && !watch.off && !watch.reading && !watch.timer &&
          watch.attempt < CHECK_DELAYS_MS.length && performance.now() - watch.lastRead >= 2000) {
        // A later show() can refresh old hosts, but never restart exhausted checks.
        fetchState(sessionID, directory)
      }
      // Solid cleans up before rerunning show(). A synchronous rerender
      // retains the subscription without another RPC.
      const current = watch
      current.refs++
      onCleanup(() => {
        current.refs--
        queueMicrotask(() => {
          if (!current.refs) release(sessionID, current)
        })
      })
    }

    function AcpControlsPopover(input: ComposerPillMenuProps) {
      const uid = createUniqueId()
      const [modeSaving, setModeSaving] = createSignal<AcpMode | null>(null)
      const [codeModeSaving, setCodeModeSaving] = createSignal(false)
      const [reloading, setReloading] = createSignal(false)
      const [actionError, setActionError] = createSignal<string | null>(null)
      const [now, setNow] = createSignal(Date.now())

      const sessionID = () => input.session.id
      const directory = () => input.session.directory
      const state = () => getSessionSignal(sessionID())[0]()
      const modeChangeDisabled = () =>
        !state() || !!activity(state()) || modeSaving() !== null || codeModeSaving() ||
        input.session.server?.data?.session?.status?.(sessionID()) === "running"

      // Refresh live status each time the popover opens or navigates to another session
      createEffect(() => {
        const sid = sessionID()
        const dir = directory()
        untrack(() => fetchState(sid, dir))
      })

      // Live countdown ticker only while popover is open AND cooldown is active
      createEffect(() => {
        const until = state()?.cooldownUntil
        if (!until || until <= Date.now()) return
        setNow(Date.now())
        const id = setInterval(() => {
          const t = Date.now()
          setNow(t)
          if (t >= until) clearInterval(id)
        }, 1000)
        onCleanup(() => clearInterval(id))
      })

      const activeMode = (): AcpMode => state()?.mode ?? "auto"
      const codeModeEnabled = () => state()?.codeModeEnabled ?? true
      const activeModeMeta = () => MODE_OPTIONS.find((m) => m.id === activeMode()) ?? MODE_OPTIONS[0]

      const cooldownSeconds = () => {
        const until = state()?.cooldownUntil
        if (!until) return 0
        const rem = until - now()
        return rem > 0 ? Math.ceil(rem / 1000) : 0
      }

      const dotState = () => {
        const st = state()
        if (activity(st)) return "busy"
        if (cooldownSeconds() > 0) return "cooldown"
        if (st?.lastError) return "error"
        if (st?.connected) return "connected"
        return "idle"
      }

      const statusText = () => {
        const st = state()
        const active = activity(st)
        if (active) return active
        const secs = cooldownSeconds()
        if (secs > 0) return `Cooldown · ${secs}s`
        if (st?.lastError) return "Error"
        if (st?.connected) return "Connected"
        return "Standby"
      }

      const alertInfo = (): { readonly tone: "warning" | "danger"; readonly text: string } | undefined => {
        const localErr = actionError()
        if (localErr) return { tone: "danger", text: localErr }
        const secs = cooldownSeconds()
        const st = state()
        if (secs > 0) {
          return {
            tone: "warning",
            text: `Circuit breaker paused requests for ${secs}s after upstream API error${st?.lastError ? `: ${st.lastError}` : "."}`,
          }
        }
        if (st?.lastError) return { tone: "danger", text: st.lastError }
        return undefined
      }

      const bridgeBadgeText = () => {
        const st = state()
        if (!st) return "Code Mode"
        if (st.codeModeEnabled) {
          return st.relayedToolCount > 0 ? `Code Mode (${st.relayedToolCount})` : "Code Mode"
        }
        return "Pure ACP"
      }

      const selectMode = async (mode: AcpMode) => {
        if (modeChangeDisabled() || activeMode() === mode) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setModeSaving(mode)
        const gen = nextGen(sid)
        try {
          const next = await getRpc().setMode({ sessionID: sid, mode }, buildOpts(dir))
          updateSessionState(sid, next, gen)
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setModeSaving(null)
        }
      }

      const selectCodeMode = async (nextCodeMode: boolean) => {
        if (modeChangeDisabled() || codeModeEnabled() === nextCodeMode) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setCodeModeSaving(true)
        const gen = nextGen(sid)
        try {
          const next = await getRpc().setCodeMode(
            { sessionID: sid, codeModeEnabled: nextCodeMode },
            buildOpts(dir),
          )
          updateSessionState(sid, next, gen)
          ctx.toast.show({
            title: "ACP mode updated",
            description: nextCodeMode
              ? "Code Mode MCP attached (single 'oc' server, switching reconnects with a plain-text handoff of conversation context)"
              : "Pure ACP — 100% native agy acp, zero bridged MCPs (switching reconnects with a plain-text handoff of conversation context)",
            variant: "success",
          })
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setCodeModeSaving(false)
        }
      }

      const handleReloadModels = async () => {
        if (reloading()) return
        const sid = sessionID()
        const dir = directory()
        setActionError(null)
        setReloading(true)
        try {
          const res = await getRpc().reloadModels({}, buildOpts(dir))
          fetchState(sid, dir)
          ctx.toast.show({
            title: "Antigravity models refreshed",
            description: `${res.modelCount} models available`,
            variant: "success",
          })
        } catch (err) {
          setActionError(fmtErr(err))
        } finally {
          setReloading(false)
        }
      }

      const modeHeadingId = `${uid}-mode`
      const modeHintId = `${uid}-mode-hint`
      const bridgeHeadingId = `${uid}-bridge`
      const bridgeHintId = `${uid}-bridge-hint`

      return (
        <div class="agy-pop">
          <div class="agy-status">
            <div class="agy-status-main">
              <span class="agy-dot" data-state={dotState()} aria-hidden="true" />
              <span class="agy-status-text">{statusText()}</span>
            </div>
            <div class="agy-meta-chips">
              <span class="agy-chip">{bridgeBadgeText()}</span>
            </div>
          </div>

          <Show when={state()?.firstUpdateMs != null}>
            <p class="agy-hint">
              First activity: {((state()?.firstUpdateMs ?? 0) / 1000).toFixed(1)}s after dispatch.
            </p>
          </Show>
          <p class="agy-hint">{RESET_HELP}</p>
          <Show when={alertInfo()}>
            {(info) => (
              <div role="alert" class="agy-alert" data-tone={info().tone} title={info().text}>
                <span class="agy-alert-icon" aria-hidden="true">
                  <ctx.ui.Icon
                    name={info().tone === "warning" ? "warning" : "circle-exclamation"}
                    size="small"
                  />
                </span>
                <span class="agy-alert-body">{info().text}</span>
              </div>
            )}
          </Show>

          <div class="agy-sec">
            <div class="agy-sec-head">
              <span id={modeHeadingId} class="agy-sec-title">
                Approval mode
              </span>
            </div>
            <div role="group" aria-labelledby={modeHeadingId} class="agy-mode-grid">
              <For each={MODE_OPTIONS}>
                {(opt) => {
                  const selected = () => activeMode() === opt.id
                  const saving = () => modeSaving() === opt.id
                  return (
                    <button
                      type="button"
                      class="agy-seg-btn"
                      aria-pressed={selected()}
                      aria-describedby={modeHintId}
                      disabled={modeChangeDisabled()}
                      onClick={() => void selectMode(opt.id)}
                    >
                      <span>{opt.label}</span>
                      <Show
                        when={!saving()}
                        fallback={<ctx.ui.Loader size="small" />}
                      >
                        <Show when={selected()}>
                          <span class="agy-check-icon" aria-hidden="true">
                            <ctx.ui.Icon name="check-small" size="small" />
                          </span>
                        </Show>
                      </Show>
                    </button>
                  )
                }}
              </For>
            </div>
            <p id={modeHintId} class="agy-hint">
              {activeModeMeta().detail}
            </p>
          </div>

          <div class="agy-sec">
            <div class="agy-sec-head">
              <span id={bridgeHeadingId} class="agy-sec-title">
                ACP mode
              </span>
              <span class="agy-sec-badge">{bridgeBadgeText()}</span>
            </div>
            <div role="group" aria-labelledby={bridgeHeadingId} class="agy-bridge-seg">
              <button
                type="button"
                class="agy-bridge-btn"
                aria-pressed={!codeModeEnabled()}
                aria-describedby={bridgeHintId}
                disabled={modeChangeDisabled()}
                onClick={() => void selectCodeMode(false)}
              >
                <Show when={codeModeSaving() && codeModeEnabled()}>
                  <ctx.ui.Loader size="small" />
                </Show>
                <span>Pure ACP</span>
              </button>
              <button
                type="button"
                class="agy-bridge-btn"
                aria-pressed={codeModeEnabled()}
                aria-describedby={bridgeHintId}
                disabled={modeChangeDisabled()}
                onClick={() => void selectCodeMode(true)}
              >
                <Show when={codeModeSaving() && !codeModeEnabled()}>
                  <ctx.ui.Loader size="small" />
                </Show>
                <span>+ Code Mode</span>
              </button>
            </div>
            <p id={bridgeHintId} class="agy-hint">
              {codeModeEnabled()
                ? "Code Mode default: attaches only the single 'oc' Code Mode MCP server (zero prompt injection; switching reconnects with a plain-text handoff of conversation context)."
                : "Pure ACP opt-out: mcpServers [], zero bridged MCPs, 100% native agy acp (switching reconnects with a plain-text handoff of conversation context)."}
            </p>
          </div>

          <div class="agy-actions">
            <ctx.ui.Button
              size="small"
              variant="neutral"
              icon="refresh"
              busy={reloading()}
              class="agy-action-btn"
              onClick={() => void handleReloadModels()}
            >
              {`Models (${state()?.modelCount ?? 9})`}
            </ctx.ui.Button>
          </div>
        </div>
      )
    }

    ctx.add(ComposerPill, {
      id: "controls",
      order: -10,
      show(input): ComposerPillView | undefined {
        const model = input.screen.composer.model()
        if (model?.providerID !== ACP_PROVIDER_ID) return undefined

        const sessionID = input.session.id
        if (!sessionID || ctx.signal.aborted) return undefined
        if (input.session.server?.connected === false) {
          const watch = watches.get(sessionID)
          if (watch) release(sessionID, watch)
          return { icon: "brain", label: "ACP · Offline" }
        }
        observe(input.session)
        const [readState] = untrack(() => getSessionSignal(sessionID))

        const state = readState()
        const activeMode: AcpMode = state?.mode ?? "auto"
        const cooldownActive = Boolean(state?.cooldownUntil && state.cooldownUntil > Date.now())

        let label = `ACP · ${MODE_LABELS[activeMode]}`
        let tone: ComposerPillTone | undefined
        const active = activity(state)
        if (active) {
          label = `ACP · ${active}`
          if (state?.phase === "waiting" && (state.waitMs ?? 0) >= 20_000) tone = "warning"
        } else if (cooldownActive) {
          label = "ACP · Cooldown"
          tone = "warning"
        } else if (state?.lastError) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Error`
          tone = "danger"
        } else if (state?.connected) {
          label = `ACP · ${MODE_LABELS[activeMode]} · Connected`
          tone = "success"
        }
        const occupancy = state?.contextUsed != null && state.contextSize
          ? ` · ${Math.round(100 * state.contextUsed / state.contextSize)}%` : ""

        return {
          icon: "brain",
          label: label + occupancy,
          title: `Antigravity ${label}${occupancy}`,
          tone,
        }
      },
      menu: (input) => AcpControlsPopover(input),
    })

    const currentSessionTarget = () => {
      const cur = ctx.sessions.current()
      if (!cur) return undefined
      const directory = (cur as { readonly directory?: string }).directory ?? cur.location?.directory
      return { sessionID: cur.id, directory, running: cur.server?.data?.session?.status?.(cur.id) === "running" }
    }

    ctx.add(
      Command,
      (): Command => ({
        id: "reset",
        title: "Antigravity ACP: Reset Session",
        description: RESET_HELP,
        section: "session",
        slash: { name: "agy-reset" },
        run: async () => {
          const target = currentSessionTarget()
          if (!target) return
          if (target.running || activity(getSessionSignal(target.sessionID)[0]())) {
            ctx.toast.show({ title: "Wait for the turn to finish or stop it first.", variant: "default" })
            return
          }
          // Capture the generation BEFORE the reset RPC: only this reset may
          // install its result, so a late reset response cannot overwrite a
          // newer setCodeMode update that landed mid-flight.
          const gen = nextGen(target.sessionID)
          try {
            const next = await getRpc().resetSession(
              { sessionID: target.sessionID },
              buildOpts(target.directory),
            )
            updateSessionState(target.sessionID, next, gen)
            ctx.toast.show({ title: "Antigravity ACP session reset", description: RESET_DETAIL, variant: "success" })
          } catch {
            ctx.toast.show({ title: "ACP reset unavailable", description: "Wait until idle, then try /agy-reset again.", variant: "error" })
          }
        },
      }),
    )

    ctx.add(
      Command,
      (): Command => ({
        id: "reload",
        title: "Antigravity ACP: Reload Models",
        section: "model",
        slash: { name: "agy-reload" },
        run: async () => {
          const target = currentSessionTarget()
          const res = await getRpc().reloadModels({}, buildOpts(target?.directory))
          if (target) fetchState(target.sessionID, target.directory)
          ctx.toast.show({
            title: "Antigravity models refreshed",
            description: `${res.modelCount} models available`,
            variant: "success",
          })
        },
      }),
    )

    const dispose = () => {
      ctx.signal.removeEventListener?.("abort", dispose)
      for (const [id, watch] of watches) release(id, watch)
      signals.clear()
      requestGen.clear()
      appliedGen.clear()
    }
    ctx.signal.addEventListener?.("abort", dispose, { once: true })
    return dispose
  },
})
