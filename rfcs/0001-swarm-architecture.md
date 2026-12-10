# RFC-0001: pi-hive Core Swarm Architecture (Contract-First DAG + Blackboard + Verify Queue)

Table of Contents:

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
  - [Architecture Overview](#architecture-overview)
  - [Run Lifecycle](#run-lifecycle)
  - [Data Model](#data-model)
  - [File Ownership & Path Leasing](#file-ownership--path-leasing)
  - [Cross-Process Blackboard Protocol](#cross-process-blackboard-protocol)
  - [Serialized Merge & Verification Queue](#serialized-merge--verification-queue)
  - [RunnerAdapter & pi-subagents Integration](#runneradapter--pi-subagents-integration)
  - [Budgets, Circuit Breakers & Escalation](#budgets-circuit-breakers--escalation)
- [Impact Analysis](#impact-analysis)
- [Operations](#operations)
- [Testing](#testing)
- [Rollout](#rollout)
- [Alternatives](#alternatives)
- [Open Questions](#open-questions)
- [References](#references)
- [Updates](#updates)

Status: Draft

Authors:

* [shettyh](https://github.com/shettyh)

## Summary

This RFC defines the v0 architecture for `pi-hive`, a Pi extension for orchestrating multi-agent coding swarms on large implementation splits, cross-cutting refactors, and structured verification. Rather than using unstructured peer-to-peer chat or a purely static planner, `pi-hive` combines three complementary mechanisms: an upfront **contract freeze** over a task **DAG**, a shared on-disk **blackboard** for runtime discoveries and dynamic task proposals, and a **serialized merge and verification queue** guarded by deterministic checks plus a fresh-context adversarial validator. Worker execution is decoupled behind a thin `RunnerAdapter` interface backed initially by `pi-subagents`.

## Motivation

Large implementations and codebase-wide refactors hit two opposite failure modes today:

1. **Single-agent saturation:** One coding session scanning dozens of files, applying edits, debugging failures, and verifying everything accumulates 50k–150k tokens of noisy context. Recall degrades, edits slow down sequentially, and the same session that rationalized a shortcut is also the one reviewing it.
2. **Unstructured multi-agent chaos:** Naively spawning parallel agents without shared contracts or merge gates leads to divergent abstractions, overlapping file edits, semantic merge conflicts, hallucination reinforcement across peer chat, and 5–10x token burn for worse outcomes than a single agent.

Recent multi-agent engineering research and production findings point to a narrower sweet spot: isolate worker context windows, lock shared interfaces before fanning out, coordinate through durable shared artifacts rather than chat, and let deterministic checks + fresh-context verifiers gate integration.

`pi-subagents` already provides robust low-level primitives (detached child sessions, git worktree isolation, in-process RPC, steering, cost accounting, and FleetView observability), but intentionally leaves task graphs, shared coordination state, file leasing, and merge/verification policy out of scope. `pi-hive` owns that coordination plane.

## Goals

- Enable reliable parallel execution of **3–12 concurrent coding workers** on large feature splits and refactors without overlapping file corruption.
- Prevent architectural drift across parallel workers via an explicit **contract freeze** before execution starts.
- Allow mid-flight adaptation when workers uncover hidden call sites or constraints, using an append-only **blackboard** and gated task proposals.
- Guarantee that every integrated change passes **deterministic verification** (build/typecheck/lint/tests) and **fresh-context adversarial review** before landing on the integration branch.
- Persist all swarm state on disk so runs are inspectable, auditable, and resumable after interruption.
- Decouple orchestration logic from process spawning via a small `RunnerAdapter` interface, starting with `pi-subagents` and preserving an escape hatch for other backends.

## Non-Goals

- Supporting 100+ ephemeral micro-agents or sub-second evolutionary loops in v0.
- Unstructured peer-to-peer agent chat rooms or LLM majority-voting consensus.
- Distributed multi-machine execution or remote container scheduling.
- Replacing `pi-subagents` as a general-purpose subagent runner.
- Automatic pushing to remote branches or bypassing human review on the final integration branch.

## Design

### Architecture Overview

```text
+-------------------------------------------------------------------------+
| Parent Pi Session (pi-hive extension)                                   |
|                                                                         |
|  /hive commands & tools        Hive Controller (State Machine)          |
|         |                         |           |              |          |
|         v                         v           v              v          |
|   TUI Status / Board       DAG Scheduler  Merge/Verify   Budget Guard   |
|                                   |         Queue                       |
|                                   v           |                         |
|                           RunnerAdapter       |                         |
|                        (PiSubagentsAdapter)   |                         |
+-----------------------------------+-----------+-------------------------+
                                    |           |
           pi.events RPC            |           | git rebase + host checks
           (spawn/steer/stop/cost)  |           | + fresh verifier worker
                                    v           v
+---------------------------+  +------------------------------------------+
| On-Disk Run Store         |  | Isolated Git Worktrees                   |
| .pi/hive/<runId>/         |  |  worker-1 (branch hive/<run>/t1)         |
|  - state / sqlite (WAL)   |<--- worker-2 (branch hive/<run>/t2)         |
|  - contracts.md           |  |  verifier (read-only on integration)     |
|  - blackboard (append)    |  |  integration branch: hive/<run>/main     |
|  - events.jsonl           |  +------------------------------------------+
+---------------------------+
```

Key separation of concerns:

1. **Parent controller is the single writer to scheduling and git integration state.** Workers never mutate task status directly or push/merge into the integration branch.
2. **State lives on disk under `.pi/hive/<runId>/`.** Because `pi.events` is strictly in-process to the parent Pi process, cross-process worker access to the blackboard uses the on-disk store.
3. **Every mutating worker runs in an isolated git worktree** rooted from the current integration branch head.

### Run Lifecycle

```text
  INIT ──► SCOUTING ──► CONTRACT_REVIEW (human gate)
                              │
                              ▼
                           RUNNING ◄──────────────────┐
                          /   │   \                   │
         (worker done)   /    │    \ (budget/stall)   │ (retry / new task)
                        ▼     │     ▼                 │
                 MERGE_QUEUE  │  PAUSED / ESCALATED ──┘
                      │       │
        ┌─────────────┴───────┤
        ▼                     ▼
  (rebase + checks      (fail & retries < max)
   + fresh verifier)          │
        │                     └──► re-queue fixer task
        ▼
  INTEGRATED (unlock dependents)
        │
        ▼ (all tasks terminal & accepted)
    COMPLETED (integration branch ready for human merge)
```

1. **Scouting & Contract Freeze (`SCOUTING` -> `CONTRACT_REVIEW`):**
   - A read-only scout/architect inspects the codebase and drafts:
     - `contracts.md`: frozen interfaces, types, invariants, naming conventions, and verification commands.
     - Initial task DAG (`TaskNode[]`), each with explicit `dependsOn`, `ownedPaths`, and `acceptanceCriteria`.
   - The user reviews and approves (or edits) the contracts and DAG before any implementation worker is spawned.
   - An integration branch `hive/<runId>/integration` is created from the starting `HEAD`.
2. **Parallel Execution (`RUNNING`):**
   - The DAG scheduler identifies `ready` tasks whose `dependsOn` are all `integrated` and whose `ownedPaths` do not overlap any currently `running` task's leased paths.
   - Ready tasks are dispatched up to `maxConcurrency` via `RunnerAdapter.spawn({ worktree: true, ... })`.
   - Workers receive the frozen contract, their specific task spec, and a snapshot/access handle to the blackboard.
3. **Integration (`MERGE_QUEUE`):**
   - Completed worker branches enter a FIFO merge queue (see [Serialized Merge & Verification Queue](#serialized-merge--verification-queue)).
   - Once accepted onto the integration branch, dependent tasks become eligible for scheduling.
4. **Completion (`COMPLETED`):**
   - When all required tasks are `integrated`, `pi-hive` runs a final full-suite verification on `hive/<runId>/integration` and presents a concise summary + diff stats to the user. The user decides when to merge into their working branch.

### Data Model

```typescript
export type RunStatus =
  | "scouting"
  | "contract_review"
  | "running"
  | "paused"
  | "completed"
  | "failed"
  | "aborted";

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
  id: string;
  goal: string;
  baseCommit: string;
  integrationBranch: string;
  status: RunStatus;
  createdAt: string;
  updatedAt: string;
  config: RunConfig;
  budget: BudgetState;
}

export interface RunConfig {
  maxConcurrency: number;         // default: 4
  maxRetriesPerTask: number;      // default: 2
  maxTotalSpawns: number;         // default: 32
  maxBudgetUsd?: number;          // optional hard stop
  verifyCommands: string[];       // deterministic checks (e.g. typecheck, test)
  requireFreshVerifier: boolean;  // default: true
  enableBestOfNOnRetry: boolean;  // default: false (opt-in escalation)
}

export interface TaskNode {
  id: string;                     // e.g. "T1", "T2"
  title: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];           // globs/paths leased while running
  acceptanceCriteria: string[];
  verifyCommands?: string[];      // optional task-scoped fast checks
  status: TaskStatus;
  attempts: number;
  activeRunId?: string;           // RunnerAdapter handle
  worktreeBranch?: string;
  lastFailureReason?: string;
}

export interface BlackboardEntry {
  id: string;
  taskId: string;                 // "controller" or task id
  kind: "discovery" | "decision" | "warning" | "interface_note";
  summary: string;
  paths?: string[];
  createdAt: string;
}

export interface ProposedTask {
  id: string;
  proposedByTaskId: string;
  title: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];
  rationale: string;
  status: "pending" | "approved" | "rejected";
}

export interface BudgetState {
  spawnsUsed: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}
```

### File Ownership & Path Leasing

Preventing overlapping writes is cheaper than resolving semantic merge conflicts:

- Each task declares `ownedPaths` (exact files or directory globs, e.g. `src/auth/**`, `tests/auth.test.ts`).
- Before dispatching task `B`, the scheduler checks `overlaps(B.ownedPaths, A.ownedPaths)` against every currently `running` or `queued_for_merge` task `A`. If any path overlaps, `B` waits even if its DAG dependencies are satisfied.
- At merge-queue admission, the controller inspects `git diff --name-only <base>..<workerBranch>`:
  - Edits outside `ownedPaths` trigger a **scope violation warning** (or hard reject in strict mode) before rebase, preventing silent drive-by edits to shared files owned by sibling tasks.
- Shared high-contention files (e.g. barrel exports, `package.json`, central router registries) are isolated into a small final wiring task that `dependsOn` the parallel module tasks.

### Cross-Process Blackboard Protocol

Because child workers run in separate processes and cannot subscribe to parent `pi.events`, blackboard communication goes through the on-disk store under `.pi/hive/<runId>/`:

- Workers receive `HIVE_RUN_DIR` (and `HIVE_TASK_ID`) in their prompt/environment and access three narrow operations:
  1. `hive_blackboard_read(since?)` — reads frozen contract references + recent blackboard entries.
  2. `hive_blackboard_post(kind, summary, paths?)` — appends a discovery, warning, or interface note.
  3. `hive_propose_task(title, description, ownedPaths, dependsOn, rationale)` — records a candidate follow-up task (e.g., an unexpected caller discovered during a refactor).
- **Controller arbitration:** Workers cannot self-schedule proposed tasks. The controller inspects pending proposals on worker completion (or immediately via file watch), validates non-duplication and contract consistency, and either approves them into the DAG, merges them into an existing pending task, or escalates to the user if the proposal alters a frozen contract.

### Serialized Merge & Verification Queue

Workers never merge concurrently. Completed tasks enter a serialized queue processed one at a time against `hive/<runId>/integration`:

```text
1. Scope check      -> compare diff paths against task.ownedPaths
2. Rebase / apply   -> rebase worker branch onto latest integrationBranch
   - clean rebase   -> proceed to step 3
   - conflict       -> mark rebase_failed; spawn focused conflict-resolution retry
                       (counts toward task retry budget)
3. Deterministic    -> run task.verifyCommands + run.config.verifyCommands
   checks              (typecheck, lint, unit/integration tests)
   - non-zero exit  -> bounce task back with truncated failure output
4. Fresh-context    -> spawn read-only verifier with:
   adversarial         - frozen contracts.md
   review              - task acceptanceCriteria
                       - exact git diff against integrationBranch
                       - NO implementer reasoning transcript
   - pass           -> fast-forward integrationBranch, mark task `integrated`,
                       delete worker worktree, wake scheduler
   - fail           -> bounce back with structured findings (if attempts < max)
                       or mark `blocked` & escalate to user
```

Why fresh-context verification is mandatory by default: the implementer's context contains its own justifications and blind spots; a fresh verifier reading only the contract, acceptance criteria, and diff catches missing edge cases and subtle regressions reliably.

### RunnerAdapter & pi-subagents Integration

Orchestration logic depends only on a minimal backend interface:

```typescript
export interface SpawnRequest {
  agent: string;
  task: string;
  cwd: string;
  worktree?: boolean;
  label?: string;
  model?: string;
  outputPath?: string;
}

export interface RunnerEvent {
  type: "started" | "progress" | "completed" | "failed" | "stopped";
  runId: string;
  output?: string;
  error?: string;
  branch?: string;
  worktreePath?: string;
}

export interface RunnerCostSnapshot {
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  unresolvedRuns: number;
}

export interface RunnerAdapter {
  readonly name: string;
  isAvailable(): Promise<boolean>;
  spawn(req: SpawnRequest): Promise<{ runId: string }>;
  steer(runId: string, message: string): Promise<void>;
  stop(runId: string): Promise<void>;
  cost(): Promise<RunnerCostSnapshot>;
  onEvent(handler: (event: RunnerEvent) => void): () => void;
}
```

**v0 backend (`PiSubagentsAdapter`):**

- Uses `pi-subagents`'s in-process RPC (`subagents:rpc:v1:request` / `reply:<id>`) for `ping`, `spawn`, `steer`, `stop`, `status`, and `cost`.
- Subscribes to `ping.events` (`asyncComplete`, `jobsChanged`, `processTerminal`) to drive the scheduler reactively without polling timers.
- Registers `pi-hive`'s specialized roles (`hive-scout`, `hive-worker`, `hive-verifier`) via `pi-subagents:runtime-agent-register:v1` during `session_start`.
- Leaves `RunnerAdapter` free of `pi-subagents`-specific types so a direct Pi SDK runner or lightweight single-shot model backend can be added later without touching the DAG, blackboard, or merge queue.

### Budgets, Circuit Breakers & Escalation

To prevent runaway token spend or infinite retry loops:

- **Hard spawn ceiling:** `spawnsUsed >= maxTotalSpawns` pauses dispatch and notifies the user.
- **Cost ceiling:** Checked on every `completed`/`failed` boundary using `RunnerAdapter.cost()`. Exceeding `maxBudgetUsd` stops new dispatches (running tasks may finish or be stopped per user choice).
- **Per-task retry limit:** Default 2 retries. On exhaustion, the task transitions to `blocked` (and its transitive dependents remain `pending`), while independent branches of the DAG can optionally continue or pause.
- **Stall detection:** If a worker produces no progress events beyond a configurable timeout, the controller surfaces a warning in the TUI and offers steer/stop/retry actions.
- **Optional Best-of-N escalation:** When `enableBestOfNOnRetry` is enabled and a high-risk task fails twice, the controller may dispatch 2 diverse candidate attempts and select the first candidate passing both deterministic checks and adversarial verification.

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
- [ ] Capability ceilings & tool permissions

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

- **Token multiplier:** Expect roughly 1.5x–2.5x total tokens vs. a single ideal session due to fresh-context verification and contract prompt framing, offset by avoiding 100k+ degraded contexts and cutting wall-clock time via 3–6x parallelism.
- **Concurrency sweet spot:** Default `maxConcurrency = 4`. Beyond ~8 concurrent workers, serialized rebase + test verification becomes the bottleneck on most repositories.
- **Disk overhead:** One git worktree per active worker; worktrees are pruned immediately after a task is `integrated` or `aborted`.

### Observability

- **Run artifacts:** Every run writes `.pi/hive/<runId>/events.jsonl` (append-only state transitions, lease acquisitions, merge results, verifier verdicts) alongside its state store and `contracts.md`.
- **TUI visibility:** Compact `/hive` status widget showing active tasks, merge queue depth, blocked items, and cumulative cost, complementing `pi-subagents`'s existing FleetView.
- **Diagnostics:** Failed or blocked tasks preserve their worktree path/branch and verifier feedback until explicitly cleaned up.

### Compatibility

- **On-disk state format:** Versioned (`schemaVersion: 1`) from day one so future migrations can read or refuse incompatible runs cleanly.
- **`pi-subagents` compatibility:** Probes `ping.capabilities` on startup (`events.asyncComplete`, `cost`, `nonRecoveringSteer`) and degrades gracefully with clear errors if `pi-subagents` is missing or outdated.
- **Pi compatibility:** Targets Pi `>= 1.9.0` extension API; host packages declared strictly in `peerDependencies`.

## Testing

- **Unit tests:**
  - DAG cycle detection, topological readiness, transitive blocking on failure.
  - `ownedPaths` glob overlap and scope-violation detection.
  - Budget and retry circuit-breaker transitions.
  - Blackboard append/read concurrency safety.
- **Deterministic simulation tests:**
  - A pure in-memory `FakeRunnerAdapter` simulating happy paths, flaky test failures, rebase conflicts, dynamic `propose_task` injection, budget exhaustion, and controller restart/recovery from disk.
- **Integration tests:**
  - Temporary git repos exercising real worktree creation, parallel non-overlapping edits, forced merge conflicts, serialized rebase, and cleanup.
- **Real-repository dogfooding:**
  - Run `pi-hive` on 2–3 real multi-file refactors (including refactoring `pi-hive` itself) and measure token multiplier, merge conflict rate, and verifier catch rate.

## Rollout

- **Milestone 1 (Core Engine & Simulation):** State store, DAG scheduler, path lease checker, `RunnerAdapter` interface, and deterministic simulation test suite.
- **Milestone 2 (`PiSubagentsAdapter` & Merge Queue):** Wire `pi-subagents` RPC + worktree execution + serialized rebase & deterministic command verification.
- **Milestone 3 (Blackboard & Fresh Verifier):** Cross-process worker blackboard access, `propose_task` arbitration, and fresh-context adversarial validator.
- **Milestone 4 (Planning UX & TUI):** `/hive plan`, `/hive run`, `/hive status`, `/hive pause|resume|abort`, contract review flow, and TUI widget.

## Alternatives

1. **Pure Blackboard (no upfront contract freeze or DAG):**
   - *Rejected as primary model:* Works well for open-ended exploration, but parallel workers on large refactors diverge on types, error handling, and module boundaries, pushing complexity into merge conflict resolution.
2. **Pure Static Orchestrator (no blackboard or dynamic proposals):**
   - *Rejected:* Real codebases hide call sites and invariants that only surface once a worker reads deep implementation files. Without a blackboard, workers either duplicate discovery or silently violate assumptions.
3. **Peer-to-Peer Agent Chat:**
   - *Rejected:* High token overhead, non-deterministic loops, and poor auditability compared to durable artifacts + deterministic verification.
4. **Standalone Process Runner (skipping `pi-subagents`):**
   - *Rejected for v0:* Rebuilding detached runners, worktree management, FleetView, steering, and cost tracking would delay validating the actual coordination hypothesis by weeks. The `RunnerAdapter` seam keeps this option open later.
5. **Best-of-N Everywhere:**
   - *Rejected as default:* Multiplies cost linearly across straightforward implementation tasks; retained only as an opt-in retry escalation for stubborn failures.

## Open Questions

1. **State store backend:** Node 26 ships built-in `node:sqlite` (WAL mode gives atomic cross-process concurrency with zero npm deps). Should we use `node:sqlite` directly for v0, or keep state in human-readable JSON/JSONL files with file locking?
2. **Worker blackboard mechanism:** Should workers interact with the blackboard via a tiny bundled CLI (`pi-hive-bb ...` called via `bash`) or via a small Pi extension loaded into child workers exposing typed `hive_blackboard_*` tools?
3. **Scope violation policy:** When a worker edits a file outside its `ownedPaths`, should v0 default to hard-reject in the merge queue, or allow if no sibling task owns that path?
4. **Contract amendments mid-run:** If a worker discovers a frozen contract is impossible/flawed, should the run automatically pause and ask the human, or allow an architect agent to propose a contract patch for human approval?

## References

- [pi-subagents Extension & Integration API](https://github.com/nicobailon/pi-subagents/blob/main/docs/extension-api.md)
- [Anthropic: How we built our multi-agent research system](https://www.anthropic.com/engineering/multi-agent-research-system)
- [Why Do Multi-Agent LLM Systems Fail? (MAST Taxonomy)](https://arxiv.org/abs/2503.13657)
- [SlateDB RFC Process & Template](https://github.com/slatedb/slatedb/blob/main/rfcs/0000-template.md)

## Updates

- Initial Draft created alongside `pi-hive` repository bootstrap.
