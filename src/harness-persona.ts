import { extractSafeAcpContext, stripUnsafeInternalLines } from "./history-sanitizer.js"

const MAX_BODY = 24 * 1024
const MAX_SECTION = 128 * 1024
const PRIORITY = ["core/instructions", "core/skill-guidance", "core/mcp-guidance", "core/codemode"]

// Reject the entire source, not just a matched line: a value may be on a
// continuation line, or inside a multiline key or environment dump.
const RISK = [
  /-----\s*(?:begin|end)\b[^\n]*private key/i,
  /(?:password|passwd|pwd|passphrase|token|secret|credential|api[ _-]?key|access[ _-]?key|private[ _-]?key|cookie|session[ _-]?id|database[ _-]?url)[\w.-]{0,64}\s*[:=]/i,
  /(?:(?:\b|_)(?:key|pass|pwd)|auth(?:orization)?|\bx-[\w-]+|\bheaders?)\s*[:=]|\bbearer\s+\S+/i,
  /\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/,
  /(?:--(?:password|token|secret|api-key|header)|-H)\s+|:\/\/[^\s/]+@/,
  /\b(?:AKIA|ASIA|AIDA|AROA|AIza|sk-|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[baprs]-|ya29\.|eyJ)[\w.-]{8,}/,
  /(?:^|[^\w])(?:\.env\b|\.ssh\b|\.aws\b|\.netrc\b|\.npmrc\b|\.gnupg\b|id_(?:rsa|ed25519)\b)|\.(?:pem|p12|pfx|key)\b/i,
  /(?:^|[/\\])(?:\.?secrets?|credentials?|tokens?|auth\.json|service[-_]account)\b/i,
  /^[ \t]*(?:[-*+] +)?(?:export\s+)?[A-Z_][A-Z0-9_]*[ \t]*=/m,
  /\b_*[A-Z][A-Z0-9]*_[A-Z0-9_]+\s*:/,
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/,
]

// Compare a dequoted copy only; never rewrite the user's actual commands.
const QUOTES = /[\\„‚"'`\p{Pi}\p{Pf}]/gu
const INTERNAL = /tools\s*\??\s*\.\s*opencode\b|\bopencode\s*(?:\.\s*\w|\[|:)|[:=,\[]\s*opencode\b|\bsession[_ .-]move\b|\bworktree_(?:create|list|remove)\b/i
const NAMESPACE = /^(?:(?:#{1,6}|[-*+]|\d+[.)])\s+)?[*_]{0,3}opencode[*_]{0,3}\s*(?:$|[:,(\]]|[-–—](?:\s|$)|namespace\b)/i

// Exempt only complete negative instructions with generic objects. A value,
// path suffix or extra clause still goes through the full credential checks.
function isPolicy(line: string): boolean {
  const plain = line.trim().replace(/`/g, "")
  const action = /^(?:[-*+]\s+)?(?:never|do not|don't)\s+(?:echo|print|log|share|expose|commit|read)\s+/i
  if (!action.test(plain)) return false
  const object = plain.replace(action, "")
  return /^(?:\.env files?|~\/\.ssh keys?|bearer tokens?(?: (?:or|and) secrets?)?(?: in (?:logs?|output))?)[.!]?$/i.test(object)
}

function clean(text: string): string {
  if (text.length > MAX_SECTION) return ""
  const lines = text.split(/\r\n?|\n|\u2028|\u2029/)
  const probe = lines.map((line, i) => {
    const trimmed = line.trim()
    if (isPolicy(trimmed)) return ""
    if (/^(?:#{1,6} +)?Secrets:$/i.test(trimmed) &&
        (!lines[i + 1]?.trim() || isPolicy(lines[i + 1]!))) return ""
    return line
  }).join("\n")
  const dequoted = probe.replace(QUOTES, "")
  if (RISK.some((pattern) => pattern.test(probe) || (probe !== dequoted && pattern.test(dequoted)))) return ""

  const kept: string[] = []
  let frontmatter = false
  let skipIndent = Infinity
  for (const line of lines) {
    const trimmed = line.trim()
    if (frontmatter) {
      if (trimmed === "---" || trimmed === "...") frontmatter = false
      continue
    }
    if (!kept.length && trimmed === "---") {
      frontmatter = true
      continue
    }
    if (!trimmed && (!kept.length || skipIndent !== Infinity)) continue
    const indent = line.length - line.trimStart().length
    if (indent > skipIndent) continue
    const plain = trimmed.replace(QUOTES, "")
    if (NAMESPACE.test(plain) || INTERNAL.test(plain)) {
      skipIndent = indent
      continue
    }
    skipIndent = Infinity
    kept.push(line)
  }
  return stripUnsafeInternalLines(kept.join("\n"))
}

// Read only plain data fields. Don't stringify unknown objects or invoke
// accessors on unrelated provider/plugin input.
function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

export function harnessPersona(agent: string, agentSystem: string | undefined, system: readonly unknown[]): string {
  const identity = /^[\p{L}\p{N}][\p{L}\p{N}_. -]{0,95}$/u.test(agent) && clean(agent) ? `: ${agent}` : ""
  const heading = `## Selected OpenCode agent${identity}\n\nThe harness profile above takes precedence. Use only registered tools, respect host permissions, and delegate only when explicitly permitted and supported by a registered tool.`
  let remaining = MAX_BODY - Buffer.byteLength(heading)
  const sections = [heading]
  function append(label: string, text: string) {
    if (!text || !remaining) return
    const prefix = `\n\n### ${label}\n\n`
    let space = remaining - Buffer.byteLength(prefix)
    const lines: string[] = []
    for (const line of text.split("\n")) {
      const cost = Buffer.byteLength(line) + (lines.length ? 1 : 0)
      if (cost > space) break
      space -= cost
      lines.push(line)
    }
    if (!lines.length) return
    sections.push(prefix, lines.join("\n"))
    remaining = space
  }

  if (typeof agentSystem === "string") append("Agent instructions", clean(agentSystem))
  const groups = PRIORITY.map(() => [] as string[])
  // Reserve independent scan capacity for ordinary project rules even after
  // oversized indexes or rejected multiline sources consume the bulk budget.
  let bulkBudget = 4 * MAX_SECTION
  let projectReserve = MAX_SECTION
  let entriesLeft = 1024
  for (let i = 0; i < Math.min(system.length, 256) && entriesLeft > 0; i++) {
    const part = field(system, String(i))
    const role = field(part, "role")
    if (role !== undefined && role !== "system") continue
    const entries = field(field(field(part, "metadata"), "experimental"), "instructions")
    if (!Array.isArray(entries)) continue
    for (let j = 0; j < entries.length && entriesLeft > 0; j++, entriesLeft--) {
      const entry = field(entries, String(j))
      const key = field(entry, "key")
      if (typeof key !== "string") continue
      const rank = PRIORITY.indexOf(key)
      if (rank < 0) continue
      const text = field(entry, "text")
      if (typeof text !== "string" || text.length > MAX_SECTION) continue
      if (text.length <= bulkBudget) bulkBudget -= text.length
      else if (rank === 0 && text.length <= MAX_BODY && text.length <= projectReserve) projectReserve -= text.length
      else continue
      const safe = clean(text)
      if (!safe) continue
      const instructions = [{ key, text: safe }]
      groups[rank]!.push(extractSafeAcpContext([{ metadata: { experimental: { instructions } } }]))
    }
  }
  groups.forEach((group, rank) => {
    for (const text of group) append(PRIORITY[rank]!, text)
  })
  return sections.length > 1 ? sections.join("") : ""
}
