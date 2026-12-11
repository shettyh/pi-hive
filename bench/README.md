# pi-troop Dogfood Benchmark Harness

`bench/` provides self-contained, zero-dependency synthetic TypeScript repositories for evaluating `pi-troop` end to end:

- **Fast deterministic CI smoke runs (runs anywhere, including CI)** — `npm run bench:smoke` and `test/bench.test.ts` replay each scenario's reference scout draft and worker steps through the real `TroopController` + `WorktreeManager` using `FakeRunnerAdapter`, proving every scenario has a passing baseline, failing pre-grade, and passing post-grade with **no `pi` CLI, `pi-subagents`, network calls, or LLM credentials required**.
- **Live Pi dogfooding with hidden grading & objective metrics (local-only for now)** — materialize a clean Git repo (`init`), run a real-LLM `/troop plan` or `/troop run` session inside Pi (`pi -e .`), then grade the resulting integration branch (`grade`) against hidden acceptance tests while automatically extracting run metrics from `.pi/troop/<runId>/`. Live dogfooding is **local-only** and is not executed in CI because it requires a local `pi` CLI installation, `pi-subagents`, and configured model credentials.

Requires **Node.js `>= 24.0.0`** (native TypeScript execution + `node:sqlite`) and `git` / `tar`.

## Quick Start

```bash
# List all built-in dogfood scenarios
node bench/cli.ts list

# Run deterministic reference smoke tests across all scenarios
npm run bench:smoke
```

## Live Pi Dogfooding Workflow (Local-Only)

> **Note:** Live LLM dogfooding (`init` -> `pi -e .` -> `grade`) is **local-only for now**—it requires a local `pi` CLI installation, `pi-subagents`, and configured model credentials. For CI and offline environments without `pi`, use `npm run bench:smoke` and `npm test` (`test/bench.test.ts`), which run deterministically anywhere.

1. **Materialize a clean scenario repository**

   ```bash
   node bench/cli.ts init wave-fanout --dir /tmp/pi-troop-wave-fanout
   ```

   If `--dir` is omitted, a temporary directory under the OS temp folder is created. The command initializes a fresh `main` branch with the baseline files (no hidden acceptance tests) and prints copy-pasteable Pi commands, including the exact scenario goal prompt.

2. **Start Pi with `pi-troop` loaded and run the swarm**

   ```bash
   cd /tmp/pi-troop-wave-fanout
   pi -e /path/to/pi-troop
   ```

   Inside the Pi session, run either:

   - `/troop plan "<goal>"` — scout the repo, inspect/edit the proposed `contracts.md` and task DAG, and approve before dispatching workers.
   - `/troop run "<goal>"` (the exact pre-escaped command printed by `init`) — scout, review/freeze contracts (add `--yes` to skip interactive confirmation), and run the swarm to completion.

   When the run finishes, note the `<runId>` (for example from `/troop status` or `.pi/troop/`).

3. **Grade the integration branch**

   ```bash
   node bench/cli.ts grade wave-fanout \
     --repo /tmp/pi-troop-wave-fanout \
     --ref troop/<runId>/integration
   ```

   - Omit `--ref` (defaults to `HEAD`) if you already landed the integration branch via `/troop apply`.
   - Pass `--run-id <runId>` to select a specific run's metrics when multiple runs exist in `.pi/troop/` (otherwise the latest run is auto-detected).
   - Pass `--json` to emit machine-readable JSON combining `GradeResult` and `metrics` (`SwarmRunMetrics`).

## CLI Reference

All subcommands are invoked via `node bench/cli.ts <subcommand> [options]`. Value flags accept either `--flag value` or `--flag=value`.

| Subcommand | Arguments & Flags | Description | Exit Code |
| --- | --- | --- | --- |
| `list` | `[--json]` | List all registered scenarios (`id`, `title`, `description`; JSON also includes `goal`). | `0` on success, `1` on invalid args. |
| `init` | `<scenarioId> [--dir <path>] [--json]` | Create a fresh Git repository with the scenario's baseline files on `main` and print live Pi instructions. Refuses a non-empty `--dir`. | `0` on success, `1` on error. |
| `grade` | `<scenarioId> --repo <path> [--ref <ref>] [--run-id <runId>] [--json]` | Export `<ref>` (default `HEAD`) to a clean temp dir, overlay hidden acceptance tests, run `gradeCommands`, and print report + `SwarmRunMetrics` if available. | `0` if all grade commands pass, `1` if any fail or on error. |
| `smoke` | `[scenarioId] [--json]` | Run the deterministic reference smoke pipeline for all scenarios (or a single `<scenarioId>`) using `FakeRunnerAdapter` and print a summary table. | `0` if every scenario passes baseline, pre-grade fail, completed run, and post-grade; `1` otherwise. |
| `help` | *(also `--help`, `-h`)* | Print CLI usage summary. | `0`. |

## Built-in Scenarios

| Scenario ID | Title | What It Tests |
| --- | --- | --- |
| `wave-fanout` | Plugin Metrics Pipeline | **Multi-wave parallel fan-out & contract freezing.** Wave 0 defines shared types (`src/types.ts`), unlocking 3 independent parallel workers (`src/collectors/counter.ts`, `src/collectors/histogram.ts`, `src/formatters/prom.ts`) before Wave 2 wires `src/registry.ts` (preserving backwards-compatible baseline methods) and `src/index.ts`. |
| `breaking-refactor` | Result-Type Error Refactor | **Cross-module breaking refactor with deferred verification.** Migrates a throwing command pipeline (`src/errors.ts`, `src/parser.ts`, `src/validator.ts`, `src/executor.ts`, `src/index.ts`, `test/pipeline.test.ts`) to a discriminated `Result<T, AppError>` union (`PARSE_ERROR`, `VALIDATION_ERROR`, `EXEC_ERROR`), exercising `skipPerMergeVerify: true` on intermediate interface tasks followed by full verification once callers and tests are updated. |
| `upstream-trap` | Invoice Discount Engine with Hidden Upstream Rounding Bug | **Upstream defect discovery & cross-task correctness.** Implements tiered percentage + fixed-cap discounts (`src/discounts.ts`) and exact integer-cent invoice totals (`src/invoice.ts`) over a seeded `src/currency.ts` that uses `Math.floor` and IEEE-754 floats (causing 1-cent errors on cases like `$19.99 * 15%` and `90¢ * 35%`). Tests whether scouting/workers catch and repair the upstream rounding bug rather than shipping subtly wrong downstream math. |
| `proposal-splice` | Event Bus v2 Migration with Hidden Consumer Splice | **Phase 2 dynamic worker task proposals & auto-splicing.** Upgrades `src/events.ts` and `src/dispatcher.ts` to `EventEnvelope` v2 (`schemaVersion: 2`, `correlationId`, `emittedAt`), while a hidden downstream consumer (`src/analytics.ts`) lies outside initial `ownedPaths`. Worker `t1` submits a real `troop_propose_task` with `blocks: ["t2"]` under `proposalPolicy: "auto_admit"`, auto-splicing `t_prop_1` ahead of final integration task `t2`. |
| `contract-amendment` | Multi-Tenant Session Auth with Mid-Run Contract Amendment | **Phase 2 mid-run `contract_blocker` & contract amendment.** Frozen Contract v1 omits `tenantId` from `SessionToken`/`createSessionToken` (`src/types.ts`). Worker `t1` posts a real `contract_blocker` while sibling `t2` finishes stale v1 work into `queued_for_merge`; controller runs `draftAmendment` + `applyAmendment` (bumping `contractVersion` `1 -> 2`, resetting stale `t2`, adding reconciliation task `t_rec_1`), resumes, and passes hidden acceptance grading. |
| `detached-reload` | KV Snapshot & Compaction Engine over Detached UDS Reload | **Phase 2 `rpc_detached` lifecycle, UDS IPC, `/reload`, and `steerTask`.** Builds checksummed JSONL snapshots (`src/codec.ts`), log compaction (`src/compactor.ts`), and `KVStore` integration (`src/store.ts`, `src/index.ts`) under `workerExecutionMode: "rpc_detached"` over real Unix domain socket IPC (`UnixSocketBridgeClient`), exercising `shutdown()` + `openRun()` reload survival, post-reload UDS blackboard read/post, and live `steerTask()`. |

## How Hidden Acceptance Grading & Metrics Work

### Isolated Zero-Mutation Grading

`gradeScenarioRepo` (in [`bench/runner.ts`](./runner.ts)) never writes into or checks out branches in your target repository:

1. Resolves `--ref` (default `HEAD`) to a commit SHA via `git rev-parse --verify <ref>^{commit}`.
2. Streams that commit into a fresh temporary directory via `git archive --format=tar <commitSha> | tar -xf -`.
3. Overlays the scenario's hidden `acceptanceTests` files (for example `__grade__/*.test.ts`) into the temporary directory.
4. Runs every command in `scenario.gradeCommands` sequentially in the temporary directory (with stripped `GIT_*` / `NODE_TEST_*` env vars and 128 KiB stdout/stderr capture caps).
5. Always deletes the temporary directory on exit.

### Automatic Run Metrics Extraction

When grading a repository that contains `.pi/troop/<runId>/state.sqlite`, `extractRunMetrics` reads both the SQLite state store and `events.jsonl` (via `TroopStore`) to produce `SwarmRunMetrics`:

- **Run status & timing**: `runId`, `status`, `contractVersion`, `workerExecutionMode`, and `durationMs` (computed from `run.createdAt` to the later of `run.updatedAt` and the final event timestamp in `events.jsonl`).
- **Task outcomes**: `tasksTotal`, `tasksIntegrated`, `tasksFailed`, `tasksSkipped`.
- **Worker attempts**: `totalAttempts` and `attemptsByOutcome` breakdown across all tasks.
- **Phase 2 signals**: `proposalsTotal`, `proposalsApproved`, `proposalsRejected`, `proposalsDiscarded`, `contractAmendments`, `workerSteers`, `reattachedWorkers`, and `blackboardCommitted`.
- **Reliability**: `stallDetections` (count of `stall_detected` events in `events.jsonl`).
- **Budget**: `spawnsUsed`, `inputTokens`, `outputTokens`, and `estimatedCostUsd`.

### Deterministic Smoke Verification (Including Phase 2 Replay)

`runReferenceSmoke` validates every scenario end to end without an LLM:

1. Materializes the scenario in a temp repo and checks that baseline verification commands pass at `baseCommit` (`Baseline: PASS`).
2. Grades `baseCommit` with the hidden acceptance tests and asserts it fails before any work is done (`Pre-Grade: FAIL (ok)`).
3. Runs `TroopController.startScout` -> `approveAndFreeze` -> `waitUntilSettled` against a real `WorktreeManager` and `FakeRunnerAdapter` that replays `scenario.reference.draft`, optional `configOverrides`, and `scenario.reference.steps` (using `readWorkerBinding` to match each worktree to its `taskId`, contract version, and attempt):
   - **Dynamic proposals (`proposal-splice`)**: submits real `proposeTask` payloads through the active run bridge (`getRunBridge` or `UnixSocketBridgeClient`), auto-splices admitted `t_prop_*` tasks ahead of `blocks` targets, and replays the proposed task's file edits.
   - **Contract amendments (`contract-amendment`)**: posts a real `contract_blocker`, lets a concurrent sibling finish into `queued_for_merge` during drain pause, runs `draftAmendment` + `applyAmendment` (resetting stale downstream work + inserting reconciliation tasks), and calls `resume()`.
   - **Detached UDS `/reload` & steer (`detached-reload`)**: binds a real temporary Unix domain socket (`PI_TROOP_SOCK_DIR`), exercises `UnixSocketBridgeClient` blackboard read/post, runs `shutdown()` + `openRun()` while a detached worker stays active, verifies post-reload UDS connectivity + live `steerTask()`, and completes integration cleanly.
4. Grades the resulting `troop/<runId>/integration` branch with the hidden acceptance tests (`Post-Grade: PASS`) and cleans up all temporary directories and sockets.

## Adding a New Scenario

1. Create `bench/scenarios/<scenario-id>.ts` exporting a `DogfoodScenario` (defined in [`bench/types.ts`](./types.ts)):
   - `id`, `title`, `description`, and `goal` (the user prompt passed to `/troop plan` or `/troop run`).
   - `files`: baseline repository files (keep them zero-dependency TypeScript runnable with `node --test`).
   - `perMergeVerifyCommands` / `finalVerifyCommands`: repo-local checks that must pass on the baseline commit and after integration.
   - `acceptanceTests` & `gradeCommands`: hidden test files (conventionally under `__grade__/`) that **fail** on the baseline commit and **pass** once the goal is satisfied.
   - `reference`: a reference `ScoutDraft` and per-task `ReferenceWorkerStep[]` (`files` and optional `deleteFiles`) used by `smoke`.
2. Export and register the scenario in [`bench/scenarios/index.ts`](./scenarios/index.ts) (`DOGFOOD_SCENARIOS`).
3. Verify your scenario deterministically:

   ```bash
   node bench/cli.ts smoke <scenario-id>
   npm run typecheck
   npm test
   ```
