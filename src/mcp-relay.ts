import http from "node:http"
import crypto from "node:crypto"
import { parseUriFragment } from "effect/JsonPointer"
import type { AcpContentBlock } from "./acp-client.js"

const DESCRIPTIVE_KEYS = new Set([
  "description", "title", "default", "examples", "$comment", "deprecated", "readOnly", "writeOnly",
])
const PLAIN_ROOT_KEYS = new Set(["$schema", "type", "properties", "required", "additionalProperties", ...DESCRIPTIVE_KEYS])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// Guard against circular JS data, not recursive JSON Schema references.
// A shared object is fine once its first traversal has finished.
export function mcpSchemaSafe(input: unknown): boolean {
  const active = new Set<object>()
  const done = new Set<object>()
  const stack: { value: unknown; leave?: boolean }[] = [{ value: input }]
  while (stack.length) {
    const { value, leave } = stack.pop()!
    if (typeof value !== "object" || !value || done.has(value)) continue
    if (leave) {
      active.delete(value)
      done.add(value)
      continue
    }
    if (active.has(value)) return false
    active.add(value)
    stack.push({ value, leave: true })
    for (const key of Object.keys(value)) {
      stack.push({ value: Object.getOwnPropertyDescriptor(value, key)?.value })
    }
  }
  return true
}

type Shape = Record<string, any>

class UnsupportedToolSchema extends Error {
  constructor() { super("Cannot represent this tool input as an ACP object schema.") }
}

const JSON_TYPES = ["array", "boolean", "integer", "number", "object", "string", "null"]

// An absent type is unconstrained. Compare the values in each declaration,
// not the array identities, and remember that every integer is also a number.
function combineTypes(parts: Shape[], alternatives: boolean): string[] | undefined {
  const declared = parts.filter(p => p.type !== undefined)
  if (!declared.length || (alternatives && declared.length !== parts.length)) return
  const sets = declared.map(p => new Set<string>(Array.isArray(p.type) ? p.type : [p.type]))
  const types = JSON_TYPES.filter(type => {
    const accepts = (set: Set<string>) => set.has(type) || (type === "integer" && set.has("number"))
    return alternatives ? sets.some(accepts) : sets.every(accepts)
  })
  if (!types.length) throw new UnsupportedToolSchema()
  return types.includes("number") ? types.filter(t => t !== "integer") : types
}

// agy can list a root object union, then reject valid calls before permission
// or HTTP. Advertise its field envelope only. The host still owns validation
// against the *original* schema, including branch-specific required fields.
function combine(parts: Shape[], alternatives: boolean): Shape {
  if (!parts.length) throw new UnsupportedToolSchema()
  if (parts.length === 1) return parts[0]
  const types = combineTypes(parts, alternatives)
  if (types && !types.includes("object")) throw new UnsupportedToolSchema()
  const out: Shape = alternatives ? {} : Object.fromEntries(parts.flatMap(p => Object.entries(p)))
  out.type = "object"
  const fields = new Map<string, Shape[]>()
  const required = new Set<string>()
  for (const part of parts) {
    for (const [key, field] of Object.entries<Shape>(part.properties ?? {})) {
      const group = fields.get(key) ?? []
      group.push(field)
      fields.set(key, group)
    }
    for (const key of part.required ?? []) required.add(key)
  }
  if (alternatives) {
    for (const part of parts) {
      const keys = new Set(part.required)
      for (const key of required) if (!keys.has(key)) required.delete(key)
    }
  }
  // Only plain, explicitly closed branches are exhausted by their named
  // fields. A pattern (or an open branch) may admit *even a sibling's named
  // key* with a different value type. Don't run arbitrary regexes to decide.
  const open = alternatives ? parts.filter(p =>
    p.additionalProperties !== false || Object.keys(p).some(k => !PLAIN_ROOT_KEYS.has(k)),
  ) : []
  out.properties = Object.fromEntries(Array.from(fields, ([key, group]) => {
    if (open.some(p => !Object.hasOwn(p.properties ?? {}, key))) {
      const description = group.find(p => typeof p.description === "string")?.description
      return [key, description ? { description } : {}]
    }
    return [key, group.length === 1 ? group[0] : { [alternatives ? "anyOf" : "allOf"]: group }]
  }))
  if (required.size) out.required = [...required]
  if (alternatives) {
    out.additionalProperties = open.length > 0
    const variants = parts.map(p => p.required?.join(", ") || "no required fields")
    out.description = `Alternative field sets (required): ${variants.join(" or ")}.`
  }
  return out
}

export function normalizeMcpInputSchema(schema: unknown): Shape {
  // agy 1.6.4 accepts allOf, const, nullable fields, local references and
  // nested unions. Only a union of the argument object needs an envelope.
  const root = schema as Shape
  if (!isRecord(root) || !["anyOf", "oneOf", "allOf", "$ref"].some(key => Object.hasOwn(root, key))) return root
  const active = new Set<object>()
  const memo = new Map<object, Shape>()
  let rootUnion = false
  const project = (node: unknown): Shape => {
    if (!isRecord(node) || active.has(node)) throw new UnsupportedToolSchema()
    const cached = memo.get(node)
    if (cached) return cached
    active.add(node)
    // Only follow references and combinators describing the argument itself.
    // Nested values, including their $refs, remain exactly as supplied.
    const parts: Shape[] = []
    const entries: [string, unknown][] = []
    for (const [key, value] of Object.entries(node)) {
      if (key === "$dynamicRef" || key === "$recursiveRef") throw new UnsupportedToolSchema()
      if (key === "$ref") {
        const path = typeof value === "string" && value.startsWith("#/") ? parseUriFragment(value) : undefined
        if (!path?.length) throw new UnsupportedToolSchema()
        let target: unknown = root
        for (const token of path) {
          if (!isRecord(target) || !Object.hasOwn(target, token)) throw new UnsupportedToolSchema()
          target = target[token]
        }
        parts.push(project(target))
      } else if (key === "oneOf" || key === "anyOf" || key === "allOf") {
        if (!Array.isArray(value) || !value.length) throw new UnsupportedToolSchema()
        if (key !== "allOf") rootUnion = true
        parts.push(combine([...new Set(value.map(project))], key !== "allOf"))
      } else {
        if (key === "required" && (!Array.isArray(value) || !value.every(k => typeof k === "string"))) {
          throw new UnsupportedToolSchema()
        }
        entries.push([key, value])
      }
    }
    const own = Object.fromEntries(entries)
    const projected = combine([...parts, own], false)
    active.delete(node)
    memo.set(node, projected)
    return projected
  }
  try {
    const result = project(root)
    return rootUnion && result.type === "object" && !result.enum ? result : root
  } catch {
    // Projection is compatibility only. Let agy decide whether it supports
    // the original contract instead of marking the tool unavailable locally.
    return root
  }
}

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, any>
}

export interface McpCallToolResult {
  readonly content: ReadonlyArray<AcpContentBlock>
  readonly isError?: boolean
}

interface McpRelayHandlers {
  // Fresh per provision, even when reusing the same OpenCode session ID.
  readonly sessionOwner?: (sessionID: string) => object | undefined
  readonly turnOwner?: (sessionID: string) => object | undefined
  readonly onRejectedToolCall?: (sessionID: string, owner: object) => void
  // Claim a validated non-notification tools/call immediately before dispatch.
  readonly claimRequest?: (sessionID: string, owner: object, id: string | number) => boolean
  readonly getTools: (sessionID: string) => McpToolDescriptor[]
  readonly catalogChanged?: (sessionID: string) => boolean
  // Called only after an authorized per-owner HTTP tools/list with the exact
  // descriptors published in that response.
  readonly toolsListed?: (
    sessionID: string,
    owner: object,
    tools: readonly McpToolDescriptor[],
  ) => void
  readonly callTool: (
    sessionID: string,
    toolName: string,
    args: unknown,
    signal: AbortSignal,
  ) => Promise<McpCallToolResult>
}

export class McpRelayServer {
  readonly token: string
  private ownerAuth = new WeakMap<object, string>()
  private server?: http.Server
  private port = 0
  private started = false
  private generation = 0
  private startPromise?: Promise<void>

  constructor(private readonly handlers: McpRelayHandlers) {
    this.token = crypto.randomBytes(24).toString("hex")
  }

  async start(): Promise<void> {
    if (this.started && this.port > 0) return
    if (this.startPromise) return this.startPromise

    const gen = ++this.generation
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res, gen)
    })
    this.server = server

    this.startPromise = new Promise<void>((resolve, reject) => {
      let settled = false
      const cleanup = () => {
        server.off("error", onError)
        server.off("close", onClose)
      }
      const onError = (err: Error) => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        try {
          ;(server as any).closeAllConnections?.()
          server.close()
        } catch {}
        reject(err)
      }
      const onClose = () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined
        if (this.server === server) {
          this.server = undefined
        }
        reject(new Error("McpRelayServer stopped during startup"))
      }
      server.once("error", onError)
      server.once("close", onClose)
      server.listen(0, "127.0.0.1", () => {
        if (settled) return
        settled = true
        cleanup()
        this.startPromise = undefined

        if (this.generation !== gen) {
          if (this.server === server) {
            this.server = undefined
          }
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {}
          reject(new Error("McpRelayServer stopped during startup"))
          return
        }

        const addr = server.address()
        if (!addr || typeof addr === "string") {
          if (this.server === server) {
            this.server = undefined
          }
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {}
          reject(new Error("McpRelayServer failed to bind an ephemeral TCP port"))
          return
        }

        this.port = addr.port
        this.started = true
        resolve()
      })
    })
    return this.startPromise
  }

  urlForSession(sessionID: string): string {
    if (!this.started || !this.port) {
      throw new Error("McpRelayServer has not started")
    }
    return `http://127.0.0.1:${this.port}/mcp/${encodeURIComponent(sessionID)}`
  }

  authHeaders(sessionID?: string): ReadonlyArray<{ readonly name: string; readonly value: string }> {
    if (this.handlers.sessionOwner) {
      // Never hand a session the root credential or any ownerless fallback.
      const owner = sessionID === undefined ? undefined : this.handlers.sessionOwner(sessionID)
      if (!owner) throw new Error("McpRelayServer has no active relay owner for this session")
      let value = this.ownerAuth.get(owner)
      if (!value) {
        value = `Bearer ${crypto.randomBytes(24).toString("hex")}`
        this.ownerAuth.set(owner, value)
      }
      return [{ name: "Authorization", value }]
    }
    return [{ name: "Authorization", value: `Bearer ${this.token}` }]
  }

  async stop(): Promise<void> {
    this.generation++
    this.ownerAuth = new WeakMap()
    const server = this.server
    this.started = false
    this.port = 0
    this.startPromise = undefined
    this.server = undefined
    if (!server) return

    try {
      ;(server as any).closeIdleConnections?.()
      ;(server as any).closeAllConnections?.()
    } catch {}

    await new Promise<void>((resolve) => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(finish, 1_000)
      timer.unref?.()
      try {
        server.close(() => finish())
      } catch {
        finish()
      }
    })
  }

  private unauthorized(res: http.ServerResponse): void {
    res.writeHead(401, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ error: "Unauthorized" }))
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse, gen: number): Promise<void> {
    try {
      const rawUrl = req.url ?? "/"
      const pathname = new URL(rawUrl, "http://127.0.0.1").pathname
      const match = /^\/mcp\/([^/]+)$/.exec(pathname)
      if (!match) {
        res.writeHead(404, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Not found" }))
        return
      }
      const sessionID = decodeURIComponent(match[1])
      const ownsSessions = this.handlers.sessionOwner !== undefined
      const owner = ownsSessions ? this.handlers.sessionOwner?.(sessionID) : undefined
      // With owner handlers, only the current owner's fresh credential works:
      // the root token never authenticates, including in ownerless epochs.
      const expected = ownsSessions
        ? (owner ? this.ownerAuth.get(owner) : undefined)
        : `Bearer ${this.token}`
      if (gen !== this.generation || !expected || req.headers.authorization !== expected) {
        return this.unauthorized(res)
      }

      if (req.method === "DELETE" || req.method === "GET") {
        // Session teardown / unsupported SSE GET -> 200/405 clean response
        res.writeHead(req.method === "DELETE" ? 200 : 405, { "Content-Type": "application/json" })
        res.end("{}")
        return
      }

      if (req.method !== "POST") {
        res.writeHead(405, { "Content-Type": "application/json" })
        res.end(JSON.stringify({ error: "Method not allowed" }))
        return
      }

      // The body may arrive after a handoff, or even in a different turn.
      const turn = this.handlers.turnOwner?.(sessionID)
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)
      }
      const rawBody = Buffer.concat(chunks).toString("utf8")
      const ownerValid = !ownsSessions || (
        owner !== undefined &&
        this.handlers.sessionOwner?.(sessionID) === owner &&
        this.ownerAuth.get(owner) === expected
      )
      if (gen !== this.generation || !ownerValid) {
        return this.unauthorized(res)
      }

      let msg: unknown
      try {
        msg = JSON.parse(rawBody)
      } catch {
        this.sendError(res, null, -32700, "Parse error", 400)
        return
      }
      if (!isRecord(msg)) {
        this.sendError(res, null, -32600, "Invalid Request", 400)
        return
      }
      if (msg.jsonrpc !== "2.0") {
        this.sendError(res, null, -32600, "Invalid Request", 400)
        return
      }

      const hasId = Object.hasOwn(msg, "id")
      if (hasId) {
        const candidate = msg.id
        const validId = (typeof candidate === "string" && candidate.length > 0) ||
          (typeof candidate === "number" && Number.isSafeInteger(candidate))
        if (!validId) {
          this.sendError(res, null, -32600, "Invalid Request", 400)
          return
        }
      }
      if (typeof msg.method !== "string") {
        this.sendError(res, hasId ? msg.id : null, -32600, "Invalid Request", 400)
        return
      }
      if (Object.hasOwn(msg, "result") || Object.hasOwn(msg, "error")) {
        this.sendError(res, hasId ? msg.id : null, -32600, "Invalid Request", 400)
        return
      }
      const method = msg.method
      let params: Record<string, unknown> = {}
      if (Object.hasOwn(msg, "params")) {
        if (!isRecord(msg.params)) {
          this.sendError(res, hasId ? msg.id : null, -32602, "Invalid params")
          return
        }
        params = msg.params
      }

      // Discovery can precede a live turn. A bridged call requires both
      // identities at receipt and dispatch; the root credential never suffices.
      if (method === "tools/call" && (this.handlers.sessionOwner || this.handlers.turnOwner)) {
        if (!owner || !turn || turn !== this.handlers.turnOwner?.(sessionID)) {
          if (owner) {
            try { this.handlers.onRejectedToolCall?.(sessionID, owner) } catch {}
          }
          return this.unauthorized(res)
        }
      }

      // Only an omitted id is a notification.
      if (!hasId) {
        res.writeHead(202)
        res.end()
        return
      }
      const id = msg.id as string | number

      let result: any
      let afterPublished: (() => void) | undefined
      if (method === "server/discover" || method === "ping") {
        result = {}
      } else if (method === "initialize") {
        const protocolVersion = Object.hasOwn(params, "protocolVersion")
          ? params.protocolVersion
          : undefined
        if (protocolVersion !== undefined && typeof protocolVersion !== "string") {
          this.sendError(res, id, -32602, "Invalid params")
          return
        }
        result = {
          protocolVersion: protocolVersion ?? "2025-03-26",
          capabilities: { tools: { listChanged: !!this.handlers.catalogChanged } },
          serverInfo: {
            name: "opencode-relay",
            title: "OpenCode Code Mode & Tool Relay",
            version: "0.2.2",
          },
        }
      } else if (method === "tools/list") {
        const catalog = this.handlers.getTools(sessionID)
        const tools = Object.freeze(
          catalog
            .filter((tool) => mcpSchemaSafe(tool.inputSchema))
            .map((tool) =>
              Object.freeze({
                name: tool.name,
                description: tool.description,
                inputSchema: normalizeMcpInputSchema(tool.inputSchema),
              }),
            ),
        ) as readonly McpToolDescriptor[]
        if (ownsSessions && (
          !owner ||
          this.handlers.sessionOwner?.(sessionID) !== owner ||
          this.ownerAuth.get(owner) !== expected ||
          gen !== this.generation
        )) {
          return this.unauthorized(res)
        }
        result = { tools }
        if (ownsSessions && owner) {
          const publishedOwner = owner
          afterPublished = () => {
            if (gen !== this.generation) return
            if (this.handlers.sessionOwner?.(sessionID) !== publishedOwner ||
                this.ownerAuth.get(publishedOwner) !== expected) return
            if (this.handlers.catalogChanged && this.handlers.getTools(sessionID) !== catalog) return
            try {
              this.handlers.toolsListed?.(sessionID, publishedOwner, tools)
            } catch {}
          }
        }
      } else if (method === "tools/call") {
        const toolName = Object.hasOwn(params, "name") ? params.name : undefined
        if (typeof toolName !== "string") {
          this.sendError(res, id, -32602, "Invalid params")
          return
        }
        let args: Record<string, unknown> = {}
        if (Object.hasOwn(params, "arguments")) {
          if (!isRecord(params.arguments)) {
            this.sendError(res, id, -32602, "Invalid params")
            return
          }
          args = params.arguments
        }
        if (this.handlers.claimRequest && owner) {
          if (!this.handlers.claimRequest(sessionID, owner, id)) {
            this.sendError(res, id, -32600, "Duplicate or stale request")
            return
          }
        }
        const ac = new AbortController()
        const onClose = () => {
          if (!res.writableFinished) ac.abort()
        }
        res.on("close", onClose)
        try {
          result = await this.handlers.callTool(sessionID, toolName, args, ac.signal)
        } finally {
          res.off("close", onClose)
        }
        // Streamable HTTP allows server notifications on the response
        // stream of an existing POST. agy 1.6.4 re-lists after this event;
        // publication, not the notification, commits the new tool grants.
        if (owner && !res.writableEnded && gen === this.generation &&
            this.handlers.sessionOwner?.(sessionID) === owner && this.ownerAuth.get(owner) === expected &&
            req.headers.accept?.split(",").some(v => v.trim().split(";")[0] === "text/event-stream") &&
            this.handlers.catalogChanged?.(sessionID)) {
          const event = (data: unknown) => `event: message\ndata: ${JSON.stringify(data)}\n\n`
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" })
          res.write(event({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }))
          res.end(event({ jsonrpc: "2.0", id, result }))
          return
        }
      } else {
        this.sendJsonRpc(res, {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${method}` },
        })
        return
      }

      if (!res.writableEnded) {
        this.sendResult(res, { jsonrpc: "2.0", id, result }, afterPublished)
      }
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { "Content-Type": "application/json" })
      }
      if (!res.writableEnded) {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32603, message: "Internal error" },
          }),
        )
      }
    }
  }

  private writeJsonRpcBody(res: http.ServerResponse, body: Buffer, status = 200): void {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": String(body.byteLength),
    })
    res.end(body)
  }

  private sendJsonRpc(res: http.ServerResponse, payload: unknown, status = 200): void {
    this.writeJsonRpcBody(res, Buffer.from(JSON.stringify(payload), "utf8"), status)
  }

  private sendResult(
    res: http.ServerResponse,
    payload: unknown,
    afterPublished?: () => void,
  ): void {
    const body = Buffer.from(JSON.stringify(payload), "utf8")
    if (!afterPublished) {
      this.writeJsonRpcBody(res, body)
      return
    }
    let settled = false
    const onFinish = () => {
      if (settled) return
      settled = true
      cleanup()
      if (res.statusCode !== 200 || !res.writableFinished) return
      try {
        afterPublished()
      } catch {}
    }
    const onClose = () => {
      if (settled) return
      settled = true
      cleanup()
    }
    const cleanup = () => {
      res.off?.("finish", onFinish)
      res.off?.("close", onClose)
    }
    res.once("finish", onFinish)
    res.once("close", onClose)
    try {
      this.writeJsonRpcBody(res, body)
    } catch (err) {
      settled = true
      cleanup()
      throw err
    }
    if (res.writableFinished) onFinish()
  }

  private sendError(
    res: http.ServerResponse,
    id: unknown,
    code: number,
    message: string,
    status = 200,
  ): void {
    const safeId = typeof id === "string" || typeof id === "number" || id === null ? id : null
    this.sendJsonRpc(res, { jsonrpc: "2.0", id: safeId, error: { code, message } }, status)
  }
}
