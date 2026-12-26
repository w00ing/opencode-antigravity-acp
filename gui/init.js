const plugin = require("@opencode/plugin")
const id = "antigravity-acp"
const eventType = `rpc.${id}.stateChanged`
/** @typedef {"auto" | "accept-edits" | "default" | "plan"} AcpMode */
/**
 * @typedef {object} AcpState
 * @property {string} sessionID
 * @property {AcpMode} mode
 * @property {boolean} codeModeEnabled
 * @property {boolean} starting
 * @property {string | null} acpSessionId
 * @property {boolean} connected
 * @property {boolean} busy
 * @property {"preparing" | "waiting" | "started" | null} phase
 * @property {number | null} waitMs
 * @property {number | null} firstUpdateMs
 * @property {number} [contextUsed]
 * @property {number} [contextSize]
 * @property {number} modelCount
 * @property {number} relayedToolCount
 * @property {string | null} lastError
 * @property {number | null} cooldownUntil
 */
/** @typedef {{ modelCount: number }} ReloadResult */
/** @typedef {{ sessionID: string, server: string, directory: string }} RpcTarget */
/**
 * @typedef {RpcTarget & {
 *   state?: AcpState | null,
 *   busy: boolean,
 *   connections: Connection[],
 *   epoch: number,
 *   attempt: number,
 *   saving?: boolean,
 *   failed?: boolean,
 *   offline?: boolean,
 *   shownBusy?: boolean,
 *   reading?: boolean,
 *   dirty?: boolean,
 *   timer?: TaskHandle | null,
 *   read?: TaskHandle | null,
 *   warm?: TaskHandle | null,
 * }} PillTarget
 */
/** @typedef {"getState" | "setMode" | "setCodeMode" | "resetSession" | "warmSession" | "reloadModels"} RpcMethod */
/** @typedef {AcpState | ReloadResult} RpcResult */
/** @typedef {RpcResult | { output: RpcResult } | { data: { output: RpcResult } }} RpcJson */
/**
 * @typedef {object} AcpStateEventData
 * @property {string} [sessionID]
 * @property {{ sessionID?: string }} [data]
 */
/** @type {Record<AcpMode, string>} */
const modes = { auto: "Auto", default: "Ask", "accept-edits": "Accept edits", plan: "Plan" }
const checks = [1, 3, 6, 10, 20, 40, 60]
const resetHelp = "The next prompt starts a fresh ACP session from OpenCode history and current supported attachments. The transcript stays intact; prior media and reasoning are excluded. Tool results are historical text only. Reattach old media if needed. Run /compact first for long histories."

/**
 * @param {Session | null | undefined} session
 * @returns {boolean}
 */
function occupied(session) {
  return !!session && (session.busy || (session.status != null && ["busy", "waiting-permission", "waiting-question"].includes(session.status)))
}

/**
 * @param {PillTarget} target
 * @returns {boolean}
 */
function idle(target) {
  const s = target.state
  return !!s && !target.saving && !target.busy && !s.busy && !s.phase && !s.starting
}

/**
 * @param {PillTarget} target
 * @returns {string}
 */
function status(target) {
  const s = target.state
  if (!s) return target.failed ? "Unavailable" : ""
  if (s.phase === "preparing") return "Preparing"
  if (s.phase === "waiting") {
    if (s.waitMs == null) return "Waiting"
    return `${s.waitMs >= 20000 ? "Slow start" : "Waiting"} · ${Math.floor(s.waitMs / 1000)}s+`
  }
  if (s.busy || s.phase === "started" || target.busy) return "Running"
  if (s.starting) return "Starting"
  if (s.cooldownUntil != null && s.cooldownUntil > Date.now()) return "Cooldown"
  if (s.lastError) return "Error"
  return s.connected ? "Connected" : "Standby"
}

module.exports = plugin.defineWindow((ctx) => {
  const { Composer, Sessions, Server, Toast } = ctx.services
  /** @type {PillTarget | undefined} */
  let active
  let disposed = false

  /** @returns {Session | null | undefined} */
  function selected() {
    if (!disposed && Composer.Model()?.providerId === id) return Sessions.Routed()
  }

  /**
   * @param {RpcTarget | null | undefined} t
   * @param {Session | null | undefined} session
   */
  function matches(t, session) {
    return t && session && t.sessionID === session.id && t.server === session.serverId && t.directory === session.directory
  }

  /** @param {PillTarget | null | undefined} t */
  function current(t) {
    return active === t && matches(t, selected())
  }

  function detach() {
    const t = active
    active = undefined
    if (!t) return
    if (t.timer) task.cancel(t.timer)
    if (t.warm) task.cancel(t.warm)
    if (t.read) task.cancel(t.read)
    for (const connection of t.connections) connection.Disconnect()
  }

  /**
   * @param {RpcTarget} t
   * @param {RpcMethod} method
   * @param {Record<string, unknown>} [args]
   * @returns {Promise<RpcResult>}
   */
  async function rpc(t, method, args) {
    const input = method === "reloadModels" ? {} : { sessionID: t.sessionID, ...args }
    /** @type {ServerResponse<RpcJson>} */
    const res = await Server.RpcAsync(id, method, input, {
      server: t.server, directory: t.directory, timeout: method === "getState" ? 5 : 30,
    })
    if (!res.ok || !res.json) throw new Error("ACP request failed")
    const body = res.json
    const output = "output" in body ? body.output : "data" in body ? body.data.output : body
    if (!output || (method !== "reloadModels" && (!("sessionID" in output) || output.sessionID !== t.sessionID))) {
      throw new Error("ACP request failed")
    }
    if (method === "reloadModels" && (!("modelCount" in output) || typeof output.modelCount !== "number")) {
      throw new Error("ACP request failed")
    }
    return output
  }

  // Only serialized snapshots update the pill. An invalidation during a read
  // discards its result and schedules at most one trailing read.
  /**
   * @param {PillTarget} t
   * @param {boolean} [fallback]
   */
  function refresh(t, fallback = false) {
    if (!current(t) || t.offline) return
    if (t.timer) task.cancel(t.timer)
    t.timer = null
    if (!fallback) t.attempt = 0
    if (t.read) {
      if (t.reading) t.dirty = true
      return
    }
    t.read = task.defer(async () => {
      if (!current(t)) {
        if (active === t) detach()
        return
      }
      const epoch = t.epoch
      t.reading = true
      /** @type {AcpState | undefined} */
      let state
      try {
        const result = await rpc(t, "getState")
        if ("sessionID" in result) state = result
      } catch {
        // Never show a previous turn's progress or enable reset on a failed read.
      }
      if (epoch !== t.epoch) return
      t.read = null
      t.reading = false
      if (!current(t)) return
      if (t.dirty) {
        t.dirty = false
        return refresh(t)
      }
      const changed = JSON.stringify(t.state) !== JSON.stringify(state) || t.failed !== !state || t.shownBusy !== t.busy
      t.state = state
      t.shownBusy = t.busy
      t.failed = !state
      if (changed) pill.Refresh()
      // Cover dropped events and a busy edge arriving before dispatch. Never
      // infer elapsed time locally, poll indefinitely, or poll a healthy idle tab.
      if ((!state || t.busy || state.busy || state.starting || state.phase) && t.attempt < checks.length) {
        let delay = checks[t.attempt++]
        if (state?.phase === "waiting" && state.waitMs != null && state.waitMs < 20000) {
          delay = Math.min(delay, Math.max(0.25, (20000 - state.waitMs) / 1000))
        }
        t.timer = task.delay(delay, () => {
          t.timer = null
          refresh(t, true)
        })
      } else if (state && state.cooldownUntil != null && state.cooldownUntil > Date.now()) {
        t.timer = task.delay((state.cooldownUntil - Date.now()) / 1000, () => pill.Refresh())
      }
    })
  }

  /**
   * @param {PillTarget} t
   * @param {Session} session
   */
  function execution(t, session) {
    if (!matches(t, session) || t.busy === occupied(session)) return
    t.busy = occupied(session)
    refresh(t)
  }

  /**
   * @param {Session} session
   * @returns {PillTarget}
   */
  function attach(session) {
    detach()
    /** @type {PillTarget} */
    const t = {
      sessionID: session.id, server: session.serverId, directory: session.directory,
      busy: occupied(session), connections: [], epoch: 0, attempt: 0,
    }
    active = t
    t.warm = task.defer(async () => {
      if (!current(t)) {
        if (active === t) detach()
        return
      }
      /** @type {Signal<[ServerEvent<AcpStateEventData>]>} */
      const events = Server.OnEvent(eventType, { server: t.server })
      t.connections.push(
        events.Connect((event) => {
          const sid = event.data?.sessionID ?? event.data?.data?.sessionID
          if (event.type === eventType && event.serverId === t.server && sid === t.sessionID &&
              (!event.directory || event.directory === t.directory)) refresh(t)
        }),
        Sessions.Changed.Connect((next) => execution(t, next)),
        Sessions.RoutedChanged.Connect(() => { if (!current(t) && active === t) detach() }),
        Server.Connected.Connect((up) => {
          if (!current(t)) return
          t.epoch++
          if (t.timer) task.cancel(t.timer)
          if (t.read) task.cancel(t.read)
          t.read = t.timer = t.state = null
          t.reading = t.dirty = t.saving = false
          t.failed = t.offline = !up
          pill.Refresh()
          if (up) refresh(t)
        }),
      )
      // Warm-up is only a hint. Reads and event handling must not wait for it.
      refresh(t)
      try {
        await rpc(t, "warmSession")
      } catch {
        // Only getState snapshots drive the pill.
      } finally {
        t.warm = null
      }
    })
    return t
  }

  /**
   * @param {PillTarget | null | undefined} t
   * @param {RpcMethod} method
   * @param {Record<string, unknown>} [args]
   */
  async function action(t, method, args) {
    if (!t || !current(t) || t.offline || t.saving || (!t.state && method === "resetSession")) {
      if (!disposed) Toast.Info("ACP not ready", "Wait for the ACP pill to show the current session status, then try again.")
      return
    }
    if (method === "resetSession" || method === "setCodeMode") {
      if (!idle(t) || occupied(selected())) {
        Toast.Info("Wait for ACP to be idle, or stop the turn first.")
        refresh(t)
        return
      }
    }
    const epoch = t.epoch
    t.saving = true
    pill.Refresh()
    try {
      const result = await rpc(t, method, args)
      if (epoch !== t.epoch || !current(t)) return
      if (method === "resetSession") Toast.Success("ACP session reset", resetHelp)
      if (method === "reloadModels") Toast.Success(`${result.modelCount} Antigravity models available`)
    } catch {
      if (epoch === t.epoch && current(t)) Toast.Error("ACP action failed", "Check the session status and try again when idle.")
    } finally {
      if (epoch === t.epoch && current(t)) {
        t.saving = false
        refresh(t)
        pill.Refresh()
      }
    }
  }

  /**
   * @param {PillTarget} t
   * @returns {ComposerPillRow[]}
   */
  function rows(t) {
    const s = t.state
    if (!s) return [{ id: "refresh", label: "Refresh ACP status", run: () => refresh(t) }]
    /** @type {ComposerPillRow[]} */
    const items = Object.entries(modes).map(([mode, label]) => ({
      id: mode, label, detail: mode === "auto" ? "May still ask" : "",
      ...(s.mode === mode ? { icon: "check" } : { run: () => action(t, "setMode", { mode }) }),
    }))
    for (const codeModeEnabled of [false, true]) {
      items.push({
        id: codeModeEnabled ? "code" : "pure", label: codeModeEnabled ? "Code Mode" : "Pure ACP",
        ...(s.codeModeEnabled === codeModeEnabled ? { icon: "check" } : idle(t)
          ? { detail: "Reconnect", run: () => action(t, "setCodeMode", { codeModeEnabled }) }
          : { detail: "Idle only" }),
      })
    }
    if (s.firstUpdateMs != null) items.push({ id: "first", label: "First update", detail: `${(s.firstUpdateMs / 1000).toFixed(1)}s` })
    if (s.contextUsed != null && s.contextSize) {
      items.push({ id: "context", label: "agy context", detail: `${s.contextUsed} / ${s.contextSize}` })
    }
    const slow = (s.phase === "waiting" && s.waitMs != null && s.waitMs >= 20000) || (s.firstUpdateMs != null && s.firstUpdateMs >= 20000)
    items.push(
      { id: "help", label: "What /agy-reset keeps", detail: slow ? "Slow start" : "Info", run: () =>
        Toast.Info("Use /agy-reset when idle, or stop the turn first.", resetHelp) },
      { id: "reset", label: "Restart from OpenCode history", ...(idle(t)
        ? { detail: "/agy-reset", run: () => action(t, "resetSession") } : { detail: "Idle only" }) },
      { id: "reload", label: "Reload models", detail: `${s.modelCount}`, run: () => action(t, "reloadModels") },
      { id: "refresh", label: "Refresh ACP status", run: () => refresh(t) },
    )
    return items
  }

  const pill = ctx.AddComposerPill({
    id: "controls", order: -10,
    show(props) {
      const session = selected()
      if (!session) {
        detach()
        return
      }
      if (session.id !== props.sessionId || session.directory !== props.directory) return
      const t = active && matches(active, session) ? active : attach(session)
      execution(t, session)
      const percent = t.state?.contextUsed != null && t.state.contextSize
        ? `${Math.round(100 * t.state.contextUsed / t.state.contextSize)}%` : ""
      const label = ["ACP", t.state ? modes[t.state.mode] : undefined, status(t), percent].filter(Boolean).join(" · ")
      return { label, title: `Antigravity ${label}`, rows: rows(t) }
    },
  })
  /** @type {[string, string, CommandSection, RpcMethod][]} */
  const commandSpecs = [
    ["reset", "Reset session", "session", "resetSession"],
    ["reload", "Reload models", "model", "reloadModels"],
  ]
  for (const [name, title, section, method] of commandSpecs) {
    ctx.AddCommand({
      id: name, title: `Antigravity ACP: ${title}`, section, slash: { name: `agy-${name}` },
      ...(name === "reset" ? { description: resetHelp } : {}),
      enabled: () => name === "reload" ? !!Sessions.Routed() : !!selected(),
      run: async () => {
        const session = Sessions.Routed()
        if (name !== "reload" || !session || selected()) return action(active, method)
        // Explicit reload only: no ACP selection, subscriptions or warm-up.
        const target = { server: session.serverId, directory: session.directory, sessionID: session.id }
        try {
          const result = await rpc(target, method)
          if (!disposed && matches(target, Sessions.Routed())) Toast.Success(`${result.modelCount} Antigravity models available`)
        } catch {
          if (!disposed && matches(target, Sessions.Routed())) Toast.Error("Could not reload Antigravity models")
        }
      },
    })
  }
  ctx.Disposing.Connect(() => {
    disposed = true
    detach()
  })
})
