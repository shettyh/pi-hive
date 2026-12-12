import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import { TroopController } from "../src/controller.ts";
import { checkCeilingsLocked } from "../src/controller/worker-lifecycle.ts";
import { countFailedAttempts, countInterruptedAttempts } from "../src/dag.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type { ScoutDraft, SpawnRequest, VerifierVerdict } from "../src/types.ts";
import {
  WorktreeManager,
  attemptRef,
  integrationRef,
} from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initTempGitRepo(): { repoRoot: string; cacheRoot: string; baseCommit: string } {
  const repoRoot = makeTempDir("pi-troop-ctrl-repo-");
  const cacheRoot = makeTempDir("pi-troop-ctrl-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  mkdirSync(path.join(repoRoot, "src"), { recursive: true });
  writeFileSync(path.join(repoRoot, "README.md"), "# Test Repo\n", "utf8");
  writeFileSync(path.join(repoRoot, "src", "other.ts"), "export const other = 1;\n", "utf8");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "initial"]);
  const baseCommit = git(repoRoot, ["rev-parse", "HEAD"]);
  return { repoRoot, cacheRoot, baseCommit };
}

function writeRelFile(root: string, relPath: string, content: string): void {
  const full = path.join(root, relPath);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function passVerdict(note = "Looks good"): VerifierVerdict {
  return {
    pass: true,
    blockers: [],
    nonBlockingNotes: [note],
  };
}

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const ctrl = controllersToClose.pop()!;
    await ctrl.shutdown();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("TroopController end-to-end & fault-injection suite", () => {
  it("1. runs happy-path multi-wave DAG with blackboard visibility, verify commands, fresh verifier, diff & apply", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "4 independent tasks across 3 waves" },
      contractsMarkdown: "# Contracts\n- Export `User` from `src/types.ts`\n- Export `a()` and `b()` wired in `src/index.ts`\n",
      tasks: [
        {
          id: "t0",
          title: "Foundation types",
          description: "Create shared User type",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: ["src/types.ts exports User"],
        },
        {
          id: "t1",
          title: "Module A",
          description: "Implement module A",
          dependsOn: ["t0"],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exports a()"],
        },
        {
          id: "t2",
          title: "Module B",
          description: "Implement module B",
          dependsOn: ["t0"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["src/b.ts exports b()"],
        },
        {
          id: "t3",
          title: "Wire index",
          description: "Export a and b from index",
          dependsOn: ["t1", "t2"],
          ownedPaths: ["src/index.ts"],
          acceptanceCriteria: ["src/index.ts exports a and b"],
        },
      ],
      suggestedPerMergeVerifyCommands: ['node -e "process.exit(0)"'],
      suggestedFinalVerifyCommands: [
        'node -e "const fs=require(\'node:fs\'); if(!fs.existsSync(\'src/index.ts\')) process.exit(1)"',
      ],
      assumptions: ["Node 26"],
      risks: [],
    };

    const observedParallel = new Set<string>();
    let t2SawT1Provisional = false;
    let t3SawT1Committed = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: draft,
            usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.01 },
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({
            structuredOutput: passVerdict(),
            usage: { inputTokens: 80, outputTokens: 20, costUsd: 0.005 },
          });
          return;
        }

        // troop-worker: verify binding file & bridge
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        assert.ok(bridge, "in-process controller bridge should be registered");

        if (binding.taskId === "t0") {
          writeRelFile(req.cwd, "src/types.ts", "export interface User { id: string }\n");
          handle.complete({ usage: { inputTokens: 50, outputTokens: 20, costUsd: 0.01 } });
          return;
        }
        if (binding.taskId === "t1") {
          observedParallel.add("t1");
          await bridge.postBlackboard(binding.token, {
            kind: "interface_note",
            summary: "Module A returns 'A'",
            paths: ["src/a.ts"],
          });
          writeRelFile(req.cwd, "src/a.ts", "export const a = () => 'A';\n");
          // Slight async delay so t2 runs concurrently before t1 integrates
          setTimeout(() => {
            handle.complete({ usage: { inputTokens: 60, outputTokens: 25, costUsd: 0.01 } });
          }, 15);
          return;
        }
        if (binding.taskId === "t2") {
          observedParallel.add("t2");
          // t2's default read must NOT see t1's provisional entry while t1 is running
          const readRes = await bridge.readBlackboard(binding.token, {});
          if (readRes.entries.some((e) => e.taskId === "t1" && e.status === "provisional")) {
            t2SawT1Provisional = true;
          }
          writeRelFile(req.cwd, "src/b.ts", "export const b = () => 'B';\n");
          handle.complete({ usage: { inputTokens: 60, outputTokens: 25, costUsd: 0.01 } });
          return;
        }
        if (binding.taskId === "t3") {
          // By the time t3 starts, t1's entry MUST be committed and visible!
          const readRes = await bridge.readBlackboard(binding.token, {});
          t3SawT1Committed = readRes.entries.some(
            (e) => e.taskId === "t1" && e.status === "committed",
          );
          writeRelFile(
            req.cwd,
            "src/index.ts",
            "export { a } from './a.ts';\nexport { b } from './b.ts';\n",
          );
          handle.complete({ usage: { inputTokens: 70, outputTokens: 30, costUsd: 0.01 } });
        }
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Build modular feature",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);
    assert.equal(controller.getSnapshot().run.status, "contract_review");

    await controller.approveAndFreeze(scouted);
    const settled = await controller.waitUntilSettled();

    assert.equal(settled.status, "completed");
    assert.equal(t2SawT1Provisional, false);
    assert.equal(t3SawT1Committed, true);
    assert.deepEqual([...observedParallel].sort(), ["t1", "t2"]);
    assert.ok(settled.budget.spawnsUsed >= 9); // 1 scout + 4 workers + 4 verifiers
    assert.ok(settled.budget.estimatedCostUsd > 0);

    // Bridge unregistered after completion
    assert.equal(getRunBridge(controller.runId), undefined);

    // Diff shows integrated files while user checkout is untouched
    assert.equal(existsSync(path.join(repoRoot, "src", "index.ts")), false);
    const diffRes = await controller.diff();
    assert.match(diffRes.stat, /src\/index\.ts/);

    // Apply fast-forward onto user's main branch
    const applyRes = await controller.apply("ff");
    assert.equal(applyRes.ok, true);
    assert.equal(existsSync(path.join(repoRoot, "src", "index.ts")), true);

    await controller.clean({ deleteBranches: true });
    assert.equal(await wm.resolveRef(integrationRef(controller.runId)), null);

    // Regression (#21.1): openRun succeeds on cleaned terminal runs even after branches are deleted
    const reopened = await TroopController.openRun(controller.runId, {
      repoRoot,
      runner,
      worktreeManager: wm,
    });
    controllersToClose.push(reopened);
    assert.equal(reopened.getSnapshot().run.status, "completed");
  });

  it("2. handles scope_violation bounce with attempt-ref pinning and pre-restored in-scope edits on retry", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- Update src/a.ts only\n",
      tasks: [
        {
          id: "t1",
          title: "Edit A",
          description: "Create src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let workerAttemptSeen = 0;
    let attempt2HadPreRestoredInScope = false;
    let attempt2HadOutOfScopeStripped = false;
    let attempt2PromptMentionedRef = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        workerAttemptSeen++;
        if (workerAttemptSeen === 1) {
          // Write BOTH valid in-scope file and forbidden out-of-scope file
          writeRelFile(req.cwd, "src/a.ts", "export const a = 42;\n");
          writeRelFile(req.cwd, "src/other.ts", "export const other = 999;\n");
          handle.complete();
        } else {
          // On attempt 2, src/a.ts must already be pre-restored in working tree
          // and src/other.ts must be back to its original content!
          attempt2HadPreRestoredInScope =
            readFileSync(path.join(req.cwd, "src", "a.ts"), "utf8") ===
            "export const a = 42;\n";
          attempt2HadOutOfScopeStripped =
            readFileSync(path.join(req.cwd, "src", "other.ts"), "utf8") ===
            "export const other = 1;\n";
          attempt2PromptMentionedRef =
            req.task.includes("pre-restored") &&
            req.task.includes("attempts/t1/1");
          // Worker simply leaves the valid pre-restored edit in place and exits!
          handle.complete();
        }
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Scope test",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);
    const settled = await controller.waitUntilSettled();

    assert.equal(settled.status, "completed");
    assert.equal(workerAttemptSeen, 2);
    assert.equal(attempt2HadPreRestoredInScope, true);
    assert.equal(attempt2HadOutOfScopeStripped, true);
    assert.equal(attempt2PromptMentionedRef, true);

    const t1 = controller.store.getTask("t1")!;
    assert.equal(t1.attempts.length, 2);
    assert.equal(t1.attempts[0].outcome, "scope_violation");
    assert.equal(t1.attempts[1].outcome, "integrated");
    // Temp attempt ref pruned after integration
    assert.equal(await wm.resolveRef(attemptRef(controller.runId, "t1", 1)), null);
  });

  it("3. handles verify_cmd_failed & verifier_rejected bounces atop candidateCommitSha, plus skipPerMergeVerify & skipVerifier", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- src/a.ts must contain READY\n",
      tasks: [
        {
          id: "t1",
          title: "Checked task",
          description: "Must pass per-merge verify and verifier",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["Contains READY and FIXED"],
        },
        {
          id: "t2",
          title: "Mechanical task",
          description: "Skips per-merge verify and verifier",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["src/b.ts exists"],
          skipPerMergeVerify: true,
          skipVerifier: true,
        },
      ],
      // Per-merge verify requires src/a.ts to contain READY (fails on attempt 1; skipped on t2)
      suggestedPerMergeVerifyCommands: [
        `node -e "const s=require('node:fs').readFileSync('src/a.ts','utf8'); if(!s.includes('READY')) process.exit(1)"`,
      ],
      suggestedFinalVerifyCommands: [
        `node -e "const fs=require('node:fs'); if(!fs.existsSync('src/b.ts')) process.exit(1)"`,
      ],
      assumptions: [],
      risks: [],
    };

    let t1Runs = 0;
    let verifierRuns = 0;
    let attempt3SawPriorVerdict = false;
    let attempt2SawCandidateContent = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierRuns++;
          // t2 must NEVER invoke verifier!
          assert.match(req.nodeId, /^t1:verify:/);
          if (verifierRuns === 1) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "acceptance_criteria_unmet",
                    path: "src/a.ts",
                    description: "Missing FIXED marker",
                    requiredFix: "Add FIXED to src/a.ts",
                  },
                ],
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
          } else {
            handle.complete({ structuredOutput: passVerdict() });
          }
          return;
        }

        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1") {
          t1Runs++;
          if (t1Runs === 1) {
            writeRelFile(req.cwd, "src/a.ts", "export const a = 'DRAFT';\n");
          } else if (t1Runs === 2) {
            attempt2SawCandidateContent = readFileSync(
              path.join(req.cwd, "src", "a.ts"),
              "utf8",
            ).includes("DRAFT");
            writeRelFile(req.cwd, "src/a.ts", "export const a = 'READY';\n");
          } else {
            attempt3SawPriorVerdict = req.task.includes("Missing FIXED marker");
            writeRelFile(req.cwd, "src/a.ts", "export const a = 'READY_FIXED';\n");
          }
          handle.complete();
        } else {
          // t2 intentionally writes something that would fail if perMergeVerify ran on a broken check;
          // we also verify verifierRuns stays 2 (never called for t2).
          writeRelFile(req.cwd, "src/b.ts", "export const b = 1;\n");
          handle.complete();
        }
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Verify bounces test",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);
    const settled = await controller.waitUntilSettled();

    assert.equal(settled.status, "completed");
    assert.equal(t1Runs, 3);
    assert.equal(verifierRuns, 2);
    assert.equal(attempt2SawCandidateContent, true);
    assert.equal(attempt3SawPriorVerdict, true);

    const t1 = controller.store.getTask("t1")!;
    assert.deepEqual(
      t1.attempts.map((a) => a.outcome),
      ["verify_cmd_failed", "verifier_rejected", "integrated"],
    );
  });

  it("4. handles malformed verifier -> verifier_error pause, AND upstream_bug -> verifier_escalation -> addTask(--before) remediation without backpressure deadlock", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- t1 implements feature\n",
      tasks: [
        {
          id: "t1",
          title: "Feature",
          description: "Implement src/feature.ts",
          dependsOn: [],
          ownedPaths: ["src/feature.ts"],
          acceptanceCriteria: ["Works with upstream"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let verifierStep = 0;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierStep++;
          // Calls 1 & 2 (initial + 1 retry): out-of-scope blocker -> triggers verifier_error!
          if (verifierStep <= 2) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [
                  {
                    category: "correctness_bug",
                    path: "src/upstream.ts", // OUTSIDE t1.ownedPaths!
                    description: "Out of scope citation",
                    requiredFix: "Fix upstream",
                  },
                ],
                nonBlockingNotes: [],
              },
            });
            return;
          }
          // Call 3 (after resume): valid upstream_bug escalation -> triggers verifier_escalation!
          if (verifierStep === 3) {
            handle.complete({
              structuredOutput: {
                pass: false,
                blockers: [],
                escalation: {
                  kind: "upstream_bug",
                  summary: "src/other.ts has a bug blocking t1",
                  affectedPaths: ["src/other.ts"],
                },
                nonBlockingNotes: [],
              } satisfies VerifierVerdict,
            });
            return;
          }
          // Calls 4+ (t_fix and t1 re-verify): pass!
          handle.complete({ structuredOutput: passVerdict() });
          return;
        }

        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1") {
          writeRelFile(req.cwd, "src/feature.ts", "export const feature = true;\n");
        } else if (binding.taskId === "t_fix") {
          writeRelFile(req.cwd, "src/other.ts", "export const other = 2;\n");
        }
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Verifier escalation test",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { maxConcurrency: 1, maxQueuedForMerge: 1, maxVerifierRetries: 1 },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);

    // Phase A: Malformed verifier exhausts maxVerifierRetries -> verifier_error pause, 0 task retries burned
    const pause1 = await controller.waitUntilSettled();
    assert.equal(pause1.status, "paused");
    assert.equal(pause1.pauseReason, "verifier_error");
    const t1AfterError = controller.store.getTask("t1")!;
    assert.equal(t1AfterError.status, "queued_for_merge");
    assert.equal(countFailedAttempts(t1AfterError), 0);

    // Phase B: Resume -> verifier escalates upstream_bug -> verifier_escalation pause, still 0 task retries burned
    await controller.resume();
    const pause2 = await controller.waitUntilSettled();
    assert.equal(pause2.status, "paused");
    assert.equal(pause2.pauseReason, "verifier_escalation");
    assert.match(controller.getLastDiagnostic() ?? "", /src\/other\.ts/);
    assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
    assert.equal(countFailedAttempts(controller.store.getTask("t1")!), 0);

    // Phase C: Splice remediation task t_fix BEFORE held t1 (even with maxQueuedForMerge = 1!)
    const fixTask = await controller.addTask({
      id: "t_fix",
      title: "Fix upstream bug",
      description: "Fix src/other.ts",
      ownedPaths: ["src/other.ts"],
      beforeTaskId: "t1",
      acceptanceCriteria: ["src/other.ts updated"],
    });
    assert.equal(fixTask.status, "ready");
    assert.ok(controller.store.getTask("t1")!.dependsOn.includes("t_fix"));

    await controller.resume();
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t_fix")!.status, "integrated");
    assert.equal(controller.store.getTask("t1")!.status, "integrated");
  });

  it("5. handles partial-DAG failure (continue_independent + blocked + retryTask) and budget/spawn ceilings + resume raise", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- Independent branches\n",
      tasks: [
        {
          id: "t1",
          title: "Failing branch root",
          description: "Fails initially",
          dependsOn: [],
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["t1 created"],
          skipVerifier: true,
        },
        {
          id: "t2",
          title: "Dependent of t1",
          description: "Blocked while t1 is failed",
          dependsOn: ["t1"],
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["t2 created"],
          skipVerifier: true,
        },
        {
          id: "t3",
          title: "Independent branch",
          description: "Integrates despite t1 failing",
          dependsOn: [],
          ownedPaths: ["src/t3.ts"],
          acceptanceCriteria: ["t3 created"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let t1FailFirst = true;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: draft,
            usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.02 },
          });
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1" && t1FailFirst) {
          t1FailFirst = false;
          handle.fail("simulated failure", {
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0.04,
          });
          return;
        }
        writeRelFile(req.cwd, `src/${binding.taskId}.ts`, `export const x = '${binding.taskId}';\n`);
        handle.complete({
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.04 },
        });
      },
    });

    // Set maxBudgetUsd = 0.20 (enough for initial wave) and maxRetriesPerTask = 0
    const { controller, draft: scouted } = await TroopController.startScout(
      "Partial failure & ceiling test",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          maxRetriesPerTask: 0,
          onTaskFailure: "continue_independent",
          maxBudgetUsd: 0.10, // scout (0.02) + t1 (0.04) + t3 (0.04) = 0.10 -> hits ceiling on retry!
          maxTotalSpawns: 3,  // scout (1) + t1 (2) + t3 (3) -> also at spawn ceiling!
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);

    const paused1 = await controller.waitUntilSettled();
    assert.equal(paused1.status, "paused");
    assert.equal(paused1.pauseReason, "task_failed");
    assert.equal(controller.store.getTask("t1")!.status, "failed");
    assert.equal(controller.store.getTask("t2")!.status, "blocked");
    assert.equal(controller.store.getTask("t3")!.status, "integrated");

    // Manual retryTask("t1") resets budget & unblocks t2 (blocked -> pending)
    await controller.retryTask("t1");
    assert.equal(controller.store.getTask("t1")!.status, "ready");
    assert.equal(controller.store.getTask("t2")!.status, "pending");

    // Resume hits spawn_ceiling immediately (spawnsUsed === 3 === maxTotalSpawns)
    await controller.resume();
    const pausedCeiling = await controller.waitUntilSettled();
    assert.equal(pausedCeiling.status, "paused");
    assert.equal(pausedCeiling.pauseReason, "spawn_ceiling");

    // Plain resume without raising ceiling must throw actionable error
    await assert.rejects(() => controller.resume(), /Spawn ceiling still reached/);

    // Raising only maxTotalSpawns still hits budget_exceeded ($0.10 >= $0.10)
    await controller.resume({ maxTotalSpawns: 10 });
    const pausedBudget = await controller.waitUntilSettled();
    assert.equal(pausedBudget.status, "paused");
    assert.equal(pausedBudget.pauseReason, "budget_exceeded");
    await assert.rejects(() => controller.resume(), /Budget ceiling still reached/);

    // Raising maxBudgetUsd allows t1 & t2 to finish cleanly
    await controller.resume({ maxBudgetUsd: 1.0 });
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t1")!.status, "integrated");
    assert.equal(controller.store.getTask("t2")!.status, "integrated");
  });

  it("6. reconciles crashes & /reload: interrupted worker, pre-CAS verifying rollback, and post-CAS split-brain completion", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- Crash recovery tests\n",
      tasks: [
        {
          id: "t1",
          title: "Interrupted worker",
          description: "Will be interrupted on reload",
          dependsOn: [],
          ownedPaths: ["src/t1.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
        {
          id: "t2",
          title: "Pre-CAS verifying crash",
          description: "Crashes before CAS",
          dependsOn: [],
          ownedPaths: ["src/t2.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
        {
          id: "t3",
          title: "Post-CAS split-brain crash",
          description: "CAS succeeded before SQLite commit",
          dependsOn: [],
          ownedPaths: ["src/t3.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
        {
          id: "t4",
          title: "Dependent of t3",
          description: "Should unlock after split-brain recovery",
          dependsOn: ["t3"],
          ownedPaths: ["src/t4.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    // First runner: never completes workers so we can simulate mid-flight crash cleanly
    const runner1 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
        }
        // Leave workers hanging as "running"
      },
    });

    const { controller: c1, draft: scouted } = await TroopController.startScout(
      "Recovery test",
      { repoRoot, runner: runner1, worktreeManager: wm, config: { maxConcurrency: 1 } },
    );
    await c1.approveAndFreeze(scouted);
    const runId = c1.runId;
    const baseSha = c1.getSnapshot().run.baseCommit;

    // 1. t1 is currently running with dirty uncommitted edit + provisional blackboard entry
    const t1Wt = wm.workerWorktreePath(runId, "t1");
    writeRelFile(t1Wt, "src/t1.ts", "export const partial = true;\n");
    c1.store.postBlackboardEntry({
      taskId: "t1",
      attempt: 1,
      kind: "discovery",
      summary: "Provisional note from interrupted t1",
    });

    // 2. Simulate t2 stuck in `verifying` pre-CAS (candidateCommitSha NOT in integration)
    c1.store.updateTask("t2", {
      status: "verifying",
      leaseHeld: true,
      attemptBaseSha: baseSha,
      candidateCommitSha: null,
    });
    const verifyWt = wm.verifyWorktreePath(runId);
    writeRelFile(verifyWt, "stale-build.tmp", "junk");

    // 3. Simulate t3 stuck in `verifying` post-CAS (CAS already advanced integrationRef!)
    const t3Wt = await wm.ensureWorkerWorktree(runId, "t3", baseSha);
    writeRelFile(t3Wt, "src/t3.ts", "export const t3 = true;\n");
    git(t3Wt, ["add", "src/t3.ts"]);
    git(t3Wt, ["commit", "-m", "t3 work"]);
    const t3Head = git(t3Wt, ["rev-parse", "HEAD"]);
    const cand = await wm.createCandidateCommit({
      runId,
      taskId: "t3",
      workerHeadSha: t3Head,
      expectedIntegrationSha: baseSha,
      ownedPaths: ["src/t3.ts"],
      protectedPaths: c1.getSnapshot().run.config.protectedPaths,
      config: c1.getSnapshot().run.config,
      baseCommit: baseSha,
    });
    assert.equal(cand.status, "ok");
    const cas = await wm.advanceIntegrationRefCas(runId, cand.candidateCommitSha, baseSha);
    assert.equal(cas.ok, true);

    c1.store.postBlackboardEntry({
      taskId: "t3",
      attempt: 1,
      kind: "decision",
      summary: "t3 provisional note that must commit on split-brain recovery",
    });
    c1.store.updateTask("t3", {
      status: "verifying",
      leaseHeld: true,
      attemptBaseSha: baseSha,
      activeContractVersion: 1,
      candidateCommitSha: cand.candidateCommitSha,
    });

    // Simulate sudden controller shutdown (reload)
    await c1.shutdown();

    // Open with fresh runner (unknown previous runs -> t1 is dead/interrupted)
    const runner2 = new FakeRunnerAdapter();
    const c2 = await TroopController.openRun(runId, {
      repoRoot,
      runner: runner2,
      worktreeManager: wm,
    });
    controllersToClose.push(c2);

    const snap = c2.getSnapshot();
    assert.equal(snap.run.status, "paused");
    assert.equal(snap.run.pauseReason, "recovered");
    assert.equal(snap.run.expectedIntegrationSha, cand.candidateCommitSha);

    // t1 recovered as interrupted (0 failed attempts, 1 interrupted, rolled back cleanly, provisional discarded)
    const t1 = c2.store.getTask("t1")!;
    assert.equal(t1.status, "ready");
    assert.equal(t1.leaseHeld, true);
    assert.equal(countFailedAttempts(t1), 0);
    assert.equal(countInterruptedAttempts(t1), 1);
    assert.equal(existsSync(path.join(t1Wt, "src", "t1.ts")), false);

    // t2 rolled back from verifying to queued_for_merge with 0 failed attempts & clean verifyWt
    const t2 = c2.store.getTask("t2")!;
    assert.equal(t2.status, "queued_for_merge");
    assert.equal(t2.candidateCommitSha, undefined);
    assert.equal(countFailedAttempts(t2), 0);
    assert.equal(existsSync(path.join(verifyWt, "stale-build.tmp")), false);

    // t3 completed split-brain Step 5 integration, committed its blackboard note, unlocked t4, pruned worktree!
    const t3 = c2.store.getTask("t3")!;
    assert.equal(t3.status, "integrated");
    assert.equal(t3.leaseHeld, false);
    assert.equal(existsSync(t3Wt), false);
    assert.equal(c2.store.getTask("t4")!.status, "ready");

    const bb = c2.store.readBlackboard({ includeProvisional: true });
    assert.equal(bb.some((e) => e.taskId === "t1"), false); // discarded
    assert.equal(
      bb.some((e) => e.taskId === "t3" && e.status === "committed"),
      true,
    );
  });

  it("7. handles final_verify_failed -> diagnose() -> applyDiagnosis() -> resume() -> completed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const initialDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- Create src/app.ts\n",
      tasks: [
        {
          id: "t1",
          title: "App",
          description: "Create src/app.ts",
          dependsOn: [],
          ownedPaths: ["src/app.ts"],
          acceptanceCriteria: ["src/app.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      // Final verify requires src/fix.ts (which t1 didn't create)
      suggestedFinalVerifyCommands: [
        `node -e "const fs=require('node:fs'); if(!fs.existsSync('src/fix.ts')) { console.error('MISSING src/fix.ts'); process.exit(1); }"`,
      ],
      assumptions: [],
      risks: [],
    };

    const diagDraft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "remediation" },
      contractsMarkdown: "# Contracts\n- Remediation\n",
      tasks: [
        {
          id: "t_diag_1",
          title: "Add missing fix.ts",
          description: "Create src/fix.ts to satisfy final verify",
          dependsOn: [],
          ownedPaths: ["src/fix.ts"],
          acceptanceCriteria: ["src/fix.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let scoutCalls = 0;
    let diagPromptHadFailureOutput = false;
    let diagScoutSawIntegratedAppTs = false;

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          scoutCalls++;
          if (scoutCalls === 1) {
            handle.complete({ structuredOutput: initialDraft });
          } else {
            diagPromptHadFailureOutput = req.task.includes("MISSING src/fix.ts");
            diagScoutSawIntegratedAppTs = existsSync(
              path.join(req.cwd, "src", "app.ts"),
            );
            handle.complete({ structuredOutput: diagDraft });
          }
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1") {
          writeRelFile(req.cwd, "src/app.ts", "export const app = 1;\n");
        } else if (binding.taskId === "t_diag_1") {
          writeRelFile(req.cwd, "src/fix.ts", "export const fix = true;\n");
        }
        handle.complete();
      },
    });

    const { controller, draft } = await TroopController.startScout(
      "Final verify diagnosis test",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(draft);

    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "final_verify_failed");
    assert.match(controller.getLastDiagnostic() ?? "", /MISSING src\/fix\.ts/);

    const remediation = await controller.diagnose();
    assert.equal(diagPromptHadFailureOutput, true);
    assert.equal(diagScoutSawIntegratedAppTs, true);
    assert.equal(remediation.tasks[0].id, "t_diag_1");

    const inserted = await controller.applyDiagnosis(remediation);
    assert.equal(inserted.length, 1);
    assert.equal(inserted[0].status, "ready");

    await controller.resume();
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.store.getTask("t_diag_1")!.status, "integrated");
  });

  it("8. regressions (#21): diff on Step-3 failed task, pause(--stop-active) stops verifier without retry, merge-lane error recovery, and auto-splice applyDiagnosis on verifier_escalation", async () => {
    // Part A: diff(taskId) shows non-empty diff on Step-3 verify_cmd_failed task
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- t1\n",
        tasks: [
          {
            id: "t1",
            title: "Fails Step 3",
            description: "Write broken file",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: ["node -e \"process.exit(1)\""],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const broken = true;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout("Diff regression", {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { maxRetriesPerTask: 0 },
      });
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);
      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "task_failed");

      const taskDiff = await controller.diff("t1");
      assert.match(taskDiff.patch, /export const broken = true;/);
    }

    // Part B: pause({ stopActive: true }) stops active verifier immediately without retrying
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- t1\n",
        tasks: [
          {
            id: "t1",
            title: "Paused during verifier",
            description: "Write file",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      let verifierSpawns = 0;
      let resolveVerifierStarted!: () => void;
      const verifierStarted = new Promise<void>((r) => {
        resolveVerifierStarted = r;
      });

      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          if (req.agent === "troop-verifier") {
            verifierSpawns++;
            resolveVerifierStarted();
            // Leave verifier running until pause({ stopActive: true }) stops it!
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout("Pause verifier test", {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: { maxVerifierRetries: 2 },
      });
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);
      await verifierStarted;

      await controller.pause({ stopActive: true });
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "paused");
      assert.equal(settled.pauseReason, "user");
      assert.equal(verifierSpawns, 1, "verifier must not retry after stopActive pause");
      assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
    }

    // Part C: applyDiagnosis() without explicit beforeTaskId auto-splices on verifier_escalation
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- t1\n",
        tasks: [
          {
            id: "t1",
            title: "Escalated task",
            description: "Write feature",
            dependsOn: [],
            ownedPaths: ["src/feature.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      const diagDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "fix upstream" },
        contractsMarkdown: "# Contracts\n- fix\n",
        tasks: [
          {
            id: "t_auto_fix",
            title: "Auto-spliced fix",
            description: "Fix src/other.ts",
            dependsOn: [],
            ownedPaths: ["src/other.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      let scoutCalls = 0;
      let verifierCalls = 0;
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            scoutCalls++;
            handle.complete({ structuredOutput: scoutCalls === 1 ? draft : diagDraft });
            return;
          }
          if (req.agent === "troop-verifier") {
            verifierCalls++;
            if (verifierCalls === 1) {
              handle.complete({
                structuredOutput: {
                  pass: false,
                  blockers: [],
                  escalation: { kind: "upstream_bug", summary: "Fix src/other.ts" },
                  nonBlockingNotes: [],
                } satisfies VerifierVerdict,
              });
            } else {
              handle.complete({ structuredOutput: passVerdict() });
            }
            return;
          }
          const binding = readWorkerBinding(req.cwd);
          writeRelFile(
            req.cwd,
            binding.taskId === "t1" ? "src/feature.ts" : "src/other.ts",
            `export const ok = '${binding.taskId}';\n`,
          );
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout("Auto-splice diagnosis", {
        repoRoot,
        runner,
        worktreeManager: wm,
      });
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.pauseReason, "verifier_escalation");

      const diag = await controller.diagnose();
      // Call applyDiagnosis WITHOUT explicit beforeTaskId!
      await controller.applyDiagnosis(diag);
      assert.ok(controller.store.getTask("t1")!.dependsOn.includes("t_auto_fix"));

      await controller.resume();
      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
      assert.equal(controller.store.getTask("t_auto_fix")!.status, "integrated");
      assert.equal(controller.store.getTask("t1")!.status, "integrated");
    }

    // Part D: unexpected merge-lane error is caught cleanly without hanging waitUntilSettled()
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- t1\n",
        tasks: [
          {
            id: "t1",
            title: "Triggers verify-wt setup failure",
            description: "Write file",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: ["node -e \"process.exit(0)\""],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };
      // Fail worktreeSetupCommand ONLY inside verify worktree to simulate unexpected Step 3 exception
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout("Merge lane error test", {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          worktreeSetupCommand:
            "node -e \"if (process.cwd().endsWith('/verify')) process.exit(1)\"",
        },
      });
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "verifier_error");
      assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
      assert.match(controller.getLastDiagnostic() ?? "", /worktreeSetupCommand failed/);
    }
  });

  it("9. persists retryContext and lastEscalatedTaskId across /reload restarts", async () => {
    // Part A: verify_cmd_failed retry context survives controller shutdown + openRun + resume
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- Export val = 42 in src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["val is 42"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [
          `node -e "const fs = require('node:fs'); if (!fs.readFileSync('src/a.ts','utf8').includes('42')) { console.error('UNIQUE_RELOAD_VERIFY_ERR'); process.exit(7); }"`,
        ],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      let attemptCount = 0;
      const runner1 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          attemptCount++;
          writeRelFile(req.cwd, "src/a.ts", "export const val = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout("Persist retry context", {
        repoRoot,
        runner: runner1,
        worktreeManager: wm,
        config: { maxRetriesPerTask: 0 }, // Exhaust retries after 1st fail so run parks paused
      });
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "task_failed");
      assert.equal(attemptCount, 1);

      const runId = controller.runId;
      await controller.shutdown();

      // Reopen in a fresh controller instance (simulating /reload)
      let retryPrompt = "";
      const runner2 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          retryPrompt = req.task;
          writeRelFile(req.cwd, "src/a.ts", "export const val = 42;\n");
          handle.complete();
        },
      });

      const reloaded = await TroopController.openRun(runId, {
        repoRoot,
        runner: runner2,
        worktreeManager: wm,
      });
      controllersToClose.push(reloaded);

      await reloaded.retryTask("t1");
      await reloaded.resume();
      const done = await reloaded.waitUntilSettled();
      assert.equal(
        done.status,
        "completed",
        `Part A expected completed, got status=${done.status} pauseReason=${done.pauseReason ?? "none"} diagnostic=${JSON.stringify(reloaded.getLastDiagnostic())} tasks=${JSON.stringify(reloaded.store.listTasks().map((t) => ({ id: t.id, status: t.status, attempts: t.attempts.map((a) => ({ attempt: a.attempt, outcome: a.outcome, summary: a.summary })) })))}`,
      );
      assert.match(retryPrompt, /exit code 7/);
      assert.match(retryPrompt, /UNIQUE_RELOAD_VERIFY_ERR/);
    }

    // Part B: lastEscalatedTaskId survives /reload even when another task is also queued_for_merge
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- t1 & t2\n",
        tasks: [
          {
            id: "t1",
            title: "Task 1",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "t2",
            title: "Task 2",
            description: "Write src/b.ts",
            dependsOn: [],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["ok"],
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      const diagDraft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "remediation" },
        contractsMarkdown: "# Contracts\n- fix\n",
        tasks: [
          {
            id: "t_fix_reloaded",
            title: "Fix upstream",
            description: "Fix src/other.ts",
            dependsOn: [],
            ownedPaths: ["src/other.ts"],
            acceptanceCriteria: ["fixed"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        assumptions: [],
        risks: [],
      };

      const runner1 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          if (req.agent === "troop-worker") {
            if (req.nodeId.startsWith("t1:")) {
              writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
            } else {
              writeRelFile(req.cwd, "src/b.ts", "export const b = 2;\n");
            }
            handle.complete();
            return;
          }
          // Escalate whichever task hits verifier (t1 is first, so simulate t2 escalating by passing t1? No: keep both queued!)
          // Force t2 to escalate by verifying t1 passes? Better: verify t2 is the one escalated while t1 is also queued.
          if (req.nodeId.startsWith("t1:")) {
            handle.complete({ structuredOutput: passVerdict("t1 ok") });
            return;
          }
          handle.complete({
            structuredOutput: {
              pass: false,
              blockers: [],
              escalation: {
                kind: "upstream_bug",
                summary: "Upstream bug blocks t2",
                affectedPaths: ["src/other.ts"],
              },
              nonBlockingNotes: [],
            } satisfies VerifierVerdict,
          });
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout("Persist escalation target", {
        repoRoot,
        runner: runner1,
        worktreeManager: wm,
      });
      controllersToClose.push(controller);
      await controller.approveAndFreeze(scouted);

      const paused = await controller.waitUntilSettled();
      assert.equal(paused.status, "paused");
      assert.equal(paused.pauseReason, "verifier_escalation");
      assert.equal(controller.store.getLastEscalatedTaskId(), "t2");

      // Also put a synthetic earlier queued_for_merge task in store? t1 is integrated;
      // add an unrelated queued_for_merge task before t2 isn't needed if we verify getLastEscalatedTaskId() survives reload
      // and applyDiagnosis splices before t2 directly.
      const runId = controller.runId;
      await controller.shutdown();

      const runner2 = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: diagDraft });
            return;
          }
          if (req.agent === "troop-worker") {
            writeRelFile(req.cwd, "src/other.ts", "export const other = 2;\n");
            handle.complete();
            return;
          }
          handle.complete({ structuredOutput: passVerdict("t2 passes after fix") });
        },
      });

      const reloaded = await TroopController.openRun(runId, {
        repoRoot,
        runner: runner2,
        worktreeManager: wm,
      });
      controllersToClose.push(reloaded);
      assert.equal(reloaded.store.getLastEscalatedTaskId(), "t2");

      const diag = await reloaded.diagnose();
      await reloaded.applyDiagnosis(diag);
      assert.ok(reloaded.store.getTask("t2")!.dependsOn.includes("t_fix_reloaded"));
      assert.equal(reloaded.store.getLastEscalatedTaskId(), undefined);

      await reloaded.resume();
      const done = await reloaded.waitUntilSettled();
      assert.equal(
        done.status,
        "completed",
        `Part B expected completed, got status=${done.status} pauseReason=${done.pauseReason ?? "none"} diagnostic=${JSON.stringify(reloaded.getLastDiagnostic())} tasks=${JSON.stringify(reloaded.store.listTasks().map((t) => ({ id: t.id, status: t.status, dependsOn: t.dependsOn, attempts: t.attempts.map((a) => ({ attempt: a.attempt, outcome: a.outcome, summary: a.summary })) })))} recentEvents=${JSON.stringify(reloaded.store.readEvents().slice(-15))}`,
      );
      assert.equal(reloaded.store.getTask("t1")!.status, "integrated");
      assert.equal(reloaded.store.getTask("t_fix_reloaded")!.status, "integrated");
      assert.equal(reloaded.store.getTask("t2")!.status, "integrated");
      assert.equal(
        reloaded.store.getTask("t2")!.attempts.length,
        1,
        "t2 should integrate cleanly on attempt 1 after remediation without spurious rebase_conflict retries",
      );
      assert.equal(
        runner2.getRequestsForAgent("troop-worker").length,
        1,
        "only t_fix_reloaded should spawn a worker after reload",
      );
    }
  });

  it("10. enforces stallTimeoutMs watchdog: resets on progress and alerts + audits on inactivity", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- t1\n",
      tasks: [
        {
          id: "t1",
          title: "Slow worker",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const alerts: Array<{ message: string; level: string }> = [];
    let workerHandle: import("../src/runner/fake.ts").FakeRunHandle | undefined;
    let workerCwd = "";

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        workerHandle = handle;
        workerCwd = req.cwd;
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout("Stall watchdog test", {
      repoRoot,
      runner,
      worktreeManager: wm,
      config: { stallTimeoutMs: 250 },
      onAlert: (message, level) => {
        alerts.push({ message, level });
      },
    });
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);

    // Keep worker alive with progress ticks every 60ms across >1 stallTimeoutMs (300ms > 250ms) -> must NOT alert yet.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 60));
      workerHandle!.emitProgress({ output: `step ${i}` });
    }
    assert.equal(
      alerts.filter((a) => a.message.includes("Stall detected")).length,
      0,
    );

    // Now stop sending progress and wait past stallTimeoutMs (250ms) -> must alert once & record audit event.
    const stallWaitStart = Date.now();
    while (alerts.filter((a) => a.message.includes("Stall detected")).length === 0) {
      if (Date.now() - stallWaitStart > 3000) {
        throw new Error("Timed out waiting for stall alert");
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    const stallAlerts = alerts.filter((a) => a.message.includes("Stall detected"));
    assert.equal(stallAlerts.length, 1);
    assert.equal(stallAlerts[0].level, "warning");
    assert.match(stallAlerts[0].message, /task "t1"/);
    assert.match(stallAlerts[0].message, /\/troop pause --stop-active/);

    const events = controller.store.readEvents();
    const stallEvents = events.filter((e) => e.type === "stall_detected");
    assert.equal(stallEvents.length, 1);
    assert.equal(stallEvents[0].taskId, "t1");
    assert.equal(stallEvents[0].role, "troop-worker");

    // Completing the worker clears the watchdog and finishes cleanly.
    writeRelFile(workerCwd, "src/a.ts", "export const a = 1;\n");
    workerHandle!.complete();

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
  });

  it("11. skips unignored Scout-suggested preserveVerifyCachePaths with warning while keeping valid ignored paths", async () => {
    // Part A: mix of valid (.gitignore-matched) and invalid (unignored) Scout suggestions.
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      writeRelFile(repoRoot, ".gitignore", ".turbo/\n");
      git(repoRoot, ["add", ".gitignore"]);
      git(repoRoot, ["commit", "-m", "ignore .turbo"]);
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        suggestedPreserveVerifyCachePaths: [".turbo", "android/.gradle"],
        assumptions: [],
        risks: [],
      };

      const alerts: Array<{ message: string; level: string }> = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Filter scout cache paths",
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          onAlert: (message, level) => {
            alerts.push({ message, level });
          },
        },
      );
      controllersToClose.push(controller);

      const frozen = await controller.approveAndFreeze(scouted);
      assert.deepEqual(frozen.config.preserveVerifyCachePaths, [".turbo"]);
      assert.deepEqual(
        controller.store.getRun()?.config.preserveVerifyCachePaths,
        [".turbo"],
      );

      const warnings = alerts.filter((a) => a.level === "warning");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0].message, /android\/\.gradle/);
      assert.match(warnings[0].message, /\.gitignore/);
      assert.match(warnings[0].message, /\.turbo/);

      const skipEvents = controller.store
        .readEvents()
        .filter(
          (e) =>
            e.type === "recovery_action" &&
            e.action === "skipped_suggested_verify_cache_paths",
        );
      assert.equal(skipEvents.length, 1);
      assert.equal(skipEvents[0].type, "recovery_action");
      if (skipEvents[0].type === "recovery_action") {
        assert.match(skipEvents[0].details ?? "", /android\/\.gradle/);
      }

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
    }

    // Part B: all Scout-suggested paths are unignored -> preserveVerifyCachePaths omitted (undefined).
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

      const draft: ScoutDraft = {
        swarmRecommendation: { recommended: true, rationale: "test" },
        contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
        tasks: [
          {
            id: "t1",
            title: "Write A",
            description: "Write src/a.ts",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["src/a.ts exists"],
            skipVerifier: true,
          },
        ],
        suggestedPerMergeVerifyCommands: [],
        suggestedFinalVerifyCommands: [],
        suggestedPreserveVerifyCachePaths: ["android/.gradle"],
        assumptions: [],
        risks: [],
      };

      const alerts: Array<{ message: string; level: string }> = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: draft });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Drop all unignored scout cache paths",
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          onAlert: (message, level) => {
            alerts.push({ message, level });
          },
        },
      );
      controllersToClose.push(controller);

      const frozen = await controller.approveAndFreeze(scouted);
      assert.equal(frozen.config.preserveVerifyCachePaths, undefined);
      assert.equal("preserveVerifyCachePaths" in frozen.config, false);
      assert.equal(
        controller.store.getRun()?.config.preserveVerifyCachePaths,
        undefined,
      );

      const warnings = alerts.filter((a) => a.level === "warning");
      assert.equal(warnings.length, 1);
      assert.match(warnings[0].message, /android\/\.gradle/);
      assert.match(warnings[0].message, /\.gitignore/);

      const done = await controller.waitUntilSettled();
      assert.equal(done.status, "completed");
    }
  });

  it("12. throws on explicitly configured unignored preserveVerifyCachePaths (run.config and overrides)", async () => {
    const makeDraft = (): ScoutDraft => ({
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    });

    // Subcase A: configured via run.config
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: makeDraft() });
          }
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Explicit run.config cache path",
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: { preserveVerifyCachePaths: ["android/.gradle"] },
        },
      );
      controllersToClose.push(controller);

      await assert.rejects(
        () => controller.approveAndFreeze(scouted),
        /android\/\.gradle.*not ignored by Git.*\.gitignore/i,
      );
      assert.equal(controller.getSnapshot().run.status, "contract_review");
    }

    // Subcase B: configured via approveAndFreeze overrides
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: makeDraft() });
          }
        },
      });

      const { controller, draft: scouted } = await TroopController.startScout(
        "Explicit override cache path",
        {
          repoRoot,
          runner,
          worktreeManager: wm,
        },
      );
      controllersToClose.push(controller);

      await assert.rejects(
        () =>
          controller.approveAndFreeze(scouted, {
            preserveVerifyCachePaths: ["android/.gradle"],
          }),
        /android\/\.gradle.*not ignored by Git.*\.gitignore/i,
      );
      assert.equal(controller.getSnapshot().run.status, "contract_review");
    }
  });

  it("13. populates getSnapshot().draftTaskCount in contract_review and omits it after freeze", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "2 tasks" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts and src/b.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
        {
          id: "t2",
          title: "Write B",
          description: "Write src/b.ts",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["src/b.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        const rel = binding.taskId === "t1" ? "src/a.ts" : "src/b.ts";
        writeRelFile(req.cwd, rel, `export const ${binding.taskId} = 1;\n`);
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Draft task count snapshot test",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);

    const reviewSnap = controller.getSnapshot();
    assert.equal(reviewSnap.run.status, "contract_review");
    assert.equal(reviewSnap.tasks.length, 0);
    assert.equal(reviewSnap.draftTaskCount, 2);

    // Reopening in contract_review also populates draftTaskCount from persisted draft.
    const reopened = await TroopController.openRun(controller.runId, {
      repoRoot,
      runner,
      worktreeManager: wm,
    });
    controllersToClose.push(reopened);
    assert.equal(reopened.getSnapshot().draftTaskCount, 2);
    await reopened.shutdown();

    await controller.approveAndFreeze(scouted);
    const frozenSnap = controller.getSnapshot();
    assert.equal(frozenSnap.tasks.length, 2);
    assert.equal(frozenSnap.draftTaskCount, undefined);
    assert.equal("draftTaskCount" in frozenSnap, false);

    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
    assert.equal(controller.getSnapshot().draftTaskCount, undefined);
  });

  it("14. pause(--stop-active) aborts an in-flight Step 3 verify command without misclassifying verify_cmd_failed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const markerPath = path.join(repoRoot, ".verify-started-marker");
    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "verify abort regression" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [
        `touch '${markerPath}' && exec sleep 30`,
      ],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Abort in-flight Step 3 verify command",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);

    await controller.approveAndFreeze(scouted);

    // Wait until Step 3 verify command is actually running
    const deadline = Date.now() + 10_000;
    while (!existsSync(markerPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(
      existsSync(markerPath),
      true,
      "Expected Step 3 verify command to start",
    );

    await controller.pause({ stopActive: true, reason: "user" });

    // Wait for merge lane to finish rolling back the aborted Step 3 command
    const settled = await controller.waitUntilSettled();
    assert.equal(settled.status, "paused");
    assert.equal(settled.pauseReason, "user");
    const task = controller.store.getTask("t1")!;
    assert.equal(task.status, "queued_for_merge");
    assert.equal(
      task.attempts.some((a) => a.outcome === "verify_cmd_failed"),
      false,
      "Aborted Step 3 verify command must not be misclassified as verify_cmd_failed",
    );
    assert.equal(countFailedAttempts(task), 0);
  });

  it("15. pause(--stop-active) during verifying_final transitions cleanly to paused and can resume to completion", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const markerPath = path.join(repoRoot, ".final-verify-started");
    const allowPath = path.join(repoRoot, ".final-verify-allow");
    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "verifying_final abort regression" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [
        `if [ -f '${allowPath}' ]; then exit 0; fi; touch '${markerPath}' && exec sleep 30`,
      ],
      assumptions: [],
      risks: [],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Abort in-flight verifying_final",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);

    await controller.approveAndFreeze(scouted);

    const deadline = Date.now() + 10_000;
    while (!existsSync(markerPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(markerPath), true, "Expected verifying_final command to start");
    assert.equal(controller.getSnapshot().run.status, "verifying_final");

    await controller.pause({ stopActive: true, reason: "user" });
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "user");
    assert.equal(controller.getLastDiagnostic(), undefined);

    // Resuming should re-run verifying_final and complete cleanly.
    writeFileSync(allowPath, "ok\n", "utf8");
    await controller.resume();
    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
  });

  it("16. pause(--stop-active) aborting worktreeSetupCommand during verifying_final does not misclassify final_verify_failed", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const setupMarkerPath = path.join(repoRoot, ".setup-cmd-started");
    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "setup abort regression" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: ["echo ok"],
      assumptions: [],
      risks: [],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Abort worktreeSetupCommand during verifying_final",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          worktreeSetupCommand: `touch '${setupMarkerPath}' && exec sleep 30`,
        },
      },
    );
    controllersToClose.push(controller);

    await controller.approveAndFreeze(scouted);

    const deadline = Date.now() + 10_000;
    while (!existsSync(setupMarkerPath) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(existsSync(setupMarkerPath), true, "Expected worktreeSetupCommand to start");

    await controller.pause({ stopActive: true, reason: "user" });
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "user");
    assert.equal(controller.getLastDiagnostic(), undefined);
  });

  it("17. Step 5 CAS integration aborts cleanly instead of advancing integration ref when paused mid-verifier", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "Step 5 CAS abort guard" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: false,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let verifierRunId: string | undefined;
    let verifierHandle: { complete: (res?: { structuredOutput?: unknown }) => void } | undefined;
    let resolveVerifierSpawned!: () => void;
    const verifierSpawned = new Promise<void>((r) => {
      resolveVerifierSpawned = r;
    });

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        if (req.agent === "troop-worker") {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete();
          return;
        }
        if (req.agent === "troop-verifier") {
          verifierRunId = handle.runId;
          verifierHandle = handle;
          resolveVerifierSpawned();
        }
      },
    });

    // Simulate the race where verifier completes with { pass: true } right as
    // pause({ stopActive: true }) aborts verifySignal and calls runner.stop().
    const origStop = runner.stop.bind(runner);
    runner.stop = async (runId: string) => {
      if (runId === verifierRunId && verifierHandle) {
        verifierHandle.complete({ structuredOutput: passVerdict("LGTM") });
        return;
      }
      await origStop(runId);
    };

    const { controller, draft: scouted } = await TroopController.startScout(
      "Step 5 abort race guard",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);

    const baseIntegrationSha = controller.getSnapshot().run.expectedIntegrationSha;
    await controller.approveAndFreeze(scouted);
    await verifierSpawned;

    await controller.pause({ stopActive: true, reason: "user" });
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "user");
    assert.equal(paused.expectedIntegrationSha, baseIntegrationSha);
    assert.equal(
      await wm.resolveRef(integrationRef(paused.id)),
      baseIntegrationSha,
      "Integration ref must not advance after pause(--stop-active)",
    );
    assert.equal(controller.store.getTask("t1")!.status, "queued_for_merge");
  });

  it("18. reconcileRunOnOpen records probe-discovered activeRunId on interrupted attempt", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "recovery activeRunId regression" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Write A",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    let workerStarted!: () => void;
    const workerStartedPromise = new Promise<void>((r) => {
      workerStarted = r;
    });

    const runner1 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        workerStarted();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Recovery probe activeRunId",
      { repoRoot, runner: runner1, worktreeManager: wm },
    );
    const runId = controller.runId;
    await controller.approveAndFreeze(scouted);
    await workerStartedPromise;

    // Simulate crash after persisting pendingSpawnRequestId but before activeRunId.
    const pendingReqId = "req-probe-failed-99";
    controller.store.updateTask("t1", {
      activeRunId: null,
      pendingSpawnRequestId: pendingReqId,
    });
    await controller.shutdown();

    const runner2 = new FakeRunnerAdapter();
    runner2.setRunState("discovered-run-99", {
      requestId: pendingReqId,
      state: "failed",
    });

    const reopened = await TroopController.openRun(runId, {
      repoRoot,
      runner: runner2,
      worktreeManager: wm,
    });
    controllersToClose.push(reopened);

    const task = reopened.store.getTask("t1")!;
    assert.equal(task.attempts.length, 1);
    assert.equal(task.attempts[0]!.outcome, "interrupted");
    assert.equal(task.attempts[0]!.runId, "discovered-run-99");
  });

  it("19. pre-flight blocks contract freeze on polyglot dependency trap and succeeds once worktreeSetupCommand is supplied", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    writeRelFile(repoRoot, ".gitignore", "sync-server/node_modules/\n");
    writeRelFile(
      repoRoot,
      "sync-server/package.json",
      JSON.stringify({ name: "sync-server", version: "1.0.0" }),
    );
    writeRelFile(
      repoRoot,
      "sync-server/package-lock.json",
      JSON.stringify({ name: "sync-server", lockfileVersion: 3 }),
    );
    writeRelFile(repoRoot, "sync-server/src/index.ts", "export const v = 1;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add sync-server"]);
    // Untracked existing sync-server/node_modules in repoRoot
    writeRelFile(
      repoRoot,
      "sync-server/node_modules/pkg/index.js",
      "module.exports = 1;\n",
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "polyglot preflight" },
      contractsMarkdown: "# Contracts\n- Update sync-server\n",
      tasks: [
        {
          id: "t1",
          title: "Update sync-server",
          description: "Edit sync-server package and source",
          dependsOn: [],
          ownedPaths: ["sync-server/**"],
          acceptanceCriteria: ["sync-server updated"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        writeRelFile(req.cwd, "sync-server/src/index.ts", "export const v = 2;\n");
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Polyglot pre-flight check",
      { repoRoot, runner, worktreeManager: wm },
    );
    controllersToClose.push(controller);

    // 1. Without worktreeSetupCommand, approveAndFreeze rejects BEFORE freezing
    await assert.rejects(
      () => controller.approveAndFreeze(scouted),
      /Cannot freeze contract:.*worktreeSetupCommand.*sync-server\/package.*\/troop review.*\/troop abort.*\/troop plan/i,
    );
    assert.equal(controller.getSnapshot().run.status, "contract_review");
    assert.equal(controller.store.listTasks().length, 0);

    // 2. Also rejects when worktreeNodeModulesMode is 'setup_command' without worktreeSetupCommand
    const safeDraft: ScoutDraft = {
      ...scouted,
      tasks: [
        {
          ...scouted.tasks[0]!,
          ownedPaths: ["sync-server/src/**"],
        },
      ],
    };
    await assert.rejects(
      () =>
        controller.approveAndFreeze(safeDraft, {
          worktreeNodeModulesMode: "setup_command",
        }),
      /Cannot freeze contract:.*setup_command.*worktreeSetupCommand/i,
    );
    assert.equal(controller.getSnapshot().run.status, "contract_review");

    // 3. Providing worktreeSetupCommand (via override or suggestedWorktreeSetupCommand) freezes & completes
    const frozen = await controller.approveAndFreeze({
      ...scouted,
      suggestedWorktreeSetupCommand:
        "mkdir -p sync-server/node_modules/pkg && echo ok > sync-server/node_modules/pkg/index.js",
    });
    assert.equal(frozen.status, "running");
    const done = await controller.waitUntilSettled();
    assert.equal(done.status, "completed");
  });

  it("20. pauses cleanly with setup_required instead of throwing repeated tick errors when provisioning blocks at runtime", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    writeRelFile(repoRoot, ".gitignore", "sync-server/node_modules/\n");
    writeRelFile(
      repoRoot,
      "sync-server/package.json",
      JSON.stringify({ name: "sync-server", version: "1.0.0" }),
    );
    writeRelFile(
      repoRoot,
      "sync-server/package-lock.json",
      JSON.stringify({ name: "sync-server", lockfileVersion: 3 }),
    );
    writeRelFile(repoRoot, "sync-server/src/a.ts", "export const a = 1;\n");
    writeRelFile(repoRoot, "sync-server/src/b.ts", "export const b = 1;\n");
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add sync-server"]);
    writeRelFile(
      repoRoot,
      "sync-server/node_modules/pkg/index.js",
      "module.exports = 1;\n",
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "runtime setup_required" },
      contractsMarkdown: "# Contracts\n- Update sync-server/src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Safe source edit",
          description: "Edit sync-server/src/a.ts",
          dependsOn: [],
          ownedPaths: ["sync-server/src/a.ts"],
          acceptanceCriteria: ["sync-server/src/a.ts updated"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const alerts2: Array<{ message: string; level: "info" | "warning" | "error" }> =
      [];
    const spawned2: string[] = [];
    let holdT1!: () => void;
    let t1Started!: () => void;
    let t1HasStarted = false;
    const t1StartedP = new Promise<void>((r) => {
      t1Started = r;
    });
    const t1ReleaseP = new Promise<void>((r) => {
      holdT1 = r;
    });

    const runner2 = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        spawned2.push(binding.taskId);
        if (binding.taskId === "t1") {
          t1HasStarted = true;
          t1Started();
          void t1ReleaseP.then(() => {
            writeRelFile(req.cwd, "sync-server/src/a.ts", "export const a = 3;\n");
            handle.complete();
          });
          return;
        }
        if (binding.taskId === "t2") {
          writeRelFile(
            req.cwd,
            "sync-server/package-lock.json",
            JSON.stringify({ name: "sync-server", lockfileVersion: 3, updated: true }),
          );
          handle.complete();
          return;
        }
        if (binding.taskId === "t3") {
          writeRelFile(req.cwd, "sync-server/src/b.ts", "export const b = 2;\n");
          handle.complete();
          return;
        }
        handle.complete();
      },
    });

    const { controller: c2, draft: scouted2 } = await TroopController.startScout(
      "Runtime blocked provisioning",
      {
        repoRoot,
        runner: runner2,
        worktreeManager: wm,
        // Use symlink mode so t1 (no manifest trap) provisions on both macOS APFS and Linux ext4 (no CoW),
        // while t2 (owns sync-server/package-lock.json) still hits hasManifestTrap -> setup_required.
        config: { maxConcurrency: 2, worktreeNodeModulesMode: "symlink" },
        onAlert: (message, level) => {
          alerts2.push({ message, level });
        },
      },
    );
    controllersToClose.push(c2);

    await c2.approveAndFreeze(scouted2);
    await Promise.race([
      t1StartedP,
      c2.waitUntilSettled().then((run) => {
        if (!t1HasStarted) {
          throw new Error(
            `Expected t1 to start before run settled (status=${run.status}, pauseReason=${run.pauseReason ?? "none"})`,
          );
        }
      }),
    ]);
    await c2.pause({ reason: "user" });
    holdT1();
    const pausedUser = await c2.waitUntilSettled();
    assert.equal(pausedUser.status, "paused");
    assert.equal(c2.store.getTask("t1")?.status, "queued_for_merge");

    // Add t2 (owns sync-server/package-lock.json -> blocked at runtime) and t3 (disjoint safe task)
    await c2.addTask({
      id: "t2",
      title: "Lockfile task",
      description: "Updates sync-server/package-lock.json",
      ownedPaths: ["sync-server/package-lock.json"],
      acceptanceCriteria: ["lockfile updated"],
      skipVerifier: true,
    });
    await c2.addTask({
      id: "t3",
      title: "Sibling task",
      description: "Should not dispatch after t2 triggers setup_required",
      ownedPaths: ["sync-server/src/b.ts"],
      acceptanceCriteria: ["b updated"],
      skipVerifier: true,
    });

    const spawnsBeforeResume = c2.getSnapshot().run.budget.spawnsUsed;
    await c2.resume();
    const pausedSetup = await c2.waitUntilSettled();

    assert.equal(pausedSetup.status, "paused");
    assert.equal(pausedSetup.pauseReason, "setup_required");
    assert.equal(c2.store.getTask("t2")?.status, "ready");
    assert.equal(c2.store.getTask("t3")?.status, "ready");
    assert.equal(c2.getSnapshot().run.budget.spawnsUsed, spawnsBeforeResume);
    assert.deepEqual(spawned2, ["t1"]);

    // Must NOT emit Controller tick error
    assert.equal(
      alerts2.some((a) => /Controller tick error/i.test(a.message)),
      false,
    );
    const setupAlerts = alerts2.filter(
      (a) =>
        a.level === "warning" &&
        a.message.includes('Task "t2"') &&
        a.message.includes("/troop resume --worktree-setup"),
    );
    assert.equal(setupAlerts.length, 1);

    // Diagnostic and audit event are recorded cleanly
    assert.match(
      c2.getLastDiagnostic() ?? "",
      /Task "t2".*\/troop resume --worktree-setup/,
    );
    const events = c2.store.readEvents();
    const setupAudit = events.find(
      (e) =>
        e.type === "error" &&
        e.scope === "worktree_setup" &&
        e.taskId === "t2",
    );
    assert.ok(setupAudit, "Expected worktree_setup error audit event");

    // Regression: t1 integrated during drain, advancing expectedIntegrationSha
    // beyond the SHA0 where t2's unleased worktree was created before blocking.
    // Resuming with worktreeSetupCommand must align t2's worktree to the new
    // integration tip instead of failing with worker_error (history_rewritten).
    assert.equal(c2.store.getTask("t1")?.status, "integrated");
    assert.notEqual(pausedSetup.expectedIntegrationSha, pausedSetup.baseCommit);

    c2.store.updateRun({
      config: {
        ...pausedSetup.config,
        worktreeSetupCommand:
          "mkdir -p sync-server/node_modules/pkg && echo ok > sync-server/node_modules/pkg/index.js",
      },
    });
    await c2.resume();
    const completed = await c2.waitUntilSettled();
    assert.equal(completed.status, "completed");
    const t2Done = c2.store.getTask("t2")!;
    assert.equal(t2Done.status, "integrated");
    assert.equal(t2Done.attempts.length, 1);
    assert.equal(t2Done.attempts[0]!.outcome, "integrated");
    assert.equal(c2.store.getTask("t3")?.status, "integrated");
  });

  it("21. deduplicates contract_blocker alerts, truncates at word boundary, and preserves full diagnostic", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "blocker alert dedup" },
      contractsMarkdown: "# Contracts\n- Implement src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Implement A",
          description: "Create src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const longBlockerSummary = [
      "Frozen contracts.md specifies `AuthPayload.token` as string, but the existing shared schema in src/other.ts requires a structured TokenEnvelope with kid, alg, and expiresAt fields.",
      "Line two adds detailed context about downstream verification compatibility and why implementing inside ownedPaths without an amendment would break every existing caller in the repository.",
    ].join("\n\n");
    assert.ok(longBlockerSummary.length > 260);

    const alerts: Array<{ message: string; level: "info" | "warning" | "error" }> =
      [];

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        await bridge.postBlackboard(binding.token, {
          kind: "contract_blocker",
          summary: longBlockerSummary,
          paths: ["src/a.ts"],
        });
        handle.complete({ output: "stopped on contract_blocker" });
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Contract blocker alert dedup test",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        onAlert: (message, level) => {
          alerts.push({ message, level });
        },
      },
    );
    controllersToClose.push(controller);

    await controller.approveAndFreeze(scouted);
    const paused = await controller.waitUntilSettled();

    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");

    // Exactly ONE warning alert for contract_blocker (no duplicate "reported contract_blocker" alert)
    const blockerAlerts = alerts.filter((a) =>
      a.message.includes("contract_blocker"),
    );
    assert.equal(blockerAlerts.length, 1);
    const alertMsg = blockerAlerts[0]!.message;
    assert.equal(alertMsg.includes("\n"), false, "Alert should collapse newlines");
    assert.match(alertMsg, /… \(use \/troop inspect t1 for full details\)$/);
    assert.doesNotMatch(alertMsg, /reported contract_blocker/);
    // Verify the word before the ellipsis is a complete word from the original summary
    const previewMatch = alertMsg.match(
      /posted contract_blocker: (.+)… \(use \/troop inspect t1 for full details\)$/,
    );
    assert.ok(previewMatch, "Expected truncated preview with ellipsis");
    const previewText = previewMatch[1]!;
    const collapsedFull = longBlockerSummary.replace(/\s+/g, " ").trim();
    assert.ok(collapsedFull.startsWith(previewText));
    assert.equal(
      collapsedFull[previewText.length],
      " ",
      "Truncation must land cleanly on a word boundary",
    );

    // Full untruncated summary is still preserved in lastDiagnostic and blackboard
    assert.ok(
      (controller.getLastDiagnostic() ?? "").includes(longBlockerSummary),
    );
    const pendingBlockers = controller.store.listPendingContractBlockers();
    assert.equal(pendingBlockers.length, 1);
    assert.equal(pendingBlockers[0]!.summary, longBlockerSummary);
  });

  it("22. omits toolBudget on scout/verifier delegations by default and passes configured budgets when set", async () => {
    const makeSimpleDraft = (): ScoutDraft => ({
      swarmRecommendation: { recommended: true, rationale: "single task test" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Create a.ts",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    });

    // Case A: Default (unlimited) -> toolBudget key must be completely omitted
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const captured: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          captured.push(req);
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: makeSimpleDraft() });
            return;
          }
          if (req.agent === "troop-verifier") {
            handle.complete({
              structuredOutput: { pass: true, blockers: [], nonBlockingNotes: [] },
            });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete({});
        },
      });

      const { controller, draft } = await TroopController.startScout(
        "Unlimited budgets test",
        { repoRoot, runner, worktreeManager: wm },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");

      const scoutReq = captured.find((r) => r.agent === "troop-scout");
      const verifierReq = captured.find((r) => r.agent === "troop-verifier");
      assert.ok(scoutReq);
      assert.ok(verifierReq);
      assert.equal("toolBudget" in scoutReq, false);
      assert.equal("toolBudget" in verifierReq, false);
    }

    // Case B: Configured budgets (soft+hard for scout, hard-only for verifier)
    {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const captured: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          captured.push(req);
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: makeSimpleDraft() });
            return;
          }
          if (req.agent === "troop-verifier") {
            handle.complete({
              structuredOutput: { pass: true, blockers: [], nonBlockingNotes: [] },
            });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 2;\n");
          handle.complete({});
        },
      });

      const { controller, draft } = await TroopController.startScout(
        "Configured budgets test",
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            scoutToolBudget: { soft: 25, hard: 40 },
            verifierToolBudget: { hard: 15 },
          },
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");

      const scoutReq = captured.find((r) => r.agent === "troop-scout");
      const verifierReq = captured.find((r) => r.agent === "troop-verifier");
      assert.deepEqual(scoutReq?.toolBudget, {
        soft: 25,
        hard: 40,
        block: ["read", "grep", "find", "ls"],
      });
      assert.deepEqual(verifierReq?.toolBudget, {
        hard: 15,
        block: ["read", "grep", "find", "ls"],
      });
      assert.equal("soft" in verifierReq!.toolBudget!, false);
    }
  });

  it("supports unlimited maxTotalSpawns by default and clearing spawn/budget ceilings to unlimited on resume", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "test" },
      contractsMarkdown: "# Contracts\n- Ceiling clear resume test\n",
      tasks: [
        {
          id: "t1",
          title: "Task 1",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts written"],
          skipPerMergeVerify: true,
          skipVerifier: true,
        },
        {
          id: "t2",
          title: "Task 2",
          description: "Write src/b.ts",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["src/b.ts written"],
          skipPerMergeVerify: true,
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: draft,
            usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
          });
          return;
        }
        if (req.nodeId.startsWith("t1:")) {
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete({
            usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
          });
          return;
        }
        writeRelFile(req.cwd, "src/b.ts", "export const b = 2;\n");
        handle.complete({
          usage: { inputTokens: 100, outputTokens: 50, costUsd: 0.05 },
        });
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Resume clear caps to unlimited",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        config: {
          maxTotalSpawns: 2, // scout (1) + t1 (2) -> hits spawn_ceiling before t2
          maxBudgetUsd: 0.10, // scout (0.05) + t1 (0.05) -> hits budget_exceeded before t2
        },
      },
    );
    controllersToClose.push(controller);
    await controller.approveAndFreeze(scouted);

    // 1. Pauses on spawn_ceiling before t2
    const pausedSpawn = await controller.waitUntilSettled();
    assert.equal(pausedSpawn.status, "paused");
    assert.equal(pausedSpawn.pauseReason, "spawn_ceiling");
    assert.equal(controller.store.getTask("t1")!.status, "integrated");

    // Validation rejects bad resume caps
    await assert.rejects(
      () => controller.resume({ maxTotalSpawns: 0 }),
      /positive integer or none\/unlimited/,
    );
    await assert.rejects(
      () => controller.resume({ maxTotalSpawns: 1.5 }),
      /positive integer or none\/unlimited/,
    );
    await assert.rejects(
      () => controller.resume({ maxBudgetUsd: 0 }),
      /positive number or none\/unlimited/,
    );
    await assert.rejects(
      () => controller.resume(),
      /Spawn ceiling still reached.*none\/unlimited/,
    );

    // 2. Clearing maxTotalSpawns to unlimited (null) unblocks spawn_ceiling -> hits budget_exceeded
    const afterClearSpawns = await controller.resume({ maxTotalSpawns: null });
    assert.equal("maxTotalSpawns" in afterClearSpawns.config, false);
    assert.equal(afterClearSpawns.config.maxTotalSpawns, undefined);
    const pausedBudget = await controller.waitUntilSettled();
    assert.equal(pausedBudget.status, "paused");
    assert.equal(pausedBudget.pauseReason, "budget_exceeded");
    await assert.rejects(
      () => controller.resume(),
      /Budget ceiling still reached.*none\/unlimited/,
    );

    // 3. Clearing maxBudgetUsd to unlimited (null) unblocks budget_exceeded and finishes run
    const afterClearBudget = await controller.resume({ maxBudgetUsd: null });
    assert.equal("maxBudgetUsd" in afterClearBudget.config, false);
    assert.equal(afterClearBudget.config.maxBudgetUsd, undefined);
    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
    assert.equal(completed.budget.spawnsUsed, 3);
    assert.equal(controller.store.getTask("t2")!.status, "integrated");

    // 4. checkCeilingsLocked never triggers spawn_ceiling or budget_exceeded when caps are unlimited
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        budget: { ...completed.budget, spawnsUsed: 1000, estimatedCostUsd: 999 },
      }),
      null,
    );
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        config: { ...completed.config, maxTotalSpawns: 100 },
        budget: { ...completed.budget, spawnsUsed: 100 },
      }),
      "spawn_ceiling",
    );
    assert.equal(
      checkCeilingsLocked({
        ...completed,
        config: { ...completed.config, maxBudgetUsd: 5 },
        budget: { ...completed.budget, estimatedCostUsd: 5 },
      }),
      "budget_exceeded",
    );
  });

  it("omits timeoutMs on scout/worker/verifier SpawnRequests by default and forwards subagentTimeoutMs in both delegation and rpc_detached modes", async () => {
    const makeSimpleDraft = (): ScoutDraft => ({
      swarmRecommendation: { recommended: true, rationale: "timeout forwarding test" },
      contractsMarkdown: "# Contracts\n- Create src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Create a.ts",
          description: "Write src/a.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["src/a.ts exists"],
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    });

    const runScenario = async (opts: {
      workerExecutionMode: "delegation" | "rpc_detached";
      subagentTimeoutMs?: number;
    }): Promise<SpawnRequest[]> => {
      const { repoRoot, cacheRoot } = initTempGitRepo();
      const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
      const captured: SpawnRequest[] = [];
      const runner = new FakeRunnerAdapter({
        onSpawn: (req, handle) => {
          captured.push(req);
          if (req.agent === "troop-scout") {
            handle.complete({ structuredOutput: makeSimpleDraft() });
            return;
          }
          if (req.agent === "troop-verifier") {
            handle.complete({
              structuredOutput: { pass: true, blockers: [], nonBlockingNotes: [] },
            });
            return;
          }
          writeRelFile(req.cwd, "src/a.ts", "export const a = 1;\n");
          handle.complete({});
        },
      });

      const { controller, draft } = await TroopController.startScout(
        `Timeout forwarding (${opts.workerExecutionMode})`,
        {
          repoRoot,
          runner,
          worktreeManager: wm,
          config: {
            workerExecutionMode: opts.workerExecutionMode,
            ...(opts.subagentTimeoutMs !== undefined
              ? { subagentTimeoutMs: opts.subagentTimeoutMs }
              : {}),
          },
        },
      );
      controllersToClose.push(controller);
      await controller.approveAndFreeze(draft);
      const settled = await controller.waitUntilSettled();
      assert.equal(settled.status, "completed");
      return captured;
    };

    // 1. Default (unlimited) in delegation mode: timeoutMs omitted on SpawnRequest (runner applies MAX_SUBAGENT_TIMEOUT_MS)
    const defaultDeleg = await runScenario({ workerExecutionMode: "delegation" });
    assert.equal(defaultDeleg.length, 3);
    for (const req of defaultDeleg) {
      assert.equal("timeoutMs" in req, false);
      assert.equal(req.timeoutMs, undefined);
    }

    // 2. Configured subagentTimeoutMs in delegation mode: forwarded to scout, worker, and verifier
    const customDeleg = await runScenario({
      workerExecutionMode: "delegation",
      subagentTimeoutMs: 600_000,
    });
    assert.equal(customDeleg.length, 3);
    for (const req of customDeleg) {
      assert.equal(req.timeoutMs, 600_000);
    }

    // 3. Default (unlimited) and configured subagentTimeoutMs in rpc_detached mode
    const defaultRpc = await runScenario({ workerExecutionMode: "rpc_detached" });
    assert.equal(defaultRpc.length, 3);
    for (const req of defaultRpc) {
      assert.equal("timeoutMs" in req, false);
    }
    const customRpc = await runScenario({
      workerExecutionMode: "rpc_detached",
      subagentTimeoutMs: 420_000,
    });
    assert.equal(customRpc.length, 3);
    for (const req of customRpc) {
      assert.equal(req.timeoutMs, 420_000);
    }
  });
});
