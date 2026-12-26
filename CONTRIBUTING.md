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
   bun run build --configLoader native
   ```

3. Test the native Desktop adapter locally by placing or symlinking the repo under `~/.config/opencode/plugins/opencode-antigravity-acp` and opening OpenCode Desktop. The package export `./gui-experimental` points at `gui/plugin.toml`, so Desktop loads `gui/plugin.toml` and `gui/init.js` directly from source with no GUI compile step. OpenCode Desktop asks you to approve/enable the plugin before it runs, listing its origin and minimal `server-rpc` capability; approval is tied to file hashes, so changed files ask again. Reopen OpenCode Desktop if it was already running.

   The legacy CommonJS GUI bundle (`dist/gui-experimental.cjs`, built from `src/gui.tsx`) is still produced with `bun run build --configLoader native`, but it has no dual-host support: OpenCode V2.6.7 ignores legacy `.cjs` GUI bundles. Native GUI changes belong in `gui/`, and server-side guardrails must still hold for older clients that load the legacy bundle.

## Non-Negotiable Architecture & Safety Rules

Pull requests **must** preserve these core invariants:

- **Official ACP only:** Never extract OAuth tokens from Antigravity storage, spoof client headers, or call private Cloud Code HTTP endpoints directly.
- **Strict context allowlist:** Keep `tools.opencode.*` / `session_move` stripped before prompts or MCP tool descriptions reach `agy acp`.
- **Fail-fast on upstream errors:** Do not add automatic retry loops on `429` / quota / permission errors, and never emit retryable stream errors on plugin unload.
- **No eager ACP startup per non-ACP request:** Do not eagerly spawn `agy acp`, bind `McpRelayServer`, or attach global SSE event streams when other OpenCode providers are in use. Requests to non-ACP models keep normal Code Mode and the existing history sanitizer (hosted ACP tool entries become text); existing startup model-catalog discovery when the cache is missing or stale is separate from this rule. Code Mode starts on demand from real session work; selecting a model does not start a background child process.
- **Native Desktop adapter first:** Update `gui/plugin.toml` / `gui/init.js` for GUI changes (minimal `server-rpc` capability; same controls and slash commands). The legacy `dist/gui-experimental.cjs` bundle is still built with `bun run build --configLoader native`, but there is no dual-host support; keep server-side guardrails authoritative for older clients that load the legacy bundle.
- **Host-owned permissions:** ACP modes are never an auto-allow grant. In default Code Mode, `agy`'s ACP `session/request_permission` before MCP `tools/call` is only its catalog-matched, single-use `allow_once` wrapper gate; real OpenCode host execution permissions apply after HTTP `tools/call` and cannot be bypassed by it. In Pure ACP, `agy` executes native tools and eligible live-turn `session/request_permission` requests are gated through OpenCode's host permission system, returning only `allow_once`/`reject_once` (never `allow_always`/`reject_always`) and cancelling requests lacking `allow_once` without a host assertion. Never promise that permissions are always granted.
- **Manual, idle-only resets:** Never add an automatic reset on a slow wait. `/agy-reset` must refuse while a turn or permission request is pending, and fresh handoffs must stay plain-text-only within the 16k cap plus current attachments (no old media, tools/results, or reasoning). An incompatible binding is migrated at startup, not by issuing a manual reset.

## Default Code Mode Harness

Code Mode uses the host-dispatched harness as its only path. Preserve these rules and do not add an environment or configuration switch back to another Code Mode implementation; Pure ACP remains native and unchanged. Rollback is by reverting the flip patch.

- **Packaged agent and bounded persona:** Use the dedicated packaged file `src/harness/.agents/agents/opencode-harness-v1.md`, verify its exact bytes, and launch with `--agent opencode-harness-v1` and `--add-dir <plugin src/harness>` (or, when a persona body exists, `--add-dir <private temp agent dir>` containing the verified packaged bytes plus that persona). The agent must declare `tools: []`. Build the persona only from the selected string-typed OpenCode `agent.system` and allowlisted instruction metadata: `core/instructions`, `core/skill-guidance` (including the skill index), `core/mcp-guidance`, and `core/codemode` via metadata only. Sanitize and cap the persona body at 24 KiB, bind its content hash into the harness profile, keep generated copies private, and remove them on disposal/exit. Use the optional preamble only as a first-prompt fallback when the persona body is absent. Sanitization is best-effort: arbitrary prose included in the persona is sent to `agy` and its secrecy is not guaranteed. Never install or modify files in the user's workspace or global agent/config folders. Discovery checks for `cwd` and each `--add-dir` follow the published `.git`/`.jj` boundary, or the standalone folder only; explicit live verification remains mandatory.
- **Eager `oc` and full snapshot:** Attach only the `oc` MCP server eagerly via `session/new` and `session/resume`; do not add MCP servers lazily or mid-session. Expose the full live host tool snapshot as OpenCode exposes it (for example `read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, and other live tools); connected MCP tools stay reachable through `execute` discovery or directly as exposed. The plugin never supplies connected-server secrets through the `oc` relay; the only relay authorization supplied is the per-provision loopback `oc` bearer. `agy` remains Google's official, unmodified CLI with its normal inherited process environment and auth/account paths, subject only to OAuth-specific ambient-key exclusions; this is not universal secret scrubbing, so operators should launch OpenCode with a minimal safe environment. Map valid ACP form elicitation to host `question` only when registered, enabled, and allowed; otherwise decline or cancel, with no native question fallback.
- **Agent loop and host dispatch:** `agy` retains the entire agent loop and inference. Do not add a raw inference proxy or run OpenCode inference between tool steps. An intermediate `tool_calls` finish from the host view parks the existing ACP prompt as one live prompt/turn; host tool results return so `agy` continues that same prompt. Every Code Mode OpenCode tool call must be host-dispatched, with no native fallback. Surface and deny native tool calls or protocol anomalies; the plugin governs only the protocol traffic it observes and cannot guarantee prevention of upstream actions outside the protocol.
- **Two permission gates, in order:** Before HTTP `tools/call`, `agy` sends its own ACP `session/request_permission`. The bridge may return `allow_once` once only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update. ACP mode never grants it, `tools/list` never proves a later call, and this is not OpenCode host execution permission. After HTTP `tools/call` arrives, relay HTTP bearer, session-owner, and turn-owner checks apply independently; only then does the host dispatch the real OpenCode tool, where OpenCode's host execution permissions may allow or deny. Host execution approval comes after HTTP, never before; ACP wrapper approval never bypasses host denial. Surface every error and deny missing, late, stale, mismatched, or cross-owner/turn requests. The per-provision HTTP bearer is reused normally across calls; replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity.
- **Profile-bound resume:** Never resume across known projects, modes, template versions or selected agents. A legacy profile without an agent fingerprint must match the full launch persona once. Subsequent guidance changes belong in a bounded update, not a new session. For catalog changes prefer a verified live re-list, otherwise resume the same ID on a fresh child or restrict calls to unchanged contracts. Migrate incompatible or provably unresumable bindings through the standard fresh-session text handoff. Store the replacement ID and pending flag atomically. Clear the flag only after a successful prompt reply. Keep the ID on transient errors; fail closed on malformed storage.
- **Auxiliary isolation:** Route `generate`, `title` and checkpoint text generation before any primary session lookup in both modes. Use the packaged tool-less profile and a disposable process per request. Keep two running and two queued, cancellation-aware, with a 26-second end-to-end provider budget. Do not reuse the interactive directory, catalog, permissions, cancellation barrier, session ID or storage. Never copy credentials or authentication databases. Use the [disposable live checklist](./docs/harness-validation.md); a checklist is not deployment evidence.
- **Compaction ownership:** Keep the host input window unknown for ACP only. Never lower reported usage to avoid compaction. The only native command path is the session hook with a verified running manual record and an idle, matching, advertised session. Neither request headers nor a normal empty stop authorize a checkpoint. Never turn a status into a summary or discard oversized history.

## Submitting Changes

1. Fork the repository and create a topic branch (`git checkout -b fix/my-change`).
2. Add or update unit tests in `test/` for your changes.
3. Ensure `bun run typecheck`, `bun test`, and `bun run build --configLoader native` all pass.
4. Open a pull request with a clear summary of what changed and how it was tested.

## Releasing

Releases publish to npm automatically — no tokens, no 2FA prompts:

1. Bump the version in `package.json`, `src/acp-client.ts` (`clientInfo.version`), and `src/mcp-relay.ts` (`serverInfo.version`) so all three match.
2. Commit, then tag and push: `git tag vX.Y.Z && git push origin main vX.Y.Z` (the tag must equal `package.json` `version`, or CI fails loudly).
3. The `publish` workflow runs `typecheck` + `test` + `build`, then `npm publish --provenance` via OIDC trusted publishing.

One-time setup (repo owner only): on npmjs.com, open the package Settings → Trusted Publisher and add this GitHub repository. After that, publishing needs no stored secrets.
