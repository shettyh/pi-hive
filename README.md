# pi-hive

Swarm orchestration extension for [Pi](https://pi.dev) focused on large implementation splitting, refactors, and verification.

## Architecture Direction

**Contract-First DAG + Lightweight Blackboard + Serialized Verify/Merge Queue**

1. **Contract Freeze** — Scout the codebase and lock down shared interfaces, conventions, and file ownership before parallel execution.
2. **DAG + Shared Blackboard** — Dispatch ready non-overlapping tasks to isolated worktree workers while sharing runtime discoveries and follow-up tasks via an on-disk blackboard.
3. **Serialized Verify & Merge Gate** — Rebase completed worktree diffs sequentially onto an integration branch, run deterministic checks (typecheck/lint/tests), and run a fresh-context adversarial verifier before accepting or bouncing back.
4. **Runner Adapter** — Integrates with `pi-subagents` (in-process RPC, worktrees, FleetView, cost accounting) behind a thin runner interface so other backends can be plugged in later.

## Try locally

```bash
pi -e .
```
