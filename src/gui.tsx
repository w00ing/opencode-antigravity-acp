import { Command, Plugin } from "@opencode/plugin/gui"
import { AcpRpc, type AcpSessionState } from "./rpc.js"

const RESET_DETAIL = "The next prompt starts a fresh ACP session from OpenCode history, including visible tool results and attachments. The transcript stays intact. Historical calls are not executed again. Private reasoning is excluded."
const RESET_HELP = `Use /agy-reset after the turn finishes, or stop it first. ${RESET_DETAIL}`

interface RpcCallOptions {
  readonly location?: { readonly directory: string }
  readonly signal?: AbortSignal
}

interface AcpRpcClient {
  resetSession(input: { readonly sessionID: string }, options?: RpcCallOptions): Promise<AcpSessionState>
  reloadModels(
    input: Record<string, never>,
    options?: RpcCallOptions,
  ): Promise<{ readonly modelCount: number }>
}

export default Plugin.define({
  setup(ctx) {
    const getRpc = () => ctx.client.rpc(AcpRpc) as unknown as AcpRpcClient
    const buildOpts = (directory?: string): RpcCallOptions => ({
      ...(directory ? { location: { directory } } : {}),
      signal: ctx.signal,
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
          if (target.running) {
            ctx.toast.show({ title: "Wait for the turn to finish or stop it first.", variant: "default" })
            return
          }
          try {
            await getRpc().resetSession(
              { sessionID: target.sessionID },
              buildOpts(target.directory),
            )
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
          try {
            const res = await getRpc().reloadModels({}, buildOpts(target?.directory))
            ctx.toast.show({
              title: "Antigravity models refreshed",
              description: `${res.modelCount} models available`,
              variant: "success",
            })
          } catch {
            ctx.toast.show({ title: "Could not reload Antigravity models", description: "Try /agy-reload again.", variant: "error" })
          }
        },
      }),
    )
  },
})
