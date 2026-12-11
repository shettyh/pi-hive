# pi-troop RFC Title

<!-- Replace "RFC Title" with your RFC's short, descriptive title. -->

Table of Contents:

<!-- TOC start -->

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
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

* [Your Name](https://github.com/your_github_profile)

## Summary

<!-- Briefly explain what this RFC changes and why. Prefer 3–6 sentences. -->

## Motivation

<!-- What problem are we solving? What user or system pain exists today? Include concrete examples and why "do nothing" is insufficient. -->

## Goals

- Goal 1
- Goal 2

## Non-Goals

- Non-goal 1
- Non-goal 2

## Design

<!-- A detailed description of the proposed change. Include diagrams, examples, schemas, and pseudo-code as appropriate. -->

## Impact Analysis

pi-troop features and components that this RFC interacts with. Check all that apply.

### Planning & Contracts

- [ ] Codebase scouting & decomposition
- [ ] Contract freeze (interfaces, types, conventions)
- [ ] Human approval / steering checkpoints

### Task DAG & Scheduling

- [ ] Task schema & dependency graph
- [ ] File ownership & path leasing
- [ ] Dynamic task proposals & re-planning
- [ ] Retry, backoff, and escalation policies

### Blackboard & Shared State

- [ ] On-disk state store & durability / crash recovery
- [ ] Blackboard entries (discoveries, decisions, warnings)
- [ ] Cross-process worker protocol (tools / CLI / IPC)

### Worker Execution & Isolation

- [ ] Git worktree lifecycle & cleanup
- [ ] Worker roles, prompts, and context construction
- [ ] Capability ceilings & tool permissions

### Merge & Verification Gate

- [ ] Integration branch & serialized merge queue
- [ ] Rebase / conflict resolution policy
- [ ] Deterministic verifiers (build, typecheck, lint, tests)
- [ ] Fresh-context adversarial validation

### Runner Backends

- [ ] `RunnerAdapter` interface
- [ ] `pi-subagents` RPC & workflow integration
- [ ] Alternative / direct SDK runners

### Pi Extension & UX

- [ ] Commands (`/troop ...`) & LLM tools
- [ ] TUI widgets & live status views
- [ ] Configuration & budgets

## Operations

### Performance & Cost

<!-- Describe token, latency, concurrency, and disk/git overhead implications. -->

- Token multiplier & budget controls
- Wall-clock latency & parallelism limits
- Worktree & disk overhead

### Observability

<!-- Describe logging, run artifacts, metrics, and TUI visibility. -->

- Configuration changes
- Run artifacts & event logs
- TUI / FleetView visibility

### Compatibility

<!-- Describe compatibility with existing on-disk swarm runs, Pi versions, and pi-subagents RPC versions. -->

- On-disk run state format
- `pi-subagents` RPC / extension API compatibility
- Pi extension API compatibility

## Testing

<!-- Describe the testing plan for this change. -->

- Unit tests:
- Integration tests:
- Deterministic simulation tests:
- Fault-injection / failure-mode tests:
- Real-repository dogfooding:

## Rollout

<!-- Describe the plan for rolling out this change. -->

- Milestones / phases:
- Feature flags / opt-in:
- Docs updates:

## Alternatives

List the serious alternatives and why they were rejected (including "status quo"). Include trade-offs and risks.

## Open Questions

- Question 1
- Question 2

## References

<!-- Bullet list of related issues, PRs, RFCs, papers, docs, discussions, etc. -->

- Reference 1
- Reference 2

## Updates

Log major changes to this RFC over time (optional).
