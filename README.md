# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). Splits large features and cross-cutting refactors into parallel tasks with upfront interface contracts, isolated Git worktrees, verified sequential merges, and a **live Pi-native conversational orchestrator**.

## Install

`pi-troop` delegates worker execution through `pi-subagents`, so install both packages in Pi:

```bash
pi install npm:pi-subagents
pi install npm:pi-troop
```

Or try it for a single session without saving to Pi settings:

```bash
pi -e npm:pi-troop
```

Requires **Node.js `>= 24`**, **Git**, **Pi `>= 1.9`**, and **`pi-subagents >= 0.90`**.

## Quick Start

Inside a Pi session in your Git repository, start a swarm with `/troop`:

```text
/troop "Migrate storage layer to async API"
```

From there, the workflow stays completely natural inside your normal Pi chat — no modal lock-in and no subcommand memorization:

1. **Watch durable milestones in scrollback** — Compact milestone cards appear directly in Pi's chat scrollback as scouting finishes, tasks integrate, verification runs, and changes land (zero LLM token bloat).
2. **Steer and inspect by typing naturally** — Pi's own main agent stays alive as the live orchestrator while the swarm runs. Just type normally in Pi:
   - *"How is task 2 doing?"*
   - *"Tell the auth worker to keep the cookie fallback"*
   - *"Raise budget to $15 and continue"* or *"Skip the docs task"*
3. **Automatic smart landing & completion summary** — When the swarm finishes (including after `--plan` reviews or pause/resume cycles), verified commits automatically land on your branch (`ff` → clean `merge` → non-destructive `troop/result-<runId>` review branch if your tree is dirty or conflicts). Pi wakes up automatically with a concise summary of what changed, what passed, and how it landed.
4. **Instant zero-LLM safety controls** — Undo a landed run cleanly in one step with `/troop undo`, abort immediately with `/troop stop` (add `--force` to also clean up worktrees and branches), or open the contextual action hub with bare `/troop`.

Want to review the plan first or customize defaults?

- **Review contracts before coding:** `/troop --plan "Migrate storage layer to async API"`
- **Keep changes on an integration branch:** `/troop --no-apply "Migrate storage layer to async API"`
- **Customize defaults:** `/troop configure` opens an interactive wizard for role models, budgets, concurrency, auto-apply, and verification commands.

## How it works

1. **Scout & lock contracts** — A read-only scout inspects your repository and designs a task DAG with shared interface contracts and non-overlapping file ownership.
2. **Run workers in parallel** — Independent tasks execute concurrently in isolated Git worktrees while Pi's main agent remains live to answer questions, steer workers (`troop_steer`), or handle checkpoints (`troop_control`).
3. **Verify & merge serially** — Finished tasks merge one by one onto an integration branch, checked for strict file scope, test/build commands, and fresh-context verification.
4. **Land cleanly & summarize** — Verified commits auto-apply safely onto your branch (or fall back non-destructively to `troop/result-<runId>`), temporary worktrees are cleaned up, and Pi summarizes the result with `/troop undo` guidance.

For architecture and UX design details, see [RFC-0001](https://github.com/shettyh/pi-troop/blob/main/rfcs/0001-swarm-architecture.md), [RFC-0002](https://github.com/shettyh/pi-troop/blob/main/rfcs/0002-persistent-troop-session.md), and [RFC-0003](https://github.com/shettyh/pi-troop/blob/main/rfcs/0003-ux-simplification-and-autonomy.md).

## Primary Commands & Pi Orchestrator Tools

### Daily Commands

| Command | Description |
| --- | --- |
| `/troop "<goal>"` | Start a swarm (`--plan`, `--no-apply`, `--max-budget <usd\|none>`, `--concurrency <n>`, `--yes`) |
| `/troop` | Open the contextual TUI hub for the active run (or show compact help when idle) |
| `/troop status` | Show current run progress, task states with inline failure reasons, and budget |
| `/troop diff [taskId]` | Inspect the integration branch diff or a single task's diff |
| `/troop undo` | Safe 1-step rollback of the last auto-applied run (refuses safely if tree is dirty or `HEAD` moved) |
| `/troop stop [--force]` | Zero-LLM kill switch to abort the active run immediately (`--force` also cleans worktrees & branches; aliases: `exit`, `abort`) |
| `/troop configure` | Interactive defaults wizard (`show`, `set`, `unset`, `reset` also supported) |
| `/troop help [--all]` | Show primary commands (`--all` lists all hidden compatibility aliases) |

All legacy/advanced subcommands (`plan`, `run`, `apply`, `pause`, `resume`, `steer`, `retry`, `skip`, `proposals`, `amend`, `diagnose`, `inspect`, `logs`, `clean`, etc.) remain available as hidden compatibility aliases — run `/troop help --all` to view them.

### Live Pi Orchestrator Tools

When a Troop run is active or warm in your session, Pi's main agent automatically receives compact live context and three tools (never registered inside worker subagents):

- **`troop_inspect`** — Read-only inspection of run status, individual tasks, diffs, audit logs, and frozen contracts.
- **`troop_steer`** — Steer running or queued workers in plain English (live RPC steer in `rpc_detached`, or graceful cancel-with-note + retry in `delegation`), retry failed tasks with hints, or launch follow-up waves.
- **`troop_control`** — Pause, resume (with optional budget bump), skip tasks, approve/reject proposals, apply, undo, or stop a run conversationally.

See the full [Command & Configuration Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md) for tool parameters, flags, smart landing & undo guarantees, configuration files, and extension details.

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
