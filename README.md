# pi-hive

Swarm orchestration extension for [Pi](https://pi.dev) focused on large implementation splitting, refactors, and verification.

## Architecture Direction

**Contract-First DAG + Lightweight Blackboard + Serialized Verify/Merge Queue**

1. **Contract Freeze** — Scout the repository in a clean detached worktree and lock down shared interfaces, conventions, file ownership, and verification commands before parallel execution.
2. **DAG + Controller-Mediated Blackboard** — Dispatch ready non-overlapping tasks to `pi-hive`-managed worktree workers while sharing runtime discoveries and follow-up proposals through a single-writer SQLite WAL blackboard.
3. **Serialized Verify & Merge Gate** — Squash-merge completed worktree diffs sequentially inside a clean verification worktree onto an unchecked-out integration branch (`git update-ref` CAS), run split deterministic checks (per-merge + full final verification), and run a fresh-context adversarial verifier before accepting or bouncing back.
4. **Runner Adapter** — Integrates with `pi-subagents` (zero-wake `delegation` default, opt-in detached RPC, FleetView `external-runs`, run-scoped cost accounting) behind a thin Git-agnostic runner interface so other backends can be plugged in later.

## RFCs

Design proposals follow a SlateDB-style RFC process under [`rfcs/`](./rfcs/):

- [`rfcs/0000-template.md`](./rfcs/0000-template.md) — RFC template
- [`rfcs/0001-swarm-architecture.md`](./rfcs/0001-swarm-architecture.md) — Core swarm architecture (Draft)

## Try locally

```bash
pi -e .
```
