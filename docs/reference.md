# pi-troop Command & Configuration Reference

This document covers the live conversational workflow, primary `/troop` commands, Pi orchestrator tools, hidden compatibility aliases, CLI flags, configuration options, persistence paths, and extension details.

---

## Conversational Workflow (Pi-Native Live Orchestrator)

`pi-troop` keeps **Pi's own main agent alive** as the live orchestrator during and after a swarm run — without modal input trapping or escape hatches:

1. **Launch:** Run `/troop "<goal>"` (add `--plan` to review contracts before execution, or `--no-apply` to keep commits on the integration branch).
2. **Durable mid-run scrollback milestones:** Meaningful run events (scouting plan started, task integrated, failure/escalation/pause checkpoint, final verification started, landing outcome) are written directly to Pi's chat scrollback as compact `pi-troop-milestone` cards. Because they use `pi.appendEntry`, they remain durable in your scrollback with **zero LLM token bloat**.
3. **Steer, inspect & recover in plain English:** While a run is active or warm in the session, `pi.on("before_agent_start")` injects a compact live snapshot (goal, status, tasks, pause reason, budget, landing status) plus a workspace-edit guardrail so Pi will not directly edit your working tree while workers are running. Just type naturally in Pi chat:
   - *"How is task 2 going? Show me its diff."* → `troop_inspect`
   - *"Tell the storage worker to keep the sync fallback export."* → `troop_steer`
   - *"Raise budget to $15 and continue"* or *"Skip docs"* → `troop_control`
   - When idle (no active or warm run), `before_agent_start` returns `undefined` for zero overhead.
4. **Automatic landing & reactive summary:** When a run finishes (across uninterrupted `/troop "<goal>"`, `--plan` / `plan`, and paused-then-resumed runs), the controller automatically runs smart landing (`apply("auto")`) and — in interactive Pi (`ctx.hasUI`) — wakes Pi's main agent up once via `pi-troop-wakeup` to deliver a crisp summary of what changed, what passed verification, how it landed, and how to roll back with `/troop undo`. Interactive pause checkpoints also trigger a wakeup explaining the cause and options.
5. **Headless safety (`!ctx.hasUI`):** Non-interactive and CI runs **never** trigger LLM wakeup turns (`triggerTurn: true`) and never block on interactive prompts.

---

## Primary Commands

| Command | Description |
| --- | --- |
| `/troop "<goal>" [flags]` | Default 1-command run: scouts the repo, freezes contracts, runs workers in parallel, verifies, and auto-applies cleanly. Primary flags: `--plan`, `--no-apply`, `--max-budget <usd\|none>`, `--concurrency <n>`, `--yes` |
| `/troop` | Bare contextual TUI hub (`ctx.ui.select`) when a run exists in interactive Pi (Status, Diff, Apply/Undo, Pause/Resume, Stop, Configure, Help); prints compact primary help when idle or headless |
| `/troop status` | Show current run progress, task states (with inline 1-line failure reasons for failed/blocked tasks), and budget usage |
| `/troop diff [taskId]` | Inspect the integration branch diff or a single task's diff |
| `/troop undo` | Safe 1-step rollback of the last applied run (refuses cleanly with an exact `git revert` command if branch changed, tree is dirty, or `HEAD` moved) |
| `/troop stop [--force]` | Zero-LLM kill switch: aborts the active run immediately without prompting (`--force` also cleans up worktrees and temporary branches). Aliases: `/troop exit`, `/troop abort` |
| `/troop configure [subcommand]` | Interactive setup wizard (`show`, `set`, `unset`, `reset` also supported for CLI/JSON) |
| `/troop help [--all]` | Show compact primary command card; pass `--all` to list all hidden compatibility aliases |

> **Tip:** Wrapping your goal in quotes (e.g. `/troop "clean up auth module"`) guarantees it will never collide with subcommand names such as `clean`, `apply`, or `status`. Unquoted multi-word goals also work whenever the first word isn't a subcommand. Both `--flag value` and `--flag=value` syntax are supported.

### Auto-Apply, Smart Landing & Safe `/troop undo`

When `autoApply` is enabled (the default), the controller's completion listener lands verified commits automatically across **all** paths — `/troop "<goal>"`, `--plan` / `/troop plan`, and paused-then-resumed runs — using three-tier smart landing (`apply("auto")`):

1. **Fast-forward (`ff`):** If your working tree is clean and `HEAD` has not moved, fast-forwards your current branch directly to the verified integration commit.
2. **Clean merge (`merge`):** If your working tree is clean and `HEAD` moved forward, runs `git merge --no-edit`. If any merge conflict occurs, `pi-troop` immediately runs `git merge --abort` to leave your working tree untouched and falls through to Step 3.
3. **Non-destructive review branch (`branch`):** If your working tree is dirty or a merge conflicts, `pi-troop` **never modifies your working files** — it creates an unchecked-out review branch `troop/result-<runId>` and reports the exact fallback reason so you can inspect with `/troop diff` and merge manually later.

Whenever changes land directly onto your branch (`ff`, `merge`, or `cherry-pick`), `pi-troop` cleans up temporary worktrees/refs and persists `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` in SQLite.

**Safe `/troop undo` guarantees:** `/troop undo` resets your branch back to `preApplyHeadSha` **only** when all four preconditions hold:
1. Rollback metadata (`preApplyHeadSha` and `appliedHeadSha`) exists for the run (double-undo is refused).
2. Your current branch matches `targetBranch` (refuses on detached `HEAD` or after switching branches).
3. Current `HEAD` still equals `appliedHeadSha` (no newer commits stacked on top).
4. Your working tree is clean (`git status --porcelain` is empty).

If any precondition fails, `/troop undo` never runs `git reset --hard`; it refuses safely and prints the exact manual `git revert <preApplyHeadSha>..<appliedHeadSha>` command.

Pass `--no-apply` per run or run `/troop configure set autoApply false` to always inspect before applying.

---

## Pi Orchestrator Tools

`pi-troop` registers three focused tools on Pi's main agent so you can inspect, steer, and control runs in plain English. These tools are **never** registered inside spawned worker subagents (`PI_SUBAGENT_CHILD === "1"`).

### `troop_inspect`

Read-only inspection of the active or latest Troop run.

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `"status" \| "task" \| "diff" \| "logs" \| "contracts"` | What to inspect |
| `taskId` | `string` *(optional)* | Target task ID for `"task"` or single-task `"diff"` |
| `limit` | `number` *(optional)* | Max recent audit log entries for `"logs"` |

### `troop_steer`

Steer active/queued workers, retry failed tasks with hints, or kick off a follow-up wave.

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `"steer_task" \| "retry_task" \| "followup"` | Steering operation |
| `taskId` | `string` *(optional)* | Target task ID (required for `"steer_task"` and `"retry_task"`) |
| `message` | `string` | Plain-English steering instruction, retry hint, or follow-up goal |

- **`steer_task`:** Sends a live RPC steer when the worker is running in `rpc_detached` mode. In `delegation` mode (not live-steerable), it persists your note on the task, gracefully cancels the active worker, re-queues the task without burning failure escalation, and injects your note directly into the worker's prompt. On `pending`/`queued` tasks, it attaches the note for prompt injection on dispatch.
- **`retry_task`:** Persists your hint onto the task's steering notes, re-queues the failed task, and auto-resumes if the run was paused on `task_failed`.
- **`followup`:** Launches a follow-up swarm run carrying forward warm contracts and blackboard context after a previous run finishes.

### `troop_control`

Deterministic lifecycle and checkpoint control invoked by Pi on your behalf. Never bypasses `protectedPaths` or untrusted repository shell command trust gates.

| Parameter | Type | Description |
| --- | --- | --- |
| `action` | `"pause" \| "resume" \| "skip_task" \| "approve_proposal" \| "reject_proposal" \| "apply" \| "undo" \| "stop"` | Control operation |
| `taskId` | `string` *(optional)* | Task ID for `"skip_task"` |
| `proposalId` | `string` *(optional)* | Proposal ID for `"approve_proposal"` / `"reject_proposal"` |
| `reason` | `string` *(optional)* | Optional reason (e.g. for `"reject_proposal"`) |
| `maxBudgetUsd` | `number` *(optional)* | New USD budget ceiling when calling `"resume"` |
| `stopActive` | `boolean` *(optional)* | Stop active workers immediately on `"pause"` |
| `unblockDependents` | `boolean` *(optional)* | Unblock dependent tasks on `"skip_task"` |
| `force` | `boolean` *(optional)* | Also clean up worktrees and temporary branches on `"stop"` |

---

## Run & Plan Flags

Primary flags (accepted on `/troop "<goal>"`, as well as hidden aliases `run` and `plan`):

| Flag | Description |
| --- | --- |
| `--plan` | Gate on interactive contract & task review before execution (still auto-applies cleanly on completion unless `--no-apply` is set) |
| `--no-apply` / `--apply` | Disable or enable automatic smart landing onto your current branch |
| `--max-budget <usd\|none>` | Optional maximum estimated spend in USD before pausing (default: unlimited) |
| `--concurrency <n>` | Maximum parallel workers |
| `--yes`, `-y` | Skip interactive confirmation prompts (for headless/scripted runs) |

Advanced & per-role override flags:

| Flag | Description |
| --- | --- |
| `--max-spawns <n\|none>` | Optional maximum total subagent spawns per run (default: unlimited) |
| `--subagent-timeout <ms\|none>` | Optional hard per-subagent timeout in ms (`1..2147483647`; default: unlimited) |
| `--scout-tool-budget <soft/hard\|hard\|none>` | Optional read/search tool-call cap for `troop-scout` (default: unlimited) |
| `--verifier-tool-budget <soft/hard\|hard\|none>` | Optional read/search tool-call cap for `troop-verifier` (default: unlimited) |
| `--no-verifier` | Skip fresh-context verifier review before merging |
| `--proposal-policy <human_gate\|auto_admit>` | Require manual approval or auto-admit worker task proposals |
| `--worker-mode <delegation\|rpc_detached>` | Explicit worker execution mode (`rpc_detached` is auto-preferred when `pi-subagents` advertises `suppressNotify`; `delegation` supports steering via graceful cancel-with-note + retry) |
| `--scout-model <m[:t]>` | Override scout model (and optional `:thinking` level) |
| `--worker-model <m[:t]>` | Override worker model (and optional `:thinking` level) |
| `--verifier-model <m[:t]>` | Override verifier model (and optional `:thinking` level) |
| `--scout-thinking <lvl>` | Override scout thinking level (`off\|minimal\|low\|medium\|high\|xhigh\|max`) |
| `--worker-thinking <lvl>` | Override worker thinking level |
| `--verifier-thinking <lvl>` | Override verifier thinking level |

Example with per-role overrides:

```text
/troop --plan --max-budget=15 --scout-model anthropic/claude-opus-4:high --worker-model anthropic/claude-sonnet-4:medium "Refactor storage layer"
```

---

## Hidden Compatibility Aliases (`/troop help --all`)

All legacy subcommands continue working for existing scripts and muscle memory, hidden from default `/troop help` and Tab completion:

| Legacy Command | Primary / Conversational Equivalent |
| --- | --- |
| `/troop plan <goal> [flags]` | `/troop --plan "<goal>" [flags]` |
| `/troop run <goal> [flags]` | `/troop "<goal>" [flags]` |
| `/troop review`, `/troop approve` | Bare `/troop` hub (or `--yes` for headless) |
| `/troop inspect <taskId>` | `/troop status` or ask Pi (`troop_inspect`) |
| `/troop logs [limit]` | Ask Pi (`troop_inspect`) |
| `/troop apply [auto\|ff\|merge\|cherry-pick\|branch] [name]` | Automatic smart landing on completion; bare `/troop` hub or `troop_control` |
| `/troop pause [--stop-active]`, `/troop resume [--max-budget <usd\|none>] [--max-spawns <n\|none>]` | Ask Pi (`troop_control`) or bare `/troop` hub |
| `/troop steer <taskId> <message...>` | Type naturally in Pi chat (`troop_steer`) |
| `/troop retry <taskId>`, `/troop skip <taskId> [--unblock-dependents]` | Type naturally in Pi chat (`troop_steer` / `troop_control`) |
| `/troop proposals [approve\|reject ...]`, `/troop amend [--manual] [feedback...]`, `/troop diagnose` | Ask Pi (`troop_control` / `troop_inspect`) or bare `/troop` |
| `/troop add-task ...` | Follow-up goal or `troop_steer(action: "followup")` |
| `/troop exit`, `/troop abort`, `/troop fail [reason]` | `/troop stop [--force]` |
| `/troop clean [--delete-branches]` | Runs automatically after clean branch landing |

---

## Configuration

Settings resolve in order of increasing precedence:

1. Built-in defaults
2. Global config — `~/.pi/agent/troop.json`
3. Project config — `<repoRoot>/.pi/troop.json`
4. Per-run CLI flags

Manage settings with `/troop configure`:

- `/troop configure` — interactive setup wizard (role models, guardrails, verification commands, raw JSON editor)
- `/troop configure show` — inspect effective settings and where each value comes from
- `/troop configure set <key> <value> [--project]` — e.g. `worker.model anthropic/claude-sonnet-4:high`, `maxConcurrency 6`, `autoApply false`
- `/troop configure unset <key> [--project]` / `reset [--project]` — clear or reset saved settings

### Configurable Keys

- **Models & Thinking:** `scout.model`, `scout.thinking`, `worker.model`, `worker.thinking`, `verifier.model`, `verifier.thinking`
- **Execution & Guardrails:** `workerExecutionMode`, `proposalPolicy`, `maxConcurrency`, `maxBudgetUsd`, `scoutToolBudget`, `verifierToolBudget`, `maxTotalSpawns`, `requireFreshVerifier`, `autoApply`, `subagentTimeoutMs`, `stallTimeoutMs`, `maxProposedTasksPerRun`, `maxProposalDepth`
- **Worktree & Verification:** `worktreeNodeModulesMode`, `worktreeSetupCommand`, `perMergeVerifyCommands`, `finalVerifyCommands`, `protectedPaths`, `preserveVerifyCachePaths`

`maxBudgetUsd`, `maxTotalSpawns`, `subagentTimeoutMs`, `scoutToolBudget`, and `verifierToolBudget` all default to **unlimited** (no cap enforced unless configured). Configure `maxBudgetUsd` with a positive USD amount (e.g. `15.5`), `maxTotalSpawns` with a positive integer (e.g. `32`), `subagentTimeoutMs` with a hard per-subagent timeout in milliseconds (`1..2147483647`; when unlimited, `pi-troop` explicitly sends `2147483647` ms so `pi-subagents` never applies its 30-minute default timeout), and `scoutToolBudget`/`verifierToolBudget` with `<soft>/<hard>` (e.g. `25/40`), `<hard>` (e.g. `40`), or a JSON object (`{"soft":25,"hard":40}` or `{"hard":40}`). All five caps accept `none`/`unlimited` (saved as `null`, allowing project config or CLI flags to override a global cap back to unlimited while `unset` inherits).

`stallTimeoutMs` (default `300000` ms) is strictly an **advisory inactivity alert** (notification + audit log) and never kills, stops, or fails a subagent.

### Project Command Trust

Shell commands configured in `<repoRoot>/.pi/troop.json` (`worktreeSetupCommand`, `perMergeVerifyCommands`, `finalVerifyCommands`) are never run automatically. Interactive runs prompt once for approval and re-prompt if any command changes; non-interactive runs ignore untrusted commands unless previously approved interactively.

---

## Persistence

- **Run state:** Stored per run under `<repoRoot>/.pi/troop/<runId>/` (`state.sqlite`, `contracts.md`, `events.jsonl`; automatically added to `.git/info/exclude` so your working tree stays clean). Persists `targetBranch`, `preApplyHeadSha`, and `appliedHeadSha` for deterministic `/troop undo`, plus per-task steering notes.
- **Worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux).
- **Config:** Saved in `~/.pi/agent/troop.json` (global) and `<repoRoot>/.pi/troop.json` (project).

---

## Extension Footprint & Caveats

### What `pi-troop` adds to Pi

- **Slash command:** `/troop`
- **Parent-session orchestrator tools (main Pi session only; skipped when `PI_SUBAGENT_CHILD === "1"`):** `troop_inspect`, `troop_steer`, `troop_control`
- **Subagent roles:** registers `troop-scout`, `troop-worker`, and `troop-verifier` with `pi-subagents` (worker coordination tools are loaded only inside spawned worker subagents)
- **Scrollback & wakeup rendering:**
  - `pi-troop-milestone` (`pi.appendEntry` + `pi.registerEntryRenderer`) for durable mid-run milestone cards with zero LLM token overhead
  - `pi-troop-wakeup` (`pi.sendMessage(..., { triggerTurn: true })` + `pi.registerMessageRenderer`) for interactive-only completion and pause summaries
- **Widget & status:** shows live swarm progress while a run is active and clears automatically when idle
- **Events hooked:**
  - `session_start`: registers roles and reconciles any active run across restarts or `/reload`
  - `before_agent_start`: injects compact live Troop context + workspace-edit guardrail only when a run is active or warm; returns `undefined` when idle
  - `session_shutdown`: cleans up active controllers and registered roles
- **No `pi.on("input")` hijacking** and **no global Pi keybindings**.

### Dependencies & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi (`@earendil-works/pi-coding-agent >= 1.9.0`)**, and **`pi-subagents >= 0.90.0`** loaded in your Pi session.
- Requires a Git repository. When auto-applying with a dirty working tree or merge conflict, `pi-troop` leaves your working files untouched and creates a non-destructive `troop/result-<runId>` review branch.
- Plain-English steering works in both `rpc_detached` (live RPC steer, auto-preferred when `pi-subagents` advertises `suppressNotify`) and `delegation` (graceful cancel-with-note + retry fallback). Active-worker `/reload` survival requires `rpc_detached`.
- Project-configured shell commands in `.pi/troop.json` are ignored in non-interactive sessions unless previously approved interactively.
