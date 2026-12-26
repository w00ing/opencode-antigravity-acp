export class GuidanceError extends Error {}

// Validate wire representation only, never the meaning of host-authored text.
export function instructionTransportError(text: string): string | undefined {
  if (Buffer.from(text).toString() !== text) return "Invalid OpenCode instruction encoding. Your prompt was not sent."
}

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return
  return Object.getOwnPropertyDescriptor(value, key)?.value
}

export function harnessPersona(_agent: string, agentSystem: string | undefined, system: readonly unknown[], cwd?: string): string {
  const sections: string[] = []
  let environment = false
  if (agentSystem) {
    sections.push(`# Agent role (from OpenCode)\n${agentSystem}`)
  }
  // ClaudeInstructions.instructions: replace part 0, then prefer the
  // complete source list over the hook-editable rendering when available.
  for (let i = 1; i < system.length; i++) {
    const part = field(system, String(i))
    const role = field(part, "role")
    if (role !== undefined && role !== "system") continue
    const rendered = field(part, "text")
    const entries = field(field(field(part, "metadata"), "experimental"), "instructions")
    if (!Array.isArray(entries) || !entries.every(entry =>
      typeof field(entry, "key") === "string" && typeof field(entry, "text") === "string")) {
      if (typeof rendered === "string") sections.push(rendered)
      continue
    }
    for (const entry of entries) {
      const key = field(entry, "key")
      const text = field(entry, "text") as string
      if (key === "core/environment" && text.trim()) environment = true
      if (key !== "core/date") sections.push(text)
    }
  }
  // The role and the joined instruction string are separate optional blocks.
  if (agentSystem && sections.length === 2 && sections[1] === "") sections.pop()
  if (!environment && cwd) sections.push(`cwd: ${cwd}; OS: ${process.platform}`)
  const body = sections.join("\n\n")
  const error = instructionTransportError(body)
  if (error) throw new GuidanceError(error)
  return body
}

// packages/ai/src/api.ts:535–546 and protocols/shared.ts:272.
export function systemUpdate(parts: readonly { type: string; text?: string }[]): string {
  const text = parts.filter(part => part.type === "text").map(part => part.text).join("\n")
  return `<system-update>\n${text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}\n</system-update>`
}
