# Code Mode harness validation

**Status:** disposable live-host checklist for the default Code Mode harness. All live checks remain pending; this document is not evidence of deployment or completed validation.

## Scope and rollback

- All interactive turns use the host-dispatched `oc` harness. No alternate execution path exists.
- There is no environment or configuration fallback to another Code Mode implementation. Rollback is by reverting the flip patch, not by a runtime switch.
- Run live checks only with disposable workspace, HOME, and TMPDIR fixtures. Never use real config/log directories or credentials, and never create shadow profiles in real global or user directories.
- Authentication validation stopped at ACP `-32000` in a disposable HOME. No credential copying or bypass was attempted, and no implementation may require copying credentials or authentication databases.

## Architecture invariants

### Agent loop ownership

`agy` retains the entire agent loop and inference. The plugin is not a raw inference proxy, and OpenCode does not run inference between tool steps. An intermediate `tool_calls` finish from the host view parks the existing ACP prompt as one live prompt/turn; host tool results return to that same prompt so `agy` continues. GUI warm requests do not launch a harness without fresh foreground context.

### Packaged agent, complete persona, and resume

- **Packaged agent:** Verify the exact bytes of `src/harness/.agents/agents/opencode-harness-v2.md` and launch `--agent opencode-harness-v2` plus `--add-dir`. The agent declares `tools: []` and transport rules only.
- **Add-dir target:** Without a persona body, `--add-dir` is the verified plugin `src/harness` bundle. With a persona body, it is a private temp agent directory containing the verified packaged bytes plus the complete persona; generated copies require POSIX ownership checks, a safe private temp directory outside HOME/config/repositories, and no-follow opens, and are removed on disposal/exit. Generated personas are not supported on Windows. Never write to the user's workspace or global agent/config folders.
- **Eager `oc`:** Attach the one server at `session/new`, `session/resume` or `session/fork`; do not re-provision a live child.
- **Role:** Replace part zero with the resolved `agent.system`. Keep the projected environment source verbatim, exclude `core/date`, and verify the cwd/OS fallback when environment is absent.
- **Large guidance:** Exercise a realistic 250 KB setup and a profile over 4 MiB. Check the entire file, exact bytes and digest, one prompt per task and no intermediate receipts. Check the peer's behavior separately; file integrity is not proof of model recall.
- **Updates:** Preserve chronological system rows in place, escaped inside `<system-update>`. Send a large revision whole and verify that the current task remains intact.
- **Profile migration:** Resume only the same project, mode, template and selected agent. Match older records without an agent fingerprint by exact launch profile. A valid incompatible binding uses `session/new` and the history handoff automatically. Never require a Desktop command.

### Full live snapshot, MCP, credentials, and question bridge

- **Full live snapshot:** Offer the host's live tool snapshot as exposed, including `read`, `edit`, `write`, `bash`, `skill`, `question`, `todo`, and other live tools.
- **Connected MCP:** Keep connected OpenCode MCP tools reachable through `execute` discovery or directly as the host exposes them.
- **No connected-server secrets via relay:** The plugin never supplies connected-server secrets through the `oc` relay; the only relay authorization supplied is the per-provision loopback `oc` relay bearer. `agy` remains Google's official, unmodified CLI with its normal inherited process environment and auth/account paths, subject only to OAuth-specific ambient-key exclusions. This is not universal secret scrubbing; operators should launch OpenCode with a minimal safe environment.
- **Question bridge:** Map a valid ACP form elicitation to the host `question` tool only when it is registered, enabled for the current step, and allowed; otherwise decline or cancel. Never fall back to a native question tool.

### Two separate permission gates, in order

1. **Before HTTP `tools/call`:** `agy` sends its own ACP `session/request_permission`. The bridge may select `allow_once` once only when an authenticated catalog registration matches the exact live provision, current ACP session/turn, and exact observed ACP tool-call name + call ID from a live call update. ACP mode never grants permission, and `tools/list` never proves or pre-authorizes a future HTTP call. This is `agy`'s wrapper gate, not OpenCode host execution permission.
2. **After HTTP `tools/call`:** The loopback relay independently enforces its bearer, session-owner, and turn-owner checks. The per-provision HTTP bearer remains valid across calls on the same session; it is not a per-call credential and does not prevent reuse wholly within a later live turn of that session. Replays of the same `tools/call` JSON-RPC ID on a harness provision are rejected; ACP tool-call observations and HTTP JSON-RPC IDs have no shared call identity. Only after the checks pass may the host dispatch the actual OpenCode tool, where real OpenCode host execution permissions may allow or deny. Host execution approval is not obtained before HTTP; ACP wrapper approval never bypasses host denial. All errors surface, and missing, late, stale, mismatched, or cross-owner/turn requests are denied.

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

### 1. Harness and GUI surface

- [ ] Default Code Mode uses the harness; no environment or configuration toggle selects another Code Mode implementation or silently downgrades.
- [ ] The GUI exposes the agent's approval modes and refresh/reset actions, not a tool-path selector.
- [ ] GUI warm requests do not launch a harness without fresh foreground context.

### 2. Packaged agent integrity, launch, and actual selection

- [ ] Verify the packaged agent's exact bytes match the expected digest; a modified, missing, or unreadable file fails closed visibly without spawning or falling back.
- [ ] With no persona body, the spawned command contains `--agent opencode-harness-v2` and `--add-dir <plugin src/harness>`; with a body, verify the private copy, cleanup and effective `tools: []`.
- [ ] Verify the **actual selected** agent is the packaged definition, not a shadow definition. Prepare disposable workspace and HOME fixtures **before** taking the comparison snapshot, and never create shadow profiles in real global or user directories. Within those disposable fixtures, introduce a same-name candidate in workspace and fixture-global shadow paths and record the result; any ambiguity blocks sign-off because shadow-path behavior is not authenticated ACP validated.
- [ ] After preparing the disposable fixtures and taking the baseline snapshot, compare workspace and global agent/config directories after the run; no files are created or modified, and no user credentials are copied.
- [ ] Generated persona temp directories require POSIX ownership, a safe private temp location outside HOME/config/repositories, and no-follow opens; generated personas are unsupported on Windows.
- [ ] Verify discovery checks follow the published `.git`/`.jj` boundary (or the standalone folder only) for `cwd` and each `--add-dir`; explicit live verification of agent selection remains mandatory.

### 3. Role and instruction delivery

- [ ] Compare exact role bytes, model pins, `.env` policies, CLI restrictions and `tools.opencode.session.*` signatures with the host-rendered sources. Test a long skill list with markers at the end of MCP guidance and catalog. Verify that invalid instruction encoding prevents dispatch and private metadata markers never appear in model text.
- [ ] Send once with `queue: true` to an independent disposable target through `execute` discovery. Verify that the origin notice and skill match OpenCode's projected wording and order, with the configured subagent pin and zero native calls. Swap two images between adjacent tool results and verify neither reaches the wrong call. Compare denied, revoked, duplicate and stale requests.
- [ ] Changed same-agent guidance keeps the same session, appears once with the next prompt, survives rejection and does not repeat on a successful restart. An agent switch still uses a fresh plain-text handoff.
- [ ] The UI/docs make clear that included prose is sent to `agy` and arbitrary prose secrecy is not guaranteed.

### 4. Eager `oc`, default model/variant, steering, and agent loop

- [ ] Attach `oc` at setup only (new, resume or fork), with no lazy or mid-session registration and no extra MCP servers.
- [ ] Default model and variant selection are applied at `session/new`, verified after resume, and shown correctly in the host; unsupported selections fail before dispatch.
- [ ] Steering during a running turn goes through host dispatch and both gates, keeps turn ownership/fencing, and appears correctly in tool UI/history; queued messages remain ordered.
- [ ] `agy` performs inference across the full agent loop: no raw inference proxy is used, OpenCode runs no inference between tool steps, and an intermediate `tool_calls` finish leaves one ACP prompt parked with results returning to that same prompt.
- [ ] Use the notification plugin's actual JSON prompt against synthetic text while a primary tool result is parked. Check a separate new ID, no MCP or native calls, valid JSON inside 30 seconds and unchanged primary ownership/binding. Resume the primary with its real tool result.
- [ ] Start multiple side requests directly. Verify user abort, stream cancellation, plugin disposal, no partial answer, and no remaining child or private lease.
- [ ] Check the packaged tool-less agent without `getuid`, plus ordinary disposal and runtime exit. On POSIX, simulate a crash and verify that only an old, dead-owner, correctly marked empty workspace is reclaimed. Preserve live, substituted, linked, nonempty and unrelated paths.
- [ ] Verify catalog context/input (1,000,000 / 872,000), default host threshold (741,200) and child-only `100%` agy threshold. Lower the model limit through Core's configuration overlay for synthetic lead trials. Exercise real Core input buckets and the measured prompt anchor. Check full inline reports, constraints, exact facts and final answer across the automatic checkpoint. Measure native occupancy separately from cumulative input.
- [ ] Rebuild a long Korean checkpoint, including its complete tail and attachment links, in one prompt. Test a provider rejection without silent clipping or synthetic file placeholders.
- [ ] Verify manual `/compact` uses a separate worker. Abort the worker and confirm that no partial result replaces the transcript.
- [ ] Revert an answered turn. Confirm a single native fork with eager `oc`, no load or comparison round trip, and successful reset after aborting a stalled fork. Verify recovery when a peer lacks the capability. Never dispatch historical calls.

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

- [ ] A legacy binding starts a fresh session with history and one current request. The next turn sends only fresh input.
- [ ] A failed replacement leaves the old binding available for retry. Restart after publication but before dispatch: resume the new ID and deliver the pending handoff once. Invalid or unreadable storage fails closed without a Desktop-only recovery step.
- [ ] The binding remains pending until prompt success is persisted. A crash before then may repeat context, never an automatic prompt. Retry a failed commit or old marker removal. Restart after success: a stale legacy marker cannot trigger a second handoff.
- [ ] A project move (including across worker restart), missing resume capability, method-not-found or confirmed missing session uses a fresh session and text handoff. Timeout, authentication or transport failure keeps the binding and asks the user to send again.
- [ ] `/agy-reset` refuses while a turn or permission request is pending; after settling, the explicit reset succeeds. Slow waits never trigger automatic resets. Profile migration needs no reset command.
- [ ] Changed direct tools during a live step trigger a Streamable HTTP POST notification when supported. Revoke stale contracts immediately. Check the new listing and permissions before dispatch. At idle, verify the new child resumes the same ACP ID and remembers text older than 16k characters.
- [ ] Park a host tool, steer twice, then call tools on subsequent turns and after checkpoint reconstruction. Use a peer that lists only once per process. The old owner must be rejected, the replacement must list, and only one matching wrapper approval may dispatch. A missing listing must produce `relay_unlisted`, not an approval; verify next-prompt recovery on a new child with a compatible resume ID. Check diagnostics contain no arguments or IDs.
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
