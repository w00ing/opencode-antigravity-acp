import { Rpc } from "@opencode/plugin/rpc"

export type AcpMode = "auto" | "accept-edits" | "default" | "plan"

export interface AcpSessionState {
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

const sessionIdSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
  },
  required: ["sessionID"],
  additionalProperties: false,
} as const

const stateSchema = {
  type: "object",
  properties: {
    sessionID: { type: "string" },
    mode: { type: "string", enum: ["auto", "accept-edits", "default", "plan"] },
    starting: { type: "boolean" },
    acpSessionId: { anyOf: [{ type: "string" }, { type: "null" }] },
    connected: { type: "boolean" },
    busy: { type: "boolean" },
    phase: { anyOf: [{ type: "string", enum: ["preparing", "waiting", "started"] }, { type: "null" }] },
    waitMs: { anyOf: [{ type: "number", minimum: 0 }, { type: "null" }] },
    firstUpdateMs: { anyOf: [{ type: "number", minimum: 0 }, { type: "null" }] },
    contextUsed: { type: "integer", minimum: 0 },
    contextSize: { type: "integer", minimum: 1 },
    modelCount: { type: "number" },
    relayedToolCount: { type: "number" },
    lastError: { anyOf: [{ type: "string" }, { type: "null" }] },
  },
  required: [
    "sessionID",
    "mode",
    "starting",
    "acpSessionId",
    "connected",
    "busy",
    "phase",
    "waitMs",
    "firstUpdateMs",
    "modelCount",
    "relayedToolCount",
    "lastError",
  ],
  additionalProperties: false,
} as const

const idleChangeErrors = {
  unavailable: { type: "object", properties: {}, additionalProperties: false },
} as const

export const AcpRpc = Rpc.define({
  id: "antigravity-acp",
  methods: {
    getState: {
      input: sessionIdSchema,
      output: stateSchema,
    },
    setMode: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
          mode: { type: "string", enum: ["auto", "accept-edits", "default", "plan"] },
        },
        required: ["sessionID", "mode"],
        additionalProperties: false,
      },
      output: stateSchema,
    },
    resetSession: {
      input: sessionIdSchema,
      output: stateSchema,
      errors: idleChangeErrors,
    },
    warmSession: {
      input: {
        type: "object",
        properties: {
          sessionID: { type: "string" },
        },
        additionalProperties: false,
      },
      output: stateSchema,
    },
    reloadModels: {
      input: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          modelCount: { type: "number" },
        },
        required: ["modelCount"],
        additionalProperties: false,
      },
    },
  },
  events: { stateChanged: { schema: sessionIdSchema } },
})
