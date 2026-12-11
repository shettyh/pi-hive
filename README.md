# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). Splits large features and cross-cutting refactors into parallel tasks with upfront interface contracts, isolated Git worktrees, and verified sequential merges onto a dedicated integration branch.

## What it adds

- **Slash command:** `/troop` for planning, running, monitoring, steering, configuring, and applying swarm runs.
- **Subagent roles:** registers `troop-scout`, `troop-worker`, and `troop-verifier` with `pi-subagents`.
- **Widget & status:** shows live swarm progress while a run is active and clears automatically when idle.
- **Events hooked:**
  - `session_start`: registers roles and reconciles any active run across restarts or `/reload`.
  - `session_shutdown`: cleans up active controllers and registered roles.
- No parent-session tools, no keybindings, no custom entry types. (Worker coordination tools are loaded only inside spawned worker subagents.)

## How it works

1. **Plan & review contracts** — A read-only scout inspects your repository, proposes a task plan with shared interface contracts and non-overlapping file ownership, and lets you review or edit the plan before any code changes start.
2. **Run workers in parallel** — Independent tasks execute concurrently in isolated Git worktrees. Workers can share discoveries with each other and propose follow-up tasks when they hit unexpected work.
3. **Verify & merge serially** — Finished tasks are merged one by one onto an integration branch, checked for file scope and test/build commands, and reviewed by a fresh-context verifier. Your working tree stays untouched until you apply the result.
4. **Stay in control** — Pause or resume runs, amend contracts mid-flight, approve or reject proposed tasks, steer detached workers, and enforce concurrency, spawn, and budget limits.

For full design and protocol details, see [RFC-0001](https://github.com/shettyh/pi-troop/blob/main/rfcs/0001-swarm-architecture.md).

## Install

`pi-troop` delegates worker execution through `pi-subagents`, so install both packages in Pi:

```bash
pi install npm:pi-subagents
pi install npm:pi-troop
```

Try it for a single session without saving to Pi settings:

```bash
pi -e npm:pi-troop
```

Or from a local checkout:

```bash
pi -e .
```

## Usage

Inside a Pi session in your Git repository:

```text
/troop plan "Migrate storage layer to async API"   # scout repo, review/edit contracts, approve to start
/troop status                                      # inspect task progress and budget usage
/troop diff                                        # review the integration branch diff
/troop apply                                       # apply completed changes to your branch
/troop clean                                       # remove temporary worktrees and refs
```

Use `/troop run "<goal>"` to scout and run straight through (add `--yes` to skip interactive contract confirmation).

## Commands

| Command | Description |
| --- | --- |
| `/troop plan <goal> [flags]` | Scout the repo, review/edit contracts, and start the swarm on approval |
| `/troop run <goal> [--yes] [flags]` | Scout, freeze contracts, and run the swarm to completion |
| `/troop configure [show \| set \| unset \| reset]` | Open the interactive config wizard or manage global/project settings |
| `/troop status` | Show current run progress, task states, and budget usage |
| `/troop diff [taskId]` | Inspect the integration branch diff or a single task's diff |
| `/troop apply [ff\|merge\|cherry-pick\|branch] [name]` | Apply a completed run's integration branch to your repository |
| `/troop pause [--stop-active]` | Pause dispatching (drains active workers unless `--stop-active`) |
| `/troop resume [--max-budget <usd>] [--max-spawns <n>]` | Resume a paused run, optionally raising limits |
| `/troop retry <taskId>` | Reset retry budget and re-queue a failed or paused task |
| `/troop skip <taskId> [--unblock-dependents]` | Skip a task (blocks dependents unless `--unblock-dependents`) |
| `/troop add-task ...` | Inject a new task into the active run |
| `/troop proposals [approve\|reject ...]` | Review, approve, or reject follow-up tasks proposed by workers |
| `/troop amend [--manual] [feedback...]` | Update contracts mid-run and reconcile affected tasks |
| `/troop steer <taskId> <message...>` | Send a live steering message to a detached worker (`rpc_detached` mode) |
| `/troop diagnose` | Run read-only scout diagnosis on verification failures or escalations |
| `/troop fail [reason]` | Mark a paused run as failed |
| `/troop abort` | Abort the active swarm run |
| `/troop clean [--delete-branches]` | Clean up worktrees and temporary refs for a finished run |
| `/troop help` | Show full command and flag reference |

**Common `/troop plan` & `/troop run` flags:** `--concurrency <n>`, `--max-budget <usd>`, `--max-spawns <n>`, `--no-verifier`, `--proposal-policy <human_gate|auto_admit>`, `--worker-mode <delegation|rpc_detached>`, and per-role model/thinking overrides (`--scout-model`, `--worker-model`, `--verifier-model`, `--scout-thinking`, `--worker-thinking`, `--verifier-thinking`).

## Configuration

Settings resolve in order of increasing precedence:

1. Built-in defaults
2. Global config — `~/.pi/agent/troop.json`
3. Project config — `<repoRoot>/.pi/troop.json`
4. Per-run CLI flags

Manage configuration with `/troop configure`:

- `/troop configure` — interactive setup wizard (role models, guardrails, verification commands, raw JSON editor)
- `/troop configure show` — inspect effective settings and where each value comes from
- `/troop configure set <key> <value> [--project]` — e.g. `worker.model anthropic/claude-sonnet-4:high`, `maxConcurrency 6`
- `/troop configure unset <key> [--project]` / `reset [--project]` — clear or reset saved settings

Per-run role overrides accept `<provider/model>[:thinking]` (`off|minimal|low|medium|high|xhigh|max`):

```text
/troop run --scout-model anthropic/claude-opus-4:high --worker-model anthropic/claude-sonnet-4:medium "Refactor storage layer"
```

**Project command trust:** Shell commands configured in `.pi/troop.json` (`worktreeSetupCommand`, `perMergeVerifyCommands`, `finalVerifyCommands`) are never run automatically—interactive runs prompt once for approval and re-prompt if commands change; non-interactive runs ignore untrusted commands.

## Persistence

- **Run state:** Stored per run under `<repoRoot>/.pi/troop/<runId>/` (automatically added to `.git/info/exclude` so your working tree stays clean).
- **Worktrees:** Isolated worker and verification worktrees live in your OS cache directory (`~/Library/Caches/pi-troop/worktrees` on macOS, `~/.cache/pi-troop/worktrees` on Linux) and are cleaned up with `/troop clean`.
- **Config:** Saved in `~/.pi/agent/troop.json` (global) and `<repoRoot>/.pi/troop.json` (project).

## Dependencies

- **Node.js** `>= 24.0.0`
- **Pi** (`@earendil-works/pi-coding-agent >= 1.9.0`)
- **`pi-subagents`** `>= 0.90.0` loaded in your Pi session
- **Git**

## Caveats

- Requires a Git repository; `/troop apply` refuses a dirty working tree (except when applying to a new `branch`).
- Requires `pi-subagents` to be installed and loaded in your Pi session.
- Live worker steering (`/troop steer`) and `/reload` survival for active workers require `--worker-mode rpc_detached` (default mode is `delegation`).
- Project-configured shell commands in `.pi/troop.json` are ignored in non-interactive sessions unless previously approved interactively.

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

For end-to-end synthetic benchmarks and live Pi dogfooding scenarios, see [`bench/README.md`](https://github.com/shettyh/pi-troop/blob/main/bench/README.md).

## License

Licensed under the [Apache License, Version 2.0](https://github.com/shettyh/pi-troop/blob/main/LICENSE).
