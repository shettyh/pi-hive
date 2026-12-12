import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import {
  formatAuditLogs,
  formatFooterStatus,
  formatPauseReasonMessage,
  formatStatusReport,
  formatTaskInspection,
  formatWidgetLines,
  parseTroopCommand,
} from "../src/cli-format.ts";
import { TroopController } from "../src/controller.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import type { ScoutDraft } from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";

const tempDirs: string[] = [];
const controllersToClose: TroopController[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    GIT_TERMINAL_PROMPT: "0",
  };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: cleanGitEnv(),
  }).trim();
}

function writeRelFile(root: string, relPath: string, content: string): void {
  const abs = path.join(root, relPath);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf8");
}

function initTempGitRepo(): { repoRoot: string; cacheRoot: string } {
  const repoRoot = makeTempDir("pi-troop-xfeat-repo-");
  const cacheRoot = makeTempDir("pi-troop-xfeat-cache-");
  git(repoRoot, ["init", "-b", "main"]);
  git(repoRoot, ["config", "user.email", "test@example.com"]);
  git(repoRoot, ["config", "user.name", "Test"]);
  writeRelFile(repoRoot, "README.md", "# test\n");
  git(repoRoot, ["add", "."]);
  git(repoRoot, ["commit", "-m", "init"]);
  return { repoRoot, cacheRoot };
}

afterEach(async () => {
  while (controllersToClose.length > 0) {
    const c = controllersToClose.pop()!;
    await c.shutdown().catch(() => {});
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe("Cross-feature integration: dep-traps + observability", () => {
  it("1. runtime setup_required trap -> observability status/widget/footer/logs -> parsed /troop resume --worktree-setup -> clean completion", async () => {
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
    git(repoRoot, ["add", "."]);
    git(repoRoot, ["commit", "-m", "add sync-server"]);
    writeRelFile(
      repoRoot,
      "sync-server/node_modules/pkg/index.js",
      "module.exports = 1;\n",
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "xfeat setup_required" },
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

    const alerts: Array<{ message: string; level: string }> = [];
    let holdT1!: () => void;
    let t1Started!: () => void;
    let t1HasStarted = false;
    const t1StartedP = new Promise<void>((r) => {
      t1Started = r;
    });
    const t1ReleaseP = new Promise<void>((r) => {
      holdT1 = r;
    });

    const runner = new FakeRunnerAdapter({
      onSpawn: (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        const binding = readWorkerBinding(req.cwd);
        if (binding.taskId === "t1") {
          t1HasStarted = true;
          t1Started();
          void t1ReleaseP.then(() => {
            writeRelFile(req.cwd, "sync-server/src/a.ts", "export const a = 2;\n");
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
        handle.complete();
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Cross-feature setup_required recovery",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        // Use symlink mode so t1 (no manifest trap) provisions on both macOS APFS and Linux ext4 (no CoW),
        // while t2 (owns sync-server/package-lock.json) still hits hasManifestTrap -> setup_required.
        config: { maxConcurrency: 2, worktreeNodeModulesMode: "symlink" },
        onAlert: (message, level) => alerts.push({ message, level }),
      },
    );
    controllersToClose.push(controller);

    await controller.approveAndFreeze(scouted);
    await Promise.race([
      t1StartedP,
      controller.waitUntilSettled().then((run) => {
        if (!t1HasStarted) {
          throw new Error(
            `Expected t1 to start before run settled (status=${run.status}, pauseReason=${run.pauseReason ?? "none"})`,
          );
        }
      }),
    ]);
    await controller.pause({ reason: "user" });
    holdT1();
    const pausedUser = await controller.waitUntilSettled();
    assert.equal(pausedUser.status, "paused");

    // Add a task owning sync-server/package-lock.json so runtime provisioning blocks
    await controller.addTask({
      id: "t2",
      title: "Update lockfile",
      description: "Updates sync-server/package-lock.json",
      ownedPaths: ["sync-server/package-lock.json"],
      acceptanceCriteria: ["lockfile updated"],
      skipVerifier: true,
    });

    await controller.resume();
    const pausedSetup = await controller.waitUntilSettled();
    assert.equal(pausedSetup.status, "paused");
    assert.equal(pausedSetup.pauseReason, "setup_required");
    assert.equal(
      alerts.some((a) => /Controller tick error/i.test(a.message)),
      false,
    );

    // Observability views render the dep-traps setup_required pause + full recovery command
    const snap = controller.getSnapshot();
    const pauseMsg = formatPauseReasonMessage(snap.run.pauseReason);
    assert.match(pauseMsg, /paused \(setup_required\)/);
    assert.match(pauseMsg, /\/troop resume --worktree-setup/);

    assert.equal(formatFooterStatus(snap), "troop: paused (setup_required)");

    const widgetText = formatWidgetLines(snap).join("\n");
    assert.match(widgetText, /diag:/);
    assert.match(widgetText, /\/troop inspect <taskId> or \/troop logs/);

    const statusReport = formatStatusReport(snap);
    assert.match(statusReport, /Diagnostic:/);
    assert.match(statusReport, /\/troop resume --worktree-setup "<cmd>"/);

    const logsText = formatAuditLogs(controller.getRecentAuditEvents(20));
    assert.match(logsText, /worktree_setup/);
    assert.match(logsText, /\/troop resume --worktree-setup "<cmd>"/);

    // Recover via parsed /troop resume --worktree-setup "<cmd>"
    const setupCmd =
      "mkdir -p sync-server/node_modules/pkg && echo ok > sync-server/node_modules/pkg/index.js";
    const parsedResume = parseTroopCommand(
      `resume --worktree-setup "${setupCmd}"`,
    );
    assert.equal(parsedResume.kind, "resume");
    assert.equal(parsedResume.worktreeSetupCommand, setupCmd);

    await controller.resume({
      worktreeSetupCommand: parsedResume.worktreeSetupCommand,
    });
    assert.equal(controller.getSnapshot().lastDiagnostic, undefined);

    const completed = await controller.waitUntilSettled();
    assert.equal(completed.status, "completed");
    assert.equal(controller.store.getTask("t1")?.status, "integrated");
    const t2Done = controller.store.getTask("t2")!;
    assert.equal(t2Done.status, "integrated");
    assert.equal(t2Done.attempts.length, 1);
    assert.equal(formatFooterStatus(controller.getSnapshot()), "troop: completed 2/2");
  });

  it("2. deduplicated truncated contract_blocker alert -> full untruncated blocker via /troop inspect and /troop logs", async () => {
    const { repoRoot, cacheRoot } = initTempGitRepo();
    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const draft: ScoutDraft = {
      swarmRecommendation: { recommended: true, rationale: "xfeat contract_blocker" },
      contractsMarkdown: "# Contracts\n- Implement src/a.ts\n",
      tasks: [
        {
          id: "t1",
          title: "Implement auth envelope",
          description: "Create src/a.ts, src/b.ts, src/c.ts",
          dependsOn: [],
          ownedPaths: ["src/a.ts", "src/b.ts", "src/c.ts"],
          acceptanceCriteria: ["src/a.ts matches contract"],
          skipVerifier: true,
        },
      ],
      suggestedPerMergeVerifyCommands: [],
      suggestedFinalVerifyCommands: [],
      assumptions: [],
      risks: [],
    };

    const fullBlockerText = [
      "Frozen contracts.md specifies `AuthPayload.token` as a flat string, but the existing shared schema in src/shared.ts requires a structured TokenEnvelope with kid, alg, and expiresAt.",
      "Implementing against the flat string would break downstream callers across the repository. FULL_END_OF_BLOCKER_SENTINEL",
    ].join("\n\n");
    assert.ok(fullBlockerText.length > 260);

    const alerts: Array<{ message: string; level: string }> = [];
    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({ structuredOutput: draft });
          return;
        }
        handle.emitProgress({
          toolName: "edit",
          currentAction: "edit src/a.ts",
        });
        const binding = readWorkerBinding(req.cwd);
        const bridge = getRunBridge(binding.runId)!;
        await bridge.postBlackboard(binding.token, {
          kind: "contract_blocker",
          summary: fullBlockerText,
          paths: ["src/a.ts"],
        });
        handle.complete({ output: "stopped on contract_blocker" });
      },
    });

    const { controller, draft: scouted } = await TroopController.startScout(
      "Cross-feature contract_blocker inspection",
      {
        repoRoot,
        runner,
        worktreeManager: wm,
        onAlert: (message, level) => alerts.push({ message, level }),
      },
    );
    controllersToClose.push(controller);

    await controller.approveAndFreeze(scouted);
    const paused = await controller.waitUntilSettled();
    assert.equal(paused.status, "paused");
    assert.equal(paused.pauseReason, "contract_amendment");

    // 1. dep-traps emits exactly one deduplicated, word-boundary-truncated alert pointing to /troop inspect t1
    const blockerAlerts = alerts.filter((a) =>
      a.message.includes("contract_blocker"),
    );
    assert.equal(blockerAlerts.length, 1);
    assert.match(
      blockerAlerts[0]!.message,
      /… \(use \/troop inspect t1 for full details\)$/,
    );
    assert.equal(
      blockerAlerts[0]!.message.includes("FULL_END_OF_BLOCKER_SENTINEL"),
      false,
    );

    // 2. Compact /troop status hides >2 ownedPaths and points operator to /troop inspect
    const statusReport = formatStatusReport(controller.getSnapshot());
    assert.match(statusReport, /\(\+1 more\)/);
    assert.match(statusReport, /\/troop inspect <taskId>/);

    // 3. Parsed /troop inspect t1 reveals ALL ownedPaths AND the full untruncated blocker text
    const parsedInspect = parseTroopCommand("inspect t1");
    assert.equal(parsedInspect.kind, "inspect");
    assert.equal(parsedInspect.taskId, "t1");

    const inspection = controller.inspectTask(parsedInspect.taskId);
    const inspectText = formatTaskInspection(inspection);
    assert.match(inspectText, /src\/a\.ts/);
    assert.match(inspectText, /src\/b\.ts/);
    assert.match(inspectText, /src\/c\.ts/);
    assert.ok(
      inspectText.includes("FULL_END_OF_BLOCKER_SENTINEL"),
      "Expected /troop inspect to show full untruncated contract_blocker text",
    );

    // 4. /troop logs renders cleanly for the paused run
    const logsText = formatAuditLogs(controller.getRecentAuditEvents(20));
    assert.match(logsText, /Recent audit logs/);
    assert.match(logsText, /contract_blocker|run_paused/);
  });
});
