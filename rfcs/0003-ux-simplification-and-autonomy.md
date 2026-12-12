# RFC-0003: UX Simplification, Bounded Autonomy & Minimal Control Surface

Table of Contents:

<!-- TOC start -->

- [Summary](#summary)
- [Motivation](#motivation)
- [Goals](#goals)
- [Non-Goals](#non-goals)
- [Design](#design)
  - [Minimal Command Surface & Contextual Hub](#minimal-command-surface--contextual-hub)
  - [Minimal 2-Tier Config Surface & Profiles](#minimal-2-tier-config-surface--profiles)
  - [Autonomy & 4 Human-Checkpoints Contract](#autonomy--4-human-checkpoints-contract)
  - [Immediate UX Bug & Friction Fixes](#immediate-ux-bug--friction-fixes)
  - [Alignment with RFC-0002 (Persistent Sessions)](#alignment-with-rfc-0002-persistent-sessions)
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

* [shettyh](https://github.com/shettyh)

## Summary

`pi-troop`'s RFC-0001 engine successfully prevents parallel-worker corruption through contract-first planning, SQLite WAL state management, and serialized verification—but its user interface leaks those internal mechanics straight into daily usage. Today, users confront **23 named `/troop` subcommands**, **35+ CLI flags**, **22 persisted config keys**, and **11 `PauseReason`s** that routinely park a swarm and hand raw DAG surgery back to the human.

This RFC defines the **UX simplification and bounded-autonomy architecture** for `pi-troop`. It collapses the interactive control surface to **6 primary subcommands plus default `/troop "<goal>"` and a contextual bare `/troop` TUI hub**, replaces the 22-key configuration maze with **3 transparent intent profiles (`fast` / `balanced` / `thorough`) and 5 strictly scoped essentials**, enforces a **4-checkpoint human-in-the-loop contract** backed by guarded autonomous self-healing for the remaining failure modes, fixes immediate UX/correctness bugs (including post-pause `autoApply` drops and `/troop configure` data loss), and establishes the canonical command and input contract that [RFC-0002](./0002-persistent-troop-session.md) builds on so persistent sessions *shrink* rather than grow the surface.

## Motivation

Using `pi-troop` today often feels like babysitting a CI/DAG state machine rather than delegating to an autonomous engineering team:

1. **Command and knob sprawl:** `src/cli/parse.ts` exposes 23 named subcommands (plus default `/troop "<goal>"`) and 35+ flags, while `src/user-config.ts` exposes 22 persisted keys (`CONFIGURABLE_KEYS`). Roughly 60% of subcommands (`run`, `review`, `approve`, `inspect`, `logs`, `retry`, `skip`, `add-task`, `diagnose`, `proposals`, `amend`, `steer`, `fail`, `clean`) and 70% of config keys exist either to expose low-level orchestrator internals (`workerExecutionMode`, `maxProposedTasksPerRun`, `maxTotalSpawns`, `stallTimeoutMs`) or to compensate for missing automation.
2. **DAG babysitting on routine deviations:** While individual tasks auto-retry locally (`maxRetriesPerTask: 2`), almost every run-level hiccup (`final_verify_failed`, `verifier_escalation`, `contract_amendment`, `task_failed`, `proposal_review`, `setup_required`, `verifier_error`, `recovered`, `spawn_ceiling`, worker stalls) immediately pauses the run and demands manual multi-step CLI choreography (e.g., `/troop diagnose` → confirm modal → `/troop resume`; or `/troop pause` → wait → `/troop amend` → stale-task CSV whitelist → `/troop resume`).
3. **Broken end-to-end landing and two-step ceremony:**
   - Every manual recovery action (`diagnose`, `proposals`, `amend`, `retry`, `skip`, `add-task`) mutates SQLite and stops, requiring a separate `/troop resume`.
   - `isSettledRunStatus()` (`src/controller/types.ts:159-166`) treats `"paused"` as settled, so `waitAndReportCompletion()` (`src/extension/review-flows.ts:81-95`) exits on the *first* pause; subsequent `/troop resume` (`extensions/index.ts:832-844`) never re-attaches completion or `maybeAutoApplyCompletedRun()`. Similarly, `/troop plan` returns immediately after approval without awaiting settlement (`src/extension/review-flows.ts:174-186`), silently disabling `autoApply`.
4. **Preventable interactive friction and bugs:** Contract review prints `contracts.md: 4128 bytes` (`src/cli/format.ts:701-702`) instead of showing the contract; `/troop configure` silently discards model edits when canceling the thinking picker (`src/extension/configure-ui.ts:289`) and unsets the current model when pressing Enter on an empty placeholder (`src/extension/configure-ui.ts:256-262`); `onStateChange` emits duplicate toast notifications on every `verifying` and `integrated` task edge (`extensions/index.ts:294-314`).
5. **Risk of compounding complexity in RFC-0002:** Bolting persistent sessions onto the unsimplified 23-command surface would push `pi-troop` to 26–27 commands and 25 config keys. Simplifying the surface and automating routine DAG recovery first turns RFC-0002 into a net *reduction* in user-facing commands.

## Goals

- Shrink the documented, autocompleted, and `/troop help` surface from **23 named subcommands to 6** (`status`, `diff`, `apply`, `undo`, `stop`, `configure`), plus default `/troop "<goal>"` and a state-aware bare `/troop` contextual hub, while preserving backwards compatibility for existing CI/headless scripts via hidden aliases.
- Replace the 22-key interactive configuration wizard with a **2-tier config model**: 6 strictly scoped Tier-1 choices (`profile` + 5 essentials) in `/troop configure`, Tier-2 JSON-only escape hatches for repo invariants, and complete deletion of leaked engine knobs (`workerExecutionMode`, `*.thinking`, `maxTotalSpawns`, `stallTimeoutMs`, proposal depth/count heuristics).
- Establish a strict **4 Human-Checkpoints Contract** so `pi-troop` interrupts the user *only* for high-leverage or irreversible decisions, while resolving the 9 non-operator/non-budget `PauseReason`s and worker stalls autonomously under deterministic SQLite, Git, economic, and security guardrails.
- Make auto-apply reliable across uninterrupted, `--plan`, and paused/resumed runs, paired with smart fallback landing (`ff` → clean `merge` → review branch) and safe 1-step rollback (`/troop undo`).
- Fix immediate daily-driver UX bugs in Phase A without requiring an engine rewrite.
- Establish a shared, Pi-SDK-verified UX contract with [RFC-0002](./0002-persistent-troop-session.md) (`/troop stop` / `exit`, `/pi <msg>`, paused-state plain-text recovery, opt-in `--session`).

## Non-Goals

- **Live streaming / ticking progress output and durable scrollback narration:** Redesigning real-time worker streaming, animated progress tickers, or persistent chat scrollback logs is explicitly deferred to a separate UX pass. This RFC only removes redundant per-task `verifying`/`integrated` toast spam and surfaces inline failure reasons in `/troop status`.
- **Replacing RFC-0001's core safety invariants:** Single-writer SQLite WAL ownership, strict `ownedPaths`/`protectedPaths` enforcement, fail-closed verification, and user-checkout isolation remain unchanged.
- **OS-level sandboxing or automatic `git push`:** Remains out of scope (unchanged from RFC-0001).
- **Breaking headless / CI scripts on day one:** Legacy subcommands remain functional as hidden compatibility aliases during the deprecation window rather than being hard-deleted immediately.

## Design

### Minimal Command Surface & Contextual Hub

#### Primary Command Surface

Daily interactive usage reduces to **default goal execution**, a **contextual bare `/troop` hub**, and **6 primary subcommands**:

| Primary Entry | Purpose & Primary Flags | Absorbs / Replaces |
| --- | --- | --- |
| `/troop "<goal>"` | Start a swarm (or attach a follow-up wave when a warm session is active under RFC-0002). Flags: `--plan` (gate on contract review, then await & auto-apply), `--no-apply`, `--profile <fast\|balanced\|thorough>`, `--max-budget <usd>`, `--concurrency <n>`, `--yes`, `--trust-project-commands` (headless). | `run` (hidden alias), `plan` (hidden alias for `--plan`), RFC-0002 `followup` |
| `/troop` *(bare)* | **Contextual TUI Hub** (via `ctx.ui.select` / `ctx.ui.custom` when `ctx.hasUI`; prints compact ~15-line help card when idle or `!ctx.hasUI`). Routes directly to the right next action for the active run's state. | `review`, `pause`, `resume`, `retry`, `skip`, `diagnose`, `proposals`, `amend`, `help`, RFC-0002 `queue` |
| `/troop status [taskId]` | In TUI (`ctx.hasUI`): interactive status & task drill-down (`ctx.ui.custom` overlay). In headless or with `<taskId>`: concise text report with inline failure reasons. `--logs [n]` shows recent `events.jsonl` entries. | `inspect`, `logs` |
| `/troop diff [taskId]` | Unified integration-branch or single-task diff. Renders in a scrollable `ctx.ui.custom` overlay when `ctx.hasUI` and output exceeds viewport; plain stat+patch when `!ctx.hasUI`. | *(kept; upgraded viewer)* |
| `/troop apply` | Lands completed changes with smart default strategy (`ff` → clean `merge --no-edit` → non-destructive `troop/result-<runId>` review branch). Prompts interactively only on dirty `ctx.cwd` or merge conflict. Explicit strategy arg (`ff\|merge\|cherry-pick\|branch`) remains accepted for scripts. | *(kept; hides 4 git strategies behind safe default)* |
| `/troop undo` | Safe 1-step rollback of the last auto-applied wave/run. Refuses unless `HEAD === appliedHeadSha` and `ctx.cwd` is clean; otherwise prints exact manual `git revert` guidance. | New reversibility net making default `autoApply` safe |
| `/troop stop` | Context-aware stop/exit: when `awaiting_followup` (RFC-0002), marks the session `completed` and exits cleanly; while `running`/`paused` in TUI, prompts `[Pause (keep progress) \| Abort run \| Cancel]`; with `--force` or `!ctx.hasUI`, aborts immediately. | `abort` (alias), `exit` (RFC-0002 alias), `pause --stop-active`, `fail` (removed), RFC-0002 `done` (removed) |
| `/troop configure` | Slim Tier-1 wizard (6 choices, Global vs Project scoped) plus `show` / `set` / `unset` / `reset` CLI sub-actions for scripting. | *(kept; 22-key nested wizard replaced)* |

`/troop help` and `/troop --help` continue to work as standard convention, printing only the compact primary command card plus a `--all` pointer to advanced/compatibility commands. Tab completion (`getArgumentCompletions` in `extensions/index.ts:596-608`) returns only the **6 primary subcommands** (plus `help`), and extends to second-token completion for `<taskId>` on `status` and `diff`.

#### Contextual Bare `/troop` Hub Behavior

```text
/troop (no args, ctx.hasUI === true)
 ├─ No active run / terminal & applied ──► Quick launcher / compact help:
 │                                         [Configure defaults] [Last run diff] [Show help]
 ├─ contract_review                    ──► Opens contract review immediately
 ├─ running / verifying_final          ──► [Inspect task] [Diff so far] [Pause] [Stop / Abort]
 ├─ paused                             ──► 1-line root cause + contextual primary action:
 │                                         • budget_exceeded     -> [+$5 & Resume] [+$10 & Resume] [Stop]
 │                                         • task/verify failure -> [Retry with hint] [Skip & continue] [Diff] [Stop]
 │                                         • contract_amendment  -> [Review amendment diff] [Abort]
 │                                         • user / other        -> [Resume] [Diff] [Stop]
 ├─ completed (unapplied)              ──► [Apply to branch] [Inspect diff] [Discard / Clean]
 └─ awaiting_followup (RFC-0002)       ──► [Inspect diff] [Undo last wave] [Exit troop session]
```

#### Complete Disposition of All 23 Existing Subcommands (+ Default)

| # | Existing Command (`src/cli/parse.ts`) | Disposition | Target Behavior / Replacement |
| --- | --- | --- | --- |
| 0 | `/troop "<goal>"` | **Keep Primary** | Default entry; accepts `--plan`, `--no-apply`, `--profile`, `--max-budget`, `--concurrency`, `--yes`. |
| 1 | `plan` | **Hidden Compatibility Alias** | Maps to `/troop "<goal>" --plan` (and fixes the silent `autoApply` drop). |
| 2 | `run` | **Hidden Compatibility Alias** | Maps to `/troop "<goal>"` (redundant once `--plan` and `--yes` live on default entry). |
| 3 | `review` | **Hidden Compatibility Alias** | Folded into bare `/troop` when `status === "contract_review"`. |
| 4 | `approve` | **Hidden Compatibility Alias** | Headless escape hatch; primary headless flow is `/troop "<goal>" --yes`. |
| 5 | `configure` | **Keep Primary** | Slimmed to Tier-1 wizard (6 choices); `show`/`set`/`unset`/`reset` preserved for CLI/JSON. |
| 6 | `status` | **Keep Primary** | Interactive drill-down in TUI; accepts `[taskId]` and `--logs [n]`. |
| 7 | `inspect` | **Hidden Compatibility Alias** | Maps to `/troop status <taskId>`. |
| 8 | `logs` | **Hidden Compatibility Alias** | Maps to `/troop status --logs [limit]`. |
| 9 | `diff` | **Keep Primary** | Unified or per-task diff; scrollable overlay in TUI. |
| 10 | `apply` | **Keep Primary** | Smart default landing; explicit `[ff\|merge\|cherry-pick\|branch]` kept for scripts. |
| 11 | `pause` | **Hidden Compatibility Alias** | Interactive users use bare `/troop` or `/troop stop` → `Pause`. |
| 12 | `resume` | **Hidden Compatibility Alias** | Interactive users use bare `/troop`; fixed to re-attach completion & `autoApply`. |
| 13 | `retry` | **Hidden Compatibility Alias** | Automated on first pass (Phase B); interactive recovery via bare `/troop` or RFC-0002 text. |
| 14 | `skip` | **Hidden Compatibility Alias** | Interactive recovery via bare `/troop` or RFC-0002 plain text. |
| 15 | `add-task` | **Remove** | Manual JSON-like DAG node authoring replaced by bounded auto-remediation and follow-up goals. |
| 16 | `diagnose` | **Hidden Compatibility Alias** | Automated on first pass (Phase B); surfaced inline on escalated failures. |
| 17 | `proposals` | **Hidden Compatibility Alias** | `auto_admit` default eliminates routine pausing; conflicts surfaced inline via bare `/troop`. |
| 18 | `amend` | **Hidden Compatibility Alias** | Additive gaps auto-amended (Phase B); breaking amendments surfaced inline via bare `/troop`. |
| 19 | `steer` | **Hidden Compatibility Alias** | Broken in default `delegation` mode today; replaced by unified transport + RFC-0002 input. |
| 20 | `fail` | **Remove** | Internal SQLite terminal status distinction (`failed` vs `aborted`); use `/troop stop`. |
| 21 | `abort` | **Hidden Compatibility Alias** | Canonical alias of `/troop stop --force` (unambiguous kill switch in scripts). |
| 22 | `clean` | **Hidden Compatibility Alias** | Runs automatically after `apply` + background GC of stale terminal runs; kept as housekeeping fallback. |
| 23 | `help` | **Keep (Convention)** | Prints compact primary command card (~15 lines); `/troop help --all` prints hidden aliases. |

*Backwards-compatibility & headless policy:* Hidden compatibility aliases continue parsing and executing identically during the deprecation window, emitting at most a single non-blocking `info` hint pointing to the primary command. They never appear in `/troop help` (without `--all`), Tab autocomplete, or the `README.md` Quick Start.

---

### Minimal 2-Tier Config Surface & Profiles

Configuration in `~/.pi/agent/troop.json` (global) and `<repoRoot>/.pi/troop.json` (project) is split into **Tier 1 (wizard)**, **Tier 2 (JSON-only escape hatches)**, and **deleted user-facing knobs**.

#### Tier 1: `/troop configure` Wizard (6 Choices, Strictly Scoped)

| # | Setting | Allowed Scope | Interactive UX & Behavior |
| --- | --- | --- | --- |
| 1 | **`profile`** | Global / Project | `fast` \| `balanced` *(default)* \| `thorough`. Wizard displays the exact underlying settings each profile implies so BYOK users never face a black box. |
| 2 | **`model`** *(+ optional role overrides)* | Global / Project | Single `provider/model[:thinking]` picker for 90% of users, plus an expandable `[Customize scout / worker / verifier roles]` submenu. |
| 3 | **`maxBudgetUsd`** | Global / Project | Quick choices (`$5`, `$10`, `$25`, `Custom`, `Unlimited`). Elevated as the primary economic guardrail (especially important with bounded autonomy). |
| 4 | **`maxConcurrency`** | Global / Project | Parallel worker limit (default `3`). |
| 5 | **`autoApply`** | Global / Project | `Auto-apply clean waves` *(default)* vs `Keep on review branch`. |
| 6 | **`finalVerifyCommands`** | **Project only** (`.pi/troop.json`) | Auto-detected from repo manifests (`package.json`, `Cargo.toml`, `pyproject.toml`, `Makefile`) when unset. Wizard **never** permits saving repo shell commands into global `~/.pi/agent/troop.json`. |

#### Intent Profile Expansion Table

Explicitly setting a Tier-2 key in JSON or passing a CLI flag overrides the profile default without switching profiles:

| Underlying Behavior | `fast` | `balanced` *(default)* | `thorough` |
| --- | --- | --- | --- |
| Default role thinking (when `model` has no `:thinking` suffix) | `low` | `medium` | `high` |
| `requireFreshVerifier` | `false` *(deterministic checks only)* | `true` | `true` |
| `proposalPolicy` | `auto_admit` | `auto_admit` | `human_gate` |
| Default pre-execution plan gate (`--plan`) | `false` | `false` | `true` |
| `maxAutoRemediations` | `1` | `2` | `2` |
| RFC-0002 `direct_edit` fresh verifier | Skipped when deterministic verify passes | Enabled | Enabled |

#### Tier 2: JSON-Only Advanced Escape Hatches

Removed from the `/troop configure` interactive wizard (still honored when present in `.pi/troop.json` or `~/.pi/agent/troop.json`, and readable via `/troop configure show`):

- `perMergeVerifyCommands` (most repos need only `finalVerifyCommands` plus auto-inferred fast typecheck/lint).
- `worktreeSetupCommand`, `worktreeNodeModulesMode`, `preserveVerifyCachePaths` (auto-detected from lockfiles/ecosystems first; JSON override for exotic monorepos).
- `protectedPaths` (repo-level security invariant belonging in version-controlled `.pi/troop.json`, never a global wizard field).
- Explicit `requireFreshVerifier` and `proposalPolicy` overrides (normally derived from `profile`).
- `sessionMode` (opt-in JSON toggle during RFC-0002 rollout).

#### Deleted User-Facing Knobs & CLI Flags

Removed from `CONFIGURABLE_KEYS` (`src/user-config.ts:170-193`), `/troop configure`, and primary CLI help (ignored with a deprecation warning if found in legacy JSON files):

| Removed Key / Flag | Replacement |
| --- | --- |
| `workerExecutionMode` / `--worker-mode` | Auto-selected by runner capability: use `rpc_detached` automatically when `pi-subagents` `ping.capabilities` advertises `suppressNotify`, else `delegation` (with transparent cancel-with-note + retry fallback if steering is invoked). |
| `scout.thinking`, `worker.thinking`, `verifier.thinking` / `--*-thinking` | Inline `provider/model:thinking` syntax (already supported by `parseModelThinkingSpec` in `src/user-config.ts`) or `profile` default. |
| `maxTotalSpawns` / `--max-spawns` | Dynamically derived internal loop-breaker: `Math.max(32, initialTasks.length * 5)`. Economic protection uses `maxBudgetUsd`. |
| `stallTimeoutMs` | Fixed 2-stage watchdog heuristic (5m soft nudge, 10m hard single-worker recycle). |
| `maxProposedTasksPerRun`, `maxProposalDepth` | Fixed internal engine safety bounds (`8` and `2`). |
| RFC-0002 `maxWavesPerSession`, `directEditSkipVerifier` | Internal session cap (`10`) and `profile`-derived behavior respectively. |

---

### Autonomy & 4 Human-Checkpoints Contract

#### The Exact 4 Human Checkpoints

`pi-troop` interrupts execution and asks the user for a decision **only** at these 4 boundaries:

1. **Plan / Contract Gate (Opt-in via `--plan` or `thorough` profile):**
   - Presents goal, decomposed task list, touched file globs, auto-detected worktree/verify commands, and a **readable preview of `contracts.md`** (with `[View full contracts.md]` scrollable `ctx.ui.custom` overlay, `[Edit contracts.md in $EDITOR]` on pure markdown without fragile HTML-comment JSON codecs, `[Revise with feedback]` plain-text re-scout, `[Approve & run]`, and `[Abort]`).
   - If `swarmRecommendation.recommended === false`, offers `[Run single-agent fast path]` alongside `[Proceed with swarm]` and `[Abort]` rather than a dead-end abort.
   - Approving always proceeds through execution, verification, and `autoApply` identically to `/troop "<goal>"`.
2. **Untrusted Repository Shell Commands (Security boundary, once per repo/SHA-256 fingerprint):**
   - Preserves the existing RCE boundary for `.pi/troop.json` shell commands (`perMergeVerifyCommands`, `finalVerifyCommands`, `worktreeSetupCommand`) and any worktree install command requiring lifecycle scripts.
   - Folded into pre-run start rather than popping a disconnected modal before scouting.
   - In non-interactive mode (`!ctx.hasUI`), **fails loudly** with an actionable error unless `--trust-project-commands` is explicitly passed (fixing the silent ignore in `src/extension/configure-ui.ts:169-172` that currently cascades into confusing `setup_required` or skipped verification).
3. **Hard Budget Ceiling (`budget_exceeded`):**
   - Cleanly drains in-flight workers and opens an inline prompt: `[+$5 & Resume] [+$10 & Resume] [Stop & keep branch]` instead of forcing the user to memorize `/troop resume --max-budget <usd>`.
4. **Escalated Failures & Irreversible External Conflicts (Only *after* bounded autonomy fails):**
   - **Persistent task or verification failure** after `maxAutoRemediations` is exhausted or the failure-signature breaker trips → 1-sentence root cause + `[Retry with hint] [Skip & continue] [Inspect diff] [Stop]`.
   - **Breaking `contract_amendment`** that deterministically invalidates ≥1 already-`integrated` task → unified diff of `contracts.md` + list of affected integrated tasks + `[Approve & re-run affected] [Abort]`.
   - **Integrity / CAS error (`integrity_error`)** when `refs/heads/troop/<runId>/integration` diverged externally (Step 5 CAS mismatch in `src/controller/merge-pipeline.ts:710-733`, split out from `recovered`).
   - **Unclean Git landing** when `autoApply` cannot fast-forward or cleanly merge due to dirty `ctx.cwd` or conflicts → non-destructively writes `troop/result-<runId>` and prompts `[Inspect diff] [Apply / Merge] [Keep branch]`.

#### Complete Autonomous Handling Matrix for All 11 `PauseReason`s + Non-Pause Stops

| Current Interruption (`src/types.ts:11-22` & Engine) | New Autonomous Handling | Hard Guardrails |
| --- | --- | --- |
| **`final_verify_failed`** (`merge-pipeline.ts:1020`, `controller.ts:559`) | Automatically invoke `diagnoseRun()` (`contract-lifecycle.ts:446`), validate and admit remediation tasks (`applyDiagnosisDraft()`), and continue without pausing. | Shares run-wide `maxAutoRemediations` cap (default `2`); **failure-signature stagnation breaker** (hash of failing command + normalized error) halts immediately if the same signature repeats; remediation tasks cannot touch `protectedPaths` or set `skipVerifier`/`skipPerMergeVerify`. |
| **`verifier_escalation`** (`upstream_bug`, `merge-pipeline.ts:602,922`) | Automatically invoke `diagnoseRun()` and splice leaf remediation tasks `--before` `lastEscalatedTaskId` (already supported by `applyDiagnosisDraft()` in `contract-lifecycle.ts:514-563`). | Shares `maxAutoRemediations` cap; capped at `1` auto-remediation per `(taskId, upstreamTaskId)` pair to prevent ping-pong loops. |
| **`task_failed`** (`worker-lifecycle.ts:392`, `controller.ts:585`) | Enable `diagnoseRun()` for `task_failed` (lifting the restriction at `contract-lifecycle.ts:449-457`) to run 1 scout-assisted recovery pass (re-scoping a narrow non-protected `ownedPaths` violation or adding a prerequisite fix) before parking. | Shares `maxAutoRemediations` cap; capped at `1` auto-recovery per failing task; never weakens verification or touches `protectedPaths`; escalates to Checkpoint #4 if still failing. |
| **`proposal_review`** (`proposals.ts:371`, `controller.ts:533`) | Default `proposalPolicy` to `"auto_admit"` under `fast`/`balanced`. Fix non-spliceable `blocks` handling: (a) if target `B` is already `integrated`, convert `blocks: [B]` → `dependsOn: [B]` (clean follow-up); (b) if `B` is `running`/`leased`, **defer** admission until `B` settles (if `B` fails, splice prerequisite before `B`'s retry; if `B` integrates, admit as `dependsOn: [B]`). *Never* convert `blocks: [B]` to `dependsOn: [B]` while `B` is still running, which would invert prerequisite order. | Preserves Stage-1 invariants (`proposals.ts:143-255`): `maxProposalDepth: 2`, `maxProposedTasksPerRun: 8`, DAG acyclicity, `protectedPaths` block, `assertNoForbiddenProposalFields`, and `maxBudgetUsd`. |
| **`contract_amendment`** (`bridge-host.ts:112`, `merge-pipeline.ts:922`) | Run `draftContractAmendment()` (`contract-lifecycle.ts:632`) and apply **deterministic eligibility check**: auto-apply (`maxAutoAmendments: 1`) *only if* **zero already-`integrated` tasks are marked stale** (only `pending`/`queued` tasks reset) and `protectedPaths` are untouched. | Do **not** rely solely on LLM self-classification as "additive." Any amendment affecting ≥1 `integrated` task, or exceeding `maxAutoAmendments: 1`, immediately pauses at Checkpoint #4. |
| **`setup_required`** (`worktree/deps.ts:458`, `contract-lifecycle.ts:368`) | Deterministic lockfile auto-detection (`pnpm-lock.yaml` → `pnpm install --offline --frozen-lockfile --ignore-scripts`, `package-lock.json` → `npm ci --offline --ignore-scripts`, `yarn.lock` → `yarn install --frozen-lockfile --ignore-scripts`, `bun.lock*` → `bun install --frozen-lockfile --ignore-scripts`). Fix Step 3 and final-verify misclassification (`merge-pipeline.ts:528,1020`) so `deps.ts` `"blocked"` routes to `setup_required`, never `verifier_error` or `final_verify_failed`. | Zero-prompt auto-bootstrap **always** passes `--ignore-scripts` so repository `postinstall` hooks never run without consent. If a repo genuinely needs install lifecycle scripts, surface once via Checkpoint #2 (trust gate). |
| **`verifier_error`** (`merge-pipeline.ts:887`, `controller.ts:451`) | Distinguish transient runner/schema errors from setup blocks; retry up to `2` times with exponential backoff and enforce a `structured_output`-only final turn on tool-budget exhaustion. | Strictly **fail-closed**: never auto-pass on `verifier_error`. Pause at Checkpoint #4 if verifier errors occur consecutively across 2 distinct tasks or 3 attempts on one task. |
| **`recovered`** (`recovery.ts:242`, `merge-pipeline.ts:710`) | Split Step 5 CAS divergence into a dedicated `PauseReason`: `"integrity_error"` (always hard-pauses at Checkpoint #4). For clean cold-start `/reload` recovery where SQLite and Git integrity checks pass and no `contract_blocker` exists, **auto-resume** cleanly. | Bounded by existing `maxInterruptionsPerTask` (`worker-lifecycle.ts:269`) so crash loops cannot spin indefinitely. |
| **`spawn_ceiling`** (`worker-lifecycle.ts:32`, `config.ts:53`) | Replace static `32` with dynamic `Math.max(32, initialTasks.length * 5)` so healthy 8–12 task DAGs (1 scout + N workers + N verifiers + retries) do not trip prematurely. | Remains active as an internal runaway-loop backstop alongside `maxBudgetUsd`. |
| **Stall watchdog** (`controller.ts:169`, `runner-sessions.ts:824`) | 2-stage handling: Stage 1 (5m idle) emits ambient warning (and soft nudge if steerable); Stage 2 (10m zero tool/token/output progress) cancels **only that worker**, records `interrupted`, resets its worktree cleanly, and retries without pausing the swarm. | Bounded by `maxInterruptionsPerTask`; never kills healthy parallel siblings. |
| **`budget_exceeded` & `user`** | Always remain hard human checkpoints (Checkpoint #3 and explicit operator pause). | Budget check runs before every autonomous scout, remediation, and verifier spawn. |

#### Smart Landing & Safe `/troop undo`

1. **Reliable completion observer:** Move `maybeAutoApplyCompletedRun()` from `waitAndReportCompletion()` (`src/extension/review-flows.ts:81-95`) into the controller completion listener in `extensions/index.ts`, so `--plan` runs and paused-then-resumed runs auto-apply identically to uninterrupted runs.
2. **Three-tier safe landing (`autoApply: true`):**
   - Step 1: Attempt `git merge --ff-only` (clean `ctx.cwd`, unmoved `HEAD`).
   - Step 2: If `HEAD` moved forward while `ctx.cwd` is clean, attempt `git merge --no-edit` (auto-aborting cleanly on any conflict, `src/worktree/git.ts:576`).
   - Step 3: If `ctx.cwd` is dirty or merge conflicts, create an unchecked-out review branch `troop/result-<runId>` (non-destructive; never touches user files) and notify with `/troop diff` and `/troop apply`.
3. **Safe `/troop undo` preconditions:**
   - Persist `pre_apply_head_sha` and `applied_head_sha` per applied run/wave in `state.sqlite` (and in `waves` under RFC-0002).
   - `/troop undo` verifies (a) `git status --porcelain` is clean and (b) current `HEAD === applied_head_sha` on the original branch. Only when both hold does it run `git reset --hard <pre_apply_head_sha>` and report the reverted range. Otherwise it refuses safely and prints the exact `git revert` command.

---

### Immediate UX Bug & Friction Fixes

These defects degrade UX today and require **no** engine rewrite:

1. **Fix `plan` and post-pause `autoApply` drop:**
   - `src/extension/review-flows.ts:174-186` returns after `approveAndFreeze` when `mode === "plan"`, skipping `waitAndReportCompletion()` and `maybeAutoApplyCompletedRun()`.
   - `src/controller/types.ts:159-166` includes `"paused"` in `isSettledRunStatus()`, causing `waitAndReportCompletion()` to exit on the first pause, and `/troop resume` (`extensions/index.ts:832-844`) never re-attaches auto-apply.
   - *Fix:* Attach auto-apply + completion summary to a unified run-completion handler triggered whenever a run transitions to `"completed"` (or `"awaiting_followup"` in RFC-0002), regardless of pause/resume cycles or `--plan`.
2. **Eliminate the two-step `/troop resume` tax:**
   - Resolving proposals (`review-flows.ts:287`), applying a diagnosis (`extensions/index.ts:899`), applying an amendment (`format.ts:857`), or retrying/skipping a task (`format.ts:198`) currently leaves the run `paused`.
   - *Fix:* Make `[Apply & Resume]` / automatic resume the primary interactive action; add `--no-resume` only if a script explicitly wants staged mutations.
3. **Fix 3 bugs in `/troop configure` (`src/extension/configure-ui.ts`):**
   - **Model edit data-loss bug (`configure-ui.ts:289`):** Pressing Cancel on the forced thinking picker executes `continue` before `access.save()` at line 297, silently discarding the chosen model. *Fix:* Fold thinking into `model:thinking` / profile, and always save confirmed edits independently.
   - **Empty-Enter model-unset bug (`configure-ui.ts:256-262`):** Passing `curModel ?? ""` as `ctx.ui.input`'s `placeholder` (not prefill; verified in `@earendil-works/pi-coding-agent` `ExtensionUIContext.input`) causes pressing Enter to submit `""` and execute `unsetPersistedConfigKey`, erasing the configured model. *Fix:* Treat empty Enter as "keep current" and use explicit `"Inherit (clear override)"` to unset.
   - **Scope leakage:** Block project-only keys (`finalVerifyCommands`, `perMergeVerifyCommands`, `worktreeSetupCommand`, `protectedPaths`) from saving into global `~/.pi/agent/troop.json` via the wizard.
4. **Fix contract review readability & Esc orphan trap (`src/cli/format.ts:701`, `src/extension/review-flows.ts:157,229`):**
   - Print a structured excerpt of `contracts.md` (interfaces, invariants, verification commands) instead of `contracts.md: 4128 bytes`, plus a scrollable `[View full contracts.md]` overlay.
   - Edit raw `contracts.md` cleanly in `$EDITOR` instead of the fragile HTML-comment JSON composite (`src/cli/editor-codec.ts:120-197`); use conversational feedback for task/config adjustments.
   - Pressing Esc in review prompts `[Keep draft paused | Abort draft]` instead of silently stranding the run in `contract_review`.
5. **Remove toast spam & surface failure reasons inline (`extensions/index.ts:294-314`, `src/cli/format.ts`):**
   - Delete per-task `verifying` and `integrated` `ctx.ui.notify` toasts that duplicate the above-editor live widget. Emit notifications only on human checkpoints, bounded auto-heal actions (single line with cumulative spend), errors, and final completion.
   - Include each failed/blocked task's 1-line failure reason directly in `formatStatusReport()` so users do not need a follow-up `/troop inspect <taskId>` just to see why a task failed.
6. **Fix CLI parsing, routing & doc drift:**
   - Support `--flag=value` syntax in `parsePlanOrRun()` (`src/cli/parse.ts:476-487`, matching `resume`).
   - Fix `merge-pipeline.ts:528,1020` so `worktree/deps.ts` `"blocked"` routes to `setup_required`.
   - Sync `docs/reference.md` with actual commands/flags and slim `/troop help` to the primary surface.

---

### Alignment with RFC-0002 (Persistent Sessions)

To ensure [RFC-0002](./0002-persistent-troop-session.md) **shrinks** `pi-troop`'s surface instead of bolting modal complexity onto 23 commands, both RFCs share these hard UX invariants:

1. **Canonical shared commands & escape hatches:**
   - Leave an active `awaiting_followup` session cleanly via **`/troop stop`** (with **`/troop exit`** as a natural alias). Drop RFC-0002's `/troop done`, `/troop queue [list|clear]`, and `/troop followup`.
   - Single-turn bypass to normal Pi uses **`/pi <message>`** — never `> <message>`, which collides with pasted Markdown blockquotes.
   - Bare **`/troop`** remains the contextual TUI hub in all states, including `awaiting_followup` and queued-follow-up inspection/clearing.
2. **Verified Pi SDK constraint — do NOT rely on `InputEvent.streamingBehavior`:**
   - Verified in `@earendil-works/pi-coding-agent/dist/core/agent-session.js:1786`: Pi passes `this.isStreaming ? options?.streamingBehavior : undefined` to `pi.on("input")`. Because `pi-troop`'s controller executes outside Pi's main LLM stream, `this.isStreaming` is `false` and `streamingBehavior` is always `undefined` for both `Enter` and `Alt+Enter`.
   - Likewise, Pi's core interactive mode already owns `Shift+Tab`, `Ctrl+G`, `Alt+Enter`, and `Esc`. `pi-troop` must not squat on global Pi shortcuts; instead, `pi.on("input")` routes plain text solely by `(run.status, lightweight triage)` while interactive menus use local keybindings inside focused `ctx.ui.custom` overlays.
3. **Plain-text paused-state recovery retires manual DAG commands:**
   - When `run.status === "paused"` (one of the 4 human checkpoints), plain text entered in an active Troop session routes through lightweight recovery triage (e.g., *"retry t2 with a 60s timeout"*, *"increase budget to $15"*, *"skip docs and continue"*, *"update contract to return null"*) rather than punting the user back to `/troop retry`, `/troop skip`, `/troop amend`, `/troop diagnose`, or `/troop steer`.
4. **Opt-in rollout & headless safety:**
   - Persistent sessions launch opt-in (`--session` or Tier-2 JSON `sessionMode: "persistent"`), promoting to interactive default only after dogfooding validates triage latency and low false-trigger rates. Headless runs (`!ctx.hasUI`) always remain `"oneshot"`.

## Impact Analysis

pi-troop features and components that this RFC interacts with.

### Planning & Contracts

- [x] Codebase scouting & decomposition (auto-detected verify/setup commands; single-agent fallback when swarm not recommended)
- [x] Contract freeze (readable `contracts.md` preview + clean markdown `$EDITOR` without fragile HTML-comment JSON codec; deterministic additive-only auto-amendment)
- [x] Human approval / steering checkpoints (4-checkpoint contract; `--plan` unified with `autoApply`)

### Task DAG & Scheduling

- [x] Task schema & dependency graph (safe `blocks` → `dependsOn` conversion for `integrated` targets; deferred admission for `running` targets)
- [ ] File ownership & path leasing (strict invariants preserved; narrow non-protected scope violations eligible for 1 scout recovery pass)
- [x] Dynamic task proposals & re-planning (`auto_admit` default under `fast`/`balanced`; auto-diagnose for `final_verify_failed`, `verifier_escalation`, and `task_failed`)
- [x] Retry, backoff, and escalation policies (`maxAutoRemediations`, failure-signature stagnation breaker, dynamic `maxTotalSpawns`, 2-stage stall recycler, `verifier_error` backoff)

### Blackboard & Shared State

- [x] On-disk state store & durability / crash recovery (additive SQLite fields for remediation counters, failure signatures, `pre_apply_head_sha` / `applied_head_sha`, `integrity_error` pause reason, clean `/reload` auto-resume)
- [ ] Blackboard entries (unchanged)
- [ ] Cross-process worker protocol (unchanged)

### Worker Execution & Isolation

- [x] Git worktree lifecycle & cleanup (lockfile `--offline --frozen-lockfile --ignore-scripts` auto-setup; background GC of old terminal runs)
- [ ] Worker roles, prompts, and context construction (unchanged except `diagnoseRun` enabled for `task_failed`)
- [ ] Capability ceilings & tool permissions (unchanged; immutable across auto-remediation)

### Merge & Verification Gate

- [x] Integration branch & serialized merge queue (Step 3 & final-verify `deps.ts` `"blocked"` routing fix; smart `ff` → `merge` → `troop/result-<runId>` landing; safe `/troop undo`)
- [x] Rebase / conflict resolution policy (non-destructive fallback review branch on dirty tree or conflict)
- [x] Deterministic verifiers (auto-detected project defaults; fail-loud untrusted command check in headless mode)
- [x] Fresh-context adversarial validation (`verifier_error` backoff + `structured_output`-only final turn; strictly fail-closed; profile-controlled)

### Runner Backends

- [x] `RunnerAdapter` interface (capability check for `suppressNotify` to retire `workerExecutionMode` knob)
- [x] `pi-subagents` RPC & workflow integration (auto-select `rpc_detached` when `suppressNotify` is advertised; cancel+retry fallback for steering in `delegation`)
- [ ] Alternative / direct SDK runners (unchanged)

### Pi Extension & UX

- [x] Commands (`/troop ...`) & LLM tools (6 primary subcommands + bare `/troop` contextual hub + hidden compatibility aliases)
- [x] TUI widgets & live status views (remove duplicate per-task toast spam; scrollable `ctx.ui.custom` viewers for `status`, `diff`, `contracts.md`; inline failure reasons)
- [x] Configuration & budgets (2-tier config, `fast`/`balanced`/`thorough` profiles, 3 `configure-ui.ts` bug fixes, inline budget bump prompt)

## Operations

### Performance & Cost

- **Token multiplier & budget controls:** Bounded self-healing adds at most `maxAutoRemediations` (default `2`) scout+worker+verifier passes and `maxAutoAmendments` (`1`) per run, hard-gated by `maxBudgetUsd`, dynamic `maxTotalSpawns` (`max(32, initialTasks * 5)`), and a failure-signature stagnation breaker so repeating failures stop after 1 attempt instead of burning tokens.
- **Wall-clock latency:** Eliminating mandatory pause → manual inspect → manual command → manual `/troop resume` round-trips cuts end-to-end human wait time dramatically on runs that hit minor verification or proposal hiccups.
- **Worktree & disk overhead:** Automatic cleanup after `apply` (now reliably firing after `--plan` and resumed runs) plus lazy pruning of expired terminal runs prevents worktree accumulation.

### Observability

- **Configuration changes:** `/troop configure show` displays active profile, effective values, and source (`profile` / `global` / `project` / `default`) so Tier-1 presets remain 100% transparent.
- **Run artifacts & event logs:** Every autonomous action (`auto_admit_proposal`, `auto_remediation_started`, `auto_amendment_applied`, `stall_worker_recycled`, `auto_reload_resumed`, `landing_fallback_branch`, `wave_undone`) is recorded in `events.jsonl` and emits a single non-blocking notification including cumulative USD spend.
- **TUI / FleetView visibility:** Duplicate per-task `verifying`/`integrated` toasts are removed; `/troop status` displays inline failure reasons and opens an interactive task drill-down overlay when `ctx.hasUI`.

### Compatibility

- **On-disk run state format:** Additive SQLite columns/metadata (defaulted cleanly for existing v1 runs): `auto_remediations_used`, `auto_amendments_used`, `last_failure_signature`, `pre_apply_head_sha`, `applied_head_sha`, plus new `PauseReason` literal `"integrity_error"`. Existing runs remain readable for `status`, `diff`, `apply`, and `clean`.
- **Legacy config files:** Existing `troop.json` files containing deprecated keys (`*.thinking`, `workerExecutionMode`, `maxTotalSpawns`, `stallTimeoutMs`, etc.) continue loading without throwing; `*.thinking` migrates transparently onto the role's model spec or warns once on `/troop configure show`.
- **CLI & headless compatibility:** All 16 demoted legacy subcommands continue working as hidden compatibility aliases during the deprecation window. Headless `!ctx.hasUI` runs remain strictly non-interactive and `"oneshot"`.
- **Pi extension API compatibility:** Uses existing `ExtensionUIContext` primitives (`select`, `confirm`, `input`, `editor`, `custom` overlays, `setWidget`, `setStatus`, `notify`) in `@earendil-works/pi-coding-agent >= 1.9.0`; avoids unsupported assumptions about `InputEvent.streamingBehavior` when idle.

## Testing

- **Unit tests:**
  - Command parser: primary 6 subcommands, bare `/troop`, `--flag=value` in `parsePlanOrRun`, all hidden compatibility aliases, removal of `fail` and `add-task`, and Tab completion filtering.
  - Config & profiles: `fast`/`balanced`/`thorough` expansion, explicit JSON/CLI override precedence, Global vs Project scope enforcement, and regression tests for `configure-ui.ts` (Cancel on thinking preserves model; empty Enter keeps `curModel`).
  - Autonomy guardrails: `maxAutoRemediations` cap, failure-signature stagnation breaker, deterministic 0-integrated-stale check for additive `contract_amendment`, `blocks` → `dependsOn` conversion for `integrated` vs deferred admission for `running` targets, dynamic `maxTotalSpawns`, and lockfile `--ignore-scripts` command synthesis.
  - Safe `/troop undo`: succeeds on clean matching `HEAD === appliedHeadSha`, refuses on dirty tree or moved `HEAD`.
- **Integration tests:**
  - Real temporary Git repo: `--plan` approval awaits completion and auto-applies; paused → resumed run still triggers auto-apply; diverged clean `HEAD` lands via clean `merge --no-edit`; dirty `ctx.cwd` creates `troop/result-<runId>` without mutating working files; `/troop undo` cleanly rolls back.
  - Headless `!ctx.hasUI` run with untrusted `.pi/troop.json` fails loudly without `--trust-project-commands` and succeeds with it.
- **Deterministic simulation tests:**
  - Simulated `final_verify_failed` fixed on pass 1 (no pause) vs repeating same error signature (immediate pause at Checkpoint #4).
  - Simulated `verifier_escalation` (`upstream_bug`) auto-spliced `--before` escalated task; ping-pong on same `(taskId, upstreamTaskId)` halts after 1 pass.
  - Simulated `deps.ts` `"blocked"` during Step 3 and `verifying_final` routes cleanly to `setup_required`.
  - Simulated clean `/reload` auto-resumes; Step 5 CAS divergence pauses as `integrity_error`.
  - Simulated wedged worker triggers 5m nudge and 10m single-worker recycle without pausing siblings.
- **Fault-injection / failure-mode tests:**
  - Verifier schema errors trigger bounded backoff and never auto-pass (`verifier_error` stays fail-closed).
  - Remediation draft attempting to touch `protectedPaths` or set `skipVerifier: true` is rejected and escalated to Checkpoint #4.
- **Real-repository dogfooding:**
  - Run `bench/` scenarios with `profile: "balanced"` measuring human interventions per run (target: ≤1 intervention on nominal complex tasks; 0 on clean runs without `--plan`) and remediation token overhead.

## Rollout

### Phase A: Surface Slimming & Quick Wins (1–2 PRs, Zero Engine Rewrite)

- Ship all 6 Immediate UX Bug & Friction Fixes (`plan` & post-pause `autoApply`, 1-step resume, 3 `configure-ui.ts` fixes, readable `contracts.md` preview & clean editor, toast spam removal & inline failure reasons, `--flag=value` & doc sync).
- Introduce bare `/troop` contextual hub and slim `/troop help` + Tab autocomplete to the **6 primary subcommands** (demoting legacy verbs to hidden compatibility aliases).
- Ship Tier-1 `/troop configure` wizard (`profile` + 5 essentials, Global vs Project scoped) while preserving Tier-2 JSON keys.
- Add scrollable `ctx.ui.custom` overlays for `status`, `diff`, and `contracts.md` when `ctx.hasUI`.

### Phase B: Bounded Autonomy & Safe Landing (2–3 PRs, Controller Updates)

- Implement guarded autonomous self-healing (`maxAutoRemediations`, failure-signature breaker, auto-diagnose for `final_verify_failed` / `verifier_escalation` / `task_failed`, `auto_admit` default with fixed `blocks` handling for `integrated` vs `running` targets, deterministic additive-only auto-amend, dynamic `maxTotalSpawns`).
- Implement lockfile `--offline --frozen-lockfile --ignore-scripts` auto-setup, Step 3/final `setup_required` routing fix, fail-closed `verifier_error` backoff, clean `/reload` auto-resume + `integrity_error` split, and 2-stage stall recycler.
- Ship 3-tier smart landing (`ff` → clean `merge` → `troop/result-<runId>`) and safe `/troop undo`.
- Retire `workerExecutionMode` via capability-based auto-selection.

### Phase C: Surface-Shrinking RFC-0002 (Persistent Multi-Wave Sessions)

- Implement [RFC-0002](./0002-persistent-troop-session.md) aligned to this RFC's canonical commands (`/troop stop` / `exit`, `/pi <msg>`, bare `/troop` hub) and paused-state natural-language recovery triage.
- Roll out opt-in (`--session`) first; evaluate promoting persistent sessions to interactive default only after dogfooding confirms low triage latency and negligible accidental triggers (keeping `!ctx.hasUI` strictly `"oneshot"`).

### Docs Updates

- Phase A: Rewrite `README.md` Quick Start around `/troop "<goal>"`, `--plan`, bare `/troop`, and the 6 primary commands; update `docs/reference.md` to separate Primary Commands, Tier-1 Profiles/Config, Tier-2 JSON Reference, and Deprecated Compatibility Aliases.
- Phase B: Document the 4 Human-Checkpoints Contract, bounded self-healing guardrails, and `/troop undo`.
- Phase C: Document persistent session workflow (`/troop --session`, `/pi <msg>`, `/troop stop`).

## Alternatives

1. **Status quo (keep 23 commands, 22 config keys, and manual pause-on-everything):**
   - *Pros:* Zero migration work; maximal manual control over every DAG edge.
   - *Cons:* High cognitive load, constant doc drift, approval fatigue, and broken ergonomics (`plan`/resume dropping `autoApply`, two-step resume tax). Users avoid `pi-troop` for everyday tasks where a single agent feels faster despite lower throughput.
2. **Hard-delete legacy subcommands immediately (breaking change):**
   - *Pros:* Cleanest codebase immediately.
   - *Cons:* Breaks existing user muscle memory and headless CI scripts before the contextual hub and RFC-0002 recovery triage are proven. Hidden compatibility aliases achieve 100% of the visual/cognitive simplification with zero breakage.
3. **Black-box presets hiding model and budget selection (early Amp style):**
   - *Pros:* Even fewer settings (~1 dial).
   - *Cons:* BYOK CLI users strongly demand cost transparency and direct model/budget control; hiding model routing frustrates power users and risks unexpected spend under autonomous self-healing.
4. **Unbounded self-healing or LLM-only amendment classification:**
   - *Pros:* Even fewer pauses on hard failures.
   - *Cons:* Risks runaway token burn on repeating environment bugs, silent regressions to already-integrated tasks, or accidental execution of untrusted `postinstall` scripts. Hard deterministic caps (`maxAutoRemediations`, failure-signature hashing, 0-integrated-stale check, `--ignore-scripts`) deliver ~80% fewer pauses without sacrificing RFC-0001's safety guarantees.

## Open Questions

1. **Default `maxBudgetUsd` safety net:** Should `balanced` ship with a soft/default budget prompt during first-run onboarding (e.g., suggesting `$10` when unset) so autonomous self-healing is always economically bounded out of the box?
2. **Deprecation timeline for hidden aliases:** Should hidden compatibility aliases (`run`, `inspect`, `logs`, `retry`, `skip`, `proposals`, `amend`, `diagnose`, `clean`) be retained through v1.x for CI scripting, or scheduled for removal after RFC-0002 reaches default-on?
3. **Scrollable overlay threshold:** At what line count should `/troop diff` and `/troop status` switch from inline `ctx.ui.notify` to a focused `ctx.ui.custom(..., { overlay: true })` viewer (e.g., >25 lines, or always overlay when `ctx.hasUI`)?
4. **Auto-detected verify commands UX:** When `.pi/troop.json` has no `finalVerifyCommands`, should auto-detected repo commands (e.g., `npm test`) require the Checkpoint #2 trust confirmation once per repo just like `.pi/troop.json` commands, since `package.json` scripts are repository-controlled? *(Recommended: yes, fold into the single one-time repo trust prompt.)*

## References

- [RFC-0001: pi-troop Core Swarm Architecture](./0001-swarm-architecture.md)
- [RFC-0002: Persistent Troop Sessions & Conversational Follow-Ups](./0002-persistent-troop-session.md)
- [Command & Configuration Reference](../docs/reference.md)
- Primary audited implementation files: `extensions/index.ts`, `src/cli/parse.ts`, `src/cli/format.ts`, `src/cli/editor-codec.ts`, `src/extension/configure-ui.ts`, `src/extension/review-flows.ts`, `src/user-config.ts`, `src/types.ts`, `src/controller/types.ts`, `src/controller/controller.ts`, `src/controller/contract-lifecycle.ts`, `src/controller/merge-pipeline.ts`, `src/controller/worker-lifecycle.ts`, `src/controller/recovery.ts`, `src/proposals.ts`, `src/worktree/deps.ts`, `src/worktree/git.ts`.

## Updates

- 2026-12-12: Initial draft created from cross-checked command surface, interruption/autonomy, competitive UX, and Pi SDK audit.
