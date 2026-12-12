# RFC-0002: Persistent Troop Sessions & Conversational Follow-Ups

Table of Contents:

<!-- TOC start -->

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
  - [User Experience & Always-Alive Orchestrator Lifecycle](#user-experience--always-alive-orchestrator-lifecycle)
  - [Pi-Native Extension Hook & Tool Architecture](#pi-native-extension-hook--tool-architecture)
  - [Durable Scrollback Milestones & Reactive Wakeup](#durable-scrollback-milestones--reactive-wakeup)
  - [Live Steering, Paused-State Recovery & Follow-Ups](#live-steering-paused-state-recovery--follow-ups)
  - [State Machine, Landing Metadata & Multi-Wave Model](#state-machine-landing-metadata--multi-wave-model)
  - [Git Branch, Smart Auto-Apply & Safe Rollback (`/troop undo`)](#git-branch-smart-auto-apply--safe-rollback-troop-undo)
  - [Context Carry-Over Across Waves](#context-carry-over-across-waves)
  - [Configuration & Command Surface (Alignment with RFC-0003)](#configuration--command-surface-alignment-with-rfc-0003)
- [Impact Analysis](#impact-analysis)
- [Operations](#operations)
- [Testing](#testing)
- [Rollout](#rollout)
- [Alternatives](#alternatives)
- [Open Questions](#open-questions)
- [References](#references)
- [Updates](#updates)

<!-- TOC end -->

Status: Accepted (Core Pi-Native Live Orchestrator Implemented; Multi-Wave Storage Incremental)

Authors:

* [shettyh](https://github.com/shettyh)

## Summary

Originally, every `/troop "<goal>"` invocation was a one-shot, disconnected background job: users had to memorize low-level `/troop <verb>` slash commands to check status, steer workers, or recover from pauses, and once the run finished, Pi's main agent had no live awareness of what changed or how to launch contextual follow-ups.

This RFC — designed as a companion to [RFC-0003: UX Simplification & Bounded Autonomy](./0003-ux-simplification-and-autonomy.md) — replaces both one-shot isolation and the earlier modal `pi.on("input")` interception draft with a **Pi-Native Event-Driven Always-Alive Orchestrator**:

1. **No modal trapping:** Instead of hijacking plain text via `pi.on("input")` (which required `/pi <msg>` escape hatches, `/troop stop` to leave a mode, and a cold scout triage call on every turn), **Pi's own main agent stays alive as the live orchestrator** during and after a Troop run.
2. **Dynamic zero-idle context injection:** `pi.on("before_agent_start")` injects a compact `[PI-TROOP LIVE ORCHESTRATOR CONTEXT]` snapshot (goal, status, tasks, pause reason, budget, landing status) plus a workspace-edit guardrail only while a run is active or warm in the session — returning `undefined` (zero overhead) when idle.
3. **Three focused parent-session orchestrator tools:** `troop_inspect`, `troop_steer`, and `troop_control` (registered only on Pi's main agent, never inside `PI_SUBAGENT_CHILD === "1"` workers) let users type naturally in Pi chat to inspect tasks, steer running workers in plain English, resolve pause checkpoints (*"raise budget to $15 and continue"*, *"skip docs"*), undo applied changes, or launch follow-up waves.
4. **Durable scrollback milestones & reactive completion summaries:** Mid-run progress renders directly into Pi's chat scrollback via `pi.appendEntry("pi-troop-milestone", ...)` + `pi.registerEntryRenderer(...)` (durable, zero LLM token bloat), and interactive completion (after guaranteed controller-level auto-apply) or pause checkpoints reactively wake Pi's main agent via `pi.sendMessage({ customType: "pi-troop-wakeup", ... }, { triggerTurn: true, deliverAs: "followUp" })` to deliver a crisp human-readable summary. Headless (`!ctx.hasUI`) runs never trigger LLM turns.
5. **Guaranteed controller-level auto-apply, smart landing, and safe `/troop undo`:** Auto-apply runs from the controller's completion listener across all execution paths (`/troop "<goal>"`, `--plan` / `plan`, and paused-then-resumed runs), landing via `ff` → clean `merge --no-edit` → non-destructive `troop/result-<runId>` review branch, with `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` persisted in SQLite for deterministic safe `/troop undo`.

## Motivation

Real feature development is conversational and iterative, not fire-and-forget. A typical session looks like:

1. `/troop "Migrate storage layer to async API"` → scouts the repo and dispatches parallel workers.
2. While workers are running, the user sees compact milestone cards in scrollback and types naturally in Pi:
   - *"How is task 2 doing?"*
   - *"Tell the adapter worker to keep the `syncFallback` export for now."*
3. If the run hits a human checkpoint (e.g. `budget_exceeded` or an escalated failure), Pi wakes up and summarizes the exact cause and options. The user replies in plain English (*"raise budget to $15 and continue"* or *"retry storage-tests with a 60s timeout"*) without memorizing DAG surgery flags.
4. When the run completes, changes auto-land cleanly and Pi wakes up with a concise summary of what changed, what was verified, and how it landed (with `/troop undo` guidance).
5. The user inspects the result and iterates seamlessly:
   - Quick Q&A or a 1-file tweak? Pi's main agent handles it natively with zero swarm overhead.
   - Multi-file cross-cutting follow-up? Pi invokes `troop_steer(action: "followup")` carrying forward warm run context (`contracts.md` and blackboard discoveries).

Without a Pi-native live orchestrator, users hit three failure modes:

- **Command ceremony & surface bloat:** Memorizing legacy mid-run/recovery subcommands (`/troop inspect`, `/troop logs`, `/troop retry`, `/troop skip`, `/troop amend`, `/troop diagnose`, `/troop proposals`, `/troop steer`) turns delegation into state-machine babysitting.
- **Modal trapping (earlier RFC-0002 draft):** Hijacking plain text with `pi.on("input")` forced users to learn `/pi <msg>` escape hatches, remember to exit modal mode, and wait for a cold scout triage call even for a trivial question that Pi's main agent already knew how to answer.
- **Silent endings & lost continuity:** Without durable scrollback milestones, controller-level auto-apply across all paths, and reactive completion summaries, runs finished quietly in the background (or silently dropped `autoApply` after `--plan` / pause-resume) while Pi's main agent remained blind to what the swarm just built.

## Goals

- Keep **Pi's own main agent always alive** as the conversational orchestrator during and after a Troop run — with **zero modal `input` trapping**, no `/pi <msg>` escape hatch, and zero overhead when idle (`before_agent_start` returns `undefined`).
- **Shrink, rather than bloat, pi-troop's user-facing surface** in alignment with RFC-0003: expose 3 clean parent-session orchestrator tools (`troop_inspect`, `troop_steer`, `troop_control`) while keeping daily slash commands minimal (`/troop "<goal>"`, bare `/troop`, `/troop stop`, `/troop undo`, `/troop configure`, `status`, `diff`, `help`) and zero-LLM kill/rollback paths deterministic.
- Deliver **durable mid-run scrollback milestones** (`pi-troop-milestone`) with zero LLM token bloat and **reactive completion/pause summaries** (`pi-troop-wakeup` with `triggerTurn: true`) in interactive mode — while strictly suppressing LLM wakeups in headless (`!ctx.hasUI`) runs.
- Make **plain-English steering reliable in every runner mode**: live RPC steering in `rpc_detached` (auto-preferred when `pi-subagents` advertises `suppressNotify`) and graceful cancel-with-note + retry fallback in `delegation`, persisting steering notes and retry hints directly into worker prompts.
- Guarantee **controller-level auto-apply** across all paths (`/troop "<goal>"`, `--plan` / `plan`, and paused-then-resumed runs), backed by 3-tier smart landing (`ff` → clean `merge --no-edit` → `troop/result-<runId>` review branch) and deterministic safe `/troop undo` using persisted `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha`.
- Preserve warm context (`contracts.md`, committed blackboard highlights, task summaries) for post-run conversation and follow-up waves while maintaining zero idle LLM cost (event-driven wakeups only; never a background polling loop).
- Enforce strict subagent isolation: never register parent orchestrator tools or hooks when `PI_SUBAGENT_CHILD === "1"`.

## Non-Goals

- **Continuous background LLM polling:** The orchestrator engine remains a deterministic TypeScript controller backed by SQLite. Pi's main agent consumes zero tokens while a run is executing unless the user sends a message or an interactive milestone wakeup (`completed`, `failed`, or `paused`) fires.
- **Raw token-by-token worker stdout streaming into main chat:** Durable scrollback entries capture high-signal structured milestones (plan started, task integrated, failure/escalation/pause, final verify, landing result), not noisy raw worker transcripts that bloat Pi's UI or context window.
- **Keeping worker subagent LLM processes or Git worktrees alive while idle:** Worktrees are cleaned up after landing, keeping disk and token usage at zero between waves.
- **Running multiple concurrent Troop runs in the same repository/Pi session.**
- **Silently auto-committing, auto-stashing, or overwriting uncommitted user edits in `ctx.cwd`**, or running automatic `git push`.

## Design

### User Experience & Always-Alive Orchestrator Lifecycle

```text
  [Normal Pi]   (before_agent_start -> undefined; zero overhead)
       │
       │  /troop "Migrate storage layer to async API"  (or --plan / --no-apply)
       ▼
  ┌───────────────────────────────────────────────────────────────────────────┐
  │ Troop Run Active  (status badge + widget + durable scrollback milestones) │
  │                                                                           │
  │  Deterministic TS Controller (SQLite + isolated Git worktrees)            │
  │    scouting ──► running ──► verifying_final ──► controller auto-apply     │
  │      │            │                                     │                 │
  │      │            ▼ (RFC-0003 checkpoints)              ▼                 │
  │      │         paused ──► pi-troop-wakeup (UI)    apply("auto"):          │
  │      │                                             ff -> merge -> branch  │
  │      ▼                                                  │                 │
  │  pi.appendEntry("pi-troop-milestone")                   ▼                 │
  │   (zero LLM tokens; durable scrollback)          pi-troop-wakeup (UI)     │
  │                                                   (triggerTurn: true)     │
  │  ═══════════════════════════════════════════════════════════════════════  │
  │  Pi's Main Agent Stays Alive Throughout (NO modal input interception!)    │
  │    • before_agent_start injects compact live snapshot + edit guardrail    │
  │    • User types naturally at ANY time:                                    │
  │        - "How's t2 doing?"            -> troop_inspect                    │
  │        - "Tell auth to keep fallback" -> troop_steer (live or retry note) │
  │        - "Raise budget to $15 & go"   -> troop_control (resume)           │
  │        - "Skip docs" / "Undo that"    -> troop_control (skip_task / undo) │
  │        - "Add backoff retries too"    -> direct Pi edit OR                │
  │                                          troop_steer(action: "followup")  │
  │    • Zero-LLM direct commands always work immediately:                    │
  │        /troop (TUI hub) | /troop stop [--force] | /troop undo | /troop .. │
  └───────────────────────────────────────────────────────────────────────────┘
```

Key UX properties:

1. **Zero modal lock-in:** Users never enter a "captured input mode" and never need `/pi <message>` to talk to Pi. Every plain message goes straight to Pi's main agent, which automatically has live Troop context when a run is active or warm.
2. **Workspace-edit safety guardrail while running:** While a run is `scouting`, `running`, or `verifying_final`, `before_agent_start` instructs Pi's main agent not to directly edit/write repository files in `ctx.cwd` (which would dirty the tree and conflict with worktree auto-apply), routing mid-flight changes through `troop_steer` instead. Once the run completes and lands, Pi can handle small tweaks directly or invoke `troop_steer(action: "followup")` for multi-file parallel work.
3. **Instant zero-LLM safety controls:** `/troop stop` (with `--force` and aliases `exit`/`abort`), `/troop undo`, and the bare `/troop` contextual TUI hub execute deterministically in TypeScript without waiting for any LLM turn.
4. **Clean interactive wakeups & headless determinism:** In interactive Pi (`ctx.hasUI`), Pi automatically wakes up once when a run settles (`completed` after auto-apply, `failed`) or hits a human checkpoint (`paused`) and writes a crisp summary right in chat. In headless/CI runs (`!ctx.hasUI`), no LLM turn is ever triggered.

### Pi-Native Extension Hook & Tool Architecture

Instead of intercepting raw keystrokes via `pi.on("input")`, `pi-troop` composes four native `@earendil-works/pi-coding-agent` extension primitives:

1. **Dynamic system-prompt injection (`pi.on("before_agent_start")`):**
   - When a Troop run is active (`scouting`, `contract_review`, `running`, `verifying_final`, `paused`) or recently completed/warm in the current Pi session, ephemerally appends a concise `[PI-TROOP LIVE ORCHESTRATOR CONTEXT]` block onto `event.systemPrompt` (never persisted to the session transcript) containing:
     - Run ID, goal, status, `pauseReason` (if paused)
     - Compact task list (ID, title, status, 1-line summary or failure reason)
     - Budget spent vs. cap
     - Landing status (`targetBranch`, `appliedHeadSha`, or fallback review branch)
     - Behavioral guidance: answer status questions, steer via `troop_steer`, control/recover via `troop_control`, enforce the active-run workspace-edit guardrail, and synthesize clear human summaries on `pi-troop-wakeup` messages.
   - When no Troop run is active or warm, returns `undefined` so normal Pi sessions incur **zero prompt overhead**.

2. **Three deep parent-session orchestrator tools (`pi.registerTool`):**
   - Strictly skipped when `process.env.PI_SUBAGENT_CHILD === "1"` so spawned worker/scout/verifier subagents never receive parent orchestrator tools or hooks.

   | Tool | Schema / Actions | Responsibility |
   | --- | --- | --- |
   | `troop_inspect` | `{ action: "status" \| "task" \| "diff" \| "logs" \| "contracts", taskId?: string, limit?: number }` | Read-only live view into the active or latest run: run summary, single-task detail/attempts, integration or task diff, recent `events.jsonl` entries, or frozen `contracts.md`. |
   | `troop_steer` | `{ action: "steer_task" \| "retry_task" \| "followup", taskId?: string, message: string }` | Steers a running or queued worker in plain English (live RPC steer in `rpc_detached`, or graceful cancel-with-note + retry fallback in `delegation`), retries a failed task with the user's hint attached (auto-resuming when paused on `task_failed`), or launches a follow-up wave carrying forward warm run context. |
   | `troop_control` | `{ action: "pause" \| "resume" \| "skip_task" \| "approve_proposal" \| "reject_proposal" \| "apply" \| "undo" \| "stop", taskId?: string, proposalId?: string, reason?: string, maxBudgetUsd?: number, stopActive?: boolean, unblockDependents?: boolean, force?: boolean }` | Executes deterministic run lifecycle and checkpoint actions on the user's behalf (e.g., raising budget and resuming, skipping a non-critical task, approving/rejecting worker proposals, applying, undoing, pausing, or stopping). Never bypasses `protectedPaths` or untrusted repository command trust gates. |

3. **Durable scrollback entries (`pi.appendEntry` + `pi.registerEntryRenderer`):**
   - Custom entry type `"pi-troop-milestone"` writes structured milestone records directly into Pi's session scrollback without entering the LLM's conversation history.

4. **Event-driven orchestrator wakeup (`pi.sendMessage` + `pi.registerMessageRenderer`):**
   - Custom message type `"pi-troop-wakeup"` triggers a single reactive main-agent turn (`{ triggerTurn: true, deliverAs: "followUp" }`) when interactive (`ctx.hasUI`) runs settle or pause. Passing `deliverAs: "followUp"` starts a turn immediately when idle without interrupting an active tool loop if Pi is currently streaming, and the wakeup payload is self-contained (structured facts + summary instructions) since `before_agent_start` does not re-fire for queued follow-up turns.

### Durable Scrollback Milestones & Reactive Wakeup

This promotes durable mid-run scrollback comms and completion summaries **out of Non-Goals** into first-class UX:

1. **Mid-run scrollback milestones (`pi-troop-milestone`):**
   - Rendered cleanly via `pi.registerEntryRenderer("pi-troop-milestone", ...)` and appended via `pi.appendEntry("pi-troop-milestone", data)` on meaningful state transitions:
     - **Plan started / scouting complete:** task count and titles.
     - **Task integrated:** progress counter (`integratedCount/totalTasks`) and task title.
     - **Failure, escalation, proposal pending, or pause checkpoint:** concise 1-line root cause.
     - **Final verification started.**
     - **Completion & landing outcome:** landed commit range + `/troop undo` hint, or fallback `troop/result-<runId>` branch + reason.
   - Replaces duplicate per-task `verifying` / `integrated` `ctx.ui.notify` toast spam while preserving critical error alerts and interactive prompts.
   - Because `appendEntry` stores custom session entries outside the LLM prompt message stream, mid-run progress is durable in scrollback with **zero LLM context bloat**.

2. **Reactive completion & pause wakeup (`pi-troop-wakeup`):**
   - Driven by an **idempotent controller state-change listener** attached to every run (regardless of how it started or how many times it paused/resumed), guarded per `(runId, terminalState)` so re-entrant `onStateChange` emissions can never double-apply or double-wakeup.
   - Sequence on `completed`:
     1. If `autoApply` is enabled, run `ctrl.apply("auto")` first (smart fallback: `ff` → clean `merge --no-edit` → `troop/result-<runId>`), and run best-effort `ctrl.clean({ deleteBranches: true })` after clean branch landing.
     2. Emit the final `pi-troop-milestone` landing card.
     3. Gather a structured `TroopCompletionSummary` (`ctrl.getCompletionSummary()`, including task statuses/summaries, `diffStat`, up to 12 recent `decision`/`warning`/`interface_note` blackboard highlights, `contracts.md` excerpt, budget, and landing/undo SHAs).
     4. If `ctx.hasUI` is true, call `pi.sendMessage({ customType: "pi-troop-wakeup", content, display: true, details }, { triggerTurn: true, deliverAs: "followUp" })`. Pi wakes up once and presents a concise, human-readable summary covering what changed, what passed verification, how it landed, and `/troop undo` guidance.
   - Sequence on `paused` (human checkpoint) or `failed`:
     - Emit the milestone card and (when `ctx.hasUI`) send a `pi-troop-wakeup` so Pi explains the exact pause reason and concrete recovery options in chat.
   - **Headless safety:** When `!ctx.hasUI`, `pi-troop-wakeup` is **never** sent with `triggerTurn: true`; headless runs log/report cleanly and exit deterministically.

### Live Steering, Paused-State Recovery & Follow-Ups

Because Pi's main agent understands full conversational context and has `troop_steer` and `troop_control`, all three interactive flows unify naturally without a separate triage scout call:

1. **Plain-English mid-run steering (`troop_steer`):**
   - `ctrl.steerTask(taskId, message)` returns `SteerTaskResult` (`{ mode: "live" | "retry_with_note" | "queued_note", taskId, message }`):
     - **Running in `rpc_detached` (live-steerable):** sends live RPC steering directly to the active worker (`mode: "live"`). `rpc_detached` is automatically preferred when `pi-subagents` advertises `suppressNotify`.
     - **Running in `delegation` (not live-steerable):** persists the steering note onto the task (`steering_notes_json`), cleanly cancels the active worker, resets the task to `queued` without burning failure escalation, ticks the scheduler, and injects the steering note into the worker prompt (`mode: "retry_with_note"`).
     - **Pending or queued:** persists the steering note for prompt injection when dispatched (`mode: "queued_note"`).
     - **Failed:** persists the steering note and re-queues the task (`mode: "retry_with_note"`).
   - `ctrl.retryTask(taskId, { hint })` similarly persists user hints into the task's steering notes so retried workers incorporate the exact guidance, and `troop_steer(action: "retry_task")` auto-resumes when the run is paused on `task_failed`.

2. **Plain-English paused-state recovery (`troop_control` + `troop_steer`):**
   - Under RFC-0003's 4 human checkpoints, users reply directly in chat:
     - *"Raise budget to $15 and continue"* → `troop_control({ action: "resume", maxBudgetUsd: 15 })`
     - *"Retry storage-tests with a 60s timeout"* → `troop_steer({ action: "retry_task", taskId: "storage-tests", message: "Use a 60s timeout" })`
     - *"Skip the docs task and continue"* → `troop_control({ action: "skip_task", taskId: "docs" })`
     - *"Approve proposal p1"* → `troop_control({ action: "approve_proposal", proposalId: "p1" })`
     - *"Stop here"* → `troop_control({ action: "stop" })`
   - **No silent policy bypass:** `troop_control` and `troop_steer` route through the same engine validation as slash commands and never bypass `protectedPaths`, untrusted project shell command trust gates, or `integrity_error` halts.

3. **Post-run Q&A, small tweaks, and follow-up waves:**
   - **Q&A:** Pi already has the completion summary + `troop_inspect` (`contracts`, `diff`, `task`, `logs`) and answers immediately without spawning any scout or worktree.
   - **Small 1-file tweak (post-apply):** Pi can edit directly using its normal tools with zero swarm tax.
   - **Multi-file follow-up:** User asks Pi to run a follow-up (or types `/troop "<follow-up>"`), and Pi invokes `troop_steer({ action: "followup", message })`, carrying forward warm contracts and blackboard context into a new parallel wave.

### State Machine, Landing Metadata & Multi-Wave Model

#### Implemented SQLite Persistence (Additive Migration)

Existing v1 SQLite databases migrate cleanly on open via guarded `ALTER TABLE` statements (zero breaking changes):

- **`runs` table additions:**
  - `target_branch TEXT` — symbolic branch checked out at run creation (or `NULL` if detached `HEAD`).
  - `pre_apply_head_sha TEXT` — `HEAD` SHA recorded immediately before landing commits onto the user's branch.
  - `applied_head_sha TEXT` — `HEAD` SHA recorded immediately after landing (verified before `/troop undo`, cleared after undo to refuse double-undo safely).
- **`tasks` table additions:**
  - `steering_notes_json TEXT` — JSON array of persisted plain-English steering notes and retry hints injected into `buildWorkerPrompt()`.

#### Structured Summary Contract (`TroopCompletionSummary`)

`ctrl.getCompletionSummary()` exposes a stable read-only summary used by both `before_agent_start` context snapshots and `pi-troop-wakeup` notifications:

```ts
export interface TroopCompletionSummary {
  runId: string;
  goal: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  durationMs: number;
  budget: RunBudget;
  counts: {
    total: number;
    integrated: number;
    failed: number;
    skipped: number;
    blocked: number;
    active: number;
    queued: number;
  };
  tasks: Array<{
    id: string;
    title: string;
    status: TaskStatus;
    summary?: string;
    error?: string;
    commitSha?: string;
    ownedPaths: string[];
  }>;
  blackboardHighlights: Array<{
    id: string;
    category: string;
    title: string;
    body: string;
    authorTaskId?: string;
  }>;
  diffStat: string;
  contractsExcerpt: string;
  targetBranch?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
}
```

#### Incremental Multi-Wave Storage (Future Enhancement)

Follow-up waves currently launch as warm linked runs carrying forward prior `contracts.md` and blackboard highlights via `troop_steer(action: "followup")`. If multi-wave history within a single run ID becomes desirable later, an additive `waves` table (`wave_number`, `goal`, `base_commit`, `end_commit`, `pre_apply_head_sha`, `applied_head_sha`, `status`) and `tasks.wave_number` column can layer cleanly on top without changing the Pi-native orchestrator UX or tool contracts.

### Git Branch, Smart Auto-Apply & Safe Rollback (`/troop undo`)

1. **Guaranteed controller-level auto-apply:**
   - Auto-apply (`ctrl.apply("auto")`) runs from the controller's completion listener across **all** execution paths — uninterrupted `/troop "<goal>"`, `--plan` / `/troop plan`, and paused-then-resumed runs — fixing the earlier bug where `plan` and post-pause resumes silently dropped `autoApply`.
2. **Three-tier smart landing (`apply("auto")`):**
   - **Step 1 (`ff`):** If `ctx.cwd` is clean, attempt `git merge --ff-only`.
   - **Step 2 (`merge`):** If `ctx.cwd` is clean and `HEAD` moved forward (cannot fast-forward), attempt a clean `git merge --no-edit`. If any conflict occurs, immediately run `git merge --abort` to leave the working tree untouched and proceed to Step 3.
   - **Step 3 (`branch`):** If `ctx.cwd` is dirty or merge conflicts, non-destructively create review branch `troop/result-<runId>` without touching working files, returning `{ ok: true, mode: "auto", strategyUsed: "branch", branchName: "troop/result-<runId>", fallbackReason }`.
   - Whenever `apply` lands directly onto the checked-out branch (`ff`, `merge`, or `cherry-pick`), the controller persists `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` in SQLite, records a `run_applied` audit event, and runs best-effort worktree/ref cleanup.
3. **Deterministic safe `/troop undo` (`ctrl.undo()`):**
   - Verifies **all four preconditions** before touching Git:
     1. Both `run.preApplyHeadSha` and `run.appliedHeadSha` are present in SQLite.
     2. Current symbolic branch matches `run.targetBranch` (refuses on detached `HEAD` or a different branch).
     3. Current `git rev-parse HEAD === run.appliedHeadSha` (no newer manual commits stacked on top).
     4. Working tree is clean (`git status --porcelain` is empty).
   - Only when all four hold does `ctrl.undo()` run `git reset --hard <preApplyHeadSha>`, clear `appliedHeadSha` in SQLite (preventing double-undo), emit a `run_undone` audit event, and return `{ ok: true, revertedFromSha, restoredHeadSha, branchName }`.
   - If any precondition fails, `ctrl.undo()` **never** runs `git reset --hard`; it returns `{ ok: false, error, manualCommand: "git revert <preApplyHeadSha>..<appliedHeadSha>" }`.

### Context Carry-Over Across Waves

To preserve institutional memory without saturating context windows:

- **Main agent (`before_agent_start` + `pi-troop-wakeup`):** Receives only a compact structured snapshot (run metadata, 1-line task statuses, `diffStat`, up to 12 recent `decision`/`warning`/`interface_note` blackboard entries, and a bounded `contracts.md` excerpt), never raw worker transcripts.
- **Follow-up waves (`troop_steer(action: "followup")`):** Carry forward the prior run's `contracts.md` and high-signal blackboard discoveries so follow-up scouting starts warm, while every worker still starts with a fresh isolated context window containing only its task spec, contracts, and relevant blackboard entries (preserving RFC-0001's anti-saturation guarantee).

### Configuration & Command Surface (Alignment with RFC-0003)

Because Pi's main agent stays alive as the live orchestrator, **no modal commands or escape hatches exist at all** (no `/pi <message>`, no `--session` toggle, no `sessionMode` config knob):

- **Slimmed daily primary command surface:**
  - `/troop "<goal>"` (with `--plan`, `--no-apply`, `--max-budget`, `--concurrency`, `--yes`, plus `--flag=value` syntax)
  - `/troop` *(bare)* — contextual TUI hub in interactive Pi (or compact primary help when idle / headless)
  - `/troop stop [--force]` — zero-LLM kill switch (aborts immediately; `--force` also cleans up worktrees and temporary branches; aliases: `exit`, `abort`)
  - `/troop undo` — safe 1-step rollback of the latest applied run
  - `/troop configure` — interactive configuration wizard & CLI sub-actions
  - `/troop status`, `/troop diff`, `/troop help`
- **Hidden compatibility aliases (`/troop help --all`):** All legacy subcommands (`plan`, `run`, `review`, `approve`, `inspect`, `logs`, `apply`, `pause`, `resume`, `retry`, `skip`, `add-task`, `diagnose`, `proposals`, `amend`, `steer`, `fail`, `abort`, `clean`) remain functional for scripts and muscle memory without cluttering default help or Tab completion.

## Impact Analysis

pi-troop features and components that this RFC interacts with.

### Planning & Contracts

- [x] Codebase scouting & decomposition (follow-up wave context carry-over; `--plan` unified with controller-level auto-apply)
- [x] Contract freeze (`contracts.md` excerpt surfaced via `troop_inspect` and completion summary)
- [x] Human approval / steering checkpoints (`pi-troop-wakeup` on pause checkpoints; plain-English resolution via `troop_control` / `troop_steer`)

### Task DAG & Scheduling

- [x] Task schema & dependency graph (persisted `steering_notes_json` on tasks)
- [ ] File ownership & path leasing (unchanged; immutable across steering/control)
- [ ] Dynamic task proposals & re-planning (approvable/rejectable conversationally via `troop_control`)
- [x] Retry, backoff, and escalation policies (`retryTask` persists user hint; `steerTask` delegation fallback cancels cleanly without burning failure escalation)

### Blackboard & Shared State

- [x] On-disk state store & durability / crash recovery (additive SQLite migration for `target_branch`, `pre_apply_head_sha`, `applied_head_sha`, `steering_notes_json`)
- [x] Blackboard entries (top `decision`/`warning`/`interface_note` highlights surfaced in `TroopCompletionSummary`)
- [ ] Cross-process worker protocol (unchanged)

### Worker Execution & Isolation

- [x] Git worktree lifecycle & cleanup (automatic cleanup after clean branch landing via controller completion listener)
- [x] Worker roles, prompts, and context construction (`buildWorkerPrompt` injects persisted steering notes / retry hints)
- [x] Capability ceilings & tool permissions (`PI_SUBAGENT_CHILD === "1"` guard prevents workers from receiving parent orchestrator tools or hooks)

### Merge & Verification Gate

- [x] Integration branch & serialized merge queue (3-tier smart landing `apply("auto")`: `ff` → clean `merge --no-edit` → `troop/result-<runId>`)
- [x] Rebase / conflict resolution policy (`git merge --abort` + non-destructive fallback review branch on dirty tree or conflict)
- [ ] Deterministic verifiers (unchanged)
- [ ] Fresh-context adversarial validation (unchanged)

### Runner Backends

- [ ] `RunnerAdapter` interface (unchanged)
- [x] `pi-subagents` RPC & workflow integration (auto-prefer `rpc_detached` when `suppressNotify` capability is advertised; seamless cancel-with-note + retry fallback in `delegation`)
- [ ] Alternative / direct SDK runners (unchanged)

### Pi Extension & UX

- [x] Commands & LLM tools (slimmed primary commands + hidden aliases; 3 parent-session tools `troop_inspect`, `troop_steer`, `troop_control`; `pi.on("before_agent_start")` context injection)
- [x] TUI widgets & live status views (durable `pi-troop-milestone` scrollback cards replacing duplicate toasts; reactive `pi-troop-wakeup` summaries in interactive mode; bare `/troop` contextual hub)
- [x] Configuration & budgets (fixed `/troop configure` model-edit & empty-Enter bugs; plain-English budget extension via `troop_control`)

## Operations

### Performance & Cost

- **Idle cost:** Zero tokens when no Troop run is active (`before_agent_start` returns `undefined`).
- **Mid-run cost:** Zero automatic LLM turns during normal execution — milestone cards use `pi.appendEntry` (scrollback only, not LLM history).
- **Completion / pause cost:** At most one lightweight reactive Pi turn (`pi-troop-wakeup`) per interactive run completion or pause checkpoint, fed a compact structured `TroopCompletionSummary` (never raw worker transcripts). Disabled completely when `!ctx.hasUI`.
- **Conversational Q&A / small edits:** Zero scout/worktree spin-up — Pi's main agent answers or edits directly.
- **Disk overhead:** Worktrees and temporary refs are pruned automatically after clean landing.

### Observability

- All landing outcomes (`run_applied`), rollbacks (`run_undone`), steering notes, and control actions are recorded in `events.jsonl` and `state.sqlite`.
- Mid-run milestones persist durably in Pi's session scrollback via `pi-troop-milestone` entries.
- `/troop status` and `troop_inspect` surface inline 1-line failure reasons for failed/blocked tasks.

### Compatibility

- **On-disk run state:** Additive SQLite columns (`runs.target_branch`, `runs.pre_apply_head_sha`, `runs.applied_head_sha`, `tasks.steering_notes_json`) migrate automatically on open; existing v1 databases remain fully readable.
- **Headless / CI scripts:** `!ctx.hasUI` runs never trigger `pi-troop-wakeup` turns, never prompt interactively, and keep all legacy subcommands working as hidden compatibility aliases (`/troop help --all`).
- **Pi extension API:** Uses `@earendil-works/pi-coding-agent >= 1.9.0` APIs (`pi.on("before_agent_start")`, `pi.registerTool`, `pi.appendEntry`, `pi.registerEntryRenderer`, `pi.sendMessage`, `pi.registerMessageRenderer`), with defensive guards for minimal test harnesses.

## Testing

- **Engine unit & real-Git integration tests:**
  - Additive SQLite migration on v1 databases (`target_branch`, `pre_apply_head_sha`, `applied_head_sha`, `steering_notes_json`).
  - `apply("auto")` across all 4 outcomes: fast-forward (`ff`), clean merge (`merge --no-edit`), dirty working tree fallback (`troop/result-<runId>`), and merge-conflict cleanup (`git merge --abort` + `troop/result-<runId>`).
  - Safe `undo()`: succeeds when all 4 preconditions hold; refuses safely with exact `git revert` command on wrong branch, moved `HEAD`, dirty working tree, or repeated undo.
  - `steerTask` in `rpc_detached` live mode, `delegation` cancel-with-note + retry fallback, queued-note injection, and `retryTask({ hint })` prompt delivery.
  - `getCompletionSummary()` output including `diffStat`, blackboard highlights, and `contracts.md` excerpt.
- **Extension & live orchestrator tests (`test/live-orchestrator.test.ts`):**
  - Idempotent controller-level auto-apply across `/troop "<goal>"`, `--plan` / `plan`, and paused-then-resumed runs (no double-apply or double-wakeup).
  - Durable `pi-troop-milestone` scrollback entries on scouting, task integration, pause/failure, final verify, and landing — without duplicate per-task toast spam.
  - Interactive `pi-troop-wakeup` (`triggerTurn: true`) on completion & pause checkpoints, and strict suppression when `!ctx.hasUI`.
  - `before_agent_start` injects live context + workspace-edit guardrail while active/warm and returns `undefined` when idle; `PI_SUBAGENT_CHILD === "1"` registers zero parent tools/hooks.
  - End-to-end execution of `troop_inspect`, `troop_steer`, and `troop_control`.
  - CLI parsing and UX regressions: `/troop undo`, `/troop stop [--force]` (alias `exit`), `/troop "<goal>" --plan`, `--flag=value`, bare `/troop` hub, hidden compatibility aliases, and `/troop configure` fixes.

## Rollout

- **Phase 1 (Shipped on `feat/live-pi-orchestrator-ux`):**
  - Pi-native live orchestrator (`before_agent_start` context injection + edit guardrail, `troop_inspect`, `troop_steer`, `troop_control`, `PI_SUBAGENT_CHILD` isolation).
  - Durable `pi-troop-milestone` scrollback cards and interactive-only `pi-troop-wakeup` completion/pause summaries.
  - Guaranteed controller-level auto-apply (`apply("auto")`), SQLite landing/undo metadata, and safe `/troop undo`.
  - Reliable steering across `rpc_detached` and `delegation` modes plus retry hints.
  - Slimmed primary command surface, bare `/troop` hub, `/troop stop`, and `/troop configure` bug fixes.
- **Phase 2 (Incremental Follow-Ups):**
  - Multi-wave ledger (`waves` SQLite table) if per-wave history and cross-wave cumulative budget tracking within a single run ID are needed beyond warm follow-up runs.
  - Full RFC-0003 Phase B bounded self-healing guardrails feeding live status updates directly into the same scrollback & wakeup pipeline.

## Alternatives

1. **Modal `pi.on("input")` interception with `/pi <message>` escape hatch (earlier RFC-0002 draft):**
   - *Design:* Intercept all plain interactive messages in Pi via `pi.on("input")`, route them through a read-only `troop-scout` triage classifier (`answer` / `direct_edit` / `followup_wave` or paused-state `RecoveryIntent`), require `/pi <message>` to reach normal Pi for a single turn, and require `/troop stop` to exit modal mode.
   - *Why rejected in favor of Pi-Native Live Orchestrator:*
     - **Modal trapping & cognitive tax:** Users had to track whether Pi was "in Troop mode", remember `/pi <msg>` for normal chat, and remember `/troop stop` to leave mode.
     - **Cold triage latency & redundant tokens:** Every casual question or tiny post-run tweak paid an extra scout LLM round-trip instead of letting Pi's main agent (which already holds the user's conversation context) answer or edit directly.
     - **Weaker mid-run & completion UX:** `pi.on("input")` only queued messages during active waves and provided no native way to wake Pi up with a human-readable summary when a run landed or paused.
     - **SDK friction:** `InputEvent.streamingBehavior` is always `undefined` when Pi's main LLM is idle, leaving modal routing without native steer-vs-followup semantics.
   - *Why the Pi-native approach wins:* `before_agent_start` + 3 focused tools (`troop_inspect`, `troop_steer`, `troop_control`) + `appendEntry` scrollback + `sendMessage(triggerTurn: true)` delivers zero modal trapping, zero idle overhead, immediate Q&A/tweaks in normal Pi, live mid-run steering, and reactive completion summaries — while keeping initial swarm launch explicitly user-controlled (`/troop "<goal>"`).
2. **Status quo (isolated one-shot runs + manual slash commands only):**
   - *Pros:* Zero parent-session tools or hooks.
   - *Cons:* Forces users to memorize 20+ slash commands, loses warm context on follow-ups, and leaves runs ending quietly without conversational summaries or natural steering.
3. **Always-running LLM supervisor loop (background orchestrator agent):**
   - *Pros:* Could watch raw worker stdout continuously.
   - *Cons:* High continuous token burn even during healthy parallel execution and weaker determinism than a TypeScript/SQLite state machine. Event-driven wakeups (`pi-troop-wakeup`) provide reactivity at zero idle cost.

## Open Questions

1. **Single-run multi-wave `waves` table vs. linked follow-up runs:** Should follow-up waves launched via `troop_steer(action: "followup")` eventually share a single `SwarmRun` record and `waves` ledger (enabling cumulative multi-wave `/troop undo` stepping), or keep each wave as a clean linked run with carried-forward contracts/blackboard?
2. **Proactive `/troop` launch tool:** We intentionally keep initial swarm launch explicit via `/troop "<goal>"` (not an unprompted LLM tool) so the main model never triggers multi-worktree runs unexpectedly; follow-ups require an active/warm run via `troop_steer(action: "followup")`. Revisit only if users ask for natural-language cold launches with explicit confirmation.

## References

- [RFC-0001: pi-troop Core Swarm Architecture](./0001-swarm-architecture.md)
- [RFC-0003: UX Simplification & Bounded Autonomy](./0003-ux-simplification-and-autonomy.md)
- [Command & Configuration Reference](../docs/reference.md)

## Updates

- 2026-12-11: Initial draft created (modal `pi.on("input")` persistent session design).
- 2026-12-12: Aligned with RFC-0003 command surface and documented Pi SDK `InputEvent.streamingBehavior` constraint.
- 2026-12-12: **Architectural pivot to Pi-Native Event-Driven Live Orchestrator** (implemented on `feat/live-pi-orchestrator-ux`) — replaced modal `pi.on("input")` interception and `/pi <msg>` escape hatches with `pi.on("before_agent_start")` live context injection + workspace-edit guardrail, 3 parent-session orchestrator tools (`troop_inspect`, `troop_steer`, `troop_control`), durable `pi-troop-milestone` scrollback cards (`appendEntry` + `registerEntryRenderer`), reactive interactive-only `pi-troop-wakeup` completion/pause summaries (`sendMessage(..., { triggerTurn: true })`), guaranteed controller-level auto-apply (`apply("auto")`), and deterministic safe `/troop undo`; moved modal `pi.on("input")` interception to Alternatives.
