import http from "node:http"
import crypto from "node:crypto"
import { parseUriFragment } from "effect/JsonPointer"
import { stripUnsafeInternalLines, UNSAFE_INTERNAL_SIGNATURE } from "./history-sanitizer.js"

export const EXECUTE_DISCOVERY_GUIDANCE =
  'Use connected OpenCode MCP tools first, not bundled CLIs, skills, or extra logins. In Code Mode `execute`, run `return search({namespace:"<server>", query:"<method>"})`. In another `execute`, use only the exact returned path and signature (template: `return await tools["<server>"]["<method>"](...)`). Discovery grants no permissions. If a tool is unavailable, search finds no match, or access is denied, report the blocker; never bypass it.'

const MAX_SCHEMA_DEPTH = 32
const SCHEMA_MAP_KEYS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"])
const SCHEMA_ARRAY_KEYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"])
const SCHEMA_VALUE_KEYS = new Set([
  "items", "additionalItems", "additionalProperties", "contains", "propertyNames",
  "if", "then", "else", "not", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
])
const DESCRIPTIVE_KEYS = new Set([
  "description", "title", "default", "examples", "$comment", "deprecated", "readOnly", "writeOnly",
])
const PLAIN_AGENT_KEYS = new Set(["type", "enum", ...DESCRIPTIVE_KEYS])
const PLAIN_ROOT_KEYS = new Set(["$schema", "type", "properties", "required", "additionalProperties", ...DESCRIPTIVE_KEYS])
const REJECT = Symbol("schema-reject")
type WalkMode = "schema" | "map" | "literal" | "metadata"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// One bounded traversal for safety checks, normalization, and plain copies.
// "schema" / "map" reject unsafe structural keys/values; "metadata" drops unsafe
// non-structural annotations; "literal" copies enum/const/other keyword data.
function walkSchema(value: unknown, ancestors: WeakSet<object>, depth: number, mode: WalkMode): unknown {
  if (value === undefined) return mode === "metadata" ? undefined : value
  if (value === null || typeof value === "boolean") return value
  if (typeof value === "number") return Number.isFinite(value) ? value : REJECT
  if (typeof value === "string") {
    if (!UNSAFE_INTERNAL_SIGNATURE.test(value)) return value
    return mode === "metadata" ? undefined : REJECT
  }
  if (typeof value !== "object" || depth > MAX_SCHEMA_DEPTH || ancestors.has(value)) return REJECT
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const items: unknown[] = []
      const itemMode = mode === "schema" || mode === "map" ? "schema" : mode
      for (const item of value) {
        const walked = walkSchema(item, ancestors, depth + 1, itemMode)
        if (walked === REJECT) return REJECT
        if (walked === undefined && mode === "metadata") return undefined
        items.push(walked)
      }
      return items
    }
    if (!isRecord(value)) return REJECT
    const entries: [string, unknown][] = []
    for (const key of Object.keys(value)) {
      const child = value[key]
      if (mode === "map") {
        if (UNSAFE_INTERNAL_SIGNATURE.test(key)) return REJECT
        const walked = walkSchema(child, ancestors, depth + 1, "schema")
        if (walked === REJECT) return REJECT
        entries.push([key, walked])
        continue
      }
      if (mode === "literal" || mode === "metadata") {
        if (UNSAFE_INTERNAL_SIGNATURE.test(key)) return mode === "metadata" ? undefined : REJECT
        const walked = walkSchema(child, ancestors, depth + 1, mode)
        if (walked === REJECT) return REJECT
        if (walked === undefined && mode === "metadata") return undefined
        entries.push([key, walked])
        continue
      }
      if (key === "$schema" && depth === 0) continue
      if (DESCRIPTIVE_KEYS.has(key)) {
        if ((key === "description" || key === "title" || key === "$comment") && typeof child === "string" &&
            UNSAFE_INTERNAL_SIGNATURE.test(child)) {
          const cleaned = stripUnsafeInternalLines(child)
          if (cleaned) entries.push([key, cleaned])
          continue
        }
        const walked = walkSchema(child, ancestors, depth + 1, "metadata")
        if (walked === REJECT) return REJECT
        if (walked !== undefined) entries.push([key, walked])
        continue
      }
      if (UNSAFE_INTERNAL_SIGNATURE.test(key)) return REJECT
      let nestedMode: WalkMode = "literal"
      if (SCHEMA_MAP_KEYS.has(key)) nestedMode = isRecord(child) ? "map" : "literal"
      else if (SCHEMA_ARRAY_KEYS.has(key) || (key === "items" && Array.isArray(child))) {
        nestedMode = Array.isArray(child) ? "schema" : "literal"
      } else if (SCHEMA_VALUE_KEYS.has(key)) nestedMode = "schema"
      const walked = walkSchema(child, ancestors, depth + 1, nestedMode)
      if (walked === REJECT) return REJECT
      entries.push([key, walked])
    }
    return Object.fromEntries(entries)
  } finally {
    ancestors.delete(value)
  }
}

export function mcpSchemaSafe(input: unknown): boolean {
  return walkSchema(input, new WeakSet(), 0, "schema") !== REJECT
}

type Shape = Record<string, any>

export class UnsupportedToolSchema extends Error {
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
function combine(parts: Shape[], alternatives: boolean, argumentRoot = false): Shape {
  if (!parts.length) throw new UnsupportedToolSchema()
  if (parts.length === 1) return parts[0]
  const types = combineTypes(parts, alternatives)
  // An untyped alternative leaves the union unconstrained, not scalar.
  // At the MCP root even {} and maps without named fields admit objects.
  const object = types?.includes("object") ??
    (argumentRoot || parts.some(p => p.properties || p.required || p.patternProperties))
  const out: Shape = alternatives ? {} : Object.fromEntries(parts.flatMap(p => Object.entries(p)))
  if (types) out.type = types.length === 1 ? types[0] : types
  if (alternatives && !object) {
    if (parts.every(p => Array.isArray(p.enum))) {
      out.enum = [...new Set(parts.flatMap(p => p.enum))]
      return out
    }
    if (types && !types.includes("array")) {
      // Only constraints shared by every variant can restrict the envelope.
      const common = Object.entries(parts[0]).filter(([key, value]) =>
        key !== "type" && parts.every(p => Object.hasOwn(p, key) && p[key] === value),
      )
      return { ...out, ...Object.fromEntries(common) }
    }
    // Unlike a tool's root union, scalar field alternatives work on agy.
    return { anyOf: parts }
  }
  if (!object) return out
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
    return [key, combine(group, alternatives)]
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
  // Sanitize before projecting, including branches and definitions that will
  // disappear. Never mutate the host snapshot or use the projection as a grant.
  const root = walkSchema(schema, new WeakSet(), 0, "schema")
  if (!isRecord(root)) throw new UnsupportedToolSchema()
  let remaining = 8192 // bound expansion of even acyclic, multiply referenced definitions
  let referencedBytes = 1024 * 1024
  const project = (node: unknown, depth: number, argumentRoot = false): Shape => {
    if (--remaining < 0 || depth > MAX_SCHEMA_DEPTH || !isRecord(node)) throw new UnsupportedToolSchema()
    const next = (value: unknown) => project(value, depth + 1)
    // References and combinators describe this same value. Properties and
    // items describe a new value and must not inherit the root object hint.
    const sameValue = (value: unknown) => project(value, depth + 1, argumentRoot)
    const parts: Shape[] = []
    const entries: [string, unknown][] = []
    for (const [key, value] of Object.entries(node)) {
      if (key === "$defs" || key === "definitions") continue
      if (key === "$dynamicRef" || key === "$recursiveRef") throw new UnsupportedToolSchema()
      if (key === "$ref") {
        const path = typeof value === "string" && value.startsWith("#/") ? parseUriFragment(value) : undefined
        if (!path?.length) throw new UnsupportedToolSchema()
        let target: unknown = root
        for (const token of path) {
          if (!isRecord(target) || !Object.hasOwn(target, token)) throw new UnsupportedToolSchema()
          target = target[token]
        }
        if (!isRecord(target)) throw new UnsupportedToolSchema()
        referencedBytes -= Buffer.byteLength(JSON.stringify(target))
        if (referencedBytes < 0) throw new UnsupportedToolSchema()
        parts.push(sameValue(target))
      } else if (key === "oneOf" || key === "anyOf" || key === "allOf") {
        if (!Array.isArray(value)) throw new UnsupportedToolSchema()
        parts.push(combine(value.map(sameValue), key !== "allOf", argumentRoot))
      } else if (SCHEMA_MAP_KEYS.has(key)) {
        if (!isRecord(value)) throw new UnsupportedToolSchema()
        entries.push([key, Object.fromEntries(Object.entries(value).map(([k, v]) => [k, next(v)]))])
      } else if (key === "prefixItems" || (key === "items" && Array.isArray(value))) {
        if (!Array.isArray(value)) throw new UnsupportedToolSchema()
        entries.push([key, value.map(next)])
      } else if (SCHEMA_VALUE_KEYS.has(key) && typeof value !== "boolean") {
        entries.push([key, next(value)])
      } else if (key === "const") {
        entries.push(["enum", [value]])
      } else if (key === "type") {
        const types = Array.isArray(value) ? value : [value]
        if (!types.length || !types.every(t => JSON_TYPES.includes(t))) {
          throw new UnsupportedToolSchema()
        }
        // A nullable field is not equivalent to an optional non-null field.
        entries.push(["type", types.length === 1 ? types[0] : value])
      } else {
        if (key === "required" && (!Array.isArray(value) || !value.every(k => typeof k === "string"))) {
          throw new UnsupportedToolSchema()
        }
        entries.push([key, value])
      }
    }
    const own = Object.fromEntries(entries)
    return combine([...parts, own], false)
  }
  const result = project(root, 0, true)
  // MCP arguments themselves are always an object, unlike nested values.
  if (Array.isArray(result.type) && result.type.includes("object")) result.type = "object"
  if ((result.type && result.type !== "object") || result.anyOf || result.enum || !mcpSchemaSafe(result)) {
    throw new UnsupportedToolSchema()
  }
  result.type = "object"
  result.properties ??= {}
  return result
}

function liveAgentEnum(inputSchema: unknown): string[] | undefined {
  if (!isRecord(inputSchema) || !Object.hasOwn(inputSchema, "properties") ||
      !isRecord(inputSchema.properties)) return undefined
  if (inputSchema.type !== undefined && inputSchema.type !== "object") return undefined
  for (const key of Object.keys(inputSchema)) if (!PLAIN_ROOT_KEYS.has(key)) return undefined
  if (Object.hasOwn(inputSchema, "additionalProperties") && typeof inputSchema.additionalProperties !== "boolean") {
    return undefined
  }
  if (Object.hasOwn(inputSchema, "required") &&
      (!Array.isArray(inputSchema.required) || !inputSchema.required.every((v) => typeof v === "string"))) {
    return undefined
  }
  const properties = inputSchema.properties
  if (!Object.hasOwn(properties, "agent")) return undefined
  const agent = properties.agent
  if (!isRecord(agent) || agent.type !== "string") return undefined
  for (const key of Object.keys(agent)) if (!PLAIN_AGENT_KEYS.has(key)) return undefined
  const scanned = walkSchema(inputSchema, new WeakSet(), 0, "metadata")
  if (scanned === REJECT || scanned === undefined || !isRecord(scanned)) return undefined
  if (!Object.hasOwn(agent, "enum") || !Array.isArray(agent.enum)) return undefined
  const values = agent.enum
  if (values.length === 0 || values.length > 32) return undefined
  for (const value of values) {
    if (typeof value !== "string" || value.length === 0 || value.length > 80) return undefined
    if (value !== value.trim() || /[\u0000-\u001f\u007f`]/.test(value)) return undefined
  }
  return values as string[]
}

export function subagentGuidance(inputSchema: unknown): string {
  const roles = liveAgentEnum(inputSchema)
  const roleGuidance = roles
    ? `Use only the \`agent\` roles exposed by the live schema: ${roles.map((value) => `\`${value}\``).join(", ")}; never guess a role.`
    : "The live schema does not enumerate available roles; inspect the live `subagent` tool description and schema for valid role values and never guess a role."
  return [
    "Use the OpenCode `subagent` tool as exposed in the live tools, following the live tool description and schema; never guess wrappers or alternate call forms.",
    roleGuidance,
    "Honor configured model pins by omitting `model` unless a model override is explicitly requested.",
    "If the tool is unavailable or access is denied, report the blocker; never fall back to native agents, workflows, CLI tools, or other substitutes.",
  ].join(" ")
}

export interface McpToolDescriptor {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, any>
}

export interface McpCallToolResult {
  readonly content: ReadonlyArray<{ readonly type: "text"; readonly text: string }>
  readonly isError?: boolean
}

export interface McpRelayHandlers {
  // Fresh per provision, even when reusing the same OpenCode session ID.
  readonly sessionOwner?: (sessionID: string) => object | undefined
  readonly turnOwner?: (sessionID: string) => object | undefined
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
      const timer = setTimeout(finish, 1_500)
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
        const tools = this.handlers.getTools(sessionID)
          .filter((tool) => mcpSchemaSafe(tool.inputSchema))
        const subagent = tools.find((tool) => tool.name === "subagent")
        result = {
          protocolVersion: protocolVersion ?? "2025-03-26",
          capabilities: { tools: { listChanged: !!this.handlers.catalogChanged } },
          serverInfo: {
            name: "opencode-relay",
            title: "OpenCode Code Mode & Tool Relay",
            version: "0.2.2",
          },
          instructions: [
            "OpenCode Code Mode & workspace tool relay.",
            tools.some((tool) => tool.name === "execute")
              ? EXECUTE_DISCOVERY_GUIDANCE
              : "If a required tool is unavailable or access is denied, report the blocker; never bypass it.",
            subagent ? subagentGuidance(subagent.inputSchema) : "",
          ].filter(Boolean).join(" "),
        }
      } else if (method === "tools/list") {
        const catalog = this.handlers.getTools(sessionID)
        const tools = Object.freeze(
          catalog
            .filter((tool) => mcpSchemaSafe(tool.inputSchema))
            .map((tool) =>
              Object.freeze({
                name: tool.name,
                description: stripUnsafeInternalLines(tool.description || "") || `Tool: ${tool.name}`,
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
