import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import { existsSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { resolvePreferredWorkerExecutionMode } from "../src/config.ts";
import { TroopController } from "../src/controller.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import { FakeRunnerAdapter, type FakeRunHandle } from "../src/runner/fake.ts";
import {
  PiSubagentsAdapter,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
  type PiLike,
} from "../src/runner/pi-subagents.ts";
import { TroopStore, listRuns } from "../src/store.ts";
import type { ScoutDraft, VerifierVerdict } from "../src/types.ts";
import {
  WorktreeManager,
  applyIntegration,
  integrationRef,
} from "../src/worktree.ts";

const execFileAsync = promisify(execFile);

const tempRoots: string[] = [];
const controllersToClose: TroopController[] = [];

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown().catch(() => {});
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: buildCleanGitEnv(process.env),
  });
  return stdout;
}

async function createTempGitRepo(): Promise<{
  root: string;
  cacheRoot: string;
  baseCommit: string;
}> {
  const outer = await fs.mkdtemp(path.join(os.tmpdir(), "pi-troop-live-ux-"));
  tempRoots.push(outer);
  const root = path.join(outer, "repo");
  const cacheRoot = path.join(outer, "cache");
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(path.join(root, "src"), { recursive: true });

  await git(root, ["init", "-b", "main"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "commit.gpgsign", "false"]);

  await fs.writeFile(path.join(root, "src/a.ts"), "export const a = 1;\n");
  await fs.writeFile(path.join(root, "src/b.ts"), "export const b = 1;\n");
  await fs.writeFile(path.join(root, "README.md"), "# Test Repo\n");
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "initial commit"]);
  const baseCommit = (await git(root, ["rev-parse", "HEAD"])).trim();

  return { root, cacheRoot, baseCommit };
}

async function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function passVerdict(): VerifierVerdict {
  return { pass: true, blockers: [], nonBlockingNotes: [] };
}

function makeSimpleDraft(tasks: ScoutDraft["tasks"]): ScoutDraft {
  return {
    swarmRecommendation: { recommended: true, rationale: "Independent work" },
    contractsMarkdown: "# Contract\n\n- Keep exports typed and clean.\n",
    tasks,
    suggestedPerMergeVerifyCommands: [],
    suggestedFinalVerifyCommands: [],
    assumptions: [],
    risks: [],
  };
}

function makeFakePiEventBus(): {
  pi: PiLike;
  emit: (event: string, data: unknown) => void;
  on: (event: string, handler: (data: unknown) => void) => () => void;
} {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const on = (event: string, handler: (data: unknown) => void) => {
    let set = listeners.get(event);
    if (!set) {
      set = new Set();
      listeners.set(event, set);
    }
    set.add(handler);
    return () => set?.delete(handler);
  };
  const emit = (event: string, data: unknown) => {
    const set = listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) fn(data);
  };
  return { pi: { events: { on, emit } }, emit, on };
}

describe("SQLite additive migration & targetBranch capture", () => {
  it("migrates legacy v1 SQLite DB cleanly and persists landing/undo + steering metadata", async () => {
    const { root } = await createTempGitRepo();
    const runId = "legacy-v1-run";
    const runDir = path.join(root, ".pi", "troop", runId);
    mkdirSync(runDir, { recursive: true });
    const dbPath = path.join(runDir, "state.sqlite");

    // Create a legacy v1 DB lacking target_branch, pre_apply_head_sha,
    // applied_head_sha, last_escalated_task_id, retry_context_json, steering_notes_json.
    const rawDb = new DatabaseSync(dbPath);
    rawDb.exec(`
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL,
        goal TEXT NOT NULL,
        base_commit TEXT NOT NULL,
        integration_branch TEXT NOT NULL,
        expected_integration_sha TEXT NOT NULL,
        contract_version INTEGER NOT NULL,
        contract_sha256 TEXT NOT NULL,
        status TEXT NOT NULL,
        pause_reason TEXT,
        config_json TEXT NOT NULL,
        budget_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        ord INTEGER NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        depends_on_json TEXT NOT NULL,
        owned_paths_json TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        verify_commands_json TEXT,
        skip_per_merge_verify INTEGER NOT NULL DEFAULT 0,
        skip_verifier INTEGER NOT NULL DEFAULT 0,
        proposal_depth INTEGER NOT NULL DEFAULT 0,
        lease_held INTEGER NOT NULL DEFAULT 0,
        unblock_dependents_on_skip INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        active_contract_version INTEGER,
        integrated_contract_version INTEGER,
        retry_reset_attempt INTEGER,
        pending_spawn_request_id TEXT,
        active_run_id TEXT,
        attempt_base_sha TEXT,
        worktree_path TEXT,
        worktree_branch TEXT,
        candidate_commit_sha TEXT
      );
    `);
    rawDb
      .prepare(
        `INSERT INTO runs (
          id, schema_version, goal, base_commit, integration_branch,
          expected_integration_sha, contract_version, contract_sha256,
          status, pause_reason, config_json, budget_json, created_at, updated_at
        ) VALUES (?, 1, 'Legacy goal', 'aaaa1111', 'troop/legacy-v1-run/integration',
          'aaaa1111', 1, 'hash1', 'completed', NULL, '{}',
          '{"spawnsUsed":0,"inputTokens":0,"outputTokens":0,"estimatedCostUsd":0}',
          '2026-12-01T00:00:00.000Z', '2026-12-01T00:01:00.000Z')`,
      )
      .run(runId);
    rawDb
      .prepare(
        `INSERT INTO tasks (
          id, ord, title, description, depends_on_json, owned_paths_json,
          acceptance_criteria_json, status
        ) VALUES ('t1', 0, 'Legacy task', 'Do legacy work', '[]', '["src/a.ts"]', '["ok"]', 'pending')`,
      )
      .run();
    rawDb.close();

    // Read-only listRuns works BEFORE migration runs
    const listedBefore = listRuns(root);
    assert.equal(listedBefore.length, 1);
    assert.equal(listedBefore[0].id, runId);
    assert.equal(listedBefore[0].targetBranch, undefined);
    assert.equal(listedBefore[0].appliedHeadSha, undefined);

    // Opening TroopStore applies additive ALTER TABLE columns safely
    const store = new TroopStore(root, runId);
    try {
      const run = store.getRun();
      assert.ok(run);
      assert.equal(run.goal, "Legacy goal");
      assert.equal(run.targetBranch, undefined);

      const updated = store.updateRun({
        targetBranch: "main",
        preApplyHeadSha: "aaaa1111",
        appliedHeadSha: "bbbb2222",
      });
      assert.equal(updated.targetBranch, "main");
      assert.equal(updated.preApplyHeadSha, "aaaa1111");
      assert.equal(updated.appliedHeadSha, "bbbb2222");

      // Clearing appliedHeadSha via null removes it cleanly
      const cleared = store.updateRun({ appliedHeadSha: null });
      assert.equal(cleared.appliedHeadSha, undefined);
      assert.equal(cleared.preApplyHeadSha, "aaaa1111");

      // Steering notes persist and reload on tasks
      store.appendTaskSteeringNote("t1", "Prefer pure functions");
      store.appendTaskSteeringNote("t1", "Add JSDoc comments");
      const loadedTask = store.getTask("t1");
      assert.deepEqual(loadedTask?.steeringNotes, [
        "Prefer pure functions",
        "Add JSDoc comments",
      ]);
    } finally {
      store.close();
    }
  });

  it("captures targetBranch on named branch and undefined on detached HEAD at run creation", async () => {
    const repo = await createTempGitRepo();
    const wm1 = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const draft = makeSimpleDraft([
      {
        id: "t1",
        title: "Edit a",
        description: "Update src/a.ts",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["a updated"],
      },
    ]);

    const runner1 = new FakeRunnerAdapter();
    runner1.enqueueScript({ kind: "complete", structuredOutput: draft }, "troop-scout");
    const { controller: c1 } = await TroopController.startScout("Named branch run", {
      repoRoot: repo.root,
      worktreeManager: wm1,
      runner: runner1,
    });
    controllersToClose.push(c1);
    assert.equal(c1.getSnapshot().run.targetBranch, "main");
    await c1.abort();

    // Detach HEAD and start a second run
    await git(repo.root, ["checkout", "--detach", repo.baseCommit]);
    const wm2 = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const runner2 = new FakeRunnerAdapter();
    runner2.enqueueScript({ kind: "complete", structuredOutput: draft }, "troop-scout");
    const { controller: c2 } = await TroopController.startScout("Detached run", {
      repoRoot: repo.root,
      worktreeManager: wm2,
      runner: runner2,
    });
    controllersToClose.push(c2);
    assert.equal(c2.getSnapshot().run.targetBranch, undefined);
    await c2.abort();
  });
});

describe("Smart landing apply('auto') & safe undo()", () => {
  async function runSingleTaskToCompletion(
    repo: { root: string; cacheRoot: string; baseCommit: string },
    newAContent = "export const a = 42;\n",
  ): Promise<TroopController> {
    const wm = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const draft = makeSimpleDraft([
      {
        id: "t1",
        title: "Update a.ts",
        description: "Change a value",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["src/a.ts exports updated a"],
      },
    ]);

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-worker") {
          await fs.writeFile(path.join(req.cwd, "src/a.ts"), newAContent);
          handle.complete({ output: "Updated src/a.ts" });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    const { controller } = await TroopController.startScout("Update a", {
      repoRoot: repo.root,
      worktreeManager: wm,
      runner,
    });
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");
    return controller;
  }

  it("lands via fast-forward when clean, persists metadata, and supports safe undo + double-undo refusal", async () => {
    const repo = await createTempGitRepo();
    const ctrl = await runSingleTaskToCompletion(repo);

    const res = await ctrl.apply("auto");
    assert.equal(res.ok, true);
    assert.equal(res.mode, "auto");
    assert.equal(res.strategyUsed, "ff");
    assert.equal(res.targetBranch, "main");
    assert.equal(res.preApplyHeadSha, repo.baseCommit);
    assert.ok(res.appliedHeadSha && res.appliedHeadSha !== repo.baseCommit);
    assert.equal(
      await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
      "export const a = 42;\n",
    );

    const runAfterApply = ctrl.store.getRun()!;
    assert.equal(runAfterApply.targetBranch, "main");
    assert.equal(runAfterApply.preApplyHeadSha, repo.baseCommit);
    assert.equal(runAfterApply.appliedHeadSha, res.appliedHeadSha);
    assert.ok(
      ctrl.store
        .readEvents()
        .some((e) => e.type === "run_applied" && e.strategyUsed === "ff"),
    );

    // Safe undo restores HEAD cleanly to preApplyHeadSha
    const undoRes = await ctrl.undo();
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.revertedFromSha, res.appliedHeadSha);
    assert.equal(undoRes.restoredHeadSha, repo.baseCommit);
    assert.equal(undoRes.branchName, "main");
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), repo.baseCommit);
    assert.equal(
      await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
      "export const a = 1;\n",
    );
    assert.equal(ctrl.store.getRun()!.appliedHeadSha, undefined);
    assert.ok(
      ctrl.store
        .readEvents()
        .some(
          (e) =>
            e.type === "run_undone" &&
            e.revertedFromSha === res.appliedHeadSha &&
            e.restoredHeadSha === repo.baseCommit,
        ),
    );

    // Second undo is safely refused
    const secondUndo = await ctrl.undo();
    assert.equal(secondUndo.ok, false);
    assert.match(secondUndo.error ?? "", /no applied commit range|already undone/i);
  });

  it("falls back to clean merge when HEAD advanced on a non-conflicting file, then undoes cleanly", async () => {
    const repo = await createTempGitRepo();
    const ctrl = await runSingleTaskToCompletion(repo);

    // Advance main on an unrelated file
    await fs.writeFile(path.join(repo.root, "README.md"), "# User update\n");
    await git(repo.root, ["add", "README.md"]);
    await git(repo.root, ["commit", "-m", "user commit on main"]);
    const userHead = (await git(repo.root, ["rev-parse", "HEAD"])).trim();

    const res = await ctrl.apply("auto");
    assert.equal(res.ok, true);
    assert.equal(res.mode, "auto");
    assert.equal(res.strategyUsed, "merge");
    assert.equal(res.preApplyHeadSha, userHead);
    assert.ok(res.appliedHeadSha && res.appliedHeadSha !== userHead);
    assert.equal(
      await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
      "export const a = 42;\n",
    );
    assert.equal(
      await fs.readFile(path.join(repo.root, "README.md"), "utf8"),
      "# User update\n",
    );

    const undoRes = await ctrl.undo();
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.restoredHeadSha, userHead);
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), userHead);
  });

  it("falls back to non-destructive troop/result-<runId> branch on dirty tree without touching working files", async () => {
    const repo = await createTempGitRepo();
    const ctrl = await runSingleTaskToCompletion(repo);

    // Dirty the working tree with uncommitted user edit
    await fs.writeFile(path.join(repo.root, "src/a.ts"), "export const a = 999; // wip\n");

    const res = await ctrl.apply("auto");
    assert.equal(res.ok, true);
    assert.equal(res.mode, "auto");
    assert.equal(res.strategyUsed, "branch");
    assert.equal(res.branchName, `troop/result-${ctrl.runId}`);
    assert.match(res.fallbackReason ?? "", /uncommitted|dirty/i);

    // Working tree file and HEAD were NOT modified
    assert.equal(
      await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
      "export const a = 999; // wip\n",
    );
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), repo.baseCommit);

    // Review branch exists and points to integration commit
    const branchSha = (
      await git(repo.root, ["rev-parse", `refs/heads/troop/result-${ctrl.runId}`])
    ).trim();
    assert.equal(branchSha, res.headSha);
    assert.equal(ctrl.store.getRun()!.appliedHeadSha, undefined);
  });

  it("aborts conflicting merge cleanly and falls back to troop/result-<runId> review branch", async () => {
    const repo = await createTempGitRepo();
    const ctrl = await runSingleTaskToCompletion(repo, "export const a = 42;\n");

    // Make a conflicting commit on main touching src/a.ts
    await fs.writeFile(path.join(repo.root, "src/a.ts"), "export const a = 1000;\n");
    await git(repo.root, ["add", "src/a.ts"]);
    await git(repo.root, ["commit", "-m", "conflicting edit on main"]);
    const conflictHead = (await git(repo.root, ["rev-parse", "HEAD"])).trim();

    const res = await ctrl.apply("auto");
    assert.equal(res.ok, true);
    assert.equal(res.mode, "auto");
    assert.equal(res.strategyUsed, "branch");
    assert.equal(res.branchName, `troop/result-${ctrl.runId}`);
    assert.match(res.fallbackReason ?? "", /conflict/i);

    // Merge was aborted cleanly: no MERGE_HEAD, working tree clean, HEAD unchanged
    assert.equal(existsSync(path.join(repo.root, ".git", "MERGE_HEAD")), false);
    assert.equal((await git(repo.root, ["status", "--porcelain=v1"])).trim(), "");
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), conflictHead);
    assert.equal(
      await fs.readFile(path.join(repo.root, "src/a.ts"), "utf8"),
      "export const a = 1000;\n",
    );

    // Direct applyIntegration("auto") also works cleanly when called standalone
    const standalone = await applyIntegration(
      repo.root,
      integrationRef(ctrl.runId),
      "auto",
    );
    assert.equal(standalone.ok, true);
    assert.equal(standalone.strategyUsed, "branch");
    assert.equal(standalone.branchName, `troop/result-${ctrl.runId}`);
  });

  it("refuses undo safely on dirty working tree, stacked newer commits, or switched/detached branch", async () => {
    const repo = await createTempGitRepo();
    const ctrl = await runSingleTaskToCompletion(repo);
    const applyRes = await ctrl.apply("auto");
    assert.equal(applyRes.ok, true);
    const appliedSha = applyRes.appliedHeadSha!;
    const expectedRevert = `git revert ${repo.baseCommit}..${appliedSha}`;

    // Refusal 1: dirty working tree
    await fs.writeFile(path.join(repo.root, "untracked.txt"), "wip\n");
    const dirtyUndo = await ctrl.undo();
    assert.equal(dirtyUndo.ok, false);
    assert.match(dirtyUndo.error ?? "", /uncommitted/i);
    assert.equal(dirtyUndo.manualCommand, expectedRevert);
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), appliedSha);
    await fs.rm(path.join(repo.root, "untracked.txt"));

    // Refusal 2: switched branch
    await git(repo.root, ["checkout", "-b", "other-branch"]);
    const wrongBranchUndo = await ctrl.undo();
    assert.equal(wrongBranchUndo.ok, false);
    assert.match(wrongBranchUndo.error ?? "", /other-branch/);
    assert.equal(wrongBranchUndo.manualCommand, expectedRevert);

    // Refusal 2b: detached HEAD
    await git(repo.root, ["checkout", "--detach", appliedSha]);
    const detachedUndo = await ctrl.undo();
    assert.equal(detachedUndo.ok, false);
    assert.match(detachedUndo.error ?? "", /detached HEAD/i);
    assert.equal(detachedUndo.manualCommand, expectedRevert);
    await git(repo.root, ["checkout", "main"]);

    // Refusal 3: newer commit stacked on top of appliedHeadSha
    await fs.writeFile(path.join(repo.root, "README.md"), "# Followup commit\n");
    await git(repo.root, ["add", "README.md"]);
    await git(repo.root, ["commit", "-m", "user followup"]);
    const newerHead = (await git(repo.root, ["rev-parse", "HEAD"])).trim();
    const stackedUndo = await ctrl.undo();
    assert.equal(stackedUndo.ok, false);
    assert.match(stackedUndo.error ?? "", /newer commits|expected applied commit/i);
    assert.equal(stackedUndo.manualCommand, expectedRevert);
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), newerHead);
  });

  it("refuses undo safely when run was applied on detached HEAD and user later checks out a named branch", async () => {
    const repo = await createTempGitRepo();
    await git(repo.root, ["checkout", "--detach", repo.baseCommit]);
    const ctrl = await runSingleTaskToCompletion(repo);

    const applyRes = await ctrl.apply("auto");
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.targetBranch, undefined);
    const appliedSha = applyRes.appliedHeadSha!;
    assert.equal(ctrl.store.getRun()!.targetBranch, undefined);

    // User creates and checks out a named branch at the applied commit
    await git(repo.root, ["checkout", "-b", "saved-detached-work"]);
    const undoOnNamedBranch = await ctrl.undo();
    assert.equal(undoOnNamedBranch.ok, false);
    assert.match(undoOnNamedBranch.error ?? "", /detached HEAD.*saved-detached-work/i);
    assert.equal(
      undoOnNamedBranch.manualCommand,
      `git revert ${repo.baseCommit}..${appliedSha}`,
    );
    // Named branch HEAD must remain untouched
    assert.equal((await git(repo.root, ["rev-parse", "HEAD"])).trim(), appliedSha);
  });
});

describe("Reliable steering (delegation fallback, live RPC, queued note, failed task) & retry hints", () => {
  it("steers running delegation worker via graceful restart with steering note without burning failure budget, and queues notes on pending tasks", async () => {
    const repo = await createTempGitRepo();
    const wm = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const draft = makeSimpleDraft([
      {
        id: "t1",
        title: "Build a",
        description: "Implement src/a.ts",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["a done"],
      },
      {
        id: "t2",
        title: "Build b",
        description: "Implement src/b.ts after t1",
        dependsOn: ["t1"],
        ownedPaths: ["src/b.ts"],
        acceptanceCriteria: ["b done"],
      },
    ]);

    const t1Handles: FakeRunHandle[] = [];
    const t1Prompts: string[] = [];
    const t2Prompts: string[] = [];

    const runner = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-worker" && req.nodeId.startsWith("t1:")) {
          t1Handles.push(handle);
          t1Prompts.push(req.task);
          if (t1Handles.length === 2) {
            await fs.writeFile(
              path.join(req.cwd, "src/a.ts"),
              "export const a = 123;\n",
            );
            handle.complete({ output: "t1 completed with steering note" });
          }
          return;
        }
        if (req.agent === "troop-worker" && req.nodeId.startsWith("t2:")) {
          t2Prompts.push(req.task);
          await fs.writeFile(
            path.join(req.cwd, "src/b.ts"),
            "export const b = 456;\n",
          );
          handle.complete({ output: "t2 completed with queued note" });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    const { controller } = await TroopController.startScout("Steer delegation", {
      repoRoot: repo.root,
      worktreeManager: wm,
      runner,
      config: { workerExecutionMode: "delegation", maxRetriesPerTask: 1 },
    });
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);
    await waitForCondition(() => t1Handles.length === 1);

    // Queue a steering note on pending t2
    const t2Steer = await controller.steerTask("t2", "Export b as 456");
    assert.deepEqual(t2Steer, {
      mode: "queued_note",
      taskId: "t2",
      message: "Export b as 456",
    });

    // Steer running t1 in delegation mode -> cancels old worker, restarts with note
    const firstRunId = t1Handles[0].runId;
    const t1Steer = await controller.steerTask("t1", "Use constant 123 for a");
    assert.deepEqual(t1Steer, {
      mode: "retry_with_note",
      taskId: "t1",
      message: "Use constant 123 for a",
    });
    assert.ok(runner.stops.includes(firstRunId));

    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");

    // Second t1 spawn prompt included the operator steering section
    assert.equal(t1Prompts.length, 2);
    assert.match(t1Prompts[1], /Operator Steering & Guidance/);
    assert.match(t1Prompts[1], /Use constant 123 for a/);

    // t1 did NOT burn any failed or interrupted attempt records
    const t1Final = controller.store.getTask("t1")!;
    assert.equal(t1Final.attempts.length, 1);
    assert.equal(t1Final.attempts[0].outcome, "integrated");

    // t2 received the queued steering note in its prompt
    assert.equal(t2Prompts.length, 1);
    assert.match(t2Prompts[0], /Export b as 456/);

    // Steering an already-integrated task still rejects cleanly
    await assert.rejects(
      () => controller.steerTask("t1", "too late"),
      /Cannot steer task "t1" in status "integrated"/,
    );
  });

  it("handles concurrent steerTask() calls in delegation mode without clobbering the newly respawned worker", async () => {
    const repo = await createTempGitRepo();
    const wm = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const draft = makeSimpleDraft([
      {
        id: "t1",
        title: "Build a",
        description: "Implement src/a.ts",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["a done"],
      },
    ]);

    const t1Handles: FakeRunHandle[] = [];
    const t1Prompts: string[] = [];
    let stopCallCount = 0;
    let releaseSecondStop!: () => void;
    const secondStopGate = new Promise<void>((resolve) => {
      releaseSecondStop = resolve;
    });

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-worker") {
          t1Handles.push(handle);
          t1Prompts.push(req.task);
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    // Make the 2nd concurrent stop() stay in flight until worker #2 has already spawned & edited src/a.ts
    const origStop = runner.stop.bind(runner);
    runner.stop = async (runId: string) => {
      stopCallCount++;
      if (stopCallCount === 2) {
        await secondStopGate;
      }
      return origStop(runId);
    };

    const { controller } = await TroopController.startScout("Concurrent steer", {
      repoRoot: repo.root,
      worktreeManager: wm,
      runner,
      config: { workerExecutionMode: "delegation" },
    });
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);
    await waitForCondition(() => t1Handles.length === 1);

    // Fire two concurrent steerTask calls against worker #1
    const steer1Promise = controller.steerTask("t1", "First steering note");
    const steer2Promise = controller.steerTask("t1", "Second steering note");

    // Wait for steer #1 to finish and worker #2 to spawn
    const res1 = await steer1Promise;
    assert.equal(res1.mode, "retry_with_note");
    await waitForCondition(() => t1Handles.length === 2);

    // Worker #2 writes its file BEFORE steer #2's stop() unblocks
    const worker2 = t1Handles[1];
    const worker2File = path.join(worker2.request.cwd, "src/a.ts");
    await fs.writeFile(worker2File, "export const a = 888;\n");

    // Unblock steer #2 — it MUST NOT roll back worker #2's worktree or reset worker #2!
    releaseSecondStop();
    const res2 = await steer2Promise;
    assert.equal(res2.mode, "retry_with_note");

    // Worker #2 is still running, its file edit is intact, and it saw both steering notes!
    assert.equal(t1Handles.length, 2);
    assert.equal(controller.store.getTask("t1")!.status, "running");
    assert.equal(await fs.readFile(worker2File, "utf8"), "export const a = 888;\n");
    assert.match(t1Prompts[1], /First steering note/);
    assert.match(t1Prompts[1], /Second steering note/);

    worker2.complete({ output: "worker #2 finished cleanly" });
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "completed");
  });

  it("supports live rpc_detached steerTask and retryTask({ hint }) + steering failed tasks", async () => {
    const repo = await createTempGitRepo();
    const wm = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const draft = makeSimpleDraft([
      {
        id: "t1",
        title: "Build a",
        description: "Implement src/a.ts",
        dependsOn: [],
        ownedPaths: ["src/a.ts"],
        acceptanceCriteria: ["a done"],
      },
      {
        id: "t2",
        title: "Build b",
        description: "Implement src/b.ts",
        dependsOn: [],
        ownedPaths: ["src/b.ts"],
        acceptanceCriteria: ["b done"],
      },
    ]);

    let t1RunCount = 0;
    let t2RunCount = 0;
    let t1LiveHandle: FakeRunHandle | undefined;
    const t1Prompts: string[] = [];
    const t2Prompts: string[] = [];

    const runner = new FakeRunnerAdapter({
      supportsSteer: true,
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-worker" && req.nodeId.startsWith("t1:")) {
          t1RunCount++;
          t1Prompts.push(req.task);
          if (t1RunCount === 1) {
            // Fail on first attempt (with maxRetriesPerTask: 0 -> goes straight to failed)
            handle.fail("initial worker crash");
          } else {
            t1LiveHandle = handle;
          }
          return;
        }
        if (req.agent === "troop-worker" && req.nodeId.startsWith("t2:")) {
          t2RunCount++;
          t2Prompts.push(req.task);
          if (t2RunCount === 1) {
            handle.fail("t2 initial crash");
          } else {
            await fs.writeFile(
              path.join(req.cwd, "src/b.ts"),
              "export const b = 22;\n",
            );
            handle.complete({ output: "t2 fixed" });
          }
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    const { controller } = await TroopController.startScout("Live steer & retry hint", {
      repoRoot: repo.root,
      worktreeManager: wm,
      runner,
      config: { workerExecutionMode: "rpc_detached", maxRetriesPerTask: 0 },
    });
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "task_failed");

    // 1. retryTask with hint persists note for t1
    const retriedT1 = await controller.retryTask("t1", {
      hint: "Handle edge case X",
    });
    assert.equal(retriedT1.status, "ready");
    assert.deepEqual(retriedT1.steeringNotes, ["Handle edge case X"]);

    // 2. steerTask on failed t2 resets it to ready with note
    const steeredT2 = await controller.steerTask("t2", "Export b = 22");
    assert.deepEqual(steeredT2, {
      mode: "retry_with_note",
      taskId: "t2",
      message: "Export b = 22",
    });

    await controller.resume();
    await waitForCondition(() => Boolean(t1LiveHandle));

    // Verify retry hint & failed-steer note reached worker prompts
    assert.match(t1Prompts[1], /Handle edge case X/);
    await waitForCondition(() => t2Prompts.length >= 2);
    assert.match(t2Prompts[1], /Export b = 22/);

    // 3. Live steer on running rpc_detached t1
    const liveRes = await controller.steerTask("t1", "Also export const a = 11");
    assert.deepEqual(liveRes, {
      mode: "live",
      taskId: "t1",
      message: "Also export const a = 11",
    });
    assert.ok(
      runner.steers.some(
        (s) => s.runId === t1LiveHandle!.runId && s.message === "Also export const a = 11",
      ),
    );

    await fs.writeFile(
      path.join(t1LiveHandle!.request.cwd, "src/a.ts"),
      "export const a = 11;\n",
    );
    t1LiveHandle!.complete({ output: "t1 done after live steer" });

    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
  });
});

describe("Structured completion summary & suppressNotify rpc_detached auto-detection", () => {
  it("builds TroopCompletionSummary accurately and remains safe after branches are cleaned", async () => {
    const repo = await createTempGitRepo();
    const wm = await WorktreeManager.create(repo.root, {
      cacheRoot: repo.cacheRoot,
    });
    const longContract = `# Contract\n\n${"x".repeat(3000)}`;
    const draft: ScoutDraft = {
      ...makeSimpleDraft([
        {
          id: "t1",
          title: "Update a.ts",
          description: "Modify a",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["a modified"],
        },
      ]),
      contractsMarkdown: longContract,
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-worker") {
          await fs.writeFile(path.join(req.cwd, "src/a.ts"), "export const a = 77;\n");
          handle.complete({
            output: "Changed a to 77",
            usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({ structuredOutput: passVerdict() });
        }
      },
    });

    const { controller } = await TroopController.startScout("Summary test", {
      repoRoot: repo.root,
      worktreeManager: wm,
      runner,
    });
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);
    await controller.waitUntilSettled();

    // Post mixed blackboard entries; only decision/warning/interface_note should appear in highlights
    controller.store.postBlackboardEntry({
      taskId: "controller",
      kind: "discovery",
      summary: "Ignored discovery",
    });
    controller.store.postBlackboardEntry({
      taskId: "controller",
      kind: "decision",
      summary: "Use numeric constant 77",
      paths: ["src/a.ts"],
    });
    controller.store.postBlackboardEntry({
      taskId: "controller",
      kind: "warning",
      summary: "Watch integer overflow",
    });
    controller.store.postBlackboardEntry({
      taskId: "controller",
      kind: "interface_note",
      summary: "Exported a as const number",
    });

    const applyRes = await controller.apply("auto");
    assert.equal(applyRes.ok, true);

    const summary = await controller.getCompletionSummary();
    assert.equal(summary.runId, controller.runId);
    assert.equal(summary.goal, "Summary test");
    assert.equal(summary.status, "completed");
    assert.ok(summary.durationMs >= 0);
    assert.equal(summary.budget.estimatedCostUsd, 0.05);
    assert.deepEqual(summary.counts, {
      total: 1,
      integrated: 1,
      failed: 0,
      skipped: 0,
      blocked: 0,
      active: 0,
      queued: 0,
    });
    assert.equal(summary.tasks.length, 1);
    assert.equal(summary.tasks[0].id, "t1");
    assert.equal(summary.tasks[0].status, "integrated");
    assert.ok(summary.tasks[0].commitSha);
    assert.equal(summary.blackboardHighlights.length, 3);
    assert.deepEqual(
      summary.blackboardHighlights.map((h) => h.category),
      ["decision", "warning", "interface_note"],
    );
    assert.match(summary.diffStat, /src\/a\.ts/);
    assert.ok(summary.contractsExcerpt.length <= 2600);
    assert.match(summary.contractsExcerpt, /\[truncated\]/);
    assert.equal(summary.targetBranch, "main");
    assert.equal(summary.preApplyHeadSha, repo.baseCommit);
    assert.equal(summary.appliedHeadSha, applyRes.appliedHeadSha);

    // Clean branches -> getCompletionSummary must STILL succeed safely using applied range!
    await controller.clean({ deleteBranches: true });
    const summaryAfterClean = await controller.getCompletionSummary();
    assert.match(summaryAfterClean.diffStat, /src\/a\.ts/);
  });

  it("auto-prefers rpc_detached when pi-subagents advertises suppressNotify while honoring explicit overrides", async () => {
    assert.equal(resolvePreferredWorkerExecutionMode(), "delegation");
    assert.equal(
      resolvePreferredWorkerExecutionMode({
        rpcCapabilities: { asyncSpawn: true, suppressNotify: true },
      }),
      "rpc_detached",
    );
    assert.equal(
      resolvePreferredWorkerExecutionMode({
        rpcCapabilities: { asyncSpawn: false, suppressNotify: true },
      }),
      "delegation",
    );
    assert.equal(
      resolvePreferredWorkerExecutionMode({
        explicitMode: "delegation",
        rpcCapabilities: { asyncSpawn: true, suppressNotify: true },
      }),
      "delegation",
    );
    assert.equal(
      resolvePreferredWorkerExecutionMode({
        explicitMode: "rpc_detached",
        rpcCapabilities: { asyncSpawn: true, suppressNotify: false },
      }),
      "rpc_detached",
    );

    const { pi, emit, on } = makeFakePiEventBus();
    const adapter = new PiSubagentsAdapter(pi);
    try {
      assert.equal(adapter.supportsRpcSuppressNotify(), false);
      assert.equal(adapter.resolvePreferredWorkerExecutionMode(), "delegation");

      emit(SUBAGENT_RPC_READY_EVENT, {
        version: 1,
        capabilities: {
          asyncSpawn: true,
          steer: true,
          suppressNotify: true,
        },
      });
      assert.equal(adapter.supportsRpcSuppressNotify(), true);
      assert.equal(adapter.resolvePreferredWorkerExecutionMode(), "rpc_detached");
      assert.equal(
        adapter.resolvePreferredWorkerExecutionMode("delegation"),
        "delegation",
      );

      // Verify RPC spawn payload includes suppressNotify: true when supported
      let capturedSpawnParams: Record<string, unknown> | undefined;
      on(SUBAGENT_RPC_REQUEST_EVENT, (raw) => {
        const req = raw as {
          requestId: string;
          method: string;
          params?: Record<string, unknown>;
        };
        if (req.method === "spawn") {
          capturedSpawnParams = req.params;
          emit(`${SUBAGENT_RPC_REPLY_EVENT_PREFIX}${req.requestId}`, {
            version: 1,
            requestId: req.requestId,
            method: "spawn",
            success: true,
            data: { details: { runId: "rpc-run-1" } },
          });
        }
      });

      await adapter.spawn({
        ownerRunId: "run-1",
        nodeId: "t1:work:1",
        requestId: "req-1",
        agent: "troop-worker",
        task: "hello",
        cwd: process.cwd(),
        context: "fresh",
        workerExecutionMode: "rpc_detached",
      });
      assert.equal(capturedSpawnParams?.suppressNotify, true);
    } finally {
      adapter.dispose();
    }
  });
});
