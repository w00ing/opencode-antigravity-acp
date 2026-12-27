import { describe, expect, test } from "bun:test"
import { AcpSessionConfig as Cfg, findConfigOption, markConfigReceipt, selectValues } from "../src/acp-config.js"

type J = Record<string, any>
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v))
const vals = (xs: string[]) => xs.map((value) => ({ value, name: value.toUpperCase() }))
const model = (cur = "m1", xs = ["m1", "m2"], extra: J = {}): J => ({ id: "model", name: "Model", category: "model", type: "select", currentValue: cur, ...extra, options: vals(xs) })
const thought = (cur = "low", xs = ["low", "high"]): J => ({ id: "thought_level", name: "Thinking", category: "thought_level", type: "select", currentValue: cur, options: vals(xs) })
const mode = (cur: string, xs: string[], extra: J = {}): J => ({ id: "mode", name: "Mode", category: "mode", type: "select", currentValue: cur, ...extra, options: vals(xs) })
const t = (base = "m2", level?: string) => ({ baseModelId: base, acpModelId: level ? `${base}-${level}` : base, thoughtLevel: level })
const ck = () => {}
const stop = (f: { s: boolean }) => { if (f.s) throw new Error("superseded") }

class Proc {
  calls: string[] = []
  cfg: J[]
  h: Record<string, (...a: any[]) => any> = {}
  constructor(cfg: J[] = []) { this.cfg = cfg }
  async setConfigOption(_s: string, id: string, v: string) {
    this.calls.push(`cfg:${id}=${v}`)
    if (this.h.cfg) return this.h.cfg(id, v)
    const n = clone(this.cfg); const o = n.find((x) => x.id === id); if (o) o.currentValue = v
    this.cfg = n; return { configOptions: clone(n) }
  }
  async setModel(_s: string, m: string) { this.calls.push(`model:${m}`); return this.h.model ? this.h.model(m) : {} }
  async setMode(_s: string, m: string) { this.calls.push(`mode:${m}`); return this.h.mode ? this.h.mode(m) : {} }
}

describe("selectValues", () => {
  test("flat, omitted type, legacy name, grouped flattening", () => {
    expect(selectValues(model("m1", ["m1", "m2"], { type: "select" }))).toEqual(vals(["m1", "m2"]))
    expect(selectValues({ id: "thought_level", options: [{ value: "low" }, { value: "high", name: "High" }] })).toEqual([{ value: "low", name: "low" }, { value: "high", name: "High" }])
    const grouped = { type: "select", options: [{ group: "a", name: "A", options: [{ value: "m1", name: "M1" }] }, { group: "b", name: "B", options: [{ value: "m2", name: "M2", description: "x" }] }] }
    expect(selectValues(grouped)).toEqual(vals(["m1", "m2"]))
  })
  test.each([
    ["boolean", { type: "boolean", options: [{ value: "m1", name: "M1" }] }],
    ["unknown type", { type: "radio", options: [{ value: "m1", name: "M1" }] }],
    ["null type", { type: null, options: [{ value: "m1", name: "M1" }] }],
    ["missing options", { id: "model" }],
    ["empty options", { options: [] }],
    ["bad value", { options: [{ value: 1, name: "M1" }] }],
    ["bad name", { options: [{ value: "m1", name: 2 }] }],
    ["mixed flat/group", { options: [{ value: "m1", name: "M1" }, { group: "g", name: "G", options: [] }] }],
    ["malformed group", { options: [{ group: "g", options: [] }] }],
    ["nested group", { options: [{ group: "g", name: "G", options: [{ group: "h", name: "H", options: [] }] }] }],
  ])("ignores %s without coercion", (_name, input) => { expect(selectValues(input)).toEqual([]) })
})

describe("model configOptions", () => {
  test("sets model then effort, honoring complete dependent thought choices", async () => {
    const opts = [model("m1", ["m1", "m2"]), thought("low", ["low", "medium"])]
    const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    p.h.cfg = (id: string, v: string) => {
      p.cfg = id === "model" ? [model(v, ["m1", "m2"]), thought("low", ["low", "high"])] : [model("m2", ["m1", "m2"]), thought(v, ["low", "high"])]
      return { configOptions: clone(p.cfg) }
    }
    await cfg.applyModel(p, "s", t("m2", "high"), ck)
    expect(p.calls).toEqual(["cfg:model=m2", "cfg:thought_level=high"])
    p.calls = []
    await expect(cfg.applyModel(p, "s", t("m2", "medium"), ck)).rejects.toThrow("ACP thought level is not available for this model.")
    expect(p.calls).toEqual([])
  })
  test("skips current values; category/custom ids, grouped values", async () => {
    const same = new Cfg({ configOptions: [model("m2-high", ["m1", "m2-high"]), thought("high")] }); const p0 = new Proc()
    await same.applyModel(p0, "s", t("m2", "high"), ck); expect(p0.calls).toEqual([])
    const opts = [
      { id: "custom", name: "Custom", category: "model", type: "select", currentValue: "wrong", options: vals(["wrong"]) },
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ group: "g", name: "G", options: vals(["m1", "m2"]) }] },
      { id: "reasoning", name: "Reasoning", category: "thought_level", type: "select", currentValue: "low", options: vals(["low", "high"]) },
    ]
    const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    await cfg.applyModel(p, "s", t("m2", "high"), ck)
    expect(p.calls).toEqual(["cfg:model=m2", "cfg:reasoning=high"])
  })
  test("exact combined selectable target works when both base and combined are advertised without thought_level", async () => {
    const opts = [model("m1", ["m1", "m2", "m2-high"])]
    const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    await cfg.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual(["cfg:model=m2-high"])
  })
  test("discovers thought_level added by a model switch, and supports combined-only target", async () => {
    const opts = [model("m1", ["m1", "m2"])]; const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    p.h.cfg = (id: string, v: string) => {
      p.cfg = id === "model" ? [model(v, ["m1", "m2"]), thought("low", ["low", "high"])] : [model("m2", ["m1", "m2"]), thought(v, ["low", "high"])]
      return { configOptions: clone(p.cfg) }
    }
    await cfg.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual(["cfg:model=m2", "cfg:thought_level=high"])
    const only = [model("m1", ["m1", "m2-high"])]; const cfg2 = new Cfg({ configOptions: only }); const p2 = new Proc(only)
    await cfg2.applyModel(p2, "s", t("m2", "high"), ck); expect(p2.calls).toEqual(["cfg:model=m2-high"])
  })
  test("explicit config-only thoughtLevel targets may reuse acpModelId===baseModelId; legacy-only sessions reject before mutation", async () => {
    const withThought = [model("m1", ["m1", "m2"]), thought("low", ["low", "high"])]
    const cfg = new Cfg({ configOptions: withThought }); const p = new Proc(withThought)
    await cfg.applyModel(p, "s", { acpModelId: "m2", baseModelId: "m2", thoughtLevel: "high" }, ck)
    expect(p.calls).toEqual(["cfg:model=m2", "cfg:thought_level=high"])
    for (const setup of [{}, { models: { currentModelId: "m2", availableModels: [{ modelId: "m2" }] } }]) {
      const c = new Cfg(setup); const q = new Proc()
      await expect(c.applyModel(q, "s", { acpModelId: "m2", baseModelId: "m2", thoughtLevel: "high" }, ck)).rejects.toThrow("ACP session does not advertise a selectable thought level option.")
      expect(q.calls).toEqual([])
    }
  })
  test("Neon #4: a config-only effort must be advertised after switching from a model without a selector", async () => {
    for (const level of ["high", "unknown"]) {
      const cfg = new Cfg({ configOptions: [model()] })
      const p = new Proc()
      p.h.cfg = (id, value) => ({ configOptions: [model("m2"), thought(id === "model" ? "low" : value)] })
      const applied = cfg.applyModel(p, "s", { ...t("m2"), thoughtLevel: level }, ck)
      if (level === "high") {
        await applied
        expect(p.calls).toEqual(["cfg:model=m2", "cfg:thought_level=high"])
      } else {
        await expect(applied).rejects.toThrow("ACP thought level is not available for this model.")
        expect(p.calls).toEqual(["cfg:model=m2"])
      }
    }
  })
  test("Neon #4: advertised efforts require both valid current selections in one receipt", () => {
    const cfg = new Cfg({ configOptions: [model(), thought()] })
    for (const options of [[thought()], [model()], [model("unknown"), thought()], [model(), thought("unknown")]]) {
      cfg.update(options)
      expect(cfg.advertisedEfforts).toBeUndefined()
    }
    cfg.update([model(), thought("low", ["low", "high", "low"])])
    expect(cfg.advertisedEfforts).toEqual({ model: "m1", levels: ["low", "high"] })
  })
  test("accurate refusals and RPC failures leave no mutation/fallback", async () => {
    const opts = [model("m2", ["m1", "m2"]), thought("low", ["low"])]; const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    await expect(cfg.applyModel(p, "s", { acpModelId: "m2-high", baseModelId: "m2", thoughtLevel: "  " }, ck)).rejects.toThrow("ACP model target is invalid.")
    await expect(cfg.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP thought level is not available for this model.")
    await expect(cfg.applyModel(p, "s", t("ghost"), ck)).rejects.toThrow("ACP model is not available for this session.")
    expect(p.calls).toEqual([])
    const cfg2 = new Cfg({ configOptions: [model("m1", ["m1", "m2"])], models: { availableModels: [{ modelId: "m2" }] } })
    const p2 = new Proc(); p2.h.cfg = async () => { throw new Error("ACP code 429 quota") }
    await expect(cfg2.applyModel(p2, "s", t("m2"), ck)).rejects.toThrow("ACP code 429 quota")
    expect(p2.calls).toEqual(["cfg:model=m2"])
  })
  test("unknown/malformed model options never trigger legacy set_model; bad RPC replies reject", async () => {
    for (const bad of [{ type: "boolean", currentValue: true }, { type: "select", currentValue: "m1", options: [{ value: 1, name: "M1" }] }]) {
      const cfg = new Cfg({ configOptions: [{ id: "model", name: "Model", ...bad }] }); const p = new Proc()
      await expect(cfg.applyModel(p, "s", t("m1"), ck)).rejects.toThrow("ACP session does not advertise a selectable model option.")
      expect(p.calls).toEqual([])
    }
    const cfg = new Cfg({ configOptions: [model("m1"), thought("low")] })
    const p = new Proc(); p.h.cfg = () => ({})
    await expect(cfg.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP session did not return its configuration options.")
    const p2 = new Proc(); p2.h.cfg = () => ({ configOptions: [model("m1"), thought("low")] })
    await expect(cfg.applyModel(p2, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    const p3 = new Proc(); p3.h.cfg = () => ({ configOptions: [model("m2"), thought("low")] })
    await expect(cfg.applyModel(p3, "s", t("m2", "high"), ck)).rejects.toThrow("ACP thought level change was not applied.")
  })
})

describe("legacy models and actual AGY metadata", () => {
  test("uses exact combined ID advertised in legacy models when configOptions list only base models", async () => {
    const setup = { configOptions: [model("m1", ["m1", "m2"])], models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2" }, { modelId: "m2-high" }] } }
    const cfg = new Cfg(setup); const p = new Proc(setup.configOptions)
    await cfg.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual(["model:m2-high"])
    await cfg.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual(["model:m2-high"]) // authoritative success for advertised model
  })
  test("rejects unavailable combined ID and propagates legacy RPC errors without retry", async () => {
    const setup = { configOptions: [model("m1", ["m1", "m2"])], models: { availableModels: [{ modelId: "m2" }] } }
    const cfg = new Cfg(setup); const p = new Proc(setup.configOptions)
    await expect(cfg.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP session does not advertise a selectable thought level option.")
    expect(p.calls).toEqual([])
    p.h.model = async () => { throw new Error("timeout") }
    const cfg2 = new Cfg({ configOptions: [model("m1", ["m1", "m2"])], models: { availableModels: [{ modelId: "m2-high" }] } })
    await expect(cfg2.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("timeout"); expect(p.calls).toEqual(["model:m2-high"])
  })
  test("legacy advertising, no metadata fallback, invalid/empty/advertised-only checks", async () => {
    const ok = new Cfg({ models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2-high" }] } })
    const p = new Proc(); await ok.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual(["model:m2-high"])
    const cur = new Cfg({ models: { currentModelId: "m2-high", availableModels: [{ modelId: "m2-high" }] } })
    const p0 = new Proc(); await cur.applyModel(p0, "s", t("m2", "high"), ck); expect(p0.calls).toEqual([])
    for (const setup of [{}, { models: null }, undefined]) {
      const cfg = new Cfg(setup); const q = new Proc()
      await cfg.applyModel(q, "s", t("m2", "high"), ck); await cfg.applyModel(q, "s", t("m2", "high"), ck)
      expect(q.calls).toEqual(["model:m2-high", "model:m2-high"]) // no stale cache without legacy metadata
    }
    const bad = [{ availableModels: [{ modelId: "m2" }] }, { availableModels: [] }, { availableModels: "bad" }, { currentModelId: "m2-high" }]
    for (const models of bad) {
      const q = new Proc(); await expect(new Cfg({ models }).applyModel(q, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model is not available for this session.")
      expect(q.calls).toEqual([])
    }
  })
  test("supersession/failure never leaves a stale legacy current model (A→B superseded, C wants A; B fails)", async () => {
    const setup = { models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2" }, { modelId: "m3" }] } }
    const cfg = new Cfg(setup); const p = new Proc(); const f = { s: false }
    p.h.model = (m: string) => { if (m === "m2") f.s = true; return {} }
    await expect(cfg.applyModel(p, "s", t("m2"), () => stop(f))).rejects.toThrow("superseded")
    await cfg.applyModel(p, "s", t("m1"), ck) // must not skip because A was cached before superseded B applied
    expect(p.calls).toEqual(["model:m2", "model:m1"])
    p.calls = []; p.h.model = (m: string) => { if (m === "m2") throw new Error("network"); return {} }
    await expect(cfg.applyModel(p, "s", t("m2"), ck)).rejects.toThrow("network")
    await cfg.applyModel(p, "s", t("m1"), ck); expect(p.calls).toEqual(["model:m2", "model:m1"])
    const q = new Proc(); q.h.model = () => ({ models: { currentModelId: "m3" } })
    await expect(cfg.applyModel(q, "s", t("m2"), ck)).rejects.toThrow("ACP model change was not applied.")
  })
})

describe("modes", () => {
  test("config option: Auto fallback to default, actual must match chosen, skip current", async () => {
    const opts = [mode("plan", ["default", "accept-edits", "plan"])]; const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    expect(await cfg.applyMode(p, "s", "auto", ck)).toBe("default"); expect(p.calls).toEqual(["cfg:mode=default"])
    p.calls = []; expect(await cfg.applyMode(p, "s", "default", ck)).toBe("default"); expect(p.calls).toEqual([])
    p.calls = []; p.h.cfg = () => ({ configOptions: [mode("auto", ["auto", "default", "plan", "accept-edits"])] })
    await expect(cfg.applyMode(p, "s", "plan", ck)).rejects.toThrow("ACP mode change was not applied.") // Auto is not Plan
    const avail = [mode("default", ["auto", "default", "plan"])]; const cfg2 = new Cfg({ configOptions: avail }); const p2 = new Proc(avail)
    expect(await cfg2.applyMode(p2, "s", "auto", ck)).toBe("auto"); expect(p2.calls).toEqual(["cfg:mode=auto"])
    p2.calls = []; expect(await cfg2.applyMode(p2, "s", "auto", ck)).toBe("auto"); expect(p2.calls).toEqual([])
  })
  test("config option refusals/errors: unavailable, missing default, invalid/missing reply, unknown type", async () => {
    const cfg = new Cfg({ configOptions: [mode("default", ["accept-edits", "default"])] }); const p = new Proc()
    await expect(cfg.applyMode(p, "s", "plan", ck)).rejects.toThrow("ACP mode is not available for this session.")
    await expect(cfg.applyMode(p, "s", "yolo" as any, ck)).rejects.toThrow("ACP mode is not available for this session.")
    const noDefault = new Cfg({ configOptions: [mode("plan", ["accept-edits", "plan"])] })
    await expect(noDefault.applyMode(p, "s", "auto", ck)).rejects.toThrow("ACP mode is not available for this session.")
    expect(p.calls).toEqual([])
    const c = new Cfg({ configOptions: [mode("default", ["default", "plan"])] }); const q = new Proc()
    q.h.cfg = () => ({ configOptions: [{ ...mode("ask", ["default", "plan"]), currentValue: "ask" }] })
    await expect(c.applyMode(q, "s", "plan", ck)).rejects.toThrow("ACP mode is not available for this session.")
    q.h.cfg = () => ({}); await expect(c.applyMode(q, "s", "plan", ck)).rejects.toThrow("ACP session did not return its configuration options.")
    const unk = new Cfg({ configOptions: [{ id: "mode", name: "Mode", type: "boolean", currentValue: true }] }); const u = new Proc()
    await expect(unk.applyMode(u, "s", "default", ck)).rejects.toThrow("ACP session does not advertise a selectable mode option.")
    expect(u.calls).toEqual([])
  })
  test("config option supports grouped modes, category ids and exact-id preference", async () => {
    const opts = [
      { id: "permissions", name: "Mode", category: "mode", type: "select", currentValue: "plan", options: vals(["plan"]) },
      { id: "mode", name: "Mode", category: "mode", type: "select", currentValue: "default", options: [{ group: "g", name: "G", options: vals(["default", "plan"]) }] },
    ]
    const cfg = new Cfg({ configOptions: opts }); const p = new Proc(opts)
    expect(await cfg.applyMode(p, "s", "plan", ck)).toBe("plan"); expect(p.calls).toEqual(["cfg:mode=plan"])
    const cat = [{ id: "permissions", name: "Mode", category: "mode", type: "select", currentValue: "default", options: vals(["default", "plan"]) }]
    const cfg2 = new Cfg({ configOptions: cat }); const p2 = new Proc(cat)
    expect(await cfg2.applyMode(p2, "s", "plan", ck)).toBe("plan"); expect(p2.calls).toEqual(["cfg:permissions=plan"])
  })
  test("legacy modes: advertised respect, Auto fallback, skip, refusal/malformed, no metadata, unexpected actual", async () => {
    const setup = { modes: { currentModeId: "plan", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] } }
    const cfg = new Cfg(setup); const p = new Proc()
    expect(await cfg.applyMode(p, "s", "auto", ck)).toBe("default"); expect(p.calls).toEqual(["mode:default"])
    p.calls = []; expect(await cfg.applyMode(p, "s", "default", ck)).toBe("default"); expect(p.calls).toEqual([])
    await expect(cfg.applyMode(p, "s", "accept-edits", ck)).rejects.toThrow("ACP mode is not available for this session.")
    for (const modes of [{ availableModes: [] }, { availableModes: "bad" }, { currentModeId: "default" }, "bad"]) {
      const q = new Proc(); await expect(new Cfg({ modes }).applyMode(q, "s", "plan", ck)).rejects.toThrow("ACP mode is not available for this session.")
      expect(q.calls).toEqual([])
    }
    for (const s of [{}, { modes: null }, undefined]) {
      const q = new Proc(); expect(await new Cfg(s).applyMode(q, "s", "auto", ck)).toBe("auto"); expect(q.calls).toEqual(["mode:auto"])
      const q2 = new Proc(); expect(await new Cfg(s).applyMode(q2, "s", "auto", ck)).toBe("auto")
    }
    const p2 = new Proc(); p2.h.mode = () => ({ modes: { currentModeId: "default", availableModes: [{ id: "default" }] } })
    const c2 = new Cfg({ modes: { availableModes: [{ id: "auto" }, { id: "default" }], currentModeId: "default" } })
    await expect(c2.applyMode(p2, "s", "auto", ck)).rejects.toThrow("ACP mode change was not applied."); expect(p2.calls).toEqual(["mode:auto"])
    p2.calls = []; await expect(c2.applyMode(p2, "s", "plan", ck)).rejects.toThrow("ACP mode is not available for this session."); expect(p2.calls).toEqual([])
    const p3 = new Proc(); p3.h.mode = () => { throw new Error("Auto unavailable") }
    await expect(new Cfg({}).applyMode(p3, "s", "auto", ck)).rejects.toThrow("Auto unavailable"); expect(p3.calls).toEqual(["mode:auto"])
  })
})

describe("supersession and updates", () => {
  test("check stops before RPC and between RPCs while honoring the completed response", async () => {
    const opts = [model("m1", ["m1", "m2"]), thought("low", ["low", "high"]), mode("default", ["default", "plan"])]
    const p = new Proc(opts); const cfg = new Cfg({ configOptions: opts }); const f = { s: true }
    await expect(cfg.applyModel(p, "s", t("m2", "high"), () => stop(f))).rejects.toThrow("superseded")
    await expect(cfg.applyMode(p, "s", "plan", () => stop(f))).rejects.toThrow("superseded")
    expect(p.calls).toEqual([])
    f.s = false
    p.h.cfg = (id: string, v: string) => { if (id === "model") f.s = true; return { configOptions: [model(id === "model" ? v : "m2", ["m1", "m2"]), thought("low", ["low", "high"])] } }
    await expect(cfg.applyModel(p, "s", t("m2", "high"), () => stop(f))).rejects.toThrow("superseded")
    expect(p.calls).toEqual(["cfg:model=m2"])
    p.calls = []; f.s = false; p.h.cfg = (id: string, v: string) => ({ configOptions: [model("m2", ["m1", "m2"]), thought(id === "thought_level" ? v : "low", ["low", "high"])] })
    await cfg.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual(["cfg:thought_level=high"])
    const cm = new Cfg({ configOptions: [mode("default", ["default", "plan"])] })
    p.calls = []; f.s = false; p.h.cfg = (id: string, v: string) => { if (id === "mode") f.s = true; return { configOptions: [mode(id === "mode" ? v : "default", ["default", "plan"])] } }
    await expect(cm.applyMode(p, "s", "plan", () => stop(f))).rejects.toThrow("superseded"); expect(p.calls).toEqual(["cfg:mode=plan"])
  })
  test("update replacement is validated and stale options never fall back to legacy mutation", async () => {
    const cfg = new Cfg({ configOptions: [model("m1", ["m1", "m2"])] })
    expect(() => cfg.update("bad")).toThrow("ACP session configuration options are invalid.")
    cfg.update([mode("default", ["default"])]); const p = new Proc()
    await expect(cfg.applyModel(p, "s", t("m2"), ck)).rejects.toThrow("ACP session does not advertise a selectable model option.")
    expect(p.calls).toEqual([])
  })
})

describe("shared option lookup, receipts, and mode assertion", () => {
  test("findConfigOption returns raw exact id first, then category, without mutation", () => {
    const exact = { id: "model", category: "mode", raw: true }
    const category = { id: "custom", category: "model" }
    const opts = [category, exact]
    expect(findConfigOption(opts, "model")).toBe(exact)
    expect(findConfigOption([category], "model")).toBe(category)
    expect(findConfigOption(opts, "mode")).toBe(exact)
    expect(findConfigOption("bad", "model")).toBeUndefined()
    expect(findConfigOption([null, "bad"], "model")).toBeUndefined()
    expect(opts).toEqual([category, exact])
  })
  test("receipts do not mutate frozen arrays; older snapshots are discarded; newest list validates in both wire orders", async () => {
    const frozen = Object.freeze([model("m1")]); markConfigReceipt(frozen)
    expect(Object.isFrozen(frozen)).toBe(true)
    const older = [model("m1", ["m1", "m2"]), thought("low")]
    const newer = [model("m2", ["m1", "m2"]), thought("high")]
    markConfigReceipt(older); markConfigReceipt(newer)
    const cfg = new Cfg({ configOptions: [model("m1"), thought("low")] })
    cfg.update(newer); cfg.update(older) // stamped older is discarded
    const p = new Proc([model("m2"), thought("high")])
    await cfg.applyModel(p, "s", t("m2", "high"), ck); expect(p.calls).toEqual([])

    // Wire order reply then notification: notification (newer) wins and is validated.
    const setup1 = [model("m1", ["m1", "m2"]), thought("low", ["low", "high"])]; markConfigReceipt(setup1)
    const c1 = new Cfg({ configOptions: setup1 }); const p1 = new Proc(setup1)
    const reply1 = [model("m2", ["m1", "m2"]), thought("high")]; markConfigReceipt(reply1)
    const note1 = [model("m1", ["m1", "m2"]), thought("high")]; markConfigReceipt(note1)
    p1.h.cfg = () => { c1.update(note1); return { configOptions: reply1 } }
    await expect(c1.applyModel(p1, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    expect(p1.calls).toEqual(["cfg:model=m2"])

    // Reverse wire order: notification older, reply newer -> reply is newest and validates.
    const setup2 = [model("m1", ["m1", "m2"]), thought("low", ["low", "high"])]; markConfigReceipt(setup2)
    const c2 = new Cfg({ configOptions: setup2 }); const p2 = new Proc(setup2)
    const note2 = [model("m1", ["m1", "m2"]), thought("low")]; markConfigReceipt(note2)
    const reply2 = [model("m2", ["m1", "m2"]), thought("high")]; markConfigReceipt(reply2)
    p2.h.cfg = () => { c2.update(note2); return { configOptions: reply2 } }
    await c2.applyModel(p2, "s", t("m2", "high"), ck)
    expect(p2.calls).toEqual(["cfg:model=m2"])
  })
  test("assertMode verifies modern, vanished/malformed, legacy current, and metadata-free sessions", async () => {
    const opts = [mode("plan", ["default", "plan"], {})]
    const cfg = new Cfg({ configOptions: opts })
    expect(() => cfg.assertMode("plan")).not.toThrow()
    expect(() => cfg.assertMode("default")).toThrow("ACP session mode could not be verified.")
    const vanished = new Cfg({ configOptions: opts }); vanished.update([model("m1")])
    expect(() => vanished.assertMode("plan")).toThrow("ACP session mode could not be verified.")
    const malformed = new Cfg({ configOptions: [{ id: "mode", name: "Mode", type: "boolean", currentValue: true }] })
    expect(() => malformed.assertMode("default")).toThrow("ACP session mode could not be verified.")
    const mixed = new Cfg({ configOptions: [mode("default", ["default", "auto"])], modes: { currentModeId: "auto" } })
    expect(() => mixed.assertMode("default")).toThrow("ACP session mode could not be verified.")
    const legacy = new Cfg({ modes: { currentModeId: "plan", availableModes: [{ id: "plan" }] } })
    expect(() => legacy.assertMode("plan")).not.toThrow()
    expect(() => legacy.assertMode("default")).toThrow("ACP session mode could not be verified.")
    const free = new Cfg({}); expect(() => free.assertMode("auto")).not.toThrow()
    const explicit = new Cfg({}); const p = new Proc()
    p.h.mode = () => ({ modes: { currentModeId: "plan" } })
    expect(await explicit.applyMode(p, "s", "plan", ck)).toBe("plan")
    expect(() => explicit.assertMode("plan")).not.toThrow()
    expect(() => explicit.assertMode("default")).toThrow("ACP session mode could not be verified.")
    const switched = new Cfg({ modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "auto" }] } })
    const p2 = new Proc(); p2.h.model = () => ({ modes: { currentModeId: "auto" } })
    await switched.applyModel(p2, "s", t("m1"), ck)
    expect(() => switched.assertMode("default")).toThrow("ACP session mode could not be verified.")
    expect(() => switched.assertMode("auto")).not.toThrow()
  })
})

describe("mixed protocol, contradictory replies, and legacy guards", () => {
  test("A→B→A mixed legacy combined reply {} does not leave configOptions stale; invalidation on failure", async () => {
    const setup = { configOptions: [model("m1", ["m1", "m2"])], models: { currentModelId: "m1", availableModels: [{ modelId: "m1" }, { modelId: "m2-high" }] } }
    const cfg = new Cfg(setup); const p = new Proc(setup.configOptions)
    await cfg.applyModel(p, "s", t("m2", "high"), ck) // legacy set_model, reply {}
    await cfg.applyModel(p, "s", t("m1"), ck) // config model current was invalidated, so restore runs
    expect(p.calls).toEqual(["model:m2-high", "cfg:model=m1"])
    p.calls = []
    const cfg2 = new Cfg(setup); const p2 = new Proc(setup.configOptions)
    p2.h.model = async () => { throw new Error("network") }
    await expect(cfg2.applyModel(p2, "s", t("m2", "high"), ck)).rejects.toThrow("network")
    p2.h.model = undefined
    await cfg2.applyModel(p2, "s", t("m1"), ck)
    expect(p2.calls).toEqual(["model:m2-high", "cfg:model=m1"])
    // Notification after legacy success clears the cached legacy current model (no stale skip).
    const cfg3 = new Cfg(setup); const p3 = new Proc(setup.configOptions)
    await cfg3.applyModel(p3, "s", t("m2", "high"), ck); cfg3.update([model("m1")])
    await cfg3.applyModel(p3, "s", t("m2", "high"), ck)
    expect(p3.calls).toEqual(["model:m2-high", "model:m2-high"])
    // Failed config mutation invalidates its own current value.
    const cfg4 = new Cfg({ configOptions: [model("m1", ["m1", "m2"])] }); const p4 = new Proc([model("m1", ["m1", "m2"])])
    p4.h.cfg = async () => { throw new Error("quota") }
    await expect(cfg4.applyModel(p4, "s", t("m2"), ck)).rejects.toThrow("quota")
    p4.h.cfg = undefined; await cfg4.applyModel(p4, "s", t("m1"), ck)
    expect(p4.calls).toEqual(["cfg:model=m2", "cfg:model=m1"])
  })
  test("legacy model receipt preserves startup mode verification alongside effort", async () => {
    const cfg = new Cfg({ models: { availableModels: [{ modelId: "m2-high" }] } })
    const p = new Proc()
    p.h.mode = () => ({ configOptions: [mode("plan", ["plan", "default"])] })
    const chosen = await cfg.applyMode(p, "s", "plan", ck)
    cfg.assertMode(chosen)
    p.h.model = () => ({ configOptions: [model("m2"), thought("high"), mode("default", ["plan", "default"])] })
    await cfg.applyModel(p, "s", t("m2", "high"), ck)
    expect(() => cfg.assertMode(chosen)).toThrow("ACP session mode could not be verified.")
  })
  test("legacy setters reject contradictory returned configOptions without legacy current fields", async () => {
    const legacy = () => new Cfg({ models: { availableModels: [{ modelId: "m2-high" }] } })
    const badModel = new Proc(); badModel.h.model = () => ({ configOptions: [model("m1")] })
    await expect(legacy().applyModel(badModel, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    const wrongEffort = new Proc(); wrongEffort.h.model = () => ({ configOptions: [model("m2"), thought("low")] })
    await expect(legacy().applyModel(wrongEffort, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    const goodEffort = new Proc(); goodEffort.h.model = () => ({ configOptions: [model("m2"), thought("high")] })
    await legacy().applyModel(goodEffort, "s", t("m2", "high"), ck)
    const exact = new Proc(); exact.h.model = () => ({ configOptions: [model("m2-high")] })
    await legacy().applyModel(exact, "s", t("m2", "high"), ck)
    const baseNoEffort = new Proc(); baseNoEffort.h.model = () => ({ configOptions: [model("m2")] })
    await legacy().applyModel(baseNoEffort, "s", t("m2", "high"), ck)
    const legacyMode = new Cfg({ modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] } })
    const badMode = new Proc(); badMode.h.mode = () => ({ configOptions: [mode("default", ["default", "plan"])] })
    await expect(legacyMode.applyMode(badMode, "s", "plan", ck)).rejects.toThrow("ACP session mode could not be verified.")
    expect(() => legacyMode.assertMode("plan")).toThrow("ACP session mode could not be verified.")
    const goodMode = new Proc(); goodMode.h.mode = () => ({ configOptions: [mode("plan", ["default", "plan"])] })
    const lm2 = new Cfg({ modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "plan" }] } })
    expect(await lm2.applyMode(goodMode, "s", "plan", ck)).toBe("plan"); expect(() => lm2.assertMode("plan")).not.toThrow()
  })
  test("malformed configOptions, empty wrappers, and malformed thought selectors block legacy mutation", async () => {
    for (const setup of [{ configOptions: "bad", models: { availableModels: [{ modelId: "m2-high" }] } }, { configOptions: [null], models: { availableModels: [{ modelId: "m2-high" }] } }]) {
      const p = new Proc(); await expect(new Cfg(setup).applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP session does not advertise a selectable model option.")
      expect(p.calls).toEqual([])
    }
    const badMode = new Cfg({ configOptions: {}, modes: { availableModes: [{ id: "default" }] } }); const pm = new Proc()
    await expect(badMode.applyMode(pm, "s", "default", ck)).rejects.toThrow("ACP session does not advertise a selectable mode option.")
    expect(pm.calls).toEqual([])
    for (const wrapper of [{ models: {} }, { models: { availableModels: [] } }]) {
      const p = new Proc(); await expect(new Cfg(wrapper).applyModel(p, "s", t("m1"), ck)).rejects.toThrow("ACP model is not available for this session.")
      expect(p.calls).toEqual([])
    }
    const emptyMode = new Cfg({ modes: {} }); const pe = new Proc()
    await expect(emptyMode.applyMode(pe, "s", "default", ck)).rejects.toThrow("ACP mode is not available for this session.")
    expect(pe.calls).toEqual([])
    for (const badThought of [{ id: "thought_level", name: "Thinking", type: "boolean", currentValue: true }, { id: "thought_level", name: "Thinking", type: "select", currentValue: "low", options: [] }]) {
      const setup = { configOptions: [model("m1", ["m1", "m2"]), badThought], models: { availableModels: [{ modelId: "m2-high" }] } }
      const p = new Proc(); await expect(new Cfg(setup).applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP session does not advertise a selectable thought level option.")
      expect(p.calls).toEqual([])
    }
    const pResume = new Proc(); await new Cfg({}).applyModel(pResume, "s", t("m2", "high"), ck)
    expect(pResume.calls).toEqual(["model:m2-high"])
  })
})

describe("setter fields, updateMode, and selector resolution", () => {
  test("updateMode updates observed mode, invalidates cache, and fails closed on malformed/unadvertised modes", async () => {
    const cfg = new Cfg({ configOptions: [mode("default", ["default", "auto"])] })
    cfg.updateMode("auto")
    expect(() => cfg.assertMode("auto")).not.toThrow()
    expect(() => cfg.assertMode("default")).toThrow("ACP session mode could not be verified.")
    cfg.updateMode("bogus")
    expect(() => cfg.assertMode("auto")).toThrow("ACP session mode could not be verified.")
    expect(() => cfg.assertMode("default")).toThrow("ACP session mode could not be verified.")
    const unadvertised = new Cfg({ configOptions: [mode("default", ["default", "auto"])] })
    unadvertised.updateMode("plan")
    expect(() => unadvertised.assertMode("auto")).toThrow("ACP session mode could not be verified.")
    const legacy = new Cfg({ modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "auto" }] } })
    legacy.updateMode("auto"); expect(() => legacy.assertMode("default")).toThrow("ACP session mode could not be verified.")
    expect(() => legacy.assertMode("auto")).not.toThrow(); legacy.updateMode(null)
    expect(() => legacy.assertMode("auto")).toThrow("ACP session mode could not be verified.")
    const free = new Cfg({}); free.updateMode("plan"); expect(() => free.assertMode("plan")).not.toThrow()
    expect(() => free.assertMode("default")).toThrow("ACP session mode could not be verified.")
    free.updateMode(42); expect(() => free.assertMode("plan")).toThrow("ACP session mode could not be verified.")
    // Notification during a config model RPC wins over the reply's stale mode selector.
    const mid = new Cfg({ configOptions: [model("m1", ["m1", "m2"]), mode("default", ["default", "auto"])] })
    const mp = new Proc()
    mp.h.cfg = () => { mid.updateMode("auto"); return { configOptions: [model("m2", ["m1", "m2"]), mode("default", ["default", "auto"])] } }
    await mid.applyModel(mp, "s", t("m2"), ck)
    expect(() => mid.assertMode("default")).toThrow("ACP session mode could not be verified.")
    expect(() => mid.assertMode("auto")).not.toThrow()
    // Notification during a legacy model RPC wins over contradictory reply mode fields.
    const lmid = new Cfg({ modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "auto" }] } })
    const lp = new Proc(); lp.h.model = () => { lmid.updateMode("auto"); return { modes: { currentModeId: "default" } } }
    await lmid.applyModel(lp, "s", t("m1"), ck)
    expect(() => lmid.assertMode("default")).toThrow("ACP session mode could not be verified.")
    expect(() => lmid.assertMode("auto")).not.toThrow()
  })
  test("every setter honors returned legacy model/mode fields and fails closed on contradictions", async () => {
    // set_config_option model reply: legacy modes.currentModeId conflicts with config mode default.
    const c1 = new Cfg({ configOptions: [model("m1", ["m1", "m2"]), mode("default", ["default", "auto"])] })
    const p1 = new Proc()
    p1.h.cfg = () => ({ configOptions: [model("m2", ["m1", "m2"]), mode("default", ["default", "auto"])], modes: { currentModeId: "auto" } })
    await expect(c1.applyModel(p1, "s", t("m2"), ck)).rejects.toThrow("ACP session mode could not be verified.")
    expect(() => c1.assertMode("default")).toThrow("ACP session mode could not be verified.")
    expect(() => c1.assertMode("auto")).toThrow("ACP session mode could not be verified.")
    // set_config_option model reply: legacy models.currentModelId conflicts with target.
    const c2 = new Cfg({ configOptions: [model("m1", ["m1", "m2"])] })
    const p2 = new Proc()
    p2.h.cfg = () => ({ configOptions: [model("m2", ["m1", "m2"])], models: { currentModelId: "m1" } })
    await expect(c2.applyModel(p2, "s", t("m2"), ck)).rejects.toThrow("ACP model change was not applied.")
    p2.cfg = [model("m2", ["m1", "m2"])]; p2.calls = []; p2.h.cfg = undefined
    await c2.applyModel(p2, "s", t("m2"), ck); expect(p2.calls).toEqual(["cfg:model=m2"])
    // set_config_option mode reply carries legacy models.currentModelId, honored by later model skip.
    const c3 = new Cfg({ configOptions: [mode("default", ["default", "plan"])] })
    const p3 = new Proc(); p3.h.cfg = () => ({ configOptions: [mode("plan", ["default", "plan"])], models: { currentModelId: "m2" } })
    expect(await c3.applyMode(p3, "s", "plan", ck)).toBe("plan")
    p3.calls = []; await c3.applyModel(p3, "s", t("m2"), ck); expect(p3.calls).toEqual([])
    // legacy set_mode reply carries models.currentModelId, honored by later model skip.
    const c4 = new Cfg({}); const p4 = new Proc(); p4.h.mode = () => ({ models: { currentModelId: "m2" } })
    expect(await c4.applyMode(p4, "s", "default", ck)).toBe("default")
    p4.calls = []; await c4.applyModel(p4, "s", t("m2"), ck); expect(p4.calls).toEqual([])
  })
  test("legacy thought-only low reply cannot satisfy combined high when model selector is absent", async () => {
    const cfg = new Cfg({ models: { availableModels: [{ modelId: "m2-high" }] } })
    const p = new Proc(); p.h.model = () => ({ configOptions: [thought("low")] })
    await expect(cfg.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    expect(p.calls).toEqual(["model:m2-high"])
  })
  test("vanished thought selector stops blocking combined/legacy targets, but malformed selector still blocks", async () => {
    const c1Model = [model("m1", ["m1", "m2-high"])]
    const c1 = new Cfg({ configOptions: [model("m1", ["m1", "m2-high"]), thought("low")] })
    c1.update([model("m1", ["m1", "m2-high"])])
    const p1 = new Proc(c1Model); await c1.applyModel(p1, "s", t("m2", "high"), ck)
    expect(p1.calls).toEqual(["cfg:model=m2-high"])
    const c2 = new Cfg({ configOptions: [model("m1", ["m1", "m2"]), thought("low")], models: { availableModels: [{ modelId: "m2-high" }] } })
    c2.update([model("m1", ["m1", "m2"])])
    const p2 = new Proc(); await c2.applyModel(p2, "s", t("m2", "high"), ck)
    expect(p2.calls).toEqual(["model:m2-high"])
    const bad = { id: "thought_level", name: "Thinking", type: "boolean", currentValue: true }
    const alias = { id: "alias", name: "Thinking", category: "thought_level", type: "select", currentValue: "high", options: vals(["low", "high"]) }
    for (const thoughtOpts of [[bad], [bad, alias]]) {
      const c = new Cfg({ configOptions: [model("m1", ["m1", "m2"]), ...thoughtOpts], models: { availableModels: [{ modelId: "m2-high" }] } })
      const p = new Proc()
      await expect(c.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP session does not advertise a selectable thought level option.")
      expect(p.calls).toEqual([])
    }
  })
  test("raw malformed canonical option outranks a valid category alias", async () => {
    const modelCfg = new Cfg({
      configOptions: [
        { id: "model", name: "Model", type: "boolean", currentValue: true },
        { id: "alias", name: "Model", category: "model", type: "select", currentValue: "m1", options: vals(["m1", "m2"]) },
      ],
      models: { availableModels: [{ modelId: "m2" }] },
    })
    const pm = new Proc()
    await expect(modelCfg.applyModel(pm, "s", t("m2"), ck)).rejects.toThrow("ACP session does not advertise a selectable model option.")
    expect(pm.calls).toEqual([])
    const modeCfg = new Cfg({
      configOptions: [
        { id: "mode", name: "Mode", type: "boolean", currentValue: true },
        { id: "alias", name: "Mode", category: "mode", type: "select", currentValue: "default", options: vals(["default"]) },
      ],
    })
    const pd = new Proc()
    await expect(modeCfg.applyMode(pd, "s", "default", ck)).rejects.toThrow("ACP session does not advertise a selectable mode option.")
    expect(pd.calls).toEqual([])
  })
  test("cached legacy effort shortcut checks conflicting config/thought selector evidence", async () => {
    // Mode setter caches legacy m2-high, but the config thought selector only offers low.
    const c1 = new Cfg({ configOptions: [mode("default", ["default", "plan"]), thought("low", ["low"])] })
    const p1 = new Proc()
    p1.h.cfg = () => ({ configOptions: [mode("plan", ["default", "plan"]), thought("low", ["low"])], models: { currentModelId: "m2-high" } })
    expect(await c1.applyMode(p1, "s", "plan", ck)).toBe("plan")
    p1.calls = []; p1.h.cfg = undefined
    await expect(c1.applyModel(p1, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    expect(p1.calls).toEqual([])
    // Combined config selector shortcut must reject a conflicting cached legacy model ID.
    const c2 = new Cfg({ configOptions: [model("m2-high", ["m1", "m2-high"]), mode("default", ["default", "plan"])] })
    const p2 = new Proc()
    p2.h.cfg = () => ({ configOptions: [model("m2-high", ["m1", "m2-high"]), mode("plan", ["default", "plan"])], models: { currentModelId: "m1" } })
    expect(await c2.applyMode(p2, "s", "plan", ck)).toBe("plan")
    p2.calls = []; p2.h.cfg = undefined
    await expect(c2.applyModel(p2, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    expect(p2.calls).toEqual([])
    p2.cfg = [model("m2-high", ["m1", "m2-high"]), mode("plan", ["default", "plan"])]
    await c2.applyModel(p2, "s", t("m2", "high"), ck)
    expect(p2.calls).toEqual(["cfg:model=m2-high"])
    // Exact-legacy cached skip (config model selector still on m1) must also verify both sides.
    const c3 = new Cfg({ configOptions: [model("m1", ["m1", "m2"]), mode("default", ["default", "plan"])], models: { availableModels: [{ modelId: "m2-high" }] } })
    const p3 = new Proc()
    p3.h.cfg = () => ({ configOptions: [model("m1", ["m1", "m2"]), mode("plan", ["default", "plan"])], models: { currentModelId: "m2-high" } })
    expect(await c3.applyMode(p3, "s", "plan", ck)).toBe("plan")
    p3.calls = []; p3.h.cfg = undefined
    await expect(c3.applyModel(p3, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    expect(p3.calls).toEqual([])
  })
  test("contradictory legacy setter invalidates model and thought selectors; identical retry verifies again", async () => {
    const c = new Cfg({ configOptions: [model("m2", ["m1", "m2"]), thought("low", ["low", "high"])] })
    const p = new Proc(); let phase = 0
    p.h.cfg = (_id: string, value: string) => phase++ === 0
      ? { configOptions: [model("m2", ["m1", "m2"]), thought(value, ["low", "high"])], models: { currentModelId: "m1" } }
      : { configOptions: [model("m2", ["m1", "m2"]), thought("high", ["low", "high"])] }
    await expect(c.applyModel(p, "s", t("m2", "high"), ck)).rejects.toThrow("ACP model change was not applied.")
    expect(p.calls).toEqual(["cfg:thought_level=high"])
    p.calls = []
    await c.applyModel(p, "s", t("m2", "high"), ck)
    expect(p.calls).toEqual(["cfg:model=m2"])
  })
})
