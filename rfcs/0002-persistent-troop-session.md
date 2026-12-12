# RFC-0002: Persistent Troop Sessions & Conversational Follow-Ups

Table of Contents:

<!-- TOC start -->

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
  - [User Experience & Modal Session Lifecycle](#user-experience--modal-session-lifecycle)
  - [Pi Extension Hook Architecture (`input` Interception & Escape Hatches)](#pi-extension-hook-architecture-input-interception--escape-hatches)
  - [Follow-Up & Paused-State Recovery Triage](#follow-up--paused-state-recovery-triage)
  - [State Machine & Wave Data Model](#state-machine--wave-data-model)
  - [Git Branch, Auto-Apply, Wave Rollback & Dirty-Tree Sync](#git-branch-auto-apply-wave-rollback--dirty-tree-sync)
  - [Messages Received While a Wave Is Running](#messages-received-while-a-wave-is-running)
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

Status: Draft

Authors:

* [shettyh](https://github.com/shettyh)

## Summary

Today, every `/troop "<goal>"` invocation is a one-shot run: once all tasks integrate and apply, the run transitions to `completed` and exits. Any follow-up modification either drops back to single-agent Pi (without the swarm's contracts or blackboard discoveries) or requires launching a brand-new `/troop` run that scouts the repository cold.

This RFC — designed as a companion to [RFC-0003: UX Simplification & Bounded Autonomy](./0003-ux-simplification-and-autonomy.md) — introduces **Persistent Troop Sessions**: a modal interactive workflow where a swarm stays attached to the Pi session in an `awaiting_followup` state after completing a wave. Plain interactive messages are intercepted via Pi's `input` extension hook and routed deterministically by run state + lightweight triage:

- In `awaiting_followup`, plain text is classified into the cheapest appropriate execution path (`answer`, `direct_edit`, or `followup_wave`) with full continuity of `contracts.md`, blackboard discoveries, and Git state.
- In `paused` (one of RFC-0003's 4 human checkpoints), plain text routes through lightweight **recovery triage** (`"retry t2 with timeout 60s"`, `"increase budget to $15"`, `"skip docs and continue"`, `"change contract to return null"`), actively **shrinking** the command surface by retiring manual DAG/recovery slash commands from daily interactive use.

Users leave a persistent session cleanly via `/troop stop` (alias `/troop exit`), can roll back the last auto-applied wave safely with `/troop undo`, and can send a one-off prompt to normal Pi via `/pi <message>`.

## Motivation

Real feature development is rarely single-shot. A typical session looks like:

1. `/troop --session "Migrate storage layer to async API"` → completes and lands 6 tasks cleanly.
2. User inspects the result and wants to iterate:
   - *"Why did you keep `syncFallback` in `adapter.ts`?"*
   - *"Add exponential backoff retries to the async write path."*
   - *"Update the CLI commands and integration tests to surface retry errors."*
3. If a wave hits one of RFC-0003's 4 human checkpoints (e.g., budget ceiling or an escalated failure), the user wants to respond in plain English (*"raise budget to $15 and continue"* or *"retry storage-tests with a 60s timeout"*) rather than memorizing DAG surgery flags.

With one-shot runs, each follow-up or intervention hits friction:

- **Lost shared memory:** Starting a new `/troop "<follow-up>"` discards `contracts.md`, all committed blackboard entries (hidden invariants, test quirks, interface conventions discovered by Wave 1 workers), and task ownership history, forcing the scout to re-discover the codebase from scratch.
- **Command ceremony & surface bloat:** Without conversational routing, users must repeat `/troop "..."` on every iterative turn and memorize legacy mid-run/recovery subcommands (`/troop retry`, `/troop skip`, `/troop amend`, `/troop diagnose`, `/troop add-task`, `/troop steer`).
- **All-or-nothing overhead:** Without turn triage, sending a quick question or 1-file tweak to a swarm either forces the user to switch mental modes back to plain Pi or pays full multi-worktree scouting overhead unnecessarily.

## Goals

- Keep a `SwarmRun` alive across multiple iterative **waves** in an `awaiting_followup` state until the user runs `/troop stop` (or `/troop exit`).
- **Shrink, rather than bloat, pi-troop's user-facing surface** in alignment with RFC-0003: add no redundant subcommands or Tier-1 config knobs, and use plain-text input while `paused` or `contract_review` to retire manual recovery/DAG commands from interactive workflows.
- Intercept plain interactive user messages in Pi via `pi.on("input", ...)` without relying on unsupported Pi SDK fields (`InputEvent.streamingBehavior`), without squatting on Pi host keybindings, and without breaking slash commands or pasted Markdown.
- Avoid "swarm tax" on small follow-ups by classifying each follow-up into one of three paths: `answer` (read-only Q&A), `direct_edit` (single-worker fast path), or `followup_wave` (parallel DAG wave).
- Preserve `contracts.md`, committed blackboard discoveries, and task/wave history across waves so later waves start warm rather than cold.
- Keep Git state safe across waves when `autoApply` is enabled, including per-wave `preApplyHeadSha` / `appliedHeadSha` tracking for safe `/troop undo` rollback without ever clobbering uncommitted work.
- Maintain zero idle LLM cost while `awaiting_followup` (the orchestrator remains a deterministic TypeScript controller backed by SQLite, not a continuously polling LLM process).
- Keep persistent sessions opt-in during initial rollout (`--session` flag or Tier-2 JSON `sessionMode: "persistent"`) and always default headless (`!ctx.hasUI`) runs to `"oneshot"`.

## Non-Goals

- Keeping worker subagent LLM processes or Git worktrees running while idle between waves (idle sessions must consume zero tokens and minimal disk).
- Running multiple concurrent Troop Sessions in the same repository/Pi session.
- Replacing Pi's main agent with a persistent chat-room LLM orchestrator that holds the full conversation transcript of every worker.
- Silently auto-committing, auto-stashing, or overwriting uncommitted user edits in `ctx.cwd`.
- Adding live streaming/ticking progress output or durable scrollback narration changes (explicitly deferred to a separate UX pass, matching RFC-0003).

## Design

### User Experience & Modal Session Lifecycle

```text
  [Normal Pi]
       │
       │  /troop --session "Migrate storage layer to async API"
       ▼
  ┌──────────────────────────────────────────────────────────────────────┐
  │ Troop Session Active  (status bar: "TROOP • wave 1 running (2/4)")   │
  │                                                                      │
  │   scouting ──► running ──► verifying_final ──► auto-apply wave 1     │
  │                  │                                    │              │
  │                  ▼ (RFC-0003 4 checkpoints only)      ▼              │
  │               paused ◄── plain-text recovery triage   │              │
  │                                                       ▼              │
  │   ┌───────────────────────────────────────────────────────────────┐  │
  │   │ awaiting_followup  ("TROOP • ready (wave 1) — /troop stop")   │  │
  │   │                                                               │  │
  │   │  • Plain text        ──► Follow-up triage:                    │  │
  │   │      ├─ answer        ──► Read-only reply (no worktrees)      │  │
  │   │      ├─ direct_edit   ──► 1-worker fast path + apply          │  │
  │   │      └─ followup_wave ──► Wave N+1 parallel DAG + apply       │  │
  │   │                                                               │  │
  │   │  • /pi <message>     ──► Single-turn escape to Normal Pi      │  │
  │   │  • /troop            ──► Contextual TUI hub (Diff/Undo/Stop)  │  │
  │   │  • /troop undo       ──► Safe rollback of last applied wave   │  │
  │   │  • /command          ──► Passed through to Pi normally        │  │
  │   │  • /troop stop|exit  ──► Complete & return to Normal Pi       │  │
  │   └───────────────────────────────────────────────────────────────┘  │
  └──────────────────────────────────────────────────────────────────────┘
       │
       │  /troop stop  (alias: /troop exit)
       ▼
  [Normal Pi]   (status bar & widget cleared)
```

Key UX affordances aligned with RFC-0003:

1. **Unmistakable status pill:** While a Troop Session is active, `ctx.ui.setStatus("pi-troop", ...)` displays a persistent footer badge:
   - `TROOP • wave 1 running (2/4 tasks)`
   - `TROOP • ready (wave 1 applied) — type a follow-up or /troop stop`
   - `TROOP • paused (<checkpoint>) — reply in plain text or run /troop`
2. **Compact idle widget:** While `awaiting_followup`, the widget shrinks to 1–2 lines summarizing waves completed, cumulative spend, and exit hint (`Type a follow-up, /pi <msg> for Pi, /troop for menu, or /troop stop to exit.`).
3. **Bare `/troop` contextual TUI hub:** Typing bare `/troop` while a session is active opens RFC-0003's contextual TUI hub (`ctx.ui.select` / `ctx.ui.custom`):
   - In `awaiting_followup`: `[Diff | Undo last wave | Stop session]`
   - In `running` / `scouting` / `verifying_final`: `[Inspect task | Diff | Pause | Clear queued follow-ups (if any) | Stop]`
   - In `paused`: 1-line cause + checkpoint-specific actions (`[Resume / +Budget | Retry / Skip | Diff | Stop]`)
4. **Slash commands always pass through:** Any input starting with `/` (e.g. `/troop diff`, `/troop undo`, `/troop stop`, `/model`, `/reload`) is never captured as a follow-up prompt.
5. **Collision-free single-turn escape hatch (`/pi <message>`):** Typing `/pi <message>` bypasses Troop interception for that single turn and forwards `<message>` to normal Pi without closing the Troop Session. Unlike a `> ` prefix, `/pi ` never collides with pasted Markdown blockquotes.

### Pi Extension Hook Architecture (`input` Interception & Escape Hatches)

Pi's `@earendil-works/pi-coding-agent` extension API provides `pi.on("input", handler)` with `InputEvent` and `InputEventResult`:

```ts
// From @earendil-works/pi-coding-agent ExtensionAPI:
// InputEvent: { type: "input"; text: string; images?: ImageContent[]; source: "interactive" | "rpc" | "extension"; streamingBehavior?: "steer" | "followUp" }
// InputEventResult: { action: "continue" } | { action: "transform"; text: string; images?: ImageContent[] } | { action: "handled" }
```

> **Verified Pi SDK Constraint (`InputEvent.streamingBehavior`):** In `@earendil-works/pi-coding-agent`, Pi only populates `event.streamingBehavior` (`"steer"` vs `"followUp"`, mapped from `Enter` vs `Alt+Enter`) when Pi's main LLM is actively streaming (`this.isStreaming === true`). Because `pi-troop` runs as an external TypeScript controller while Pi's main LLM is idle, `streamingBehavior` is always `undefined` during Troop sessions. Additionally, Pi's host TUI owns `Shift+Tab`, `Ctrl+G`, `Alt+Enter`, and `Esc`. Therefore, `pi-troop` **must never** rely on `InputEvent.streamingBehavior` or squat on host Pi keybindings; plain-text routing is determined purely by `run.status` and lightweight triage.

Proposed `input` handler routing rules (evaluated top-to-bottom):

| Order | Condition | Action | Behavior |
| --- | --- | --- | --- |
| 1 | No active Troop Session (`controller === null` or terminal) | `{ action: "continue" }` | Normal Pi |
| 2 | `event.source === "extension"` | `{ action: "continue" }` | Never intercept extension-emitted messages |
| 3 | `event.text.trimStart()` matches `/^\/pi(?:\s+([\s\S]+))$/` | `{ action: "transform", text: stripped }` | Single-turn escape: forward `<message>` to normal Pi without leaving the Troop Session |
| 4 | `event.text.trimStart().startsWith("/")` | `{ action: "continue" }` | Allow all other slash commands (`/troop ...`, `/reload`, `/model`, etc.) |
| 5 | `run.status === "awaiting_followup"` | `{ action: "handled" }` | Dispatch follow-up triage (`answer` / `direct_edit` / `followup_wave`) |
| 6 | `run.status === "running" \| "verifying_final" \| "scouting"` | `{ action: "handled" }` | Queue as pending follow-up for the next wave (managed via bare `/troop` hub) |
| 7 | `run.status === "paused"` | `{ action: "handled" }` | Route to lightweight **paused-state recovery triage** (see below) |
| 8 | `run.status === "contract_review"` | `{ action: "handled" }` | Treat as conversational plan/contract revision feedback (triggers re-scout with feedback, per RFC-0003) |

> **Headless / non-interactive safety:** When `!ctx.hasUI` (headless or CI runs), `sessionMode` is always forced to `"oneshot"` so scripts using `/troop "<goal>"` or `/troop --yes "<goal>"` terminate cleanly upon Wave 1 completion rather than hanging in `awaiting_followup`.

### Follow-Up & Paused-State Recovery Triage

#### 1. Follow-Up Triage (`run.status === "awaiting_followup"`)

To make modal mode feel snappy rather than heavy, every follow-up message enters a lightweight **triage step** run by `troop-scout` (read-only, tight tool budget, e.g. soft `6` / hard `10` tools) primed with:

- Current `contracts.md`
- Committed blackboard entries from prior waves
- Compact wave summary (prior goals, task titles, modified paths, `git diff --stat`)
- User's follow-up prompt

The scout outputs a structured `FollowupPlan`:

```ts
export type FollowupTriageKind = "answer" | "direct_edit" | "followup_wave";

export interface FollowupPlan {
  kind: FollowupTriageKind;
  rationale: string;
  /** Present when kind === "answer" */
  answerMarkdown?: string;
  /** Optional incremental contract amendment when interfaces change */
  contractAmendment?: {
    summary: string;
    amendedContractsMarkdown: string;
  };
  /** Present when kind === "direct_edit" (len === 1) or "followup_wave" (len >= 1) */
  tasks?: ScoutTaskDraft[];
}
```

Execution by triage kind:

1. **`answer` (Read-Only Q&A):**
   - No worktrees created, no commits, no verifier.
   - Displays `answerMarkdown` cleanly in Pi and records a lightweight `wave` audit entry (`triage_kind: "answer"`).
   - Returns immediately to `awaiting_followup`.
2. **`direct_edit` (Single-Worker Fast Path):**
   - Triggered when the follow-up touches a narrow file set (1 task) and does not alter cross-module contracts.
   - Spawns 1 `troop-worker` directly in a worktree and runs scope check + `perMergeVerifyCommands` / `finalVerifyCommands`. Fresh-context verifier behavior follows the active RFC-0003 `profile` (`fast` skips fresh verifier; `balanced` and `thorough` run it — no separate `directEditSkipVerifier` knob).
   - Auto-applies onto the branch (recording `preApplyHeadSha` / `appliedHeadSha`) and returns to `awaiting_followup`.
3. **`followup_wave` (Parallel DAG Wave `N + 1`):**
   - Triggered for multi-file or cross-cutting follow-ups.
   - If `contractAmendment` is present, bumps `contractVersion` and updates `contracts.md` before dispatching Wave `N + 1` tasks.
   - Runs the standard RFC-0001 parallel DAG scheduler, blackboard, serialized merge queue, and RFC-0003 bounded autonomy guardrails.
   - Auto-applies Wave `N + 1` commits (when `autoApply: true`) and returns to `awaiting_followup`.

If the user launched the session with `--plan` (or the `thorough` profile), `followup_wave` drafts pause at `contract_review` for approval before dispatching; otherwise waves execute straight through without extra prompts.

#### 2. Paused-State Recovery Triage (`run.status === "paused"`)

Under RFC-0003, a run only pauses for **4 high-value human checkpoints** (plan/contract gate, untrusted repo commands, `budget_exceeded`, and escalated/irreversible failures). Rather than punting the user back to legacy DAG slash commands (`/troop retry`, `/troop skip`, `/troop amend`, `/troop diagnose`, `/troop add-task`), plain text typed while `paused` runs through a lightweight **recovery triage** classifier (primed with the pause reason, failed/blocked task summaries, current budget, and `contracts.md`):

```ts
export type RecoveryIntentKind =
  | "answer"         // Read-only question about why it paused (stays paused)
  | "raise_budget"   // e.g. "increase budget to $15" or "add $5 and continue"
  | "retry_task"     // e.g. "retry t2 with timeout 60s" (attaches user hint to retry prompt)
  | "skip_task"      // e.g. "skip docs task and continue"
  | "amend_contract" // e.g. "change API contract to return null" (drafts amendment)
  | "remediate"      // e.g. "add a migration helper for legacy rows and finish"
  | "stop";          // e.g. "stop here, keep what we have"
```

Safety guardrails for paused-state recovery triage:

- **No silent policy bypass:** Recovery triage never bypasses untrusted project shell command approval, `protectedPaths`, or `integrity_error` halts.
- **Explicit confirmation for destructive or budget-expanding actions:** `raise_budget` echoes the parsed new USD ceiling before resuming; `amend_contract` that deterministically invalidates ≥1 `integrated` task shows the contract diff and asks for 1-click confirmation (preserving RFC-0003's breaking-amendment checkpoint).
- **Direct resume on safe actions:** Safe `retry_task` (with the user's hint injected into the worker prompt), `skip_task`, and targeted `remediate` apply and resume immediately in one step — eliminating the legacy two-step "mutate DAG then `/troop resume`" ceremony.
- **Ambiguity fallback:** If the classifier cannot map the message with high confidence, it answers conversationally and offers the bare `/troop` checkpoint menu without mutating run state.

### State Machine & Wave Data Model

#### Updated `RunStatus`

Add one non-terminal state to `RunStatus` in `src/types.ts`:

```ts
export type RunStatus =
  | "scouting"
  | "contract_review"
  | "running"
  | "verifying_final"
  | "paused"
  | "awaiting_followup" // NEW: non-terminal idle state between waves
  | "completed"
  | "failed"
  | "aborted";
```

State transitions:

- `verifying_final` → `awaiting_followup` (when `sessionMode === "persistent"` and `ctx.hasUI`)
- `verifying_final` → `completed` (when `sessionMode === "oneshot"` or `!ctx.hasUI`)
- `awaiting_followup` → `scouting` (on follow-up message)
- `awaiting_followup` → `completed` (on `/troop stop` or alias `/troop exit`)
- `awaiting_followup` → `aborted` (on `/troop stop --force` / explicit abort)

#### SQLite Schema Additions (`schemaVersion: 2`, additive migration)

Keep existing tables backwards-compatible and add:

```sql
CREATE TABLE IF NOT EXISTS waves (
  wave_number        INTEGER PRIMARY KEY,
  goal               TEXT NOT NULL,
  triage_kind        TEXT NOT NULL, -- 'initial' | 'answer' | 'direct_edit' | 'followup_wave'
  base_commit        TEXT NOT NULL,
  end_commit         TEXT,
  status             TEXT NOT NULL, -- 'scouting' | 'running' | 'completed' | 'failed' | 'aborted' | 'rolled_back'
  applied_to_head    INTEGER NOT NULL DEFAULT 0,
  pre_apply_head_sha TEXT,          -- HEAD right before auto-apply (for safe /troop undo)
  applied_head_sha   TEXT,          -- HEAD right after auto-apply (verified before /troop undo)
  created_at         TEXT NOT NULL,
  completed_at       TEXT
);

CREATE TABLE IF NOT EXISTS queued_followups (
  id         TEXT PRIMARY KEY,
  prompt     TEXT NOT NULL,
  created_at TEXT NOT NULL,
  status     TEXT NOT NULL -- 'queued' | 'consumed' | 'cancelled'
);
```

And add additive columns (migrated automatically on open):

- `runs.target_branch TEXT` — branch checked out when the session started (or `NULL` if detached HEAD).
- `runs.session_mode TEXT NOT NULL DEFAULT 'oneshot'` — `'oneshot' | 'persistent'`.
- `runs.current_wave INTEGER NOT NULL DEFAULT 1`.
- `tasks.wave_number INTEGER NOT NULL DEFAULT 1`.

Existing v1 runs open seamlessly with `session_mode = 'oneshot'` and `wave_number = 1`.

### Git Branch, Auto-Apply, Wave Rollback & Dirty-Tree Sync

Because Wave 1 auto-applies to the user's current branch by default, the user can freely inspect, run tests, make manual edits, or undo a wave between waves.

1. **Per-wave rollback metadata & safe `/troop undo`:**
   - Whenever a wave auto-applies (or is landed via `/troop apply`), persist both `pre_apply_head_sha` (user branch `HEAD` immediately prior to landing) and `applied_head_sha` (branch `HEAD` immediately after landing) on the `waves` row.
   - Running `/troop undo` inspects the latest applied wave and executes a clean rollback **only when all three preconditions hold**:
     1. Current branch matches `run.targetBranch` (`git symbolic-ref --short HEAD === run.targetBranch`; never resets a different branch created at the same commit).
     2. Current `git rev-parse HEAD === wave.applied_head_sha` (no manual commits have been stacked on top).
     3. `ctx.cwd` has a clean working tree (no uncommitted edits or staged changes).
   - When all three hold, `/troop undo` resets the branch cleanly to `wave.pre_apply_head_sha`, resets the integration ref to match (keeping the wave's commits inspectable via reflog/audit record), marks the wave `rolled_back`, and stays in `awaiting_followup` so the user can immediately redirect.
   - If any precondition fails (branch mismatch, dirty tree, or newer commits on `HEAD`), `/troop undo` **never** runs a destructive `git reset --hard`; instead it refuses safely and prints the exact manual recovery command (`git revert <preApplyHeadSha>..<appliedHeadSha>`).
2. **Branch check before Wave `N + 1`:**
   - Compare current `git symbolic-ref --short HEAD` against `run.targetBranch`.
   - If the user switched branches mid-session, refuse to silently apply to the new branch. Prompt: `[Re-anchor session to <newBranch> | Keep on review branch (--no-apply) | Stop session]`.
3. **Working tree check (when `autoApply: true`):**
   - If `ctx.cwd` is clean:
     - Read current `HEAD` as `waveBaseCommit`.
     - If `HEAD` moved forward since Wave `N` (user made manual commits between waves), advance `refs/heads/troop/<runId>/integration` to `waveBaseCommit` so Wave `N + 1` builds directly on top of the user's manual commits.
   - If `ctx.cwd` has uncommitted changes:
     - Do **not** auto-stash or auto-commit user files.
     - Prompt: *"Working tree has uncommitted changes (`foo.ts`). Commit/stash first so Wave `N + 1` can include and auto-apply cleanly, or run isolated on a review branch."*
4. **When `autoApply: false`:**
   - All waves accumulate sequentially on `refs/heads/troop/<runId>/integration` without touching `ctx.cwd`.
   - On `/troop stop` (or `/troop exit`), if unapplied commits exist, offer a 1-click prompt: `[Apply to current branch & stop | Keep on review branch & stop]`.
5. **Worktree cleanup between waves:**
   - After each wave finishes and applies cleanly, remove worker/scout/verify worktrees so disk stays clean while idle, while preserving `state.sqlite`, `contracts.md`, and `events.jsonl` under `.pi/troop/<runId>/`.
   - On `/troop stop` (when all waves are applied), mark the run `completed` and delete temporary `troop/<runId>/*` refs.

### Messages Received While a Wave Is Running

If the user types a plain message while Wave `N` is still `running`, `scouting`, or `verifying_final`:

1. Insert the message into `queued_followups` (`status: 'queued'`).
2. Emit one concise ambient notification: `Queued follow-up for after wave N (1 pending). Open /troop to view or clear.`
3. Show `queued: 1` in the live widget.
4. As soon as Wave `N` finishes (and auto-applies), automatically dequeue and combine/dispatch pending follow-ups into Wave `N + 1`.
5. If Wave `N` pauses at one of RFC-0003's checkpoints, queued follow-ups stay pending (never discarded silently) and can be inspected or cleared from the bare `/troop` contextual hub — eliminating any need for a standalone `/troop queue` subcommand.

### Context Carry-Over Across Waves

To keep token usage bounded across multi-wave sessions while preserving institutional memory:

- **Contracts (`contracts.md`):** Passed in full (latest `contractVersion`), as it is the canonical compact interface specification.
- **Blackboard:** Committed entries are passed to the follow-up scout (prioritizing `decision`, `warning`, and `interface` entries; bounded by an internal character/entry budget with oldest `info` entries summarized or truncated first).
- **Wave ledger:** A compact structured summary per prior wave (goal, task IDs + titles + touched paths, commit range, rollback status) rather than raw worker transcripts.
- **Fresh workers:** Workers in Wave `N + 1` still start with clean, isolated context windows containing only their task spec, `contracts.md`, and relevant blackboard entries — preserving RFC-0001's core anti-saturation guarantee.

### Configuration & Command Surface (Alignment with RFC-0003)

To keep pi-troop's primary surface at RFC-0003's minimal footprint (6 primary subcommands + default `/troop "<goal>"` + bare `/troop` hub), RFC-0002 introduces **zero new primary subcommands** and **zero Tier-1 wizard knobs**:

- **Canonical commands reused from RFC-0003:**
  - `/troop stop` (with `/troop exit` as alias): cleanly completes and leaves an `awaiting_followup` session (while in `running`/`paused`, opens `[Pause | Abort | Cancel]` per RFC-0003).
  - `/troop` (bare): opens the contextual TUI hub (including Diff, Undo wave, Clear queued follow-ups, Stop).
  - `/troop undo`: safely rolls back the latest auto-applied wave when on `run.targetBranch`, `HEAD === appliedHeadSha`, and `ctx.cwd` is clean.
  - `/troop "<goal>"`: starts a new swarm, or attaches a follow-up wave when a session is warm.
  - `/pi <message>`: single-turn escape hatch to normal Pi without leaving the active Troop Session.
- **Explicitly omitted / retired additions (preventing surface bloat):**
  - **No `/troop done`**, **no `/troop queue [list|clear]`**, **no `/troop followup`** (all absorbed by `/troop stop`, bare `/troop` hub, and `/troop "<goal>"` / plain-text input).
  - **No `> <message>` escape prefix** (replaced by `/pi <message>` to avoid colliding with pasted Markdown blockquotes).
  - **No `maxWavesPerSession` or `directEditSkipVerifier` config keys:** wave count uses an internal loop-breaker ceiling (`INTERNAL_MAX_WAVES_PER_SESSION = 10`), and `direct_edit` verifier behavior is derived directly from RFC-0003's `profile` (`fast` vs `balanced` / `thorough`).
- **Opt-in activation (Tier-2 JSON + CLI flag):**
  - CLI opt-in flag: `/troop --session "<goal>"` enables `sessionMode: "persistent"` for that interactive run.
  - Tier-2 JSON-only key (`~/.pi/agent/troop.json` or `.pi/troop.json`): `"sessionMode": "oneshot" | "persistent"` (default `"oneshot"` during Phase 1 rollout; always forced to `"oneshot"` when `!ctx.hasUI`). Not added to the Tier-1 `/troop configure` wizard.

## Impact Analysis

pi-troop features and components that this RFC interacts with.

### Planning & Contracts

- [x] Codebase scouting & decomposition (follow-up triage prompt, `FollowupPlan`, and paused-state `RecoveryIntent` classifier)
- [x] Contract freeze (optional incremental `contractVersion++` between waves; breaking-amendment guardrail during paused recovery)
- [x] Human approval / steering checkpoints (`--plan` / `thorough` wave review vs default auto-run; plain-text recovery on RFC-0003's 4 checkpoints)

### Task DAG & Scheduling

- [x] Task schema & dependency graph (`wave_number` column; unique task IDs across waves, e.g. `w2-t1`)
- [ ] File ownership & path leasing (unchanged within each wave)
- [ ] Dynamic task proposals & re-planning (unchanged within each wave; inherits RFC-0003 `auto_admit` guardrails)
- [x] Retry, backoff, and escalation policies (queued follow-ups wait if active wave pauses/fails; plain-text retry attaches user hint)

### Blackboard & Shared State

- [x] On-disk state store & durability / crash recovery (`schemaVersion: 2`, `waves` with rollback SHAs & `queued_followups` tables, `/reload` restores `awaiting_followup`)
- [x] Blackboard entries (carried forward across waves with bounded prompt injection)
- [ ] Cross-process worker protocol (unchanged)

### Worker Execution & Isolation

- [x] Git worktree lifecycle & cleanup (cleanup between waves; preserve run store until `/troop stop`)
- [ ] Worker roles, prompts, and context construction (workers remain fresh-context per task)
- [ ] Capability ceilings & tool permissions (unchanged)

### Merge & Verification Gate

- [x] Integration branch & serialized merge queue (re-anchoring integration branch to updated `HEAD` between waves; per-wave `preApplyHeadSha` / `appliedHeadSha` for `/troop undo`)
- [ ] Rebase / conflict resolution policy (unchanged)
- [ ] Deterministic verifiers (unchanged)
- [x] Fresh-context adversarial validation (inherits RFC-0003 `profile` for both `direct_edit` and `followup_wave`)

### Runner Backends

- [ ] `RunnerAdapter` interface (unchanged)
- [ ] `pi-subagents` RPC & workflow integration (unchanged)
- [ ] Alternative / direct SDK runners (unchanged)

### Pi Extension & UX

- [x] Commands (reuses RFC-0003's `/troop stop` [alias `exit`], bare `/troop` hub, `/troop undo`, `/pi <msg>`, plus opt-in `--session`) & `pi.on("input", ...)` hook
- [x] TUI widgets & live status views (`TROOP • ready` status pill + compact idle widget; no live streaming/scrollback narration changes)
- [x] Configuration & budgets (Tier-2 JSON `sessionMode`; cumulative budget reporting across waves)

## Operations

### Performance & Cost

- **Idle cost:** Zero tokens while `awaiting_followup` — no background polling LLM.
- **Triage cost:** One small read-only scout call (soft 6 / hard 10 tools) per follow-up or paused-recovery turn. For Q&A (`answer`), this avoids multi-worker fan-out and saves 5–10x tokens compared to cold re-scouting.
- **Disk overhead:** Worktrees are pruned after each completed & applied wave, so persistent sessions keep only `.pi/troop/<runId>/` metadata (~KB–MB) on disk while idle.
- **Budget guardrails:** `maxBudgetUsd` remains the single primary economic guardrail enforced cumulatively across waves (and can be raised conversationally when `budget_exceeded` triggers, or via the bare `/troop` prompt `[+$5 & Resume] [+$10 & Resume] [Stop]`). An internal ceiling (`INTERNAL_MAX_WAVES_PER_SESSION = 10`) prevents runaway unattended loops without exposing another knob.

### Observability

- All follow-up triage decisions (`answer`, `direct_edit`, `followup_wave`), paused-state recovery classifications, wave boundaries, branch re-anchors, `/troop undo` rollbacks, and queued follow-ups are logged to `events.jsonl` and persisted in `state.sqlite`.
- `/troop status` displays wave history (e.g. `Wave 1: 4/4 integrated | Wave 2 (active): 1/2 integrated`) alongside cumulative budget.
- FleetView reflects active waves while running and clears active workers when idle in `awaiting_followup`.

### Compatibility

- **On-disk run state:** Additive SQLite migration from `schemaVersion: 1` → `2` (`waves` table with rollback SHAs, `queued_followups` table, defaulted columns on `runs` and `tasks`). Existing completed runs remain readable for `/troop status`, `/troop diff`, and cleanup.
- **`pi-subagents`:** No new `pi-subagents` RPC features required.
- **Pi extension API:** Uses existing `pi.on("input", ...)`, `ctx.ui.setStatus(...)`, `ctx.ui.setWidget(...)`, and `ctx.ui.select(...)` APIs in `@earendil-works/pi-coding-agent >= 1.9.0`, without relying on `InputEvent.streamingBehavior` or overriding host keybindings.

## Testing

- **Unit tests:**
  - `input` hook routing matrix (idle vs `awaiting_followup` vs `running` vs `paused` vs `contract_review` vs terminal; `/pi <message>` single-turn transform vs generic `/` pass-through; pasted `> markdown quote` treated as normal follow-up, NOT escaped; `source === "extension"` pass-through; explicit check that routing does not depend on `streamingBehavior`).
  - SQLite v1 → v2 additive migration and `waves` (`pre_apply_head_sha`, `applied_head_sha`) / `queued_followups` CRUD.
  - `FollowupPlan` and `RecoveryIntent` JSON parsers & schema validation, plus breaking-amendment guardrail in recovery triage.
  - Bounded blackboard carry-over selection.
- **Integration tests:**
  - Multi-wave lifecycle on a real temporary Git repo: Wave 1 (`initial`) → auto-apply → manual user commit on `HEAD` → Wave 2 (`followup_wave`) re-anchors cleanly → auto-apply → `/troop stop` (and `/troop exit` alias).
  - Safe `/troop undo`: succeeds cleanly when on `run.targetBranch`, `HEAD === appliedHeadSha`, and tree is clean; refuses safely with exact `git revert` hint when on a different branch, when tree is dirty, or when a newer manual commit exists on `HEAD`.
  - Paused-state recovery triage: `budget_exceeded` + `"add $5 and continue"` resumes cleanly; `task_failed` + `"retry t2 with timeout 60s"` retries with hint and auto-resumes; `"skip docs and continue"` skips and auto-resumes.
  - Dirty working tree between waves: refuses silent overwrite, offers safe isolated fallback.
  - Branch switch between waves: detects mismatch and prompts instead of applying to wrong branch.
  - Queued follow-up submitted during Wave 1 executes automatically once Wave 1 settles, and can be cleared via the bare `/troop` hub when paused.
  - `/reload` while `awaiting_followup` restores persistent status badge and accepts follow-ups without losing wave history.
- **Real-repository dogfooding:**
  - Multi-wave scenario in `bench/` testing Wave 1 feature implementation + Wave 2 Q&A (`answer`) + Wave 3 narrow tweak (`direct_edit`) + `/troop undo` + Wave 4 cross-cutting follow-up (`followup_wave`).

## Rollout

Aligned with **Phase C** of [RFC-0003](./0003-ux-simplification-and-autonomy.md) (built on top of RFC-0003's Phase A slimmed surface and Phase B bounded autonomy):

- **Phase 1 (Opt-in):**
  - Implement `awaiting_followup`, SQLite v2 migration (including rollback SHAs), `pi.on("input", ...)` with `/pi <msg>`, follow-up & paused-state recovery triage, `/troop stop` (alias `/troop exit`), `/troop undo` per-wave integration, and `--session` flag / Tier-2 JSON `sessionMode`.
  - Default `sessionMode: "oneshot"` initially so existing workflows are unaffected; users opt in via `/troop --session "<goal>"` or Tier-2 JSON `"sessionMode": "persistent"`.
- **Phase 2 (Dogfooding & Tuning):**
  - Measure triage accuracy, accidental-trigger rate, and latency on real repos; refine `direct_edit` and paused-recovery heuristics and prompt budgets.
- **Phase 3 (Default Promotion Gate):**
  - Only promote `sessionMode: "persistent"` as the interactive default after dogfooding confirms low misclassification and crisp exit ergonomics (keeping `!ctx.hasUI` permanently `"oneshot"`, and exposing a `--oneshot` opt-out flag only if/when default promotion happens).
- **Docs updates:**
  - Update `README.md` Quick Start and `docs/reference.md` once Phase 1 lands.

## Alternatives

1. **Status quo (one-shot runs only):**
   - *Pros:* Zero modal state, simplest mental model.
   - *Cons:* Every iterative follow-up loses warm swarm context (`contracts.md`/blackboard) or forces manual `/troop "..."` repetition, and paused runs remain tied to legacy slash commands.
2. **Non-modal warm memory (explicit `/troop "<follow-up>"` only):**
   - *Pros:* No `input` interception and zero risk of mode confusion; normal Pi handles small edits directly.
   - *Cons:* Users iterating across multiple swarm waves must keep typing `/troop "..."` and manually decide on every turn whether a change belongs in normal Pi or Troop.
   - *Note:* The wave storage + context carry-over mechanics in this RFC are directly reusable even when `sessionMode === "oneshot"` via `/troop "<follow-up>"` attaching to a warm run when explicitly requested — without needing a separate `/troop followup` subcommand.
3. **Parent-session `troop` LLM tool (Pi's main agent routes everything):**
   - *Pros:* No modal UI; Pi handles small questions/edits natively and invokes `troop` for large tasks.
   - *Cons:* Introduces a parent-session tool (departing from RFC-0001's explicit user-controlled swarm invocation) and leaves token-heavy swarm triggering to the main model's judgment rather than explicit user intent.

## Open Questions

1. **Promotion threshold for interactive default:** What dogfooding metrics (triage accuracy, median triage latency, accidental-capture rate) should gate promoting `sessionMode: "persistent"` from opt-in `--session` to the interactive default in Phase 3?
2. **Mid-wave live steering vs. queuing:** While a wave is actively `running`, should plain text always queue for Wave `N + 1` (simplest, lowest risk of mid-flight churn), or should a lightweight classifier detect urgent cancellation/redirect intent (*"stop, use Postgres instead of SQLite"*) and offer `[Pause & redirect now | Queue for next wave]`?
3. **Budget extension UX across waves:** When a multi-wave session hits `maxBudgetUsd`, should plain-text recovery (`"add $5"`) and the inline prompt (`[+$5 & Resume] [+$10 & Resume] [Stop]`) always extend the *cumulative* session cap, or reset a per-wave allowance?

## References

- [RFC-0001: pi-troop Core Swarm Architecture](./0001-swarm-architecture.md)
- [RFC-0003: UX Simplification & Bounded Autonomy](./0003-ux-simplification-and-autonomy.md)
- [Command & Configuration Reference](../docs/reference.md)

## Updates

- 2026-12-11: Initial draft created.
- 2026-12-12: Aligned with RFC-0003 so persistent sessions shrink rather than bloat pi-troop's surface — removed `/troop done`, `/troop queue`, `/troop followup`, `> ` escape syntax, `maxWavesPerSession`, and `directEditSkipVerifier`; standardized on `/troop stop` (alias `exit`), `/pi <message>`, bare `/troop` contextual hub, and `/troop undo` with per-wave rollback SHAs; added paused-state plain-text recovery triage; documented the Pi SDK `InputEvent.streamingBehavior` constraint.
