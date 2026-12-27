# Contributing to `opencode-antigravity-acp`

Thanks for your interest in contributing!

## Development Setup

1. Clone the repository and install dependencies with [Bun](https://bun.sh):

   ```bash
   git clone https://github.com/system1970/opencode-antigravity-acp.git
   cd opencode-antigravity-acp
   bun install
   ```

2. Run checks:

   ```bash
   bun run typecheck
   bun test
   bun run build
   ```

   `bun run build` runs `tsc --noEmit`.

3. Test the native Desktop adapter locally by placing or symlinking the repo under `~/.config/opencode/plugins/opencode-antigravity-acp` and opening OpenCode Desktop. The Psychoscript GUI lives in `gui/plugin.toml` and `gui/init.js`; the package export `./gui-experimental` points at `gui/plugin.toml`, so Desktop loads the GUI directly from source with no GUI compile step. OpenCode Desktop may ask you to approve/enable the plugin before it runs, listing its origin and minimal `server-rpc` capability; approval, when required, is tied to file hashes, so changed GUI files may ask again. Reopen OpenCode Desktop if it was already running.

## Non-Negotiable Architecture & Safety Rules

Pull requests **must** preserve these core invariants:

- **Official ACP only:** Never extract OAuth tokens from Antigravity storage, spoof client headers, or call private Cloud Code HTTP endpoints directly.
- **Trust projections, not vocabulary:** Keep host text in order; do not reconstruct origin labels, grade reports or compare instruction bodies to storage. Protect our transport identities, not content. Never serialize configuration, provider state or credentials as instructions.
- **Fail-fast on upstream errors:** Do not add automatic retry loops on `429` / quota / permission errors, and never emit retryable stream errors on plugin unload. A permission error stops the rejected work without deleting the stored conversation binding; raw upstream error text stays hidden.
- **No eager ACP startup per non-ACP request:** Do not eagerly spawn `agy acp`, bind `McpRelayServer`, or attach global SSE event streams when other OpenCode providers are in use. Requests to non-ACP models keep normal Code Mode and the existing history sanitizer (hosted ACP tool entries become text); existing startup model-catalog discovery when the cache is missing or invalid is separate from this rule. Code Mode starts on demand from real session work; selecting a model does not start a background child process.
- **Native Desktop adapter first:** Update `gui/plugin.toml` / `gui/init.js` for GUI changes (minimal `server-rpc` capability; only the `/agy-reset` and `/agy-reload` slash commands). There is no legacy CommonJS GUI bundle or GUI build step; keep server-side guardrails authoritative.
- **Host-owned permissions:** Only allow an observed, live `oc` wrapper once. OpenCode executes the tool after independently checking permissions. Deny other native activity.
- **Manual resets:** Never interrupt active work or reset on slow waits. If an already cancelled owner is still settling, reset can proceed, waiting up to 10 seconds for settlement before retiring the owner. Preserve host history, including tool-call data and supported inline media, but do not dispatch historical calls or replay hidden reasoning.

## Default Code Mode Harness

The host-dispatched harness is the only interactive path. Do not add a configuration or environment switch to bypass it.

- **Packaged agent:** Preserve the exact role and complete source text in the verified private agent. Retain `core/environment`, add cwd and platform only if absent, and omit `core/date`. Check file ownership and integrity, not guidance size. Apply a changed role/guidance profile or selected agent by a verified role restart at a safe turn boundary (fresh session with framed history handoff), never by prepending guidance to prompts or reusing the old session.
- **Parked steps:** Switch agents at the tool-result boundary; same-agent guidance can wait. Steering alone must not interrupt the answer immediately. Flush all follow-up prompt writes before returning the MCP result, without waiting for predecessor RPC replies that may depend on that result. A flush confirms only the write. Keep the 10-second cancellation settlement bound separate.
- **Frontmatter:** Use `Bun.YAML.parse` for agent frontmatter and fail closed if a required check cannot run. Bun 1.3.13 provides this API locally; OpenCode 2.6.7 uses Bun in source, not proof of a particular deployed runtime.
- **Projection:** Preserve all visible projected parts, including skills, origin labels and chronological updates. Retain the host's tool descriptions. Match grouped media to their result IDs and preserve order. No URL fetches.
- **Eager `oc` and full snapshot:** Attach only the `oc` MCP server eagerly at new, resume or fork; do not add MCP servers lazily or mid-session. Expose the full live host snapshot. Never supply connected-server secrets through the relay; only the per-provision loopback `oc` bearer is supplied. Keep the official CLI, its own authentication paths and OAuth-specific ambient-key exclusions. The process environment is not universally scrubbed. Map only valid, round-trippable ACP forms to host `question` when registered, enabled and allowed; prefer structured answers captured from the tool result, reject ambiguous display text, and otherwise decline or cancel.
- **Agent loop and host dispatch:** `agy` retains the entire agent loop and inference. Do not add a raw inference proxy or run OpenCode inference between tool steps. An intermediate `tool_calls` finish from the host view parks the existing ACP prompt as one live prompt/turn; host tool results return so `agy` continues that same prompt. Every Code Mode OpenCode tool call must be host-dispatched, with no native fallback. Surface and deny native tool calls or protocol anomalies; the plugin governs only the protocol traffic it observes and cannot guarantee prevention of upstream actions outside the protocol.
- **Two permission gates, in order:** Before HTTP `tools/call`, `agy` sends its own ACP `session/request_permission`. The bridge may return `allow_once` once only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update. ACP mode never grants it, `tools/list` never proves a later call, and this is not OpenCode host execution permission. After HTTP `tools/call` arrives, relay HTTP bearer, session-owner, and turn-owner checks apply independently; only then does the host dispatch the real OpenCode tool, where OpenCode's host execution permissions may allow or deny. Host execution approval comes after HTTP, never before; ACP wrapper approval never bypasses host denial. Surface every error and deny missing, late, stale, mismatched, or cross-owner/turn requests. The per-provision HTTP bearer is reused normally across calls; replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity.
- **Profile-bound resume:** Never resume across projects, template versions or selected agents. Keep stale-owner and call-ID fences. Projected content does not grant authorization.
- **Auxiliary isolation:** Start individual tool-less requests directly. Pass the final Core request unchanged and unwrapped, keeping older turns and attachments in order. Forward explicit variants without forcing low effort; preserve normal catalog defaults, including combined model IDs when needed. Propagate abort through setup and prompt, release the child on cancellation or disposal, and never grade summary headings or infer errors from prose.
- **Compaction ownership:** OpenCode owns the transcript. Keep the working cap separate from native occupancy and the threshold override child-only. No secondary input budget, transcript fragmentation or footer prompts. Fork at a settled point only when advertised. Test interruption and identity changes with the [disposable checklist](./docs/harness-validation.md).

## Submitting Changes

1. Fork the repository and create a topic branch (`git checkout -b fix/my-change`).
2. Add or update unit tests in `test/` for your changes.
3. Ensure `bun run typecheck`, `bun test`, and `bun run build` all pass.
4. Open a pull request with a clear summary of what changed and how it was tested.

## Releasing

Releases publish to npm automatically — no tokens, no 2FA prompts:

1. Bump the version in `package.json`, `gui/plugin.toml`, `src/acp-client.ts` (`clientInfo.version`), and `src/mcp-relay.ts` (`serverInfo.version`) so all are in sync.
2. Commit, then tag and push: `git tag vX.Y.Z && git push origin main vX.Y.Z` (the tag must equal `package.json` `version`, or CI fails loudly).
3. The `publish` workflow runs `typecheck` + `test` + `build`, then `npm publish --provenance` via OIDC trusted publishing.

One-time setup (repo owner only): on npmjs.com, open the package Settings → Trusted Publisher and add this GitHub repository. After that, publishing needs no stored secrets.
