# pi-troop

Multi-agent swarm orchestration extension for [Pi](https://pi.dev). Splits large features and cross-cutting refactors into parallel tasks with upfront interface contracts, isolated Git worktrees, and verified sequential merges.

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

Inside a Pi session in your Git repository, give `/troop` a goal:

```text
/troop "Migrate storage layer to async API"
```

`pi-troop` will scout your repo, split the work across parallel workers in isolated worktrees, verify each change as it merges, and automatically apply the finished commits to your current branch. If your working tree is dirty or a check fails, your branch stays untouched and changes remain safely on an isolated integration branch.

Two handy commands when you want more control:

- **Review the plan first:** `/troop plan "Migrate storage layer to async API"` lets you inspect or edit contracts and tasks before any code changes start.
- **Customize defaults:** `/troop configure` opens an interactive wizard for role models, budgets, concurrency, auto-apply, and verification commands.

## How it works

1. **Scout & lock contracts** — A read-only scout inspects your repository and designs a task DAG with shared interface contracts and non-overlapping file ownership.
2. **Run workers in parallel** — Independent tasks execute concurrently in isolated Git worktrees. Workers can share discoveries via a controller-managed blackboard and propose follow-up tasks when needed.
3. **Verify & merge serially** — Finished tasks merge one by one onto an integration branch, checked for strict file scope, test/build commands, and fresh-context verification.
4. **Apply cleanly** — Once all tasks pass, the verified commits fast-forward onto your current branch and temporary worktrees are cleaned up.

For architecture and protocol details, see [RFC-0001](https://github.com/shettyh/pi-troop/blob/main/rfcs/0001-swarm-architecture.md).

## Advanced Commands & Reference

Run `/troop help` inside Pi or see the full [Command & Configuration Reference](https://github.com/shettyh/pi-troop/blob/main/docs/reference.md) for:

- Mid-run controls (`status`, `pause`, `resume`, `steer`, `proposals`, `amend`, `add-task`)
- Manual landing & cleanup (`--no-apply`, `diff`, `apply`, `clean`)
- Failure recovery (`diagnose`, `retry`, `skip`, `fail`, `abort`)
- Per-run flags, role model overrides, config files, command trust, and extension details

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
