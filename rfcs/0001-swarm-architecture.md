# RFC-0001: pi-troop Core Swarm Architecture (Contract-First DAG + Blackboard + Verify Queue)

Table of Contents:

<!-- TOC start -->

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
  - [Architecture Overview](#architecture-overview)
  - [State Machines & Crash Recovery](#state-machines--crash-recovery)
  - [State Store & Data Model](#state-store--data-model)
  - [Scouting, Contract Schema & Worker Context Construction](#scouting-contract-schema--worker-context-construction)
  - [Worktree Ownership & Git Layout](#worktree-ownership--git-layout)
  - [File Ownership & Path Leasing](#file-ownership--path-leasing)
  - [Controller-Mediated Blackboard, Proposals & Contract Amendments](#controller-mediated-blackboard-proposals--contract-amendments)
  - [Serialized Merge & Verification Queue](#serialized-merge--verification-queue)
  - [RunnerAdapter, Role Capabilities & pi-subagents Integration](#runneradapter-role-capabilities--pi-subagents-integration)
  - [Budgets, Circuit Breakers & Escalation](#budgets-circuit-breakers--escalation)
- [Impact Analysis](#impact-analysis)
- [Operations](#operations)
- [Testing](#testing)
- [Rollout](#rollout)
- [Alternatives](#alternatives)
- [Open Questions](#open-questions)
- [References](#references)
- [Updates](#updates)

<!-- TOC end -->

Status: Draft

Authors:

* [shettyh](https://github.com/shettyh)

## Summary

This RFC defines the v0 architecture for `pi-troop`, a Pi extension for orchestrating multi-agent coding swarms on large implementation splits, cross-cutting refactors, and structured verification. Rather than using unstructured peer-to-peer chat or a purely static planner, `pi-troop` combines three complementary mechanisms: an upfront **contract freeze** over a task **DAG**, a single-writer transactional **SQLite WAL blackboard** (accessed by workers through an authenticated parent controller bridge) for runtime discoveries and gated task proposals, and a **serialized merge and verification queue** guarded by split per-merge/final deterministic checks plus a fresh-context adversarial validator inside a dedicated clean verification worktree. `pi-troop` owns Git worktree lifecycles directly via `WorktreeManager`, while session execution is decoupled behind a pure `RunnerAdapter` interface backed initially by `pi-subagents`.

## Motivation

Large implementations and codebase-wide refactors hit two opposite failure modes today:

1. **Single-agent saturation:** One coding session scanning dozens of files, applying edits, debugging failures, and verifying everything accumulates 50k–150k tokens of noisy context. Recall degrades, edits slow down sequentially, and the same session that rationalized a shortcut is also the one reviewing it.
2. **Unstructured multi-agent chaos:** Naively spawning parallel agents without shared contracts or merge gates leads to divergent abstractions, overlapping file edits, semantic merge conflicts, hallucination reinforcement across peer chat, and 5–10x token burn for worse outcomes than a single agent.

Recent multi-agent engineering research and production findings point to a narrower sweet spot: isolate worker context windows, lock shared interfaces before fanning out, coordinate through durable shared artifacts rather than chat, and let deterministic checks + fresh-context verifiers gate integration.

`pi-subagents` already provides robust low-level execution primitives (in-process structured delegation, detached child runners, runtime agent registration, capability ceilings, and FleetView observability), but intentionally leaves task graphs, multi-step worktree retention, shared transactional state, file leasing, and merge/verification policy out of scope. `pi-troop` owns that coordination plane.

## Goals

- Enable reliable parallel execution of **3–12 concurrent coding workers** on large feature splits and refactors without overlapping file corruption or user-checkout interference.
- Prevent architectural drift across parallel workers via an explicit **contract freeze** (`contracts.md` + frozen verification commands) before execution starts.
- Allow safe mid-flight adaptation when workers uncover hidden call sites or constraints, using a controller-mediated **blackboard** with provisional/committed visibility, DAG-splicing task proposals (`blocks`), and human-gated contract amendments.
- Guarantee that every integrated change passes **strict path-scope checks**, **split deterministic verification** (fast per-merge checks plus full final verification), and **fresh-context adversarial review** before advancing the integration ref.
- Persist all swarm state transactionally on disk (`node:sqlite` WAL + Git refs) so runs are inspectable, auditable, and deterministically resumable after crashes or `/reload`.
- Decouple orchestration and Git mechanics from session spawning via a pure `RunnerAdapter` seam, defaulting in v0 to zero-wake `pi-subagents/delegation` while supporting detached RPC execution.

## Non-Goals

- Supporting 100+ ephemeral micro-agents or sub-second evolutionary loops in v0.
- Unstructured peer-to-peer agent chat rooms or LLM majority-voting consensus.
- Best-of-N parallel candidate retries for a single task in v0 (deferred to preserve the 1:1 `TaskNode -> activeRunId / worktreeBranch` ownership invariant and avoid linear token multiplication).
- Distributed multi-machine execution, remote container scheduling, or OS-level security sandboxing (e.g., Seatbelt/Bubblewrap) against hostile prompt injection in v0 (deferred to post-v0 hardening; see [Threat Model & Trust Boundaries](#threat-model--trust-boundaries)).
- Running multiple concurrent active swarm runs inside the same repository/Pi session in v0 (v0 enforces one active non-terminal run per repo/session).
- Replacing `pi-subagents` as a general-purpose subagent runner.
- Automatic pushing to remote branches or bypassing human review on the final integration branch.

## Design

### Architecture Overview

```text
+-----------------------------------------------------------------------------+
| Parent Pi Session (pi-troop extension; disabled when PI_SUBAGENT_CHILD="1") |
|                                                                             |
|  /troop commands & TUI       Troop Controller (Single-Writer State Machine) |
|         |                      |           |            |             |     |
|         v                      v           v            v             v     |
|  FleetView external-runs  SQLite Store  Controller   Merge/Verify  Budget & |
|  + /troop status widget  (sole writer)  IPC Bridge      Queue     Reconciler|
|                                |           ^            |                   |
|                                |           |    DAG & Lease Scheduler       |
|                                |           |      |            |            |
|                                |           |      v            v            |
|                                |           | RunnerAdapter WorktreeManager  |
+--------------------------------+-----------+------+------------+------------+
                                 |           |      |            |
                parent-only WAL  |   troop_* |      | delegation | git worktree
               (no child writes) | (in-proc /| UDS) | / opt RPC  | merge --squash
                                 v           |      v            v
+----------------------------------+         |  +-------------------------------+
| On-Disk Run Store                |         |  | pi-troop Managed Worktrees    |
| <repoRoot>/.pi/troop/<runId>/    |         |  | (persistent cache dir;        |
|  - state.sqlite (node:sqlite WAL)|         |  |  ctx.cwd untouched)           |
|  - contracts.md (frozen, v1..vN) |         +--|  worker wt: .../tasks/t1..N   |
|  - events.jsonl (audit stream)   |            |  verify wt: detached HEAD     |
| (excluded via .git/info/exclude) |            |  scout wt:  temp baseCommit   |
+----------------------------------+            | ref: troop/<runId>/integration|
                                                +-------------------------------+
```

Key architectural boundaries:

1. **Strictly single-writer controller:** The parent controller is the **sole process and sole `DatabaseSync` connection** reading/writing `state.sqlite`, and the sole writer to DAG scheduling state, lease transitions, and Git refs. Workers never open `state.sqlite` directly; they only edit files inside their assigned worktree and invoke `troop_*` tools routed through the parent controller (an in-process controller bridge for default `delegation` mode; an authenticated local Unix domain socket for opt-in `rpc_detached`).
2. **User checkout isolation & clean scouting parity:** `refs/heads/troop/<runId>/integration` is maintained as an **unchecked-out branch ref** and never checked out in `ctx.cwd`. Scouting (`troop-scout`), worker execution, candidate merges, deterministic checks, and verifier passes all execute inside external `pi-troop`-managed worktrees under a persistent cache directory, so the user's active working tree (even if dirty) is never touched and `troop-scout` always inspects the exact `baseCommit` (or current integration tip during `/troop amend` and `/troop diagnose`) that workers branch from.
3. **One active run per repo/session (v0):** At most one non-terminal `SwarmRun` may be active per repository/Pi session at a time; starting a new `/troop plan` or `/troop run` while a run is active fails cleanly with pointers to `/troop status`, `/troop resume`, or `/troop abort`. Historical terminal runs remain archived under `.pi/troop/<runId>/` until `/troop clean`.
4. **Child extension guard:** Because detached `pi-subagents` runners load ambient package extensions declared in `package.json`, `pi-troop`'s root `extensions/index.ts` exits immediately when `process.env.PI_SUBAGENT_CHILD === "1"`. Workers instead receive only a dedicated child tool extension (`extensions/troop-worker-tools.ts`) registered via `subagentOnlyExtensions`.
5. **v0 trust model (guardrails, not OS sandbox):** Because `troop-worker` runs unsandboxed `bash` as the same OS user sharing `<git-common-dir>`, v0 boundaries (`ownedPaths`, `protectedPaths`, frozen commands, `troopBinding`) are **reliability and safety guardrails against LLM drift and mistakes**, not OS-level containment against hostile prompt injection (see [Threat Model & Trust Boundaries](#threat-model--trust-boundaries)).

### State Machines & Crash Recovery

Run state and per-task state are modeled as orthogonal state machines so partial-DAG failures, pauses, and merge-queue retries never conflate run-level and node-level transitions.

#### Run State Machine (`RunStatus`)

```text
  scouting ◄──► contract_review (re-scout / $EDITOR edit; human freezes
      │                │         contracts.md, verify commands & DAG)
      │                ▼
      │             running ◄──────────────────────────────────────────┐
      │            /   │   \                                           │
      │ (all tasks/    │    \ (user / budget_exceeded / spawn_ceiling /│ (/troop resume)
      │ integrated)    │     \ task_failed / proposal_review /         │
      │     ▼          │      \ contract_amendment / verifier_error /  │
      │ verifying_final│       \ verifier_escalation / recovered)      │
      │   │        │   │        ▼                                      │
      │ (pass)  (fail) │      paused ──────────────────────────────────┘
      │   ▼        └───┼─────►  │    (fail = final_verify_failed)
      │ completed      │        ▼ (/troop fail)
      │ (/troop diff,  │      failed
      │  /troop apply) │
      └────────────────┴──► aborted (reachable from any non-terminal state via /troop abort)
```

1. **Scouting & Contract Freeze (`scouting` <-> `contract_review` -> `running`):**
   - A read-only `troop-scout` runs inside a **temporary detached worktree checked out at `baseCommit`** (never directly in dirty `ctx.cwd`), guaranteeing 100% parity between what `troop-scout` inspects and the `baseCommit` workers branch from. It returns a structured draft containing `contracts.md` (frozen interfaces, types, invariants, naming conventions), `swarmRecommendation` (flagging when a goal has too little parallelism to justify swarm overhead), suggested verification/setup/cache-preservation settings, and the initial `TaskNode[]` DAG (`dependsOn`, `ownedPaths`, `acceptanceCriteria`, and optional task-scoped `verifyCommands` / `skipPerMergeVerify` / `skipVerifier`). The temporary scout worktree is pruned immediately once scouting finishes.
   - At `contract_review`, if `swarmRecommendation.recommended === false`, `pi-troop` prominently surfaces the rationale and offers a clean single-agent exit (while allowing operator override). The human can inspect and edit `contracts.md` or the DAG directly in `$EDITOR`, or trigger a `contract_review -> scouting` revision pass with feedback before explicitly approving `contracts.md`, `RunConfig.perMergeVerifyCommands` / `finalVerifyCommands` / `worktreeSetupCommand` / `preserveVerifyCachePaths`, any initial `TaskNode.verifyCommands` / `skipPerMergeVerify` / `skipVerifier`, and any `protectedPaths` overrides.
   - Upon approval, `pi-troop` registers `.pi/troop/` in `<git-common-dir>/info/exclude`, pins frozen commands + `preserveVerifyCachePaths` + initial per-task verify/verifier flags + `protectedPaths` + `contractSha256` + `expectedIntegrationSha` (`= baseCommit`) in parent memory and `state.sqlite`, creates `refs/heads/troop/<runId>/integration` at `baseCommit`, records `contractVersion = 1` + `contractSha256`, initializes the dedicated verification worktree (`<verifyWt>`), starts the controller bridge (and authenticated Unix socket if `rpc_detached`), and transitions to `running`.
2. **Execution & Drain-Safe Pausing (`running` <-> `paused`):**
   - The scheduler dispatches eligible `ready` tasks up to `maxConcurrency` active `running` workers (subject to merge-eligible `maxQueuedForMerge` backpressure, active proposal holds, and `ownedPaths` leases) and processes merge-eligible `queued_for_merge` tasks (those whose `dependsOn` are all `integrated` or skipped with `--unblock-dependents`) serially on the dedicated merge lane (`troop-verifier` runs on the merge lane and never waits for a worker `maxConcurrency` slot). Pending `ProposedTask`s awaiting human arbitration hold only their spliceable `blocks` targets and emit a TUI alert for live `/troop proposals` review while unrelated independent branches continue executing, parking the run in `paused` (`pauseReason: "proposal_review"`) once no unblocked work remains (or before `verifying_final`).
   - On a pause trigger (`pauseReason`), the controller stops dispatching new worker attempts and paid `troop-verifier` spawns while allowing already-`running` workers to drain cleanly into `queued_for_merge` (unless `/troop pause --stop-active` or `/troop abort` is requested). While `paused`, operators can inspect via `/troop status` / `/troop diff`, inject tasks via `/troop add-task [--before <taskId>]` (or `/troop diagnose` on `final_verify_failed` / `verifier_escalation`), retry failed or paused `queued_for_merge` nodes via `/troop retry <taskId>`, skip via `/troop skip`, arbitrate `/troop proposals`, or run `/troop amend` before `/troop resume` (supplying `--max-budget <usd>` / `--max-spawns <n>` to raise limits when paused on `budget_exceeded` or `spawn_ceiling`).
3. **Final Verification & Landing (`verifying_final` -> `completed` | `paused`):**
   - Once every non-`skipped` task is `integrated` and no pending proposals remain, `pi-troop` resets `<verifyWt>` clean to `refs/heads/troop/<runId>/integration` (`git clean -fdx` excluding clean preserved `node_modules` and approved ignored `preserveVerifyCachePaths`), restores `syntheticPaths` / runs `worktreeSetupCommand` as required, and executes the full `RunConfig.finalVerifyCommands` suite in `<verifyWtCommandCwd>`.
   - On pass, the run transitions to `completed` and reports diff stats plus landing options (`/troop diff` to inspect and `/troop apply` to explicitly land `refs/heads/troop/<runId>/integration` via merge/cherry-pick/branch-checkout—or creating an unchecked-out review branch ref if `ctx.cwd` is dirty; never auto-pushing to remotes). On failure, it transitions to `paused` (`pauseReason: "final_verify_failed"`) with full diagnostic output so the user can either run `/troop diagnose` (invoking a single read-only `troop-scout` pass in a temporary detached worktree at `refs/heads/troop/<runId>/integration` with the failing output to draft remediation `TaskNode`s for explicit human approval) or inject a task manually via `/troop add-task`, then `/troop resume`.

#### Task State Machine (`TaskStatus`)

```text
             (deps satisfied &                  (slot + backpressure OK
              no proposal hold)                  + lease acquired)
   pending ◄──────────────────► ready ────────────────────────────────► running
     │ ▲     (blocks splice       │ ▲                                    │   │
     │ │      demotion)           │ │ (retry bounce:                     │   │ (worker exited
     │ │ (upstream retried        │ │  failedAttempts <= maxRetries      │   │  normally)
     │ │  or unblocked)           │ │  with lease KEPT; OR               │   ▼
     ▼ │                          │ │  interrupted / contract_blocked)   │ queued_for_merge
   blocked                        │ └──────────────┬─────────────────────┤   │      │
  (upstream                       │                │ (stale v1 ->        │   │      │ (head of
   failed/blocked                 │                │  contract_blocked)  │   │      │  FIFO lane)
   or skipped w/o                 │                ├─────────────────────┼───┘      ▼
   unblock flag)                  │                │                     │      verifying
                                  │                └─────────────────────┼──────┘ │  │  │
                                  ▼                                      ▼        │  │  │ (crash pre-CAS,
                               skipped                                failed ◄────┘  │  │  verifier_error,
                        (explicit /troop skip                    (retries /          │  │  escalation, or
                         from pending/ready/                     interrupts          │  │  pre-verifier pause)
                         blocked/failed/                         exhausted;          │  └──► queued_for_merge
                         paused queued_for_merge;                lease freed)        ▼ (CAS update-ref OK)
                         releases lease if held)                     │           integrated
                                                    (/troop retry) ──┘          (lease freed, wt pruned,
                                                    ──► ready                   provisional -> committed)
```

Task transition invariants:

- **Retry accounting:** Let `failedAttempts` be the count of recorded `TaskAttempt`s for the task (with `attempt > (task.retryResetAttempt ?? 0)`) whose `outcome` is in `{"scope_violation", "rebase_conflict", "verify_cmd_failed", "verifier_rejected", "worker_error"}`. Both `"interrupted"` (separately bounded by `config.maxInterruptionsPerTask`, default `3`, also counted since `retryResetAttempt ?? 0`; exceeding it transitions the task to `failed` with `leaseHeld = false`) and `"contract_blocked"` do **not** consume `maxRetriesPerTask`. After recording a failed attempt, if `failedAttempts <= config.maxRetriesPerTask`, the task returns to `ready` (`leaseHeld = true`); if `failedAttempts > config.maxRetriesPerTask`, it transitions to `failed` (`leaseHeld = false`), preserving its worktree, branch, and logs for `/troop diff` inspection.
- **`failed` vs. `blocked` vs. `skipped` & `/troop retry`:** `"failed"` applies strictly to tasks that exhausted their own retries or interruption cap (or were explicitly failed). `"blocked"` is a derived state automatically recomputed in SQLite for tasks that have at least one transitive `dependsOn` in `failed | blocked` (or `skipped` without `--unblock-dependents`). Manual `/troop skip <taskId>` (allowed on `pending | ready | blocked | failed`, and on `queued_for_merge` while the run is `paused`) defaults to blocking downstream dependents unless `--unblock-dependents` (`unblockDependentsOnSkip = true`) is passed explicitly, releasing `leaseHeld` and discarding any attempt provisional entries/proposals if held. Manual `/troop retry <taskId>` (allowed on `failed`, and on `queued_for_merge` while the run is `paused`) sets `retryResetAttempt` to the task's latest attempt number (preserving immutable `attempts[]` audit history while granting fresh retry/interruption budgets), runs the unified clean `<workerWt>` rollback (aborting any lingering merge/rebase/cherry-pick state and stripping `syntheticPaths`) to current `refs/heads/troop/<runId>/integration` (updating `attemptBaseSha`) whenever `(task.activeContractVersion ?? 0) < run.contractVersion`, the last attempt was `rebase_conflict`, or `attemptBaseSha` diverged from a conflicting integration—and otherwise to `attemptBaseSha` (with any `scope_violation`/`rebase_conflict` commit already pinned at `refs/troop/<runId>/attempts/<taskId>/<n>`)—transitions the task back to `ready`, and automatically recomputes affected downstream `blocked -> pending` transitions.

#### Crash, Shutdown & `/reload` Reconciliation

On extension startup or `/reload`, `pi-troop` reconciles SQLite state against Git refs and live runner state before dispatching anything:

1. **Subscribe & restore controller bridge before probing:** `PiSubagentsAdapter` attaches its `pi.events` listeners **before** querying `RunnerAdapter.status()` so completion events arriving mid-reconciliation are never dropped. If `workerExecutionMode === "rpc_detached"`, the parent immediately unlinks any stale socket file at the run's deterministic `<shortHash>.sock` path, re-binds its authenticated Unix domain socket, and reloads pre-spawn persisted active-attempt bearer tokens from `state.sqlite` so surviving detached workers reconnect cleanly.
2. **Split-brain `verifying` recovery (`candidateCommitSha`):** For any task in `verifying`:
   - If `candidateCommitSha` is recorded and `git merge-base --is-ancestor <candidateCommitSha> refs/heads/troop/<runId>/integration` holds, the CAS ref update succeeded before the crash: in one SQLite `BEGIN IMMEDIATE` transaction, record the winning `TaskAttempt` (`outcome: "integrated"`, `verifiedIntegrationSha`), update `SwarmRun.expectedIntegrationSha` to `refs/heads/troop/<runId>/integration`, finalize the task to `integrated` (recording `integratedContractVersion`), flip its attempt's `"provisional"` blackboard entries to `"committed"`, unlock newly ready dependents, run proposal hold/arbitration atomically, and release `leaseHeld`; then prune `<workerWt>` and any temporary `refs/troop/<runId>/attempts/<taskId>/*` refs.
   - Otherwise, hard-reset and clean `<verifyWt>` to `refs/heads/troop/<runId>/integration` (`git clean -fdx` excluding clean preserved `node_modules` and approved ignored `preserveVerifyCachePaths`), clear `candidateCommitSha`, and return the task to `queued_for_merge` without adding a failed attempt.
3. **Lost spawn & `running` worker reconciliation:**
   - If `pendingSpawnRequestId` is set without an `activeRunId` (crash mid-RPC spawn), probe `RunnerAdapter.status("rpc-spawn-<pendingSpawnRequestId>")` to recover `activeRunId` if launched; never blindly double-dispatch while runner status is live or ambiguous.
   - For each `running` task, query `RunnerAdapter.status(activeRunId)`. Live detached runs (`queued | running`) re-attach; already-`completed` runs move to `queued_for_merge` (placing proposal holds on any named `blocks` targets). Dead/aborted runs (including in-process `delegation` runs interrupted by `/reload`) record `TaskAttempt` with `outcome: "interrupted"`, revoke the attempt's bridge token, and flip that attempt's `"provisional"` blackboard entries and pending proposals to `"discarded"` (releasing any proposal holds). If recorded `"interrupted"` attempts since `retryResetAttempt ?? 0` exceed `config.maxInterruptionsPerTask` (default `3`), transition the task to `failed` (`leaseHeld = false`), retaining its branch/worktree diagnostics; otherwise run the unified clean `<workerWt>` rollback back to `attemptBaseSha` (aborting any lingering merge/rebase/cherry-pick state, stripping `syntheticPaths`, `git checkout -f -B troop/<runId>/tasks/<taskId> <attemptBaseSha> && git clean -fdx`, handling detached `HEAD`, switched branches, partial edits/commits, and mutated ignored caches), and return to `ready` (`leaseHeld = true`). `syntheticPaths` and `worktreeSetupCommand` are restored by `WorktreeManager` before dispatching the replacement attempt.
4. **Hygiene, integrity pin & state-specific cold-start recovery:** Re-ensure `.pi/troop/` is listed in `<git-common-dir>/info/exclude`, prune any orphan scout worktree (`.../scout`), worktrees for `integrated` tasks, and orphan `refs/troop/<runId>/attempts/<taskId>/*` refs for `integrated` tasks; for post-freeze runs, re-pin frozen commands + `preserveVerifyCachePaths` + initial per-task verify/verifier flags + `protectedPaths` + `contractSha256` + `SwarmRun.expectedIntegrationSha` in parent memory (verifying `contracts.md` SHA-256 and `refs/heads/troop/<runId>/integration` against `state.sqlite` and failing closed if tampered). Cold-start status transitions are strictly state-specific:
   - `running | verifying_final` -> transition to `paused` (`pauseReason: "recovered"`) awaiting `/troop resume`.
   - `paused` -> remain `paused`, **preserving** the existing `pauseReason` (`proposal_review`, `contract_amendment`, `verifier_escalation`, `final_verify_failed`, `budget_exceeded`, `spawn_ceiling`, `task_failed`, `verifier_error`, or `user`).
   - `contract_review` -> remain in `contract_review` awaiting human approval.
   - `scouting` -> revert to `contract_review` if a prior `ScoutDraft` exists, otherwise mark `aborted` cleanly (since the ephemeral `<scoutWt>` and in-flight scout delegation were terminated).
5. **Graceful `session_shutdown`:** Only the parent extension owns `state.sqlite` and the controller IPC bridge; on `session_shutdown`, the parent closes its `DatabaseSync` handle, closes and unlinks any active IPC server socket, aborts in-flight `pi.exec` verification commands via `AbortController`, and disposes runtime agent and `external-runs` registrations. Child `troop-worker-tools.ts` opens no `DatabaseSync` handle—it only closes any transient IPC client socket on `session_shutdown` and **never** calls `process.exit()` because `pi-subagents` reuses one background runner process across multiple child sessions (`PI_SUBAGENT_RUNNER_PID === String(process.pid)`) and shares the parent process for foreground `delegation` children.

### State Store & Data Model

**On-disk storage architecture (`<repoRoot>/.pi/troop/<runId>/`):**

- **`state.sqlite` (`node:sqlite` `DatabaseSync`, parent-controller exclusive):** Authoritative transactional store for run metadata, DAG nodes, attempts, path leases, active bridge tokens, blackboard entries, and task proposals. Opened exclusively by the parent controller with:
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  ```
  Keeping `state.sqlite` strictly single-writer inside the parent controller gives zero-dependency ACID multi-row transactions (`BEGIN IMMEDIATE ... COMMIT`), crash-safe WAL durability, and clean read-only CLI inspection—while eliminating cross-process `SQLITE_BUSY` contention and preventing synchronous `DatabaseSync` `busy_timeout` waits from ever freezing the Node.js / Pi TUI event loop.
- **`contracts.md`:** Human-readable frozen contract file, versioned via `contractVersion` and attested by `contractSha256` in `state.sqlite` and pinned in parent memory.
- **`events.jsonl`:** Append-only structured audit log of state transitions, lease acquisitions/releases, verification outputs, and verifier verdicts.

```typescript
export type RunStatus =
  | "scouting"
  | "contract_review"
  | "running"
  | "verifying_final"
  | "paused"
  | "completed"
  | "failed"
  | "aborted";

export type PauseReason =
  | "user"
  | "budget_exceeded"
  | "spawn_ceiling"
  | "task_failed"
  | "proposal_review"
  | "contract_amendment"
  | "verifier_error"
  | "verifier_escalation"
  | "final_verify_failed"
  | "recovered";

export type TaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "queued_for_merge"
  | "verifying"
  | "integrated"
  | "failed"
  | "blocked"
  | "skipped";

export interface SwarmRun {
  schemaVersion: 1;
  id: string;                     // matches /^[a-z0-9][a-z0-9_-]*$/
  goal: string;
  baseCommit: string;
  integrationBranch: string;      // "troop/<runId>/integration"
  expectedIntegrationSha: string; // initialized to baseCommit; updated atomically in Step 5 SQLite tx
  contractVersion: number;        // starts at 1 upon contract_review approval
  contractSha256: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  createdAt: string;
  updatedAt: string;
  config: RunConfig;
  budget: BudgetState;
}

export interface RoleModelOverride {
  model?: string;
  thinking?: string;
}

export interface RunConfig {
  maxConcurrency: number;         // default: 4 (caps active running workers; verifier runs on separate merge lane)
  maxQueuedForMerge?: number;     // default: maxConcurrency (backpressure cap on queued_for_merge depth)
  maxRetriesPerTask: number;      // default: 2 (1 initial + 2 retries = 3 max attempts)
  maxInterruptionsPerTask: number;// default: 3 (caps non-retry-consuming crash/reload interruptions)
  maxVerifierRetries: number;     // default: 1 (bounded retry on malformed/out-of-scope VerifierVerdict)
  scoutToolBudget: { soft: number; hard: number };    // default: { soft: 25, hard: 40 } (caps scout read/search tool calls)
  verifierToolBudget: { soft: number; hard: number }; // default: { soft: 12, hard: 20 } (caps verifier read/search tool calls on serialized merge lane)
  maxTotalSpawns: number;         // default: 32
  stallTimeoutMs: number;         // default: 300_000 (5 min)
  maxBudgetUsd?: number;          // optional hard stop
  perMergeVerifyCommands: string[]; // frozen at contract_review; fast/incremental Step 3 checks
  finalVerifyCommands: string[];    // frozen at contract_review; full suite at verifying_final
  worktreeSetupCommand?: string;    // optional setup hook frozen at contract_review
  preserveVerifyCachePaths?: string[]; // frozen at contract_review; .gitignore'd build/env caches (e.g. "target", ".venv", ".turbo") preserved across <verifyWt> cleans
  worktreeNodeModulesMode: "auto" | "setup_command" | "cow_clone" | "symlink"; // default: "auto"
  requireFreshVerifier: boolean;    // default: true
  scopePolicy: "strict";            // v0 hard-rejects out-of-scope edits pre-merge
  protectedPaths: string[];         // default: [".pi/**", ".git/**", ".github/**", ".githooks/**", ".husky/**", ".gitignore", ".gitmodules", ".gitattributes"]
  proposalPolicy: "human_gate" | "auto_admit"; // default: "human_gate"
  maxProposedTasksPerRun: number;   // default: 8
  maxProposalDepth: number;         // default: 2
  onTaskFailure: "continue_independent" | "pause_immediately"; // default: "continue_independent"
  workerExecutionMode: "delegation" | "rpc_detached";          // default: "delegation"
  roleModels?: Partial<Record<"troop-scout" | "troop-worker" | "troop-verifier", RoleModelOverride>>;
}

export type AttemptOutcome =
  | "scope_violation"
  | "rebase_conflict"
  | "verify_cmd_failed"
  | "verifier_rejected"
  | "worker_error"
  | "interrupted"
  | "contract_blocked"
  | "integrated";

export interface TaskAttempt {
  attempt: number;                // 1-based monotonic counter
  runId?: string;                 // RunnerAdapter child runId
  contractVersion: number;        // SwarmRun.contractVersion active when dispatched
  baseIntegrationSha: string;     // integration tip when dispatched
  attemptBaseSha: string;         // task branch tip before this attempt (used for rollback & scope_violation pre-restoration)
  verifiedIntegrationSha?: string;// integration tip evaluated during Step 0–4 bounce or Step 5 integration
  workerHeadSha?: string;
  outcome: AttemptOutcome;
  summary: string;                // bounded diagnostic / conflict / verdict summary
  verdict?: VerifierVerdict;
  startedAt: string;
  endedAt: string;
}

export interface TaskNode {
  id: string;                     // matches /^[a-z0-9][a-z0-9_-]*$/ (e.g. "t1", "t2")
  title: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];           // restricted canonical path/prefix patterns
  acceptanceCriteria: string[];
  verifyCommands?: string[];      // allowed ONLY on initial contract_review tasks
  skipPerMergeVerify?: boolean;   // default: false; allowed ONLY on initial contract_review tasks
  skipVerifier?: boolean;         // default: false; allowed ONLY on initial contract_review tasks (narrow mechanical/test-only tasks)
  proposalDepth: number;          // 0 for initial tasks; parent + 1 for proposals
  leaseHeld: boolean;             // true from first dispatch until terminal status (or clean contract_blocked rollback)
  unblockDependentsOnSkip?: boolean;
  status: TaskStatus;
  activeContractVersion?: number;     // contractVersion stamped at dispatch for in-flight/queued verification
  integratedContractVersion?: number; // contractVersion under which this task integrated
  retryResetAttempt?: number;         // last attempt number before manual /troop retry budget reset
  attempts: TaskAttempt[];
  pendingSpawnRequestId?: string;
  activeRunId?: string;
  attemptBaseSha?: string;        // branch tip before current attempt for clean rollback/no-op check
  worktreePath?: string;
  worktreeBranch?: string;        // "troop/<runId>/tasks/<taskId>"
  candidateCommitSha?: string;    // persisted pre-CAS for crash recovery
}

export interface BlackboardEntry {
  id: string;
  taskId: string;                 // "controller" or controller-bound worker taskId
  attempt?: number;               // set on all worker-authored entries
  status: "provisional" | "committed" | "discarded";
  kind: "discovery" | "decision" | "warning" | "interface_note" | "contract_blocker";
  summary: string;                // <= 2048 chars; max 32 entries per attempt
  paths?: string[];
  createdAt: string;
}

export interface ProposedTask {
  id: string;
  proposedByTaskId: string;
  proposedByAttempt: number;
  title: string;
  description: string;
  dependsOn: string[];
  blocks?: string[];              // pending/unleased-ready tasks this must precede
  ownedPaths: string[];
  acceptanceCriteria: string[];   // required; verifyCommands, skipPerMergeVerify, and skipVerifier forbidden on proposals
  rationale: string;
  status: "pending" | "approved" | "rejected" | "discarded";
  rejectionReason?: string;
}

export type VerifierBlockerCategory =
  | "contract_violation"
  | "acceptance_criteria_unmet"
  | "correctness_bug"
  | "security_or_regression";

export interface VerifierBlocker {
  category: VerifierBlockerCategory;
  path: string;                   // must match task.ownedPaths
  line?: number;
  description: string;
  requiredFix: string;
}

export interface VerifierEscalation {
  kind: "contract_gap" | "upstream_bug";
  summary: string;
  affectedPaths?: string[];
  upstreamTaskId?: string;
}

export interface VerifierVerdict {
  pass: boolean;
  blockers: VerifierBlocker[];    // required non-empty when pass === false and escalation is absent; must be empty when pass === true; every path matches task.ownedPaths
  escalation?: VerifierEscalation;// forbidden when pass === true; when pass === false, takes precedence over blockers (prompt instructs keeping mutually exclusive)
  nonBlockingNotes: string[];     // style or downstream notes; never block merge
}

export interface BudgetState {
  spawnsUsed: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}
```

### Scouting, Contract Schema & Worker Context Construction

The coordination plane only pays off when `troop-scout` produces crisp contracts and workers start with focused, self-verifiable prompts:

#### `ScoutDraft` Structured Output & Bounded Scouting

`troop-scout` returns a structured JSON payload (`outputSchema`) validated before entering `contract_review`:

```typescript
export interface ScoutTaskDraft {
  id: string;                     // /^[a-z0-9][a-z0-9_-]*$/
  title: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];           // canonical repo-root-relative restricted grammar
  acceptanceCriteria: string[];   // concrete observable assertions
  verifyCommands?: string[];      // optional task-scoped fast checks
  skipPerMergeVerify?: boolean;   // only when downstream tasks repair intentional cross-module breakage
  skipVerifier?: boolean;         // optional; only for narrow mechanical/test-only tasks fully attested by deterministic checks
}

export interface ScoutDraft {
  swarmRecommendation: {
    recommended: boolean;         // false when <= 2 tightly coupled tasks or swarm overhead exceeds parallelism gain
    rationale: string;
  };
  contractsMarkdown: string;      // target <= 16 KB; exact interfaces & invariants
  tasks: ScoutTaskDraft[];
  suggestedPerMergeVerifyCommands: string[];
  suggestedFinalVerifyCommands: string[];
  suggestedWorktreeSetupCommand?: string;
  suggestedPreserveVerifyCachePaths?: string[]; // e.g. ["target"], [".venv"], [".turbo"]
  assumptions: string[];
  risks: string[];
}
```

To prevent a single read-only `troop-scout` session from hitting the same 50k–150k context saturation it exists to eliminate:

- **Two-pass bounded exploration:** The scout prompt enforces a two-pass workflow bounded by `RunConfig.scoutToolBudget` (default `{ soft: 25, hard: 40 }`, passed through `SpawnRequest.toolBudget` with `block: ["read", "grep", "find", "ls"]` so `pi-subagents/delegation` nudges at `soft` and blocks further read/search tool calls at `hard` while keeping `structured_output` unblocked to return `ScoutDraft` cleanly): (1) map repo structure, package/config manifests, test scripts, and top-level type/interface files first; (2) perform targeted `grep`/`read` passes only on modules directly touched by the goal rather than reading full implementations.
- **Required `contracts.md` structure (target `<= 16 KB`):** (1) Goal & Non-Goals, (2) Shared Types, Signatures & Wire Formats (concrete code blocks, not prose), (3) Cross-Module Invariants & Error Semantics, (4) File Layout, Ownership & Wiring Boundaries, and (5) Verification & Compatibility Constraints.
- **Decomposition guardrails & Wave-0 compiler-verified contracts:** Scout prompts explicitly instruct: (a) setting `swarmRecommendation.recommended = false` when a goal decomposes into `<= 2` tightly coupled tasks where single-agent execution beats swarm overhead; (b) using a **Wave-0 foundation task** (e.g., `t0` with `dependsOn: []` that lands compiling shared type/interface/stub files onto `integration` ahead of parallel `t1..tN` dependents) whenever introducing or reshaping cross-module types so the compiler enforces exact signatures while `contracts.md` carries architectural intent, invariants, and conventions rather than relying solely on unchecked markdown prose; (c) isolating shared high-contention wiring files (`index.ts` barrels, central registries, `package.json`) into downstream tasks and preferring `src/*.ts` or explicit file lists over bare `src/*` (which overlaps subdirectories like `src/auth/**` under file-vs-directory collision rules); and (d) setting `skipPerMergeVerify: true` only on early interface-changing tasks whose callers are repaired by downstream tasks before `verifying_final`, and `skipVerifier: true` only on narrow mechanical/boilerplate/test-only tasks fully attested by deterministic checks.

#### Worker Context Construction & Local Pre-Verification

Every `troop-worker` runs with `context: "fresh"` and receives a controller-assembled prompt rather than raw parent history:

- **Initial attempt (`attempt === 1`):**
  1. Frozen `contracts.md` (labeled with `contractVersion`) and `subdirPrefix` (when non-empty, clarifying that all file edits and `ownedPaths` are repo-root-relative while build/test commands execute inside `subdirPrefix`).
  2. The assigned `TaskNode` spec (`id`, `title`, `description`, `ownedPaths`, `acceptanceCriteria`, `skipPerMergeVerify`) plus a compact sibling ownership map (`id`, `title`, `status`, `ownedPaths`) so the worker never duplicates sibling work.
  3. Frozen local verification commands (`task.verifyCommands` + `perMergeVerifyCommands` unless `skipPerMergeVerify`), with an explicit instruction to **run them inside `<commandCwd>` (or `<workerWt>` when `subdirPrefix` is empty) before exiting** so syntax, type, and unit-test failures are fixed in-turn instead of burning merge-queue cycles and fresh retries.
  4. Relevant `"committed"` blackboard entries (capped in-prompt, instructing the worker to call `troop_blackboard_read` / `troop_blackboard_post` for full or `contract_blocker` updates).
- **Retry attempt (`attempt > 1`):** Same frozen base framing plus a compact outcome-specific failure packet drawn from the **most recent failed attempt** (ignoring intervening `"interrupted"` attempts—while appending a short interruption note so reload/crash retries never lose the original failure packet—preserving the diagnostic across same-contract manual `/troop retry` budget resets, and clearing stale failure packets after a `"contract_blocked"` reset or stale-contract `/troop retry` under a bumped `contractVersion`, replacing them with a brief contract-amendment summary):
  - `scope_violation`: At retry dispatch (when retrying a same-contract `scope_violation` where `task.attemptBaseSha === lastFailedAttempt.attemptBaseSha`, including across intervening `"interrupted"` attempts or same-contract `/troop retry`), the controller **pre-restores validated in-scope `A`/`M`/`D` edits** from `attemptBaseSha..<ref>` into `<workerWt>`'s working tree (`git restore --source=<ref> --worktree -- <inScopeAMPaths>` and working-tree removal for in-scope `D` paths, keeping `HEAD` and index cleanly at `attemptBaseSha`; falling back cleanly to an unedited `<workerWt>` if path restoration fails). The prompt informs the worker that its valid in-scope edits are already restored in `<workerWt>` (`git status` / `git diff`), lists the stripped offending paths, and still provides the pinned attempt ref `refs/troop/<runId>/attempts/<taskId>/<prevAttempt>` for read-only inspection so the worker never fumbles manual `git checkout` recovery or rewrites valid files from scratch.
  - `rebase_conflict`: conflicting paths, conflict hunks / incoming diff, and pinned ref `refs/troop/<runId>/attempts/<taskId>/<prevAttempt>` atop updated `expectedIntegrationSha`.
  - `verify_cmd_failed`: failing command, exit code, truncated stdout/stderr, and any unexpected dirty paths (running directly atop `candidateCommitSha`).
  - `verifier_rejected`: exact prior `VerifierVerdict` (`blockers` and `nonBlockingNotes`) plus diff summary against `expectedIntegrationSha` (running directly atop `candidateCommitSha`).
  - `worker_error`: Step 0 diagnostic (detached/wrong branch, rewritten pre-`attemptBaseSha` history, or empty/unchanged diff).

### Worktree Ownership & Git Layout

`pi-troop` manages Git worktrees directly through `WorktreeManager` rather than passing `worktree: true` to `pi-subagents`. In `pi-subagents@0.90.0`, `worktree: true` automatically force-removes the worktree directory (and deletes the branch if the child made no commits) as soon as the child exits—before the parent receives completion—and `probeWorktreeSource` hard-rejects launches whenever `ctx.cwd` has user WIP or unignored `.pi/troop/` files, while branching from `HEAD` rather than an evolving integration ref.

`WorktreeManager` enforces the following layout and lifecycle rules:

- **Git ignore hygiene:** On run initialization (and reload recovery), `pi-troop` resolves `git rev-parse --git-path info/exclude` and idempotently appends `.pi/troop/` so `state.sqlite`, `-wal`/`-shm` files, and run logs never pollute `git status`.
- **Ref naming & APFS safety:** Both `runId` and `taskId` must match `/^[a-z0-9][a-z0-9_-]*$/` (strictly lowercase ASCII alphanumeric, `_`, `-`). Integration state lives on `refs/heads/troop/<runId>/integration` (never checked out in `ctx.cwd`), each dispatched task uses branch `refs/heads/troop/<runId>/tasks/<taskId>` (`troop/<runId>/tasks/<taskId>`), and retry snapshots (`scope_violation` and `rebase_conflict`) use `refs/troop/<runId>/attempts/<taskId>/<attempt>` (pruned on integration or `/troop clean`), eliminating `refs/heads/` directory/file prefix collisions and case-insensitive APFS ref collisions.
- **Persistent external worktree cache & unified repo-root coordinates:** Worktrees are allocated outside `<repoRoot>` and outside `~/.pi/agent/extensions` inside a **persistent platform cache directory** (`$XDG_CACHE_HOME/pi-troop/worktrees` defaulting to `~/.cache/pi-troop/worktrees` on Linux; `~/Library/Caches/pi-troop/worktrees` on macOS; overridable via `PI_TROOP_WORKTREE_ROOT`) rather than `os.tmpdir()`, preventing OS temp cleaners (`systemd-tmpfiles`, macOS periodic temp pruning) from wiping paused runs' worktrees overnight. Layout per run: `<worktreeCacheRoot>/<repoHash>/<runId>/{tasks/<taskId>, verify, scout}`. `WorktreeManager` captures `subdirPrefix = git rev-parse --show-prefix` from `ctx.cwd`: all Git diff/scope operations **and** all child agent sessions (`troop-scout`, `troop-worker`, `troop-verifier`) execute with `cwd = <worktreeRoot>` so every agent tool (`read`, `edit`, `write`, `find`, `grep`, `ls`), `ownedPaths`, `git diff`, and `VerifierBlocker.path` shares a single canonical repo-root-relative POSIX coordinate space (preventing monorepo path mismatches). When `subdirPrefix` is non-empty, it is passed as scope guidance in prompts and used as `<commandCwd> = path.join(worktreeRoot, subdirPrefix)` (with `<verifyWtCommandCwd> = path.join(<verifyWt>, subdirPrefix)`) for `worktreeSetupCommand`, `TaskNode.verifyCommands`, `perMergeVerifyCommands`, and `finalVerifyCommands`.
- **Clean detached scout worktree (`<scoutWt>`):** `troop-scout` never inspects dirty `ctx.cwd` directly. For initial `scouting`, `WorktreeManager` checks out a temporary detached worktree `<scoutWt>` at `baseCommit` (guaranteeing 100% parity between what `troop-scout` inspects and the `baseCommit` workers branch from); for mid-run `/troop amend` or `/troop diagnose` drafting, `<scoutWt>` is checked out at the current `refs/heads/troop/<runId>/integration` tip. `<scoutWt>` is pruned immediately once scouting finishes (and during crash recovery/cleanup).
- **Dedicated verification worktree (`<verifyWt>`):** Each run maintains one persistent clean verification worktree on detached `HEAD` at `refs/heads/troop/<runId>/integration`. All merge-queue candidate builds, deterministic `TaskNode.verifyCommands` / `perMergeVerifyCommands`, `troop-verifier` reviews, and `verifying_final` `finalVerifyCommands` suite runs execute in `<verifyWt>`, leaving worker worktrees intact on merge conflicts and leaving `ctx.cwd` untouched.
- **Dependency isolation, symlink traps & `syntheticPaths`:** Fresh worktrees lack untracked dependencies, and sharing `<repoRoot>/node_modules` directly via symlinks introduces **three hazards**: (a) monorepo workspace links targeting `<repoRoot>/packages/*` cause edits to resolve against stale `<repoRoot>` files, (b) dependency-manifest edits diverge from `<repoRoot>/node_modules`, and (c) concurrent workers + `<verifyWt>` running `vitest`/`vite`/`eslint`/`tsc` race on shared `<repoRoot>/node_modules/.cache` (and `.vite`/`.tmp`) or can mutate `<repoRoot>/node_modules` via `bash`. Accordingly, `WorktreeManager` detects two hard-disqualifying traps—**monorepo workspace symlinks** (`<repoRoot>/node_modules` top-level/`@scope/*` symlinks resolving inside `<repoRoot>` outside `<repoRoot>/node_modules`, or `package.json#workspaces` / `pnpm-workspace.yaml`) and **dependency-manifest ownership/divergence** (`package.json` at root or any subdirectory, `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, `bun.lockb` owned by any task or diverged from `baseCommit` on `integration`)—and provisions dependencies via `RunConfig.worktreeNodeModulesMode` (default `"auto"`):
  1. **`"setup_command"` (`worktreeSetupCommand`, always preferred when set and mandatory when either trap triggers):** Executes the frozen setup hook (e.g., `pnpm install --offline --frozen-lockfile` or `npm ci --offline`) inside `<commandCwd>`, surfacing an actionable prompt at `contract_review` if either trap disqualifies cloning/symlinking and `worktreeSetupCommand` is unset.
  2. **Copy-on-Write (CoW) clone (`"cow_clone"`, default `"auto"` fallback when neither trap triggers and filesystem supports reflinks):** Clones `<repoRoot>/node_modules` (and `<repoRoot>/<subdirPrefix>/node_modules` when non-workspace `subdirPrefix` has local dependencies) into the matching worktree path via `cp -c -R` on macOS APFS or `cp --reflink=always -a` on Linux Btrfs/XFS, giving every `<workerWt>` and `<verifyWt>` an isolated, near-instant copy with zero concurrent `.cache` races and zero risk of mutating `<repoRoot>/node_modules`. Under `"auto"`, if CoW reflinks are unavailable (e.g., Linux `ext4`) and `worktreeSetupCommand` is unset, `contract_review` prompts the operator to configure `worktreeSetupCommand` or explicitly opt into `"symlink"`.
  3. **Symlink fallback (`"symlink"`, explicit opt-in only when CoW is unavailable and `worktreeSetupCommand` is unset, and only when neither trap triggers):** Surfaces an explicit warning at `contract_review` about shared `node_modules/.cache` contention and `<repoRoot>/node_modules` mutation risk.
  Every cloned/symlinked directory or untracked non-ignored artifact created by `WorktreeManager` or `worktreeSetupCommand` is recorded in `syntheticPaths`. Hygiene is split cleanly between **snapshots**, **`<verifyWt>` resets**, and **worker rollbacks**:
  - **Step 0 snapshotting:** Strips/excludes untracked *non-ignored* `syntheticPaths` before `git status --porcelain` / auto-commit without needlessly deleting `.gitignore`d CoW `node_modules` (preserving fast bounce/inspection ergonomics).
  - **`<verifyWt>` resets (Step 2, `verifying_final`, crash/error resets):** Run `git clean -fdx` with root-anchored `-e /<path>` exclusions for clean preserved `node_modules` locations (wiping `node_modules` as well whenever JS/TS dependency manifests changed) **and** any `contract_review`-approved `RunConfig.preserveVerifyCachePaths` entries (validated at `contract_review` as canonical repo-root-relative paths with no wildcards or `..`, outside `protectedPaths`, untracked by `git ls-files`, and Git-ignored via `git check-ignore -q`, e.g., Rust `target`, Python `.venv`, `.turbo`). Root-anchoring (`-e /<path>`) prevents similarly named nested directories from leaking untracked files, while guaranteeing non-preserved outputs (`dist/`, `.tsbuildinfo`, `coverage/`) never leak across tasks and avoiding costly cold rebuilds in non-Node or incremental-cache repositories.
  - **Unified worker rollbacks (`/troop retry`, interrupted recovery, `contract_blocked`, `/troop amend`, Step 0/1/2 bounces):** Abort any lingering `merge`/`rebase`/`cherry-pick` state, strip `syntheticPaths`, and run `git checkout -f -B troop/<runId>/tasks/<taskId> <targetSha> && git clean -fdx` (clearing partial edits, branches, and mutated caches). Before dispatching **every** initial, retry, or post-interrupt attempt in `<workerWt>`—and before running Step 3 or `verifying_final` in `<verifyWt>`—`WorktreeManager` restores eligible `syntheticPaths` and re-runs `worktreeSetupCommand` whenever missing or when dependency manifests changed.

### File Ownership & Path Leasing

Preventing overlapping writes upfront is cheaper and more reliable than resolving semantic merge conflicts:

- **Restricted, decidable `ownedPaths` grammar:** Because workers create new files that do not yet exist on disk, arbitrary glob intersection (`**/*.test.ts`, `!negation`, `{a,b}`) is undecidable against the working tree. Every entry in `ownedPaths` must be a canonical repo-root-relative POSIX pattern (no leading `/`, trailing `/`, `..`, `!`, `{…}`, `?`, `[…]`, multiple `*` in a segment, or non-terminal `**`) in one of three forms:
  1. **Exact file:** `<path>` (no `*`, e.g., `src/auth/login.ts` or `README.md`)
  2. **Directory subtree:** `<dir>/**` (non-empty `<dir>`, e.g., `src/auth/**`; root-level `**` is **disallowed** because it overlaps `protectedPaths` and defeats leasing)
  3. **Single-directory wildcard:** `<dir>/<prefix>*<suffix>` or root-level `<prefix>*<suffix>` with **exactly one `*`** in the basename segment matching zero or more non-`/` characters in that single directory only (e.g., `src/auth/*`, `src/auth/*.ts`, `src/auth/test_*.ts`, or root-level `*.ts`, subject to `protectedPaths` rejection)
  Exact O(1) overlap rules (evaluated case-insensitively when the repository filesystem is case-insensitive, such as default macOS APFS):
  - Two single-directory wildcards `<dir>/<p1>*<s1>` and `<dir>/<p2>*<s2>` in the same `<dir>` overlap iff (`p1` is a prefix of `p2` or `p2` is a prefix of `p1`) **and** (`s1` is a suffix of `s2` or `s2` is a suffix of `s1`); exact file `f` in `<dir>` matches `<p>*<s>` iff `f.length >= p.length + s.length && f.startsWith(p) && f.endsWith(s)`.
  - **File-vs-directory prefix collision:** Because POSIX/Git trees cannot simultaneously contain a regular file and a directory at the same path segment, any exact file `<dir>/<name>` **or** single-directory wildcard `<dir>/<p>*<s>` overlaps any deeper exact file, single-dir wildcard, or subtree pattern `<dir>/<seg>/...` whenever `<seg>` equals `<name>` or matches `<p>*<s>` (and vice versa). For example, `src/auth` overlaps `src/auth/login.ts`, `src/auth/*.ts`, and `src/auth/**`; `src/*` overlaps `src/auth/**`; and root `.*` overlaps `.pi/**` and `.git/**` in `protectedPaths`.
- **Continuous lease hold duration:** A task sets `leaseHeld = true` on its initial `ready -> running` transition and **retains the lease continuously** across `running`, `queued_for_merge`, `verifying`, and any retry/interrupted `ready` states until entering a terminal state (`integrated | failed | skipped`)—or until a clean `contract_blocked` rollback when zero unmerged commits remain on its branch. No overlapping sibling task can slip in while a task is being verified or waiting to retry with unmerged commits on its branch.
- **Anti-starvation dispatch ordering, clean-worktree advancement & backpressure:**
  1. In-flight retries (`status === "ready" && leaseHeld === true`) always dispatch before fresh `ready` tasks (`leaseHeld === false`) so active leases drain quickly.
  2. Fresh `ready` tasks are ordered by topological depth / FIFO readiness timestamp and skipped while held by an active `ProposedTask.blocks` hold. If an older `ready` task is waiting on an active lease overlap, younger `ready` tasks whose `ownedPaths` overlap that older waiter yield to it, preventing wide-subtree tasks (e.g. `src/core/**`) from being starved by narrow tasks. Whenever dispatching an unleased `ready` task (`leaseHeld === false`) whose `<workerWt>` already exists from a prior zero-commit rollback (`git merge-base --is-ancestor <attemptBaseSha> refs/heads/troop/<runId>/integration`), `WorktreeManager` advances `<workerWt>` cleanly to current `refs/heads/troop/<runId>/integration` and updates `attemptBaseSha` before spawn (preserving `attemptBaseSha` when unmerged commits exist, e.g., same-contract Step 3/4 `/troop retry`).
  3. **`maxConcurrency` & merge-lane backpressure:** `RunConfig.maxConcurrency` (default `4`) caps simultaneously `running` workers only; `troop-verifier` executes on the single serialized merge lane and never competes for or deadlocks on a worker slot. To stop fast workers from outrunning a slower merge lane and building stale diffs, the scheduler pauses dispatching new `ready -> running` tasks whenever **merge-eligible** (unblocked) `queued_for_merge` depth reaches `config.maxQueuedForMerge` (default `maxConcurrency`), while allowing in-flight `running` workers to drain normally into `queued_for_merge`. Remediation tasks added to unblock a held `queued_for_merge` task (e.g., via `/troop add-task --before <taskId>`) are never blocked by backpressure from that held task.
- **Hardcoded `protectedPaths` & wiring isolation:** `RunConfig.protectedPaths` defaults to `[".pi/**", ".git/**", ".github/**", ".githooks/**", ".husky/**", ".gitignore", ".gitmodules", ".gitattributes"]` and cannot be leased or modified (nor matched by broad root wildcards like `.*` or `.git*`) unless explicitly unlocked by the human at `contract_review`. Shared high-contention files (barrel exports, `package.json`, central registries) are isolated into downstream wiring tasks that `dependsOn` the parallel module tasks.

### Controller-Mediated Blackboard, Proposals & Contract Amendments

#### Authenticated Child Tool Extension & Single-Writer Bridge (`troop-worker-tools.ts`)

`pi-subagents` has no `env` parameter on `spawn` or `delegation`, and clears `process.env.PI_SUBAGENT_EXTENSION_BINDINGS` immediately after `session_start`. To bind workers cleanly without prompt-supplied (spoofable) task IDs or shell-quoting fragility—while keeping `state.sqlite` strictly single-writer inside the parent controller:

- Before spawning a worker for `(taskId, attempt)` in `<workerWt>`, the controller generates a random per-attempt bearer `token` and persists it in `state.sqlite` **pre-spawn** alongside `pendingSpawnRequestId` (attaching `activeRunId` once `spawn()` returns, and retaining it until attempt completion so early child tool calls cannot race `spawn()` and detached workers survive `/reload`). It writes `TroopExtensionBinding` (`{ runId, taskId, attempt, token, transport, socketPath? }`) to **`<worktreeGitDir>/pi-troop-binding.json`** (resolved via `path.resolve(wt, git rev-parse --git-path pi-troop-binding.json)` inside `.git/worktrees/<name>/`, outside the working tree so `git status` remains clean), and `PiSubagentsAdapter` additionally passes `extensionBindings: { "pi-troop/1": binding }` on detached RPC launches.
- `extensions/troop-worker-tools.ts` (loaded exclusively into `troop-worker` via `subagentOnlyExtensions`) captures and freezes this binding synchronously inside its **per-session factory closure** during `session_start`—resolving `<worktreeGitDir>/pi-troop-binding.json` via **`ctx.cwd`** (`<worktreeRoot>`, never `process.cwd()` or module-level globals, so concurrent in-process `delegation` workers never collide, and before any LLM turn or `bash` tool executes).
- `troop-worker-tools.ts` **never opens `state.sqlite` directly**. Instead, all three tools funnel through the **single-writer parent controller**:
  - **Default `delegation` mode (`transport: "in_process"`):** Invokes an in-process controller bridge registered by the parent for the active run, eliminating cross-process serialization and SQLite contention.
  - **Opt-in `rpc_detached` mode (`transport: "unix_socket"`):** Exchanges bounded NDJSON messages over an authenticated local Unix domain socket (`0600` permissions) hosted by the parent at a deterministic per-`(repoHash, runId)` path under a short runtime/cache directory (e.g., `$XDG_RUNTIME_DIR/pi-troop/<shortHash>.sock` on Linux or `~/Library/Caches/pi-troop/sock/<shortHash>.sock` on macOS, avoiding macOS's 104-byte `sun_path` limit; any stale socket is unlinked before re-binding on `/reload`), with bounded reconnect backoff across parent `/reload`.
- On every call, the parent controller verifies that `token` matches an actively `running` `(runId, taskId, attempt)` before reading or mutating `state.sqlite`, and exposes three TypeBox-typed tools (none accepting `taskId` or `runId` from the LLM):
  1. `troop_blackboard_read({ sinceId?, kind?, includeProvisional? })` — returns current `contractVersion` metadata and blackboard entries. Always filters out `"discarded"` entries. By default (`includeProvisional = false`), returns `"committed"` entries (plus the calling attempt's own `"provisional"` entries labeled `status: "provisional"`). Opt-in `includeProvisional: true` additionally returns active sibling `"provisional"` entries explicitly labeled `status: "provisional"`.
  2. `troop_blackboard_post({ kind, summary, paths? })` — appends a `discovery`, `warning`, `interface_note`, `decision`, or `contract_blocker` (controller-enforced `summary <= 2048` chars and `<= 32` entries per attempt), stamped with `attempt` and `status: "provisional"`.
  3. `troop_propose_task({ title, description, ownedPaths, dependsOn, blocks?, acceptanceCriteria, rationale })` — records an attempt-scoped `ProposedTask` (`<= 4` proposals per attempt).

#### Blackboard Provisional vs. Committed Visibility

Worker-authored `BlackboardEntry` records carry `status: "provisional" | "committed" | "discarded"` (controller-authored entries start `"committed"`):

- Entries posted by a `running` worker start `"provisional"` so concurrent siblings do not silently build on decisions from an attempt that has not yet passed verification or merged.
- When the task enters `integrated` (Step 5 CAS succeeds), all `"provisional"` entries from the winning attempt flip atomically to `"committed"` in the same SQLite transaction.
- When an attempt fails (`scope_violation`, `rebase_conflict`, `verify_cmd_failed`, `verifier_rejected`, `worker_error`), rolls back on `"interrupted"`, or bounces as `"contract_blocked"` (blocking-worker exit or stale-`v1` invalidation of `queued_for_merge`/retrying `ready` tasks), its `"provisional"` entries flip atomically to `"discarded"` and are excluded from all subsequent worker reads (kept only for audit logs). Sole exception: `"contract_blocker"` entries posted during a `"contract_blocked"` attempt are preserved until resolved by `/troop amend`.

#### Deterministic Proposal Arbitration & `blocks` DAG Splicing

Proposals are arbitrated atomically by the controller without dispatch races (proposals from failed, `"interrupted"`, or `"contract_blocked"` attempts flip to `"discarded"` and atomically release any `blocks` holds):

1. **Atomic `blocks` holds at worker completion:** The moment a worker transitions `running -> queued_for_merge` with pending `ProposedTask`s naming `blocks` targets, the controller atomically places **proposal holds** on every currently `pending` or unleased-`ready` target `B` in `blocks`, preventing `B` from dispatching while the proposer is verifying.
2. **Atomic integration + Stage 1 validation:** At Step 5 (`integrated`), inside the **same SQLite `BEGIN IMMEDIATE` transaction** that marks the proposer `integrated` and unlocks its dependents, the controller runs deterministic Stage 1 validation on the proposer's pending proposals:
   - Enforces `proposer.proposalDepth + 1 <= config.maxProposalDepth` and total approved proposals `< config.maxProposedTasksPerRun`.
   - Validates controller-assigned `taskId` / field bounds, restricted `ownedPaths` grammar, zero `protectedPaths` overlap, non-empty `acceptanceCriteria`, and absence of `verifyCommands`, `skipPerMergeVerify`, and `skipVerifier` (proposed tasks inherit frozen `RunConfig.perMergeVerifyCommands` and run-level `requireFreshVerifier` only, preventing prompt-injected shell commands or verification/review bypasses).
   - Verifies every ID in `dependsOn` and `blocks` exists, and DAG acyclicity holds across `dep -> t_new` and `t_new -> B`.
   - Any proposal failing these hard structural Stage 1 checks is immediately marked `"rejected"` with `rejectionReason`, and its `blocks` holds are released in the same transaction.
   - Separately checks `blocks` spliceability: whether every target `B` in `blocks` satisfies `B.status === "pending" || (B.status === "ready" && !B.leaseHeld)`. A leased (`B.leaseHeld === true`) or terminal/blocked (`integrated | failed | blocked | skipped`) `blocks` target is **never** silently auto-rejected under either policy; instead, it escalates to human `proposal_review` in Stage 2 below with a diagnostic noting which `blocks` targets are non-spliceable so the operator can approve it with adjusted dependencies (e.g., as a follow-up task) or reject it explicitly.
3. **Stage 2 — Policy gate (`RunConfig.proposalPolicy`) in the same transaction:**
   - `"human_gate"` (v0 default): Keeps proposal holds active on spliceable `blocks` targets (blocking newly unlocked targets from dispatching), flags any non-spliceable leased/terminal/blocked `blocks` targets for operator adjustment, and emits an immediate TUI alert/badge so the operator can arbitrate live via `/troop proposals approve|reject` **without immediately draining unrelated independent branches**. Independent unblocked DAG tasks keep executing while held `blocks` targets wait; live `/troop proposals approve|reject` runs atomically inside a single-writer SQLite transaction (re-validating `totalApproved < maxProposedTasksPerRun`, DAG acyclicity, and current target spliceability at approval time) and immediately wakes the scheduler. Once no active, merge-eligible, or dispatchable unheld work remains (including before `verifying_final`), any unresolved `"pending"` proposals park the run cleanly in `paused` (`pauseReason: "proposal_review"`).
   - `"auto_admit"` (opt-in): If hard Stage 1 checks pass and every target `B` in `blocks` is `pending` or unleased-`ready`, commits the splice atomically in that same transaction—inserting `t_new`, appending `t_new.id` to each `B.dependsOn`, and demoting affected `ready` tasks back to `pending`. If any `B` in `blocks` is leased (`B.leaseHeld === true`) or terminal/blocked, automatic splicing is skipped and **`auto_admit` falls back to the same non-blocking `proposal_review` flow** (keeping holds on any spliceable targets, alerting the TUI for live arbitration, continuing independent branches, and parking in `paused` (`pauseReason: "proposal_review"`) at quiescence if unresolved).

#### Mid-Run Contract Amendments & `contractVersion` Lifecycle

Frozen `contracts.md` is never silently mutated by an agent:

- **Immediate `contract_blocker` detection & non-retry-consuming exit:** Because `troop_blackboard_post` executes through the parent controller bridge, a worker posting `kind: "contract_blocker"` is detected **immediately in-process** with zero file watching or polling. The controller immediately halts new dispatches and initiates drain toward `paused` (`pauseReason: "contract_amendment"`). When the blocking worker exits (typically with no code edits), the controller intercepts its unresolved `contract_blocker` **before** Step 0 empty-diff/`worker_error` checks, records non-retry-consuming `TaskAttempt` outcome `"contract_blocked"`, discards any non-`contract_blocker` `"provisional"` entries and pending `ProposedTask`s from that attempt (releasing any `blocks` holds) while preserving the `contract_blocker` entry, runs the unified clean `<workerWt>` rollback back to `attemptBaseSha` (aborting any lingering merge/rebase/cherry-pick state, stripping `syntheticPaths`, `git checkout -f -B troop/<runId>/tasks/<taskId> <attemptBaseSha> && git clean -fdx`), and returns the task to `ready` (releasing `leaseHeld = false` whenever `attemptBaseSha` has zero unmerged commits relative to `integration`, preventing lease deadlocks against newly inserted amendment tasks).
- **Drafting & `contractVersion` reconciliation (`/troop amend`):** Via `/troop amend`, the operator can invoke a read-only `troop-scout` pass inside a temporary detached worktree at current `refs/heads/troop/<runId>/integration` to draft a unified diff to `contracts.md`, reconciliation `TaskNode`s for affected already-`integrated` tasks (`integratedContractVersion < newContractVersion`), and dispositions for every stale in-progress task carrying unmerged commits or an active lease produced under an older `contractVersion`—covering **both** `queued_for_merge` tasks **and** retrying `ready` tasks with `leaseHeld === true` (`(task.activeContractVersion ?? 0) < newContractVersion`).
- **Explicit approval & stale-`v1` protection:** Only after explicit human approval does the controller atomically update `contracts.md`, bump `contractVersion` + `contractSha256` (re-pinning the hash in parent memory), transition resolved `"contract_blocker"` blackboard entries from `"provisional"` to `"discarded"`, append a `"committed"` controller blackboard entry recording the new `contractVersion` amendment, insert approved reconciliation tasks, and immediately settle every stale `queued_for_merge` and leased retrying `ready` task (`(task.activeContractVersion ?? 0) < newContractVersion`):
  - **Whitelisted as unaffected:** `/troop amend` updates `task.activeContractVersion = newContractVersion` so a `queued_for_merge` task proceeds cleanly through verification (where `troop-verifier` still checks it against the amended `contracts.md`) and a retrying `ready` task retains its `<workerWt>` and lease.
  - **Not whitelisted (default fail-safe):** `/troop amend` immediately settles the task as non-retry-consuming `"contract_blocked"` back to `ready`—discarding any attempt `"provisional"` blackboard entries and pending `ProposedTask`s (releasing any `blocks` holds), running the unified clean `<workerWt>` rollback to `refs/heads/troop/<runId>/integration` (updating `attemptBaseSha`), clearing stale `activeContractVersion`, and releasing `leaseHeld = false` (since zero unmerged commits remain, preventing lease deadlocks against newly added reconciliation tasks or `dependsOn` edges). As defense-in-depth, the merge queue enforces the identical `task.activeContractVersion < run.contractVersion` `"contract_blocked"` bounce before Step 0, and manual `/troop retry <taskId>` on a previously `failed` task resets `<workerWt>` to current `integration` whenever `(task.activeContractVersion ?? 0) < run.contractVersion`.

### Serialized Merge & Verification Queue

Merge-eligible completed tasks (`queued_for_merge` whose `dependsOn` are all `integrated` or skipped with `--unblock-dependents`) are processed strictly one at a time (`verifying`) on the serialized merge lane against `refs/heads/troop/<runId>/integration` using `<workerWt>` and the dedicated clean `<verifyWt>`. (Tasks exiting with an unresolved `contract_blocker` bypass `queued_for_merge` and Step 0 as non-retry-consuming `"contract_blocked"`, and stale `queued_for_merge` tasks with `task.activeContractVersion < run.contractVersion` not whitelisted by `/troop amend` bounce as `"contract_blocked"` before Step 0.)

```text
0. Worker snapshot  -> assert git symbolic-ref -q HEAD === refs/heads/troop/<runId>/tasks/<taskId>
   & no-op guard       AND git merge-base --is-ancestor <attemptBaseSha> HEAD
                       (if detached/wrong branch or pre-attempt history rewritten: record
                       HEAD/ref diagnostic, bounce worker_error; if retrying, unified clean
                       rollback to attemptBaseSha; keep worktree intact on terminal failed);
                       strip/exclude untracked non-ignored syntheticPaths in <workerWt>; if
                       git status --porcelain is dirty, auto-commit (--no-verify -c
                       commit.gpgsign=false + fallback identity);
                       if a prior failed attempt exists (ignoring intervening "interrupted" runs)
                       and workerHeadSha === attemptBaseSha and expectedIntegrationSha ===
                       lastFailedAttempt.verifiedIntegrationSha and run.contractVersion ===
                       lastFailedAttempt.contractVersion -> bounce immediately (worker_error);
                       bounce (worker_error) if net diff from mergeBase is empty
1. Strict scope     -> git diff --raw -z --no-renames <mergeBase>..<workerHeadSha>
   check               validate all paths (incl. decomposed D+A renames) against task.ownedPaths
                       & protectedPaths; reject mode 160000 (submodules) & escaping mode 120000
   - violation      -> record outcome "scope_violation"; ALWAYS pin workerHeadSha at
                       refs/troop/<runId>/attempts/<taskId>/<n>; if retrying, unified clean
                       rollback to attemptBaseSha (at retry dispatch, pre-restore validated
                       in-scope A/M/D edits uncommitted into <workerWt> keeping HEAD at
                       attemptBaseSha; keep branch intact on terminal failed)
2. Candidate commit -> reset <verifyWt> clean to detached expectedIntegrationSha (git clean -fdx
   in <verifyWt>       excluding clean preserved node_modules & approved preserveVerifyCachePaths);
                       git -c merge.renames=false merge --squash --no-commit <workerHeadSha>
   - 3-way conflict -> capture unmerged paths, hunks & incoming diff, reset <verifyWt> clean;
                       ALWAYS pin workerHeadSha at refs/troop/<runId>/attempts/<taskId>/<n>;
                       if retrying, unified clean rollback of <workerWt> to expectedIntegrationSha
                       (attemptBaseSha updated; integration ref untouched); bounce ("rebase_conflict")
   - empty squash   -> if git diff --cached --quiet: reset <verifyWt> clean; bounce ("worker_error")
   - clean          -> commit candidateCommitSha (--no-verify -c commit.gpgsign=false + fallback
                       identity); re-verify Step 1 scope on expectedIntegrationSha..candidateCommitSha
3. Deterministic    -> restore syntheticPaths / worktreeSetupCommand in <verifyWt> as needed;
   per-merge checks    run pinned task.verifyCommands + (skipPerMergeVerify ? [] :
                       run.config.perMergeVerifyCommands) in <verifyWtCommandCwd>; check
                       git status --porcelain excluding recorded syntheticPaths
   - non-zero/dirty -> reset <verifyWt> clean & clear candidateCommitSha; reset <workerWt> branch
                       to candidateCommitSha (attemptBaseSha updated); bounce with exit/output +
                       any unexpected dirty paths (outcome: "verify_cmd_failed")
4. Fresh-context    -> (skipped -> Step 5 when !run.config.requireFreshVerifier || task.skipVerifier)
   adversarial         spawn read-only troop-verifier on merge lane (context: "fresh", bounded by
   review              config.verifierToolBudget, structured VerifierVerdict) in <verifyWt>
                       (repo-root cwd) with contracts.md, task spec + ownedPaths +
                       skipPerMergeVerify, compact DAG summary, committed + attempt provisional
                       blackboard entries, attempt pending ProposedTasks, prior blockers & exact
                       diff expectedIntegrationSha..candidateCommitSha
   - escalation     -> (pass: false + escalation set, taking precedence over blockers): reset
                       <verifyWt> clean, clear candidateCommitSha, return to queued_for_merge
                       (keeping lease, provisional entries & holds; no retry consumed), log
                       escalation note & pause (contract_gap -> "contract_amendment";
                       upstream_bug -> "verifier_escalation")
   - malformed/OOS  -> retry troop-verifier up to maxVerifierRetries with schema/scope feedback;
                       if still invalid: reset <verifyWt> clean, clear candidateCommitSha, return
                       to queued_for_merge (keeping lease, provisional entries & holds; no retry
                       consumed) & pause (pauseReason: "verifier_error")
   - pass: false    -> reset <verifyWt> clean & clear candidateCommitSha; reset <workerWt> branch
                       to candidateCommitSha (attemptBaseSha updated); bounce with structured
                       VerifierVerdict (outcome: "verifier_rejected")
5. Atomic CAS       -> persist candidateCommitSha in SQLite; run
   integration         git update-ref refs/heads/troop/<runId>/integration
                         <candidateCommitSha> <expectedIntegrationSha>;
                       in one SQLite tx: record integrated TaskAttempt (verifiedIntegrationSha),
                       update SwarmRun.expectedIntegrationSha, mark integrated
                       (integratedContractVersion), flip provisional blackboard entries ->
                       committed, unlock dependents, run proposal holds/arbitration, release
                       leaseHeld; prune <workerWt> & temp refs
```

*Bounce & exit rollback rule:* Every non-CAS exit from `verifying` (Step 3/4 bounces, escalation, `verifier_error`, or pre-verifier ceiling pause) resets `<verifyWt>` clean and clears `candidateCommitSha`. Every Step 0–4 bounce records `verifiedIntegrationSha = expectedIntegrationSha` on its `TaskAttempt`. On every failed bounce in Steps 0–4 and on every `"contract_blocked"` bounce, the controller atomically marks that attempt's non-`contract_blocker` `"provisional"` blackboard entries and pending `ProposedTask`s `"discarded"` (releasing any `blocks` holds). Before dispatching any retry or post-interrupt attempt, `WorktreeManager` restores eligible `syntheticPaths` and re-runs `worktreeSetupCommand` in `<workerWt>` if needed.

Key design properties of this pipeline:

- **Controller commit hygiene, branch/history safety & no-op protection:** Every controller-issued `git commit` (Step 0 and Step 2) passes `--no-verify` and `-c commit.gpgsign=false` (supplying fallback `-c user.name="pi-troop" -c user.email="pi-troop@local"` if Git identity is unconfigured), preventing repo pre-commit hooks or GPG signing prompts from hanging headless merges. Step 0 asserts both that `HEAD` is attached to `refs/heads/troop/<runId>/tasks/<taskId>` and that `attemptBaseSha` remains an ancestor of `HEAD` (blocking history rewrites prior to `attemptBaseSha` while still letting workers amend/squash their own current-attempt commits; forcibly recovering via unified clean rollback to `attemptBaseSha` on retry), snapshots dirty `edit`/`write` changes (excluding untracked non-ignored `syntheticPaths` without needlessly wiping `.gitignore`d CoW `node_modules`), and rejects unchanged retries (when a prior failed attempt exists—even across intervening `"interrupted"` attempts—with `workerHeadSha === attemptBaseSha`, `expectedIntegrationSha === lastFailedAttempt.verifiedIntegrationSha`, and `run.contractVersion === lastFailedAttempt.contractVersion`) immediately as `worker_error` without wasting deterministic checks or verifier tokens.
- **No rename, symlink, or submodule bypass & work-preserving `scope_violation` handoff:** Step 1 diffs from `mergeBase = git merge-base refs/heads/troop/<runId>/integration <workerHeadSha>` with `--no-renames` so upstream merges never appear as inverse diffs and `git mv <unowned> <owned>` decomposes into `D <unowned>` + `A <owned>`. Any `mode 160000` (submodule/gitlink) entry is unconditionally rejected, as is any `mode 120000` (symlink) whose normalized target escapes `<repoRoot>` or hits `protectedPaths`. On **every** `scope_violation` (including terminal `failed`, so later `/troop retry` preserves prior work), pinning `workerHeadSha` at `refs/troop/<runId>/attempts/<taskId>/<attempt>` before resetting `<workerWt>` to `attemptBaseSha` guarantees out-of-scope edits are never left hidden in branch commits across retries (by induction, `attemptBaseSha` is always a verified in-scope baseline). At retry dispatch (for same-contract retries where `attemptBaseSha` still matches that failed attempt's `attemptBaseSha`), the controller automatically pre-restores validated in-scope `A`/`M`/`D` edits from `attemptBaseSha..<attemptRef>` into `<workerWt>`'s working tree (leaving `HEAD` and index at `attemptBaseSha`, falling back cleanly if restoration conflicts) while still providing the pinned ref for inspection—eliminating fragile LLM `git checkout` recovery and unnecessary full rewrites.
- **Resolvable `rebase_conflict` & post-merge retry handoff:** Step 2 resets `<verifyWt>` with `git clean -fdx` (excluding clean preserved `node_modules` and `contract_review`-approved ignored `preserveVerifyCachePaths`) so stale `.gitignore`d build outputs never leak across tasks while incremental toolchain caches stay warm, runs 3-way `--squash` merge with `-c merge.renames=false` (preventing spurious ORT rename conflicts across disjoint `ownedPaths`), bounces empty post-squash merges cleanly via `git diff --cached --quiet`, eliminates intermediate rebase conflicts across a worker's trial-and-error commits, and never leaves `<workerWt>` in a mid-rebase detached `HEAD` or mutates `refs/heads/troop/<runId>/integration`. On **every** 3-way conflict, pinning `workerHeadSha` at `refs/troop/<runId>/attempts/<taskId>/<attempt>` and (on retry or `/troop retry`) advancing `<workerWt>`'s branch cleanly to `expectedIntegrationSha` (**updating `attemptBaseSha = expectedIntegrationSha`**) ensures the retry worker sees the exact conflicting integration state, has its prior attempt + conflict hunks/incoming diff available, and commits atop `expectedIntegrationSha` so the next Step 2 merge can succeed. When bouncing from Step 3 (whose dirty check explicitly excludes recorded `syntheticPaths`) or Step 4, `<workerWt>`'s branch is updated to `candidateCommitSha` so the retry reproduces the exact post-merge failure locally.
- **Split verification prevents cross-cutting refactor deadlocks:** Separating fast/incremental `perMergeVerifyCommands` from full-repo `finalVerifyCommands`, combined with `contract_review`-approved `TaskNode.skipPerMergeVerify`, allows an early task that intentionally changes a shared type/interface ahead of downstream caller tasks to pass Step 3 without deadlocking the merge queue, while `verifying_final` enforces the complete suite before `completed` (with `/troop diagnose` available on `final_verify_failed`).
- **Bounded, DAG- and proposal-aware adversarial review with structured escalation & fail-closed fallback:** Running `troop-verifier` at `<verifyWt>` (repo-root `cwd`)—bounded by `RunConfig.verifierToolBudget` (default `{ soft: 12, hard: 20 }`, keeping `structured_output` unblocked) so an over-eager verifier can never stall the serialized merge lane, and optionally skippable on narrow mechanical/test-only tasks via `contract_review`-approved `TaskNode.skipVerifier`—with the compact DAG ownership map (`id`, `title`, `status`, `ownedPaths`), `skipPerMergeVerify`, the task's pending `ProposedTask`s, blackboard entries (committed + attempt provisional), and prior `VerifierVerdict.blockers` prevents `troop-verifier` from deadlocking on downstream wiring tasks, rejecting properly deferred out-of-scope follow-ups, or flip-flopping on style. When a contract flaw or upstream integrated bug makes acceptance impossible within `task.ownedPaths`, `troop-verifier` can return a structured `VerifierVerdict.escalation` (`contract_gap` -> `contract_amendment`; `upstream_bug` -> `verifier_escalation`, taking precedence over any `blockers` when `pass === false`) without burning a task retry or tripping `verifier_error`; on `verifier_escalation`, `/troop add-task --before <taskId>` or `/troop diagnose` attaches remediation tasks ahead of the held `queued_for_merge` task so the merge lane waits for the fix before re-verifying (without triggering backpressure deadlock). Malformed or out-of-scope `blockers` (or `pass: true` with `blockers`/`escalation`) trigger bounded verifier retries (`maxVerifierRetries`, default `1`) with schema/scope feedback and escalate to `paused` (`pauseReason: "verifier_error"`) rather than silently auto-passing.

### RunnerAdapter, Role Capabilities & pi-subagents Integration

Orchestration logic depends only on a Git-agnostic session execution interface:

```typescript
export interface TroopExtensionBinding {
  runId: string;
  taskId: string;
  attempt: number;
  token: string;                            // per-attempt random bearer token validated by controller
  transport: "in_process" | "unix_socket";
  socketPath?: string;                      // short runtime/cache path when transport === "unix_socket"
}

export interface SpawnRequest {
  ownerRunId: string;                     // SwarmRun.id
  nodeId: string;                         // logical attempt id, e.g. "t1:work:1"
  requestId: string;                      // persisted pre-spawn UUID
  agent: "troop-scout" | "troop-worker" | "troop-verifier";
  task: string;
  cwd: string;                            // WorktreeManager-supplied <worktreeRoot> (repo-root coordinates)
  context: "fresh";                       // explicit to defeat global fork defaults
  label?: string;
  model?: string;                         // resolved from config.roleModels?.[agent]
  thinking?: string;                      // resolved from config.roleModels?.[agent]
  outputSchema?: Record<string, unknown>; // structured JSON output for scout/verifier
  toolBudget?: { soft?: number; hard: number; block?: string[] | "*" }; // bounded exploration cap (scoutToolBudget, verifierToolBudget)
  troopBinding?: TroopExtensionBinding;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  turns?: number;
}

export interface RunnerStatusSnapshot {
  runId: string;
  state: "queued" | "running" | "completed" | "failed" | "stopped" | "unknown";
  usage?: RunUsage;
}

export interface RunnerEvent {
  type: "started" | "progress" | "completed" | "failed" | "stopped";
  runId: string;
  requestId?: string;
  nodeId?: string;
  output?: string;
  structuredOutput?: unknown;
  error?: string;
  usage?: RunUsage;                       // per-attempt usage (never session-global)
}

export interface RunnerAdapter {
  readonly name: string;
  readonly supportsSteer: boolean;
  isAvailable(): Promise<boolean>;
  spawn(req: SpawnRequest): Promise<{ runId: string }>;
  status(runIdOrAlias: string): Promise<RunnerStatusSnapshot>;
  steer(runId: string, message: string): Promise<void>;
  stop(runId: string): Promise<void>;
  onEvent(handler: (event: RunnerEvent) => void): () => void;
}
```

#### Execution Modes & Parent-Wake Suppression in `PiSubagentsAdapter`

In `pi-subagents@0.90.0`, every detached RPC `spawn` (`subagents:rpc:v1:request`) runs `async: true` and delivers a `customType: "subagent-notify"` message with `triggerTurn: true` (plus a second `agent_before_settle` reminder turn if unacknowledged) upon child completion. Across a 10-task DAG (~20–25 worker and verifier spawns), detached RPC `spawn` would wake the parent LLM ~20–25 times mid-orchestration, burning parent tokens and racing the state machine.

`PiSubagentsAdapter` addresses this explicitly with two modes:

1. **Zero-wake `delegation` mode (`workerExecutionMode: "delegation"`, v0 default):**
   - Uses `pi-subagents/delegation` (`SUBAGENT_DELEGATION_REQUEST_EVENT` / `SUBAGENT_DELEGATION_RESPONSE_EVENT` / `:update` / `:cancel`) for `troop-scout`, `troop-verifier`, and `troop-worker`, passing `context: "fresh"`, `intercomBridge: { mode: "off" }`, `toolBudget` (mapping `RunConfig.scoutToolBudget` for `troop-scout` and `RunConfig.verifierToolBudget` for `troop-verifier` onto read/search tools while leaving `structured_output` unblocked), and `result: { kind: "structured", schema }` for `troop-scout` and `troop-verifier`.
   - Produces **zero** `subagent-notify` parent LLM wakes, works identically in interactive TUI and headless `pi -p` / SDK sessions, returns exact reconciled per-attempt `usage`, and publishes live worker status cards to FleetView via `pi-subagents/external-runs`.
   - *Trade-offs:* Shares the parent process (`/reload` interrupts active attempts, which recover cleanly as `outcome: "interrupted"`), `supportsSteer = false` (uses cancel + retry), and disables ambient child MCP extensions.
2. **Detached RPC mode (`workerExecutionMode: "rpc_detached"`, opt-in):**
   - Keeps `troop-scout` and `troop-verifier` on `pi-subagents/delegation`, while launching `troop-worker` via `subagents:rpc:v1:request` (`spawn`, `steer`, `stop`, `status`, `extensionBindings`) when process survival across `/reload`, live `steer`, or child MCP tools are required (and ready to become the default once upstream `pi-subagents` adds a `suppressNotify` flag to RPC `spawn`).
   - Subscribes on `pi.events` to the event names advertised in `ping.data.events` (`asyncComplete` and `processTerminal` drive state transitions; UI-only `jobsChanged` is used solely for coalesced 250 ms TUI redraws, never for scheduling logic, preserving headless `pi -p` compatibility).

#### Role Registration, Tool Allowlists & Capability Boundaries

During `session_start` (and on `subagents:rpc:v1:ready`, disposing on `session_shutdown`), `pi-troop` registers three locked roles via `pi-subagents:runtime-agent-register:v1`:

| Role | `tools` Allowlist | `subagentOnlyExtensions` | Key Flags |
| --- | --- | --- | --- |
| `troop-scout` | `["read", "grep", "find", "ls"]` | `[]` | `allowNestedSubagents: false`, `acceptanceRole: "read-only"`, `defaultContext: "fresh"`, `defaultAcceptance: false` |
| `troop-verifier` | `["read", "grep", "find", "ls"]` | `[]` | `allowNestedSubagents: false`, `acceptanceRole: "read-only"`, `defaultContext: "fresh"`, `defaultAcceptance: false` |
| `troop-worker` | `["read", "bash", "edit", "write", "grep", "find", "ls", "troop_blackboard_read", "troop_blackboard_post", "troop_propose_task"]` | `[troopWorkerToolsPath]` | `allowNestedSubagents: false`, `acceptanceRole: "writer"`, `defaultContext: "fresh"`, `defaultAcceptance: false` |

- **Fail-closed tool wiring & per-role model selection:** Listing the three `troop_*` tools explicitly in `troop-worker`'s `tools` array both enables them in `createAgentSession({ tools })` and causes `pi-subagents` to fail closed at `agent_start` if `troop-worker-tools.ts` fails to load. When constructing `SpawnRequest`, the controller resolves `model` and `thinking` from `RunConfig.roleModels?.[agent]` (e.g., pairing a higher-reasoning model for `troop-scout`/`troop-verifier` with a fast coding model for `troop-worker`).
- **No uncontrolled fan-out or context leaks:** `allowNestedSubagents: false` prevents workers from spawning nested subagents that bypass `maxConcurrency`, budgets, and `ownedPaths` leases. Passing explicit `context: "fresh"` (and `acceptance: false`) on every launch prevents global `defaultSubagentContext: "fork"` settings from leaking parent reasoning into workers or `troop-verifier`. During `scouting`, `pi-troop` may additionally enforce a session-scoped read-only `registerSubagentCapabilityCeiling`.

#### Threat Model & Trust Boundaries

In v0, `troop-worker` retains unsandboxed `bash` running as the same OS user and sharing `<git-common-dir>` with the parent session. Accordingly, v0's isolation controls (`ownedPaths`, `protectedPaths`, frozen commands, `troopBinding`, and single-writer controller mediation) are **reliability and safety guardrails against LLM drift, scope creep, and accidental mistakes**—**not** OS-level security containment against hostile/adversarial prompt injection or malicious repository code.

To harden these guardrails as defense-in-depth in v0:

- **Parent-memory pinning & ref integrity:** Frozen verification commands (`perMergeVerifyCommands`, `finalVerifyCommands`, `worktreeSetupCommand`, `preserveVerifyCachePaths`, initial `TaskNode.verifyCommands` / `skipPerMergeVerify` / `skipVerifier`), `protectedPaths`, and `contractSha256` are frozen by human approval at `contract_review` and **pinned in parent controller memory** (re-verified against `contracts.md` SHA-256 before every worker/verifier launch), while `SwarmRun.expectedIntegrationSha` is initialized to `baseCommit`, advanced atomically in Step 5's SQLite transaction + parent memory, and verified against `refs/heads/troop/<runId>/integration` on reload. Commands are executed without interpolating untrusted task or blackboard text, and runtime `ProposedTask`s cannot supply `verifyCommands`, `skipPerMergeVerify`, or `skipVerifier`.
- **Single-writer SQLite & authenticated bridge:** Workers never open `state.sqlite` directly; all blackboard and proposal actions traverse the parent controller with per-attempt bearer `token` validation, preventing LLM-parameter spoofing of `taskId`/`runId` and keeping SQLite strictly controller-written.
- **Post-v0 OS sandboxing:** True adversarial containment (e.g., macOS Seatbelt, Linux Bubblewrap/Landlock, or container isolation with read-only `.git` mounts and network restrictions) is tracked as post-v0 hardening.

### Budgets, Circuit Breakers & Escalation

To prevent runaway token spend or infinite retry loops:

- **Run-scoped cost accounting:** `SwarmRun.budget` aggregates `RunnerEvent.usage` strictly across child `runId`s spawned by that `SwarmRun` (including `troop-scout`, `troop-worker`, and `troop-verifier` plus any verifier retries, avoiding `pi-subagents`'s session-wide `cost` total, which includes parent turns and unrelated `/subagents` runs).
- **Hard spawn & cost ceilings:** Checked at every dispatch boundary (`spawnsUsed >= maxTotalSpawns` or `estimatedCostUsd >= maxBudgetUsd`). Exceeding either ceiling transitions the run to `paused` (`spawn_ceiling` or `budget_exceeded`) before launching new worker attempts or paid `troop-verifier` runs, allowing active workers to drain safely into `queued_for_merge`. Resuming from either ceiling uses `/troop resume [--max-budget <usd>] [--max-spawns <n>]` to raise the limit explicitly (calling plain `/troop resume` while still at or above a ceiling fails fast with an actionable hint rather than immediately re-pausing).
- **Partial-DAG failure & quiescence parking (`onTaskFailure`):** When a task exhausts `maxRetriesPerTask` and enters `failed`, its transitive dependents automatically transition to `blocked`. Under the default `"continue_independent"` policy, independent DAG branches continue executing and integrating before the run parks at quiescence (consistent with non-blocking `proposal_review`: when no active, merge-eligible, or dispatchable unheld work remains, pending proposals park with `pauseReason: "proposal_review"`—taking precedence over `task_failed` while `/troop status` surfaces both counts—and otherwise failed tasks park with `pauseReason: "task_failed"`); `"pause_immediately"` halts new dispatches right away on task failure. Operators can recover via `/troop retry <taskId>`, `/troop add-task`, or `/troop skip <taskId>`.
- **Stall detection (`stallTimeoutMs`):** If an active child produces no progress updates beyond `config.stallTimeoutMs` (default `300_000` ms / 5 min), the controller surfaces a TUI alert offering cancel/retry (or `steer` in `rpc_detached` mode).

## Impact Analysis

pi-troop features and components that this RFC interacts with. Check all that apply.

### Planning & Contracts

- [x] Codebase scouting & decomposition
- [x] Contract freeze (interfaces, types, conventions)
- [x] Human approval / steering checkpoints

### Task DAG & Scheduling

- [x] Task schema & dependency graph
- [x] File ownership & path leasing
- [x] Dynamic task proposals & re-planning
- [x] Retry, backoff, and escalation policies

### Blackboard & Shared State

- [x] On-disk state store & durability / crash recovery
- [x] Blackboard entries (discoveries, decisions, warnings)
- [x] Controller-mediated worker protocol (in-process bridge / local IPC)

### Worker Execution & Isolation

- [x] Git worktree lifecycle & cleanup
- [x] Worker roles, prompts, and context construction
- [x] Capability ceilings & tool permissions

### Merge & Verification Gate

- [x] Integration branch & serialized merge queue
- [x] Squash-merge & conflict resolution policy
- [x] Deterministic verifiers (build, typecheck, lint, tests)
- [x] Fresh-context adversarial validation

### Runner Backends

- [x] `RunnerAdapter` interface
- [x] `pi-subagents` RPC & workflow integration
- [ ] Alternative / direct SDK runners

### Pi Extension & UX

- [x] Commands (`/troop ...`) & child worker LLM tools (`troop_*`; parent-session control is slash-command-driven in v0)
- [x] TUI widgets & live status views
- [x] Configuration & budgets

## Operations

### Performance & Cost

- **Token multiplier:** Expect roughly 1.5x–2.5x total tokens vs. a single ideal session due to fresh-context verification and contract prompt framing, offset by avoiding 100k+ degraded contexts, suppressing parent-wake chatter via `pi-subagents/delegation`, tuning `roleModels` per role, bounding verifier exploration via `verifierToolBudget` (plus optional `contract_review`-approved `skipVerifier` on narrow mechanical/test-only tasks), and cutting wall-clock latency via 3–6x parallelism.
- **Concurrency & backpressure sweet spot:** Default `maxConcurrency = 4` (capping active `running` workers only; `troop-verifier` runs independently on the serialized merge lane, bounded by `verifierToolBudget` so an over-eager verifier never stalls merge throughput). `maxQueuedForMerge` (default `maxConcurrency`) applies backpressure so fast workers do not pile up stale branches behind the serialized merge lane. Beyond ~8 concurrent workers, serialized candidate verification (`<verifyWt>` checks + `troop-verifier`) becomes the throughput bottleneck on most repositories.
- **Disk overhead, persistent cache & incremental `<verifyWt>` caches:** One external worktree per active/bounced worker plus one persistent `<verifyWt>` per active run (and ephemeral `<scoutWt>` pruned immediately after scouting), allocated under persistent cache storage (`~/.cache/pi-troop/worktrees` on Linux, `~/Library/Caches/pi-troop/worktrees` on macOS) so OS temp cleaners never wipe paused runs overnight. Dependency provisioning prefers `worktreeSetupCommand` when set (mandatory for workspace symlinks and dependency-manifest edits/divergence) and otherwise uses filesystem Copy-on-Write clones (`cp -c -R` on macOS APFS / `cp --reflink=always` on Linux Btrfs/XFS) so parallel worktrees never race on shared `node_modules/.cache` or mutate `<repoRoot>/node_modules`. In `<verifyWt>`, `preserveVerifyCachePaths` preserves `contract_review`-approved Git-ignored incremental build/env caches (e.g., Rust `target`, Python `.venv`, `.turbo`) across `git clean -fdx` resets so non-Node and monorepo toolchains avoid cold rebuilds between merges. Worker worktrees are pruned immediately upon `integrated` or `/troop clean`.

### Observability

- **Run artifacts & single-active-run scope:** v0 allows at most one active non-terminal run per repository/Pi session, and keeps parent-session control explicitly slash-command-driven (`/troop ...`, with live `/troop proposals` arbitration supported while `running`), scoping `troop_*` LLM tools strictly to `troop-worker`. Every run persists `<repoRoot>/.pi/troop/<runId>/{state.sqlite, contracts.md, events.jsonl}` (excluded from Git tracking via `<git-common-dir>/info/exclude`).
- **TUI & FleetView visibility:** Compact `/troop` status widget showing run phase, `contractVersion`, active leases, merge-queue depth, blocked/failed nodes, pending proposals, and run-scoped USD/token spend, alongside `pi-subagents/external-runs` entries in FleetView.
- **Operator inspection & landing workflow:** Failed or paused tasks retain their worktree, branch, and structured `TaskAttempt[]` history (including `VerifierVerdict` JSON and truncated command logs) until retried (`/troop retry <taskId>`), skipped (`/troop skip <taskId>`), or cleaned up (`/troop clean`). On `final_verify_failed` or `verifier_escalation`, operators can invoke `/troop diagnose` to draft remediation tasks from diagnostics or inject tasks manually via `/troop add-task [--before <taskId>]` (holding an escalated `queued_for_merge` task until remediation integrates); on `budget_exceeded` / `spawn_ceiling`, `/troop resume --max-budget / --max-spawns` raises ceilings explicitly. Operators inspect integrated or per-task diffs safely without touching `ctx.cwd` via `/troop diff [taskId]`, and explicitly land a `completed` run's `refs/heads/troop/<runId>/integration` via `/troop apply` (fast-forward/merge/cherry-pick or branch checkout; refuses dirty `ctx.cwd` for working-tree-mutating checkout/merge/cherry-pick actions, allowing only creating an unchecked-out review branch ref when `ctx.cwd` is dirty, and never auto-pushing).

### Compatibility

- **Node.js runtime:** Requires Node `>= 24.0.0` (`"engines": { "node": ">=24.0.0" }`, verified on Node `v26.0.0`) for unflagged built-in `node:sqlite` (`DatabaseSync` with WAL support).
- **On-disk state format:** Versioned (`schemaVersion: 1` in `state.sqlite` and `events.jsonl`) from day one so future releases can migrate or fail closed cleanly.
- **`pi-subagents` compatibility:** Targets `pi-subagents >= 0.90.0` (`pi-subagents/delegation`, `pi-subagents/external-runs`, `pi-subagents:runtime-agent-register:v1`, and `ping.capabilities` probes for `rpc_detached`); degrades with actionable errors if missing or outdated.
- **Pi compatibility:** Targets `@earendil-works/pi-coding-agent >= 1.9.0` declared strictly in `peerDependencies`, with `PI_SUBAGENT_CHILD === "1"` guarding the root extension entrypoint.

## Testing

- **Unit tests:**
  - DAG cycle detection, `ProposedTask.blocks` splice demotion, atomic proposal holds, rejection of `verifyCommands`, `skipPerMergeVerify`, and `skipVerifier` on `ProposedTask`s, and automatic transitive `blocked` recomputation (including `/troop retry <taskId>` unblocking).
  - Restricted `ownedPaths` overlap algebra: exact files, subtrees `/**`, root-level `*.ts` allowed vs. root-level `**` disallowed, `<dir>/<prefix>*<suffix>` exact overlap, file-vs-directory prefix collisions for both exact files (`src/auth` vs. `src/auth/login.ts` & `src/auth/**`) and single-dir wildcards (`src/*` vs. `src/auth/**`, root `.*` vs. `.pi/**` & `.git/**`), APFS case-folding, synced `protectedPaths` defaults (`.gitignore`, `.gitmodules`, `.gitattributes`), `preserveVerifyCachePaths` validation (canonical repo-root-relative, no wildcards/`..`, outside `protectedPaths`, untracked + `.gitignore`d), and anti-starvation queue ordering + `maxQueuedForMerge` backpressure.
  - `git diff --raw -z --no-renames` parser, `protectedPaths` enforcement, `mode 160000` submodule rejection, and `mode 120000` symlink escape rejection.
  - Run-scoped budget, spawn-ceiling, `/troop resume --max-budget / --max-spawns` ceiling-raise validation, `maxInterruptionsPerTask`, `failedAttempts` vs. non-retry-consuming `"interrupted"` and `"contract_blocked"` transitions, `maxConcurrency` verifier merge-lane independence, `ScoutDraft` schema validation (`swarmRecommendation`, `suggestedPreserveVerifyCachePaths`, `skipVerifier`) + `scoutToolBudget` / `verifierToolBudget` wiring, and single-active-run-per-repo enforcement.
- **Deterministic simulation tests:**
  - In-memory `FakeRunnerAdapter` + real single-writer `state.sqlite` exercising parallel waves (including Wave-0 foundation task dependencies), continuous lease retention across `verifying` bounces, unleased zero-commit `<workerWt>` advancement to current `integration` on re-dispatch, `perMergeVerifyCommands` vs. `finalVerifyCommands` split + `skipPerMergeVerify` on cross-cutting refactors + `skipVerifier` bypassing Step 4 directly to Step 5 while still running Step 1–3 and `verifying_final`, `BlackboardEntry.status` transitions (`provisional` -> `committed` on integrate, `provisional` -> `discarded` on failed/interrupted/`contract_blocked` rollback while preserving `contract_blocker` entries until `/troop amend` resolves them + appends a committed amendment entry, filtered default reads), atomic `ProposedTask.blocks` holds eliminating dispatch races (plus Stage 1 structural rejection releasing holds, Stage 1 re-validation at `/troop proposals approve`, non-blocking `proposal_review` keeping unrelated independent branches running while holding `blocks` targets + live `/troop proposals approve|reject` while `running` + parking cleanly at quiescence before `verifying_final` under **both** `human_gate` and `auto_admit` non-spliceable fallback, and quiescence precedence when both pending proposals and failed tasks exist), immediate `contract_blocker` halt via controller write bridge + stale `v1` settlement across **both** `queued_for_merge` and leased retrying `ready` tasks (whitelisting vs. `"contract_blocked"` bounce with lease release & provisional/proposal cleanup, plus `/troop retry` stale-contract reset on `failed` tasks) after `v2` amendment, retry prompt packet preservation across intervening `"interrupted"` attempts and clearing after `"contract_blocked"`, `verifier_escalation` recovery via `/troop add-task --before <taskId>` without livelock or `maxQueuedForMerge` backpressure deadlock, and partial-DAG failure draining.
- **Integration tests:**
  - Temporary Git repositories (including monorepo subdirectory `subdirPrefix` runs and workspace symlinks) testing `WorktreeManager` persistent cache paths, `.git/info/exclude` hygiene, unified repo-root `cwd` for all agent roles vs. `<commandCwd>` / `<verifyWtCommandCwd>` for verify/setup commands, `troop-scout` detached worktree parity at `baseCommit` despite dirty `ctx.cwd`, tiered `node_modules` isolation (CoW clone avoiding concurrent `.cache` races / `<repoRoot>` mutation; workspace-symlink and dependency-manifest divergence forcing `worktreeSetupCommand`; `"auto"` prompt on non-reflink filesystems), `<verifyWt>` `git clean -fdx` wiping stale `.gitignore`d build outputs (including nested directories sharing a preserved cache's basename) while preserving root-anchored `-e /<path>` clean `node_modules` and approved ignored `preserveVerifyCachePaths` (e.g., `target`, `.turbo`), unified worker rollbacks + `syntheticPaths` / `worktreeSetupCommand` restoration before every retry/post-interrupt attempt, Step 0 `HEAD` branch attachment + `attemptBaseSha` ancestor assertion + `--no-verify` / `-c commit.gpgsign=false` + fallback author/committer identity + `verifiedIntegrationSha`/`contractVersion` no-op retry guard (including across advancing integration tips, whitelisted `v2` amendments, and intervening `"interrupted"` runs), Step 1 `scope_violation` attempt-ref preservation (`refs/troop/<runId>/attempts/<taskId>/<n>`, including terminal `failed` + later `/troop retry`), clean reset to `attemptBaseSha`, and controller pre-restoration of validated in-scope `A`/`M`/`D` edits at retry dispatch (keeping `HEAD = attemptBaseSha`, surviving `/reload` re-dispatch, and falling back cleanly on path conflict), Step 2 `<verifyWt>` `-c merge.renames=false` `--squash` 3-way merge + empty-squash `worker_error` bounce + `rebase_conflict` advance to `expectedIntegrationSha` (**updating `attemptBaseSha`**) with pinned attempt ref, Step 3 dirty-tree check excluding recorded `syntheticPaths`, and Step 5 `git update-ref` CAS fast-forward updating `SwarmRun.expectedIntegrationSha`.
  - Single-writer controller bridge tests covering concurrent in-process `delegation` tool calls and authenticated `rpc_detached` Unix domain socket IPC (per-attempt bearer `token` validation, stale-attempt rejection, short `sun_path` socket location, and `/reload` socket reconnect).
- **Fault-injection / failure-mode tests:**
  - Controller crash mid-merge in `<verifyWt>` (`verifying -> queued_for_merge` reset) and post-`git update-ref` / pre-SQLite commit (`candidateCommitSha` ancestor recovery to `integrated` updating `SwarmRun.expectedIntegrationSha` with atomic provisional commit + proposal arbitration), plus state-specific cold-start recovery (preserving existing `paused` `pauseReason`, keeping `contract_review` in `contract_review`, and safely reverting/aborting interrupted `scouting`).
  - `/reload` interrupting in-process `delegation` workers (`outcome: "interrupted"` discarding provisional blackboard entries & pending proposals without burning `maxRetriesPerTask`), lost RPC spawn reply correlation via `rpc-spawn-<requestId>`, and `contracts.md` SHA-256 + `SwarmRun.expectedIntegrationSha` tamper detection against parent-memory pins.
  - Malformed or out-of-scope `VerifierVerdict` (including `pass: true` with `blockers`/`escalation`) bounded retry (`maxVerifierRetries`) escalating cleanly to `paused` (`pauseReason: "verifier_error"`), structured `VerifierVerdict.escalation` precedence & routing (`contract_gap` -> `contract_amendment`, `upstream_bug` -> `verifier_escalation`) without consuming task retries, `/troop diagnose` remediation drafting on `final_verify_failed` and `verifier_escalation`, `troop-verifier` visibility of pending `ProposedTask`s + provisional blackboard entries, and `ProposedTask` / blackboard rate-cap enforcement.
- **Real-repository dogfooding:**
  - Execute `pi-troop` on 2–3 real multi-file TypeScript refactors (including `pi-troop` itself and a cross-cutting type refactor using `skipPerMergeVerify` + `finalVerifyCommands`) and measure token multiplier, merge conflict bounce rate, and fresh-verifier catch rate.

## Rollout

Delivery is staged in **two phases** with an **early-dogfood priority** so the core contract-first swarm loop—especially `troop-scout` decomposition quality, Wave-0 compiler-verified interface contracts, `ownedPaths` granularity, and `verifierToolBudget` latency—is validated end-to-end on real codebases before polishing secondary UX conveniences or enabling dynamic mid-flight graph mutation and detached RPC workers:

- **Phase 1 — Core Loop & Dogfooding (Milestones 1, 2, 3a, 4a):**
  - **Milestone 1 (Core Engine, Single-Writer SQLite Store & Simulation):** Parent-exclusive `state.sqlite` WAL schema, orthogonal Run/Task state machines, restricted `ownedPaths` + `protectedPaths` lease scheduler with `maxQueuedForMerge` backpressure, `RunnerAdapter` seam (`roleModels`), and deterministic + fault-injection simulation suite.
  - **Milestone 2 (`WorktreeManager`, `PiSubagentsAdapter` & Serialized Merge Queue):** Persistent cache worktrees (`<scoutWt>`, `<workerWt>`, `<verifyWt>`) with unified repo-root agent `cwd` vs. `<commandCwd>`, `worktreeSetupCommand` + APFS/Btrfs CoW dependency isolation (with secondary non-reflink fallback prompts deferred to M4a) + `preserveVerifyCachePaths` + `syntheticPaths` retry restoration, Step 0–5 squash-merge pipeline (split `perMergeVerifyCommands` / `finalVerifyCommands`, `skipPerMergeVerify`, `skipVerifier`, `attemptBaseSha` ancestor check, `-c merge.renames=false`, `syntheticPaths`-excluded dirty check, commit hygiene, work-preserving `scope_violation` in-scope pre-restoration / `rebase_conflict` attempt-ref handoffs, `git update-ref` CAS), crash/reload reconciliation, and zero-wake `pi-subagents/delegation` + `external-runs` integration.
  - **Milestone 3a (Core Blackboard Bridge, Prompt Contracts & Fresh Verifier):** `PI_SUBAGENT_CHILD` root guard, `ScoutDraft` (`swarmRecommendation`, `scoutToolBudget`, Wave-0 foundation task guidance) + initial/retry worker prompt builders (including local pre-verification and retry packet survival across `"interrupted"`), `troop-worker-tools.ts` over in-process controller bridge (`troop_blackboard_read` / `troop_blackboard_post` with `provisional`/`committed`/`discarded` lifecycle), and bounded (`verifierToolBudget`) structured `troop-verifier` gate with `VerifierVerdict.escalation` (`contract_amendment` / `verifier_escalation`; in Phase 1, `contract_amendment` pauses with diagnostics for manual `/troop add-task` / `/troop resume` / `/troop abort` until `/troop amend` lands in Phase 2) and `maxVerifierRetries` -> `verifier_error` escalation. *Run an initial 3–4 task vertical-slice dogfood test immediately upon M3a completion to validate scout decomposition and verifier latency before polishing M4a ergonomics.*
  - **Milestone 4a (Core Planning UX, Commands & TUI):** Interactive `contract_review` gate (including `swarmRecommendation` single-agent exit, `contract_review -> scouting` revision loop, `$EDITOR` editing of `contracts.md` / DAG, and non-reflink `"auto"` setup prompts), `/troop plan|run|status|diff|apply|pause|resume|retry|add-task|diagnose|skip|fail|abort|clean` (including `--before <taskId>` on `/troop add-task`, and `--max-budget` / `--max-spawns` on `/troop resume`), single-active-run guard, and TUI status widget. *Dogfood Phase 1 on 2–3 real TypeScript refactors before advancing to Phase 2.*
- **Phase 2 — Adaptive Mid-Flight Extensions (Milestones 3b, 4b):**
  - **Milestone 3b (Proposals, Splicing & Contract Amendments):** `troop_propose_task` with atomic `blocks` proposal holds, non-blocking `human_gate` (holding affected `blocks` targets while continuing unrelated branches and supporting live `/troop proposals` arbitration before parking at quiescence) and opt-in `auto_admit` splicing (with the same non-blocking fallback on leased/terminal/blocked targets), immediate `contract_blocker` interception (`contract_blocked` outcome), `contractVersion` / `integratedContractVersion` tracking, and scout-drafted mid-run `contract_amendment`.
  - **Milestone 4b (Amendment/Proposal CLI & Detached RPC):** `/troop proposals` (live and paused) and `/troop amend` interactive workflows, plus opt-in `workerExecutionMode: "rpc_detached"` backed by the authenticated local Unix domain socket IPC bridge.

## Alternatives

1. **Pure Blackboard (no upfront contract freeze or DAG):**
   - *Rejected as primary model:* Works for open-ended research, but parallel coding workers diverge on types, error semantics, and boundaries, pushing high-cost semantic conflicts into merge time.
2. **Pure Static Orchestrator (no blackboard or dynamic `blocks` proposals):**
   - *Rejected:* Real codebases hide call sites and invariants until deep implementation files are read. Without blackboard notes and DAG splicing before final wiring tasks, workers either duplicate edits out of scope or ship incomplete refactors.
3. **Peer-to-Peer Agent Chat:**
   - *Rejected:* High token overhead, non-deterministic conversational loops, and poor auditability compared to SQLite artifacts + deterministic verification.
4. **Delegating Worktrees to `pi-subagents` (`worktree: true`):**
   - *Rejected:* `pi-subagents` tears down worktrees immediately on child exit (before parent merge/verification), rejects dirty user checkouts in `ctx.cwd`, and branches from `HEAD` rather than an unchecked-out integration ref. Owning `WorktreeManager` in `pi-troop` keeps `RunnerAdapter` clean and preserves failed/bounced worktrees across retries.
5. **Standalone Process Runner (skipping `pi-subagents`):**
   - *Rejected for v0:* Rebuilding session execution, model resolution, tool sandboxing, and FleetView would delay validating the coordination plane. `RunnerAdapter` preserves this escape hatch for future backends.
6. **Direct Multi-Writer Child SQLite Connections, JSON Lockfiles, or CLI Blackboard Wrapper:**
   - *Rejected for v0:* Direct child `DatabaseSync` connections contradict single-writer ownership, introduce cross-process `SQLITE_BUSY` contention, risk freezing the Node.js / Pi TUI event loop on synchronous `busy_timeout` waits, and lose instant `contract_blocker` notifications; shell CLI wrappers add quoting fragility and prompt-spoofable `taskId`s. Funneling `troop-worker-tools.ts` through the parent controller (in-process bridge for `delegation`; authenticated Unix domain socket for `rpc_detached`) keeps `state.sqlite` strictly single-writer with zero contention and event-driven control.

## Open Questions

1. **Upstream `suppressNotify` flag on `pi-subagents` RPC `spawn`:** Adding an opt-out for `subagent-notify` (`triggerTurn: true`) on `subagents:rpc:v1:request` `spawn` would let `workerExecutionMode: "rpc_detached"` gain detached `/reload` survival, live `steer`, and child MCP support with zero spurious parent LLM wakes.
2. **Post-v0 OS-level worker sandboxing:** Which lightweight sandbox profile (macOS Seatbelt, Linux Bubblewrap/Landlock, or container runtime) best isolates `troop-worker`'s `bash` tool—mounting `<git-common-dir>` read-only or restricting writes strictly to `<workerWt>`—so v0's LLM-drift guardrails can graduate into adversarial containment?
3. **Architect-assisted proposal arbitration (`proposalPolicy: "architect_assisted"`):** Post-v0, should an optional read-only architect pass automatically deduplicate or fold overlapping `ProposedTask`s into existing `pending` tasks when no frozen contract changes?
4. **Post-v0 Best-of-N tournament escalation:** For stubborn tasks that fail deterministic verification repeatedly, what branch/worktree sub-leasing model (`troop/<runId>/tasks/<taskId>-cand-<k>`) best supports parallel candidate competition without complicating v0's 1:1 `TaskNode` ownership invariant?
5. **Dynamic lease expansion (`troop_request_lease`):** Post-v0, should workers be able to request a narrow, human-gated or uncontested lease expansion for a single non-protected file (e.g., a shared test helper) instead of spawning a separate `ProposedTask` + merge/verify cycle?
6. **Parent-session conversational LLM tools:** Post-v0, should `pi-troop` expose read-only (or confirmation-gated) parent-session tools (`troop_inspect`, `troop_diagnose`) so users can converse with the main Pi assistant about active/paused runs rather than relying solely on `/troop` slash commands?

## References

- [pi-subagents Extension & Integration API](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)
- [Anthropic: How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Why Do Multi-Agent LLM Systems Fail? (MAST Taxonomy)](https://arxiv.org/abs/2503.13657)
- [SlateDB RFC Process & Template](https://github.com/slatedb/slatedb/blob/main/rfcs/0000-template.md)

## Updates

- **2026-12-10 (Draft v0.5 — Practical Throughput, Non-Blocking Review & Toolchain Hardening):** Added `RunConfig.verifierToolBudget` (default `{ soft: 12, hard: 20 }`, wired via `SpawnRequest.toolBudget` keeping `structured_output` unblocked) to bound serialized merge-lane latency and optional `contract_review`-only `TaskNode.skipVerifier` (pinned in parent memory and forbidden on `ProposedTask`s) for narrow mechanical/test-only tasks; changed `proposal_review` under `human_gate` and `auto_admit` non-spliceable fallback to hold only spliceable `blocks` targets with a TUI alert and live `/troop proposals` arbitration while unrelated independent branches keep running (parking cleanly at quiescence before `verifying_final`, with documented quiescence precedence over `task_failed`); added `RunConfig.preserveVerifyCachePaths` (validated canonical, untracked, Git-ignored paths like `target`, `.venv`, `.turbo`) so `<verifyWt>` `git clean -fdx` preserves non-Node and incremental build caches across merges; added `ScoutDraft.swarmRecommendation` (surfacing low-parallelism single-agent exits at `contract_review`) and Wave-0 compiler-verified foundation task guidance; upgraded `scope_violation` retry handoffs so the controller pre-restores validated in-scope `A`/`M`/`D` working-tree edits from `attemptBaseSha..<attemptRef>` at retry dispatch (preserving `HEAD = attemptBaseSha` with clean fallback); clarified v0's slash-command-driven parent UX vs. child-only `troop_*` LLM tools; added an early M3a dogfood checkpoint to Rollout; and logged dynamic lease expansion (`troop_request_lease`) and parent-session conversational LLM tools in Open Questions.
- **2026-12-10 (Draft v0.4 — Round 3 Consistency, Git & LLM-Interface Hardening):** Unified monorepo agent execution on `<worktreeRoot>` (keeping `<commandCwd>` / `<verifyWtCommandCwd>` on `subdirPrefix`) to eliminate `ownedPaths`/`git diff` coordinate mismatches; extended `/troop amend` stale-`v1` settlement to cover retrying leased `ready` tasks (resolving `"contract_blocker"` entries + adding unleased zero-commit advancement on re-dispatch and stale-contract `/troop retry` resets); unified leased/terminal/blocked `blocks` target escalation to `proposal_review` under both `human_gate` and `auto_admit` (with Stage 1 re-validation at `/troop proposals approve`); preserved `scope_violation` and `rebase_conflict` attempt work via `refs/troop/<runId>/attempts/<taskId>/<attempt>` on all outcomes (including terminal `failed`) and updated `attemptBaseSha = expectedIntegrationSha` on `rebase_conflict`; replaced direct `<repoRoot>/node_modules` symlinking default with tiered `worktreeSetupCommand` / CoW clone isolation (`worktreeNodeModulesMode`), `<verifyWt>` `git clean -fdx` artifact isolation, and unified clean worker rollbacks; tightened Step 0–3 Git invariants (`attemptBaseSha` ancestor check, `contractVersion`-aware no-op guard, `-c merge.renames=false`, empty-squash `worker_error` check, `syntheticPaths`-excluded Step 3 dirty check); added `SwarmRun.expectedIntegrationSha`, state-specific cold-start recovery (preserving existing `paused` `pauseReason` and `contract_review`/`scouting` invariants), structured `VerifierVerdict.escalation` with precedence + `/troop add-task --before <taskId>` & merge-eligible backpressure (eliminating `verifier_escalation` livelock/deadlock), `/troop diagnose` remediation drafting on `final_verify_failed`/`verifier_escalation`, `/troop resume --max-budget / --max-spawns`, and the `Scouting, Contract Schema & Worker Context Construction` specification (`ScoutDraft`, `scoutToolBudget` wired via `SpawnRequest.toolBudget` to `pi-subagents/delegation`, `contracts.md` structure, and initial/retry worker prompts with local pre-verification and retry-packet preservation across `"interrupted"`).
- **2026-12-10 (Draft v0.3 — Round 2 Architecture & Edge-Case Hardening):** Split verification into `perMergeVerifyCommands` vs. `finalVerifyCommands` plus `contract_review`-only `TaskNode.skipPerMergeVerify`; eliminated monorepo workspace and dependency-manifest `node_modules` symlink traps; moved `troop-scout` into a clean detached worktree at `baseCommit` (or current integration tip for `/troop amend`); hardened Step 0–2 Git edge cases (retry `syntheticPaths`/`worktreeSetupCommand` restoration, clean `scope_violation` & `rebase_conflict` retry handoffs, Step 0 no-op retry guard, `HEAD` branch assertion, `--no-verify`/`commit.gpgsign=false` + fallback identity, `mode 160000` submodule rejection); documented the v0 threat model (guardrails vs. OS sandboxing with parent-memory pinning) and funneled `troop_*` worker tools through a strictly single-writer parent controller bridge (in-process for `delegation`, authenticated Unix socket for `rpc_detached`); tightened protocol state machines (`provisional`/`committed`/`discarded` blackboard visibility, non-retry-consuming `contract_blocked` + `contractVersion`/`integratedContractVersion` tracking, atomic `ProposedTask.blocks` holds + verifier visibility + `auto_admit` fallback, `maxVerifierRetries` -> `verifier_error` escalation, exact `ownedPaths` file-vs-dir/wildcard overlap & synced `protectedPaths`); completed `RunConfig` (`maxInterruptionsPerTask`, `stallTimeoutMs`, `maxVerifierRetries`, `maxQueuedForMerge`, `roleModels`), single-active-run scope, persistent cache worktree paths, operator CLI commands (`/troop retry`, `/troop add-task`, `/troop diff`, `/troop apply`, `contract_review -> scouting` / `$EDITOR` loop), and two-phase rollout staging.
- **2026-12-10 (Draft v0.2 — Round 1 Architecture & Runtime Hardening):** Resolved v0 design decisions for `node:sqlite` WAL state storage, `pi-troop`-owned `WorktreeManager` + dedicated detached verification worktree (`git update-ref` CAS), orthogonal Run/Task state machines with crash/`/reload` reconciliation, continuous `ownedPaths` lease retention over restricted decidable path grammar + `protectedPaths`, authenticated `troop-worker-tools` child extension (`<worktreeGitDir>/pi-troop-binding.json`), `ProposedTask.blocks` DAG splicing, structured DAG-aware `VerifierVerdict`, and zero-wake `pi-subagents/delegation` default execution.
- **Initial Draft:** Created alongside `pi-troop` repository bootstrap.
