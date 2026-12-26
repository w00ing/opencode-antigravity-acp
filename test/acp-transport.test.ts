import { expect, mock, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { PassThrough, Writable } from "node:stream"
import { setImmediate as tick } from "node:timers/promises"
import { AcpProcess, AcpProtocolError, AcpTransportClosedError, AgyNotFoundError } from "../src/acp-client.js"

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
  options: { dangerouslySkipPermissions?: boolean; extraDirs?: readonly string[] },
) {
  let dir: string | undefined
  let proc: AcpProcess | undefined
  const undo: (() => void)[] = []
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-argv-"))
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
