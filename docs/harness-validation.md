# Code Mode harness validation

**Status:** disposable live-host checklist for the default Code Mode harness. All live checks remain pending; this document is not evidence of deployment or completed validation.

## Scope and rollback

- All interactive turns use the host-dispatched `oc` harness. No alternate execution path exists.
- There is no environment or configuration fallback to another Code Mode implementation. Rollback is by reverting the flip patch, not by a runtime switch.
- Run live checks only with disposable workspace, HOME, and TMPDIR fixtures. Never use real config/log directories or credentials, and never create shadow profiles in real global or user directories.
- Authentication validation stopped at ACP `-32000` in a disposable HOME. No credential copying or bypass was attempted, and no implementation may require copying credentials or authentication databases.

## Architecture invariants

### Agent loop ownership

`agy` retains the entire agent loop and inference. The plugin is not a raw inference proxy, and OpenCode does not run inference between tool steps. An intermediate `tool_calls` finish from the host view parks the existing ACP prompt as one live prompt/turn; host tool results return to that same prompt so `agy` continues.

### Packaged agent, complete persona, and resume

- **Packaged agent:** Verify the exact bytes of `src/harness/.agents/agents/opencode-harness-v2.md` and launch `--agent opencode-harness-v2` plus `--add-dir`. The agent declares `tools: []` and transport rules only.
- **Add-dir target:** Without a persona body, `--add-dir` is the verified plugin `src/harness` bundle. With a persona body, it is a private temp agent directory containing the verified packaged bytes plus the complete persona; generated copies require POSIX ownership checks, a safe private temp directory outside HOME/config/repositories, and no-follow opens, and are removed on disposal/exit. Generated personas are not supported on Windows. Never write to the user's workspace or global agent/config folders.
- **Eager `oc`:** Attach the one server at `session/new`, `session/resume` or `session/fork`; do not re-provision a live child.
- **Role:** Replace part zero with the resolved `agent.system`. Keep the projected environment source verbatim, exclude `core/date`, and verify the cwd/OS fallback when environment is absent.
- **Large guidance:** Exercise a realistic 250 KB setup and a profile over 4 MiB. Check the entire file, exact bytes and digest, one prompt per task and no intermediate receipts. Check the peer's behavior separately; file integrity is not proof of model recall.
- **Updates:** Preserve chronological system rows in place, escaped inside `<system-update>`. A changed role baseline or selected agent requires a verified role restart: retire the old child, open a fresh ACP session (not `session/resume`), and send a framed history handoff that keeps attachments beside their original turns. Do not prepend guidance-update text or reuse the old session. Switch agents at the tool-result boundary; same-agent guidance can wait for a parked step to finish. Verify host system updates and the environment block remain.
- **Profile migration:** Resume only the same project, profile/template (verified guidance identity) and selected agent; the ACP mode is fixed to default and is not part of launch identity. Match older records without an agent fingerprint by exact launch profile. A valid incompatible binding uses `session/new` and the history handoff automatically. Never require a Desktop command. A changed visible history uses an advertised native fork at a settled point when available, otherwise it rebuilds from OpenCode history.

### Full live snapshot, MCP, credentials, and question bridge

- **Full live snapshot:** Offer the host's live tool snapshot as exposed, including `read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, and other live tools.
- **Connected MCP:** Keep connected OpenCode MCP tools reachable through `execute` discovery or directly as the host exposes them.
- **No connected-server secrets via relay:** The plugin never supplies connected-server secrets through the `oc` relay; the only relay authorization supplied is the per-provision loopback `oc` relay bearer. `agy` remains Google's official, unmodified CLI with its normal inherited process environment and auth/account paths, subject only to OAuth-specific ambient-key exclusions. This is not universal secret scrubbing; operators should launch OpenCode with a minimal safe environment.
- **Question bridge:** Map only valid, round-trippable ACP form elicitations to the host `question` tool when it is registered, enabled for the current step, and allowed; otherwise decline or cancel. Supported shapes include string choice forms (`oneOf`/`anyOf`/`enum`, single or array), boolean Yes/No, optional `_other` free-text companions, and standalone free-text fields, preserving original property keys and descriptions. Prefer structured answers captured from the question tool result; if only display text remains, reject ambiguous answers rather than guessing. Never fall back to a native question tool.

### Two separate permission gates, in order

1. **Before HTTP `tools/call`:** `agy` sends its own ACP `session/request_permission`. The bridge may select `allow_once` once only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update. ACP mode never grants permission, and `tools/list` never proves or pre-authorizes a future HTTP call. This is `agy`'s wrapper gate, not OpenCode host execution permission.
2. **After HTTP `tools/call`:** The loopback relay independently enforces its bearer, session-owner, and turn-owner checks. The per-provision HTTP bearer remains valid across calls on the same session; it is not a per-call credential and does not prevent reuse wholly within a later live turn of that session. Replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected; ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity. Only after the checks pass may the host dispatch the actual OpenCode tool, where real OpenCode host execution permissions may allow or deny. Host execution approval is not obtained before HTTP; ACP wrapper approval never bypasses host denial. All errors surface, and missing, late, stale, mismatched, or cross-owner/turn requests are denied.

## Known limits

- `--add-dir` support, actual agent selection, shadow paths, MCP inheritance, and agent inheritance are not validated against authenticated ACP. Agent and tool names are not security identities.
- Harness preflight discovery for `cwd` and each `--add-dir` follows the published `.git`/`.jj` boundary, or the standalone folder only; explicit live verification remains mandatory.
- There is no authenticated host proof that the selected agent, model, or tool set were honored; spawning or listing tools proves neither selection nor enforcement.
- A `tools/list` result does not prove, bind, or pre-authorize a future HTTP `tools/call`.
- The per-provision HTTP bearer survives across calls on the same session; stale or cross-owner/turn requests are denied, but it is not a per-call credential or protection against reuse wholly within a later live turn. Replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected, and there is no shared call identity between ACP tool-call observations and HTTP JSON-RPC IDs.
- Auxiliary inference uses a fresh tool-less session and the verified `src/auxiliary-agent` bundle. Each request passes the final Core request unchanged and unwrapped, keeps older turns and attachments in order, and does not grade summary headings or prose locally; only a complete text result is accepted. The auxiliary layer forwards explicit variants without forcing low effort. Without a variant, normal catalog resolution can still select a combined model ID when the base ID is unavailable (medium, then high, then the first advertised variant). OpenCode owns both manual and automatic compaction. Neither invokes a native command. Only reported usage can be attributed; there is no billing integration.
- For native calls or other protocol anomalies, the plugin can surface and deny what it observes, but it cannot guarantee prevention of upstream actions outside the protocol.

## Disposable live verification checklist

All items are pending execution. Run only in disposable fixtures; record sanitized observations and never attach credentials, cookies, auth databases, or raw logs containing them.

### 1. Harness and GUI surface

- [ ] Default Code Mode uses the harness; no environment or configuration toggle selects another Code Mode implementation or silently downgrades.
- [ ] The GUI exposes only the `/agy-reset` and `/agy-reload` slash commands.
- [ ] Registering the commands does not start a harness or request session state.
- [ ] Record the Desktop approval status of the native GUI plugin (approved/enabled vs pending); where the host requires approval, commands are available after approval and changing GUI files requires re-approval.
- [ ] `/agy-reload` works from a routed non-ACP session without selecting ACP, starting a conversational worker or requesting session state; it runs a temporary ACP discovery process with no session binding. For empty or invalid discovery results, the GUI shows an Info notice that it is using the previous list if any visible models remain, or that no verified models are available otherwise. A thrown discovery error produces a generic RPC error instead. The model count excludes hidden/deprecated models.
- [ ] Check cold discovery and reload under one 30-second budget each. After `initialize`, non-personal methods authenticate before `session/new`. For `oauth-personal`, check cached sign-in and a `-32000` authentication challenge separately: only the challenge triggers authentication and one retry of `session/new`. Never retry 403 or 429.

### 2. Packaged agent integrity, launch, and actual selection

- [ ] Verify the packaged agent's exact bytes match the expected digest; a modified, missing, or unreadable file fails closed visibly without spawning or falling back.
- [ ] With no persona body, the spawned command contains `--agent opencode-harness-v2` and `--add-dir <plugin src/harness>`; with a body, verify the private copy, cleanup and effective `tools: []`.
- [ ] Verify the **actual selected** agent is the packaged definition, not a shadow definition. Prepare disposable workspace and HOME fixtures **before** taking the comparison snapshot, and never create shadow profiles in real global or user directories. Within those disposable fixtures, introduce a same-name candidate in workspace and fixture-global shadow paths and record the result; any ambiguity blocks sign-off because shadow-path behavior is not authenticated ACP validated.
- [ ] After preparing the disposable fixtures and taking the baseline snapshot, compare workspace and global agent/config directories after the run; no files are created or modified, and no user credentials are copied.
- [ ] Generated persona temp directories require POSIX ownership, a safe private temp location outside HOME/config/repositories, and no-follow opens; generated personas are unsupported on Windows.
- [ ] Verify discovery checks follow the published `.git`/`.jj` boundary (or the standalone folder only) for `cwd` and each `--add-dir`; explicit live verification of agent selection remains mandatory.
- [ ] Check unrelated agents with valid multiline YAML and wrapped scalars. Reject conflicting role names and unverifiable frontmatter, including when `Bun.YAML.parse` is unavailable for a required check.
- [ ] In disposable fixtures, unrelated files in workspace/personal `.agents/`, `.agent/`, `_agents/` and `_agent/` roots do not block launch; a same-role conflict, invalid or symlinked agent/config override, unverifiable `personal_customization_dir`, bad ownership, permissions, link count or digest does block before spawn.

### 3. Role and instruction delivery

- [ ] Compare exact role bytes, model pins, `.env` policies, CLI restrictions and `tools.opencode.session.*` signatures with the host-rendered sources. Test a long skill list with markers at the end of MCP guidance and catalog. Verify that invalid instruction encoding prevents dispatch and private metadata markers never appear in model text.
- [ ] Send once with `queue: true` to an independent disposable target through `execute` discovery. Verify that the origin notice and skill match OpenCode's projected wording and order, with the configured subagent pin and zero native calls. Swap two images between adjacent tool results and verify neither reaches the wrong call. Compare denied, revoked, duplicate and stale requests.
- [ ] Switch agents while a tool is parked. At the tool-result boundary, verify the old child retires, the new agent starts a fresh session with framed history (attachments beside their turns), and a second tool call works under the new owner. Separately, same-agent guidance may wait for the parked step to finish before restart. Neither restart resumes the old ID or prepends guidance. Host `<system-update>` rows and the environment block survive.
- [ ] The UI/docs make clear that included prose is sent to `agy` and arbitrary prose secrecy is not guaranteed.

### 4. Eager `oc`, default model/variant, steering, and agent loop

- [ ] Attach `oc` at setup only (new, resume or fork), with no lazy or mid-session registration and no extra MCP servers.
- [ ] Default model and variant selections are applied and verified before dispatch (including after resume) and shown correctly in the host; unsupported selections fail before dispatch.
- [ ] Observe distinct advertised efforts for two models, including a non-default selection. Verify each model retains its own verified options across switches, resume and catalog reload when the other model is current.
- [ ] Steering during a running turn merges new input at the next progress point (tool-result continuation or step boundary) rather than interrupting a running answer immediately; it goes through host dispatch and both gates, keeps turn ownership/fencing, suppresses duplicates, does not let a prior failure swallow new input, and appears in order in tool UI/history.
- [ ] Withhold the predecessor prompt reply until the MCP result arrives. Steer twice during a tool call. Verify both follow-up writes flush in order before the result returns, without waiting for the predecessor reply or a 10-second timeout. A flush does not prove upstream consumption. Check that a final `end_turn` supersedes an earlier `max_tokens`.
- [ ] `agy` performs inference across the full agent loop: no raw inference proxy is used, OpenCode runs no inference between tool steps, and an intermediate `tool_calls` finish leaves one ACP prompt parked with results returning to that same prompt.
- [ ] Park a host tool, then deliver a normal error result, an aborted result and a missing result in separate runs: an error result returns to the same parked prompt; an aborted result ends/cancels that parked prompt and continues in the same request without returning a partial result; a missing result retires the old worker and rebuilds projected history in the same request without re-dispatching the historical tool call. A changed launch combined with an aborted result retires the old process.
- [ ] Leave a session with no active turn, parked tool, setup, model change or unsettled cancellation; the idle child retires after five minutes and the next request resumes the conversation. An active or parked turn is never retired by the idle timer, and a stalled cancelled prompt is bounded by the 10-second settlement window.
- [ ] Cause a 403 permission failure and a 429 quota failure: each ends as one typed non-retryable error rather than ordinary completion (no host retry), preserves the stored conversation binding, and hides raw upstream error text. After partial output or a follow-up dispatch, verify that a retained interruption marker permits a fork or reconstruction instead of guaranteed resume. Separately, confirm that a missing or unreadable session (`-32002` or `-32603` `Failed to read session`) starts a fresh session.
- [ ] Use the notification plugin's actual JSON prompt against synthetic text while a primary tool result is parked. Check a separate new ID, no MCP or native calls, valid JSON inside 30 seconds and unchanged primary ownership/binding. Resume the primary with its real tool result.
- [ ] Start multiple side requests directly. Verify user abort, stream cancellation, plugin disposal, no partial answer, and no remaining child or private lease.
- [ ] Verify title, generation and compaction requests pass the final Core request unchanged and unwrapped, keep older turns and attachments ordered, accept only a complete text result (`end_turn`, non-empty), and do not grade template headings or prose. Check explicit variant forwarding and normal catalog defaults, including combined IDs when needed, with no auxiliary low-effort override. Cancellation and disposal leave no child or private lease.
- [ ] Check auxiliary permission and quota failures retain their typed, non-retryable 403 and 429 errors (including supplied retry timing), not a generic 422 or raw upstream prose.
- [ ] Check the packaged tool-less agent without `getuid`, plus ordinary disposal and runtime exit. On POSIX, simulate a crash and verify that only an old, dead-owner, correctly marked empty workspace is reclaimed. Preserve live, substituted, linked, nonempty and unrelated paths.
- [ ] Verify unverified models default to 1,000,000 context / 872,000 input and the 741,200 default host trigger; a verified per-model context window from `usage_update` replaces the 1,000,000 context default; output limit is `0` unless configured; PDF is not advertised (text and image input only); `opencode.json` per-model limits take precedence; child-only `100%` agy threshold. Confirm no placeholder models appear before the first verified discovery, the stored catalog is account-scoped, and removed models stay hidden/deprecated for existing chats. Lower the model limit through Core's configuration overlay for synthetic lead trials. Exercise real Core input buckets and the measured prompt anchor. Check full inline reports, constraints, exact facts and final answer across the automatic checkpoint. Measure native occupancy separately from cumulative input.
- [ ] Rebuild a long Korean checkpoint, including its complete tail and attachment links, in one prompt. Test a provider rejection without silent clipping or synthetic file placeholders.
- [ ] Verify manual `/compact` uses a separate worker. Abort the worker and confirm that no partial result replaces the transcript.
- [ ] Revert an answered turn. Confirm a single native fork with eager `oc`, no load or comparison round trip, and successful reset after aborting a stalled fork. Verify recovery when a peer lacks the capability. Never dispatch historical calls.

### 5. Full live snapshot, connected MCP, credentials, and question bridge

- [ ] `oc` exposes the full live host snapshot as exposed (including `read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, and other live tools), without shadow-tool filtering.
- [ ] Connected MCP tools work through `execute` discovery or directly as exposed, using live schemas/descriptions.
- [ ] No connected-server secrets appear in descriptors, prompts, persona, relay payloads, or arguments; only the per-provision loopback `oc` bearer is supplied for the relay. Confirm `agy` inherits the operator's intended environment (official unmodified CLI; OAuth-specific key exclusions only), and launch with a minimal safe environment without assuming universal scrubbing.
- [ ] A valid ACP form elicitation maps to host `question` only when registered, enabled for the step, and allowed, and returns the answer; supported forms include string `oneOf`/`anyOf`/`enum` choices (single and array), boolean Yes/No, optional `_other` free-text companions and standalone free text, with original property keys and descriptions preserved. Prefer structured answers from the tool result; ambiguous display-only text is rejected instead of guessed; unsupported or unavailable forms are declined/cancelled with no tool call and no native question fallback.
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

### 12. Profile-bound resume, stale persona, and explicit `/agy-reset`

- [ ] A legacy binding starts a fresh session with history and one current request. The next turn sends only fresh input.
- [ ] A failed replacement leaves the old binding available for retry. Restart after publication but before dispatch: resume the new ID and deliver the pending handoff once. Invalid or unreadable storage fails closed without a Desktop-only recovery step.
- [ ] The binding remains pending until prompt success is persisted. A crash before then may repeat context, never an automatic prompt. Retry a failed commit or old marker removal. Restart after success: a stale legacy marker cannot trigger a second handoff.
- [ ] A project move (including across worker restart), missing resume capability, a binding with mismatched profile/template or selected agent, or a confirmed missing/unreadable session (`-32002` or `-32603` `Failed to read session`) uses a fresh session and framed-history handoff that keeps attachments inline beside their original turns. An unsupported fork method falls back to a fresh session. Other resume failures (timeout, authentication, permission/quota, method-not-found for `session/resume`, or transport loss) keep the binding and ask the user to send again.
- [ ] `/agy-reset` refuses while a turn (including pending permission or question requests), setup, a model/config change, or a handoff is active. If an already cancelled owner is still settling, reset can proceed, waiting up to 10 seconds for settlement before retiring the owner. Slow waits never trigger automatic resets. Profile migration needs no reset command.
- [ ] Changed direct tools during a live step trigger a Streamable HTTP POST notification when supported. Revoke stale contracts immediately. Check the new listing and permissions before dispatch. At idle, verify the new child resumes the same ACP ID and remembers text older than 16k characters.
- [ ] Park a host tool, steer twice, then call tools on subsequent turns and after checkpoint reconstruction. Use a peer that lists only once per process. The old owner must be rejected, the replacement must list, and only one matching wrapper approval may dispatch. A missing listing must produce `relay_unlisted`, not an approval; verify next-prompt recovery on a new child with a compatible resume ID. Check that diagnostic records omit arguments, IDs and folder paths. Tool-debug logging and timing diagnostics are off by default. When enabled, check for fixed denial codes and phase labels with elapsed times; the tool-debug warning separately prints the log filename.
- [ ] Preserve nested unions, local references and constants; apply an envelope only to argument-object unions. A later steer cannot acknowledge an earlier failed update. Migrate v1 receipts (including partial ones) by fresh handoff. Reversing source does not undo runtime state.

### 13. Rollback by reverting the flip patch

- [ ] In a disposable checkout, record the flip patch/revision, revert only that patch, rebuild and restart, and verify the previous behavior is restored. There is no environment or configuration switch to fall back.
- [ ] Rollback requires no cleanup in the user's workspace or global folders; harness persona temp files are gone, stored resume IDs do not silently resume into the wrong profile, and outstanding harness grants/provisions are invalid.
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
