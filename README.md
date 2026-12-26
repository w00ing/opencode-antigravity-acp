# opencode-antigravity-acp

[![npm](https://img.shields.io/npm/v/opencode-antigravity-acp.svg)](https://www.npmjs.com/package/opencode-antigravity-acp)
[![CI](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Use your **Antigravity subscription models** inside **OpenCode Desktop & CLI** through Google's official local `agy acp` stdio protocol — seamless cross-model switching via plain-text-only handoff, a host-dispatched Code Mode harness by default, and native Pure ACP opt-out.

![Antigravity ACP running Gemini 4 Hydrogen in OpenCode Desktop](./assets/screenshot.jpg)

---

## Terms of Service & Compliance — Read First

This plugin drives **only** the official local `agy acp --stdio` Agent Client Protocol server installed by Google. It never extracts OAuth tokens, never spoofs IDE/API headers, and never replays private HTTP endpoints.

- Antigravity Terms: https://antigravity.google/terms
- Why third-party clients are restricted: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication
- Community ToS clarification: https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2

### Auth boundary: `oauth-personal` vs `GEMINI_API_KEY` vs `agent-platform`

For conversational sessions, explicit authentication after `initialize` is required before session setup. Model-catalog discovery only runs `initialize` → `session/new` and relies on cached `agy` sign-in; it does not authorize a conversational turn. If the agent advertises `authMethods`, the chosen method must be advertised as a non-terminal method; terminal methods require interactive `agy` sign-in and are not invoked by the plugin. Auth errors are never treated as success, and an unavailable or unsupported method fails safely without sending the prompt.

- **Consumer default (`oauth-personal`):** thin personal Google sign-in via your local `agy` CLI. After `initialize`, the plugin calls official `authenticate` with `{ methodId: "oauth-personal" }`. Use this for normal personal Antigravity usage.
- **`GEMINI_API_KEY` (`gemini-api-key`):** if `GEMINI_API_KEY` is set (or `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`), the plugin authenticates with `{ methodId: "gemini-api-key" }` using the Developer API key path documented for ACP.
- **`agent-platform`:** set `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (with `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + Application Default Credentials) for Gemini Enterprise Agent Platform usage.
- You can force a method explicitly with `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`; an unknown or empty value falls through to `gemini-api-key` when `GEMINI_API_KEY` is set, otherwise `oauth-personal`.

You are responsible for complying with the Antigravity Terms of Service, quota limits, and any Google policy changes. Every request runs against your real Antigravity account and shares your quota.

---

## Why ACP instead of OAuth / API-proxy plugins?

Plugins like OAuth token extractors or local reverse proxies pull credentials out of local storage and replay private Cloud Code / Antigravity HTTP endpoints with spoofed headers. Combined with automated retry loops on `429` responses, that pattern routinely triggers abuse bans.

This plugin follows the same official-harness architecture used by tools like **T3 Code** and **Zed ACP**:

| Aspect | OAuth / Proxy Plugins | `opencode-antigravity-acp` (Code Mode default, Pure ACP opt-out) |
| :--- | :--- | :--- |
| **Auth & headers** | Extracts OAuth tokens; spoofs IDE/API headers | None — spawns your local signed-in `agy acp` binary directly + official `authenticate` |
| **Protocol** | Unofficial private HTTP API emulation | Official stdio JSON-RPC Agent Client Protocol v1 (`agy acp --stdio`, single-process by default) |
| **Prompt injection** | Raw outer-harness system prompts / tool schemas leak upstream | Never injects outer `input.system` or `<workspace_tools_bridge>` / `<workspace_context>`; tool catalogs are served live over `oc` MCP. Default Code Mode uses only a sanitized, 24 KiB-capped bounded persona from the selected agent's typed `system` text and allowlisted OpenCode instruction metadata. Pure ACP clears outer system instructions and uses native `agy` tools. An optional [preamble](#optional-preamble) is first-prompt fallback only when the Code Mode persona body is absent. |
| **History replay** | Replays foreign model turns verbatim (incl. tool calls) | OpenCode owns history. The bridge can restore role-tagged text and completed results as data, not executable calls. Old media and hidden reasoning are not replayed. |
| **429 / Quota error handling** | Often retries repeatedly in tight loops | Fail-fast circuit breaker halts on attempt #1 and trips a 60s persisted cooldown |

---

## Features

- **History synchronization:** on OpenCode 2.6.7 an unchanged conversation sends only fresh input. Missing exchanges travel as role-tagged text. After edits, undo or compaction the bridge verifies a fork at a settled turn or starts a fresh agy conversation with the host's current history. Other providers retain their own context policies.
- **Host-dispatched Code Mode harness (default):** launches `agy acp --stdio` with the verified packaged agent (`tools: []`, `--agent opencode-harness-v1`) and attaches only the live `oc` MCP server at new, resume or verified fork load. `agy` owns the agent loop and inference. The live host tool snapshot (`read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, connected MCP via `execute` discovery or direct, and other exposed tools) is dispatched through OpenCode; native `agy` tools are not used in Code Mode and unexpected native activity is surfaced and denied. If HTTP MCP is not advertised, Code Mode fails with an explicit message to switch to Pure ACP; it never silently downgrades.
- **Pure ACP opt-out (native):** uses `mcpServers: []` (zero bridged MCPs), no harness persona, and native `agy` tools. Eligible native ACP permission requests are gated through OpenCode's host permission system. Switch via the ACP pill: `+ Code Mode` vs `Pure ACP`.
- **Bounded Code Mode persona:** built only from the selected string-typed OpenCode `agent.system` and allowlisted instruction metadata (`core/instructions`, `core/skill-guidance` including the skill index, `core/mcp-guidance`, and `core/codemode` via metadata only). It is sanitized, capped at 24 KiB, and content-hash bound into the harness profile; a non-empty body is combined with the packaged agent in a private temp copy requiring POSIX ownership, a safe private temp outside HOME/config/repositories, and no-follow opens. Generated personas are not supported on Windows—prefer Pure ACP. The optional [preamble](#optional-preamble) is first-prompt fallback only when the persona body is absent. Included prose is sent to `agy`; arbitrary prose secrecy is not guaranteed.
- **Two separate permission gates:** before HTTP MCP `tools/call`, `agy`'s ACP `session/request_permission` is only its wrapper gate. The bridge returns one single-use `allow_once` only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update; ACP modes never grant it and `tools/list` never proves a later call. After HTTP `tools/call`, relay bearer and session/turn-owner checks apply separately; only then does OpenCode run the tool under real host execution permissions, which may allow or deny. The per-provision bearer is reused normally across calls (not a per-call credential); replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and ACP tool-call observations and HTTP JSON-RPC IDs share no call identity. ACP wrapper approval never bypasses host denial, and host execution approval does not precede HTTP.
- **Usage and lifecycle:** token/context usage is reported when `agy` provides `usage_update` data; there is no billing integration or cost guarantee. Process-group teardown, `AbortSignal` cancellation, idle cleanup, a 90-minute default inactivity timeout, and no-replay loss handling remain. Unconfirmed outcomes are unknown: a silent command may have completed or still be running. Verify before resending.
- **Explicit ACP `authenticate()` + oauth env scrub:** conversational sessions require successful explicit authentication before session setup (catalog discovery uses cached `agy` sign-in; see [Auth boundary](#auth-boundary-oauth-personal-vs-gemini_api_key-vs-agent-platform)). When spawning `agy acp` for OAuth methods (`oauth-personal` / `oauth-business`), ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide with the login (kept for `gemini-api-key` / `agent-platform`).
- **Dynamic Live Model & Reasoning Effort Discovery:** Queries `agy acp` (`session/new` `configOptions` preferred, plus legacy `models.availableModels`), caches the catalog in OpenCode plugin storage (6h TTL, deduplicated across open workspaces), and exposes all models with their individual reasoning efforts (`low`, `medium`, `high`, `xhigh` where supported) without family-collapsing in OpenCode Desktop (`/agy-reload` refreshes the live catalog and providers). Selection prefers ACP `configOptions`; fallbacks are covered under [ACP v1 protocol and capability behavior](#acp-v1-protocol-and-capability-behavior).
- **Startup and model discovery:** If the catalog is missing or stale, plugin startup may launch `agy acp` in the background to discover models absent from the built-in fallback. A fresh cache requires no extra discovery launch. `McpRelayServer` binds only while Code Mode is active. Non-ACP requests do not eagerly spawn `agy acp`, bind the relay, or attach global SSE event streams, and they keep normal Code Mode; their existing history sanitizer converts hosted ACP tool entries to text. Code Mode sessions and relay start on demand from real session work; selecting a model does not start a background child process.
- **Native OpenCode Desktop Controls & Slash Commands:** A compact `ACP` composer pill/menu switches Approval Modes (`Auto`, `Accept edits`, `Ask`, `Plan`), ACP modes (`+ Code Mode` vs `Pure ACP`), or refreshes models, plus `/agy-reset` and `/agy-reload` slash commands, through the native Desktop adapter (see [Installation](#installation)). The status pill reflects on-demand startup. GUI warm requests do not launch a harness without fresh foreground context.

---

## Safety Guardrails & Honest Risks

### Built-in Guardrails

1. **Zero token extraction / zero spoofing:** Never reads Antigravity auth databases or modifies official `agy` headers or binaries.
2. **Bounded persona, not raw outer injection:** Outer `input.system` is cleared for ACP models; no `<workspace_tools_bridge>` / `<workspace_context>` or `appendSystemPrompt` is sent. Default Code Mode uses only the bounded persona — selected string-typed `agent.system` plus allowlisted metadata, sanitized, capped at 24 KiB, content-hash bound into the profile, and, when non-empty, combined with the packaged agent in a private temp copy. Pure ACP uses no harness persona and reduces `input.tools` to `question` for `ask_question`, with zero bridged MCP servers. The optional [preamble](#optional-preamble) is first-prompt fallback only when the Code Mode persona body is absent. Included prose goes to `agy`; arbitrary prose secrecy is not guaranteed.
3. **Host-dispatched Code Mode and two permission gates:** `agy` keeps the full agent loop and inference; the plugin is not an inference proxy, and OpenCode does not run inference between tool steps. Every Code Mode OpenCode tool is host-dispatched through `oc`; native calls or protocol anomalies are visible and denied, with no native fallback. ACP `session/request_permission` before MCP `tools/call` is only `agy`'s wrapper gate, eligible only with live-call evidence matching the catalog registration for exact provision/session/turn and exact observed tool name + call ID, and returns one single-use `allow_once`. After HTTP `tools/call`, relay bearer/owner checks apply separately and real OpenCode host execution permissions may allow or deny; ACP modes never grant access. The per-provision bearer is reused normally across calls, while replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected; ACP tool calls and HTTP JSON-RPC IDs share no call identity. Pure ACP keeps native `agy` tools gated through OpenCode's host permission system.
4. **No executable replay:** The bridge never invokes an earlier tool from the transcript. Historical results and OpenCode checkpoint text (which can include command descriptions) are untrusted data, not authorization. Tool schemas, approvals, old attachment bytes and hidden reasoning are not restored. Newly delivered supported images remain real attachments. Agent, project and mode isolation still applies independently of history matching.
5. **Fail-fast attempt-1 circuit breaker:** Detects upstream API/quota errors (`RESOURCE_EXHAUSTED`, `code 429`, `code 403`, `PERMISSION_DENIED`, `API error (attempt N)`), cancels/kills `agy acp` immediately, trips a persisted 60-second cooldown, and suppresses automatic replay after server restarts.
6. **Clean plugin disable / reload:** Disposing mid-turn terminates the AI SDK stream cleanly without emitting retryable error chunks so OpenCode doesn't enter retry loops.

### Honest Risks to Know

- **Not zero-risk:** Every request runs against your real Antigravity account and shares your Antigravity usage quota. Upstream terms of service, rate limits, or `agy acp` flags can change at Google's discretion.
- **Local CLI requirement:** Requires `agy` installed and authenticated on your machine.
- **GUI surface & host support:** The native Desktop adapter uses OpenCode Desktop's experimental GUI plugin API and requires approval before running; see [Installation](#installation) for native requirements, legacy CJS limits, and older-client guardrails.
- **No speed guarantee:** The plugin does not benchmark or accelerate Antigravity/provider response times. Large media in prior turns may contribute to a slow first update, but that is a hypothesis, not a proven cause; see [Slow first activity and lighter continuation](#slow-first-activity-and-lighter-continuation).
- **Side requests:** Notifications, titles and summaries run in separate disposable `agy` processes with the selected model and effort (low if available and unspecified), no tools, interactive persona or MCP servers. Two workers run and two wait FIFO for at most 12 seconds. A fifth request fails immediately. Titles and `generate` have a 22-second execution and 26-second total limit. Isolated summaries can take up to 15 minutes including waiting. Busy workers can cause notification fallback.
- **Text limits and cost:** Titles and `generate` use up to 16,000 and 32,000 UTF-16 units respectively. Summary and reconstruction text must fit both 4,194,304 UTF-16 units and 12,000,000 UTF-8 bytes. These are allocation limits, not promises of model capacity. Large histories use pages of at most 93,000 bytes, stopping if measured occupancy exceeds 950,000 tokens. Pages consume real turns and repeated cached input; large or background summaries can cost substantially more than a single prompt. Missing receipts, over-budget inputs or unusable summaries fail rather than substituting status text for a checkpoint.
- **Environment and secrets:** The plugin never supplies connected-server secrets through `oc`; only the per-provision loopback relay bearer is supplied. `agy` remains Google's official, unmodified CLI with its normal inherited process environment and auth/account paths, subject only to OAuth-specific ambient-key exclusions. This is not universal secret scrubbing; launch OpenCode with a minimal safe environment.
- **No host proof / shadow caveat:** `--add-dir` support, actual agent selection, and shadow paths are not authenticated-ACP validated; tool and agent names are not security identities. Preflight discovery for `cwd` and each `--add-dir` follows the published `.git`/`.jj` boundary (or the standalone folder only); explicit live verification remains mandatory, and passing preflight is not proof the CLI honored the packaged agent. The plugin also cannot guarantee prevention of upstream actions outside the protocol. See [docs/harness-validation.md](./docs/harness-validation.md) for the disposable live checklist and rollback procedure; documentation alone is not evidence of deployment or completed validation.

---

## Prerequisites

1. **OpenCode** `>= 2.3.2`. The native Desktop ACP pill and slash commands require a current OpenCode Desktop that loads the native GUI adapter; see [Installation](#installation) for host requirements.
2. **Antigravity CLI (`agy`)** installed and signed in (`agy --version` should work)
   - The default single-process `agy acp --stdio` server supports HTTP MCP (used by Code Mode) starting with [CLI 1.5.26](https://antigravity.google/docs/changelog/#rel-cli-1.5.26). For Code Mode on older releases, set `ANTIGRAVITY_ACP_PROCESS_PER_SESSION=1`; otherwise Code Mode reports an explicit error asking you to switch to Pure ACP. The plugin does not probe `agy --version`.
   - If OpenCode Desktop launches from a GUI menu without `~/.local/bin` or `/opt/homebrew/bin` in `PATH`, the plugin automatically probes common install paths and also supports setting `AGY_BIN=/path/to/agy`.

---

## Installation

### Option 1: Install via OpenCode CLI (Recommended)

```bash
opencode plugin add opencode-antigravity-acp
```

*(You can also install directly from GitHub via `opencode plugin add github:system1970/opencode-antigravity-acp`.)*

### Option 2: Clone into OpenCode's Auto-Discovered Plugin Folder

OpenCode v2 loads local plugins placed under `~/.config/opencode/plugins/`. Native GUI files load directly from source; no build step is required.

```bash
git clone https://github.com/system1970/opencode-antigravity-acp ~/.config/opencode/plugins/opencode-antigravity-acp
```

### First-run approval and host support

When OpenCode Desktop first runs the native GUI plugin (`./gui-experimental` → `gui/plugin.toml` + `gui/init.js`, minimal `server-rpc` capability), it asks you to approve/enable it and lists where it came from and its requested capability. Approval is tied to the SHA-256 hash of its files, so changed files ask again. Until approved, the ACP pill and slash commands may not appear. After approval, select any model under **Antigravity (ACP)** in the model picker.

OpenCode V2.6.7 ignores legacy CommonJS (`.cjs`) GUI bundles (the server logs a warning), so there is no dual-host mode. The legacy `dist/gui-experimental.cjs` bundle is still built by `bun run build --configLoader native`; older clients that load it rely on the server-side guardrails and are not supported as a second GUI host.

---

## ACP v1 protocol and capability behavior

- **ACP v1 negotiation:** `initialize` requests `protocolVersion: 1`; a missing or non-1 reply is rejected and the connection closed. Capabilities are honored only when advertised with the expected type; unadvertised features stay disabled.
- **Code Mode needs HTTP MCP:** if `mcpCapabilities.http` is not advertised, a Code Mode prompt fails before dispatch with an explicit message to switch to Pure ACP. Pure ACP uses no MCP servers.
- **Code Mode harness launch:** default Code Mode launches the verified packaged `opencode-harness-v1` agent with `tools: []` and `--add-dir` pointing to the packaged bundle, or to a private temp copy combining it with a bounded persona. Preflight shadow discovery for `cwd` and each `--add-dir` follows the published `.git`/`.jj` boundary (or the standalone folder only) and checks known personal config before prompting. `--add-dir` support, actual agent selection, and shadow behavior are not authenticated-ACP validated; explicit live verification remains mandatory.
- **Images are explicit:** when the agent advertises `promptCapabilities.image`, only supported inline image data is sent as an `image` block; URL, filesystem-path, or invalid-inline image attachments become text placeholders (`[Attached file: name (mediaType)]`), as do non-image files. If the agent lacks image support and the current prompt includes an image attachment, the prompt is refused before dispatch ("This agent does not support image attachments. Remove the image before sending."). Images are never silently dropped.
- **Upgrades and mode changes:** Send your next message normally, including on mobile. Code Mode recognizes older plain-string IDs; Pure ACP recognizes stored harness records. A valid but incompatible binding starts a fresh ACP session with a text reconstruction. The previous binding stays in storage until the replacement is ready. If setup fails, send again when the problem is resolved. An unreadable or malformed record stops the request locally.
- **Resume:** A changed project directory, unsupported resume method, or confirmed missing or unreadable ACP session starts a fresh session with the same text handoff. A timeout, authentication failure or lost connection keeps the saved ID. Send your message again when ready.
- **Guidance updates:** Within one agent, the initial persona stays fixed. Changes to approved instructions, skills or MCP guidance travel in a labelled block (up to 24 KiB) with your next message. Longer updates continue with subsequent inputs. The bridge excludes unrelated system messages and notices that mix approved and unapproved sources. It stores fingerprints and a continuation offset, not the guidance text. Earlier failures leave dependent updates pending. An older binding without an agent fingerprint needs an exact initial profile match to upgrade safely.
- **Tool updates:** During an active tool call the relay can announce changes on its HTTP response. A new listing enables the revised catalog. At idle, agy 1.6.4 can instead require a new child process that resumes the **same session ID**. If live refresh and resume are unavailable, only unchanged tools from the original catalog remain usable. OpenCode still validates and authorizes each call.
- **Restart safety:** A binding stores the agy ID, launch identity, history fingerprints and settled fork witnesses, not conversation text. A dispatch is marked unconfirmed before the write. After interruption the next request must reconcile history rather than trust a partial native turn. A compatible pre-sync binding can resume once and acquire its first fingerprint ledger; an older ID alone cannot prove a host checkpoint was applied.
- **Close:** if `sessionCapabilities.close` is not advertised, `session/close` is a no-op; local process teardown still runs.
- **Configuration options and fallbacks:** selectable model, reasoning effort (`thought_level`), and mode prefer ACP `configOptions` + `session/set_config_option` when advertised. When the session exposes no model option or no mode option, compatibility falls back respectively to the AGY `session/set_model` setter and the deprecated `session/set_mode` setter; values are validated against advertised `models`/`modes` metadata when present, and absent metadata relies on those legacy setters. Malformed, unavailable, or unsupported selections fail safely before dispatch (the prompt is not sent); only `auto` may fall back to an advertised `default`/`Ask` mode when unavailable. An unknown explicit variant is passed through for validation before dispatch rather than silently defaulted. When the base model config exposes no thought selector, an exact combined effort model ID advertised in AGY's `models` metadata may be used as a fallback.
- **Permissions are two separate gates in Code Mode:** see [Controls & Slash Commands](#controls--slash-commands); Pure ACP uses host-gated native permissions.

---

## Controls & Slash Commands

When an **Antigravity (ACP)** model is active, an **`ACP`** pill appears above the composer. Its menu controls:

- **Approval mode:** requests the ACP agent mode through the session's advertised configuration option when available. Modes never grant access. In default Code Mode, `agy`'s ACP `session/request_permission` before MCP `tools/call` is only its catalog-matched, single-use `allow_once` wrapper gate; real OpenCode host execution permission runs after HTTP `tools/call` reaches the host and may deny. In Pure ACP, eligible live-turn native `session/request_permission` requests are gated through OpenCode's host permission system, returning only `allow_once`/`reject_once`, never `allow_always`/`reject_always`; a request lacking `allow_once` is cancelled without a host assertion.
  - `Auto` — requests the agent's `auto` mode when advertised.
  - `Accept edits` — requests `accept-edits`.
  - `Ask` — requests `default`.
  - `Plan` — requests `plan`; in Code Mode, plan behavior is available only via a live host tool.
- **Tool bridge:**
  - `+ Code Mode` *(default)* — host-dispatched harness: verified packaged `tools: []` agent, eager single `oc` MCP server with the full live host snapshot (`read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, connected MCP, etc.), host-dispatched calls only, ACP wrapper gate before HTTP and OpenCode host execution permission after it. Switching while idle reconnects a fresh ACP session with conversation preserved; a changed persona starts fresh with a plain-text handoff. Requires advertised HTTP MCP; see [ACP v1 protocol and capability behavior](#acp-v1-protocol-and-capability-behavior).
  - `Pure ACP` — `mcpServers: []`, zero bridged MCPs, no harness persona, native `agy acp` tools gated through OpenCode's host permission system.
- **Actions & Slash commands:**
  - `/agy-reset` — resets the active Antigravity ACP session **only when idle**; busy turns or pending permission requests must finish/stop and settle first. Routine upgrades do not require this command. See [Practical lighter continuation](#practical-lighter-continuation-manual-explicit) for busy-state handling and handoff details.
  - `/agy-reload` — forces live model & reasoning-effort discovery from `agy acp` and refreshes providers.

### Steer, Queue, or Stop?

- **Steer:** Send a message while a turn is running. Only a message OpenCode accepts for delivery can trigger early handling; an unsent draft cannot. When safe, the existing Antigravity conversation continues through `session/prompt`, with newly delivered messages and supported attachments sent in order. A running Code Mode tool must return to OpenCode first, and delivered steers are written before its matching result is released to ACP. If native tool calls (Pure ACP) or permission prompts cannot safely stay within one step, the plugin may cleanly cancel or settle the turn. Steer does not promise immediate cancellation or a fixed latency, and local acceptance is not upstream acknowledgement; verify uncertain delivery or tool effects before resending.
- **Queue:** Hold your message until the current turn finishes.
- **Stop:** Interrupt the current turn.

See the [Antigravity ACP documentation](https://antigravity.google/docs/ide/extensions/acp).

---

## Native tool names

Pure ACP uses `agy`'s native tools. Known `agy` tool calls show as native OpenCode cards by default; only the displayed names and inputs change, `agy` still executes the tools, and eligible permission requests are gated through OpenCode's host permission system. Unknown names with no recognized kind fall back to `acp_<name>` with raw inputs. Set `ANTIGRAVITY_ACP_NATIVE_TOOLS=off` to use `acp_<name>` names and raw inputs for all native calls.

Default Code Mode does not expose or use these native `agy` tools: every OpenCode tool call is host-dispatched through `oc`, and unexpected native activity is surfaced and denied.

| `agy` tool names | Fallback ACP kind | OpenCode name | Example fields |
| :--- | :--- | :--- | :--- |
| `run_command`, `execute` | `execute` | `bash` | `CommandLine` → `command`, `toolSummary` → `description` |
| `read_file`, `view_file` | `read` | `read` | `Path` → `filePath` |
| `write_to_file` | `edit` with `CodeContent` or `content` | `write` | `TargetFile` → `filePath`, `CodeContent` → `content` |
| `edit_file`, `replace_file_content`, `multi_replace_file_content` | `edit` | `edit` | `Path` → `filePath`, `Target` → `oldString`, `Replacement` → `newString` |
| `grep_search`, `search` | `search` | `grep` | `Query` → `pattern`, `SearchPath` → `path` |
| `find_by_name` | — | `glob` | `Pattern` → `pattern`, `SearchDirectory` → `path` |
| `list_dir` | — | `list` | `DirectoryPath` → `path` |
| `read_url_content`, `search_web` | `fetch` | `webfetch` | `Url` → `url` |

Names take precedence over fallback kinds. Multi-edit cards map the first replacement chunk. If any required field is missing, the call falls back to `acp_<name>` with the raw input unchanged. Execution is unchanged.

### Add support for another agy tool

1. Add one row to `toolMappings` in [`src/native-tool-map.ts`](src/native-tool-map.ts): list the `agy` name(s), the OpenCode `toolName`, and aliases for each display field. Add a fallback `kind` only if it reliably identifies that shape.
2. Add one case to `examples` in [`test/native-tool-map.test.ts`](test/native-tool-map.test.ts) with a representative, sanitized input and the expected display fields. Run `bun test test/native-tool-map.test.ts`.

## Optional preamble

The optional preamble is a **first-prompt fallback only when the bounded Code Mode persona body is absent**; if a persona body exists, the preamble is not added. In Pure ACP there is no harness persona, so a configured preamble can prepend the first prompt. To opt in, create `~/.config/opencode/antigravity-acp-preamble.md` for a shared preamble or `~/.config/opencode/antigravity-acp-preamble-<agent>.md` for a specific agent. For example, add `antigravity-acp-preamble-orchestrator.md` alongside the shared file to customize `orchestrator` while `lead` uses the shared file.

`ANTIGRAVITY_ACP_PREAMBLE=off` disables all preambles. Otherwise, a nonempty `ANTIGRAVITY_ACP_PREAMBLE_FILE` selects only that path, with no fallback even if unreadable. Without an override, the bridge tries the agent file first for names matching `^[a-zA-Z0-9_-]+$`. It uses the shared file if the name is absent or invalid, or the agent file is missing, unreadable, or too large. A selected file that renders to blank text suppresses the preamble without falling back.

The preamble is a separate text block at the start of the first interactive prompt to a new ACP session, after any reconstruction pages but before inline history and the latest user message. It is not resent on follow-ups. The delivered marker is persisted per session once the first prompt settles (a failed first prompt retries with the preamble), so a plugin reload does not repeat an already-delivered preamble; a resumed session with no stored marker counts as delivered rather than injecting mid-conversation. The bridge substitutes `{{SESSION_ID}}` (the OpenCode session ID) and `{{DIRECTORY}}` (the session's working directory). It omits lines matching internal OpenCode control signatures, ignores files larger than 64 KiB, and caps the rendered text at 4,000 characters.

The rendered text goes to the model, including any substituted values. Include only information you intend to share. See the [generic example](https://github.com/system1970/opencode-antigravity-acp/blob/main/examples/antigravity-acp-preamble.example.md).

## Debugging tool shapes

Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` to log native tool shapes as JSON Lines. The bridge attempts one write per exact `agy` name/kind pair per plugin process and prints one warning to stderr when logging is enabled. Logged values are redacted (home directory path → `~`, email addresses → `<email>`, and token-like strings → `<redacted>`) before individual strings are truncated to 300 characters. Logging is off unless explicitly enabled; the output path alone does not enable it.

**Privacy:** Redaction is best-effort and the log can still contain command and file snippets. Keep it private and review it before sharing any excerpt. The bridge skips files it cannot open safely.

### Environment variables

Set these in the environment of the process that loads the plugin.

| Variable | Behavior |
| :--- | :--- |
| `AGY_PROMPT_TIMEOUT_MS` | ACP inactivity timeout, resolved each turn: OpenCode plugin option `promptTimeoutMs`, then this variable, then `5400000` ms (90 minutes). Accepts a nonnegative integer or decimal digit string up to `2147483647`. Explicit `0` disables the timeout; invalid or empty values fall through. |
| `ANTIGRAVITY_ACP_PROCESS_PER_SESSION` | Only `1` adds the legacy `--process-per-session` flag to `agy acp --stdio`. |
| `ANTIGRAVITY_ACP_TIMING` | Only `1` enables [timing diagnostics](#timing-diagnostics) on stderr. |
| `ANTIGRAVITY_ACP_NATIVE_TOOLS` | Pure ACP native tool-card display: on by default; `off` restores `acp_<name>` and raw inputs. |
| `ANTIGRAVITY_ACP_PREAMBLE` | `off` disables the preamble, even if a file is configured. Otherwise a populated file is required. |
| `ANTIGRAVITY_ACP_PREAMBLE_FILE` | A nonempty path overrides both agent and shared preambles, with no fallback. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | Only `1` enables logging. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | Overrides `antigravity-acp-toolcalls.jsonl` in the OS temporary directory. |

## Slow first activity and lighter continuation

An observed ~35s wait after sending a prompt is a prompt→provider-marker interval from that run — not a measured TTFT, not rendered text, and not necessarily `first_update`. Distinguish:

- **Startup:** spawning `agy acp --stdio`, initialize/authenticate, and session creation; Code Mode also verifies the packaged harness and prepares any private bounded-persona agent. Startup is on demand; selecting a model does not start a background child process.
- **First meaningful update:** the first nonblank ACP text or thought chunk, or a tool call/update carrying an identifier, name, or title, after dispatch (`first_update` / `firstUpdateMs`). It may be a thought or tool card rather than visible answer text; setup work before dispatch is separate.
- **Time to first token (TTFT)** ends at the first token, not when OpenCode renders text. Rendering can happen later. Neither milestone is measured by `first_update` or the provider marker.
- **Provider timing:** provider queueing and generation latency are not separately measurable by this plugin. `first_update` includes whatever provider queueing/processing occurs before the first meaningful update, so it cannot isolate provider-internal time; diagnostics are not a provider benchmark or speed guarantee.

Large or numerous images/files from earlier turns might make a request heavier, but that is a hypothesis to investigate, not a proven cause. The plugin does not claim to accelerate requests or provide benchmarks.

### Context usage and `/compact`

**OpenCode owns the transcript and decides when to compact.** All ACP models default to 1,000,000 context and 872,000 input tokens. OpenCode 2.6.7's default 15% reserve gives a 741,200-token trigger. An explicit `providers.antigravity-acp.models.<id>.limit` in `opencode.json` overrides the corresponding fields for that model. The plugin sets `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` only for its CLI children. This is the [highest documented threshold](https://github.com/google-antigravity/antigravity-cli/blob/1.6.4/CHANGELOG.md#L812), not a hard disable switch. A very large turn inside agy's loop can still reach its native limit before OpenCode gets another step.

The host percentage uses its working cap. The Desktop **ACP** pill shows the separate measured `usage_update.used / size` from agy, with both counts in the native menu. These percentages need not match. Where the session total reconciles to multiple model calls, the bridge uses the last measured window rather than adding repeated cached prefixes. ACP doesn't split the last call's cache usage, so the bridge records the remaining active input once in Core's uncached bucket. This is context accounting, not billing. The full aggregate is retained in SDK usage metadata.

Automatic, background and manual `/compact` summaries all use the host compaction path. No native `/compact` is sent. OpenCode may choose another configured summary model. If ACP is selected, a separate tool-less agy agent writes the summary. On the next primary request the bridge incorporates the completed checkpoint and retained tail. A failed checkpoint does not authorize history replacement. Subagent reports stay ordinary untrusted conversation data; no report cache or excerpts are used.

Small reconstructions travel inline. Large reconstructions and catch-ups use a separate ACP conversation under the selected profile. Before dispatching your request, the bridge verifies an exact random footer reply and `end_turn` for every page. It withholds tool authorization, page replies and the new stored ID until the sequence succeeds. A receipt proves that the footer arrived, not that the model retained every fact. If reconstruction fails, retry or use `/compact`; if the retained tail itself is too large, reduce it or continue in a new conversation. A pending tool pair cannot form a fork boundary. On older SDKs without a durable projection the bounded 16k recent-text compatibility path still applies.

### Practical lighter continuation (manual, explicit)

If time to first meaningful activity is 20 seconds or more, the existing Desktop ACP pill guidance/menu marks the slow start and offers `What /agy-reset keeps` and `Continue with recent text` (enabled only when idle):

1. Finish or stop the current turn, resolve any pending permission request, and let it settle.
2. Run `/agy-reset` only when idle. If busy or waiting on a permission request, it is refused rather than interrupting; no automatic reset happens on a slow wait.
3. Send a fresh prompt. `/agy-reset` clears only the Antigravity ACP side; the OpenCode transcript remains authoritative. The new ACP session rebuilds from it under the replay bound above. Compact long histories first. Re-attach any earlier file or image that still matters.

The plugin never sends `/compact` on a slow wait. Antigravity's `/compact` retains attachments, so it cannot replace a fresh ACP session when you want to leave old media behind. A lighter handoff does not guarantee a speedup.

See [Timing diagnostics](#timing-diagnostics) for opt-in measurements.

## Timing diagnostics

Set `ANTIGRAVITY_ACP_TIMING=1` before loading the plugin process (off by default; any other value is ignored) to print `[acp-timing] <phase>=<integer>ms` to stderr. Phases:

- `prepare` — from local `doStream` entry to prompt dispatch, including setup RPCs and local preparation.
- `initialize`, `authenticate`, `session/new`, `session/resume` — each call's own elapsed time, even on failure.
- `first_update` — for dispatched prompts, from dispatch to the first nonblank text or thought chunk, or a tool call/update carrying an identifier, name, or title, for that session. It includes provider queueing/processing time up to that update and cannot isolate provider-internal time. It prints at most once for overlapping prompt RPCs on the same session; distinct sessions are independent. It ignores usage reports and updates without meaningful content.

These timings are local elapsed measurements around ACP I/O; they exclude UI rendering time and local validation that rejects a call before it is sent (for example, a failed authentication precondition). Output is fixed phase labels and integer milliseconds only: no identifiers, paths, content, or error details.

## Development

```bash
bun install
bun run typecheck
bun test
bun run build --configLoader native
```

Native GUI changes are made in `gui/` (loaded from source); see [CONTRIBUTING.md](./CONTRIBUTING.md) for the build command and legacy-bundle details. Code Mode harness changes require the disposable live checklist and rollback procedure in [docs/harness-validation.md](./docs/harness-validation.md); a written checklist is not evidence of deployment or completed validation.

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow and safety invariants.
- See [SECURITY.md](./SECURITY.md) for the security model and reporting guidelines.

## License

[MIT](./LICENSE) © system1970
