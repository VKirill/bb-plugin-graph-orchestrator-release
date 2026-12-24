# ADR-010: Autonomous Closing Rounds, Delivery Recovery, Stall Evidence & Guaranteed Parent Notices

> [!NOTE]
> **Superseded in part by [ADR-037](ADR-037-deep-overhaul-model-inversion-and-lean-loop.md).** No new run gets closing rounds or a merge judge: what stays open gets an ordinary repair round, and then the owner is asked. This replaces §3, the judge and closing rows of §4, and the closing rounds of §5 and §6. Activity-based stall detection, evidence, delivery failure classes, parent notices and infrastructure waits stay; a host that keeps reconnecting is now bounded too.

- **Status:** Accepted (implemented in `v1.9.0`)
- **Date:** 2026-12-22
- **Empirical Evidence & Sources:**
  - Live hub audit on 2026-12-22: 33 stored handoff runs, 8 in `awaiting_human`, all 8 at `merge_judge`.
  - `night-reviewer-haiku-20261222`: fix rounds were exhausted while the judge reported three small, precisely located defects; a follow-up run fixed them without owner input. The judge also lacked visible Stage-0 and dry-run evidence even though that evidence existed.
  - A run on a product backend: verdict `pass` with zero blockers stopped only because a live smoke check had not been repeated.
  - A run on an image feature: the remaining items were mechanical: commit fixes and rerun two checks.
  - `fix-pr10-merge-tree-20261222`: Stage-0 ran in the shared checkout instead of the task workspace and a killed command was interpreted as missing/failed evidence rather than a timeout.
  - Two busy workers were declared stalled after 25 minutes and duplicate workers started in the same workspace; earlier versions routinely let 25–42 minute workers finish successfully.

## Context

The handoff loop already had the pieces needed to finish many stopped runs: a fixer, deterministic Stage-0 checks, cold critics, a merge judge, git delivery, and post-delivery verification. What was missing was a policy that treated small, verified, agent-fixable leftovers as work rather than as a reason to wait for the owner. The old policy also measured worker staleness from thread creation, so a long but active worker looked identical to a silent one.

Owner intervention is still necessary for real external blockers: credentials, CAPTCHA or login, access, paid spend, explicit product decisions left open by the goal, owner approval settings, and No-Go boundaries. The policy therefore has to separate those cases from mechanical unfinished work instead of removing `awaiting_human` altogether.

## Decision

### 1. Stall detection uses activity, not age

1. The runtime bridge probes the newest BB thread event through `threads.events.list({ threadId, order: "desc" })` when that SDK surface exists and uses its `createdAt` as `lastActivityAt`. A thread with messages, tool calls, or output inside the configured stale window is active no matter how long ago it was created.
2. If the activity surface is unavailable or errors, the fallback is deliberately conservative: creation-age stalls use at least 120 minutes rather than the normal 25-minute activity window.
3. Before a stalled thread may be replaced, the driver asks the runtime bridge to stop it and requires confirmed inactivity. If the stop is not confirmed, no second worker is spawned; reconciliation retries the stop later.
4. A late completion from a thread already marked failed is still accepted when no later retry for the same stage key exists. Once a newer retry exists, the obsolete result is ignored so two workers never both write the same logical round.

### 2. Stage-0 and judge evidence are explicit inputs to the verdict

1. Stage-0 runs in the pipeline workspace, not whatever shared checkout happened to be active. Its evidence records the workspace, branch/commit context, command labels, exit codes, stdout/stderr tails, and timeout metadata.
2. A command killed by its deadline is reported as timeout evidence. It is retried once with a doubled timeout; only the retry result can become a pass/fail check result. A timeout is never rewritten as an ordinary test failure.
3. The merge-judge prompt includes the latest round's Stage-0 command evidence, each critic verdict, worker/fixer reports, and checks those agents said they ran. The judge may not claim that evidence is absent when it was recorded. Each latest worker report enters the shared budget at its full recorded length, without an individual length limit; when the budget is tight, long report bodies are shortened first under a shared fair cap while short reports stay intact. The block is itself bounded: structural lines (headings, verdict lines, Stage-0 lines) are placed first, critic blocker lists are capped per critic, the whole block has a hard character cap, and anything cut is named under `Evidence omissions` or beside the shortened report. A stage prompt that still exceeds the spawn limit keeps its stage mission and names the omitted context.
4. When evidence spans overlapping rounds, the newest Stage-0 verification record is authoritative: a successful older round must not hide a newer failed verification merely because the latest critics still belong to the older round. A green judge also may not auto-complete when the current-round Stage-0 record is missing, still running, or lacks a clean completed pass; that deterministic verification gap is fed back as a closing-round open item.
5. Stage-0 never reports `ok` with a skipped required step: a timed-out or failing added-line secret scan and an unreadable or unparsable `package.json` are blockers, not silent passes.

6. Only repository-free research may skip the repository check. The host scans added lines in the working tree and the resolved commit range independently, plus all non-ignored untracked regular files. It checks both literal tokens and ASCII tokens interleaved with NULs, including UTF-16 output. A failed HEAD lookup requires explicit confirmation of an unborn branch. An existing HEAD without a resolved comparison base blocks verification. Git attributes, external diff commands and text conversion must not hide added content. Scan RPCs suppress both output streams and report findings by file, line and rule only. An incomplete scan blocks Stage-0.
7. The working-tree secret scan runs after the project checks, so files those checks create are scanned too. `git diff --check` output leaves the host only as `path:line: problem` locations (plus git's own error lines); the offending added line it echoes is dropped on the host and again before blockers are stored. Git delivery repeats the host worktree scan immediately before `git add -A`, because review and judge stages run after Stage-0; a finding or an incomplete scan refuses the auto-commit and reports file, line and rule only.
8. Workers drain both streams, retain a short head and longer tail, and preserve the exit code. Signal termination without an exit code cannot pass. Delivery uses porcelain output only to detect changes. Truncated file lists are marked incomplete and never establish a clean tree.

### 3. Yellow/red judge outcomes start bounded closing rounds

1. Judge blockers, or a yellow lane without blockers, start a closing round. The closing fixer uses the escalation model and receives only the judge's open items, including mechanical items such as “rerun this check”, “commit the fixes”, or “record this evidence”. The round then proceeds through Stage-0, critics, and the judge again.
2. Closing rounds do not consume `maxFixRounds`. They may continue up to four rounds while open items shrink or change into new verified items. Two consecutive rounds with unchanged open items mean `no_progress` and stop the autonomous loop.
3. In closing rounds, critics judge the assigned open items and regressions caused by the fix. Other findings become final-report notes unless they lose data, leak secrets, or break the approved goal.
4. A closing fixer launched from wave execution records its origin stage and node in the closing ledger. When it passes, the machine returns to unfinished wave work and treats only that repaired node as fixed, so dependent waves cannot be silently skipped on the way to acceptance. Closing-round open items are also placed before long goal/passport context in the fixer prompt so the bounded context cannot truncate the very items the fixer was assigned.
5. Wave execution and content revision use the same progress principle for ordinary agent-fixable failures instead of treating every failure as owner work.
6. The four-round cap is measured against the closing ledger, not only the active `closingRound`: `closingRound` returns to 0 after a repaired wave node, but every recorded round still counts. Merge-judge closing rounds, wave recovery, and delivery recovery therefore share one pipeline-wide budget of four rounds; only the explicit `continue` command adds a round beyond it.
7. Wave origin is never dropped. A regular fixer for a wave node that repeats its blocker hands the node to the recovery architect with its `nodeId`; when the regular fixer budget is spent, the node goes to a wave-origin closing round instead of the merge judge. A passing wave-origin recovery architect or closing fixer returns to wave execution. A failed wave closing fixer is judged on its own report: owner-only or No-Go items stop at once, and its new items become the next round's open items.
8. Owner-only and No-Go items are checked before any further fixer, recovery, or closing round is spawned for a failed worker or fixer, so an item such as a CAPTCHA never burns an agent round.

### 4. Remaining `awaiting_human` transitions

The complete remaining inventory is:

| Source | Transition | Reason and structured stop data |
|---|---|---|
| `spec_architect` | The architect ends `blocked` on owner-only input or a No-Go boundary | `owner_input`/`no_go` from an explicit `HANDOFF_STOP_REASON` or owner-only/No-Go wording, with `ownerNeed`. Other blocked items (for example an invalid dependency graph) start another architect revision. |
| `spec_architect` revision loop | Extended revision budget ends or two consecutive blocked rounds repeat unchanged items | `humanStopReason=no_progress`. |
| `plan_critic` | Critic items are owner input or No-Go | `humanStopReason=owner_input` or `no_go`, with the needed decision/access in `ownerNeed`. |
| `plan_critic` revision loop | Extended revision budget ends or two consecutive rounds repeat unchanged | `humanStopReason=no_progress`; the notice states whether the cap or repeated items caused the stop. |
| `wave_exec` blocked worker | Worker needs owner-only input or hits No-Go | `owner_input`/`no_go` plus `ownerNeed`. Ordinary blocked work instead starts a closing round. |
| `wave_exec` failed worker | Failure needs owner-only input or hits No-Go | `owner_input`/`no_go` plus `ownerNeed`. Ordinary failures stay in the fixer/closing-loop policy. |
| `wave_exec` recovery | Closing cap or repeated unchanged items for an unrepaired wave node | `no_progress`. |
| `research_fanout` / `review_fanout` | A ray or critic reports an owner-only item or No-Go, even with missing or active peers | `owner_input`/`no_go` with `ownerNeed`. |
| `fixer` / `recovery_architect` | Repair requires owner access or crosses a No-Go | `owner_input`/`no_go` with `ownerNeed`. Closing attempts inherit the originating loop's progress limit. |
| `merge_judge` | Judge reports owner input or No-Go | `owner_input`/`no_go` plus a one-sentence `ownerNeed`. |
| `merge_judge` green pass | `allowGreenAutoAdvance` is disabled | `owner_input`; owner approval is an explicit installation/product policy, not evidence of missing work. |
| `merge_judge` closing loop | Four-round cap, explicit `no_progress`, or two unchanged rounds | `no_progress`; the notice says which progress rule fired. |
| `content_revise` / content checks | Editorial or AI-detection items need the owner or hit No-Go | `owner_input`/`no_go` plus `ownerNeed`. |
| `content_revise` loop | Repeated items or the extended content revision budget is exhausted | `no_progress`. |
| Driver git delivery / post-delivery verification | Failure class is owner-only | `owner_input` plus a concrete credential/access/policy `ownerNeed`. |
| Driver delivery recovery loop | Four-round cap or two unchanged delivery failures | `no_progress`; the original delivery failure remains the run error. |
| Driver infrastructure wait | The execution host stays offline or a Stage-0 infrastructure lookup stays unresolved for 24 hours | `infrastructure_offline` plus an `ownerNeed` to restore or reassign the host; no fix or closing round is consumed while waiting. |

No other driver or state-machine path is allowed to invent a silent human stop. Failed infrastructure, malformed output, ordinary code defects, missing checks, and uncommitted fixes must first use the relevant retry, fixer, or closing-round path.

Structured `HANDOFF_STOP_REASON` / `HANDOFF_OWNER_NEED` output is persisted when a judge completes while the run is paused. A later resume therefore uses the judge's explicit classification instead of re-inferring the reason from blocker prose; an explicit `none` remains distinct from an absent field so words such as “fixed data loss” cannot trigger a false No-Go stop.

### 5. Manual continue is explicit and never automatic

1. `bb graph-orchestrator continue <runId>` is the owner/operator escape hatch for stored `awaiting_human` runs, including rows written before this version. It refuses every other status with a structured CLI error code such as `pipeline_not_awaiting_human` or `pipeline_not_found`.
2. Continue collects the latest stage blockers, stored error, `ownerNeed`, and latest closing items. It starts exactly one new closing round through `startClosingRound`, clears the human-stop fields, and spawns the closing fixer. If no item was recorded, the fallback item is to re-verify the outcome, close remaining checks, and record missing evidence.
3. Updating the plugin never restarts stopped runs by itself. Reconciliation scans only `running` pipelines; `awaiting_human` and `paused` rows require an explicit continue/resume decision.

### 6. Delivery and post-verification failures are classified before recovery

The pure classifier in `src/modules/execution-pool/models/delivery-recovery.ts` maps both `git_delivery` and `post_delivery_verification` failures into four classes:

| Class | Examples | Recovery |
|---|---|---|
| `transient` | Network errors, DNS/connection failures, timeout/reset, temporary unavailable service, 502/503/504, rate limiting | Retry the same operation once. A persistent failure is then classified from the new error and follows that class. |
| `agent-fixable` | Merge conflict, non-fast-forward, rejected push, failing pre-push/commit hook, failing check/test/typecheck/lint/build, ordinary post-delivery verification failure | Start a closing round with the failure as the open item. The same four-round/two-no-progress-round rule applies. |
| `owner-only` | Authentication/authorization failure, permission or access denied, missing credential/token/secret, SSH/deploy key or write-access problem, protected-branch or repository policy | Stop immediately with `humanStopReason=owner_input` and a concrete `ownerNeed`; do not burn closing rounds on work agents cannot perform. |
| `unknown` | None of the above | Try one closing round, then apply the same progress rule rather than stopping unconditionally. |

Post-delivery verification failures use the same classes. Ordinary verification failure is agent-fixable by default because the deployed outcome can usually be diagnosed and repaired by the closing fixer; credential/access/timeout wording still takes precedence as owner-only or transient evidence.

Secret safety is enforced where content leaves the machine, not by undoing local work:

1. Delivery reads the changed files before it stages anything, so an ordinary refusal leaves the index as the owner had it. It then scans the tree that `git add -A` staged and commits only when that tree is clean. A refusal at this second step takes nothing back; the changes stay staged. Undoing a shared index or HEAD was tried three times and each version damaged work of another process.
2. `pushScannedBranch` is the only code path that runs `git push`. It scans message, file names and content of every commit the push would send, one by one and including what a merge commit changed itself, then pushes exactly the scanned commit id and no tags. Replacement refs are ignored because a push sends the original objects.
3. What the destination already has is asked from the destination (`git ls-remote`), never read from local tracking refs, which can be stale or describe another server. A commit that is missing locally is fetched without moving a tracking ref (`--refmap=`): several runs share one repository, and git refuses to move a ref that another fetch moved meanwhile.
4. A merge delivery scans the feature branch before it merges. A refused commit inside the local base branch would block every later delivery.
5. A finding, a scan error, a timeout or an unreadable branch refuses the push. The message names file, line, rule and commit, never the value, and a found secret always goes to the closing fixer.
6. Known limits. Not scanned: Git LFS objects that a worker committed itself, a change of a tracked file behind a filter such as Git LFS (only its pointer is read), commits inside submodules, and content that a merge of three or more parents changed itself. Can refuse a clean branch: published secret-like text that origin has only on another branch, that only another remote has, or when origin has several push URLs; renaming an already published file whose name holds a secret; a new file that an encrypting filter would store encrypted; and, on git before 2.35, a merge that changed a binary file.

### 7. Mandatory parent notices are delivery-tracked

1. Completion, pause, failure, needs-owner, and delivery-failure notices are mandatory and bypass the `parentChatNotifications` noise mode. The 24-hour infrastructure timeout is a needs-owner event even with chat notifications disabled. Ordinary progress notices still obey that mode.
2. `sendSystemNotice` remains feature-detected: use the VK system-notice hook when present, otherwise use the stock BB thread-send fallback with a prefixed notice. Its `delivered` result is authoritative for retry behavior.
3. A mandatory notice is attempted immediately and retried once. If it is still undelivered, it is stored in `handoff_notice_outbox` keyed by `(pipeline_id, event_key)`, so a duplicate write for the same live occurrence cannot create duplicate parent messages. If the same lifecycle event genuinely happens again after that row was delivered, the next upsert reopens the row with the new payload, clears `delivered_at`, and restarts its attempt ledger rather than silently dropping the repeated mandatory notice.
4. Every reconciliation sweep, including sweeps for terminal completed/paused/failed runs, snapshots every page of the outbox before any attempt and retries pending rows, so permanently unreachable parents cannot starve later notices. There is no attempt-count cap: retries use growing pauses (one minute, then doubling up to a fifteen-minute maximum) and stop only after the 48-hour horizon; the terminal state is recorded in the row and logged as an error.
5. The outbox DDL is additive and idempotent. It is exported as `HANDOFF_NOTICE_OUTBOX_MIGRATION_STATEMENTS` for append-only module migration composition, and the repository also ensures it lazily because pre-update handoff rows and older test databases must remain loadable without rewriting shipped migration statements. The v1.9 closing, infrastructure-wait, and spawn-recovery columns likewise use conditional additive `ALTER TABLE` guards because SQLite has no `ADD COLUMN IF NOT EXISTS`.

### 8. Infrastructure interruption and spawn-failure liveness

1. BB thread failures whose evidence is purely infrastructure (`host daemon disconnected`, execution host offline/unreachable, or a BB server restart) are classified before the ordinary failure path. They consume no fix or closing round and never fail the run by themselves.
2. The driver feature-detects `bb.sdk.hosts.get/list` for connectivity, uses a successful read-only host process RPC as connectivity evidence when stock BB lacks these methods, and feeds that state plus the current time into the pure planner. While the host is offline no replacement agent is started; the wait is persisted in the pipeline row and bounded at 24 hours with `humanStopReason=infrastructure_offline`. Stage-0 environment/host lookup waits retry on later sweeps without burning a fixer round and use the same 24-hour bound.
3. When connectivity returns, the same logical stage key is restarted once more in the same workspace. The replacement prompt states that the predecessor was cut off by infrastructure and that its partial edits are already in the tree, so the agent continues them instead of reverting or starting over. Repeated host-online infrastructure interruptions are bounded per stage key and then use the ordinary failure path.
4. A `running` pipeline with no running stage record and no active host action is replanned by reconciliation at every stage. The retry uses the same deterministic `threadKey`, so a keyed spawn that actually created the BB thread before throwing reuses that thread rather than creating a second agent. Recovery attempts are bounded to three with growing pauses (five minutes, then fifteen minutes); after that the pipeline ends as `failed` with stored `spawn_recovery_exhausted` evidence and a mandatory parent notice.
5. A disconnect during pause is recorded immediately. While a peer waits for the host, ordinary sibling results cannot advance the group. Owner-only findings still stop it immediately. Expired waits are cleared on stop and on explicit continue. Manual advance is unavailable after an infrastructure timeout because it could deliver unfinished work. Use continue after restoring connectivity.
6. Reconciliation snapshots every page of running pipelines before advancing them. A missing repair row recovers the outstanding wave node and blockers from recorded attempts. Judge retries and recovery architects reuse the reserved round and key.
7. Every spawn intent is journaled in the additive `handoff_pending_spawns` table (`HANDOFF_PENDING_SPAWN_MIGRATION_STATEMENTS`) before `spawnRoleThread` runs and removed once its stage row exists. Owner-only findings and infrastructure interruptions take priority over replay. If the spawn throws or the process dies in between, the next eligible event or reconcile sweep replays the exact intent — same stage key, `threadKey`, title and prompt — before any new planning, instead of re-deriving it from older rows. This keeps plan revisions (`spec_architect:rN`), transient retries (`…:retryN`) and closing fixers from being replaced by a stale round or misread as a failure, and a thread BB already created is reused rather than duplicated. A stage change or stop supersedes pending intents; a failure keeps them for `manual.retry` (§8.12). Intents of a key in an infrastructure wait stay with the wait. Replay failures defer planning on older rows and use the same three bounded attempts as §8.4. Stock BB records an unresolved spawn in plugin KV before the SDK call. On retry it pages through live project threads and checks plugin metadata for the exact key. Lookup failures defer the attempt. A failed restart after an infrastructure wait restores the wait only when the restart never took effect, so a passing Stage-0 rerun is not run again when its follow-up critic spawn fails. Past the interruption limit of §8.3 the failed start belongs to the ordinary transition (transient retry or fixer): no wait is restored, and the journaled intent is what the run owes.
8. Explicit environments never inherit a parent checkout. Connectivity and delivery use the environment binding in preference to stale stored host details. Only runs without an environment may inherit the parent's host. Another connected host is never evidence. When no host id can be resolved and BB exposes no host API, the wait check tries one restart after five minutes; repeated interruptions stay bounded by §8.3.
9. A replacement for an interrupted repair agent receives the items its predecessor was asking about (the closing round's open items, or the wave worker's blockers for a wave-node fixer). Continue after a stop of a repair stage keeps the closing round's origin or the fixer's wave node, so unfinished dependent nodes still start after the new closing fixer passes.
10. A new pipeline is stored as `running` before its managed worktree exists; worktree provisioning and the first plan run inside the pipeline's operation queue, so a concurrent reconcile sweep cannot start the first agent in the source checkout.
11. Synthetic host rows for Stage-0 and content AI detection are part of the same liveness contract: a row left `running` by a server restart is rerun rather than abandoned, and an infrastructure retry reopens the existing logical row instead of violating the stage-key uniqueness invariant.
12. One gate stands between every entry point and the planner (`planOwedWork`; its doc comment lists the entry points). It checks the run status, the current stage, the stored infrastructure wait and the stored spawn intent before anything is planned from stage records. A stored wait is served only by the wait check; a stored intent is replayed first, and nothing is planned while the replay is deferred. An infrastructure interruption records its own wait or replacement directly; past the limit of §8.3 it leaves the stage only after stored intents of other agents have started, and not while another agent of the stage waits for the host.
13. The additive `failed_stage` column records the stage a run stopped at. `manual.retry` of a run that still holds an intent or wait for that stage returns to it with a fresh attempt budget and wait clock and serves the stored work. Without either, retry plans from the stage records; with no records at all it starts the recorded stage. Rows stored before the column existed have it empty and lost their intents when they failed: retry keeps planning them from their records, or starts the route's first stage when there are none.

## Consequences

- An active worker may run beyond 25 minutes without being duplicated; a truly silent thread is stopped only after a much longer creation-age fallback when no activity signal exists.
- Yellow/red verdicts no longer mean “wait for the owner” by default. Small verified leftovers become bounded closing work, while genuine owner-only decisions remain explicit and structured.
- Git delivery and post-delivery verification can recover from conflicts, rejected pushes, hooks, checks, and ordinary verification failures without losing the autonomy ledger or post-run settlement hooks. Those hooks still run exactly once only when the pipeline truly reaches a terminal `completed`/`failed` status.
- Operators can restart an old stopped run deliberately, but automation cannot restart it accidentally after an upgrade.
- Parent threads receive mandatory lifecycle evidence even in `errors-and-human` or quieter modes. Delivery is eventually abandoned with a visible error after the 48-hour outbox horizon rather than retried forever.
- A host reboot, BB server restart, missing stage row, or one-off spawn failure no longer strands a run in `running`; it is either restarted with evidence-preserving context or ended with a stored bounded-recovery reason.
- The change does not alter the delivery target policy: `open-pr` remains the default, automatic merge/release/deploy stays out of scope, and stock BB `0.52.0` remains supported through runtime feature detection.
