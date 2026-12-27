const plugin = require("@opencode/plugin")
const id = "antigravity-acp"
/** @typedef {{ modelCount: number, refreshed?: boolean }} ReloadResult */
/** @typedef {{ sessionID: string, server: string, directory: string }} RpcTarget */
/** @typedef {"resetSession" | "reloadModels"} RpcMethod */
/** @typedef {{ sessionID: string } | ReloadResult} RpcResult */
/** @typedef {RpcResult | { output: RpcResult } | { data: { output: RpcResult } }} RpcJson */
const resetHelp = "The next prompt starts a fresh ACP session from OpenCode history, including visible tool results and attachments. The transcript stays intact. Historical calls are not executed again. Private reasoning is excluded."

/**
 * @param {Session | null | undefined} session
 * @returns {boolean}
 */
function occupied(session) {
  return !!session && (session.busy || (session.status != null && ["busy", "waiting-permission", "waiting-question"].includes(session.status)))
}

module.exports = plugin.defineWindow((ctx) => {
  const { Composer, Sessions, Server, Toast } = ctx.services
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

  /**
   * @param {RpcTarget} t
   * @param {RpcMethod} method
   * @returns {Promise<RpcResult>}
   */
  async function rpc(t, method) {
    const input = method === "reloadModels" ? {} : { sessionID: t.sessionID }
    /** @type {ServerResponse<RpcJson>} */
    const res = await Server.RpcAsync(id, method, input, {
      server: t.server, directory: t.directory, timeout: 30,
    })
    if (!res.ok || !res.json) throw new Error("ACP request failed")
    const body = res.json
    const output = "output" in body ? body.output : "data" in body ? body.data.output : body
    if (!output || typeof output !== "object" ||
        (method !== "reloadModels" && (!("sessionID" in output) || output.sessionID !== t.sessionID))) {
      throw new Error("ACP request failed")
    }
    if (method === "reloadModels" && (
      !("modelCount" in output) || !Number.isSafeInteger(output.modelCount) || output.modelCount < 0 ||
      (output.refreshed !== undefined && typeof output.refreshed !== "boolean")
    )) {
      throw new Error("ACP request failed")
    }
    return output
  }

  /** @param {ReloadResult} result */
  function announceReload(result) {
    if (result.modelCount === 0) {
      Toast.Info(
        "No verified Antigravity models available",
        result.refreshed === false
          ? "Could not verify a model list; check the Antigravity CLI sign-in and try /agy-reload again."
          : "Check the Antigravity CLI sign-in and try /agy-reload again.",
      )
      return
    }
    if (result.refreshed === false) {
      Toast.Info("Could not verify a new model list; using the previous list", `${result.modelCount} Antigravity models available`)
    } else {
      Toast.Success(`${result.modelCount} Antigravity models available`)
    }
  }

  /** @type {RpcTarget | undefined} */
  let pending
  /**
   * @param {Session | null | undefined} session
   * @param {RpcMethod} method
   */
  async function action(session, method) {
    if (!session || matches(pending, session)) {
      if (!disposed) Toast.Info("ACP not ready", "Check the session status and try again.")
      return
    }
    // The host can reject a busy turn immediately. resetIdleSession checks
    // ACP activity atomically on the server, without a cached GUI snapshot.
    if (method === "resetSession" && occupied(session)) {
      Toast.Info("Wait for ACP to be idle, or stop the turn first.")
      return
    }
    const target = { server: session.serverId, directory: session.directory, sessionID: session.id }
    pending = target
    try {
      const result = await rpc(target, method)
      if (pending !== target || !matches(target, selected())) return
      if (method === "resetSession") Toast.Success("ACP session reset", resetHelp)
      if (method === "reloadModels") announceReload(/** @type {ReloadResult} */ (result))
    } catch {
      if (pending === target && matches(target, selected())) Toast.Error("ACP action failed", "Check the session status and try again when idle.")
    } finally {
      if (pending === target) pending = undefined
    }
  }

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
        const active = selected()
        if (name !== "reload" || !session || active) return action(active, method)
        // Explicit reload only: no ACP selection, subscriptions or warm-up.
        const target = { server: session.serverId, directory: session.directory, sessionID: session.id }
        try {
          const result = await rpc(target, method)
          if (!disposed && matches(target, Sessions.Routed())) announceReload(/** @type {ReloadResult} */ (result))
        } catch {
          if (!disposed && matches(target, Sessions.Routed())) Toast.Error("Could not reload Antigravity models")
        }
      },
    })
  }
  ctx.Disposing.Connect(() => {
    disposed = true
    pending = undefined
  })
})
