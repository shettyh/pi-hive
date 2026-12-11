# pi-troop

Contract-first DAG + blackboard swarm orchestration extension for [Pi](https://pi.dev), focused on large implementation splitting, cross-cutting refactors, and structured verification.

## Features

Implemented per [RFC-0001](./rfcs/0001-swarm-architecture.md):

- Read-only `troop-scout` in a clean detached worktree at `baseCommit` with interactive `contract_review` (`$EDITOR` editing, re-scout feedback loop, and `swarmRecommendation` single-agent exit)
- Restricted decidable `ownedPaths` + `protectedPaths` lease scheduler with anti-starvation and merge-eligible backpressure
- Single-writer `node:sqlite` WAL state store (`<repoRoot>/.pi/troop/<runId>/state.sqlite`), `contracts.md` SHA-256 pinning, and `events.jsonl` audit log
- Controller-mediated worker blackboard (`troop_blackboard_read` / `troop_blackboard_post`) with `provisional` -> `committed` / `discarded` lifecycle
- Worker task proposals (`troop_propose_task` / `/troop proposals`) with deterministic DAG splicing (`blocks` holds, `human_gate` default + opt-in `auto_admit`, live and paused review, and verifier prompt visibility)
- Mid-run contract amendments (`/troop amend` & `--manual`) with read-only scout drafting, unified diff & editor review, `contractVersion` bumping, reconciliation tasks, and fail-safe stale task reset/whitelisting
- Serialized Step 0–5 merge & verification queue (`git merge --squash`, strict scope check + in-scope retry pre-restoration, split per-merge/final checks, fresh-context `troop-verifier` with structured escalations, `git update-ref` CAS)
- Opt-in detached RPC workers (`workerExecutionMode: "rpc_detached"`) with authenticated local Unix domain socket IPC (`0600`), `/reload` survival, and live worker steering (`/troop steer`)
- Crash & `/reload` reconciliation (including split-brain post-CAS recovery), stall detection (`stallTimeoutMs`), budget/spawn ceilings, and `/troop diagnose` remediation drafting

*Deferred post-v0:* OS-level worker sandboxing (Seatbelt/Bubblewrap/Landlock), `proposalPolicy: "architect_assisted"`, best-of-N parallel candidate retries, dynamic lease expansion (`troop_request_lease`), and parent-session conversational inspection tools.

## Architecture Direction

**Contract-First DAG + Lightweight Blackboard + Serialized Verify/Merge Queue**

1. **Contract Freeze** — Scout the repository in a clean detached worktree and lock down shared interfaces, conventions, file ownership, and verification commands before parallel execution (with explicit mid-run amendments via `/troop amend` when `contract_blocker`s arise).
2. **DAG + Controller-Mediated Blackboard** — Dispatch ready non-overlapping tasks to `pi-troop`-managed worktree workers while sharing runtime discoveries and worker task proposals through a single-writer SQLite WAL store.
3. **Serialized Verify & Merge Gate** — Squash-merge completed worktree diffs sequentially inside a clean verification worktree onto an unchecked-out integration branch (`git update-ref` CAS), run split deterministic checks (per-merge + full final verification), and run a fresh-context adversarial verifier before accepting or bouncing back.
4. **Runner Adapter** — Integrates with `pi-subagents` (zero-wake `delegation` default and opt-in detached `rpc_detached` with `/reload` survival + live `steer`, FleetView integration, run-scoped cost accounting) behind a thin Git-agnostic runner interface so other backends can be plugged in later.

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
| `/troop plan <goal> [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier] [--proposal-policy <human_gate\|auto_admit>] [--worker-mode <delegation\|rpc_detached>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>] [--scout-thinking <lvl>] [--worker-thinking <lvl>] [--verifier-thinking <lvl>]` | Scout repo, review/edit contracts, and start swarm on approval |
| `/troop run <goal> [--yes] [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier] [--proposal-policy <human_gate\|auto_admit>] [--worker-mode <delegation\|rpc_detached>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>] [--scout-thinking <lvl>] [--worker-thinking <lvl>] [--verifier-thinking <lvl>]` | Scout, freeze contracts, and run swarm to completion |
| `/troop configure [show \| set <key> <value> [--project] \| unset <key> [--project] \| reset [--project]]` | Open the interactive config wizard, inspect effective settings + sources, or manage global (`~/.pi/agent/troop.json`) / project (`.pi/troop.json`) config |
| `/troop status` | Show current run status, task DAG states, and budget usage |
| `/troop diff [taskId]` | Inspect diff for the integration branch or a specific task |
| `/troop apply [ff\|merge\|cherry-pick\|branch] [branchName]` | Land a completed run's integration branch (refuses dirty tree except `branch`) |
| `/troop pause [--stop-active]` | Pause dispatching (drains active workers unless `--stop-active`) |
| `/troop resume [--max-budget <usd>] [--max-spawns <n>]` | Resume a paused run (optionally raising budget/spawn caps) |
| `/troop retry <taskId>` | Reset retry budget and re-queue a failed or paused task |
| `/troop skip <taskId> [--unblock-dependents]` | Skip a task (blocks dependents unless `--unblock-dependents`) |
| `/troop add-task [--before <taskId>] --title "<t>" --paths "<p1,p2>" [--deps "<d1,d2>"] [--criteria "<c1;c2>"] [--description "<d>"]` | Inject a task into the active run's DAG |
| `/troop diagnose` | Run read-only scout diagnosis on `final_verify_failed` or `verifier_escalation` |
| `/troop proposals [approve <proposalId> [--deps <csv>] [--blocks <csv>] [--paths <csv>] \| reject <proposalId> [reason...]]` | List, approve, or reject pending worker task proposals (live while running or paused) |
| `/troop amend [--manual] [feedback...]` | Draft (via scout) or manually edit a mid-run contract amendment and reconcile stale tasks |
| `/troop steer <taskId> <message...>` | Send a live steering message to a running detached worker (`rpc_detached` mode) |
| `/troop fail [reason]` | Mark a paused run as failed |
| `/troop abort` | Abort the active swarm run |
| `/troop clean [--delete-branches]` | Clean up worktrees and temporary refs for a terminal run |
| `/troop help` | Show `/troop` command help |

## Configuration

`pi-troop` supports two-layer persistent configuration plus one-time per-run CLI overrides:

1. **Built-in defaults** (`DEFAULT_RUN_CONFIG`)
2. **Global user config** — `~/.pi/agent/troop.json` (overridable via `PI_TROOP_GLOBAL_CONFIG`)
3. **Project config** — `<repoRoot>/.pi/troop.json`
4. **Per-run CLI flags** — flags passed to `/troop plan` or `/troop run`

Per-role model overrides (`roleModels`: `troop-scout`, `troop-worker`, `troop-verifier`) deep-merge per role and per field (`model` and `thinking`). Project `protectedPaths` are always merged **additively** with `DEFAULT_PROTECTED_PATHS` so a repository can never unprotect `.git/**` or `.pi/**`.

### Managing configuration with `/troop configure`

- `/troop configure` — interactive TUI wizard (switch Global/Project scope, configure role models & thinking levels, execution guardrails, worktree/verify commands, inspect effective config, edit raw JSON with schema validation, or reset)
- `/troop configure show` — display effective values with `[default]`, `[global]`, or `[project]` source labels and any untrusted project shell commands
- `/troop configure set <key> <value> [--project]` — set a key (e.g. `worker.model anthropic/claude-sonnet-4:high`, `scout.thinking medium`, `maxConcurrency 6`, `workerExecutionMode rpc_detached`)
- `/troop configure unset <key> [--project]` — clear a saved key so it inherits from lower layers
- `/troop configure reset [--project]` — reset global or project settings

### Per-run role model & thinking overrides

Override role models or thinking levels (`off|minimal|low|medium|high|xhigh|max`, or `inherit`/`none` to clear a persisted override) for a single run:

```text
/troop run --scout-model anthropic/claude-opus-4:high --worker-model anthropic/claude-sonnet-4:medium --verifier-model anthropic/claude-sonnet-4:high "Refactor storage layer"
```

### Two-tier project shell command trust

Shell-executing fields in `<repoRoot>/.pi/troop.json` (`worktreeSetupCommand`, `perMergeVerifyCommands`, `finalVerifyCommands`) are **not** executed automatically:

- `pi-troop` computes a deterministic SHA-256 fingerprint over the project's shell commands and checks `trustedProjectCommands` in your global `~/.pi/agent/troop.json` (a project file can never self-trust).
- In an interactive session, `/troop plan` or `/troop run` prompts once with the exact commands before applying them; if the commands later change, the new fingerprint triggers re-confirmation.
- In non-interactive/headless sessions, untrusted project shell commands are ignored with a warning.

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

Design proposals follow an RFC process under [`rfcs/`](./rfcs/):

- [`rfcs/0000-template.md`](./rfcs/0000-template.md) — RFC template
- [`rfcs/0001-swarm-architecture.md`](./rfcs/0001-swarm-architecture.md) — Core swarm architecture (Draft)

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
