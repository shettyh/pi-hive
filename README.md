# pi-troop

Contract-first DAG + blackboard swarm orchestration extension for [Pi](https://pi.dev), focused on large implementation splitting, cross-cutting refactors, and structured verification.

## Status

**Phase 1 MVP implemented** (per [RFC-0001](./rfcs/0001-swarm-architecture.md)):

- Read-only `troop-scout` in a clean detached worktree at `baseCommit` with interactive `contract_review` (`$EDITOR` editing, re-scout feedback loop, and `swarmRecommendation` single-agent exit)
- Restricted decidable `ownedPaths` + `protectedPaths` lease scheduler with anti-starvation and merge-eligible backpressure
- Single-writer `node:sqlite` WAL state store (`<repoRoot>/.pi/troop/<runId>/state.sqlite`), `contracts.md` SHA-256 pinning, and `events.jsonl` audit log
- Controller-mediated worker blackboard (`troop_blackboard_read` / `troop_blackboard_post`) with `provisional` -> `committed` / `discarded` lifecycle
- Serialized Step 0–5 merge & verification queue (`git merge --squash`, strict scope check + in-scope retry pre-restoration, split per-merge/final checks, fresh-context `troop-verifier` with structured escalations, `git update-ref` CAS)
- Crash & `/reload` reconciliation (including split-brain post-CAS recovery), stall detection (`stallTimeoutMs`), budget/spawn ceilings, and `/troop diagnose` remediation drafting

*Phase 2 planned:* worker task proposals (`troop_propose_task` / `/troop proposals`), mid-run contract amendments (`/troop amend`), and opt-in detached RPC workers (`workerExecutionMode: "rpc_detached"`). In Phase 1, `contract_amendment` escalations pause the run with diagnostics for manual `/troop add-task` + `/troop resume` (or `/troop abort`).

## Architecture Direction

**Contract-First DAG + Lightweight Blackboard + Serialized Verify/Merge Queue**

1. **Contract Freeze** — Scout the repository in a clean detached worktree and lock down shared interfaces, conventions, file ownership, and verification commands before parallel execution.
2. **DAG + Controller-Mediated Blackboard** — Dispatch ready non-overlapping tasks to `pi-troop`-managed worktree workers while sharing runtime discoveries through a single-writer SQLite WAL blackboard.
3. **Serialized Verify & Merge Gate** — Squash-merge completed worktree diffs sequentially inside a clean verification worktree onto an unchecked-out integration branch (`git update-ref` CAS), run split deterministic checks (per-merge + full final verification), and run a fresh-context adversarial verifier before accepting or bouncing back.
4. **Runner Adapter** — Integrates with `pi-subagents` (zero-wake `delegation` default, FleetView `external-runs`, run-scoped cost accounting) behind a thin Git-agnostic runner interface so other backends can be plugged in later.

## Prerequisites

- **Node.js** `>= 24.0.0` (uses built-in `node:sqlite` and native TypeScript execution)
- **Pi** (`@earendil-works/pi-coding-agent >= 1.9.0`)
- **`pi-subagents`** `>= 0.90.0` loaded in your Pi session

## Install

`pi-troop` delegates worker execution through `pi-subagents`, so install both packages in Pi:

```bash
pi install npm:pi-subagents
pi install npm:pi-troop
```

## Try locally

```bash
pi -e .
```

## Commands

| Command | Description |
| --- | --- |
| `/troop plan <goal> [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier]` | Scout repo, review/edit contracts, and start swarm on approval |
| `/troop run <goal> [--yes] [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier]` | Scout, freeze contracts, and run swarm to completion |
| `/troop status` | Show current run status, task DAG states, and budget usage |
| `/troop diff [taskId]` | Inspect diff for the integration branch or a specific task |
| `/troop apply [ff\|merge\|cherry-pick\|branch] [branchName]` | Land a completed run's integration branch (refuses dirty tree except `branch`) |
| `/troop pause [--stop-active]` | Pause dispatching (drains active workers unless `--stop-active`) |
| `/troop resume [--max-budget <usd>] [--max-spawns <n>]` | Resume a paused run (optionally raising budget/spawn caps) |
| `/troop retry <taskId>` | Reset retry budget and re-queue a failed or paused task |
| `/troop skip <taskId> [--unblock-dependents]` | Skip a task (blocks dependents unless `--unblock-dependents`) |
| `/troop add-task [--before <taskId>] --title "<t>" --paths "<p1,p2>" [--deps "<d1,d2>"] [--criteria "<c1;c2>"] [--description "<d>"]` | Inject a task into the active run's DAG |
| `/troop diagnose` | Run read-only scout diagnosis on `final_verify_failed` or `verifier_escalation` |
| `/troop fail [reason]` | Mark a paused run as failed |
| `/troop abort` | Abort the active swarm run |
| `/troop clean [--delete-branches]` | Clean up worktrees and temporary refs for a terminal run |
| `/troop help` | Show `/troop` command help |

## Development

```bash
npm install
npm run typecheck
npm test
npm run bench:smoke
```

## Dogfood Benchmarks

`bench/` provides self-contained, zero-dependency synthetic TypeScript repositories for testing and dogfooding `pi-troop` end to end (both deterministically with `FakeRunnerAdapter` and live inside Pi):

```bash
# List available scenarios
node bench/cli.ts list

# Run deterministic reference smoke tests across all scenarios (real TroopController + WorktreeManager)
npm run bench:smoke

# Materialize a clean scenario repo for live Pi dogfooding
node bench/cli.ts init wave-fanout --dir /tmp/pi-troop-wave-fanout

# After running /troop run inside Pi, grade the integration branch with hidden acceptance tests
node bench/cli.ts grade wave-fanout --repo /tmp/pi-troop-wave-fanout --ref troop/<runId>/integration
```

Grading exports the target Git commit into a clean temporary directory before overlaying hidden acceptance tests, leaving the target repository untouched, and automatically reports `SwarmRunMetrics` from `.pi/troop/<runId>/state.sqlite` when available. See [`bench/README.md`](./bench/README.md) for the full CLI reference, scenario catalog, live Pi dogfooding walkthrough, and guide to adding scenarios.

## RFCs

Design proposals follow a SlateDB-style RFC process under [`rfcs/`](./rfcs/):

- [`rfcs/0000-template.md`](./rfcs/0000-template.md) — RFC template
- [`rfcs/0001-swarm-architecture.md`](./rfcs/0001-swarm-architecture.md) — Core swarm architecture (Draft)

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
