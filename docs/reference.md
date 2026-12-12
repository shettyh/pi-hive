# pi-troop Command & Configuration Reference

This document covers all `/troop` subcommands, CLI flags, configuration options, persistence paths, and extension details.

---

## Commands

### Starting a Swarm

| Command | Description |
| --- | --- |
| `/troop "<goal>" [--no-apply] [flags]` | Default 1-command run: scouts the repo, freezes contracts, executes in parallel, verifies, and auto-applies to your current branch |
| `/troop plan <goal> [flags]` | Scout the repo, review or edit contracts/tasks interactively, and start the swarm in the background on approval |
| `/troop run <goal> [--yes] [--no-apply] [flags]` | Scout, review contracts (skipped with `--yes`), run the swarm to completion, and auto-apply (unless `--no-apply`) |

> **Tip:** Wrapping your goal in quotes (e.g. `/troop "clean up auth module"`) guarantees it will never collide with subcommand names such as `clean`, `apply`, or `status`. Unquoted multi-word goals also work whenever the first word isn't a subcommand.

#### Run & Plan Flags

| Flag | Applies to | Description |
| --- | --- | --- |
| `--no-apply` / `--apply` | `/troop "<goal>"`, `run` | Disable or enable auto-applying completed changes to your current branch |
| `--yes`, `-y` | `run` | Skip interactive contract confirmation |
| `--concurrency <n>` | all | Maximum parallel workers |
| `--max-budget <usd\|none>` | all | Optional maximum estimated spend in USD before pausing (default: unlimited) |
| `--max-spawns <n\|none>` | all | Optional maximum total subagent spawns per run (default: unlimited) |
| `--subagent-timeout <ms\|none>` | all | Optional hard per-subagent timeout in ms (`1..2147483647`; default: unlimited) |
| `--scout-tool-budget <soft/hard\|hard\|none>` | all | Optional read/search tool-call cap for `troop-scout` (default: unlimited) |
| `--verifier-tool-budget <soft/hard\|hard\|none>` | all | Optional read/search tool-call cap for `troop-verifier` (default: unlimited) |
| `--no-verifier` | all | Skip fresh-context verifier review before merging |
| `--proposal-policy <human_gate\|auto_admit>` | all | Require manual approval or auto-admit worker task proposals |
| `--worker-mode <delegation\|rpc_detached>` | all | Worker execution mode (`delegation` default; `rpc_detached` enables live `/troop steer` and `/reload` survival) |
| `--scout-model <m[:t]>` | all | Override scout model (and optional thinking level) |
| `--worker-model <m[:t]>` | all | Override worker model (and optional thinking level) |
| `--verifier-model <m[:t]>` | all | Override verifier model (and optional thinking level) |
| `--scout-thinking <lvl>` | all | Override scout thinking level (`off\|minimal\|low\|medium\|high\|xhigh\|max`) |
| `--worker-thinking <lvl>` | all | Override worker thinking level |
| `--verifier-thinking <lvl>` | all | Override verifier thinking level |

Example with per-role overrides:

```text
/troop --scout-model anthropic/claude-opus-4:high --worker-model anthropic/claude-sonnet-4:medium "Refactor storage layer"
```

---

### Inspecting & Landing Changes

| Command | Description |
| --- | --- |
| `/troop status` | Show current run progress, task states, and budget usage |
| `/troop diff [taskId]` | Inspect the integration branch diff or a single task's diff |
| `/troop apply [ff\|merge\|cherry-pick\|branch] [name]` | Manually apply a completed run's integration branch to your repository |
| `/troop clean [--delete-branches]` | Clean up temporary worktrees and refs for a finished run |

#### Auto-Apply Behavior

When a `/troop "<goal>"` or `/troop run` session completes with `autoApply` enabled (the default):

1. `pi-troop` attempts a clean fast-forward (`ff`) of your current branch to the verified integration commit.
2. If fast-forward succeeds, temporary worktrees and `troop/<runId>/*` refs are cleaned up automatically, and you get a `git diff <base>..HEAD` hint to inspect the landed commits.
3. If your working tree is dirty, `HEAD` diverged, or the run paused/failed, `pi-troop` **never modifies your working tree** — all verified commits stay safely on the integration branch so you can inspect with `/troop diff` and land later with `/troop apply`.

Pass `--no-apply` per run or set `/troop configure set autoApply false` to always inspect before applying.

---

### Mid-Run Control

| Command | Description |
| --- | --- |
| `/troop pause [--stop-active]` | Pause dispatching (drains active workers unless `--stop-active`) |
| `/troop resume [--max-budget <usd\|none>] [--max-spawns <n\|none>]` | Resume a paused run, optionally raising or clearing budget or spawn limits |
| `/troop proposals [approve\|reject ...]` | List, approve, or reject follow-up tasks proposed by workers |
| `/troop amend [--manual] [feedback...]` | Update contracts mid-run (via scout or editor) and reconcile affected tasks |
| `/troop steer <taskId> <message...>` | Send a live steering message to a detached worker (`rpc_detached` mode) |
| `/troop add-task [--before <taskId>] --title "<t>" --paths "<p1,p2>" [--deps "<d1,d2>"] [--criteria "<c1;c2>"] [--description "<d>"]` | Inject a new task into the active run's DAG |

---

### Recovery & Stopping

| Command | Description |
| --- | --- |
| `/troop diagnose` | Run read-only scout diagnosis on verification failures or verifier escalations |
| `/troop retry <taskId>` | Reset retry budget and re-queue a failed or paused task |
| `/troop skip <taskId> [--unblock-dependents]` | Skip a task (blocks dependents unless `--unblock-dependents`) |
| `/troop fail [reason]` | Mark a paused run as failed |
| `/troop abort` | Abort the active swarm run |
| `/troop help` | Show in-session command reference |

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

- **Run state:** Stored per run under `<repoRoot>/.pi/troop/<runId>/` (automatically added to `.git/info/exclude` so your working tree stays clean).
- **Worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux).
- **Config:** Saved in `~/.pi/agent/troop.json` (global) and `<repoRoot>/.pi/troop.json` (project).

---

## Extension Footprint & Caveats

### What `pi-troop` adds to Pi

- **Slash command:** `/troop`
- **Subagent roles:** registers `troop-scout`, `troop-worker`, and `troop-verifier` with `pi-subagents`
- **Widget & status:** shows live swarm progress while a run is active and clears automatically when idle
- **Events hooked:**
  - `session_start`: registers roles and reconciles any active run across restarts or `/reload`
  - `session_shutdown`: cleans up active controllers and registered roles
- No parent-session tools, no keybindings, and no custom entry types. (Worker coordination tools are loaded only inside spawned worker subagents.)

### Dependencies & Caveats

- Requires **Node.js `>= 24.0.0`**, **Git**, **Pi (`@earendil-works/pi-coding-agent >= 1.9.0`)**, and **`pi-subagents >= 0.90.0`** loaded in your Pi session.
- Requires a Git repository; applying changes to your current branch refuses a dirty working tree (use `/troop apply branch <name>` to create a review branch without touching your checkout).
- Live worker steering (`/troop steer`) and `/reload` survival for active workers require `--worker-mode rpc_detached` (default mode is `delegation`).
- Project-configured shell commands in `.pi/troop.json` are ignored in non-interactive sessions unless previously approved interactively.
