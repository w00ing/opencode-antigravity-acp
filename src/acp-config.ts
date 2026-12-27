import type { AcpProcess } from "./acp-client.js"
import type { AcpMode } from "./rpc.js"

interface AcpConfigValue {
  value: string
  name: string
}

interface AcpModelTarget {
  acpModelId: string
  baseModelId: string
  thoughtLevel?: string
}

type Kind = "model" | "thought_level" | "mode"

interface Option {
  readonly id: string
  readonly category?: string
  readonly currentValue: string
  readonly values: readonly AcpConfigValue[]
}

interface Legacy {
  advertised: boolean
  ids: Set<string>
  current?: string
}

const E = {
  target: "ACP model target is invalid.",
  update: "ACP session configuration options are invalid.",
  options: "ACP session did not return its configuration options.",
  noModel: "ACP session does not advertise a selectable model option.",
  modelValue: "ACP model is not available for this session.",
  noThought: "ACP session does not advertise a selectable thought level option.",
  thoughtValue: "ACP thought level is not available for this model.",
  modelNotApplied: "ACP model change was not applied.",
  thoughtNotApplied: "ACP thought level change was not applied.",
  noMode: "ACP session does not advertise a selectable mode option.",
  modeValue: "ACP mode is not available for this session.",
  modeNotApplied: "ACP mode change was not applied.",
  modeMismatch: "ACP session mode could not be verified.",
} as const

const MODES: readonly AcpMode[] = ["auto", "accept-edits", "default", "plan"]
const rec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const str = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0
const isMode = (v: unknown): v is AcpMode => typeof v === "string" && (MODES as readonly string[]).includes(v)
const grouped = (e: unknown): e is Record<string, unknown> => rec(e) && ("group" in e || "options" in e)
const has = (o: Option, v: string): boolean => o.values.some((x) => x.value === v)
const validTarget = (t: unknown): t is AcpModelTarget =>
  rec(t) && str(t.acpModelId) && str(t.baseModelId) && (t.thoughtLevel === undefined || str(t.thoughtLevel))

function chooseMode(mode: AcpMode, allowed: (m: string) => boolean): AcpMode | undefined {
  return allowed(mode) ? mode : mode === "auto" && allowed("default") ? "default" : undefined
}

function parseValue(entry: unknown): AcpConfigValue | undefined {
  if (!rec(entry) || !str(entry.value)) return
  const name = entry.name ?? entry.value
  return str(name) ? { value: entry.value, name } : undefined
}

function parseList(entries: unknown[]): AcpConfigValue[] | undefined {
  const out: AcpConfigValue[] = []
  for (const entry of entries) {
    if (grouped(entry)) return
    const value = parseValue(entry)
    if (!value) return
    out.push(value)
  }
  return out
}

/** Validate and flatten a select option. Omitted `type` supports older AGY; other types are ignored. */
export function selectValues(option: unknown): AcpConfigValue[] {
  if (!rec(option) || (option.type !== undefined && option.type !== "select") || !Array.isArray(option.options)) return []
  const raw: unknown[] = option.options
  if (raw.length === 0 || !rec(raw[0])) return []
  if (!grouped(raw[0])) return parseList(raw) ?? []
  const out: AcpConfigValue[] = []
  for (const group of raw) {
    if (!grouped(group) || !str(group.group) || !str(group.name) || !Array.isArray(group.options)) return []
    const values = parseList(group.options)
    if (!values) return []
    out.push(...values)
  }
  return out
}

/** Raw config option lookup: exact `id` first, then matching `category`. Never mutates. */
export function findConfigOption(
  options: unknown,
  kind: "mode" | "model" | "thought_level",
): Record<string, unknown> | undefined {
  if (!Array.isArray(options)) return
  let categoryMatch: Record<string, unknown> | undefined
  for (const entry of options) {
    if (!rec(entry)) continue
    if (entry.id === kind) return entry
    if (!categoryMatch && entry.category === kind) categoryMatch = entry
  }
  return categoryMatch
}

// Receipt ordering only; the WeakMap never retains a config array or modifies it.
const receipts = new WeakMap<object, number>()
let receiptSequence = 0

/** Stamp a received configOptions array so older snapshots can be discarded without touching the array. */
export function markConfigReceipt(options: unknown): void {
  if (Array.isArray(options)) receipts.set(options, ++receiptSequence)
}

function receiptOf(options: readonly unknown[]): number | undefined {
  return receipts.get(options)
}

function parseOption(raw: unknown): Option | undefined {
  if (!rec(raw) || !str(raw.id) || !str(raw.currentValue)) return
  const values = selectValues(raw)
  if (values.length === 0) return
  return {
    id: raw.id,
    category: str(raw.category) ? raw.category : undefined,
    currentValue: raw.currentValue,
    values,
  }
}

function syncLegacy(
  state: Legacy,
  raw: unknown,
  wrapper: string,
  list: string,
  idKey: string,
  currentKey: string,
  initial = false,
): Legacy {
  if (raw === undefined || raw === null || !rec(raw)) {
    return initial ? { advertised: raw != null, ids: new Set() } : state
  }
  if (initial) state.advertised = true
  const src = rec(raw[wrapper]) ? raw[wrapper] : raw
  const entries = src[list]
  if (entries !== undefined && entries !== null) {
    state.advertised = true
    state.ids = new Set(Array.isArray(entries) ? entries.filter(rec).map((e) => e[idKey]).filter(str) : [])
  }
  if (str(src[currentKey])) state.current = src[currentKey]
  return state
}

/** Per-session ACP config state with no global state. Mutations invalidate current values before RPCs. */
export class AcpSessionConfig {
  private options: Option[] = []
  private efforts?: { readonly model: string; readonly levels: readonly string[] }

  /** Identity changes on accepted snapshots, even if the selected values did not. */
  get advertisedEfforts() { return this.efforts }

  private receipt: number | undefined
  private revision = 0
  private modeEpoch = 0
  private notifiedMode = ""
  private configMalformed = false
  private sawModelOption = false
  private sawThoughtOption = false
  private sawModeOption = false
  private hasModelOption = false
  private hasThoughtOption = false
  private hasModeOption = false
  private models: Legacy = { advertised: false, ids: new Set() }
  private modes: Legacy = { advertised: false, ids: new Set() }

  constructor(setup: unknown) {
    if (!rec(setup)) return
    const raw = setup.configOptions
    if (raw !== undefined && raw !== null) {
      if (Array.isArray(raw)) {
        if (raw.some((entry) => !rec(entry))) this.configMalformed = true
        this.install(raw, receiptOf(raw))
      } else {
        this.configMalformed = true
      }
    }
    this.models = syncLegacy(this.models, setup.models, "models", "availableModels", "modelId", "currentModelId", true)
    this.modes = syncLegacy(this.modes, setup.modes, "modes", "availableModes", "id", "currentModeId", true)
  }

  // Only the effective selection affects a parked prompt. Labels, ordering
  // and other choices can change without changing what the agent is using.
  // Never treat two unverifiable selections as evidence of a no-op.
  private selectionKey(): string | undefined {
    const model = this.find("model")
    const effort = this.find("thought_level")
    const mode = this.find("mode")
    if (this.configMalformed || this.modeConflict() || this.modes.current === "" ||
        (this.hasModelOption && !model) || (this.hasThoughtOption && !effort) ||
        (this.hasModeOption && !mode) || this.options.some(o => !has(o, o.currentValue))) return
    return JSON.stringify([
      model?.currentValue, effort?.currentValue, mode?.currentValue ?? this.modes.current,
      this.models.current === model?.currentValue ? undefined : this.models.current,
    ])
  }

  /** Replace the complete options, reporting whether the effective selection may have changed. */
  update(options: unknown): boolean {
    if (!Array.isArray(options) || options.some((entry) => !rec(entry))) throw new Error(E.update)
    const incoming = receiptOf(options)
    if (this.receipt !== undefined && (incoming === undefined || incoming < this.receipt)) return false
    const before = this.selectionKey()
    this.install(options, incoming)
    return before === undefined || before !== this.selectionKey()
  }

  async applyModel(
    proc: Pick<AcpProcess, "setConfigOption" | "setModel">,
    sid: string,
    target: AcpModelTarget,
    check: () => void,
  ): Promise<void> {
    check()
    if (!validTarget(target)) throw new Error(E.target)
    const option = this.find("model")
    if (option) return this.modelOption(proc, sid, option, target, check)
    if (this.configMalformed || this.sawModelOption) throw new Error(E.noModel)
    // A legacy-only call with the base ID cannot encode an explicit effort level.
    if (target.thoughtLevel !== undefined && target.acpModelId === target.baseModelId) throw new Error(E.noThought)
    const acp = target.acpModelId
    if (this.models.advertised && !this.models.ids.has(acp)) throw new Error(E.modelValue)
    if (this.models.current === acp) {
      // Cached legacy model is not enough if config options contradict its effort.
      if (!this.cachedModelMatches(target)) throw new Error(E.modelNotApplied)
      return
    }
    await this.legacyModel(proc, sid, target, check)
  }

  async applyMode(
    proc: Pick<AcpProcess, "setConfigOption" | "setMode">,
    sid: string,
    mode: AcpMode,
    check: () => void,
  ): Promise<AcpMode> {
    check()
    if (!isMode(mode)) throw new Error(E.modeValue)
    const option = this.find("mode")
    if (option) return this.modeOption(proc, sid, option, mode, check)
    if (this.configMalformed || this.sawModeOption) throw new Error(E.noMode)
    let chosen = mode
    if (this.modes.advertised) {
      const picked = chooseMode(mode, (m) => this.modes.ids.has(m))
      if (!picked) throw new Error(E.modeValue)
      chosen = picked
    }
    if (this.modes.current === chosen) return chosen
    this.modes.current = undefined
    check()
    const before = this.revision
    const epoch = this.modeEpoch
    const result = await proc.setMode(sid, chosen)
    const receipt = this.takeOptions(result, false)
    if (!receipt.stale) {
      this.applyLegacyFields(result, epoch)
      if (this.modes.current === undefined && this.modes.advertised) this.modes.current = chosen
    } else if (this.modeEpoch !== epoch) {
      this.reapplyNotifiedMode()
    }
    check()
    if (this.modes.current !== undefined && this.modes.current !== chosen) throw new Error(E.modeNotApplied)
    if (this.modeConflict()) throw new Error(E.modeMismatch)
    if (receipt.raw !== undefined || this.revision !== before) {
      const current = this.find("mode")?.currentValue
      if (this.hasModeOption && current !== chosen) {
        this.modes.current = undefined
        throw new Error(E.modeNotApplied)
      }
    }
    return this.modes.current ?? chosen
  }

  /** Apply an ACP `current_mode_update`; invalidates cached mode and fails closed if unknown/malformed. */
  updateMode(modeId: unknown): boolean {
    const before = this.selectionKey()
    this.modeEpoch++
    this.notifiedMode = isMode(modeId) ? modeId : ""
    this.applyObservedMode(modeId)
    return before === undefined || before !== this.selectionKey()
  }

  /** Verify the authoritative mode without guessing for metadata-free legacy sessions. */
  assertMode(expected: AcpMode): void {
    const option = this.find("mode")
    if (option) {
      if (option.currentValue !== expected || (this.modes.current !== undefined && this.modes.current !== expected)) {
        throw new Error(E.modeMismatch)
      }
      return
    }
    if (this.sawModeOption || this.configMalformed) throw new Error(E.modeMismatch)
    if (this.modes.advertised || this.modes.current !== undefined) {
      if (this.modes.current !== expected) throw new Error(E.modeMismatch)
    }
  }

  private applyObservedMode(modeId: unknown): void {
    this.modes.current = undefined
    this.invalidateKind("mode")
    const fail = (): void => { this.modes.current = "" }
    if (!isMode(modeId)) return fail()
    const option = this.find("mode")
    if (option) {
      if (!has(option, modeId)) return fail()
      this.options = this.options.map((o) => (o === option ? { ...o, currentValue: modeId } : o))
      this.modes.current = modeId
      return
    }
    if (this.hasModeOption || this.sawModeOption || this.configMalformed) return fail()
    if (this.modes.advertised && !this.modes.ids.has(modeId)) return fail()
    this.modes.current = modeId
  }

  private reapplyNotifiedMode(): void {
    this.applyObservedMode(this.notifiedMode)
  }

  private applyLegacyFields(result: unknown, epochBefore: number): void {
    syncLegacy(this.models, result, "models", "availableModels", "modelId", "currentModelId")
    syncLegacy(this.modes, result, "modes", "availableModes", "id", "currentModeId")
    if (this.modeEpoch !== epochBefore) this.reapplyNotifiedMode()
  }

  private modeConflict(): boolean {
    const option = this.find("mode")
    return !!option && this.modes.current !== undefined && option.currentValue !== this.modes.current
  }

  private install(raw: readonly unknown[], receipt?: number): void {
    if (receipt !== undefined) this.receipt = receipt
    this.revision++
    this.hasModelOption = false
    this.hasThoughtOption = false
    this.hasModeOption = false
    for (const entry of raw) {
      if (!rec(entry)) continue
      if (entry.id === "model" || entry.category === "model") {
        this.sawModelOption = true
        this.hasModelOption = true
      }
      if (entry.id === "thought_level" || entry.category === "thought_level") {
        this.sawThoughtOption = true
        this.hasThoughtOption = true
      }
      if (entry.id === "mode" || entry.category === "mode") {
        this.sawModeOption = true
        this.hasModeOption = true
      }
    }
    // Resolve each kind from raw options before filtering so a malformed canonical
    // option is not silently replaced by a valid category alias.
    const picked: Option[] = []
    for (const kind of ["model", "thought_level", "mode"] as const) {
      const rawOption = findConfigOption(raw, kind)
      const parsed = parseOption(rawOption)
      if (parsed) picked.push(parsed)
    }
    this.options = picked
    // Never associate a partial update with the model from a previous receipt.
    const model = this.find("model")
    const thought = this.find("thought_level")
    this.efforts = model && thought && model.id !== thought.id &&
      has(model, model.currentValue) && has(thought, thought.currentValue)
      ? { model: model.currentValue, levels: [...new Set(thought.values.map(v => v.value))] }
      : undefined
    if (this.sawModelOption || this.sawThoughtOption) this.models.current = undefined
    if (this.sawModeOption) this.modes.current = undefined
  }

  private find(kind: Kind): Option | undefined {
    return findConfigOption(this.options, kind) as Option | undefined
  }

  private invalidateKind(kind: Kind): void {
    const option = this.find(kind)
    if (option) this.options = this.options.map((o) => (o === option ? { ...o, currentValue: "" } : o))
  }

  private takeOptions(result: unknown, required: boolean): { raw?: readonly unknown[]; stale: boolean } {
    if (rec(result) && result.configOptions !== undefined && result.configOptions !== null) {
      if (!Array.isArray(result.configOptions)) throw new Error(E.options)
      const raw = result.configOptions
      const incoming = receiptOf(raw)
      const stale = this.receipt !== undefined && (incoming === undefined || incoming < this.receipt)
      if (!stale) this.update(raw)
      return { raw, stale }
    }
    if (required) throw new Error(E.options)
    return { stale: false }
  }

  /** Invalidate config and legacy current values before mutating; honor the reply before checking. */
  private async setOption(
    proc: Pick<AcpProcess, "setConfigOption">,
    sid: string,
    option: Option,
    value: string,
    check: () => void,
    kind: Kind,
  ): Promise<{ stale: boolean }> {
    this.options = this.options.map((o) => (o === option ? { ...o, currentValue: "" } : o))
    if (kind === "mode") this.modes.current = undefined
    else this.models.current = undefined
    const epoch = this.modeEpoch
    check()
    const result = await proc.setConfigOption(sid, option.id, value)
    const receipt = this.takeOptions(result, true)
    if (!receipt.stale) this.applyLegacyFields(result, epoch)
    else if (this.modeEpoch !== epoch) this.reapplyNotifiedMode()
    check()
    if (this.modeConflict()) throw new Error(E.modeMismatch)
    return { stale: receipt.stale }
  }

  private async legacyModel(
    proc: Pick<AcpProcess, "setModel">,
    sid: string,
    target: AcpModelTarget,
    check: () => void,
  ): Promise<void> {
    const acp = target.acpModelId
    this.models.current = undefined
    this.invalidateKind("model")
    this.invalidateKind("thought_level")
    const epoch = this.modeEpoch
    check()
    const before = this.revision
    const result = await proc.setModel(sid, acp)
    const receipt = this.takeOptions(result, false)
    if (!receipt.stale) {
      this.applyLegacyFields(result, epoch)
      if (this.models.current === undefined && this.models.advertised) this.models.current = acp
    } else if (this.modeEpoch !== epoch) {
      this.reapplyNotifiedMode()
    }
    check()
    if (this.modeConflict()) throw new Error(E.modeMismatch)
    if (this.models.current !== undefined && this.models.current !== acp) throw new Error(E.modelNotApplied)
    if ((receipt.raw !== undefined || this.revision !== before) && !this.modelReceiptMatches(target)) {
      if (!receipt.stale) {
        this.invalidateKind("model")
        this.invalidateKind("thought_level")
      }
      this.models.current = undefined
      throw new Error(E.modelNotApplied)
    }
  }

  /** Cached legacy success may skip only if any known config selector agrees; invalidated "" is unknown. */
  private cachedModelMatches(target: AcpModelTarget): boolean {
    if (this.hasModelOption) {
      const model = this.find("model")
      if (!model) return false
      if (model.currentValue !== "" && model.currentValue !== target.baseModelId && model.currentValue !== target.acpModelId) return false
    }
    if (target.thoughtLevel !== undefined && this.hasThoughtOption) {
      const thought = this.find("thought_level")
      if (!thought) return false
      if (thought.currentValue !== "" && thought.currentValue !== target.thoughtLevel) return false
    }
    return true
  }

  private modelReceiptMatches(target: AcpModelTarget): boolean {
    if (target.thoughtLevel !== undefined && this.hasThoughtOption) {
      const thought = this.find("thought_level")
      if (!thought || thought.currentValue !== target.thoughtLevel) return false
    }
    const model = this.find("model")
    if (!model) return !this.hasModelOption
    const current = model.currentValue
    return current === target.baseModelId || current === target.acpModelId
  }

  private async modelOption(
    proc: Pick<AcpProcess, "setConfigOption" | "setModel">,
    sid: string,
    option: Option,
    target: AcpModelTarget,
    check: () => void,
  ): Promise<void> {
    const { acpModelId: acp, baseModelId: base, thoughtLevel: effort } = target
    const baseOk = has(option, base)
    const combinedOk = has(option, acp)
    if (!baseOk && !combinedOk) throw new Error(E.modelValue)
    const hasThought = !!this.find("thought_level")
    // A present but unselectable thought selector is malformed; an absent one may simply
    // be a model without thought support and must not permanently block later switches.
    if (effort !== undefined && !hasThought && this.hasThoughtOption) throw new Error(E.noThought)
    const useCombined = effort !== undefined && !hasThought && combinedOk && acp !== base
    if (effort !== undefined && !hasThought && !useCombined) {
      // A different base can introduce its own selector. Validate the requested
      // level against the post-switch snapshot below before setting it.
      if (acp === base && option.currentValue === base) throw new Error(E.noThought)
      if (acp !== base && this.models.advertised) {
        // Some AGY replies list combined effort IDs only in legacy models while the config
        // option lists base models. Use that exact advertised ID (never retry on RPC errors).
        if (this.configMalformed || !this.models.ids.has(acp)) throw new Error(E.noThought)
        if (this.models.current === acp) {
          if (!this.cachedModelMatches(target)) throw new Error(E.modelNotApplied)
          return
        }
        return this.legacyModel(proc, sid, target, check)
      }
    }
    const modelValue = useCombined ? acp : baseOk ? base : acp
    const applied = (): boolean => {
      const current = this.find("model")
      return !!current && (current.currentValue === modelValue || (effort !== undefined && current.currentValue === acp))
    }
    const legacyOk = (): boolean => this.models.current === undefined || this.models.current === acp
    let sawStale = false
    if (!applied()) {
      const receipt = await this.setOption(proc, sid, option, modelValue, check, "model")
      sawStale ||= receipt.stale
      if (!applied() || !legacyOk()) {
        if (!receipt.stale) {
          this.invalidateKind("model")
          if (!legacyOk()) this.invalidateKind("thought_level")
        }
        if (!legacyOk()) this.models.current = undefined
        throw new Error(E.modelNotApplied)
      }
    }
    if (effort === undefined) {
      if (!legacyOk()) {
        this.models.current = undefined
        this.invalidateKind("model")
        throw new Error(E.modelNotApplied)
      }
      return
    }
    const thought = this.find("thought_level")
    if (!thought && this.find("model")?.currentValue === acp && acp !== base) {
      if (!legacyOk()) {
        this.models.current = undefined
        this.invalidateKind("model")
        throw new Error(E.modelNotApplied)
      }
      return
    }
    if (!thought) throw new Error(E.noThought)
    if (!has(thought, effort)) throw new Error(E.thoughtValue)
    if (thought.currentValue !== effort) {
      const receipt = await this.setOption(proc, sid, thought, effort, check, "thought_level")
      sawStale ||= receipt.stale
      if (this.find("thought_level")?.currentValue !== effort) {
        if (!receipt.stale) this.invalidateKind("thought_level")
        throw new Error(E.thoughtNotApplied)
      }
    }
    const legacyConflict = !legacyOk()
    if (!applied() || legacyConflict) {
      if (legacyConflict) this.models.current = undefined
      if (!sawStale) {
        this.invalidateKind("model")
        if (legacyConflict) this.invalidateKind("thought_level")
      }
      throw new Error(E.modelNotApplied)
    }
  }

  private async modeOption(
    proc: Pick<AcpProcess, "setConfigOption" | "setMode">,
    sid: string,
    option: Option,
    mode: AcpMode,
    check: () => void,
  ): Promise<AcpMode> {
    const chosen = chooseMode(mode, (m) => has(option, m))
    if (!chosen) throw new Error(E.modeValue)
    if (option.currentValue === chosen) {
      if (this.modes.current !== undefined && this.modes.current !== chosen) throw new Error(E.modeMismatch)
      return chosen
    }
    await this.setOption(proc, sid, option, chosen, check, "mode")
    const current = this.find("mode")?.currentValue
    if (!isMode(current)) throw new Error(current === undefined ? E.modeNotApplied : E.modeValue)
    if (current !== chosen) throw new Error(E.modeNotApplied)
    if (this.modes.current !== undefined && this.modes.current !== chosen) throw new Error(E.modeMismatch)
    return current
  }
}
