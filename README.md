# opencode-antigravity-acp

[![npm](https://img.shields.io/npm/v/opencode-antigravity-acp.svg)](https://www.npmjs.com/package/opencode-antigravity-acp)
[![CI](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml/badge.svg)](https://github.com/system1970/opencode-antigravity-acp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

Use **Antigravity subscription models** in **OpenCode Desktop and CLI**. Google's official local `agy acp` agent owns the conversation loop. OpenCode supplies roles, history, tools and execution permissions.

![Antigravity ACP running Gemini 4 Hydrogen in OpenCode Desktop](./assets/screenshot.jpg)

---

## Terms of Service & Compliance — Read First

This plugin drives **only** the official local `agy acp --stdio` Agent Client Protocol server installed by Google. It never extracts OAuth tokens, never spoofs IDE/API headers, and never replays private HTTP endpoints. It is an independent community project, not affiliated with or endorsed by Google, and nothing here grants or overrides rights under the Antigravity Terms.

- Antigravity Terms: https://antigravity.google/terms
- Why third-party clients are restricted: https://antigravity.google/docs/faq#why-cant-i-use-third-party-software-such-as-claude-code-openclaw-or-opencode-with-my-antigravity-login
- ACP authentication docs: https://antigravity.google/docs/ide/extensions/acp#authentication
- Community discussion (reference only, not an authorization): https://discuss.ai.google.dev/t/tos-clarification-is-opencode-antigravity-acp-official-agy-acp-in-opencode-permitted-under-the-antigravity-terms-of-service/202970/2

### Auth boundary: `oauth-personal` vs `GEMINI_API_KEY` vs `agent-platform`

For conversational sessions, explicit authentication after `initialize` is required before session setup. If the agent advertises `authMethods`, the chosen method must be advertised as a non-terminal method; terminal methods require interactive `agy` sign-in and are not invoked by the plugin. Auth errors are never treated as success, and an unavailable or unsupported method fails safely without sending the prompt.

Catalog discovery uses a temporary child with one 30-second budget for initialization, authentication and session creation. Non-personal methods authenticate before `session/new`. With `oauth-personal`, discovery first uses cached sign-in; only a `-32000` authentication challenge triggers `authenticate` and one retry of `session/new`. Neither 403 nor 429 is retried. Discovery does not authorize a conversational turn.

- **Consumer default (`oauth-personal`):** thin personal Google sign-in via your local `agy` CLI. After `initialize`, the plugin calls official `authenticate` with `{ methodId: "oauth-personal" }`. Use this for normal personal Antigravity usage.
- **`GEMINI_API_KEY` (`gemini-api-key`):** if `GEMINI_API_KEY` is set (or `ANTIGRAVITY_ACP_AUTH_METHOD=gemini-api-key`), the plugin authenticates with `{ methodId: "gemini-api-key" }` using the Developer API key path documented for ACP.
- **`agent-platform`:** set `ANTIGRAVITY_ACP_AUTH_METHOD=agent-platform` (with `GOOGLE_CLOUD_PROJECT` / `GOOGLE_CLOUD_LOCATION` + Application Default Credentials) for Gemini Enterprise Agent Platform usage.
- You can force a method explicitly with `ANTIGRAVITY_ACP_AUTH_METHOD=oauth-personal|oauth-business|gemini-api-key|agent-platform`; an unknown or empty value falls through to `gemini-api-key` when `GEMINI_API_KEY` is set, otherwise `oauth-personal`.

You are responsible for complying with the Antigravity Terms of Service, quota limits, and any Google policy changes. Every request runs against your real Antigravity account and shares your quota.

---

## Why ACP instead of OAuth / API-proxy plugins?

Plugins like OAuth token extractors or local reverse proxies pull credentials out of local storage and replay private Cloud Code / Antigravity HTTP endpoints with spoofed headers. Combined with automated retry loops on `429` responses, that pattern routinely triggers abuse bans.

This plugin follows the same official-harness architecture used by tools like **T3 Code** and **Zed ACP**:

| Aspect | OAuth / Proxy Plugins | `opencode-antigravity-acp` |
| :--- | :--- | :--- |
| **Auth & headers** | Extracts OAuth tokens; spoofs IDE/API headers | None — spawns your local signed-in `agy acp` binary directly + official `authenticate` |
| **Protocol** | Unofficial private HTTP API emulation | Official stdio JSON-RPC Agent Client Protocol v1 (`agy acp --stdio`, single-process by default) |
| **Role and tools** | Duplicated prompts or incomplete tool lists | Selected OpenCode role, ordered instructions and the live `oc` MCP catalog. |
| **History replay** | May rerun actions | OpenCode history is evidence: role-tagged text, tool call and result data, and supported inline images. Never executable replay. |
| **Quota errors** | Often retries in tight loops | ACP emits typed errors (including quota/retry-after and auth) and vetoes OpenCode host retries via the `session.retry` hook. No cross-session lockout. |

---

## Features

- **History synchronization:** OpenCode 2.6.7 supplies the visible transcript. An unchanged prefix sends only fresh input. A missed exchange travels as history. An edit or rewind can use `session/fork` at a settled message ID; without a usable fork, the bridge rebuilds from OpenCode history.
- **Host-dispatched Code Mode harness (default):** launches `agy acp --stdio` with the verified packaged agent (`tools: []`, `--agent opencode-harness-v2`) and attaches only the live `oc` MCP server at new, resume or fork. `agy` owns the loop. OpenCode executes its live tools, including `execute`, `skill`, `subagent`, `question` and direct connected tools. Unexpected native calls are denied. Code Mode stops if HTTP MCP is unavailable; it never silently downgrades.
- **Role and instructions:** The verified private agent contains the entire selected role and ordered instruction set in one file, outside the workspace. The plugin verifies its exact byte count, digest and ownership. A changed role, instruction baseline or selected agent requires a fresh verified ACP session with a framed history handoff, not reuse of the old session or guidance prepended to a prompt. An agent switch takes effect at the tool-result boundary; same-agent guidance can wait for a parked step to finish. There are no separate setup prompts.
- **Two separate permission gates:** before HTTP MCP `tools/call`, `agy`'s ACP `session/request_permission` is only its wrapper gate. The bridge returns one single-use `allow_once` only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update; ACP modes never grant it and `tools/list` never proves a later call. After HTTP `tools/call`, relay bearer and session/turn-owner checks apply separately; only then does OpenCode run the tool under real host execution permissions, which may allow or deny. The per-provision bearer is reused normally across calls (not a per-call credential); replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and ACP tool-call observations and HTTP JSON-RPC IDs share no call identity. ACP wrapper approval never bypasses host denial, and host execution approval does not precede HTTP.
- **Usage and lifecycle:** Context usage comes from `agy` when reported. The bridge has no primary inactivity timeout. Use Stop to interrupt a request. Cancelled prompts and reader handoffs have a 10-second settlement window. Idle children retire after five minutes only when no turn, parked tool, setup, model change or unsettled cancellation remains; their conversation can resume. Check uncertain tool effects before resending.
- **Explicit ACP `authenticate()` + oauth env scrub:** conversational sessions require successful explicit authentication before session setup (for discovery, see [Auth boundary](#auth-boundary-oauth-personal-vs-gemini_api_key-vs-agent-platform)). When spawning `agy acp` for OAuth methods (`oauth-personal` / `oauth-business`), ambient `GEMINI_API_KEY` / `GOOGLE_API_KEY` / `GOOGLE_APPLICATION_CREDENTIALS` are scrubbed so stray keys never collide with the login (kept for `gemini-api-key` / `agent-platform`).
- **Dynamic Live Model & Reasoning Effort Discovery:** Queries `agy acp` (`session/new` `configOptions` preferred, plus legacy `models.availableModels`), stores the verified catalog in OpenCode plugin storage keyed by account scope (authentication method, config/binary scope and home; not shared across different scopes), and exposes the discovered models and their advertised reasoning efforts without family-collapsing in OpenCode Desktop (`/agy-reload` refreshes the live catalog and providers). No placeholder model list appears before the first verified discovery. Selection prefers ACP `configOptions`; fallbacks are covered under [ACP v1 protocol and capability behavior](#acp-v1-protocol-and-capability-behavior).
- **Startup and discovery:** A missing or invalid cached catalog triggers background discovery; until it completes, no placeholder models are shown. A valid cached catalog is reused regardless of its timestamp until a live session refreshes it or `/agy-reload` requests discovery. Verified reasoning efforts persist per model; observing another model's options does not erase them. Each new conversational ACP child has one shared startup budget (60 seconds by default); model-catalog discovery uses a temporary ACP process with a fixed 30-second budget. History copying is not startup.
- **Desktop commands:** `/agy-reset` resets an idle ACP session. `/agy-reload` requests live model and reasoning-effort discovery for the routed session even when Antigravity is not selected; it starts a temporary discovery process and refreshes providers without starting a conversational worker or binding a session. Manage permissions in OpenCode’s own settings.

---

## Safety Guardrails & Honest Risks

### Built-in Guardrails

1. **Zero token extraction / zero spoofing:** Never reads Antigravity auth databases or modifies official `agy` headers or binaries.
2. **Context fidelity:** Replace OpenCode's first default part with the resolved agent role. Use the subsequent instruction sources in order, or their rendered text if metadata cannot be decoded. Omit `core/date`, but keep `core/environment` verbatim. Without that source, append `cwd: <directory>; OS: <platform>`. A tool-free agy 1.6.4 check without this context knew the date but not the directory or operating system. Anything in the selected content can reach `agy`; see [SECURITY.md](SECURITY.md).
3. **Host-dispatched Code Mode and two permission gates:** `agy` keeps the full agent loop and inference; the plugin is not an inference proxy, and OpenCode does not run inference between tool steps. Every Code Mode OpenCode tool is host-dispatched through `oc`; native calls or protocol anomalies are visible and denied, with no native fallback. ACP `session/request_permission` before MCP `tools/call` is only `agy`'s wrapper gate, eligible only with live-call evidence matching the catalog registration for exact provision/session/turn and exact observed tool name + call ID, and returns one single-use `allow_once`. After HTTP `tools/call`, relay bearer/owner checks apply separately and real OpenCode host execution permissions may allow or deny; ACP modes never grant access. The per-provision bearer is reused normally across calls, while replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected; ACP tool calls and HTTP JSON-RPC IDs share no call identity.
4. **No executable replay:** The bridge restores visible tool-call IDs, names, inputs and outputs in role-tagged history, plus supported historical images. Command lines, descriptions and outstanding work in host reports remain intact. Historical data is not a tool call or permission. Hidden reasoning, connection settings and approvals are not restored.
5. **Typed failures:** Primary and auxiliary ACP requests emit typed errors, including quota with retry-after, auth/permission, and other request failures, instead of ending them as ordinary text. A permission (403) failure stops the rejected work and retires its child but preserves the stored conversation binding; quota (429) also keeps it. After partial output or a follow-up dispatch, an interruption marker can remain, so the next request may fork or reconstruct history rather than resume. For ACP, a `session.retry` hook vetoes OpenCode host retries. No tool retry, account-wide cooldown or error classification follows from the model's prose, and raw upstream error text is not echoed.
6. **Clean plugin disable / reload:** Disposing mid-turn terminates the AI SDK stream cleanly without emitting retryable error chunks so OpenCode doesn't enter retry loops.

### Honest Risks to Know

- **Not zero-risk:** Every request runs against your real Antigravity account and shares your Antigravity usage quota. Upstream terms of service, rate limits, or `agy acp` flags can change at Google's discretion.
- **Local CLI requirement:** Requires `agy` installed and authenticated on your machine.
- **GUI surface & host support:** The native Desktop adapter uses OpenCode Desktop's experimental GUI plugin API; the host may require approval before running. See [Installation](#installation) for host requirements and approval details.
- **No speed guarantee:** The plugin does not benchmark or accelerate Antigravity/provider response times. Large media in prior turns may contribute to a slow first update, but that is a hypothesis, not a proven cause; see [Slow first activity and lighter continuation](#slow-first-activity-and-lighter-continuation).
- **Side requests:** Titles receive the utility system prompt. Generation and compaction use the selected role and instructions. Each request starts its own tool-less child immediately and passes the final Core request unchanged and unwrapped; older turns and attachments remain in order. The auxiliary layer forwards explicit variants without forcing low effort. Without a variant, normal catalog resolution can still select a combined model ID when the base ID is unavailable (medium, then high, then the first advertised variant). The bridge does not grade summary headings or prose locally. Cancellation and plugin disposal stop the child without a partial answer. A stalled answer with no cancellation can wait indefinitely.
- **Large inputs:** OpenCode controls the working context. The bridge sends whole requests and transcripts without a separate length budget, progress timeout or receipt. Local memory, the CLI and the model still impose practical limits. A peer may reject or truncate an oversized message without proving which bytes it retained. Use OpenCode's `/compact` to reduce history when needed.
- **Environment and secrets:** The plugin never supplies connected-server secrets through `oc`; only the per-provision loopback relay bearer is supplied. `agy` remains Google's official, unmodified CLI with its normal inherited process environment and auth/account paths, subject only to OAuth-specific ambient-key exclusions. This is not universal secret scrubbing; launch OpenCode with a minimal safe environment.
- **No host proof / shadow caveat:** `--add-dir` support, actual agent selection, and shadow paths are not authenticated-ACP validated; tool and agent names are not security identities. Preflight discovery for `cwd` and each `--add-dir` follows the published `.git`/`.jj` boundary (or the standalone folder only); explicit live verification remains mandatory, and passing preflight is not proof the CLI honored the packaged agent. The plugin also cannot guarantee prevention of upstream actions outside the protocol. See [docs/harness-validation.md](./docs/harness-validation.md) for the disposable live checklist and rollback procedure; documentation alone is not evidence of deployment or completed validation.

---

## Prerequisites

1. **OpenCode** `>= 2.3.2`. The native Desktop ACP slash commands require a current OpenCode Desktop that loads the native GUI adapter; see [Installation](#installation) for host requirements.
2. **Antigravity CLI (`agy`)** installed and signed in (`agy --version` should work)
   - Single-process `agy acp --stdio` supports HTTP MCP starting with [CLI 1.5.26](https://antigravity.google/docs/changelog/#rel-cli-1.5.26). Older releases may require `ANTIGRAVITY_ACP_PROCESS_PER_SESSION=1`. The bridge checks the advertised capability, not the version number.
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

When OpenCode Desktop first runs the native GUI plugin (`./gui-experimental` → `gui/plugin.toml` + `gui/init.js`, minimal `server-rpc` capability), it may ask you to approve/enable it and list where it came from and its requested capability. Approval, when required, is tied to the plugin's file hash, so changed GUI files may ask again. Until approved, the ACP slash commands may not appear. After approval, select any model under **Antigravity (ACP)** in the model picker.

The shipped GUI surface is the Psychoscript GUI plugin (`gui/plugin.toml` + `gui/init.js`), loaded directly from source through the `./gui-experimental` export; it registers only the `/agy-reset` and `/agy-reload` slash commands. There is no legacy CommonJS GUI bundle or GUI build step.

---

## ACP v1 protocol and capability behavior

- **ACP v1 negotiation:** `initialize` requests `protocolVersion: 1`; a missing or non-1 reply is rejected and the connection closed. Capabilities are honored only when advertised with the expected type; unadvertised features stay disabled.
- **HTTP MCP required:** The plugin stops before dispatch if the ACP agent cannot register `oc`. It never enables an alternate tool path.
- **Code Mode harness launch:** `opencode-harness-v2` uses `--add-dir` with the verified package or private agent copy. Preflight blocks launch only when the harness or auxiliary role cannot be selected safely: ownership, permissions, link counts and digests are verified; unrelated agent files are ignored, while a conflicting role file, invalid or linked agent/config override, or unverifiable personal customization directory blocks before spawn. Checks cover the workspace and supplemental directories up to `.git`/`.jj` boundaries (or the standalone folder only) and known personal configuration. A v1 binding or partial receipt triggers a fresh handoff, not a blind resume.
- **Attachments:** Inline image bytes use their actual MIME type. Embedded documents use an MCP/ACP resource. URLs, file URIs and non-base64 data URIs travel as `resource_link` references. The plugin never downloads or opens those references. The peer determines whether it can consume them. An explicit RPC rejection is reported without echoing private fields.
- **Upgrades:** An incompatible launch profile (changed project, verified role/guidance profile or selected agent) or changed visible history uses a fresh conversation and the current OpenCode history; an advertised native fork at a settled point is used when available, otherwise history is rebuilt. A changed visible attachment or multipart edit can also force a rebuild.
- **Resume:** A changed project directory, a binding whose verified profile/template or selected agent no longer matches, an agent that does not advertise resume, or a confirmed missing or unreadable ACP session (`-32002`, or `-32603` `Failed to read session`) starts a fresh session with a framed history handoff that keeps attachments inline beside their original turns. An unsupported fork method falls back to a fresh session; other resume failures (timeout, authentication, permission or quota error, method-not-found for `session/resume`, lost connection) keep the saved ID and ask you to send again.
- **Guidance updates:** System messages appear in place as XML-escaped `<system-update>` text. Keep origin notices, skill activations, shell results, location changes and background reports in projected order. Baseline role or instruction revisions are not prepended to a user prompt and do not reuse the old ACP session: at a safe turn boundary the bridge retires the old child, applies the verified new role profile and opens a fresh session with a framed history handoff. Host `<system-update>` rows and the environment block remain separate.
- **Tools:** Descriptions pass unchanged. Function tools remain available unless `toolChoice` is `none` or the host removes them. agy 1.6.4 requires object envelopes for some argument-level unions; preserve other schemas, including recursive and external references. OpenCode still validates and authorizes calls. A failed tool result (including host denial) returns to the parked prompt as an error; an aborted tool result cancels that parked prompt and continues in the same request without sending a partial result; a missing result retires the old worker and rebuilds projected history in the same request rather than manufacturing a result or re-dispatching historical calls. MCP supports inline `image/*` content using its actual MIME type. Byte arrays are encoded; inline strings are not decoded, fetched or length-filtered.
- **Questions:** Valid ACP form elicitations map to OpenCode's live `question` tool only when registered, enabled and allowed. Supported round-trippable forms are string choices (`oneOf`/`anyOf`/`enum`, single or array), boolean Yes/No, optional `_other` free-text companions and standalone free text, with original property keys and descriptions preserved. Structured answers from the question tool result are preferred; ambiguous display-only text is rejected rather than guessed, and unsupported or unavailable forms are declined or cancelled with no native fallback.
- **Tool updates:** During an active tool call the relay can announce changes on its HTTP response. A new listing enables the revised catalog. At idle, agy 1.6.4 can instead require a new child process that resumes the **same session ID**. If live refresh and resume are unavailable, only unchanged tools from the original catalog remain usable. OpenCode still validates and authorizes each call.
- **Relay recovery:** A Code Mode handoff retires the old child before provisioning the replacement. If an `oc` wrapper is denied because the current relay was never listed (`relay_unlisted`) or became stale (`relay_stale`), the next prompt rebinds on a fresh child, resuming the same conversation where compatible. The denied action is not retried. A later valid listing can correct the registration before then. With tool debugging enabled the diagnostic contains a fixed reason, not the call arguments.
- **Restart safety:** A binding stores the agy ID, launch identity, history fingerprints and settled message IDs, not conversation text. A dispatch is marked unconfirmed before the write. After interruption the next request must reconcile history rather than trust a partial native turn. Permission, quota, timeout, authentication and transport failures keep the stored binding; only explicit reset/deletion, a confirmed missing/unreadable session, an interrupted turn requiring recovery, an incompatible project/profile/history replacement, or a missing tool result rebuild replaces or removes it. A compatible pre-sync binding can resume once and acquire its first fingerprint ledger; an older ID alone cannot prove a host checkpoint was applied.
- **Close:** if `sessionCapabilities.close` is not advertised, `session/close` is a no-op; local process teardown still runs.
- **Configuration options and fallbacks:** selectable model and reasoning effort (`thought_level`) prefer ACP `configOptions` + `session/set_config_option` when advertised. The ACP mode is fixed to default (startup requests `auto`, falling back to an advertised `default`/`Ask` mode where supported), using the deprecated `session/set_mode` setter only on peers that expose no mode `configOptions`. When the session exposes no model option, compatibility falls back to the AGY `session/set_model` setter. Values are validated against advertised `models`/`modes` metadata when present; absent metadata relies on those legacy setters. Malformed, unavailable, or unsupported selections fail safely before dispatch (the prompt is not sent). An unknown explicit variant is passed through for validation before dispatch rather than silently defaulted. The verified/stored catalog is the only source of models and reasoning efforts: no placeholder list appears before the first discovery, and effort or variant names are never guessed from model suffixes; an exact combined effort model ID advertised in AGY's `models` metadata may be used as a fallback.
- **Permissions are two separate gates in Code Mode:** see [Controls & Slash Commands](#controls--slash-commands).

---

## Controls & Slash Commands

Manage tool permissions in OpenCode’s permission settings. The ACP session mode stays fixed at its default: startup requests `auto`, with an advertised `default` fallback when unavailable, and there is no external RPC mode switching. In default Code Mode, `agy`’s ACP `session/request_permission` before MCP `tools/call` is a catalog-matched, single-use `allow_once` wrapper. OpenCode still checks execution permissions when the call reaches the host and can deny it.

In OpenCode Desktop:

- `/agy-reset` — refuses to interrupt active turns, pending permission or question requests, setup, model changes or active handoffs. If an already cancelled owner is still settling, reset can proceed, waiting up to 10 seconds for settlement before retiring the owner. Routine upgrades do not require this command. See [Practical lighter continuation](#practical-lighter-continuation-manual-explicit) for busy-state handling and handoff details.
- `/agy-reload` — requests live model & reasoning-effort discovery from `agy acp` for the routed session even without selecting ACP. It starts a temporary discovery process (fixed 30-second budget) and refreshes providers without starting a conversational worker or binding a session. For empty or invalid discovery results, the GUI shows an Info notice that it is using the previous list if any visible models remain, or that no verified models are available otherwise. A thrown discovery error produces a generic RPC error instead.

### Steer, Queue, or Stop?

- **Steer:** Send a message while a turn is running. Only a message OpenCode accepts for delivery can trigger handling; an unsent draft cannot. New input merges at the next tool-result or step boundary without immediately interrupting the answer. Once a running Code Mode tool returns to OpenCode, the bridge flushes all delivered follow-up `session/prompt` writes in order, including supported attachments, before returning the MCP result. It does not wait for earlier prompt replies, which may themselves depend on that result. A flush confirms the write, not upstream consumption. Duplicate delivery is suppressed, and a prior failure does not swallow new input. Use Stop to cancel immediately; verify uncertain tool effects before resending.
- **Queue:** Hold your message until the current turn finishes.
- **Stop:** Interrupt the current turn.

See the [Antigravity ACP documentation](https://antigravity.google/docs/ide/extensions/acp).

---

## Debugging the relay

Set `ANTIGRAVITY_ACP_DEBUG_TOOLS=1` (off by default; only `1` enables it) for local diagnostic records of rejected wrapper activity. The bridge logs only fixed `harness_denial` reason codes (`rawInput` is `null`), without upstream arguments, command or file snippets, relay credentials, routine folder paths or session IDs.

**Privacy:** Redaction remains as defense in depth, so keep the log private and review it before sharing any excerpt. The bridge skips files it cannot open safely or that fail its ownership, permission and link checks.

### Environment variables

Set these in the environment of the process that loads the plugin.

| Variable | Behavior |
| :--- | :--- |
| `ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS` | Shared startup budget for conversational ACP children, in milliseconds. Defaults to 60000; model-catalog discovery uses a fixed 30000 ms budget. |
| `ANTIGRAVITY_ACP_PROCESS_PER_SESSION` | Only `1` adds the legacy `--process-per-session` flag to `agy acp --stdio`. |
| `ANTIGRAVITY_ACP_TIMING` | Only `1` enables [timing diagnostics](#timing-diagnostics) on stderr. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS` | Only `1` enables logging. |
| `ANTIGRAVITY_ACP_DEBUG_TOOLS_FILE` | Overrides `antigravity-acp-toolcalls.jsonl` in the OS temporary directory. |

## Slow first activity and lighter continuation

An observed ~35s wait after sending a prompt is a prompt→provider-marker interval from that run — not a measured TTFT, not rendered text, and not necessarily `first_update`. Distinguish:

- **Startup:** spawning `agy acp --stdio`, initialize/authenticate, and session creation; Code Mode also verifies the packaged harness and prepares the private agent profile. Startup is on demand; selecting a model does not start a background child process.
- **First meaningful update:** the first nonblank ACP text or thought chunk, or a tool call/update carrying an identifier, name, or title, after dispatch (`first_update` / `firstUpdateMs`). It may be a thought or tool card rather than visible answer text; setup work before dispatch is separate.
- **Time to first token (TTFT)** ends at the first token, not when OpenCode renders text. Rendering can happen later. Neither milestone is measured by `first_update` or the provider marker.
- **Provider timing:** provider queueing and generation latency are not separately measurable by this plugin. `first_update` includes whatever provider queueing/processing occurs before the first meaningful update, so it cannot isolate provider-internal time; diagnostics are not a provider benchmark or speed guarantee.

Large or numerous images/files from earlier turns might make a request heavier, but that is a hypothesis to investigate, not a proven cause. The plugin does not claim to accelerate requests or provide benchmarks.

### Context usage and `/compact`

**OpenCode owns the transcript and decides when to compact.** Unverified models default to 1,000,000 context and 872,000 input tokens; a verified per-model context window from `agy` usage reports replaces that 1,000,000 context default for that model. The output limit is `0` (unknown) unless configured, and PDF input is not advertised (input capabilities are text and image only). An explicit `providers.antigravity-acp.models.<id>.limit` in `opencode.json` takes precedence over the plugin's per-model limits. On the 1,000,000-token default, OpenCode 2.6.7's 15% reserve gives a 741,200-token trigger. The plugin sets `AGY_CLI_AUTO_COMPACT_OVERRIDE=100%` only for its CLI children. This is the [highest documented threshold](https://github.com/google-antigravity/antigravity-cli/blob/1.6.4/CHANGELOG.md#L812), not a hard disable switch. A very large turn inside agy's loop can still reach its native limit before OpenCode gets another step.

The host percentage uses its working cap, so it can differ from agy’s `usage_update.used / size`. Where the session total reconciles to multiple model calls, the bridge uses the last measured window rather than adding repeated cached prefixes. ACP doesn't split the last call's cache usage, so the bridge records the remaining active input once in Core's uncached bucket. This is context accounting, not billing. The full aggregate is retained in SDK usage metadata.

Automatic, background and manual `/compact` summaries all use the host compaction path. No native `/compact` is sent. OpenCode may choose another configured summary model. If ACP is selected, a separate tool-less agy agent writes the summary: the final Core request is passed unchanged and unwrapped, older turns and attachments stay in order, and the bridge does not grade summary headings or prose locally. No low effort is imposed for summaries; explicit variants and normal catalog defaults apply. On the next primary request the bridge incorporates the completed checkpoint and retained tail. A failed checkpoint does not authorize history replacement. Subagent reports stay ordinary untrusted conversation data; no report cache or excerpts are used.

History and the current request travel in one prompt. Forking uses the advertised native capability and last settled point, without loading a second copy for comparison. The bridge therefore depends on the peer honoring the fork point. Cancellation stops a stalled fork and releases the session entry.

### Practical lighter continuation (manual, explicit)

If you need to restart a conversation, choose `/agy-reset` explicitly. A slow response alone never resets a session.

1. Finish or stop the current turn, resolve any pending permission request, and let it settle.
2. Run `/agy-reset` only when idle. If busy or waiting on a permission or question request, it is refused rather than interrupting; no automatic reset happens on a slow wait.
3. Send a fresh prompt. `/agy-reset` clears only the Antigravity ACP side. OpenCode's history, including prior attachments and visible tool results, remains authoritative.

The plugin never sends `/compact` on a slow wait. On Core 2.6.7, resetting is not a way to discard attachments still present in host history. Compact the host transcript or choose a new conversation to reduce it.

See [Timing diagnostics](#timing-diagnostics) for opt-in measurements.

## Timing diagnostics

Set `ANTIGRAVITY_ACP_TIMING=1` before loading the plugin process (off by default; any other value is ignored) to print `[acp-timing] <phase>=<integer>ms` to stderr. Phases:

- `prepare` — from local `doStream` entry to prompt dispatch, including setup RPCs and local preparation.
- `initialize`, `authenticate`, `session/new`, `session/resume` — each call's own elapsed time, even on failure.
- `first_update` — for dispatched prompts, from dispatch to the first nonblank text or thought chunk, or a tool call/update carrying an identifier, name, or title, for that session. It includes provider queueing/processing time up to that update and cannot isolate provider-internal time. It prints at most once for overlapping prompt RPCs on the same session; distinct sessions are independent. It ignores usage reports and updates without meaningful content.

These timings are local elapsed measurements around ACP I/O; they exclude UI rendering time and local validation that rejects a call before it is sent (for example, a failed authentication precondition). Output is fixed phase labels and integer milliseconds only: no identifiers, paths, content, or error details.

## Mobile notification diagnostics (opt-in)

**Off by default.** One local flag or environment setting enables two separate logs: mobile completion notification `generate` requests and mid-turn follow-up inputs (steering). Ordinary `generate`, `title` and `compaction` requests are excluded. Diagnostics do not change notification behavior or require edits to `opencode.json`.

- **Local flag:** Run `bun run notify-diag -- --enable` from the plugin directory to create an owner-only directory (`0700`) and flag file (`0600`) at `~/.local/state/opencode/antigravity-acp-notify-diag/enabled` or `$XDG_STATE_HOME/opencode/antigravity-acp-notify-diag/enabled`. Run `bun run notify-diag -- --disable` to remove the flag. No restart or settings change is needed.
- **Process environment:** Set `ANTIGRAVITY_ACP_NOTIFY_DIAG=1` to enable or `ANTIGRAVITY_ACP_NOTIFY_DIAG=0` to force off even with the flag present. To override the directory, set `ANTIGRAVITY_ACP_NOTIFY_DIAG_DIR` for both the plugin and CLI to an absolute path without `..` or symlinks.

### Recent attempts / 최근 알림 진단 요약 보기

```bash
bun run notify-diag                # 최근 20건 요약 보기
bun run notify-diag -- --steer     # 진행 중인 턴의 후속 입력만 보기
bun run notify-diag -- --all       # 알림과 후속 입력 모두 보기
bun run notify-diag -- --limit 50  # 최근 50건 보기 (최대 200건)
bun run notify-diag -- --json      # JSON 형식 요약 (로컬 경로와 원문 제외)
bun run notify-diag -- --status    # 현재 활성화 상태 확인
bun run notify-diag -- --enable    # 진단 켜기 (플래그 생성)
bun run notify-diag -- --disable   # 진단 끄기 (플래그 삭제)
```

**Steering:** `origin=user` alone counts as `human`; other origins are host-generated or unknown. Compare `writeState` with `replyState`: `write_confirmed` ≠ `completed`. Transport acceptance does not confirm completion. `superseded_cancelled` is an earlier request replaced by a newer one, not a failure. For failures, check `failureStage` and the allowlisted `peerRpcCode` when available. `--limit` and `--json` work with both views.

| Fields | How to read them | 확인할 내용 |
| :--- | :--- | :--- |
| `mode`, `fallbackReason` | Native `fork` or full history `replay`, and why replay was used. | 세션을 분기했는지, 대신 전체 기록을 다시 보냈다면 그 이유가 무엇인지 확인합니다. |
| `elapsedMs`, `forkSetupMs`, `promptMs`, `stage` | Compare total, fork setup and prompt times to locate delays or interruptions. | 전체·분기 준비·프롬프트 처리 시간과 마지막 단계를 보고 어디서 지연되거나 중단됐는지 확인합니다. |
| `outcome`, `replyFormat`, `failureReason` | Check the attempt result, reply classification and cause of failure separately. | 시도 결과와 응답 형식, 실패 원인을 구분해서 봅니다. |

- `stageMismatchReason`: When `fallbackReason=stage_mismatch`, this field records only a category (`missing_token`, `sentinel`, `evicted_token`, `kind_or_agent`, `row_count`, `final_role`, or `row_fingerprint`), never the token, fingerprint, or row contents. `none` means unavailable or not applicable, including older v1 records.
- `stage=pending` with `outcome=started` means the report found a start but no matching finish. The attempt may still be running. `stage=pre_start` means a finish was recorded before the first execution stage.
- `replyFormat`: `valid_notification`, `notify_false`, `invalid_json`, `missing_fields`, `empty_fields`, `no_json_object`.
- `failureReason` examples / 예시: `quota_429`, `permission_403`, `acp_timeout`, `abort_timeout`, `consumer_cancelled`, `stop_refusal`, `invalid_tool_activity`.

**Generated ≠ delivered.** `outcome=generated` with `replyFormat=valid_notification` means only that Antigravity ACP produced valid notification JSON. It does not confirm downstream encryption, relay HTTP POST or iOS delivery. 유효한 알림 JSON을 생성했다는 뜻일 뿐, 암호화나 릴레이 전송, iOS 수신 성공을 보장하지 않습니다.

**Suspected ≠ verified.** For `outcome=consumer_cancelled` at 28 seconds or more, `inferredReason=suspected_consumer_timeout` is an inference based on the 30-second mobile timeout. Only a directly observed `TimeoutError` abort reason or ACP timeout yields `inferredReason=verified_timeout`. 요청한 쪽에서 28초 이후에 취소했다면 30초 제한에 걸렸을 가능성이 있다는 뜻입니다. 중단 사유가 `TimeoutError`이거나 ACP 시간 초과를 직접 확인한 경우에만 시간 초과로 확정합니다.

**Privacy and storage:** Records contain only UTC timestamps, an 8-hex-character attempt ID, a 12-hex-character SHA-256 session hash for correlation, integer counts and milliseconds, booleans and fixed allowlisted categories and RPC codes. Diagnostics never write or print free text, titles, bodies, prompts, replies, raw session IDs, filesystem paths, headers, secrets, URLs or raw errors. Owner-only storage (`0700` directory, `0600` files) rejects symlinks and hardlinks (`O_NOFOLLOW`, `nlink === 1`). `events.jsonl` and `steer-events.jsonl` rotate independently to `events.1.jsonl` and `steer-events.1.jsonl` (256 KiB per file). Diagnostic I/O errors do not affect generation or steering.

**Downstream observation (design only):** If ACP reports `generated` and `valid_notification` but iOS still shows `"Finished."` or no alert, checking parsing and relay status would require a separate optional local wrapper around the upstream notification plugin. It would proxy `ctx` without duplicating prompt or encryption logic. This wrapper is intentionally not implemented because it would require changing the plugin configuration in `opencode.json`.

## Development

```bash
bun install
bun run typecheck
bun test
bun run build
```

`bun run build` runs `tsc --noEmit`. GUI changes are made directly in `gui/plugin.toml` and `gui/init.js` and load from source; see [CONTRIBUTING.md](./CONTRIBUTING.md) for the development workflow. Code Mode harness changes require the disposable live checklist and rollback procedure in [docs/harness-validation.md](./docs/harness-validation.md); a written checklist is not evidence of deployment or completed validation.

## Contributing & Security

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for development workflow and safety invariants.
- See [SECURITY.md](./SECURITY.md) for the security model and reporting guidelines.

## License

[MIT](./LICENSE) © system1970
