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
- **No eager ACP startup per non-ACP request:** Do not eagerly spawn `agy acp`, bind `McpRelayServer`, or attach global SSE event streams when other OpenCode providers are in use. Requests to non-ACP models keep normal Code Mode and the existing history sanitizer (hosted ACP tool entries become text); existing startup model-catalog discovery when the cache is missing or stale is separate from this rule.
- **Native Desktop adapter first:** Update `gui/plugin.toml` / `gui/init.js` for GUI changes (minimal `server-rpc` capability; same controls and slash commands). The legacy `dist/gui-experimental.cjs` bundle is still built with `bun run build --configLoader native`, but there is no dual-host support; keep server-side guardrails authoritative for older clients that load the legacy bundle.
- **Host-owned permissions:** `agy` executes its native tools, not the plugin. Never auto-allow or auto-select `allow_once`/`reject_once` based on ACP mode; for each eligible request that offers `allow_once`, ask OpenCode's host permission system, never select `allow_always`/`reject_always`, cancel requests lacking `allow_once` without an assertion, and never promise that permissions are always granted.
- **Manual, idle-only resets:** Never add an automatic reset on a slow wait. `/agy-reset` must refuse while a turn or permission request is pending, and fresh handoffs must stay plain-text-only within the 16k cap plus current attachments (no old media, tools/results, or reasoning).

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
