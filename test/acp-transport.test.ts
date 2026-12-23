import { expect, mock, test } from "bun:test"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough, Writable } from "node:stream"
import { setImmediate as tick } from "node:timers/promises"
import { AcpProcess, AcpTransportClosedError, AgyNotFoundError } from "../src/acp-client.js"

const payload = "private-test-payload"
const reply = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }) + "\n"

function fixture(stdin: Writable = new PassThrough()) {
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null,
    kill: mock(() => true), // No PID: signals can only reach this fake.
  })
  const onExit = mock(() => {})
  const proc = new AcpProcess(
    { cwd: "/nonexistent", binaryPath: "/nonexistent/no-binary", onExit },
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
