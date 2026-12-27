import { createHash } from 'node:crypto'
import fs, { constants as C, type Stats } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'

export const DIAG_ENV = 'ANTIGRAVITY_ACP_NOTIFY_DIAG' as const
export const DIAG_DIR_ENV = 'ANTIGRAVITY_ACP_NOTIFY_DIAG_DIR' as const
export const DIAG_MAX_BYTES = 256 * 1024

export function hashSessionId(sessionID: string | undefined): string {
  return sessionID?.trim() ? createHash('sha256').update('antigravity-acp:notify-diag:v1:').update(sessionID).digest('hex').slice(0, 12) : 'none'
}

export function safeAbsolute(p: string): boolean {
  return isAbsolute(p) && !p.includes('\0') && !p.split(/[\\/]/).includes('..')
}

export function resolveDiagDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  try {
    const custom = env[DIAG_DIR_ENV]
    if (custom !== undefined) return safeAbsolute(custom) ? join(custom, '.') : undefined
    const { XDG_STATE_HOME: state, HOME: home } = env
    const base = state && safeAbsolute(state) ? state : join(home && safeAbsolute(home) ? home : homedir(), '.local', 'state')
    const dir = join(base, 'opencode', 'antigravity-acp-notify-diag')
    return safeAbsolute(dir) ? dir : undefined
  } catch { return undefined }
}

function privateOwner(stat: Stats) {
  return !process.getuid || (stat.uid === process.getuid() && (stat.mode & 0o077) === 0)
}
function privateFile(stat: Stats) {
  return stat.isFile() && stat.nlink === 1 && privateOwner(stat)
}

export function safeDirectory(dir: string, create = false): string | undefined {
  return inspectDirectory(dir, create) ?? undefined
}

// Distinguish a missing component (null) from an unsafe one (undefined) so
// disabling an absent flag remains idempotent without probing past a symlink.
function inspectDirectory(dir: string, create: boolean): string | null | undefined {
  try {
    if (!safeAbsolute(dir)) return
    let canonical = resolve(dir)
    // Only macOS's two system aliases may be traversed, never a user symlink.
    if (process.platform === 'darwin') {
      const alias = /^\/(?:var|tmp)(?=\/|$)/.exec(canonical)?.[0]
      if (alias) {
        const st = fs.lstatSync(alias)
        if (st.isSymbolicLink() && st.uid === 0 && fs.realpathSync.native(alias) === `/private${alias}`) {
          canonical = `/private${canonical}`
        }
      }
    }
    let cur = parse(canonical).root
    for (const part of canonical.slice(cur.length).split(sep)) {
      cur = join(cur, part)
      let st = fs.lstatSync(cur, { throwIfNoEntry: false })
      if (!st) {
        if (!create) return null
        try { fs.mkdirSync(cur, { mode: 0o700 }) } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
        }
        st = fs.lstatSync(cur)
      }
      if (st.isSymbolicLink() || !st.isDirectory()) return
    }
    const leaf = fs.lstatSync(canonical)
    if (leaf.isSymbolicLink() || !leaf.isDirectory() || !privateOwner(leaf)) return
    if (fs.realpathSync.native(canonical) === canonical) return canonical
  } catch { return undefined }
}

const safeFlags = C.O_NOFOLLOW | C.O_NONBLOCK
function hasFlag(dir: string) {
  try {
    const safe = safeDirectory(dir)
    if (!safe) return false
    const fd = fs.openSync(join(safe, 'enabled'), C.O_RDONLY | safeFlags)
    try { return privateFile(fs.fstatSync(fd)) } finally { fs.closeSync(fd) }
  } catch { return false }
}

export function getDiagStatus(env: NodeJS.ProcessEnv = process.env) {
  try {
    const dir = resolveDiagDir(env)
    const paths = {
      dir, flagFile: dir && join(dir, 'enabled'), logFile: dir && join(dir, 'events.jsonl'),
      steerLogFile: dir && join(dir, 'steer-events.jsonl'),
    }
    if (env[DIAG_ENV] === '0') return { ...paths, enabled: false, source: 'env_off' } as const
    if (env[DIAG_ENV] === '1') return { ...paths, enabled: !!dir, source: 'env_on' } as const
    const enabled = !!dir && hasFlag(dir)
    return { ...paths, enabled, source: enabled ? 'flag_file' : 'default_off' } as const
  } catch {
    return { dir: undefined, flagFile: undefined, logFile: undefined, steerLogFile: undefined, enabled: false, source: 'default_off' } as const
  }
}
export function isDiagEnabled(env?: NodeJS.ProcessEnv): boolean { return getDiagStatus(env).enabled }

export function setDiagFlagFile(enabled: boolean, env: NodeJS.ProcessEnv = process.env): { readonly ok: boolean; readonly flagFile?: string; readonly reason?: string } {
  const unsafe = { ok: false, reason: 'unsafe_flag_path' }
  try {
    const dir = resolveDiagDir(env)
    if (!dir) return unsafe
    const safe = inspectDirectory(dir, enabled)
    if (!enabled && safe === null) return { ok: true }
    if (!safe) return unsafe
    const flagFile = join(safe, 'enabled')
    if (!enabled) {
      const stat = fs.lstatSync(flagFile)
      if (!stat.isFile() || (process.getuid && stat.uid !== process.getuid())) return unsafe
      fs.unlinkSync(flagFile)
    } else {
      const fd = fs.openSync(flagFile, C.O_WRONLY | C.O_CREAT | safeFlags, 0o600)
      try {
        const stat = fs.fstatSync(fd)
        if (!privateFile(stat)) return unsafe
        if (!stat.size) fs.writeSync(fd, '1\n')
      } finally { fs.closeSync(fd) }
    }
    return { ok: true, flagFile: join(dir, 'enabled') }
  } catch (err) {
    return !enabled && (err as NodeJS.ErrnoException)?.code === 'ENOENT' ? { ok: true } : unsafe
  }
}

interface Stream { readonly file: string; readonly archive: string }
interface Options { readonly env?: NodeJS.ProcessEnv; readonly maxBytes?: number }
function validStream({ file, archive }: Stream) {
  return (file === 'events.jsonl' && archive === 'events.1.jsonl') ||
    (file === 'steer-events.jsonl' && archive === 'steer-events.1.jsonl')
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

function acquireRotationLock(path: string): number | undefined {
  const create = () => fs.openSync(path, C.O_WRONLY | C.O_CREAT | C.O_EXCL | safeFlags, 0o600)
  try { return create() } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return
    const stale = fs.lstatSync(path)
    if (!privateFile(stale) || Date.now() - stale.mtimeMs < 5000 || !sameFile(stale, fs.lstatSync(path))) return
    fs.unlinkSync(path)
    return create()
  }
}

export function appendDiagLine(stream: Stream, line: string, options: Options = {}): boolean {
  try {
    const dir = resolveDiagDir(options.env)
    const names = { ...stream }
    if (!dir || !validStream(names)) return false
    const safe = safeDirectory(dir, true)
    if (!safe) return false
    const log = join(safe, names.file), archive = join(safe, names.archive)
    const max = Math.max(1024, bounded(options.maxBytes ?? DIAG_MAX_BYTES, DIAG_MAX_BYTES, DIAG_MAX_BYTES))
    const bytes = Buffer.byteLength(line)
    if (bytes > max) return false
    for (let attempt = 0; attempt < 2; attempt++) {
      const fd = fs.openSync(log, C.O_WRONLY | C.O_APPEND | C.O_CREAT | safeFlags, 0o600)
      let stat: Stats
      try {
        stat = fs.fstatSync(fd)
        if (!privateFile(stat)) return false
        if (stat.size + bytes <= max) return fs.writeSync(fd, line) === bytes
      } finally { fs.closeSync(fd) }
      if (attempt || safeDirectory(dir) !== safe) return false
      const lock = `${log}.lock`
      const lockFd = acquireRotationLock(lock)
      if (lockFd === undefined) return false
      try {
        // A different writer may have rotated between open and lock acquisition.
        let current: Stats
        try { current = fs.lstatSync(log) } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw err
        }
        if (!privateFile(current)) return false
        if (!sameFile(current, stat)) continue
        const old = fs.lstatSync(archive, { throwIfNoEntry: false })
        if (old && !privateFile(old)) return false
        fs.renameSync(log, archive)
      } finally {
        try {
          if (sameFile(fs.fstatSync(lockFd), fs.lstatSync(lock))) fs.unlinkSync(lock)
        } finally { fs.closeSync(lockFd) }
      }
    }
  } catch { return false }
  return false
}

export function readDiagJsonl<T>(stream: Stream, validate: (value: unknown) => T | undefined, options: Options = {}): { readonly events: T[]; readonly skippedMalformedLines: number } {
  const events: T[] = []
  let skippedMalformedLines = 0
  const dir = resolveDiagDir(options.env)
  const names = { ...stream }
  if (dir && validStream(names)) for (const file of [names.archive, names.file]) {
    try {
      const safe = safeDirectory(dir)
      if (!safe) break
      const fd = fs.openSync(join(safe, file), C.O_RDONLY | safeFlags)
      try {
        const stat = fs.fstatSync(fd)
        if (!privateFile(stat)) continue
        const size = Math.min(stat.size, DIAG_MAX_BYTES, Math.max(0, Math.floor(options.maxBytes ?? DIAG_MAX_BYTES)))
        const buf = Buffer.alloc(size)
        const bytes = fs.readSync(fd, buf, 0, size, stat.size - size)
        for (const line of buf.toString('utf8', 0, bytes).split('\n')) {
          if (!line.trim()) continue
          try {
            const event = validate(JSON.parse(line))
            if (event !== undefined) events.push(event)
            else skippedMalformedLines++
          } catch { skippedMalformedLines++ }
        }
      } finally { fs.closeSync(fd) }
    } catch { /* Missing or unsafe logs do not prevent reading the other file. */ }
  }
  return { events, skippedMalformedLines }
}

export function bounded(n: number, max: number, fallback: number) {
  return Number.isFinite(n) ? Math.max(1, Math.min(max, Math.trunc(n))) : fallback
}
export type Check = (value: unknown) => boolean
export function allowed(values: readonly unknown[]): Check {
  const set = new Set(values)
  return value => set.has(value)
}
export const isBool: Check = value => typeof value === 'boolean'
export const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
export const isDuration: Check = value => value === null || isCount(value)
export const isIsoUtc: Check = v => typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v
export const isAttemptId: Check = v => typeof v === 'string' && /^[0-9a-f]{8}$/.test(v)
export const isSessionHash: Check = v => typeof v === 'string' && /^(none|[0-9a-f]{12})$/.test(v)

// Only snapshot own, enumerable data properties. Never invoke getters or serialization hooks.
export function snapshotRecord(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const proto = Object.getPrototypeOf(value)
    if (proto !== null && proto !== Object.prototype) return
    const copy = Object.create(null)
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || ['__proto__', 'prototype', 'constructor', 'toJSON'].includes(key)) return
      const d = Object.getOwnPropertyDescriptor(value, key)
      if (!d?.enumerable || !Object.hasOwn(d, 'value')) return
      copy[key] = d.value
    }
    return copy
  } catch { return undefined }
}
export function matches(copy: Record<string, unknown>, checks: Record<string, Check>): boolean {
  return Object.keys(copy).length === Object.keys(checks).length &&
    Object.entries(checks).every(([key, check]) => Object.hasOwn(copy, key) && check(copy[key]))
}

export function formatCounts(values: unknown, keys: readonly (string | number)[]) {
  const counts = snapshotRecord(values)
  if (!counts) return '-'
  return keys.filter(k => Object.hasOwn(counts, k) && isCount(counts[k])).map(k => `${k}=${counts[k]}`).join(' ') || '-'
}
export function formatStatus(status: unknown) {
  const s = snapshotRecord(status)
  const source = allowed(['env_on', 'env_off', 'flag_file', 'default_off'])(s?.source) ? s?.source : 'default_off'
  return `${s?.enabled === true ? 'enabled' : 'disabled'} source=${source}`
}
export function countOrZero(value: unknown) { return isCount(value) ? value : 0 }
export function arrayValues(value: unknown, limit = Infinity): unknown[] {
  try {
    if (!Array.isArray(value)) return []
    const result: unknown[] = []
    for (const key of Object.keys(value)) {
      const i = Number(key)
      if (!isCount(i) || String(i) !== key || i >= limit || i >= 0xffffffff) continue
      result.push(Object.getOwnPropertyDescriptor(value, key)?.value)
    }
    return result
  } catch { return [] }
}
