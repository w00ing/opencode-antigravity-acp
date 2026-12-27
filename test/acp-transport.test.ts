import { expect, mock, spyOn, test } from "bun:test"
import { performance } from "node:perf_hooks"
import { spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough, Writable } from "node:stream"
import { setImmediate as tick } from "node:timers/promises"
import { AcpProcess, AcpProtocolError, AcpStartupBudget, AcpTransportClosedError, AgyNotFoundError } from "../src/acp-client.js"

const payload = "private-test-payload"
const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }) + "\n"

function fakeStdin() {
  const writes: Array<{ line: string; done: (err?: Error | null) => void }> = []
  return Object.assign(new EventEmitter(), {
    writable: true,
    destroyed: false,
    writeReturn: true,
    writes,
    write(line: string, done: (err?: Error | null) => void) {
      writes.push({ line, done })
      return this.writeReturn
    },
    end() {},
    destroy() {
      this.destroyed = true
    },
  })
}

function fixture(
  stdin: Writable | ReturnType<typeof fakeStdin> = new PassThrough(),
  options: {
    cwd?: string
    startupBudget?: AcpStartupBudget
    harness?: boolean
    harnessContext?: string
    onUpdate?: (sessionId: string, update: any) => void
    onLog?: (level: "warn" | "debug", message: string, meta?: Record<string, unknown>) => void
  } = {},
) {
  const child = Object.assign(new EventEmitter(), {
    stdin: stdin as unknown as Writable,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    kill: mock(() => true), // No PID: signals can only reach this fake.
  })
  const onExit = mock(() => {})
  const proc = new AcpProcess(
    { cwd: "/nonexistent", binaryPath: "/nonexistent/no-binary", onExit, ...options },
    child as unknown as ChildProcessWithoutNullStreams,
  )
  function exit() {
    child.exitCode = 0
    child.emit("exit", 0, null)
    child.emit("close", 0, null)
  }
  return { proc, child, onExit, exit }
}

function withinTick<T>(pending: Promise<T>) {
  return Promise.race([
    pending,
    tick().then(() => { throw new Error("RPC still pending") }),
  ])
}

function expectLoss(result: PromiseSettledResult<unknown>, reason: AcpTransportClosedError["reason"]) {
  if (result.status !== "rejected") throw new Error(`Expected ${reason}, got a fulfilled RPC`)
  expect(result.reason).toBeInstanceOf(AcpTransportClosedError)
  expect(result.reason.reason).toBe(reason)
  expect(result.reason.message).toBe(new AcpTransportClosedError(reason).message)
  expect(result.reason.message).not.toContain(payload)
}

for (const reason of [
  "stdout_end", "stdout_close", "stdout_error", "stdin_close", "stdin_error", "stdin_write",
] as const) {
  test(`${reason} rejects all RPCs and retires the child once without waiting for exit`, async () => {
    // Fail only the async callback, without a separate stream error masking a missed callback.
    const stdin = reason === "stdin_write" ? Object.assign(new Writable(), {
      write(_chunk: string, done: (err: Error) => void) {
        queueMicrotask(() => done(new Error(payload)))
        return true
      },
    }) : undefined
    const { proc, child, onExit, exit } = fixture(stdin)
    const pending = Promise.allSettled([
      proc.prompt("session", [{ type: "text", text: payload }]),
      proc.request("session/new", {}),
    ])
    try {
      switch (reason) {
        case "stdout_end": child.stdout.end(); break
        case "stdout_close": child.stdout.emit("close"); break
        case "stdout_error": child.stdout.emit("error", new Error(payload)); break
        case "stdin_close": child.stdin.emit("close"); break
        case "stdin_error": child.stdin.emit("error", new Error(payload)); break
      }
      for (const result of await withinTick(pending)) expectLoss(result, reason)
      expect(proc.isClosed).toBe(true)
      expect(proc["pending"].size).toBe(0)
      expect(child.kill).toHaveBeenCalledTimes(1)
      child.stdout.emit("data", Buffer.from(reply))
      child.stdout.emit("close")
      proc.killImmediate()
    } finally {
      exit()
    }
    await withinTick(proc.dispose())
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(onExit).toHaveBeenCalledTimes(1)
  })
}

test("a synchronous stdin.write throw rejects the request as stdin_write", async () => {
  const { proc, child, exit } = fixture(Object.assign(new Writable(), {
    write() { throw new Error(payload) },
  }))
  try {
    const [result] = await withinTick(Promise.allSettled([proc.prompt("session", [])]))
    expectLoss(result, "stdin_write")
    expect(child.kill).toHaveBeenCalledTimes(1)
  } finally {
    exit()
  }
})

test("fulfilled and rejected RPC reactions run before onExit on exit + close", async () => {
  const { proc, child, exit, onExit } = fixture()
  const order: string[] = []
  onExit.mockImplementation(() => { order.push("onExit") })
  const fulfilled = proc.prompt("session", []).then(() => order.push("fulfilled"))
  const rejected = proc.request("other", {}).catch(() => order.push("rejected"))
  child.stdout.write(reply)
  exit()
  await withinTick(Promise.all([fulfilled, rejected]))
  await tick()
  expect(order).toEqual(["fulfilled", "rejected", "onExit"])
})

test("child ENOENT preserves AgyNotFoundError for pending and later RPCs", async () => {
  const { proc, child } = fixture()
  const pending = proc.request("first", {})
  child.emit("error", { code: "ENOENT" })
  await expect(withinTick(pending)).rejects.toBeInstanceOf(AgyNotFoundError)
  await expect(withinTick(proc.request("later", {}))).rejects.toBeInstanceOf(AgyNotFoundError)
})

test("a complete stdout reply between child exit and close still wins", async () => {
  const { proc, child } = fixture()
  const pending = proc.prompt("session", [])
  child.exitCode = 0
  child.emit("exit", 0, null)
  child.stdout.write(reply)
  child.emit("close", 0, null)
  expect(await withinTick(pending)).toEqual({ stopReason: "end_turn" })
  expect(child.kill).not.toHaveBeenCalled()
})

test("exit alone settles pending RPCs after the stdout drain turn without signalling", async () => {
  const { proc, child, onExit } = fixture()
  const pending = Promise.allSettled([proc.prompt("session", [])])
  child.exitCode = 0
  child.emit("exit", 0, null)
  await tick()
  const [result] = await withinTick(pending)
  expectLoss(result, "process_exit")
  expect(child.kill).not.toHaveBeenCalled()
  expect(onExit).toHaveBeenCalledTimes(1)
})

for (const terminal of ["EOF", "EOF without newline", "exit"]) {
  test(`a complete reply immediately before ${terminal} wins, even under backpressure`, async () => {
    const atEOF = terminal !== "exit"
    // A deferred write larger than highWaterMark returns false, not a transport error.
    const { proc, child, exit } = fixture(new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, done) { queueMicrotask(() => done()) },
    }))
    const pending = Promise.allSettled([proc.prompt("session", []), proc.request("other", {})])
    child.stderr.write(`${payload}\n`)
    child.stdout.write(terminal === "EOF without newline" ? reply.trimEnd() : reply)
    if (atEOF) child.stdout.end()
    else exit()
    try {
      const [first, second] = await withinTick(pending)
      expect(first).toEqual({ status: "fulfilled", value: { stopReason: "end_turn" } })
      expectLoss(second, atEOF ? "stdout_end" : "process_exit")
      expect(child.kill).toHaveBeenCalledTimes(atEOF ? 1 : 0)
    } finally {
      if (atEOF) exit()
    }
  })
}

type Ctx = ReturnType<typeof fixture> & { stdin: ReturnType<typeof fakeStdin> }
function observe(
  proc: AcpProcess,
  options: Parameters<AcpProcess["prompt"]>[2] = {},
  blocks: Parameters<AcpProcess["prompt"]>[1] = [],
  sessionId = "session",
) {
  const seen: Promise<void>[] = []
  const prompt = proc.prompt(sessionId, blocks, {
    ...options,
    onWrite(w) {
      seen.push(w)
      options.onWrite?.(w)
    },
  })
  return { prompt, written: seen[0], get calls() { return seen.length } }
}
function testObserved(name: string, run: (ctx: Ctx) => Promise<void>, options: Parameters<typeof fixture>[1] = {}) {
  test(name, async () => {
    const stdin = fakeStdin()
    const f = fixture(stdin, options)
    try {
      await run({ ...f, stdin })
    } finally {
      f.exit()
    }
  })
}
function bothSettled(p: ReturnType<typeof observe>) { return withinTick(Promise.allSettled([p.prompt, p.written])) }
function rejected(result: PromiseSettledResult<unknown>): any {
  expect(result.status).toBe("rejected")
  return (result as PromiseRejectedResult).reason
}
testObserved("onWrite fires synchronously once, survives backpressure, and resolves only at flush", async ({ proc, child, stdin }) => {
  stdin.writeReturn = false
  const p = observe(proc)
  expect(p.calls).toBe(1)
  expect(stdin.writes[0].line).toContain("session/prompt")
  let flushed = false
  p.written.then(() => { flushed = true })
  child.stdout.write(reply)
  expect(await withinTick(p.prompt)).toEqual({ stopReason: "end_turn" })
  expect([proc["pending"].size, proc["pendingWrites"].size, flushed]).toEqual([0, 1, false])
  stdin.writes[0].done()
  await withinTick(p.written)
  expect([flushed, proc["pendingWrites"].size]).toEqual([true, 0])
  expect(p.calls).toBe(1)
})
testObserved("stdin failures between exit and close share the RPC loss error but preserve a late reply", async ({ proc, child, stdin }) => {
  const late = observe(proc)
  const lost = observe(proc)
  expect([late.calls, lost.calls]).toEqual([1, 1])
  const results = Promise.allSettled([late.prompt, late.written, lost.prompt, lost.written])
  child.exitCode = 0
  child.emit("exit", 0, null)
  stdin.writes[0].done(new Error(payload))
  stdin.writes[1].done(new Error(payload))
  child.stdout.write(reply.trimEnd())
  child.emit("close", 0, null)

  const [lateReply, lateWrite, lostReply, lostWrite] = await withinTick(results)
  expect(lateReply).toEqual({ status: "fulfilled", value: { stopReason: "end_turn" } })
  expectLoss(lostReply, "process_exit")
  for (const write of [lateWrite, lostWrite]) {
    expectLoss(write, "process_exit")
    expect(rejected(write)).toBe(rejected(lostReply))
  }
  expect([proc["pending"].size, proc["pendingWrites"].size]).toEqual([0, 0])
  expect(child.kill).not.toHaveBeenCalled()
})
testObserved("an exit code observed before stdin.write rejects both promises with the same process_exit", async ({ proc, child, stdin }) => {
  child.exitCode = 0
  const p = observe(proc)
  expect(p.calls).toBe(1)
  expect(stdin.writes).toHaveLength(0)
  child.emit("close", 0, null)
  const [promptResult, writeResult] = await bothSettled(p)
  expectLoss(promptResult, "process_exit")
  expect(rejected(writeResult)).toBe(rejected(promptResult))
})
for (const earlyReply of [false, true]) {
  testObserved(`onWrite timeout before flush rejects ${earlyReply ? "after an early reply" : "prompt and observer"}`, async ({ proc, child, stdin }) => {
    const p = observe(proc, { timeoutMs: 50 })
    if (earlyReply) {
      child.stdout.write(reply)
      expect(await withinTick(p.prompt)).toEqual({ stopReason: "end_turn" })
      expect(proc["pendingWrites"].size).toBe(1)
    }
    const results = await Promise.allSettled(earlyReply ? [p.written] : [p.prompt, p.written])
    for (const result of results) {
      const reason = rejected(result)
      expect(reason).toBeInstanceOf(Error)
      expect(reason.message).toBe("ACP request session/prompt timed out after 50ms")
      expect(reason.acpTimeout).toBe(true)
    }
    expect(proc["pending"].size + proc["pendingWrites"].size).toBe(0)
    stdin.writes[0].done()
    await tick()
    expect(proc["pendingWrites"].size).toBe(0)
  })
}
for (const mode of ["closed", "aborted"] as const) {
  testObserved(`onWrite rejects synchronously when the prompt starts ${mode}`, async ({ proc, child, stdin }) => {
    const controller = new AbortController()
    const reason = new Error("already-aborted")
    if (mode === "closed") child.stdin.emit("close")
    else controller.abort(reason)
    const p = observe(proc, { signal: controller.signal })
    expect(p.calls).toBe(1)
    const [promptResult, writeResult] = await bothSettled(p)
    expect(rejected(writeResult)).toBe(rejected(promptResult))
    if (mode === "closed") {
      expectLoss(promptResult, "stdin_close")
      expectLoss(writeResult, "stdin_close")
    } else {
      expect(rejected(promptResult)).toBe(reason)
      expect(rejected(writeResult)).toBe(reason)
    }
    expect(stdin.writes).toHaveLength(0)
    expect(proc["pending"].size).toBe(0)
    expect(proc["pendingWrites"].size).toBe(0)
  })
}
for (const action of ["abort", "dispose"] as const) {
  testObserved(`synchronous onWrite ${action} prevents any phantom stdin write`, async (ctx) => {
    const { proc, stdin } = ctx
    const controller = new AbortController()
    const abortReason = new Error("onWrite-abort")
    let disposing = Promise.resolve()
    const p = observe(proc, {
      signal: controller.signal,
      onWrite() {
        if (action === "abort") controller.abort(abortReason)
        else disposing = proc.dispose()
      },
    })
    const [promptResult, writeResult] = await bothSettled(p)
    const promptReason = rejected(promptResult)
    expect(rejected(writeResult)).toBe(promptReason)
    expect((promptReason as Error).message).toBe(action === "abort" ? "onWrite-abort" : "AcpProcess disposed")
    if (action === "abort") expect(promptReason).toBe(abortReason)
    expect([stdin.writes.length, proc["pending"].size, proc["pendingWrites"].size]).toEqual([0, 0, 0])
    if (action === "dispose") {
      ctx.exit()
      await withinTick(disposing)
    }
  })
}
const failures = [
  { name: "sync_throw", reason: "stdin_write", kills: 1 },
  { name: "async_callback", reason: "stdin_write", kills: 1 },
  { name: "stdin_close", reason: "stdin_close", kills: 1 },
  { name: "abort", kills: 0 },
  { name: "dispose", message: "AcpProcess disposed", kills: 1 },
  { name: "serialize", message: "Cannot serialize ACP request session/prompt", kills: 0 },
] as const
for (const failure of failures) {
  testObserved(`onWrite rejects without payload leakage when ${failure.name} prevents flush`, async (ctx) => {
    const { proc, child, stdin } = ctx
    const controller = new AbortController()
    const abortReason = new Error("stop-steer")
    const circular: any = { type: "text", text: payload }
    circular.self = circular
    if (failure.name === "sync_throw") stdin.write = () => { throw new Error(payload) }
    const p = observe(
      proc,
      { signal: failure.name === "abort" ? controller.signal : undefined },
      failure.name === "serialize" ? [circular] : [],
    )
    let disposing = Promise.resolve()
    if (failure.name === "async_callback") stdin.writes[0].done(new Error(payload))
    if (failure.name === "stdin_close") child.stdin.emit("close")
    if (failure.name === "abort") controller.abort(abortReason)
    if (failure.name === "dispose") disposing = proc.dispose()
    const [promptResult, writeResult] = await bothSettled(p)
    const promptReason = rejected(promptResult)
    const writeReason = rejected(writeResult)
    expect(writeReason).toBe(promptReason)
    if (failure.name === "abort") expect(promptReason).toBe(abortReason)
    else if ("reason" in failure) {
      expectLoss(promptResult, failure.reason)
      expectLoss(writeResult, failure.reason)
    } else expect((writeReason as Error).message).toBe(failure.message)
    expect((writeReason as Error).message).not.toContain(payload)
    expect([proc["pending"].size, proc["pendingWrites"].size]).toEqual([0, 0])
    expect(child.kill).toHaveBeenCalledTimes(failure.kills)
    stdin.writes[0]?.done()
    await tick()
    expect(proc["pendingWrites"].size).toBe(0)
    if (failure.name === "dispose") {
      ctx.exit()
      await withinTick(disposing)
    }
  })
}
testObserved("ignored onWrite rejection does not become an unhandled rejection", async ({ proc, stdin }) => {
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on("unhandledRejection", onUnhandled)
  try {
    const prompt = proc.prompt("session", [], { onWrite() {} }).then(() => "ok", () => "rejected")
    stdin.writes[0].done(new Error(payload))
    expect(await withinTick(prompt)).toBe("rejected")
    expect(proc["pending"].size + proc["pendingWrites"].size).toBe(0)
    await tick()
    await tick()
    expect(unhandled).toEqual([])
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
})
testObserved("onWrite watcher cleanup ignores late callbacks and aborts after flush", async ({ proc, child, stdin }) => {
  const controller = new AbortController()
  const p = observe(proc, { timeoutMs: 50, signal: controller.signal })
  stdin.writes[0].done()
  await withinTick(p.written)
  expect(proc["pendingWrites"].size).toBe(0)
  child.stdout.write(reply)
  expect(await withinTick(p.prompt)).toEqual({ stopReason: "end_turn" })
  controller.abort(new Error("late-abort"))
  stdin.writes[0].done(new Error("late-write-error"))
  await tick()
  expect(await withinTick(p.written)).toBeUndefined()
  expect(proc["pending"].size + proc["pendingWrites"].size).toBe(0)
})
testObserved("throwing final session/update on EOF still rejects pending RPCs and writes", async ({ proc, child, stdin, exit, onExit }) => {
  const p = observe(proc)
  expect([proc["pending"].size, proc["pendingWrites"].size]).toEqual([1, 1])
  child.stdout.end(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk" } } }))
  const [promptResult, writeResult] = await withinTick(Promise.allSettled([p.prompt, p.written]))
  expectLoss(promptResult, "stdout_end")
  expectLoss(writeResult, "stdout_end")
  expect([proc["pending"].size, proc["pendingWrites"].size, stdin.writes.length]).toEqual([0, 0, 1])
  expect(child.kill).toHaveBeenCalledTimes(1)
  exit()
  await tick()
  expect(onExit).toHaveBeenCalledTimes(1)
}, { onUpdate() { throw new Error(payload) } })
testObserved("RPC timeout rejects pending onWrite with the same error before prompt handlers flush", async ({ proc, stdin }) => {
  const p = observe(proc, { timeoutMs: 30 })
  let caught = false
  const promptCaught = p.prompt.catch(() => {
    caught = true
    stdin.writes[0].done()
  })
  const [promptResult, writeResult] = await Promise.allSettled([p.prompt, p.written])
  await withinTick(promptCaught)
  expect(caught).toBe(true)
  const reason = rejected(promptResult)
  expect(reason.acpTimeout).toBe(true)
  expect(rejected(writeResult)).toBe(reason)
  expect(proc["pending"].size + proc["pendingWrites"].size).toBe(0)
})
for (const finalKind of ["response", "notification"] as const) {
  const onLog = mock(() => {})
  const onUpdate = mock(() => {})
  testObserved(`final ${finalKind} drops unknown response ids without raw logging`, async ({ proc, child }) => {
    const p = observe(proc)
    const finalMsg = finalKind === "response"
      ? { jsonrpc: "2.0", id: 987654, result: { ok: true } }
      : { jsonrpc: "2.0", method: "session/update", params: { sessionId: "s", update: { sessionUpdate: "agent_message_chunk" } } }
    child.stdout.end(JSON.stringify(finalMsg))
    const [promptResult, writeResult] = await withinTick(Promise.allSettled([p.prompt, p.written]))
    expectLoss(promptResult, "stdout_end")
    expectLoss(writeResult, "stdout_end")
    expect(onLog).not.toHaveBeenCalled()
    expect(onUpdate).toHaveBeenCalledTimes(finalKind === "notification" ? 1 : 0)
    expect([proc["pending"].size, proc["pendingWrites"].size]).toEqual([0, 0])
  }, { onLog, onUpdate })
}

function setEnv(name: string, value: string | undefined): () => void {
  const previous = process.env[name]
  if (value === undefined) delete process.env[name]
  else process.env[name] = value
  return () => {
    if (previous === undefined) delete process.env[name]
    else process.env[name] = previous
  }
}

function timingHarness(value: string | undefined, stdin?: Writable | ReturnType<typeof fakeStdin>) {
  const undo = [
    setEnv("ANTIGRAVITY_ACP_TIMING", value),
    setEnv("ANTIGRAVITY_ACP_PROCESS_PER_SESSION", undefined),
  ]
  let output = ""
  const stderr = process.stderr as unknown as { write: (chunk: unknown) => boolean }
  const restore = stderr.write
  stderr.write = (chunk) => {
    output += String(chunk)
    return true
  }
  const f = fixture(stdin)
  return {
    ...f,
    output: () => output,
    finish: async () => {
      stderr.write = restore
      undo.forEach((fn) => fn())
      f.exit()
      await withinTick(f.proc.dispose())
    },
  }
}

function expectPhases(output: string, phases: string[]): void {
  expect(output).not.toMatch(/SECRET|acp-bridge|private/i)
  const lines = output.split("\n")
  expect(lines.pop()).toBe("")
  const actual = lines.map((line) => {
    const match =
      /^\[acp-timing\] (initialize|authenticate|session\/new|session\/resume|first_update)=(\d+)ms$/.exec(line)
    expect(match).not.toBeNull()
    return match![1]
  })
  expect(actual).toEqual(phases)
}

const notify = (update: Record<string, unknown>, sessionId = "s1") =>
  `${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } })}\n`

const rpc = (id: number, result: unknown) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`

async function expectPreflightFailure(ctx: Ctx, p: ReturnType<typeof observe>, sent: number) {
  expect(p.calls).toBe(1)
  expect(p.written).toBeInstanceOf(Promise)
  const [promptResult, writeResult] = await bothSettled(p)
  const reason = rejected(promptResult)
  expect(rejected(writeResult)).toBe(reason)
  expect(p.calls).toBe(1)
  expect(ctx.stdin.writes).toHaveLength(sent)
  expect([ctx.proc["pending"].size, ctx.proc["pendingWrites"].size]).toEqual([0, 0])
  return reason
}

async function initializeObserved({ proc, child, stdin }: Ctx, agentCapabilities: object, protocolVersion = 1) {
  const init = proc.initialize()
  const request = JSON.parse(stdin.writes[0].line)
  expect(request).toMatchObject({ jsonrpc: "2.0", method: "initialize", params: { protocolVersion: 1 } })
  stdin.writes[0].done()
  child.stdout.write(rpc(request.id, { protocolVersion, agentCapabilities }))
  await withinTick(init)
}

test("startup RPCs spend a single configurable budget from spawn, not short independent caps", async () => {
  let now = 1_000
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  const reset = setEnv("ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS", "90000")
  const stdin = fakeStdin()
  const f = fixture(stdin)
  const proc = f.proc
  const send = spyOn(proc, "request")
  try {
    now += 2_000
    await initializeObserved({ ...f, stdin }, { sessionCapabilities: { resume: {} } })
    expect(send.mock.calls[0][2]).toBe(88_000)
    send.mockResolvedValue({})
    for (const run of [
      () => proc.authenticate({ methodId: "oauth-personal" }),
      () => proc.resumeSession({ sessionId: "s", cwd: "/nonexistent" }),
      () => proc.newSession({ cwd: "/nonexistent" }),
      () => proc.setModel("s", "m"),
      () => proc.setMode("s", "mode"),
      () => proc.setConfigOption("s", "c", "v"),
    ]) {
      now += 11_000
      await run()
      expect(send.mock.calls.at(-1)?.[2]).toBe(91_000 - now)
    }
    now = 91_000
    const [result] = await Promise.allSettled([proc.resumeSession({ sessionId: "s", cwd: "/nonexistent" })])
    expect(rejected(result).acpTimeout).toBe(true)
    expect(rejected(result).acpCode).toBeUndefined()
    expect(send).toHaveBeenCalledTimes(7)
    proc.finishStartup()
    now += 900_000
    await proc.setMode("s", "mode")
    expect(send.mock.calls.at(-1)?.[2]).toBe(60_000)
  } finally {
    f.exit()
    send.mockRestore()
    reset()
    clock.mockRestore()
  }
})

test("a late missing-session reply is a timeout and a replacement cannot restart the clock", async () => {
  let now = 0
  const clock = spyOn(performance, "now").mockImplementation(() => now)
  const reset = setEnv("ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS", "0")
  const startupBudget = new AcpStartupBudget()
  const stdin = fakeStdin()
  const f = fixture(stdin, { startupBudget })
  try {
    expect(startupBudget.remainingMs()).toBe(60_000)
    await initializeObserved({ ...f, stdin }, { sessionCapabilities: { resume: {} } })
    const resume = f.proc.resumeSession({ sessionId: "s", cwd: "/nonexistent" })
    now = 60_001
    f.child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32002, message: "Session not found" } }) + "\n")
    const [result] = await Promise.allSettled([resume])
    expect(rejected(result).acpTimeout).toBe(true)
    expect(rejected(result).acpCode).toBeUndefined()
    const replacement = fixture(stdin, { startupBudget })
    try {
      await expect(replacement.proc.initialize()).rejects.toThrow(/startup timed out/)
      expect(stdin.writes).toHaveLength(2)
    } finally {
      replacement.exit()
    }
  } finally {
    f.exit()
    reset()
    clock.mockRestore()
  }
})

testObserved("stdout drains coalesced records independently, preserving split UTF-8", async ({ child, proc }) => {
  const pending = proc.request("example", {})
  const batch = Buffer.alloc(65 * 1024 * 1024, 32)
  for (let i = 1024 * 1024 - 1; i < batch.length; i += 1024 * 1024) batch[i] = 10
  batch.write('{"jsonrpc":"2.0","id":1,"result":"', batch.length - 100)
  batch[batch.length - 1] = 0xe2
  child.stdout.emit("data", batch)
  child.stdout.emit("data", Buffer.from([0x82, 0xac, 34, 125, 10]))
  expect((await withinTick(pending)).trim()).toBe("€")
  expect(child.kill).not.toHaveBeenCalled()
})

testObserved("batch4: a single LF record larger than 64 MiB is not rejected", async ({ child, proc }) => {
  const pending = proc.request("example", {})
  child.stdout.emit("data", Buffer.from('{"jsonrpc":"2.0","id":1,"result":"'))
  const fragment = Buffer.alloc(1024 * 1024, 65)
  for (let i = 0; i < 64; i++) child.stdout.emit("data", fragment)
  child.stdout.emit("data", Buffer.from('!"}\n'))
  expect((await withinTick(pending)).length).toBe(64 * 1024 * 1024 + 1)
  expect(child.kill).not.toHaveBeenCalled()
})

testObserved("batch4: fork uses the returned session directly and abort releases the entry lock", async ctx => {
  const { proc, child, stdin } = ctx
  await initializeObserved(ctx, { sessionCapabilities: { fork: {} } })
  expect(proc.supportsFork).toBe(true)
  const abort = new AbortController()
  const pending = proc.forkSession("source", "/nonexistent", [], "point", abort.signal)
  const frame = JSON.parse(stdin.writes.at(-1)!.line)
  expect(frame.method).toBe("session/fork")
  expect(frame.params).toMatchObject({ sessionId: "source", _meta: { jetbrains: { air: { fork: { messageId: "point" } } } } })
  stdin.writes.at(-1)!.done()
  expect(await proc.forkSession("source", "/nonexistent", [], "point")).toBeUndefined()
  abort.abort()
  await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  const next = proc.forkSession("source", "/nonexistent", [], "point")
  const write = stdin.writes.at(-1)!
  write.done()
  child.stdout.write(rpc(JSON.parse(write.line).id, { sessionId: "branch" }))
  expect(await next).toEqual({ sessionId: "branch" })
  expect(stdin.writes.map(w => JSON.parse(w.line).method)).toEqual(["initialize", "session/fork", "session/fork"])
})

testObserved("startup ENOENT rejects a later prompt and its onWrite with the original error", async (ctx) => {
  const init = ctx.proc.initialize()
  ctx.child.emit("error", { code: "ENOENT" })
  const [startup] = await withinTick(Promise.allSettled([init]))
  const reason = await expectPreflightFailure(ctx, observe(ctx.proc), 1)
  expect(reason).toBeInstanceOf(AgyNotFoundError)
  expect(reason).toBe(rejected(startup))
})

testObserved("failed v1 negotiation rejects a later prompt and its onWrite without another write", async (ctx) => {
  const [startup] = await Promise.allSettled([initializeObserved(ctx, {}, 2)])
  const reason = await expectPreflightFailure(ctx, observe(ctx.proc), 1)
  expect(reason).toBeInstanceOf(AcpProtocolError)
  expect(reason).toBe(rejected(startup))
})

testObserved("a closed v1 transport rejects both prompt and onWrite even during exit drain", async (ctx) => {
  await initializeObserved(ctx, {})
  ctx.child.exitCode = 0
  ctx.child.emit("exit", 0, null)
  const reason = await expectPreflightFailure(ctx, observe(ctx.proc), 1)
  expect(reason).toBeInstanceOf(AcpTransportClosedError)
  expect(reason.reason).toBe("process_exit")
})

testObserved("v1 prompt preflight rejects both promises for an invalid session or block list", async (ctx) => {
  await initializeObserved(ctx, {})
  expect(await expectPreflightFailure(ctx, observe(ctx.proc, {}, [], " "), 1)).toBeInstanceOf(AcpProtocolError)
  expect(await expectPreflightFailure(ctx, observe(ctx.proc, {}, null as any), 1)).toBeInstanceOf(AcpProtocolError)
})

const image = { type: "image", data: "YQ==", mimeType: "image/png" } as const
for (const [name, caps] of [
  ["before startup negotiation", undefined],
  ["without advertised support", {}],
  ["with a mistyped capability", { promptCapabilities: { image: "true" } }],
] as const) {
  testObserved(`image preflight rejects both prompt and onWrite ${name}`, async (ctx) => {
    if (caps) await initializeObserved(ctx, caps)
    const reason = await expectPreflightFailure(ctx, observe(ctx.proc, {}, [image]), caps ? 1 : 0)
    expect(reason).toBeInstanceOf(AcpProtocolError)
    expect(reason.message).toBe(new AcpProtocolError("image").message)
    expect(ctx.proc.isClosed).toBe(false)
  })
}

testObserved("negotiated image writes keep strict v1 ID and reply validation separate from flush", async (ctx) => {
  await initializeObserved(ctx, { promptCapabilities: { image: true } })
  const p = observe(ctx.proc, {}, [image])
  expect(p.calls).toBe(1)
  const write = ctx.stdin.writes[1]
  const request = JSON.parse(write.line)
  expect(request).toMatchObject({ jsonrpc: "2.0", method: "session/prompt", params: { sessionId: "session", prompt: [image] } })
  ctx.child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: String(request.id), result: { stopReason: "end_turn" } }) + "\n")
  expect(ctx.proc["pending"].size).toBe(1)
  ctx.child.stdout.write(rpc(request.id, { sessionId: "other", stopReason: "end_turn" }))
  await expect(withinTick(p.prompt)).rejects.toBeInstanceOf(AcpProtocolError)
  expect([ctx.proc["pending"].size, ctx.proc["pendingWrites"].size]).toEqual([0, 1])
  write.done()
  expect(await withinTick(p.written)).toBeUndefined()
  expect(ctx.proc["pendingWrites"].size).toBe(0)
})

test("authenticate sends explicit oauth-personal methodId on the wire", async () => {
  const writes: string[] = []
  const stdin = Object.assign(new Writable(), {
    write(chunk: string, done: (err?: Error | null) => void) {
      writes.push(String(chunk))
      done()
      return true
    },
  })
  const undo = [
    setEnv("GEMINI_API_KEY", undefined),
    setEnv("ANTIGRAVITY_ACP_AUTH_METHOD", "oauth-business"),
    setEnv("ANTIGRAVITY_ACP_TIMING", undefined),
  ]
  let f: ReturnType<typeof fixture> | undefined
  try {
    f = fixture(stdin)
    const pending = f.proc.authenticate({ methodId: "oauth-personal" })
    expect(writes.map((line) => JSON.parse(line))).toEqual([
      { jsonrpc: "2.0", id: 1, method: "authenticate", params: { methodId: "oauth-personal" } },
    ])
    f.child.stdout.write(rpc(1, {}))
    expect(await withinTick(pending)).toEqual({})
  } finally {
    try {
      f?.exit()
    } finally {
      undo.forEach((fn) => fn())
    }
  }
})

async function actualArgv(
  perSession: string | undefined,
  options: { harness?: boolean; harnessContext?: string; dangerouslySkipPermissions?: boolean; extraDirs?: readonly string[] },
) {
  let dir: string | undefined
  let proc: AcpProcess | undefined
  const undo: (() => void)[] = []
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-argv-"))
    if (options.harness) {
      undo.push(setEnv("HOME", dir))
      fs.mkdirSync(path.join(dir, ".git"))
    }
    const capture = path.join(dir, "argv.jsonl")
    const binary = path.join(dir, "fake-agy")
    fs.writeFileSync(
      binary,
      `#!${process.execPath}\n` +
        `require("node:fs").appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + "\\n");` +
        `process.exit(0);\n`,
      { mode: 0o755 },
    )
    undo.push(
      setEnv("ANTIGRAVITY_ACP_PROCESS_PER_SESSION", perSession),
      setEnv("ANTIGRAVITY_ACP_TIMING", undefined),
    )
    let done!: () => void
    const exited = new Promise<void>((resolve) => {
      done = resolve
    })
    proc = new AcpProcess({ cwd: dir, binaryPath: binary, ...options, onExit: () => done() })
    await exited
    // Every spawned mock appends its actual argv before exiting; onExit means all wrote.
    return fs
      .readFileSync(capture, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[])
  } finally {
    try {
      if (proc) await proc.dispose()
    } finally {
      try {
        undo.forEach((fn) => fn())
      } finally {
        if (dir) fs.rmSync(dir, { recursive: true, force: true })
      }
    }
  }
}

const bundle = path.resolve(import.meta.dir, "../src/harness")
const profileId = "opencode-harness-v2"

test("harness spawn selects only the plugin agent without bypassing permissions", async () => {
  expect(await actualArgv(undefined, {
    harness: true, dangerouslySkipPermissions: true, extraDirs: ["/untrusted"],
  })).toEqual([["acp", "--stdio", "--agent", profileId, "--add-dir", bundle]])
})

async function inHarnessWorkspace(run: (cwd: string, root: string) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "acp-profile-"))
  const restore = setEnv("HOME", root)
  try {
    fs.mkdirSync(path.join(root, ".git"))
    const cwd = path.join(root, "nested")
    fs.mkdirSync(cwd)
    await run(cwd, root)
  } finally {
    restore()
    fs.rmSync(root, { recursive: true, force: true })
  }
}

const profileFile = `.agents/agents/${profileId}.md`

test("auxiliary agent remains tool-less without POSIX uid or a writable external profile parent", () =>
  inHarnessWorkspace(async cwd => {
    const modulePath = path.join(path.dirname(bundle), "harness-profile.ts")
    const child = spawnSync(process.execPath, ["--no-env-file", "--no-install", "-e", `
      import { leaseAuxiliaryProfile, leaseAuxiliaryWorkspace } from ${JSON.stringify(modulePath)}
      import fs from "node:fs"
      Object.defineProperty(process, "getuid", { value: undefined })
      const work = leaseAuxiliaryWorkspace()
      const lease = leaseAuxiliaryProfile(work.directory)
      lease.verify()
      const body = fs.readFileSync(lease.directory + "/.agents/agents/opencode-auxiliary-v1.md", "utf8")
      if (!body.includes("tools: []") || !body.includes('commandExecutionPolicy: "off"') ||
          !body.includes("excludeDefaultComponents: true")) process.exit(2)
      lease.release()
      work.release()
      if (fs.existsSync(work.directory)) process.exit(3)
    `], { cwd, env: { HOME: cwd, USERPROFILE: cwd, TMPDIR: cwd, TEMP: cwd, AGY_BIN: "/usr/bin/false" } })
    expect(child.status).toBe(0)
  }))

test.skipIf(!process.getuid || !fs.constants.O_NOFOLLOW)("auxiliary workspaces: exit cleanup and stale-owner sweep spare unrelated, nonempty and linked directories", () =>
  withRuntime(async (cwd, tmp) => {
    const runner = path.join(path.dirname(bundle), "auxiliary.ts")
    const start = (crash: boolean, later = false) => {
      const child = spawnSync(process.execPath, ["--no-env-file", "--no-install", "-e", `
        import { AuxiliaryRequests } from ${JSON.stringify(runner)}
        import fs from 'node:fs'
        if (${later}) { const now = Date.now(); Date.now = () => now + 86400000 }
        const worker = new AuxiliaryRequests(options => {
          fs.writeSync(1, options.cwd)
          return { initialize: () => new Promise(() => {}) }
        }, () => ({}))
        worker.stream("generate","test",undefined,{prompt:[{role:"user",content:[{type:"text",text:"answer"}]}]})
        if (${crash}) process.kill(process.pid,"SIGKILL")
        process.exit(0)
      `], { cwd, env: { HOME: cwd, TMPDIR: tmp, AGY_BIN: "/usr/bin/false" } })
      const dir = child.stdout.toString()
      expect(dir.startsWith(fs.realpathSync(tmp) + path.sep)).toBe(true)
      return dir
    }
    expect(fs.existsSync(start(false))).toBe(false)
    const stale = start(true)
    const occupied = start(true)
    const keep = path.join(occupied, "user-file")
    fs.writeFileSync(keep, "keep")
    const unknown = path.join(tmp, "oc-aux-999999-abcdef")
    const link = path.join(tmp, "oc-aux-999999-uvwxyz")
    fs.mkdirSync(unknown, { mode: 0o700 })
    fs.symlinkSync(occupied, link)
    expect(fs.existsSync(stale)).toBe(true)
    start(false)
    expect(fs.existsSync(stale)).toBe(true)
    const { leaseAuxiliaryWorkspace } = await import("../src/harness-profile.js")
    const live = leaseAuxiliaryWorkspace()
    const replaced = start(true)
    fs.renameSync(replaced, `${replaced}-old`)
    fs.mkdirSync(replaced, { mode: 0o700 })
    fs.rmdirSync(`${replaced}-old`)
    try {
      start(false, true)
      expect(fs.existsSync(live.directory)).toBe(true)
      expect(fs.existsSync(replaced)).toBe(true)
    } finally { live.release() }
    expect(fs.existsSync(stale)).toBe(false)
    expect(fs.readFileSync(keep, "utf8")).toBe("keep")
    expect(fs.existsSync(unknown)).toBe(true)
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true)
  }))

async function withRuntime(run: (cwd: string, tmp: string) => Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "acp-runtime-"))
  try {
    await inHarnessWorkspace(async (cwd) => {
      const restore = setEnv("TMPDIR", tmp)
      try {
        await run(cwd, tmp)
      } finally {
        restore()
      }
    })
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

test("harness persona identity is versioned, deterministic and distinct from the fixed argv selector", async () => {
  const { harnessProfileId } = await import("../src/harness-profile.js")
  expect(harnessProfileId()).toBe(profileId)
  expect(harnessProfileId("")).toBe(profileId)
  expect(harnessProfileId(payload)).toMatch(/^opencode-harness-v2:[\da-f]{64}$/)
  expect(harnessProfileId(payload)).not.toBe(harnessProfileId(`${payload}!`))
  const [args] = await actualArgv(undefined, { harness: true, harnessContext: payload })
  const directory = args.at(-1)!
  expect(args).toEqual(["acp", "--stdio", "--agent", profileId, "--add-dir", directory])
  expect(directory).not.toContain(payload)
  expect(path.dirname(directory)).toBe(fs.realpathSync.native(os.tmpdir()))
  expect(fs.existsSync(directory)).toBe(false)
})

test("harness releases a live persona when the owning runtime exits without disposal", () =>
  withRuntime(async (cwd, tmp) => {
    const modulePath = path.join(path.dirname(bundle), "harness-profile.ts")
    const result = spawnSync(process.execPath, ["--no-env-file", "--no-install", "-e", `
      import { leaseHarnessProfile } from ${JSON.stringify(modulePath)}
      import fs from "node:fs"
      const lease = leaseHarnessProfile(process.cwd(), "test persona")
      if (!fs.existsSync(lease.directory + "/${profileFile}")) process.exit(1)
    `], { cwd, env: { HOME: cwd, TMPDIR: tmp, AGY_BIN: "/usr/bin/false" } })
    expect(result.status).toBe(0)
    expect(fs.readdirSync(tmp)).toEqual([])
  }))

test("harness personas are private, body-only and independently retired on disposal and exit", () =>
  withRuntime(async (cwd, tmp) => {
    const dirs = () => fs.readdirSync(tmp).map((name) => path.join(tmp, name))
    const first = fixture(fakeStdin(), { cwd, harness: true, harnessContext: payload })
    const [a] = dirs()
    const second = fixture(fakeStdin(), { cwd, harness: true, harnessContext: "other persona" })
    try {
      expect(dirs()).toHaveLength(2)
      const b = dirs().find((dir) => dir !== a)!
      const base = fs.readFileSync(path.join(bundle, profileFile), "utf8")
      for (const [dir, persona] of [[a, payload], [b, "other persona"]]) {
        for (const sub of ["", ".agents", ".agents/agents"]) {
          expect(fs.lstatSync(path.join(dir, sub)).mode & 0o777).toBe(0o700)
        }
        const file = path.join(dir, profileFile)
        expect(fs.lstatSync(file).mode & 0o777).toBe(0o600)
        expect(fs.readFileSync(file)).toEqual(Buffer.from(`${base}\n## OpenCode persona\n\n${persona}\n`))
      }
      const disposed = first.proc.dispose()
      expect(dirs()).toEqual([b])
      first.exit()
      await disposed
      second.child.stderr.write(payload)
      second.exit()
      await tick()
      expect(dirs()).toEqual([])
      expect(second.onExit).toHaveBeenCalledWith(0, null, "")
    } finally {
      first.exit()
      second.exit()
    }
  }))

for (const method of ["newSession", "resumeSession", "prompt"] as const) {
  test(`harness checks the live persona before ${method} reaches stdin`, () =>
    withRuntime(async (cwd, tmp) => {
      const stdin = fakeStdin()
      const f = fixture(stdin, { cwd, harness: true, harnessContext: payload })
      try {
        await initializeObserved({ ...f, stdin }, { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } })
        const [dir] = fs.readdirSync(tmp)
        expect(dir).toBeDefined()
        const file = path.join(tmp, dir, profileFile)
        if (method === "prompt") fs.chmodSync(file, 0o644)
        else if (method === "newSession") fs.appendFileSync(file, "changed")
        else {
          fs.unlinkSync(file)
          fs.symlinkSync(path.join(bundle, profileFile), file)
        }
        if (method === "prompt") {
          const [result, written] = await bothSettled(observe(f.proc))
          expect(rejected(result)).toBe(rejected(written))
          expect(rejected(result).message).toMatch(/harness profile/)
        } else {
          const mcpServers = [{ type: "http" as const, name: "oc", url: "http://127.0.0.1:1234/mcp/s1" }]
          await expect(withinTick(f.proc[method]({ cwd, sessionId: "s1", mcpServers }))).rejects.toThrow(/harness profile/)
        }
        expect(stdin.writes).toHaveLength(1)
      } finally {
        f.exit()
      }
      expect(fs.readdirSync(tmp)).toEqual([])
    }))
}

test("a large UTF-8 lease verifies exact bytes and detects same-size edits and growth", () =>
  withRuntime(async (cwd) => {
    const { harnessProfileId, leaseHarnessProfile } = await import("../src/harness-profile.js")
    const body = "한".repeat(100_000) + "END"
    expect(harnessProfileId(body)).not.toBe(harnessProfileId(body + "!"))
    const lease = leaseHarnessProfile(cwd, body)
    try {
      const file = path.join(lease.directory, profileFile)
      const bytes = fs.readFileSync(file)
      expect(bytes.toString().endsWith(`${body}\n`)).toBe(true)
      lease.verify()
      bytes[bytes.length - 2] ^= 1
      fs.writeFileSync(file, bytes)
      expect(lease.verify).toThrow(/harness profile/)
      bytes[bytes.length - 2] ^= 1
      fs.writeFileSync(file, bytes)
      lease.verify()
      fs.appendFileSync(file, "!")
      expect(lease.verify).toThrow(/harness profile/)
    } finally { lease.release() }
    expect(fs.existsSync(lease.directory)).toBe(false)
  }))

test("harness refuses malformed personas and workspace temp paths, and releases failed spawns", () =>
  withRuntime(async (cwd, tmp) => {
    const options = { cwd, harness: true, harnessContext: payload }
    for (const harnessContext of ["a\0b", "\ud800"]) {
      expect(() => fixture(fakeStdin(), { ...options, harnessContext })).toThrow(/harness profile/)
    }
    // Exercise standalone workspace containment without the home or repository guards.
    fs.rmdirSync(path.join(path.dirname(cwd), ".git"))
    const restore = [setEnv("HOME", tmp), setEnv("TMPDIR", cwd)]
    try {
      expect(() => fixture(fakeStdin(), options)).toThrow(/harness profile/)
    } finally {
      restore.forEach((undo) => undo())
    }
    expect(() => new AcpProcess({ ...options, binaryPath: "\0" })).toThrow(/^Could not start the OpenCode harness\.$/)
    expect(fs.readdirSync(tmp)).toEqual([])
  }))

test.each([".gemini/config", ".agents", ".agent", "_agents", "_agent", ".config/opencode"])(
  "harness refuses a temporary directory in personal %s even through a home alias",
  (relative) => withRuntime(async (cwd, tmp) => {
    const home = path.join(tmp, "private-home")
    const alias = path.join(tmp, "home-link")
    const target = path.join(home, relative)
    fs.mkdirSync(target, { recursive: true })
    fs.symlinkSync(home, alias, "dir")
    const restore = [setEnv("HOME", alias), setEnv("TMPDIR", target)]
    try {
      const start = () => fixture(fakeStdin(), { cwd, harness: true, harnessContext: payload }).exit()
      expect(start).toThrow(/^Cannot verify the OpenCode harness profile\.$/)
      expect(fs.readdirSync(target)).toEqual([])
    } finally {
      restore.forEach((undo) => undo())
    }
  }),
)

test("harness follows a safe OS temp alias but rejects one redirected into personal config", () =>
  withRuntime(async (cwd, tmp) => {
    const alias = path.join(tmp, "tmp-link")
    const safe = path.join(tmp, "real-tmp")
    const home = path.join(tmp, "home")
    const config = path.join(home, ".config")
    fs.mkdirSync(safe)
    fs.mkdirSync(config, { recursive: true })
    fs.symlinkSync(safe, alias, "dir")
    const restore = [setEnv("HOME", home), setEnv("TMPDIR", alias)]
    const start = () => fixture(fakeStdin(), { cwd, harness: true, harnessContext: payload })
    try {
      const f = start()
      try {
        expect(fs.readdirSync(safe)).toHaveLength(1)
      } finally {
        f.exit()
      }
      fs.unlinkSync(alias)
      fs.symlinkSync(config, alias, "dir")
      expect(() => start().exit()).toThrow(/harness profile/)
    } finally {
      restore.forEach((undo) => undo())
    }
  }))

test("harness rejects the physical destination of a relocated personal configuration directory", () =>
  withRuntime(async (cwd, tmp) => {
    const home = path.join(tmp, "home")
    const relocated = path.join(tmp, "config-store")
    fs.mkdirSync(home)
    fs.mkdirSync(relocated)
    fs.symlinkSync(relocated, path.join(home, ".config"), "dir")
    const restore = [setEnv("HOME", home), setEnv("TMPDIR", relocated)]
    try {
      const start = () => fixture(fakeStdin(), { cwd, harness: true, harnessContext: payload }).exit()
      expect(start).toThrow(/harness profile/)
      fs.unlinkSync(path.join(home, ".config"))
      restore.push(setEnv("XDG_CONFIG_HOME", relocated))
      expect(start).toThrow(/harness profile/)
    } finally {
      restore.forEach((undo) => undo())
    }
  }))

test.each(["", "persona"])("harness eager oc metadata reaches new and resume (context: '%s')", (harnessContext) => withRuntime(async (cwd, tmp) => {
  const stdin = fakeStdin()
  const f = fixture(stdin, { cwd, harness: true, harnessContext })
  try {
    const owned = fs.readdirSync(tmp)
    expect(owned).toHaveLength(harnessContext ? 1 : 0)
    await initializeObserved({ ...f, stdin }, { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } })
    const server = {
      type: "http" as const, name: "oc", url: "http://127.0.0.1:1234/mcp/s1",
      headers: [{ name: "Authorization", value: "Bearer test" }],
    }
    for (const method of ["session/new", "session/resume"]) {
      const resume = method === "session/resume"
      const params = { cwd, mcpServers: [server] }
      const pending = resume ? f.proc.resumeSession({ ...params, sessionId: "s1" }) : f.proc.newSession(params)
      const write = stdin.writes.at(-1)!
      const request = JSON.parse(write.line)
      write.done()
      f.child.stdout.write(rpc(request.id, { sessionId: "s1" }))
      await withinTick(pending)
      expect(request.method).toBe(method)
      expect(request.params).toEqual({
        ...params, ...(resume ? { sessionId: "s1" } : {}), _meta: { antigravity: { eagerMcpServers: ["oc"] } },
      })
      expect(fs.readdirSync(tmp)).toEqual(owned)
    }
  } finally {
    f.exit()
  }
}))

test("harness rejects missing, additional or substituted servers before either session write", () =>
  inHarnessWorkspace(async (cwd) => {
    const stdin = fakeStdin()
    const f = fixture(stdin, { cwd, harness: true })
    try {
      await initializeObserved({ ...f, stdin }, { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } })
      const oc = { type: "http" as const, name: "oc", url: "http://127.0.0.1:1234/mcp/s1" }
      for (const mcpServers of [
        undefined, [], [oc, oc], [{ ...oc, name: "other" }], [{ ...oc, type: "stdio" as any }],
        [{ ...oc, url: "http://remote.invalid/mcp/s1" }],
      ]) {
        const params = { cwd, sessionId: "s1", mcpServers }
        for (const method of ["newSession", "resumeSession"] as const) {
          await expect(withinTick(f.proc[method](params))).rejects.toBeInstanceOf(AcpProtocolError)
        }
      }
      expect(stdin.writes).toHaveLength(1)
    } finally {
      f.exit()
    }
  }))

test("harness refuses workspace, ancestor and personal target-role shadows before startup", () =>
  inHarnessWorkspace(async (cwd, root) => {
    const start = () => fixture(fakeStdin(), { cwd, harness: true })
    const write = (relative: string, content: string) => {
      const file = path.join(root, relative)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, content)
      return file
    }
    fs.mkdirSync(path.join(root, ".agents/skills"), { recursive: true })
    start().exit()
    const redirect = path.join(root, "redirect")
    fs.mkdirSync(path.join(redirect, "agents"), { recursive: true })
    fs.writeFileSync(path.join(redirect, "agents/opencode-auxiliary-v1.md"), payload)
    for (const [relative, content] of [
      [`nested/.agents/agents/${profileId}.md`, `---\nname: ${profileId}\n---\n${payload}`],
      [".agent/agents/opencode-harness-v2/agent.md", payload],
      ["_agents/agents/opencode-auxiliary-v1.md", payload],
      ["_agent/agents.json", '{"opencode-harness-v2":{}}'],
      [".gemini/config/agents.json", '{"opencode-auxiliary-v1":{}}'],
      [".gemini/config/agents/opencode-harness-v2.md", payload],
      [".gemini/config.json", "{"],
      [".gemini/config.json", JSON.stringify({ personal_customization_dir: redirect })],
    ] as const) {
      const file = write(relative, content)
      expect(start).toThrow(/^Cannot verify the OpenCode harness profile\.$/)
      fs.unlinkSync(file)
    }
    for (const [relative, content] of [
      [".agent/agents/alias.md", payload],
      ["_agents/agents/alias/agent.md", payload],
      ["_agents/agents.json", '{"agents":{"alias":{}}}'],
      [".gemini/config/agents/alias.md", payload],
      [".gemini/config.json", '{"theme":"light"}'],
    ] as const) {
      const file = write(relative, content)
      start().exit()
      fs.unlinkSync(file)
    }
    fs.symlinkSync("missing", path.join(root, ".agents/agents"))
    expect(start).toThrow(/harness profile/)
  }))

test("harness discovery stops at a nested .jj boundary or the folder itself outside a repository", () =>
  inHarnessWorkspace(async (cwd, root) => {
    const project = path.join(cwd, "app")
    fs.mkdirSync(project)
    const start = () => fixture(fakeStdin(), { cwd: project, harness: true }).exit()
    fs.mkdirSync(path.join(cwd, ".agents/agents"), { recursive: true })
    fs.writeFileSync(path.join(cwd, `.agents/agents/${profileId}.md`), payload)
    fs.mkdirSync(path.join(project, ".jj"))
    start()
    fs.rmdirSync(path.join(project, ".jj"))
    expect(start).toThrow(/harness profile/)
    fs.rmdirSync(path.join(root, ".git"))
    start()
    fs.mkdirSync(path.join(root, ".jj"))
    expect(start).toThrow(/harness profile/)
  }))

test.each([".git", ".jj"])("harness refuses a supplemental package ancestor shadow in a %s repository", (marker) =>
  inHarnessWorkspace(async (cwd, root) => {
    const plugin = path.join(root, "plugin")
    const src = path.join(plugin, "src")
    fs.mkdirSync(src, { recursive: true })
    fs.mkdirSync(path.join(plugin, marker))
    fs.cpSync(bundle, path.join(src, "harness"), { recursive: true })
    const modulePath = path.join(src, "harness-profile.ts")
    fs.copyFileSync(path.join(path.dirname(bundle), "harness-profile.ts"), modulePath)
    fs.copyFileSync(path.join(path.dirname(bundle), "harness-persona.ts"), path.join(src, "harness-persona.ts"))
    const { verifyHarnessProfile } = await import(modulePath)
    const verify = () => verifyHarnessProfile(cwd)
    verify()
    for (const [relative, content] of [
      ["src/_agent/agents.json", payload],
      [".gemini/config.json", payload],
      [".agents/agents/opencode-harness-v2.md", payload],
      [".agents/agents/opencode-auxiliary-v1/agent.md", payload],
    ] as const) {
      const shadow = path.join(plugin, relative)
      fs.mkdirSync(path.dirname(shadow), { recursive: true })
      fs.writeFileSync(shadow, content)
      expect(verify).toThrow(/^Cannot verify the OpenCode harness profile\.$/)
      fs.unlinkSync(shadow)
    }
    for (const [relative, content] of [
      [".agents/agents/alias.md", payload],
      [".agents/agents/alias/agent.md", payload],
      [".gemini/config/agents/alias.md", payload],
      [".gemini/config.json", '{"theme":"light"}'],
    ] as const) {
      const shadow = path.join(plugin, relative)
      fs.mkdirSync(path.dirname(shadow), { recursive: true })
      fs.writeFileSync(shadow, content)
      verify()
      fs.unlinkSync(shadow)
    }
  }))

test.each([".git", ".jj"])("harness never creates a persona under a separate %s temp repository", (marker) =>
  withRuntime(async (cwd, tmp) => {
    fs.mkdirSync(path.join(tmp, marker))
    const start = () => fixture(fakeStdin(), { cwd, harness: true, harnessContext: payload }).exit()
    expect(start).toThrow(/harness profile/)
    expect(fs.readdirSync(tmp)).toEqual([marker])
  }))

test("harness accepts only the intact single-profile package tree", () =>
  inHarnessWorkspace(async (cwd, root) => {
    // Import a disposable installation, never mutate the checkout's package.
    const copy = path.join(root, "harness")
    fs.cpSync(bundle, copy, { recursive: true })
    for (const file of fs.readdirSync(path.dirname(bundle)).filter((file) => file.endsWith(".ts"))) {
      fs.copyFileSync(path.join(path.dirname(bundle), file), path.join(root, file))
    }
    const { AcpProcess: Installed } = await import(path.join(root, "acp-client.ts"))
    const start = () => new Installed({ cwd, harness: true }, Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    }))
    const profile = path.join(copy, `.agents/agents/${profileId}.md`)
    start()
    const original = fs.readFileSync(profile)
    fs.writeFileSync(path.join(copy, "extra"), "")
    expect(start).toThrow(/harness profile/)
    fs.unlinkSync(path.join(copy, "extra"))
    fs.writeFileSync(profile, Buffer.alloc(original.length))
    expect(start).toThrow(/harness profile/)
    fs.writeFileSync(profile, Buffer.alloc(65537))
    expect(start).toThrow(/harness profile/)
    fs.unlinkSync(profile)
    expect(start).toThrow(/harness profile/)
    fs.symlinkSync(path.join(bundle, `.agents/agents/${profileId}.md`), profile)
    expect(start).toThrow(/harness profile/)
    fs.unlinkSync(profile)
    fs.mkdirSync(profile)
    expect(start).toThrow(/harness profile/)
    fs.rmSync(path.join(copy, ".agents"), { recursive: true })
    fs.symlinkSync(path.join(bundle, ".agents"), path.join(copy, ".agents"), "dir")
    expect(start).toThrow(/harness profile/)
  }))

test("timing is disabled unless ANTIGRAVITY_ACP_TIMING=1", async () => {
  for (const value of [undefined, "0", "true"] as const) {
    const h = timingHarness(value)
    try {
      const init = h.proc.initialize()
      h.child.stdout.write(rpc(1, { protocolVersion: 1, agentCapabilities: {} }))
      await withinTick(init)

      const p = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
      h.child.stdout.write(
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }),
      )
      h.child.stdout.write(rpc(2, { stopReason: "end_turn" }))
      await withinTick(p)

      expect(h.output()).toBe("")
    } finally {
      await h.finish()
    }
  }
})

test("startup timing emits strict per-RPC phase/ms and hides errors", async () => {
  const h = timingHarness("1")
  try {
    const calls = [
      () => h.proc.initialize(),
      () => h.proc.authenticate({ methodId: "oauth-personal" }),
      () => h.proc.newSession({ cwd: "/nonexistent" }),
      () => h.proc.resumeSession({ sessionId: "SECRET", cwd: "/nonexistent" }),
    ]
    for (const [i, call] of calls.entries()) {
      const pending = call()
      h.child.stdout.write(rpc(i + 1, i === 0
        ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } }
        : i === 2 ? { sessionId: "SECRET" } : {}))
      await withinTick(pending)
    }
    expectPhases(h.output(), ["initialize", "authenticate", "session/new", "session/resume"])

    const failed = h.proc.initialize()
    h.child.stdout.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 5, error: { code: -1, message: "SECRET_ERROR /private/path" } })}\n`,
    )
    await expect(withinTick(failed)).rejects.toThrow("SECRET_ERROR")
    expectPhases(h.output(), ["initialize", "authenticate", "session/new", "session/resume", "initialize"])
  } finally {
    await h.finish()
  }
})

test("first_update fires once for the first meaningful text, thought, or tool", async () => {
  const updates = [
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET" } },
    { sessionUpdate: "tool_call", toolCallId: "SECRET_ID", name: "bash" },
    { sessionUpdate: "tool_call_update", toolCallId: "SECRET_ID", status: "completed" },
  ]
  const ignored = [
    { sessionUpdate: "current_mode_update", modeId: "plan" },
    { sessionUpdate: "session_info_update", title: "SECRET" },
    { sessionUpdate: "usage_update", used: 9 },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "" } },
    { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "   \n\t " } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "" } },
    { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " \t" } },
  ]
  for (const update of updates) {
    const h = timingHarness("1")
    try {
      const pending = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
      for (const no of ignored) h.child.stdout.write(notify(no))
      expectPhases(h.output(), [])

      h.child.stdout.write(notify(update))
      expectPhases(h.output(), ["first_update"])

      h.child.stdout.write(
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET_MORE" } }),
      )
      h.child.stdout.write(
        notify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET_THOUGHT" } }),
      )
      h.child.stdout.write(notify({ sessionUpdate: "usage_update", used: 10 }))
      expectPhases(h.output(), ["first_update"])

      h.child.stdout.write(rpc(1, { stopReason: "end_turn" }))
      await withinTick(pending)
      expectPhases(h.output(), ["first_update"])
    } finally {
      await h.finish()
    }
  }
})

test("overlapping prompts emit first_update once and require the active session", async () => {
  const h = timingHarness("1")
  try {
    const first = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    const second = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    const text = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }

    h.child.stdout.write(notify(text, "other"))
    expectPhases(h.output(), [])

    h.child.stdout.write(notify(text))
    expectPhases(h.output(), ["first_update"])

    h.child.stdout.write(rpc(1, { stopReason: "cancelled" }))
    await withinTick(first)
    h.child.stdout.write(notify(text))
    expectPhases(h.output(), ["first_update"])

    h.child.stdout.write(rpc(2, { stopReason: "end_turn" }))
    await withinTick(second)

    const next = h.proc.prompt("s2", [{ type: "text", text: "SECRET" }])
    h.child.stdout.write(notify(text, "s1"))
    expectPhases(h.output(), ["first_update"])

    h.child.stdout.write(notify(text, "s2"))
    expectPhases(h.output(), ["first_update", "first_update"])

    h.child.stdout.write(rpc(3, { stopReason: "end_turn" }))
    await withinTick(next)
  } finally {
    await h.finish()
  }
})

test("a pre-aborted prompt leaves request id and first_update to the next session", async () => {
  const h = timingHarness("1")
  try {
    const controller = new AbortController()
    controller.abort(new Error("SECRET"))
    const aborted = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }], { signal: controller.signal })
    const pending = h.proc.prompt("s2", [{ type: "text", text: "SECRET" }])
    await expect(withinTick(aborted)).rejects.toThrow("SECRET")

    h.child.stdout.write(
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }, "s2"),
    )
    expectPhases(h.output(), ["first_update"])

    h.child.stdout.write(rpc(1, { stopReason: "end_turn" }))
    await withinTick(pending)
    expectPhases(h.output(), ["first_update"])
  } finally {
    await h.finish()
  }
})

test("a synchronous stdin.write and options getter RPC both settle with first_update", async () => {
  let h!: ReturnType<typeof timingHarness>
  const requests: any[] = []
  const stdin = Object.assign(new Writable(), {
    write(chunk: string, done: (err?: Error | null) => void) {
      const request = JSON.parse(String(chunk))
      requests.push(request)
      if (request.method === "session/prompt") {
        h.child.stdout.write(
          notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }),
        )
        h.child.stdout.write(rpc(request.id, { stopReason: "end_turn" }))
      } else {
        h.child.stdout.write(rpc(request.id, {}))
      }
      done()
      return true
    },
  })
  h = timingHarness("1", stdin)
  try {
    let other: Promise<any> | undefined
    const pending = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }], {
      get timeoutMs() {
        other = h.proc.request("other", {})
        return 0
      },
    })
    expect(await withinTick(other!)).toEqual({})
    expect(await withinTick(pending)).toEqual({ stopReason: "end_turn" })
    expect(requests.map((request) => request.method)).toEqual(["other", "session/prompt"])
    expectPhases(h.output(), ["first_update"])
  } finally {
    await h.finish()
  }
})

test("a prompt that fails to serialize emits no first_update or stale turn", async () => {
  let h!: ReturnType<typeof timingHarness>
  const writes: string[] = []
  const stdin = Object.assign(new Writable(), {
    write(chunk: string, done: (err?: Error | null) => void) {
      writes.push(String(chunk))
      done()
      return true
    },
  })
  h = timingHarness("1", stdin)
  try {
    const bad = h.proc.prompt("s1", [
      {
        toJSON() {
          h.child.stdout.write(
            notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }),
          )
          throw new Error("SECRET_SERIALIZE")
        },
      },
    ] as any)
    await expect(withinTick(bad)).rejects.toThrow("Cannot serialize ACP request session/prompt")
    expect(writes).toHaveLength(0)
    expect(h.proc["pending"].size).toBe(0)
    expectPhases(h.output(), [])

    const good = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    expect(writes).toHaveLength(1)
    const request = JSON.parse(writes[0])
    expect(request).toMatchObject({ method: "session/prompt", params: { sessionId: "s1" } })
    h.child.stdout.write(
      notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }),
    )
    h.child.stdout.write(rpc(request.id, { stopReason: "end_turn" }))
    expect(await withinTick(good)).toEqual({ stopReason: "end_turn" })
    expectPhases(h.output(), ["first_update"])
  } finally {
    await h.finish()
  }
})

test("a reply followed by a late same-session update in one chunk is not first_update", async () => {
  const h = timingHarness("1")
  try {
    const pending = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    h.child.stdout.write(
      rpc(1, { stopReason: "end_turn" }) +
        notify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }),
    )
    expectPhases(h.output(), [])
    expect(await withinTick(pending)).toEqual({ stopReason: "end_turn" })
    expectPhases(h.output(), [])
  } finally {
    await h.finish()
  }
})

test("independent overlapping sessions measure first_update separately", async () => {
  const h = timingHarness("1")
  try {
    const first = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    const second = h.proc.prompt("s2", [{ type: "text", text: "SECRET" }])
    const text = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }

    h.child.stdout.write(notify(text, "s2"))
    expectPhases(h.output(), ["first_update"])
    h.child.stdout.write(notify(text, "s2"))
    expectPhases(h.output(), ["first_update"])

    h.child.stdout.write(notify(text, "s1"))
    expectPhases(h.output(), ["first_update", "first_update"])

    h.child.stdout.write(rpc(1, { stopReason: "end_turn" }))
    await withinTick(first)
    h.child.stdout.write(rpc(2, { stopReason: "end_turn" }))
    await withinTick(second)
    expectPhases(h.output(), ["first_update", "first_update"])
  } finally {
    await h.finish()
  }
})

test("timing returns original RPC promises and keeps reply reactions before onExit", async () => {
  const h = timingHarness("1")
  const order: string[] = []
  h.onExit.mockImplementation(() => {
    order.push("onExit")
  })
  const request = h.proc.request.bind(h.proc)
  let sent: Promise<any> | undefined
  h.proc.request = ((...args: Parameters<typeof request>) => (sent = request(...args))) as typeof h.proc.request
  try {
    const init = h.proc.initialize()
    expect(init).toBe(sent)
    h.child.stdout.write(rpc(1, { protocolVersion: 1, agentCapabilities: {} }))
    await withinTick(init)

    const fulfilled = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    expect(fulfilled).toBe(sent)
    const rejected = h.proc.request("other", {})
    fulfilled.then(() => order.push("fulfilled"))
    rejected.catch(() => order.push("rejected"))

    h.child.stdout.write(rpc(2, { stopReason: "end_turn" }))
    h.exit()
    await withinTick(Promise.all([fulfilled, rejected.catch(() => undefined)]))
    await tick()

    expect(order).toEqual(["fulfilled", "rejected", "onExit"])
    expect(h.onExit).toHaveBeenCalledTimes(1)
    expectPhases(h.output(), ["initialize"])
  } finally {
    await h.finish()
  }
})

const argvModes = [
  ["default", undefined, []],
  ["legacy opt-in", "1", ["--process-per-session"]],
] as const
const argvShapes = [
  ["minimal", {}, []],
  [
    "extras",
    { dangerouslySkipPermissions: true, extraDirs: ["/nonexistent/acp-a", "", "/nonexistent/acp-b"] },
    ["--dangerously-skip-permissions", "--add-dir", "/nonexistent/acp-a", "--add-dir", "/nonexistent/acp-b"],
  ],
] as const
for (const [mode, perSession, flag] of argvModes)
  for (const [shape, options, extra] of argvShapes)
    test(`spawn argv ${mode} ${shape}`, async () => {
      expect(await actualArgv(perSession, options)).toEqual([["acp", "--stdio", ...flag, ...extra]])
    })
test("spawn argv ignores non-explicit process-per-session values", async () => {
  for (const value of ["", "0", "true"] as const) {
    expect(await actualArgv(value, {})).toEqual([["acp", "--stdio"]])
  }
})

test("overlapping same-session supplemental prompts share first_update with independent write receipts", async () => {
  const stdin = fakeStdin()
  const h = timingHarness("1", stdin)
  try {
    const request = h.proc.request.bind(h.proc)
    const hooked: Promise<unknown>[] = []
    h.proc.request = ((...args: Parameters<typeof request>) => {
      const pending = request(...args)
      hooked.push(pending)
      return pending
    }) as typeof h.proc.request

    const receiptCalls = [0, 0]
    const receipt: { first?: Promise<void>; second?: Promise<void> } = {}
    const base = h.proc.prompt("s1", [{ type: "text", text: "SECRET" }])
    const firstSupplement = h.proc.prompt("s1", [{ type: "text", text: "SECRET_STEER_1" }], {
      onWrite(written) {
        receiptCalls[0]++
        receipt.first = written
      },
    })
    const secondSupplement = h.proc.prompt("s1", [{ type: "text", text: "SECRET_STEER_2" }], {
      onWrite(written) {
        receiptCalls[1]++
        receipt.second = written
      },
    })

    expect(hooked).toHaveLength(3)
    expect(base).toBe(hooked[0])
    expect(firstSupplement).toBe(hooked[1])
    expect(secondSupplement).toBe(hooked[2])
    expect(receiptCalls).toEqual([1, 1])
    expect(receipt.first).toBeInstanceOf(Promise)
    expect(receipt.second).toBeInstanceOf(Promise)
    expect(receipt.first).not.toBe(receipt.second)
    const firstWritten = receipt.first!
    const secondWritten = receipt.second!
    expect(h.proc["pending"].size).toBe(3)
    expect(h.proc["pendingWrites"].size).toBe(2)

    const flushed = [false, false]
    firstWritten.then(() => { flushed[0] = true }, () => {})
    secondWritten.then(() => { flushed[1] = true }, () => {})
    const settled = [false, false]
    firstSupplement.then(() => { settled[0] = true }, () => {})
    secondSupplement.then(() => { settled[1] = true }, () => {})
    const idAt = (writeIndex: number) => JSON.parse(stdin.writes[writeIndex].line).id as number
    const meaningful = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "SECRET" } }

    // Settle the base prompt first; only the two overlapping supplements remain live.
    stdin.writes[0].done()
    h.child.stdout.write(rpc(idAt(0), { stopReason: "end_turn" }))
    expect(await withinTick(base)).toEqual({ stopReason: "end_turn" })
    await tick()
    expect([h.proc["pending"].size, h.proc["pendingWrites"].size]).toEqual([2, 2])
    expect(settled).toEqual([false, false])
    expect(flushed).toEqual([false, false])
    expectPhases(h.output(), [])

    // Flush the first supplemental receipt; the second stays pending.
    stdin.writes[1].done()
    await withinTick(firstWritten)
    await tick()
    expect(flushed).toEqual([true, false])
    expect(h.proc["pendingWrites"].size).toBe(1)

    // A meaningful update with only the overlapping supplements live must fire first_update.
    h.child.stdout.write(notify(meaningful))
    expectPhases(h.output(), ["first_update"])
    h.child.stdout.write(notify(meaningful))
    expectPhases(h.output(), ["first_update"])

    // Settle the first supplemental prompt while the second sibling remains live.
    h.child.stdout.write(rpc(idAt(1), { stopReason: "end_turn" }))
    expect(await withinTick(firstSupplement)).toEqual({ stopReason: "end_turn" })
    expect(settled).toEqual([true, false])
    expect(flushed).toEqual([true, false])
    expect(h.proc["pendingWrites"].size).toBe(1)
    h.child.stdout.write(notify(meaningful))
    expectPhases(h.output(), ["first_update"])

    // Flush the second supplemental receipt independently after its sibling settled.
    stdin.writes[2].done()
    await withinTick(secondWritten)
    await tick()
    expect(flushed).toEqual([true, true])
    expect(h.proc["pendingWrites"].size).toBe(0)
    h.child.stdout.write(notify(meaningful))
    expectPhases(h.output(), ["first_update"])

    h.child.stdout.write(rpc(idAt(2), { stopReason: "end_turn" }))
    expect(await withinTick(secondSupplement)).toEqual({ stopReason: "end_turn" })
    await tick()
    expect(settled).toEqual([true, true])
    expect(h.proc["pending"].size).toBe(0)
    expect(h.proc["pendingWrites"].size).toBe(0)
    h.child.stdout.write(notify(meaningful))
    expectPhases(h.output(), ["first_update"])
  } finally {
    await h.finish()
  }
})
