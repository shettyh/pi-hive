import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_PROTECTED_PATHS, resolveRunConfig } from "../src/config.ts";
import {
  countFailedAttempts,
  countInterruptedAttempts,
  isMergeEligible,
  recomputeTaskStates,
  selectNextDispatchTasks,
  selectNextMergeTask,
  validateDag,
} from "../src/dag.ts";
import {
  TroopStore,
  MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT,
  MAX_BLACKBOARD_SUMMARY_LENGTH,
  findActiveRun,
  getTroopDir,
  getRunDir,
  listRuns,
} from "../src/store.ts";
import type { TaskAttempt, TaskNode } from "../src/types.ts";

const tempDirs: string[] = [];

function makeTempRepo(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "pi-troop-store-dag-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTask(
  overrides: Partial<TaskNode> & Pick<TaskNode, "id" | "ownedPaths">,
): TaskNode {
  return {
    title: `Task ${overrides.id}`,
    description: `Description for ${overrides.id}`,
    dependsOn: [],
    acceptanceCriteria: ["Passes tests"],
    proposalDepth: 0,
    leaseHeld: false,
    status: "pending",
    attempts: [],
    ...overrides,
  };
}

function makeAttempt(
  attempt: number,
  outcome: TaskAttempt["outcome"],
): TaskAttempt {
  return {
    attempt,
    contractVersion: 1,
    baseIntegrationSha: "aaaa1111",
    attemptBaseSha: "aaaa1111",
    outcome,
    summary: `attempt ${attempt} ${outcome}`,
    startedAt: "2026-12-10T00:00:00.000Z",
    endedAt: "2026-12-10T00:01:00.000Z",
  };
}

describe("TroopStore SQLite WAL persistence & transactions", () => {
  it("creates, reads, updates runs, tracks budget, and enforces single active run per repo", () => {
    const repo = makeTempRepo();
    assert.equal(getTroopDir(repo), path.join(repo, ".pi", "troop"));
    assert.equal(getRunDir(repo, "run-1"), path.join(repo, ".pi", "troop", "run-1"));
    assert.deepEqual(listRuns(repo), []);
    assert.equal(findActiveRun(repo), undefined);

    const store1 = new TroopStore(repo, "run-1");
    try {
      const created = store1.createRun({
        goal: "Refactor auth",
        baseCommit: "abc123",
        config: { maxConcurrency: 3 },
      });
      assert.equal(created.schemaVersion, 1);
      assert.equal(created.id, "run-1");
      assert.equal(created.integrationBranch, "troop/run-1/integration");
      assert.equal(created.expectedIntegrationSha, "abc123");
      assert.equal(created.status, "scouting");
      assert.equal(created.config.maxConcurrency, 3);
      assert.equal(created.config.maxQueuedForMerge, 3);

      // Active run discovery works while WAL connection is open
      const active = findActiveRun(repo);
      assert.equal(active?.id, "run-1");
      assert.equal(listRuns(repo).length, 1);

      // Second active run in same repo is rejected
      const store2 = new TroopStore(repo, "run-2");
      try {
        assert.throws(
          () => store2.createRun({ goal: "Second run", baseCommit: "abc123" }),
          /Active pi-troop run "run-1"/,
        );
      } finally {
        store2.close();
      }

      // Pause & resume clear pauseReason cleanly
      const paused = store1.updateRun({
        status: "paused",
        pauseReason: "user",
      });
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "user");

      const resumed = store1.updateRun({
        status: "running",
        pauseReason: null,
        contractVersion: 1,
        contractSha256: "deadbeef",
      });
      assert.equal(resumed.status, "running");
      assert.equal(resumed.pauseReason, undefined);
      assert.equal(resumed.contractVersion, 1);

      // Budget accounting
      const b1 = store1.addBudgetUsage(
        { inputTokens: 1000, outputTokens: 250, costUsd: 0.05 },
        true,
      );
      const b2 = store1.addBudgetUsage(
        { inputTokens: 500, outputTokens: 100, costUsd: 0.02 },
        true,
      );
      assert.deepEqual(b1, {
        spawnsUsed: 1,
        inputTokens: 1000,
        outputTokens: 250,
        estimatedCostUsd: 0.05,
      });
      assert.equal(b2.spawnsUsed, 2);
      assert.equal(b2.inputTokens, 1500);
      assert.equal(b2.outputTokens, 350);
      assert.ok(Math.abs(b2.estimatedCostUsd - 0.07) < 1e-9);

      // Complete run-1 -> allows creating run-2
      store1.updateRun({ status: "completed" });
      assert.equal(findActiveRun(repo), undefined);

      const store2b = new TroopStore(repo, "run-2");
      try {
        const run2 = store2b.createRun({
          goal: "Second run",
          baseCommit: "def456",
          status: "running",
        });
        assert.equal(run2.id, "run-2");
        assert.equal(findActiveRun(repo)?.id, "run-2");
        assert.equal(listRuns(repo).length, 2);
      } finally {
        store2b.close();
      }
    } finally {
      store1.close();
    }
  });

  it("rolls back failed transactions (top-level and nested savepoints)", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "tx-test");
    try {
      store.createRun({ goal: "Tx test", baseCommit: "abc" });
      store.insertTasks([
        {
          id: "t1",
          title: "Task 1",
          description: "Desc",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);

      // Top-level rollback
      assert.throws(() => {
        store.transaction(() => {
          store.updateTask("t1", { status: "running", leaseHeld: true });
          throw new Error("boom");
        });
      }, /boom/);

      const afterTopRollback = store.getTask("t1")!;
      assert.equal(afterTopRollback.status, "pending");
      assert.equal(afterTopRollback.leaseHeld, false);

      // Nested savepoint rollback preserves outer work
      store.transaction(() => {
        store.updateTask("t1", { status: "ready" });
        assert.throws(() => {
          store.transaction(() => {
            store.updateTask("t1", { status: "running", leaseHeld: true });
            throw new Error("inner boom");
          });
        }, /inner boom/);
      });

      const afterNested = store.getTask("t1")!;
      assert.equal(afterNested.status, "ready");
      assert.equal(afterNested.leaseHeld, false);
    } finally {
      store.close();
    }
  });

  it("persists tasks, attempts, contracts.md SHA-256 verification, and events.jsonl", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "artifacts-1");
    try {
      store.createRun({ goal: "Persist artifacts", baseCommit: "1111" });
      store.insertTasks([
        {
          id: "t1",
          title: "Foundation",
          description: "Base types",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["Compiles"],
          verifyCommands: ["npm test"],
          skipPerMergeVerify: true,
          skipVerifier: true,
        },
      ]);

      const attempt1: TaskAttempt = {
        ...makeAttempt(1, "verifier_rejected"),
        runId: "child-1",
        verifiedIntegrationSha: "1111",
        workerHeadSha: "2222",
        verdict: {
          pass: false,
          blockers: [
            {
              category: "correctness_bug",
              path: "src/types.ts",
              line: 10,
              description: "Missing field",
              requiredFix: "Add field",
            },
          ],
          nonBlockingNotes: ["Nice naming"],
        },
      };
      store.recordAttempt("t1", attempt1);

      const loaded = store.getTask("t1")!;
      assert.deepEqual(loaded.verifyCommands, ["npm test"]);
      assert.equal(loaded.skipPerMergeVerify, true);
      assert.equal(loaded.skipVerifier, true);
      assert.equal(loaded.attempts.length, 1);
      assert.deepEqual(loaded.attempts[0], attempt1);

      // contracts.md write, verify, and tamper detection
      const { sha256: hash } = store.writeContracts("# Frozen Contracts\n");
      const readOk = store.readContracts(hash);
      assert.equal(readOk.markdown, "# Frozen Contracts\n");
      assert.equal(readOk.sha256, hash);

      writeFileSync(store.contractsPath, "# Tampered\n", "utf8");
      assert.throws(() => store.readContracts(hash), /SHA-256 mismatch/);

      // events.jsonl append & read
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-10T00:00:00.000Z",
        runId: "artifacts-1",
        type: "run_created",
        goal: "Persist artifacts",
        baseCommit: "1111",
      });
      store.appendEvent({
        schemaVersion: 1,
        timestamp: "2026-12-10T00:01:00.000Z",
        runId: "artifacts-1",
        type: "lease_acquired",
        taskId: "t1",
        ownedPaths: ["src/types.ts"],
      });
      const events = store.readEvents();
      assert.equal(events.length, 2);
      assert.equal(events[0].type, "run_created");
      assert.equal(events[1].type, "lease_acquired");
    } finally {
      store.close();
    }
  });

  it("issues, validates (only while task is running), and revokes attempt tokens", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "tokens-1");
    try {
      store.createRun({ goal: "Tokens", baseCommit: "1111" });
      store.insertTasks([
        {
          id: "t1",
          title: "T1",
          description: "D1",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
      ]);

      const tok1 = store.issueAttemptToken("t1", 1);
      // Task is still ready -> token must NOT validate
      assert.equal(store.validateAttemptToken(tok1), undefined);

      // Transition to running -> token validates
      store.updateTask("t1", { status: "running", leaseHeld: true });
      assert.deepEqual(store.validateAttemptToken(tok1), {
        runId: "tokens-1",
        taskId: "t1",
        attempt: 1,
      });

      // Unknown token fails
      assert.equal(store.validateAttemptToken("bogus"), undefined);

      // Transition away from running -> token stops validating
      store.updateTask("t1", { status: "queued_for_merge" });
      assert.equal(store.validateAttemptToken(tok1), undefined);

      // Back to running -> revoke specifically invalidates permanently
      store.updateTask("t1", { status: "running" });
      const tok2 = store.issueAttemptToken("t1", 2);
      assert.equal(store.revokeAttemptTokens("t1", 1), 1);
      assert.equal(store.validateAttemptToken(tok1), undefined);
      assert.deepEqual(store.validateAttemptToken(tok2), {
        runId: "tokens-1",
        taskId: "t1",
        attempt: 2,
      });

      assert.equal(store.revokeAttemptTokens("t1"), 1);
      assert.equal(store.validateAttemptToken(tok2), undefined);
    } finally {
      store.close();
    }
  });

  it("enforces blackboard visibility (provisional/committed/discarded), sinceId, and rate/size caps", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "bb-1");
    try {
      store.createRun({ goal: "Blackboard", baseCommit: "1111" });

      const ctrlEntry = store.postBlackboardEntry({
        taskId: "controller",
        kind: "decision",
        summary: "Contract v1 frozen",
      });
      assert.equal(ctrlEntry.status, "committed");

      const t1a1 = store.postBlackboardEntry({
        taskId: "t1",
        attempt: 1,
        kind: "discovery",
        summary: "Found helper in src/util.ts",
        paths: ["src/util.ts"],
      });
      assert.equal(t1a1.status, "provisional");

      const t2a1 = store.postBlackboardEntry({
        taskId: "t2",
        attempt: 1,
        kind: "warning",
        summary: "Watch out for edge case",
      });

      // Default read by t1 sees committed + its own provisional, NOT t2's provisional
      const t1Read = store.readBlackboard({
        callerTaskId: "t1",
        callerAttempt: 1,
      });
      assert.deepEqual(
        t1Read.map((e) => e.id),
        [ctrlEntry.id, t1a1.id],
      );

      // Opt-in includeProvisional sees active sibling provisional too
      const allActive = store.readBlackboard({
        includeProvisional: true,
        callerTaskId: "t1",
        callerAttempt: 1,
      });
      assert.deepEqual(
        allActive.map((e) => e.id),
        [ctrlEntry.id, t1a1.id, t2a1.id],
      );

      // Kind and sinceId filters
      assert.deepEqual(
        store.readBlackboard({
          includeProvisional: true,
          sinceId: t1a1.id,
        }).map((e) => e.id),
        [t2a1.id],
      );
      assert.deepEqual(
        store.readBlackboard({
          includeProvisional: true,
          kind: "warning",
        }).map((e) => e.id),
        [t2a1.id],
      );

      // Commit t1 attempt 1 -> now visible to t2 by default
      assert.equal(store.commitAttemptBlackboard("t1", 1), 1);
      assert.deepEqual(
        store.readBlackboard({ callerTaskId: "t2", callerAttempt: 1 }).map((e) => e.id),
        [ctrlEntry.id, t1a1.id, t2a1.id],
      );

      // Discard with preserveContractBlockers
      const blocker = store.postBlackboardEntry({
        taskId: "t2",
        attempt: 1,
        kind: "contract_blocker",
        summary: "Missing interface method",
      });
      assert.equal(store.discardAttemptBlackboard("t2", 1, true), 1);
      // t2a1 discarded (never shown even with includeProvisional); blocker preserved
      assert.deepEqual(
        store.readBlackboard({ includeProvisional: true }).map((e) => e.id),
        [ctrlEntry.id, t1a1.id, blocker.id],
      );
      // Full discard clears contract_blocker too
      assert.equal(store.discardAttemptBlackboard("t2", 1, false), 1);
      assert.deepEqual(
        store.readBlackboard({ includeProvisional: true }).map((e) => e.id),
        [ctrlEntry.id, t1a1.id],
      );

      // Summary size limit (<= 2048)
      assert.throws(
        () =>
          store.postBlackboardEntry({
            taskId: "t3",
            attempt: 1,
            kind: "discovery",
            summary: "x".repeat(MAX_BLACKBOARD_SUMMARY_LENGTH + 1),
          }),
        /exceeds 2048/,
      );

      // Per-attempt entry cap (<= 32)
      for (let i = 0; i < MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT; i++) {
        store.postBlackboardEntry({
          taskId: "t3",
          attempt: 1,
          kind: "discovery",
          summary: `note ${i}`,
        });
      }
      assert.throws(
        () =>
          store.postBlackboardEntry({
            taskId: "t3",
            attempt: 1,
            kind: "discovery",
            summary: "note 33",
          }),
        /rate limit exceeded/,
      );
    } finally {
      store.close();
    }
  });

  it("supports addTask({ beforeTaskId }) splicing, ready->pending demotion, and cycle rejection", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "splice-1");
    try {
      store.createRun({ goal: "Splice", baseCommit: "1111" });
      store.insertTasks([
        {
          id: "t1",
          title: "T1",
          description: "D1",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
        {
          id: "t2",
          title: "T2",
          description: "D2",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["ok"],
          status: "queued_for_merge",
          leaseHeld: true,
        },
      ]);

      // Splice t_pre before ready t1 -> appends t_pre to t1.dependsOn and demotes t1 to pending
      store.addTask(
        {
          id: "t_pre",
          title: "Pre",
          description: "Prep",
          dependsOn: [],
          ownedPaths: ["src/pre.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
        { beforeTaskId: "t1" },
      );
      const t1 = store.getTask("t1")!;
      assert.deepEqual(t1.dependsOn, ["t_pre"]);
      assert.equal(t1.status, "pending");

      // Splice remediation task before queued_for_merge t2 -> t2 stays queued_for_merge with new dep
      store.addTask(
        {
          id: "t_fix",
          title: "Fix upstream",
          description: "Remediation",
          dependsOn: [],
          ownedPaths: ["src/fix.ts"],
          acceptanceCriteria: ["ok"],
          status: "ready",
        },
        { beforeTaskId: "t2" },
      );
      const t2 = store.getTask("t2")!;
      assert.equal(t2.status, "queued_for_merge");
      assert.deepEqual(t2.dependsOn, ["t1", "t_fix"]);

      // Cycle-inducing splice is rejected and rolled back cleanly
      assert.throws(
        () =>
          store.addTask(
            {
              id: "t_cycle",
              title: "Cycle",
              description: "Creates cycle",
              dependsOn: ["t1"],
              ownedPaths: ["src/cycle.ts"],
              acceptanceCriteria: ["ok"],
            },
            { beforeTaskId: "t_pre" },
          ),
        /cycle/i,
      );
      assert.equal(store.getTask("t_cycle"), undefined);
      assert.deepEqual(store.getTask("t_pre")!.dependsOn, []);

      // Protected path overlap is rejected
      assert.throws(
        () =>
          store.addTask({
            id: "t_bad",
            title: "Bad",
            description: "Touches .git",
            dependsOn: [],
            ownedPaths: [".git/config"],
            acceptanceCriteria: ["ok"],
          }),
        /protected/i,
      );
    } finally {
      store.close();
    }
  });

  it("persists task retry context and lastEscalatedTaskId in SQLite across reopens", () => {
    const repo = makeTempRepo();
    const store = new TroopStore(repo, "run-persist-meta");
    try {
      store.createRun({ goal: "persist meta", baseCommit: "abc123" });
      store.insertTasks([
        {
          id: "t1",
          title: "Task 1",
          description: "Do 1",
          dependsOn: [],
          ownedPaths: ["src/1.ts"],
          acceptanceCriteria: ["ok"],
        },
      ]);

      assert.equal(store.getTaskRetryContext("t1"), undefined);
      assert.equal(store.getLastEscalatedTaskId(), undefined);

      store.setTaskRetryContext("t1", {
        failedCommand: "npm test",
        exitCode: 1,
        commandOutput: "AssertionError: expected 2 to equal 1",
        dirtyPaths: ["tmp/out.log"],
      });
      store.setLastEscalatedTaskId("t1");
    } finally {
      store.close();
    }

    const reopened = new TroopStore(repo, "run-persist-meta");
    try {
      assert.deepEqual(reopened.getTaskRetryContext("t1"), {
        failedCommand: "npm test",
        exitCode: 1,
        commandOutput: "AssertionError: expected 2 to equal 1",
        dirtyPaths: ["tmp/out.log"],
      });
      assert.equal(reopened.getLastEscalatedTaskId(), "t1");

      reopened.setTaskRetryContext("t1", null);
      reopened.setLastEscalatedTaskId(null);
      assert.equal(reopened.getTaskRetryContext("t1"), undefined);
      assert.equal(reopened.getLastEscalatedTaskId(), undefined);
    } finally {
      reopened.close();
    }
  });
});

describe("DAG validation, state recomputation, and attempt accounting", () => {
  it("validates DAG structure, computes topological depths, and detects cycles/missing deps", () => {
    const validRes = validateDag([
      { id: "t0", dependsOn: [], ownedPaths: ["src/types.ts"] },
      { id: "t1", dependsOn: ["t0"], ownedPaths: ["src/a.ts"] },
      { id: "t2", dependsOn: ["t0"], ownedPaths: ["src/b.ts"] },
      { id: "t3", dependsOn: ["t1", "t2"], ownedPaths: ["src/index.ts"] },
    ]);
    assert.equal(validRes.valid, true);
    assert.equal(validRes.depths.get("t0"), 0);
    assert.equal(validRes.depths.get("t1"), 1);
    assert.equal(validRes.depths.get("t2"), 1);
    assert.equal(validRes.depths.get("t3"), 2);

    // Cycle detection
    const cycleRes = validateDag([
      { id: "a", dependsOn: ["b"], ownedPaths: ["src/a.ts"] },
      { id: "b", dependsOn: ["c"], ownedPaths: ["src/b.ts"] },
      { id: "c", dependsOn: ["a"], ownedPaths: ["src/c.ts"] },
    ]);
    assert.equal(cycleRes.valid, false);
    assert.ok(cycleRes.errors.some((e) => /cycle/i.test(e)));

    // Self-dependency, unknown dependency, invalid ID, protected path
    const badRes = validateDag(
      [
        { id: "BadID", dependsOn: ["missing"], ownedPaths: [".gitignore"] },
        { id: "t1", dependsOn: ["t1"], ownedPaths: ["src/a.ts"] },
      ],
      DEFAULT_PROTECTED_PATHS,
    );
    assert.equal(badRes.valid, false);
    assert.ok(badRes.errors.length >= 4);
  });

  it("recomputes pending<->ready, transitive blocked, /troop retry unblocking, and skip flags", () => {
    // 1. Initial readiness & transitive blocking when t1 fails
    const failedGraph = [
      makeTask({ id: "t0", ownedPaths: ["src/0.ts"], status: "integrated" }),
      makeTask({ id: "t1", dependsOn: ["t0"], ownedPaths: ["src/1.ts"], status: "failed" }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "pending" }),
      makeTask({ id: "t3", dependsOn: ["t2"], ownedPaths: ["src/3.ts"], status: "pending" }),
      makeTask({ id: "t4", dependsOn: ["t0"], ownedPaths: ["src/4.ts"], status: "pending" }),
      makeTask({ id: "t5", dependsOn: ["t1"], ownedPaths: ["src/5.ts"], status: "running", leaseHeld: true }),
    ];
    const tr1 = recomputeTaskStates(failedGraph);
    assert.deepEqual(tr1, [
      { taskId: "t2", from: "pending", to: "blocked" },
      { taskId: "t3", from: "pending", to: "blocked" },
      { taskId: "t4", from: "pending", to: "ready" },
    ]);
    // Running task t5 is untouched!

    // 2. /troop retry t1 -> t1 becomes ready, transitive dependents unblock to pending
    const retriedGraph = [
      makeTask({ id: "t0", ownedPaths: ["src/0.ts"], status: "integrated" }),
      makeTask({ id: "t1", dependsOn: ["t0"], ownedPaths: ["src/1.ts"], status: "ready" }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "blocked" }),
      makeTask({ id: "t3", dependsOn: ["t2"], ownedPaths: ["src/3.ts"], status: "blocked" }),
    ];
    assert.deepEqual(recomputeTaskStates(retriedGraph), [
      { taskId: "t2", from: "blocked", to: "pending" },
      { taskId: "t3", from: "blocked", to: "pending" },
    ]);

    // 3. Skipped without unblock blocks downstream; skipped with unblock readies direct child
    const skippedNoUnblock = [
      makeTask({ id: "t1", ownedPaths: ["src/1.ts"], status: "skipped", unblockDependentsOnSkip: false }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "pending" }),
    ];
    assert.deepEqual(recomputeTaskStates(skippedNoUnblock), [
      { taskId: "t2", from: "pending", to: "blocked" },
    ]);

    const skippedWithUnblock = [
      makeTask({ id: "t1", ownedPaths: ["src/1.ts"], status: "skipped", unblockDependentsOnSkip: true }),
      makeTask({ id: "t2", dependsOn: ["t1"], ownedPaths: ["src/2.ts"], status: "blocked" }),
      makeTask({ id: "t3", dependsOn: ["t2"], ownedPaths: ["src/3.ts"], status: "blocked" }),
    ];
    assert.deepEqual(recomputeTaskStates(skippedWithUnblock), [
      { taskId: "t2", from: "blocked", to: "ready" },
      { taskId: "t3", from: "blocked", to: "pending" },
    ]);
  });

  it("counts failed vs interrupted attempts accurately across retryResetAttempt", () => {
    const task = makeTask({
      id: "t1",
      ownedPaths: ["src/a.ts"],
      attempts: [
        makeAttempt(1, "scope_violation"),
        makeAttempt(2, "interrupted"),
        makeAttempt(3, "contract_blocked"),
        makeAttempt(4, "verify_cmd_failed"),
        makeAttempt(5, "interrupted"),
        makeAttempt(6, "verifier_rejected"),
      ],
    });

    assert.equal(countFailedAttempts(task), 3);
    assert.equal(countInterruptedAttempts(task), 2);

    // After manual /troop retry resetting budget at attempt 6:
    const resetTask: TaskNode = {
      ...task,
      retryResetAttempt: 6,
      attempts: [
        ...task.attempts,
        makeAttempt(7, "interrupted"),
        makeAttempt(8, "rebase_conflict"),
        makeAttempt(9, "contract_blocked"),
      ],
    };
    assert.equal(countFailedAttempts(resetTask), 1);
    assert.equal(countInterruptedAttempts(resetTask), 1);
  });
});

describe("Lease scheduler, anti-starvation, and merge-queue backpressure", () => {
  it("prioritizes retries with leaseHeld ahead of fresh ready tasks", () => {
    const tasks = [
      makeTask({ id: "t_fresh", ownedPaths: ["src/a.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t_retry", ownedPaths: ["src/b.ts"], status: "ready", leaseHeld: true }),
    ];
    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 1 }),
    );
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t_retry"],
    );
  });

  it("prevents starvation of wide-subtree waiters by younger overlapping tasks while allowing disjoint work", () => {
    const tasks = [
      makeTask({ id: "t1", ownedPaths: ["src/core/a.ts"], status: "running", leaseHeld: true }),
      makeTask({ id: "t2_wide", ownedPaths: ["src/core/**"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t3_narrow", ownedPaths: ["src/core/b.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t4_billing", ownedPaths: ["src/billing/**"], status: "ready", leaseHeld: false }),
    ];

    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 4 }),
    );
    // t2_wide waits for t1; t3_narrow overlaps t2_wide so it yields; t4_billing dispatches!
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t4_billing"],
    );
  });

  it("holds continuous leases across queued_for_merge, verifying, and retrying ready tasks", () => {
    const tasks = [
      makeTask({ id: "t1", ownedPaths: ["src/auth/**"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t2", ownedPaths: ["src/auth/login.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t3", ownedPaths: ["src/db/**"], status: "verifying", leaseHeld: true }),
      makeTask({ id: "t4", ownedPaths: ["src/db/pool.ts"], status: "ready", leaseHeld: false }),
      makeTask({ id: "t5", ownedPaths: ["src/api/**"], status: "ready", leaseHeld: false }),
    ];

    const selected = selectNextDispatchTasks(
      tasks,
      resolveRunConfig({ maxConcurrency: 4, maxQueuedForMerge: 4 }),
    );
    assert.deepEqual(
      selected.map((t) => t.id),
      ["t5"],
    );
  });

  it("applies maxQueuedForMerge backpressure ONLY to merge-eligible tasks (never deadlocking remediation tasks)", () => {
    // 1. Merge-eligible queued task hits backpressure cap (1) -> blocks new dispatches
    const backpressured = [
      makeTask({ id: "t1", ownedPaths: ["src/a.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t2", ownedPaths: ["src/b.ts"], status: "ready", leaseHeld: false }),
    ];
    assert.deepEqual(
      selectNextDispatchTasks(
        backpressured,
        resolveRunConfig({ maxConcurrency: 2, maxQueuedForMerge: 1 }),
      ),
      [],
    );

    // 2. t1 is held on remediation task t_fix (via --before t1) -> t1 is NOT merge-eligible,
    //    so t_fix is NOT blocked by backpressure!
    const remediation = [
      makeTask({
        id: "t1",
        dependsOn: ["t_fix"],
        ownedPaths: ["src/a.ts"],
        status: "queued_for_merge",
        leaseHeld: true,
      }),
      makeTask({
        id: "t_fix",
        dependsOn: [],
        ownedPaths: ["src/upstream.ts"],
        status: "ready",
        leaseHeld: false,
      }),
    ];
    const map = new Map(remediation.map((t) => [t.id, t]));
    assert.equal(isMergeEligible(remediation[0], map), false);

    const dispatched = selectNextDispatchTasks(
      remediation,
      resolveRunConfig({ maxConcurrency: 2, maxQueuedForMerge: 1 }),
    );
    assert.deepEqual(
      dispatched.map((t) => t.id),
      ["t_fix"],
    );
  });

  it("selects next merge-eligible task in FIFO order and pauses while another task is verifying", () => {
    const tasks = [
      makeTask({ id: "t0", ownedPaths: ["src/0.ts"], status: "integrated" }),
      makeTask({ id: "t1_held", dependsOn: ["t_fix"], ownedPaths: ["src/1.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t2_ok", dependsOn: ["t0"], ownedPaths: ["src/2.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t3_ok", dependsOn: [], ownedPaths: ["src/3.ts"], status: "queued_for_merge", leaseHeld: true }),
      makeTask({ id: "t_fix", ownedPaths: ["src/fix.ts"], status: "ready" }),
    ];

    assert.equal(selectNextMergeTask(tasks)?.id, "t2_ok");

    // When any task is verifying, merge lane returns undefined
    const verifyingTasks = tasks.map((t) =>
      t.id === "t2_ok" ? { ...t, status: "verifying" as const } : t,
    );
    assert.equal(selectNextMergeTask(verifyingTasks), undefined);
  });
});
