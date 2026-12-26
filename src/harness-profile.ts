import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const HARNESS_PROFILE_ID = "opencode-harness-v2"
export const AUXILIARY_PROFILE_ID = "opencode-auxiliary-v1"
const auxiliaryDirectory = fileURLToPath(new URL("./auxiliary-agent", import.meta.url))
const auxiliaryFile = { size: 255, digest: "5f9691c13d341856a03e009de8567fe9137285770c9aa742cd4022b117bd1fe6" }
export const HARNESS_DIRECTORY = fileURLToPath(new URL("./harness", import.meta.url))
const harnessFile = { size: 413, digest: "761e5afc59da7edd8c11ae8eeead1f2b915eff220c108769ba49677719c498be" }
const verificationError = "Cannot verify the OpenCode harness profile."
const agentRoots = [".agents", ".agent", "_agents", "_agent"]

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error(verificationError)
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

export function harnessProfileId(context = ""): string {
  check(typeof context === "string" &&
    !context.includes("\0") && Buffer.from(context).toString() === context)
  return context ? `${HARNESS_PROFILE_ID}:${sha256(`${HARNESS_PROFILE_ID}\0${harnessFile.digest}\0${context}`)}` : HARNESS_PROFILE_ID
}

function checkPrivate(entry: fs.Stats, mode: number): void {
  check(entry.uid === process.getuid?.() && (entry.mode & 0o7777) === mode)
}

// The whole --add-dir tree is trusted, not just the requested filename.
function verifyTree(directory: string, expected: { size: number; digest: string }, agent = HARNESS_PROFILE_ID): Buffer {
  const generated = directory !== HARNESS_DIRECTORY && directory !== auxiliaryDirectory
  let file = directory
  for (const child of [".agents", "agents", `${agent}.md`]) {
    const dir = fs.lstatSync(file)
    check(dir.isDirectory())
    if (generated) checkPrivate(dir, 0o700)
    const names = fs.readdirSync(file)
    check(names.length === 1 && names[0] === child)
    file = path.join(file, child)
  }
  const entry = fs.lstatSync(file)
  check(entry.isFile() && entry.size === expected.size)
  if (generated) {
    checkPrivate(entry, 0o600)
    check(entry.nlink === 1)
  }
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const opened = fs.fstatSync(fd)
    check(opened.isFile() && opened.dev === entry.dev && opened.ino === entry.ino && opened.size === entry.size)
    const bytes = Buffer.alloc(entry.size)
    check(fs.readSync(fd, bytes, 0, bytes.length, 0) === bytes.length && fs.fstatSync(fd).size === bytes.length)
    check(sha256(bytes) === expected.digest)
    return bytes
  } finally {
    fs.closeSync(fd)
  }
}

function optionalDirectory(dir: string): boolean {
  const entry = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!entry) return false
  check(entry.isDirectory())
  return true
}

// A frontmatter name can override a filename. Don't parse arbitrary user
// profiles or configuration; reject possible definitions, not unrelated skills.
function checkAgentRoot(root: string): void {
  if (!optionalDirectory(root)) return
  check(!fs.lstatSync(path.join(root, "agents.json"), { throwIfNoEntry: false }))
  const agents = path.join(root, "agents")
  if (!optionalDirectory(agents)) return
  for (const entry of fs.readdirSync(agents, { withFileTypes: true })) {
    check(!entry.isSymbolicLink() && !/\.md$|^agents\.json$/i.test(entry.name))
    if (entry.isDirectory()) {
      check(!fs.lstatSync(path.join(agents, entry.name, "agent.md"), { throwIfNoEntry: false }))
    }
  }
}

// Discovery is independent for cwd and each --add-dir. Probe only repository
// markers until the boundary is known; a standalone folder has no ancestors.
function repositoryRoot(folder: string): string | undefined {
  for (let dir = folder; ; dir = path.dirname(dir)) {
    for (const marker of [".git", ".jj"]) {
      const entry = fs.lstatSync(path.join(dir, marker), { throwIfNoEntry: false })
      if (!entry) continue
      check(entry.isDirectory() || (marker === ".git" && entry.isFile()))
      return dir
    }
    if (dir === path.dirname(dir)) return
  }
}

function checkWorkspace(folder: string): string {
  const workspace = fs.realpathSync.native(folder)
  const boundary = repositoryRoot(workspace) ?? workspace
  // verifyTree already checks every entry in the supplemental folder itself.
  const bundled = folder === HARNESS_DIRECTORY || folder === auxiliaryDirectory
  if (bundled && workspace === boundary) return boundary
  for (let dir = bundled ? path.dirname(workspace) : workspace; ; dir = path.dirname(dir)) {
    for (const alias of agentRoots) checkAgentRoot(path.join(dir, alias))
    const gemini = path.join(dir, ".gemini")
    // A repository config can redirect personal_customization_dir.
    if (optionalDirectory(gemini)) check(!fs.lstatSync(path.join(gemini, "config.json"), { throwIfNoEntry: false }))
    if (dir === boundary) return boundary
  }
}

function preflight(cwd: string) {
  try {
    const base = verifyTree(HARNESS_DIRECTORY, harnessFile)
    checkWorkspace(HARNESS_DIRECTORY)
    const home = process.platform === "win32" ? process.env.USERPROFILE : process.env.HOME
    check(home && path.isAbsolute(home) && path.isAbsolute(cwd))
    check(!cwd.split(path.sep).includes("..") && !home.split(path.sep).includes(".."))
    check(fs.statSync(cwd).isDirectory())
    const project = checkWorkspace(cwd)
    const gemini = path.join(home, ".gemini")
    if (optionalDirectory(gemini)) checkAgentRoot(path.join(gemini, "config"))
    return { base, project, home }
  } catch {
    throw new Error(verificationError)
  }
}

/** Read-only preflight. Never surface filesystem paths or external content. */
export function verifyHarnessProfile(cwd: string): void {
  preflight(cwd)
}

function checkOutside(root: string, target: string): void {
  const relative = path.relative(root, target)
  check(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
}

function runtimeParent(home: string, project: string): string {
  const tmp = os.tmpdir()
  check(path.isAbsolute(tmp) && process.getuid && fs.constants.O_NOFOLLOW)
  // OS temp aliases (notably macOS /tmp) are fine. Use only the resolved
  // directory for creation. Keep both the requested and physical location
  // outside the personal tree, including configuration symlinks out of it.
  const parent = fs.realpathSync.native(tmp)
  const personal = fs.realpathSync.native(home)
  checkOutside(home, tmp)
  checkOutside(personal, tmp)
  checkOutside(personal, parent)
  // A relocated config root may also be addressed directly by its real
  // destination. Resolve directory metadata only, not configuration contents.
  const roots = [...agentRoots, ".gemini", ".config", ".opencode"].map((name) => path.join(personal, name))
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg && path.isAbsolute(xdg)) roots.push(xdg)
  for (const root of roots) {
    if (fs.lstatSync(root, { throwIfNoEntry: false })) checkOutside(fs.realpathSync.native(root), parent)
  }
  const stat = fs.lstatSync(parent)
  check(stat.isDirectory() && (stat.uid === process.getuid() || stat.uid === 0) &&
    (!(stat.mode & 0o022) || (stat.mode & 0o1000)))
  checkOutside(project, parent)
  // Never write persona bytes into another checkout, even a currently
  // shadow-free one. A standalone temp root adds no inherited customizations.
  check(!repositoryRoot(parent))
  return parent
}

// A normal host exit need not deliver child exit events. Keep a single
// synchronous cleanup handler only while runtime profiles exist.
const cleanups = new Set<() => void>()
function releaseAll() {
  for (const release of cleanups) release()
}

/** One immutable lease per AcpProcess. No shared cache or cross-process adoption. */
export function leaseHarnessProfile(cwd: string, context = "") {
  const { base, project, home } = preflight(cwd)
  if (harnessProfileId(context) === HARNESS_PROFILE_ID) {
    return { directory: HARNESS_DIRECTORY, verify: () => verifyHarnessProfile(cwd), release() {} }
  }
  // The bridge supplies only resolved role and rendered instructions, never history.
  const bytes = Buffer.concat([base, Buffer.from(`\n## OpenCode persona\n\n${context}\n`)])
  return privateProfile(cwd, home, project, HARNESS_PROFILE_ID, bytes)
}

export function leaseAuxiliaryProfile(cwd: string, context = "") {
  const verify = () => {
    try {
      preflight(cwd)
      verifyTree(auxiliaryDirectory, auxiliaryFile, AUXILIARY_PROFILE_ID)
      checkWorkspace(auxiliaryDirectory)
    } catch { throw new Error(verificationError) }
  }
  verify()
  if (context) {
    const { home, project } = preflight(cwd)
    const base = verifyTree(auxiliaryDirectory, auxiliaryFile, AUXILIARY_PROFILE_ID)
    harnessProfileId(context)
    return privateProfile(cwd, home, project, AUXILIARY_PROFILE_ID, Buffer.concat([base, Buffer.from(`\n${context}\n`)]))
  }
  return { directory: auxiliaryDirectory, verify, release() {} }
}

const marker = ".opencode-auxiliary-v1"
const swept = new Set<string>()
const stamp = (root: string, dir: fs.Stats, workspace: fs.Stats) =>
  JSON.stringify([marker, path.basename(root), dir.dev, dir.ino, workspace.dev, workspace.ino])

// Only reclaim our exact private layout. Never follow links, recurse into
// unknown data or infer ownership from a temp filename alone.
function removeWorkspace(root: string, expected?: string, ownerPid?: number) {
  const work = path.join(root, "workspace")
  const receipt = path.join(root, marker)
  const dir = fs.lstatSync(root)
  check(dir.isDirectory() && fs.realpathSync.native(root) === root)
  if (expected === undefined) checkPrivate(dir, 0o700)
  const child = fs.lstatSync(work), file = fs.lstatSync(receipt)
  check(child.isDirectory() && file.isFile() && file.nlink === 1)
  check(fs.readdirSync(root).length === 2 && !fs.readdirSync(work).length)
  if (expected === undefined) {
    checkPrivate(child, 0o700)
    checkPrivate(file, 0o600)
    check(Date.now() - file.mtimeMs >= 60 * 60_000)
  }
  const identity = stamp(root, dir, child)
  check((expected === undefined || expected === identity) && file.size === Buffer.byteLength(identity))
  const fd = fs.openSync(receipt, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const actual = fs.fstatSync(fd)
    check(actual.dev === file.dev && actual.ino === file.ino && actual.isFile() && actual.size === file.size)
    const body = Buffer.alloc(file.size)
    check(fs.readSync(fd, body, 0, body.length, 0) === body.length && body.toString("utf8") === identity)
  } finally { fs.closeSync(fd) }
  if (expected === undefined) {
    check(ownerPid)
    try { process.kill(ownerPid, 0); return } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") return
    }
  }
  check(stamp(root, fs.lstatSync(root), fs.lstatSync(work)) === identity)
  fs.rmdirSync(work)
  fs.unlinkSync(receipt)
  fs.rmdirSync(root)
}

function sweepWorkspaces(parent: string) {
  if (!process.getuid || !fs.constants.O_NOFOLLOW || swept.has(parent)) return
  swept.add(parent)
  try {
    const stat = fs.lstatSync(parent)
    check((stat.uid === process.getuid() || stat.uid === 0) && (!(stat.mode & 0o022) || (stat.mode & 0o1000)))
    for (const name of fs.readdirSync(parent)) {
      const match = /^oc-aux-([1-9]\d{0,8})-[a-zA-Z0-9]{6}$/.exec(name)
      if (!match) continue
      try { removeWorkspace(path.join(parent, name), undefined, Number(match[1])) } catch { /* not provably ours */ }
    }
  } catch { /* no proof of ownership: leave the temp tree alone */ }
}

export function leaseAuxiliaryWorkspace() {
  const parent = fs.realpathSync.native(os.tmpdir())
  sweepWorkspaces(parent)
  const root = fs.mkdtempSync(path.join(parent, `oc-aux-${process.pid}-`))
  const directory = path.join(root, "workspace")
  try {
    fs.mkdirSync(directory, { mode: 0o700 })
    const identity = stamp(root, fs.lstatSync(root), fs.lstatSync(directory))
    fs.writeFileSync(path.join(root, marker), identity, { flag: "wx", mode: 0o600 })
    function release() {
      if (!cleanups.delete(release)) return
      if (!cleanups.size) process.off("exit", releaseAll)
      try { removeWorkspace(root, identity) } catch { /* never remove substituted or nonempty trees */ }
    }
    if (!cleanups.size) process.once("exit", releaseAll)
    cleanups.add(release)
    return { directory, release }
  } catch (err) {
    try { fs.rmdirSync(directory) } catch {}
    try { fs.rmdirSync(root) } catch {}
    throw err
  }
}

function privateProfile(cwd: string, home: string, project: string, agent: string, bytes: Buffer) {
  let root: string | undefined
  let owner: fs.Stats | undefined
  function checkRoot(directory: string) {
    check(directory === root && fs.realpathSync.native(directory) === directory)
    const current = fs.lstatSync(directory)
    check(owner && current.isDirectory() && current.dev === owner.dev && current.ino === owner.ino)
  }
  function release() {
    if (!root) return
    if (cleanups.delete(release) && !cleanups.size) process.off("exit", releaseAll)
    try {
      checkRoot(root)
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      // Never follow a substituted root or report private paths during teardown.
    }
    root = undefined
  }
  try {
    const parent = runtimeParent(home, project)
    const directory = fs.mkdtempSync(path.join(parent, "oc-harness-"))
    root = directory
    owner = fs.lstatSync(directory)
    checkRoot(directory)
    checkPrivate(owner, 0o700)
    let dir = directory
    for (const child of [".agents", "agents"]) {
      dir = path.join(dir, child)
      fs.mkdirSync(dir, { mode: 0o700 })
      const created = fs.lstatSync(dir)
      check(created.isDirectory())
      checkPrivate(created, 0o700)
    }
    const expected = { size: bytes.length, digest: sha256(bytes) }
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW
    const fd = fs.openSync(path.join(dir, `${agent}.md`), flags, 0o600)
    try {
      fs.writeFileSync(fd, bytes)
    } finally {
      fs.closeSync(fd)
    }
    function verify() {
      try {
        checkOutside(preflight(cwd).project, directory)
        checkRoot(directory)
        check(!repositoryRoot(directory))
        verifyTree(directory, expected, agent)
      } catch {
        throw new Error(verificationError)
      }
    }
    verify()
    if (!cleanups.size) process.once("exit", releaseAll)
    cleanups.add(release)
    return { directory, verify, release }
  } catch {
    release()
    throw new Error(verificationError)
  }
}
