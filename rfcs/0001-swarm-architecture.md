# RFC-0001: pi-hive Core Swarm Architecture (Contract-First DAG + Blackboard + Verify Queue)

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
  - [Worktree Ownership & Git Layout](#worktree-ownership--git-layout)
  - [File Ownership & Path Leasing](#file-ownership--path-leasing)
  - [Cross-Process Blackboard, Proposals & Contract Amendments](#cross-process-blackboard-proposals--contract-amendments)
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

This RFC defines the v0 architecture for `pi-hive`, a Pi extension for orchestrating multi-agent coding swarms on large implementation splits, cross-cutting refactors, and structured verification. Rather than using unstructured peer-to-peer chat or a purely static planner, `pi-hive` combines three complementary mechanisms: an upfront **contract freeze** over a task **DAG**, a transactional **SQLite WAL blackboard** for runtime discoveries and gated task proposals, and a **serialized merge and verification queue** guarded by deterministic checks plus a fresh-context adversarial validator inside a dedicated clean verification worktree. `pi-hive` owns Git worktree lifecycles directly via `WorktreeManager`, while session execution is decoupled behind a pure `RunnerAdapter` interface backed initially by `pi-subagents`.

## Motivation

Large implementations and codebase-wide refactors hit two opposite failure modes today:

1. **Single-agent saturation:** One coding session scanning dozens of files, applying edits, debugging failures, and verifying everything accumulates 50k–150k tokens of noisy context. Recall degrades, edits slow down sequentially, and the same session that rationalized a shortcut is also the one reviewing it.
2. **Unstructured multi-agent chaos:** Naively spawning parallel agents without shared contracts or merge gates leads to divergent abstractions, overlapping file edits, semantic merge conflicts, hallucination reinforcement across peer chat, and 5–10x token burn for worse outcomes than a single agent.

Recent multi-agent engineering research and production findings point to a narrower sweet spot: isolate worker context windows, lock shared interfaces before fanning out, coordinate through durable shared artifacts rather than chat, and let deterministic checks + fresh-context verifiers gate integration.

`pi-subagents` already provides robust low-level execution primitives (in-process structured delegation, detached child runners, runtime agent registration, capability ceilings, and FleetView observability), but intentionally leaves task graphs, multi-step worktree retention, shared transactional state, file leasing, and merge/verification policy out of scope. `pi-hive` owns that coordination plane.

## Goals

- Enable reliable parallel execution of **3–12 concurrent coding workers** on large feature splits and refactors without overlapping file corruption or user-checkout interference.
- Prevent architectural drift across parallel workers via an explicit **contract freeze** (`contracts.md` + frozen verification commands) before execution starts.
- Allow safe mid-flight adaptation when workers uncover hidden call sites or constraints, using a cross-process **blackboard**, DAG-splicing task proposals (`blocks`), and human-gated contract amendments.
- Guarantee that every integrated change passes **strict path-scope checks**, **deterministic verification** (build/typecheck/lint/tests), and **fresh-context adversarial review** before advancing the integration ref.
- Persist all swarm state transactionally on disk (`node:sqlite` WAL + Git refs) so runs are inspectable, auditable, and deterministically resumable after crashes or `/reload`.
- Decouple orchestration and Git mechanics from session spawning via a pure `RunnerAdapter` seam, defaulting in v0 to zero-wake `pi-subagents/delegation` while supporting detached RPC execution.

## Non-Goals

- Supporting 100+ ephemeral micro-agents or sub-second evolutionary loops in v0.
- Unstructured peer-to-peer agent chat rooms or LLM majority-voting consensus.
- Best-of-N parallel candidate retries for a single task in v0 (deferred to preserve the 1:1 `TaskNode -> activeRunId / worktreeBranch` ownership invariant and avoid linear token multiplication).
- Distributed multi-machine execution or remote container scheduling.
- Replacing `pi-subagents` as a general-purpose subagent runner.
- Automatic pushing to remote branches or bypassing human review on the final integration branch.

## Design

### Architecture Overview

```text
+-----------------------------------------------------------------------------+
| Parent Pi Session (pi-hive extension; disabled when PI_SUBAGENT_CHILD="1")  |
|                                                                             |
|  /hive commands & TUI         Hive Controller (Deterministic State Machine) |
|         |                        |              |               |           |
|         v                        v              v               v           |
|  FleetView external-runs   DAG & Lease    Merge/Verify    Budget & Crash    |
|  + /hive status widget      Scheduler        Queue         Reconciler       |
|                                  |              |                           |
|                                  v              v                           |
|                            RunnerAdapter   WorktreeManager                  |
|                        (PiSubagentsAdapter)     |                           |
+----------------------------------+--------------+---------------------------+
                                   |              |
       pi-subagents/delegation     |              | git worktree / merge --squash
       (or opt-in RPC spawn)       |              | + pi.exec verifyCommands
                                   v              v
+----------------------------------+  +---------------------------------------+
| On-Disk Run Store                |  | pi-hive Managed Git Worktrees & Refs  |
| <repoRoot>/.pi/hive/<runId>/     |  | (external dir; ctx.cwd untouched)     |
|  - state.sqlite (node:sqlite WAL)|<-|  worker wt: hive/<runId>/tasks/t1     |
|  - contracts.md (frozen, v1..vN) |  |  worker wt: hive/<runId>/tasks/t2     |
|  - events.jsonl (audit stream)   |  |  verify wt: detached candidate HEAD   |
| (excluded via .git/info/exclude) |  |  ref: refs/heads/hive/<runId>/integration
+----------------------------------+  +---------------------------------------+
```

Key architectural boundaries:

1. **Single-writer controller:** The parent controller is the sole writer to DAG scheduling state, lease transitions, and Git refs. Workers only edit files inside their assigned worktree and append bounded entries/proposals to SQLite via authenticated child tools.
2. **User checkout isolation:** `refs/heads/hive/<runId>/integration` is maintained as an **unchecked-out branch ref** and never checked out in `ctx.cwd`. All merges, deterministic checks, and verifier passes run inside external `pi-hive`-managed worktrees, so the user's active working tree (even if dirty) is never touched.
3. **Child extension guard:** Because detached `pi-subagents` runners load ambient package extensions declared in `package.json`, `pi-hive`'s root `extensions/index.ts` exits immediately when `process.env.PI_SUBAGENT_CHILD === "1"`. Workers instead receive only a dedicated child tool extension (`extensions/hive-worker-tools.ts`) registered via `subagentOnlyExtensions`.

### State Machines & Crash Recovery

Run state and per-task state are modeled as orthogonal state machines so partial-DAG failures, pauses, and merge-queue retries never conflate run-level and node-level transitions.

#### Run State Machine (`RunStatus`)

```text
  scouting ──► contract_review (human freezes contracts.md, verifyCommands & DAG)
                     │
                     ▼
                  running ◄────────────────────────────────────────┐
                 /   │   \                                         │
    (all tasks  /    │    \ (budget / spawn cap / task_failed /    │ (/hive resume)
    integrated)▼     │     ▼ proposal_review / contract_amendment  │
     verifying_final │       / recovered / user)                   │
        │        │   │             │                               │
 (pass) │ (fail) └───┼────────────►▼                               │
        ▼            │          paused ────────────────────────────┘
    completed        │             │
                     │             ▼ (/hive fail)
                     │          failed
                     ▼
                  aborted  (reachable from any non-terminal state via /hive abort)
```

1. **Scouting & Contract Freeze (`scouting` -> `contract_review`):**
   - A read-only `hive-scout` inspects the repository and returns a structured draft containing `contracts.md` (frozen interfaces, types, invariants, naming conventions) and the initial `TaskNode[]` DAG (`dependsOn`, `ownedPaths`, `acceptanceCriteria`, and optional task-scoped `verifyCommands`).
   - At `contract_review`, the human reviews and explicitly approves `contracts.md`, all `RunConfig.verifyCommands` / `worktreeSetupCommand` / `TaskNode.verifyCommands`, and any `protectedPaths` overrides before any writer spawns.
   - Upon approval, `pi-hive` registers `.pi/hive/` in `<git-common-dir>/info/exclude`, creates `refs/heads/hive/<runId>/integration` at `baseCommit`, records `contractVersion = 1` + `contractSha256`, initializes the dedicated verification worktree, and transitions to `running`.
2. **Execution & Drain-Safe Pausing (`running` <-> `paused`):**
   - The scheduler dispatches eligible `ready` tasks up to `maxConcurrency` and processes `queued_for_merge` tasks serially.
   - On a pause trigger (`pauseReason`), the controller stops dispatching new worker attempts and paid `hive-verifier` spawns while allowing already-`running` workers to drain cleanly into `queued_for_merge` (unless `/hive pause --stop-active` or `/hive abort` is requested).
3. **Final Verification (`verifying_final` -> `completed` | `paused`):**
   - Once every non-`skipped` task is `integrated` and no pending proposals remain, `pi-hive` resets the clean verification worktree to `refs/heads/hive/<runId>/integration` and runs the full `RunConfig.verifyCommands` suite.
   - On pass, the run transitions to `completed` and reports diff stats + merge instructions. On failure, it transitions to `paused` (`pauseReason: "final_verify_failed"`) with full diagnostic output so the user can inject a remediation task and resume.

#### Task State Machine (`TaskStatus`)

```text
             (deps satisfied)              (slot + lease acquired)
   pending ───────────────────► ready ─────────────────────────────► running
     │ ▲                         │ ▲                                  │   │
     │ │ (upstream retried       │ │ (retry bounce:                   │   │ (worker completed)
     │ │  or unblocked)          │ │  failedAttempts <= maxRetries    │   ▼
     ▼ │                         │ │  or interrupted; lease KEPT)     │ queued_for_merge
   blocked                       │ └──────────────┬───────────────────┤   │
  (upstream                      │                │                   │   ▼ (head of FIFO queue)
   failed/blocked                │                │                   │ verifying
   or skipped w/o                │                │                   │  │  │  │
   unblock flag)                 │                └───────────────────┼──┘  │  │ (crash recovery:
                                 │                                    │     │  │  not yet FF'd)
                                 ▼                                    ▼     │  └──► queued_for_merge
                              skipped                             failed    │
                       (explicit /hive skip;                 (retries       ▼ (CAS update-ref OK)
                        releases lease if held)               exhausted;  integrated
                                                              lease freed) (lease freed, wt pruned)
```

Task transition invariants:

- **Retry accounting:** Let `failedAttempts` be the count of recorded `TaskAttempt`s for the task whose `outcome` is in `{"scope_violation", "rebase_conflict", "verify_cmd_failed", "verifier_rejected", "worker_error"}` (`"interrupted"` attempts do not consume retry budget). After recording a failed attempt, if `failedAttempts <= config.maxRetriesPerTask`, the task returns to `ready` (`leaseHeld = true`); if `failedAttempts > config.maxRetriesPerTask`, it transitions to `failed` (`leaseHeld = false`), preserving its worktree and logs for inspection.
- **`failed` vs. `blocked` vs. `skipped`:** `"failed"` applies strictly to tasks that exhausted their own retries (or were explicitly failed). `"blocked"` is a derived state automatically recomputed in SQLite for tasks that have at least one transitive `dependsOn` in `failed | blocked` (or `skipped` without `--unblock-dependents`). Manual `/hive skip <taskId>` defaults to blocking downstream dependents unless `--unblock-dependents` (`unblockDependentsOnSkip = true`) is passed explicitly.

#### Crash, Shutdown & `/reload` Reconciliation

On extension startup or `/reload`, `pi-hive` reconciles SQLite state against Git refs and live runner state before dispatching anything:

1. **Subscribe before probing:** `PiSubagentsAdapter` attaches its `pi.events` listeners **before** querying `RunnerAdapter.status()` so completion events arriving mid-reconciliation are never dropped.
2. **Split-brain `verifying` recovery (`candidateCommitSha`):** For any task in `verifying`:
   - If `candidateCommitSha` is recorded and `git merge-base --is-ancestor <candidateCommitSha> refs/heads/hive/<runId>/integration` holds, the CAS ref update succeeded before the crash: finalize the task to `integrated`, release `leaseHeld`, and prune its worker worktree.
   - Otherwise, hard-reset and clean the verification worktree to `refs/heads/hive/<runId>/integration`, clear `candidateCommitSha`, and return the task to `queued_for_merge` without adding a failed attempt.
3. **Lost spawn & `running` worker reconciliation:**
   - If `pendingSpawnRequestId` is set without an `activeRunId` (crash mid-RPC spawn), probe `RunnerAdapter.status("rpc-spawn-<pendingSpawnRequestId>")` to recover `activeRunId` if launched; never blindly double-dispatch while runner status is live or ambiguous.
   - For each `running` task, query `RunnerAdapter.status(activeRunId)`. Live detached runs (`queued | running`) re-attach; already-`completed` runs move to `queued_for_merge`. Dead/aborted runs (including in-process `delegation` runs interrupted by `/reload`) record `TaskAttempt` with `outcome: "interrupted"` (capped by `maxInterruptionsPerTask = 3` to prevent infinite crash loops), strip `syntheticPaths`, reset `<workerWt>` back to the persisted `attemptBaseSha` (`git reset --hard <attemptBaseSha> && git clean -fd`, rolling back both uncommitted edits and any partial mid-attempt worker commits), and return to `ready` (`leaseHeld = true`).
4. **Hygiene & cold-start safety:** Re-ensure `.pi/hive/` is listed in `<git-common-dir>/info/exclude`, prune any orphan worktrees for `integrated` tasks, and place cold-recovered active runs into `paused` (`pauseReason: "recovered"`) awaiting `/hive resume`.
5. **Graceful `session_shutdown`:** Both parent and child extensions close their `DatabaseSync` handles on `session_shutdown`. The parent aborts in-flight `pi.exec` verification commands via `AbortController` and disposes runtime agent and `external-runs` registrations. Child extensions **never** call `process.exit()` on `session_shutdown` because `pi-subagents` reuses one background runner process across multiple child sessions (`PI_SUBAGENT_RUNNER_PID === String(process.pid)`) and shares the parent process for foreground `delegation` children.

### State Store & Data Model

**On-disk storage architecture (`<repoRoot>/.pi/hive/<runId>/`):**

- **`state.sqlite` (`node:sqlite` `DatabaseSync`):** Authoritative transactional store for run metadata, DAG nodes, attempts, path leases, blackboard entries, and task proposals. Every connection initializes:
  ```sql
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;
  PRAGMA foreign_keys = ON;
  ```
  Using built-in `node:sqlite` provides zero-dependency ACID multi-row transactions (`BEGIN IMMEDIATE ... COMMIT`) and safe concurrent cross-process reads/writes from child workers without fragile lockfiles.
- **`contracts.md`:** Human-readable frozen contract file, versioned via `contractVersion` and attested by `contractSha256` in `state.sqlite`.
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
  integrationBranch: string;      // "hive/<runId>/integration"
  contractVersion: number;        // starts at 1 upon contract_review approval
  contractSha256: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  createdAt: string;
  updatedAt: string;
  config: RunConfig;
  budget: BudgetState;
}

export interface RunConfig {
  maxConcurrency: number;         // default: 4
  maxRetriesPerTask: number;      // default: 2 (1 initial + 2 retries = 3 max attempts)
  maxTotalSpawns: number;         // default: 32
  maxBudgetUsd?: number;          // optional hard stop
  verifyCommands: string[];       // frozen at contract_review; fixed strings
  worktreeSetupCommand?: string;  // optional setup hook frozen at contract_review
  requireFreshVerifier: boolean;  // default: true
  scopePolicy: "strict";          // v0 hard-rejects out-of-scope edits pre-merge
  protectedPaths: string[];       // default: [".pi/**", ".git/**", ".github/**", ".githooks/**", ".husky/**"]
  proposalPolicy: "human_gate" | "auto_admit"; // default: "human_gate"
  maxProposedTasksPerRun: number; // default: 8
  maxProposalDepth: number;       // default: 2
  onTaskFailure: "continue_independent" | "pause_immediately"; // default: "continue_independent"
  workerExecutionMode: "delegation" | "rpc_detached";          // default: "delegation"
}

export type AttemptOutcome =
  | "scope_violation"
  | "rebase_conflict"
  | "verify_cmd_failed"
  | "verifier_rejected"
  | "worker_error"
  | "interrupted"
  | "integrated";

export interface TaskAttempt {
  attempt: number;                // 1-based monotonic counter
  runId?: string;                 // RunnerAdapter child runId
  baseIntegrationSha: string;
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
  proposalDepth: number;          // 0 for initial tasks; parent + 1 for proposals
  leaseHeld: boolean;             // true from first dispatch until terminal status
  unblockDependentsOnSkip?: boolean;
  status: TaskStatus;
  attempts: TaskAttempt[];
  pendingSpawnRequestId?: string;
  activeRunId?: string;
  attemptBaseSha?: string;        // branch tip before current attempt for clean interrupt rollback
  worktreePath?: string;
  worktreeBranch?: string;        // "hive/<runId>/tasks/<taskId>"
  candidateCommitSha?: string;    // persisted pre-CAS for crash recovery
}

export interface BlackboardEntry {
  id: string;
  taskId: string;                 // "controller" or unforgeable worker taskId
  attempt?: number;
  kind: "discovery" | "decision" | "warning" | "interface_note" | "contract_blocker";
  summary: string;                // <= 2048 chars; max 32 entries per attempt
  paths?: string[];
  createdAt: string;
}

export interface ProposedTask {
  id: string;
  proposedByTaskId: string;
  title: string;
  description: string;
  dependsOn: string[];
  blocks?: string[];              // pending/unleased-ready tasks this must precede
  ownedPaths: string[];
  acceptanceCriteria: string[];   // required; verifyCommands forbidden on proposals
  rationale: string;
  status: "pending" | "approved" | "rejected";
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

export interface VerifierVerdict {
  pass: boolean;
  blockers: VerifierBlocker[];    // non-empty when pass === false
  nonBlockingNotes: string[];     // style or downstream notes; never block merge
}

export interface BudgetState {
  spawnsUsed: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}
```

### Worktree Ownership & Git Layout

`pi-hive` manages Git worktrees directly through `WorktreeManager` rather than passing `worktree: true` to `pi-subagents`. In `pi-subagents@0.90.0`, `worktree: true` automatically force-removes the worktree directory (and deletes the branch if the child made no commits) as soon as the child exits—before the parent receives completion—and `probeWorktreeSource` hard-rejects launches whenever `ctx.cwd` has user WIP or unignored `.pi/hive/` files, while branching from `HEAD` rather than an evolving integration ref.

`WorktreeManager` enforces the following layout and lifecycle rules:

- **Git ignore hygiene:** On run initialization (and reload recovery), `pi-hive` resolves `git rev-parse --git-path info/exclude` and idempotently appends `.pi/hive/` so `state.sqlite`, `-wal`/`-shm` files, and run logs never pollute `git status`.
- **Ref naming & APFS safety:** Both `runId` and `taskId` must match `/^[a-z0-9][a-z0-9_-]*$/` (strictly lowercase ASCII alphanumeric, `_`, `-`). Integration state lives on `refs/heads/hive/<runId>/integration` (never checked out in `ctx.cwd`), and each dispatched task uses branch `refs/heads/hive/<runId>/tasks/<taskId>` (`hive/<runId>/tasks/<taskId>`), eliminating `refs/heads/` directory/file prefix collisions and case-insensitive APFS ref collisions.
- **External worktree root & monorepo offset:** Worktrees are allocated outside `<repoRoot>` and outside `~/.pi/agent/extensions` (under `<osTmpOrCache>/pi-hive-worktrees/<runId>/tasks/<taskId>` and `.../verify`). `WorktreeManager` captures `subdirPrefix = git rev-parse --show-prefix` from `ctx.cwd`: all Git diff/scope operations run at `<worktreeRoot>` using canonical repo-root-relative POSIX paths, while child agents and `verifyCommands` execute with `cwd = path.join(worktreeRoot, subdirPrefix)`.
- **Dedicated verification worktree (`<verifyWt>`):** Each run maintains one persistent clean verification worktree on detached `HEAD` at `refs/heads/hive/<runId>/integration`. All merge-queue candidate builds, deterministic `verifyCommands`, `hive-verifier` reviews, and `verifying_final` suite runs execute in `<verifyWt>`, leaving worker worktrees intact on merge conflicts and leaving `ctx.cwd` untouched.
- **Dependency linking & `syntheticPaths`:** Fresh worktrees lack untracked dependencies. When `<repoRoot>/node_modules` exists and is untracked—and the task's `ownedPaths` do **not** touch `package.json` or lockfiles—`WorktreeManager` symlinks `<repoRoot>/node_modules` -> `<worktreeRoot>/node_modules` (tasks owning `package.json`/lockfiles skip the symlink so installs never mutate `<repoRoot>/node_modules`). If `RunConfig.worktreeSetupCommand` is configured, it runs post-creation. Every symlink or generated path created by setup is recorded in `syntheticPaths` and stripped before any Git snapshot, diff, or merge operation.

### File Ownership & Path Leasing

Preventing overlapping writes upfront is cheaper and more reliable than resolving semantic merge conflicts:

- **Restricted, decidable `ownedPaths` grammar:** Because workers create new files that do not yet exist on disk, arbitrary glob intersection (`**/*.test.ts`, `!negation`, `{a,b}`) is undecidable against the working tree. Every entry in `ownedPaths` must be a canonical repo-root-relative POSIX pattern (no leading `/`, trailing `/`, `..`, `!`, `{…}`, `?`, `[…]`, or non-terminal `**`) in one of three forms:
  1. **Exact file:** `src/auth/login.ts`
  2. **Directory subtree:** `src/auth/**`
  3. **Single-directory wildcard:** `src/auth/*.ts` (matches direct children of `src/auth/` only)
  Pairwise `overlaps(A, B)` reduces to O(1) directory-prefix and filename/extension comparison across both existing and unborn paths (compared case-insensitively when the repository filesystem is case-insensitive, such as default macOS APFS).
- **Continuous lease hold duration:** A task sets `leaseHeld = true` on its initial `ready -> running` transition and **retains the lease continuously** across `running`, `queued_for_merge`, `verifying`, and any retry/interrupted `ready` states until entering a terminal state (`integrated | failed | blocked | skipped`). No overlapping sibling task can slip in while a task is being verified or waiting to retry with unmerged commits on its branch.
- **Anti-starvation dispatch ordering:**
  1. In-flight retries (`status === "ready" && leaseHeld === true`) always dispatch before fresh `ready` tasks (`leaseHeld === false`) so active leases drain quickly.
  2. Fresh `ready` tasks are ordered by topological depth / FIFO readiness timestamp. If an older `ready` task is waiting on an active lease overlap, younger `ready` tasks whose `ownedPaths` overlap that older waiter yield to it, preventing wide-subtree tasks (e.g. `src/core/**`) from being starved by narrow tasks.
- **Hardcoded `protectedPaths` & wiring isolation:** `protectedPaths` (`.pi/**`, `.git/**`, `.github/**`, `.githooks/**`, `.husky/**`, and root `.git*` files) cannot be leased or modified unless explicitly unlocked by the human at `contract_review`. Shared high-contention files (barrel exports, `package.json`, central registries) are isolated into downstream wiring tasks that `dependsOn` the parallel module tasks.

### Cross-Process Blackboard, Proposals & Contract Amendments

#### Authenticated Child Tool Extension (`hive-worker-tools.ts`)

`pi-subagents` has no `env` parameter on `spawn` or `delegation`, and clears `process.env.PI_SUBAGENT_EXTENSION_BINDINGS` immediately after `session_start`. To authenticate workers without prompt-supplied (spoofable) task IDs or shell-quoting fragility:

- Before spawning a worker for `(taskId, attempt)` in `<workerWt>`, `WorktreeManager` writes `{ runId, runDir, taskId, attempt }` to **`<worktreeGitDir>/pi-hive-binding.json`** (resolved via `path.resolve(wt, git rev-parse --git-path pi-hive-binding.json)` inside `.git/worktrees/<name>/`, outside the working tree so `git status` remains clean), and `PiSubagentsAdapter` additionally passes `extensionBindings: { "pi-hive/1": binding }` on detached RPC launches.
- `extensions/hive-worker-tools.ts` (loaded exclusively into `hive-worker` via `subagentOnlyExtensions`) captures and freezes this binding synchronously inside its **per-session factory closure** during `session_start`—resolving `<worktreeGitDir>/pi-hive-binding.json` via **`ctx.cwd`** (never `process.cwd()` or module-level globals, so concurrent in-process `delegation` workers never collide, and before any LLM turn or `bash` tool executes)—opens `<runDir>/state.sqlite` in WAL mode, and closes it on `session_shutdown`.
- It exposes three TypeBox-typed tools (none of which accept `taskId` or `runDir` from the LLM):
  1. `hive_blackboard_read({ sinceId?, kind? })` — reads current `contractVersion` metadata and blackboard entries.
  2. `hive_blackboard_post({ kind, summary, paths? })` — appends a `discovery`, `warning`, `interface_note`, `decision`, or `contract_blocker` (enforcing `summary <= 2048` chars and `<= 32` entries per attempt).
  3. `hive_propose_task({ title, description, ownedPaths, dependsOn, blocks?, acceptanceCriteria, rationale })` — submits a candidate task proposal (`<= 4` proposals per attempt).

#### Deterministic Proposal Arbitration & `blocks` DAG Splicing

Proposals are arbitrated by the controller **at worker completion/merge boundaries** (never via mid-attempt file watches; proposals from failed/interrupted attempts are discarded or held with attempt diagnostics):

1. **Stage 1 — Deterministic controller validation:**
   - Enforces `proposer.proposalDepth + 1 <= config.maxProposalDepth` and total approved proposals `< config.maxProposedTasksPerRun`.
   - Validates `taskId`/field bounds, restricted `ownedPaths` grammar, zero `protectedPaths` overlap, non-empty `acceptanceCriteria`, and absence of `verifyCommands` (proposed tasks inherit frozen `RunConfig.verifyCommands` only, blocking prompt-injected host shell commands).
   - Verifies every ID in `dependsOn` exists, and every target `B` in `blocks` currently satisfies `B.status === "pending" || (B.status === "ready" && !B.leaseHeld)`—allowing a newly discovered task `t_new` (`dependsOn: ["t1"]`, `blocks: ["t_wiring"]`) to splice *before* an existing downstream wiring task. If any `B` already holds a lease or is `integrated`, automatic splicing is rejected and escalated.
   - Verifies that adding edges `dep -> t_new` and `t_new -> B` preserves DAG acyclicity.
2. **Stage 2 — Policy gate (`RunConfig.proposalPolicy`):**
   - `"human_gate"` (v0 default): Holds any named `blocks` targets from dispatching and transitions the run to `paused` (`pauseReason: "proposal_review"`) once active non-blocked work drains (or surfaces `/hive proposals approve|reject` immediately in the TUI).
   - `"auto_admit"` (opt-in): Commits deterministically valid proposals in one SQLite `BEGIN IMMEDIATE` transaction—inserting `t_new`, appending `t_new.id` to each `B.dependsOn`, and demoting affected `ready` tasks back to `pending`.

#### Mid-Run Contract Amendments

Frozen `contracts.md` is never silently mutated by an agent. When a worker posts a `contract_blocker` blackboard entry, the controller halts dependent dispatches, drains active workers to `queued_for_merge`, and transitions to `paused` (`pauseReason: "contract_amendment"`). Via `/hive amend`, the operator can invoke a read-only `hive-scout` pass to draft a unified diff to `contracts.md` plus reconciliation `TaskNode`s for any already-`integrated` tasks affected by the change. Only after explicit human approval does the controller update `contracts.md`, bump `contractVersion` + `contractSha256`, insert reconciliation tasks, and resume execution.

### Serialized Merge & Verification Queue

Completed tasks (`queued_for_merge`) are processed strictly one at a time (`verifying`) against `refs/heads/hive/<runId>/integration` using `<workerWt>` and the dedicated clean `<verifyWt>`:

```text
0. Worker snapshot  -> strip syntheticPaths in <workerWt>; if git status --porcelain
                       is dirty, auto-commit onto hive/<runId>/tasks/<taskId>;
                       bounce (outcome: "worker_error") if net diff from mergeBase is empty
1. Strict scope     -> git diff --raw -z --no-renames <mergeBase>..<workerHeadSha>
   check               validate all paths (incl. decomposed D+A renames) against
                       task.ownedPaths, protectedPaths & symlink containment
   - violation      -> hard-reject (outcome: "scope_violation"); bounce to ready/failed
2. Candidate commit -> reset <verifyWt> to detached expectedIntegrationSha;
   in <verifyWt>       git merge --squash --no-commit <workerHeadSha>
   - 3-way conflict -> capture unmerged paths/hunks, reset <verifyWt> clean, leave
                       <workerWt> on normal task branch; bounce (outcome: "rebase_conflict")
   - clean          -> commit candidateCommitSha atop expectedIntegrationSha;
                       re-verify Step 1 scope on expectedIntegrationSha..candidateCommitSha
3. Deterministic    -> re-link syntheticPaths in <verifyWt>; run task.verifyCommands +
   checks              run.config.verifyCommands in <verifyWtAgentCwd>
   - non-zero/dirty -> reset <workerWt> branch to candidateCommitSha so retry sees
                       integrated base; bounce (outcome: "verify_cmd_failed")
4. Fresh-context    -> spawn read-only hive-verifier (context: "fresh", structured
   adversarial         VerifierVerdict) in <verifyWtAgentCwd> with contracts.md,
   review              task spec + ownedPaths, compact DAG summary, prior blockers,
                       and exact diff expectedIntegrationSha..candidateCommitSha
   - pass: false    -> reset <workerWt> branch to candidateCommitSha; bounce with
                       structured VerifierVerdict (outcome: "verifier_rejected")
5. Atomic CAS       -> persist candidateCommitSha in SQLite; run
   integration         git update-ref refs/heads/hive/<runId>/integration
                         <candidateCommitSha> <expectedIntegrationSha>;
                       mark task integrated, release leaseHeld, prune <workerWt>,
                       unlock newly ready dependents
```

Key design properties of this pipeline:

- **No uncommitted-edit loss or rename bypass:** Step 0 snapshots workers that edited files via `edit`/`write` without running `git commit`. Step 1 diffs from `mergeBase = git merge-base refs/heads/hive/<runId>/integration <workerHeadSha>` with `--no-renames` so upstream merges never appear as inverse diffs and `git mv <unowned> <owned>` decomposes into `D <unowned>` + `A <owned>` (catching the unowned deletion). Any added symlink (`mode 120000`) whose normalized target escapes `<repoRoot>` or hits `protectedPaths` is rejected.
- **Phantom-conflict elimination & clean retry handoff:** Step 2's 3-way `--squash` merge in `<verifyWt>` avoids intermediate rebase conflicts across a worker's internal trial-and-error commits and never leaves `<workerWt>` in a mid-rebase detached `HEAD`. When bouncing from Step 3 or Step 4 (after Step 2 succeeded), `<workerWt>`'s branch is fast-updated to `candidateCommitSha` so the retry worker reproduces the exact post-merge failure locally while keeping `mergeBase` at `expectedIntegrationSha`.
- **DAG-aware, anti-nitpick adversarial rubric:** Passing the compact DAG ownership map (`id`, `title`, `status`, `ownedPaths`) and prior `VerifierVerdict.blockers` prevents `hive-verifier` from deadlocking on edits belonging to downstream wiring tasks or flip-flopping on style. The controller validates that `pass === false` contains only in-scope `VerifierBlocker` entries under the four blocking categories; style remarks go to `nonBlockingNotes`.

### RunnerAdapter, Role Capabilities & pi-subagents Integration

Orchestration logic depends only on a Git-agnostic session execution interface:

```typescript
export interface HiveExtensionBinding {
  runId: string;
  runDir: string;
  taskId: string;
  attempt: number;
}

export interface SpawnRequest {
  ownerRunId: string;                     // SwarmRun.id
  nodeId: string;                         // logical attempt id, e.g. "t1:work:1"
  requestId: string;                      // persisted pre-spawn UUID
  agent: "hive-scout" | "hive-worker" | "hive-verifier";
  task: string;
  cwd: string;                            // WorktreeManager-supplied directory
  context: "fresh";                       // explicit to defeat global fork defaults
  label?: string;
  model?: string;
  thinking?: string;
  outputSchema?: Record<string, unknown>; // structured JSON output for scout/verifier
  hiveBinding?: HiveExtensionBinding;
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
   - Uses `pi-subagents/delegation` (`SUBAGENT_DELEGATION_REQUEST_EVENT` / `SUBAGENT_DELEGATION_RESPONSE_EVENT` / `:update` / `:cancel`) for `hive-scout`, `hive-verifier`, and `hive-worker`, passing `context: "fresh"`, `intercomBridge: { mode: "off" }`, and `result: { kind: "structured", schema }` for `hive-scout` and `hive-verifier`.
   - Produces **zero** `subagent-notify` parent LLM wakes, works identically in interactive TUI and headless `pi -p` / SDK sessions, returns exact reconciled per-attempt `usage`, and publishes live worker status cards to FleetView via `pi-subagents/external-runs`.
   - *Trade-offs:* Shares the parent process (`/reload` interrupts active attempts, which recover cleanly as `outcome: "interrupted"`), `supportsSteer = false` (uses cancel + retry), and disables ambient child MCP extensions.
2. **Detached RPC mode (`workerExecutionMode: "rpc_detached"`, opt-in):**
   - Keeps `hive-scout` and `hive-verifier` on `pi-subagents/delegation`, while launching `hive-worker` via `subagents:rpc:v1:request` (`spawn`, `steer`, `stop`, `status`, `extensionBindings`) when process survival across `/reload`, live `steer`, or child MCP tools are required (and ready to become the default once upstream `pi-subagents` adds a `suppressNotify` flag to RPC `spawn`).
   - Subscribes on `pi.events` to the event names advertised in `ping.data.events` (`asyncComplete` and `processTerminal` drive state transitions; UI-only `jobsChanged` is used solely for coalesced 250 ms TUI redraws, never for scheduling logic, preserving headless `pi -p` compatibility).

#### Role Registration, Tool Allowlists & Capability Boundaries

During `session_start` (and on `subagents:rpc:v1:ready`, disposing on `session_shutdown`), `pi-hive` registers three locked roles via `pi-subagents:runtime-agent-register:v1`:

| Role | `tools` Allowlist | `subagentOnlyExtensions` | Key Flags |
| --- | --- | --- | --- |
| `hive-scout` | `["read", "grep", "find", "ls"]` | `[]` | `allowNestedSubagents: false`, `acceptanceRole: "read-only"`, `defaultContext: "fresh"`, `defaultAcceptance: false` |
| `hive-verifier` | `["read", "grep", "find", "ls"]` | `[]` | `allowNestedSubagents: false`, `acceptanceRole: "read-only"`, `defaultContext: "fresh"`, `defaultAcceptance: false` |
| `hive-worker` | `["read", "bash", "edit", "write", "grep", "find", "ls", "hive_blackboard_read", "hive_blackboard_post", "hive_propose_task"]` | `[hiveWorkerToolsPath]` | `allowNestedSubagents: false`, `acceptanceRole: "writer"`, `defaultContext: "fresh"`, `defaultAcceptance: false` |

- **Fail-closed tool wiring:** Listing the three `hive_*` tools explicitly in `hive-worker`'s `tools` array both enables them in `createAgentSession({ tools })` and causes `pi-subagents` to fail closed at `agent_start` if `hive-worker-tools.ts` fails to load.
- **No uncontrolled fan-out or context leaks:** `allowNestedSubagents: false` prevents workers from spawning nested subagents that bypass `maxConcurrency`, budgets, and `ownedPaths` leases. Passing explicit `context: "fresh"` (and `acceptance: false`) on every launch prevents global `defaultSubagentContext: "fork"` settings from leaking parent reasoning into workers or `hive-verifier`. During `scouting`, `pi-hive` may additionally enforce a session-scoped read-only `registerSubagentCapabilityCeiling`.
- **Host command-injection boundary:** `RunConfig.verifyCommands`, `worktreeSetupCommand`, and initial `TaskNode.verifyCommands` are frozen by human approval at `contract_review` and executed without interpolating untrusted task or blackboard text; runtime `ProposedTask`s cannot specify commands.

### Budgets, Circuit Breakers & Escalation

To prevent runaway token spend or infinite retry loops:

- **Run-scoped cost accounting:** `SwarmRun.budget` aggregates `RunnerEvent.usage` strictly across child `runId`s spawned by that `SwarmRun` (avoiding `pi-subagents`'s session-wide `cost` total, which includes parent turns and unrelated `/subagents` runs).
- **Hard spawn & cost ceilings:** Checked at every dispatch boundary (`spawnsUsed >= maxTotalSpawns` or `estimatedCostUsd >= maxBudgetUsd`). Exceeding either ceiling transitions the run to `paused` (`spawn_ceiling` or `budget_exceeded`) before launching new worker attempts or paid `hive-verifier` runs, allowing active workers to drain safely into `queued_for_merge`.
- **Partial-DAG failure handling (`onTaskFailure`):** When a task exhausts `maxRetriesPerTask` and enters `failed`, its transitive dependents automatically transition to `blocked`. Under the default `"continue_independent"` policy, independent DAG branches continue executing and integrating before the run parks in `paused` (`pauseReason: "task_failed"`); `"pause_immediately"` halts new dispatches right away.
- **Stall detection:** If an active child produces no progress updates beyond a configurable timeout, the controller surfaces a TUI alert offering cancel/retry (or `steer` in `rpc_detached` mode).

## Impact Analysis

pi-hive features and components that this RFC interacts with. Check all that apply.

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
- [x] Cross-process worker protocol (tools / CLI / IPC)

### Worker Execution & Isolation

- [x] Git worktree lifecycle & cleanup
- [x] Worker roles, prompts, and context construction
- [x] Capability ceilings & tool permissions

### Merge & Verification Gate

- [x] Integration branch & serialized merge queue
- [x] Rebase / conflict resolution policy
- [x] Deterministic verifiers (build, typecheck, lint, tests)
- [x] Fresh-context adversarial validation

### Runner Backends

- [x] `RunnerAdapter` interface
- [x] `pi-subagents` RPC & workflow integration
- [ ] Alternative / direct SDK runners

### Pi Extension & UX

- [x] Commands (`/hive ...`) & LLM tools
- [x] TUI widgets & live status views
- [x] Configuration & budgets

## Operations

### Performance & Cost

- **Token multiplier:** Expect roughly 1.5x–2.5x total tokens vs. a single ideal session due to fresh-context verification and contract prompt framing, offset by avoiding 100k+ degraded contexts, suppressing parent-wake chatter via `pi-subagents/delegation`, and cutting wall-clock latency via 3–6x parallelism.
- **Concurrency sweet spot:** Default `maxConcurrency = 4`. Beyond ~8 concurrent workers, serialized candidate verification (`<verifyWt>` checks + `hive-verifier`) becomes the throughput bottleneck on most repositories.
- **Disk overhead:** One external worktree per active/bounced worker plus one persistent `<verifyWt>` per active run, using symlinked `node_modules` where eligible. Worker worktrees are pruned immediately upon `integrated` or `/hive clean`.

### Observability

- **Run artifacts:** Every run persists `<repoRoot>/.pi/hive/<runId>/{state.sqlite, contracts.md, events.jsonl}` (excluded from Git tracking via `<git-common-dir>/info/exclude`).
- **TUI & FleetView visibility:** Compact `/hive` status widget showing run phase, active leases, merge-queue depth, blocked/failed nodes, pending proposals, and run-scoped USD/token spend, alongside `pi-subagents/external-runs` entries in FleetView.
- **Diagnostics:** Failed or paused tasks retain their worktree, branch, and structured `TaskAttempt[]` history (including `VerifierVerdict` JSON and truncated command logs) until retried, skipped, or cleaned up.

### Compatibility

- **Node.js runtime:** Requires Node `>= 24.0.0` (`"engines": { "node": ">=24.0.0" }`, verified on Node `v26.0.0`) for unflagged built-in `node:sqlite` (`DatabaseSync` with WAL support).
- **On-disk state format:** Versioned (`schemaVersion: 1` in `state.sqlite` and `events.jsonl`) from day one so future releases can migrate or fail closed cleanly.
- **`pi-subagents` compatibility:** Targets `pi-subagents >= 0.90.0` (`pi-subagents/delegation`, `pi-subagents/external-runs`, `pi-subagents:runtime-agent-register:v1`, and `ping.capabilities` probes for `rpc_detached`); degrades with actionable errors if missing or outdated.
- **Pi compatibility:** Targets `@earendil-works/pi-coding-agent >= 1.9.0` declared strictly in `peerDependencies`, with `PI_SUBAGENT_CHILD === "1"` guarding the root extension entrypoint.

## Testing

- **Unit tests:**
  - DAG cycle detection, `ProposedTask.blocks` splice demotion, and automatic transitive `blocked` recomputation.
  - Restricted `ownedPaths` overlap algebra (exact, subtree `/**`, single-dir `/*.ext`, APFS case-folding) and anti-starvation queue ordering.
  - `git diff --raw -z --no-renames` parser, `protectedPaths` enforcement, and `mode 120000` symlink escape rejection.
  - Run-scoped budget, spawn-ceiling, and `failedAttempts` vs. `interrupted` retry transitions.
- **Deterministic simulation tests:**
  - In-memory `FakeRunnerAdapter` + real `state.sqlite` exercising parallel waves, continuous lease retention across `verifying` bounces, `ProposedTask` `blocks` splicing before downstream wiring tasks, `contract_blocker` pause/amend/resume, and partial-DAG failure draining.
- **Integration tests:**
  - Temporary Git repositories (including monorepo subdirectory `cwd` offsets) testing `WorktreeManager`, `.git/info/exclude` hygiene, `node_modules` `syntheticPaths` linking/stripping, Step 0 dirty worker auto-commit, three-dot `--no-renames` scope checks, `<verifyWt>` `--squash` 3-way merge + clean conflict abort, `git update-ref` CAS fast-forward, and concurrent cross-process SQLite WAL writes from `hive-worker-tools.ts`.
- **Fault-injection / failure-mode tests:**
  - Controller crash mid-merge in `<verifyWt>` (`verifying -> queued_for_merge` reset) and post-`git update-ref` / pre-SQLite commit (`candidateCommitSha` ancestor recovery to `integrated`).
  - `/reload` interrupting in-process `delegation` workers (`outcome: "interrupted"` without burning `maxRetriesPerTask`) and lost RPC spawn reply correlation via `rpc-spawn-<requestId>`.
  - `SQLITE_BUSY` contention under 12 concurrent child writers, malformed `VerifierVerdict` rejection, and `ProposedTask` / blackboard rate-cap enforcement.
- **Real-repository dogfooding:**
  - Execute `pi-hive` on 2–3 real multi-file TypeScript refactors (including `pi-hive` itself) and measure token multiplier, merge conflict bounce rate, and fresh-verifier catch rate.

## Rollout

- **Milestone 1 (Core Engine, SQLite Store & Simulation):** `state.sqlite` WAL schema, orthogonal Run/Task state machines, restricted `ownedPaths` lease scheduler, `RunnerAdapter` seam, and deterministic + fault-injection simulation suite.
- **Milestone 2 (`WorktreeManager`, `PiSubagentsAdapter` & Merge Queue):** External worktree management, `syntheticPaths` linking, `<verifyWt>` squash-merge pipeline, `git update-ref` CAS, crash/reload reconciliation, and zero-wake `pi-subagents/delegation` + `external-runs` integration.
- **Milestone 3 (Blackboard Tools, Proposals & Fresh Verifier):** `PI_SUBAGENT_CHILD` root guard, `hive-worker-tools.ts` with `<worktreeGitDir>/pi-hive-binding.json`, `ProposedTask.blocks` splicing, `contract_blocker` amendment flow, and structured `hive-verifier` gate.
- **Milestone 4 (Planning UX, Commands & TUI):** `/hive plan|run|status|proposals|amend|pause|resume|skip|abort|clean`, `contract_review` interactive gate, TUI status widget, and opt-in `rpc_detached` worker mode.

## Alternatives

1. **Pure Blackboard (no upfront contract freeze or DAG):**
   - *Rejected as primary model:* Works for open-ended research, but parallel coding workers diverge on types, error semantics, and boundaries, pushing high-cost semantic conflicts into merge time.
2. **Pure Static Orchestrator (no blackboard or dynamic `blocks` proposals):**
   - *Rejected:* Real codebases hide call sites and invariants until deep implementation files are read. Without blackboard notes and DAG splicing before final wiring tasks, workers either duplicate edits out of scope or ship incomplete refactors.
3. **Peer-to-Peer Agent Chat:**
   - *Rejected:* High token overhead, non-deterministic conversational loops, and poor auditability compared to SQLite artifacts + deterministic verification.
4. **Delegating Worktrees to `pi-subagents` (`worktree: true`):**
   - *Rejected:* `pi-subagents` tears down worktrees immediately on child exit (before parent merge/verification), rejects dirty user checkouts in `ctx.cwd`, and branches from `HEAD` rather than an unchecked-out integration ref. Owning `WorktreeManager` in `pi-hive` keeps `RunnerAdapter` clean and preserves failed/bounced worktrees across retries.
5. **Standalone Process Runner (skipping `pi-subagents`):**
   - *Rejected for v0:* Rebuilding session execution, model resolution, tool sandboxing, and FleetView would delay validating the coordination plane. `RunnerAdapter` preserves this escape hatch for future backends.
6. **JSON/JSONL Lockfiles or CLI Blackboard Wrapper:**
   - *Rejected for v0:* Built-in `node:sqlite` WAL gives zero-dependency ACID cross-process transactions, and a child-only Pi extension with `<worktreeGitDir>/pi-hive-binding.json` prevents `taskId` spoofing and shell-escaping bugs inherent to `bash` CLI wrappers.

## Open Questions

1. **Upstream `suppressNotify` flag on `pi-subagents` RPC `spawn`:** Adding an opt-out for `subagent-notify` (`triggerTurn: true`) on `subagents:rpc:v1:request` `spawn` would let `workerExecutionMode: "rpc_detached"` gain detached `/reload` survival, live `steer`, and child MCP support with zero spurious parent LLM wakes.
2. **Architect-assisted proposal arbitration (`proposalPolicy: "architect_assisted"`):** Post-v0, should an optional read-only architect pass automatically deduplicate or fold overlapping `ProposedTask`s into existing `pending` tasks when no frozen contract changes?
3. **Post-v0 Best-of-N tournament escalation:** For stubborn tasks that fail deterministic verification repeatedly, what branch/worktree sub-leasing model (`hive/<runId>/tasks/<taskId>-cand-<k>`) best supports parallel candidate competition without complicating v0's 1:1 `TaskNode` ownership invariant?

## References

- [pi-subagents Extension & Integration API](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)
- [Anthropic: How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Why Do Multi-Agent LLM Systems Fail? (MAST Taxonomy)](https://arxiv.org/abs/2503.13657)
- [SlateDB RFC Process & Template](https://github.com/slatedb/slatedb/blob/main/rfcs/0000-template.md)

## Updates

- **2026-12-10 (Draft v0.2 — Round 1 Architecture & Runtime Hardening):** Resolved v0 design decisions for `node:sqlite` WAL state storage, `pi-hive`-owned `WorktreeManager` + dedicated detached verification worktree (`git update-ref` CAS), orthogonal Run/Task state machines with crash/`/reload` reconciliation, continuous `ownedPaths` lease retention over restricted decidable path grammar + `protectedPaths`, authenticated `hive-worker-tools` child extension (`<worktreeGitDir>/pi-hive-binding.json`), `ProposedTask.blocks` DAG splicing, structured DAG-aware `VerifierVerdict`, and zero-wake `pi-subagents/delegation` default execution.
- **Initial Draft:** Created alongside `pi-hive` repository bootstrap.
