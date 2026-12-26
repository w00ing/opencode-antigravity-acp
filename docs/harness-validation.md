# Code Mode harness validation

**Status:** disposable live-host checklist for the default Code Mode harness. All live checks remain pending; this document is not evidence of deployment or completed validation.

## Scope and rollback

- Default Code Mode uses the host-dispatched harness. Pure ACP remains native: `mcpServers: []`, no harness persona, native `agy` tools, and OpenCode host permission gating for eligible ACP permission requests.
- There is no environment or configuration fallback to another Code Mode implementation. Rollback is by reverting the flip patch, not by a runtime switch.
- Run live checks only with disposable workspace, HOME, and TMPDIR fixtures. Never use real config/log directories or credentials, and never create shadow profiles in real global or user directories.
- Authentication validation stopped at ACP `-32000` in a disposable HOME. No credential copying or bypass was attempted, and no implementation may require copying credentials or authentication databases.

## Architecture invariants

### Agent loop ownership

`agy` retains the entire agent loop and inference. The plugin is not a raw inference proxy, and OpenCode does not run inference between tool steps. An intermediate `tool_calls` finish from the host view parks the existing ACP prompt as one live prompt/turn; host tool results return to that same prompt so `agy` continues. GUI warm requests do not launch a harness without fresh foreground context.

### Packaged agent, bounded persona, and resume

- **Packaged agent:** Ship `src/harness/.agents/agents/opencode-harness-v1.md` inside the package, verify its exact bytes, and launch with `--agent opencode-harness-v1` plus `--add-dir`. The agent declares `tools: []`.
- **Add-dir target:** Without a persona body, `--add-dir` is the verified plugin `src/harness` bundle. With a persona body, it is a private temp agent directory containing the verified packaged bytes plus the bounded persona; generated copies require POSIX ownership checks, a safe private temp directory outside HOME/config/repositories, and no-follow opens, and are removed on disposal/exit. Generated personas are not supported on Windows; prefer Pure ACP. Never write to the user's workspace or global agent/config folders.
- **Eager `oc`:** Attach only the `oc` MCP server eagerly via `session/new`, `session/resume` or the verifying `session/load` of an isolated fork; do not add MCP servers lazily or mid-session.
- **Bounded persona sources:** Build it only from the selected string-typed OpenCode `agent.system` and allowlisted instruction metadata: `core/instructions`, `core/skill-guidance` (including the skill index), `core/mcp-guidance`, and `core/codemode` via metadata only. Raw system prose and unallowlisted sources are excluded.
- **Sanitize, cap, hash:** Sanitize the persona, cap it at 24 KiB, keep generated copies private, and bind its content hash into the harness profile. Sanitization is best-effort: arbitrary prose in included sources is delivered to `agy`, and its secrecy is not guaranteed.
- **Live guidance:** Pin the original persona to the session. Deliver changes in a labelled, sanitized block of at most 24 KiB on the next verified input. Match chronological notices to host instruction records and require every source to be allowlisted. Store only receipt fingerprints.
- **Profile migration:** Resume only the same project, mode, template and selected agent. Match older records without an agent fingerprint by exact launch profile. A valid incompatible binding uses `session/new` and the bounded text handoff automatically. Never require a Desktop command.
- **Optional preamble:** Use the optional preamble only as a first-prompt fallback when the persona body is absent; do not add it alongside a non-empty body.

### Full live snapshot, MCP, credentials, and question bridge

- **Full live snapshot:** Offer the host's live tool snapshot as exposed, including `read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, and other live tools.
- **Connected MCP:** Keep connected OpenCode MCP tools reachable through `execute` discovery or directly as the host exposes them.
- **No connected-server secrets via relay:** The plugin never supplies connected-server secrets through the `oc` relay; the only relay authorization supplied is the per-provision loopback `oc` relay bearer. `agy` remains Google's official, unmodified CLI with its normal inherited process environment and auth/account paths, subject only to OAuth-specific ambient-key exclusions. This is not universal secret scrubbing; operators should launch OpenCode with a minimal safe environment.
- **Question bridge:** Map a valid ACP form elicitation to the host `question` tool only when it is registered, enabled for the current step, and allowed; otherwise decline or cancel. Never fall back to a native question tool.

### Two separate permission gates, in order

1. **Before HTTP `tools/call`:** `agy` sends its own ACP `session/request_permission`. The bridge may select `allow_once` once only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update. ACP mode never grants permission, and `tools/list` never proves or pre-authorizes a future HTTP call. This is `agy`'s wrapper gate, not OpenCode host execution permission.
2. **After HTTP `tools/call`:** The loopback relay independently enforces its bearer, session-owner, and turn-owner checks. The per-provision HTTP bearer remains valid across calls on the same session; it is not a per-call credential and does not prevent reuse wholly within a later live turn of that session. Replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected; ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity. Only after the checks pass may the host dispatch the actual OpenCode tool, where real OpenCode host execution permissions may allow or deny. Host execution approval is not obtained before HTTP; ACP wrapper approval never bypasses host denial. All errors surface, and missing, late, stale, mismatched, or cross-owner/turn requests are denied.

### Pure ACP remains native and host-gated

Pure ACP uses `mcpServers: []`, no harness persona or temp agent, and native `agy` tools. For eligible live-turn ACP `session/request_permission` requests, the bridge asks OpenCode's host permission system only when `allow_once` is offered, returns only the host's decision (`allow_once`/`reject_once`, never `allow_always`/`reject_always`), and cancels stale, aborted, malformed, or `allow_once`-lacking requests without a host assertion.

## Known limits

- `--add-dir` support, actual agent selection, shadow paths, MCP inheritance, and agent inheritance are not validated against authenticated ACP. Agent and tool names are not security identities.
- Harness preflight discovery for `cwd` and each `--add-dir` follows the published `.git`/`.jj` boundary, or the standalone folder only; explicit live verification remains mandatory.
- There is no authenticated host proof that the selected agent, model, or tool set were honored; spawning or listing tools proves neither selection nor enforcement.
- A `tools/list` result does not prove, bind, or pre-authorize a future HTTP `tools/call`.
- The per-provision HTTP bearer survives across calls on the same session; stale or cross-owner/turn requests are denied, but it is not a per-call credential or protection against reuse wholly within a later live turn. Replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and there is no shared call identity between ACP tool-call observations and HTTP JSON-RPC IDs.
- Auxiliary inference uses a fresh tool-less session and the verified `src/auxiliary-agent` bundle. OpenCode owns both manual and automatic compaction. Neither invokes a native command. Only reported usage can be attributed; there is no billing integration.
- For native calls or other protocol anomalies, the plugin can surface and deny what it observes, but it cannot guarantee prevention of upstream actions outside the protocol.

## Disposable live verification checklist

All items are pending execution. Run only in disposable fixtures; record sanitized observations and never attach credentials, cookies, auth databases, or raw logs containing them.

### 1. Default path, Pure ACP, and GUI surface

- [ ] Default Code Mode uses the harness; no environment or configuration toggle selects another Code Mode implementation or silently downgrades.
- [ ] Pure ACP uses `mcpServers: []`, launches no harness agent or persona temp file, uses native `agy` tools, and gates eligible native permission requests through OpenCode's host permission system (only `allow_once`/`reject_once`, never always options, cancelling `allow_once`-lacking requests without a host assertion).
- [ ] The GUI exposes only the normal Code Mode/Pure ACP controls, with no experiment or environment/config mode switch; the README/docs document only the default harness and Pure ACP.
- [ ] GUI warm requests do not launch a harness without fresh foreground context.

### 2. Packaged agent integrity, launch, and actual selection

- [ ] Verify the packaged agent's exact bytes match the expected digest; a modified, missing, or unreadable file fails closed visibly without spawning or falling back.
- [ ] With no persona body, the spawned command contains `--agent opencode-harness-v1` and `--add-dir <plugin src/harness>`; with a persona body, `--add-dir` is a private temp directory outside the workspace containing the verified packaged bytes plus the persona, with owner-only permissions, removed on disposal/exit. The agent's `tools: []` is effective.
- [ ] Verify the **actual selected** agent is the packaged definition, not a shadow definition. Prepare disposable workspace and HOME fixtures **before** taking the comparison snapshot, and never create shadow profiles in real global or user directories. Within those disposable fixtures, introduce a same-name candidate in workspace and fixture-global shadow paths and record the result; any ambiguity blocks sign-off because shadow-path behavior is not authenticated ACP validated.
- [ ] After preparing the disposable fixtures and taking the baseline snapshot, compare workspace and global agent/config directories after the run; no files are created or modified, and no user credentials are copied.
- [ ] Generated persona temp directories require POSIX ownership, a safe private temp location outside HOME/config/repositories, and no-follow opens; generated personas are unsupported on Windows (prefer Pure ACP).
- [ ] Verify discovery checks follow the published `.git`/`.jj` boundary (or the standalone folder only) for `cwd` and each `--add-dir`; explicit live verification of agent selection remains mandatory.

### 3. Bounded persona and preamble

- [ ] Persona contains the selected string-typed `agent.system` and only allowlisted metadata sources (`core/instructions`, `core/skill-guidance` including the skill index, `core/mcp-guidance`, and `core/codemode` via metadata only); raw system prose, user input, provider input, and unallowlisted keys are excluded, and internal Code Mode namespaces are stripped.
- [ ] A credential-bearing source is rejected as a whole; the generated body is sanitized, capped at 24 KiB without splitting UTF-8, and stored only in private temp copies.
- [ ] Changed same-agent guidance keeps the same session, appears once with the next prompt, survives rejection and does not repeat on a successful restart. An agent switch still uses a fresh plain-text handoff.
- [ ] The optional preamble appears only as first-prompt fallback when the persona body is absent and is not added when the body is non-empty.
- [ ] The UI/docs make clear that included prose is sent to `agy` and arbitrary prose secrecy is not guaranteed.

### 4. Eager `oc`, default model/variant, steering, and agent loop

- [ ] Attach `oc` at setup only (new, resume or verified fork load), with no lazy or mid-session registration and no extra MCP servers.
- [ ] Default model and variant selection are applied at `session/new`, verified after resume, and shown correctly in the host; unsupported selections fail before dispatch.
- [ ] Steering during a running turn goes through host dispatch and both gates, keeps turn ownership/fencing, and appears correctly in tool UI/history; queued messages remain ordered.
- [ ] `agy` performs inference across the full agent loop: no raw inference proxy is used, OpenCode runs no inference between tool steps, and an intermediate `tool_calls` finish leaves one ACP prompt parked with results returning to that same prompt.
- [ ] Use the notification plugin's actual JSON prompt against synthetic text while a primary tool result is parked. Check a separate new ID, no MCP or native calls, valid JSON inside 30 seconds and unchanged primary ownership/binding. Resume the primary with its real tool result.
- [ ] Test explicit and omitted effort, titles and four simultaneous sessions with distinct answers. At most two workers run; two wait FIFO, without spawning. Cancel a waiter, fill both spaces, check immediate overflow and exercise the 12 s wait, 22 s execution and 26 s total bounds for titles and generation. Summaries alone have a 15-minute overall deadline.
- [ ] Check the packaged tool-less agent without `getuid`, plus ordinary disposal and runtime exit. On POSIX, simulate a crash and verify that only an old, dead-owner, correctly marked empty workspace is reclaimed. Preserve live, substituted, linked, nonempty and unrelated paths.
- [ ] Verify catalog context/input (1,000,000 / 872,000), default host threshold (741,200) and child-only `100%` agy threshold. Lower the model limit through Core's configuration overlay for synthetic lead trials. Exercise real Core input buckets and the measured prompt anchor. Check full inline reports, constraints, exact facts and final answer across the automatic checkpoint. Measure native occupancy separately from cumulative input.
- [ ] Rebuild a Korean checkpoint larger than 96,000 bytes and switch agents in that session. Verify each footer, no tool dispatch, and that the old durable binding survives until every receipt. Reject a partial sequence on interruption, an unexpected permission or a missing receipt.
- [ ] Verify manual `/compact` uses a separate worker and the next prompt receives the host checkpoint and tail. Check page receipts, cancellation and malformed output. A failed summary must not replace the transcript. An oversized rebuild must not clip missing facts silently.
- [ ] Revert an answered turn. Verify the copied prefix by loading the fork, not by accepting the requested message ID. Reject changed or extra rows, missing IDs, and unresolved tool pairs. Test catch-up, restart and migration of a pre-sync binding. Never execute historical tools or re-emit historical text as a new reply.

### 5. Full live snapshot, connected MCP, credentials, and question bridge

- [ ] `oc` exposes the full live host snapshot as exposed (including `read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, and other live tools), without shadow-tool filtering.
- [ ] Connected MCP tools work through `execute` discovery or directly as exposed, using live schemas/descriptions.
- [ ] No connected-server secrets appear in descriptors, prompts, persona, relay payloads, or arguments; only the per-provision loopback `oc` bearer is supplied for the relay. Confirm `agy` inherits the operator's intended environment (official unmodified CLI; OAuth-specific key exclusions only), and launch with a minimal safe environment without assuming universal scrubbing.
- [ ] A valid ACP form elicitation maps to host `question` only when registered, enabled for the step, and allowed, and returns the answer; otherwise it is declined/cancelled with no tool call and no native question fallback.
- [ ] Tool-name spoofing and stale or unknown registration fail visibly; names are not treated as identity.

### 6. No native calls and protocol anomalies

- [ ] Run tasks that would normally invite shell, file, search, or edit actions; all Code Mode work uses host-dispatched OpenCode tools and zero native `agy` tool calls occur.
- [ ] Force or inject a native `agy` tool call and a malformed/protocol anomaly: both are visible to the user and denied, with no OpenCode dispatch and no native fallback.
- [ ] Confirm the UI/error does not claim the plugin prevented upstream actions it cannot observe outside the protocol.

### 7. Permission gate order: ACP wrapper before HTTP, host execution after

- [ ] Before HTTP `tools/call`, an ACP `session/request_permission` is eligible only with an authenticated catalog registration for the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update; `allow_once` is returned once only.
- [ ] Before HTTP `tools/call`, requests lacking the live ACP call observation, pre-list requests, wrong/unknown/extra names, wrong ID, duplicate/finished/previous-turn calls, or calls after tool revocation are denied. Auto/Accept edits/Ask/Plan modes never substitute for this gate, and `tools/list` is never treated as proof of a future call.
- [ ] After HTTP `tools/call`, the per-provision HTTP bearer remains valid across calls on the same session (not a per-call credential); missing, wrong, or retired bearer, wrong session owner, or wrong turn owner is denied even when the ACP wrapper gate allowed the call. Valid HTTP authorization alone is never host execution approval.
- [ ] A stale body/request spanning a changed owner or turn is denied; confirm docs do not claim protection against bearer reuse wholly within a later live turn of the same session.
- [ ] On a harness provision, replaying the same `tools/call` JSON-RPC ID is rejected while the per-provision bearer is reused normally across calls; ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity.
- [ ] Real OpenCode host execution permission occurs after HTTP `tools/call` reaches the host: denial prevents tool execution and returns a visible error to `agy`; ACP `allow_once` never bypasses it. Confirm no log, UI, or doc claims host execution approval preceded HTTP.
- [ ] Host execution permission-service errors or unavailability surface visibly and fail closed; there is no silent allow or fallback.

### 8. Host denials and tool UI/history

- [ ] Deny at the real host execution prompt after HTTP `tools/call`: the OpenCode tool does not run, the denial reaches `agy` as an error, the user sees a denied state, and no automatic retry occurs.
- [ ] Approve host execution: the tool card and OpenCode history show the exact name, input, and result once, with no bearer or credential material exposed.
- [ ] ACP wrapper denials remain locally visible and produce no host tool dispatch or credential leak.

### 9. Cancel during edit

- [ ] Cancel while an edit's ACP permission request or host execution prompt is pending: the edit is not applied, the pending request settles/cancels, and no approval leaks to the next prompt or step.
- [ ] Cancel after approval during dispatch: the outcome is visible, uncertain effects are reported as unknown rather than retried, and the approval cannot be reused.

### 10. Two concurrent pinned OpenCode children

- [ ] Two OpenCode sessions run concurrently, each with its own pinned `agy` child, profile, live provision, session, and turn; neither can borrow the other's permissions or ownership.
- [ ] Resume both children with real history; model, mode, and variant remain correct for each child.
- [ ] Background completion notices reach only the originating session/turn; queued and steered messages stay with the correct child and in order; resetting or cancelling one child leaves the other intact.

### 11. Stale fencing: no next-step, no last-step reuse

- [ ] After a tool step completes or is cancelled, its ACP wrapper approval and any host execution permission cannot authorize the next step.
- [ ] A final-step approval in a turn expires at turn end/settlement/cancel/reset/transport loss and cannot be redeemed by the next prompt.
- [ ] Out-of-order or delayed HTTP `tools/call`, late ACP permission messages, and late host execution results are denied or reported visibly, with no automatic fallback.

### 12. Profile-bound resume, stale persona, and explicit idle `/agy-reset`

- [ ] A legacy string in Code Mode and a harness record in Pure ACP each produce a fresh session, one recent-text handoff and one current request. The next turn sends only new input.
- [ ] A failed replacement leaves the old binding available for retry. Restart after publication but before dispatch: resume the new ID and deliver the pending handoff once. Invalid or unreadable storage fails closed without a Desktop-only recovery step.
- [ ] The binding remains pending until prompt success is persisted. A crash before then may repeat context, never an automatic prompt. Retry a failed commit or old marker removal. Restart after success: a stale legacy marker cannot trigger a second handoff.
- [ ] A project move (including across worker restart), missing resume capability, method-not-found or confirmed missing session uses a fresh session and text handoff. Timeout, authentication or transport failure keeps the binding and asks the user to send again.
- [ ] `/agy-reset` refuses while a turn or permission request is pending; after settling, the explicit reset succeeds. Slow waits never trigger automatic resets. Profile migration needs no reset command.
- [ ] Changed direct tools during a live step trigger a Streamable HTTP POST notification when supported. Revoke stale contracts immediately. Check the new listing and permissions before dispatch. At idle, verify the new child resumes the same ACP ID and remembers text older than 16k characters.
- [ ] Advertised connected-server schemas with patterns or conditionals reach host validation. A later steer must not acknowledge an earlier failed update. Resume a split baseline at the saved offset; change the legacy profile digest only on complete acknowledgement. Reversing source does not undo runtime state: a rollback before complete delivery can still require a fresh handoff.

### 13. Rollback by reverting the flip patch

- [ ] In a disposable checkout, record the flip patch/revision, revert only that patch, rebuild and restart, and verify the previous behavior is restored. There is no environment or configuration switch to fall back.
- [ ] Rollback requires no cleanup in the user's workspace or global folders; harness persona temp files are gone, stored resume IDs do not silently resume into the wrong profile, and outstanding harness grants/provisions are invalid.
- [ ] Pure ACP remains unchanged before and after rollback, and existing GUI controls and slash commands continue to work.
- [ ] UI/docs do not overclaim runtime compaction, billing/cost integration, native plan, MCP/agent inheritance, `--add-dir`/selection proof, or host proof.

## Sign-off

- Validator: _pending_
- OpenCode / Desktop version: _pending_
- `agy` CLI version: _pending_
- Build or commit: _pending_
- Evidence location (sanitized only; never attach credentials, cookies, auth databases, or raw logs containing them): _pending_
- Result: **pending disposable live verification — no deployment or validation claim**

### Validation log

- Auth probe in a disposable HOME stopped at ACP `-32000`; no credential copying or bypass was attempted.
- Disposable live checklist: not yet run.
