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
- **Trust projections, not vocabulary:** Keep host text in order; do not reconstruct origin labels, grade reports or compare instruction bodies to storage. Protect our transport identities, not content. Never serialize configuration, provider state or credentials as instructions.
- **Fail-fast on upstream errors:** Do not add automatic retry loops on `429` / quota / permission errors, and never emit retryable stream errors on plugin unload.
- **No eager ACP startup per non-ACP request:** Do not eagerly spawn `agy acp`, bind `McpRelayServer`, or attach global SSE event streams when other OpenCode providers are in use. Requests to non-ACP models keep normal Code Mode and the existing history sanitizer (hosted ACP tool entries become text); existing startup model-catalog discovery when the cache is missing or stale is separate from this rule. Code Mode starts on demand from real session work; selecting a model does not start a background child process.
- **Native Desktop adapter first:** Update `gui/plugin.toml` / `gui/init.js` for GUI changes (minimal `server-rpc` capability; only the `/agy-reset` and `/agy-reload` slash commands). The legacy `dist/gui-experimental.cjs` bundle is still built with `bun run build --configLoader native`, but there is no dual-host support; keep server-side guardrails authoritative for older clients that load the legacy bundle.
- **Host-owned permissions:** Only allow an observed, live `oc` wrapper once. OpenCode executes the tool after independently checking permissions. Deny other native activity.
- **Manual, idle-only resets:** Never reset on slow waits. Preserve host history, including tool-call data and supported inline media, but do not dispatch historical calls or replay hidden reasoning.

## Default Code Mode Harness

The host-dispatched harness is the only interactive path. Do not add a configuration or environment switch to bypass it.

- **Packaged agent:** Preserve the exact role and complete source text in the verified private agent. Retain `core/environment`, add cwd and platform only if absent, and omit `core/date`. Check file ownership and integrity, not guidance size.
- **Projection:** Preserve all visible projected parts, including skills, origin labels and chronological updates. Retain the host's tool descriptions. Match grouped media to their result IDs and preserve order. No URL fetches.
- **Eager `oc` and full snapshot:** Attach only the `oc` MCP server eagerly at new, resume or fork; do not add MCP servers lazily or mid-session. Expose the full live host snapshot. Never supply connected-server secrets through the relay; only the per-provision loopback `oc` bearer is supplied. Keep the official CLI, its own authentication paths and OAuth-specific ambient-key exclusions. The process environment is not universally scrubbed. Map valid ACP forms to host `question` only when registered, enabled and allowed; otherwise decline or cancel.
- **Agent loop and host dispatch:** `agy` retains the entire agent loop and inference. Do not add a raw inference proxy or run OpenCode inference between tool steps. An intermediate `tool_calls` finish from the host view parks the existing ACP prompt as one live prompt/turn; host tool results return so `agy` continues that same prompt. Every Code Mode OpenCode tool call must be host-dispatched, with no native fallback. Surface and deny native tool calls or protocol anomalies; the plugin governs only the protocol traffic it observes and cannot guarantee prevention of upstream actions outside the protocol.
- **Two permission gates, in order:** Before HTTP `tools/call`, `agy` sends its own ACP `session/request_permission`. The bridge may return `allow_once` once only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update. ACP mode never grants it, `tools/list` never proves a later call, and this is not OpenCode host execution permission. After HTTP `tools/call` arrives, relay HTTP bearer, session-owner, and turn-owner checks apply independently; only then does the host dispatch the real OpenCode tool, where OpenCode's host execution permissions may allow or deny. Host execution approval comes after HTTP, never before; ACP wrapper approval never bypasses host denial. Surface every error and deny missing, late, stale, mismatched, or cross-owner/turn requests. The per-provision HTTP bearer is reused normally across calls; replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity.
- **Profile-bound resume:** Never resume across projects, template versions or selected agents. Keep stale-owner and call-ID fences. Projected content does not grant authorization.
- **Auxiliary isolation:** Start individual tool-less requests directly. Propagate abort through setup and prompt, release the child on cancellation or disposal, and never grade summary headings or infer errors from prose.
- **Compaction ownership:** OpenCode owns the transcript. Keep the working cap separate from native occupancy and the threshold override child-only. No secondary input budget, transcript fragmentation or footer prompts. Fork at a settled point only when advertised. Test interruption and identity changes with the [disposable checklist](./docs/harness-validation.md).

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
