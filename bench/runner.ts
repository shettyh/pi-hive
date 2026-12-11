import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readWorkerBinding } from "../src/bridge.ts";
import { TroopController } from "../src/controller.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { TroopStore, getRunDir, listRuns } from "../src/store.ts";
import type { RunConfig, VerifierVerdict } from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";
import type {
  DogfoodScenario,
  GradeCommandOutput,
  GradeResult,
  MaterializedScenarioRepo,
  ReferenceSmokeResult,
  SwarmRunMetrics,
} from "./types.ts";

const execFileAsync = promisify(execFile);

const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const CMD_MAX_OUTPUT_BYTES = 128 * 1024;

function buildCleanGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_PREFIX;
  for (const key of Object.keys(env)) {
    if (key.startsWith("NODE_TEST_")) {
      delete env[key];
    }
  }
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

function sanitizeNestedTestCommands(commands: readonly string[]): string[] {
  const nodeTestVars = Object.keys(process.env).filter((k) =>
    k.startsWith("NODE_TEST_"),
  );
  if (nodeTestVars.length === 0) {
    return [...commands];
  }
  const unsetPrefix = `unset ${nodeTestVars.join(" ")}; `;
  return commands.map((cmd) => `${unsetPrefix}${cmd}`);
}

function safeResolveInside(root: string, relPath: string): string {
  if (!relPath || path.isAbsolute(relPath)) {
    throw new Error(`Expected relative path inside repo, got "${relPath}"`);
  }
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(resolvedRoot, relPath);
  if (
    resolvedTarget === resolvedRoot ||
    !resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)
  ) {
    throw new Error(`Path "${relPath}" escapes root "${resolvedRoot}"`);
  }
  return resolvedTarget;
}

async function gitExec(
  cwd: string,
  args: readonly string[],
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: GIT_MAX_BUFFER,
    env: buildCleanGitEnv(),
  });
  return { stdout, stderr };
}

async function exportCommitToDir(
  repoRoot: string,
  commitSha: string,
  destDir: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const gitProc = spawn("git", ["archive", "--format=tar", commitSha], {
      cwd: repoRoot,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCleanGitEnv(),
    });
    const tarProc = spawn("tar", ["-xf", "-", "-C", destDir], {
      cwd: destDir,
      stdio: ["pipe", "ignore", "pipe"],
      env: buildCleanGitEnv(),
    });

    let gitStderr = "";
    let tarStderr = "";
    let settled = false;
    let gitExit: number | null = null;
    let tarExit: number | null = null;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      gitProc.kill("SIGTERM");
      tarProc.kill("SIGTERM");
      reject(err);
    };

    const maybeFinish = () => {
      if (settled || gitExit === null || tarExit === null) return;
      if (gitExit !== 0) {
        settled = true;
        reject(
          new Error(
            `git archive failed for ${commitSha} (exit ${gitExit}): ${gitStderr.trim() || "unknown error"}`,
          ),
        );
        return;
      }
      if (tarExit !== 0) {
        settled = true;
        reject(
          new Error(
            `tar extract failed for ${commitSha} (exit ${tarExit}): ${tarStderr.trim() || "unknown error"}`,
          ),
        );
        return;
      }
      settled = true;
      resolve();
    };

    gitProc.stderr.on("data", (chunk: Buffer) => {
      gitStderr += chunk.toString("utf8");
    });
    tarProc.stderr.on("data", (chunk: Buffer) => {
      tarStderr += chunk.toString("utf8");
    });

    gitProc.on("error", fail);
    tarProc.on("error", fail);
    tarProc.stdin.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") {
        fail(err);
      }
    });

    gitProc.stdout.pipe(tarProc.stdin);

    gitProc.on("close", (code) => {
      gitExit = code ?? 1;
      maybeFinish();
    });
    tarProc.on("close", (code) => {
      tarExit = code ?? 1;
      maybeFinish();
    });
  });
}

async function runShellCommand(
  cwd: string,
  command: string,
): Promise<GradeCommandOutput> {
  const startMs = Date.now();
  return await new Promise<GradeCommandOutput>((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCleanGitEnv(),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdoutBytes < CMD_MAX_OUTPUT_BYTES) {
        const remaining = CMD_MAX_OUTPUT_BYTES - stdoutBytes;
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrBytes < CMD_MAX_OUTPUT_BYTES) {
        const remaining = CMD_MAX_OUTPUT_BYTES - stderrBytes;
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += Math.min(chunk.length, remaining);
        if (chunk.length > remaining) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    child.on("error", (err) => {
      resolve({
        command,
        exitCode: 1,
        durationMs: Date.now() - startMs,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: err.message,
      });
    });

    child.on("close", (code) => {
      let stdout = Buffer.concat(stdoutChunks).toString("utf8");
      let stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (stdoutTruncated) stdout += "\n...(truncated)";
      if (stderrTruncated) stderr += "\n...(truncated)";
      resolve({
        command,
        exitCode: code ?? 1,
        durationMs: Date.now() - startMs,
        stdout,
        stderr,
      });
    });
  });
}

function writeFilesMap(root: string, files: Record<string, string>): void {
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = safeResolveInside(root, relPath);
    mkdirSync(path.dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content, "utf8");
  }
}

async function runCommandsOnExportedRef(
  repoRoot: string,
  ref: string,
  commands: readonly string[],
  overlayFiles?: Record<string, string>,
  tempPrefix = "pi-troop-grade-",
): Promise<{
  commitSha: string;
  passed: boolean;
  durationMs: number;
  commands: GradeCommandOutput[];
}> {
  const totalStartMs = Date.now();
  let commitSha: string;
  try {
    const res = await gitExec(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]);
    commitSha = res.stdout.trim();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to resolve git ref "${ref}" in ${repoRoot}: ${msg}`);
  }

  const exportDir = mkdtempSync(path.join(tmpdir(), tempPrefix));
  try {
    await exportCommitToDir(repoRoot, commitSha, exportDir);
    if (overlayFiles) {
      writeFilesMap(exportDir, overlayFiles);
    }

    const outputs: GradeCommandOutput[] = [];
    for (const command of commands) {
      const output = await runShellCommand(exportDir, command);
      outputs.push(output);
    }

    const passed = outputs.every((cmd) => cmd.exitCode === 0);
    return {
      commitSha,
      passed,
      durationMs: Date.now() - totalStartMs,
      commands: outputs,
    };
  } finally {
    rmSync(exportDir, { recursive: true, force: true });
  }
}

export async function materializeScenarioRepo(
  scenario: DogfoodScenario,
  targetDir?: string,
): Promise<MaterializedScenarioRepo> {
  let repoRoot: string;
  if (targetDir !== undefined) {
    repoRoot = path.resolve(targetDir);
    if (existsSync(repoRoot)) {
      const entries = readdirSync(repoRoot);
      if (entries.length > 0) {
        throw new Error(
          `Target directory "${repoRoot}" already exists and is not empty`,
        );
      }
    } else {
      mkdirSync(repoRoot, { recursive: true });
    }
  } else {
    repoRoot = mkdtempSync(path.join(tmpdir(), `pi-troop-bench-${scenario.id}-`));
  }

  await gitExec(repoRoot, ["init", "-b", "main"]);
  writeFilesMap(repoRoot, scenario.files);
  await gitExec(repoRoot, ["add", "-A"]);
  await gitExec(repoRoot, [
    "-c",
    "user.name=pi-troop",
    "-c",
    "user.email=pi-troop@local",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--no-verify",
    "-m",
    `chore: initialize dogfood scenario ${scenario.id}`,
  ]);

  const { stdout } = await gitExec(repoRoot, ["rev-parse", "HEAD"]);
  return {
    repoRoot,
    baseCommit: stdout.trim(),
  };
}

export async function gradeScenarioRepo(
  scenario: DogfoodScenario,
  repoRoot: string,
  ref = "HEAD",
): Promise<GradeResult> {
  const res = await runCommandsOnExportedRef(
    path.resolve(repoRoot),
    ref,
    scenario.gradeCommands,
    scenario.acceptanceTests,
    `pi-troop-grade-${scenario.id}-`,
  );

  return {
    scenarioId: scenario.id,
    ref,
    commitSha: res.commitSha,
    passed: res.passed,
    durationMs: res.durationMs,
    commands: res.commands,
  };
}

export function findLatestRunId(repoRoot: string): string | undefined {
  const runs = listRuns(path.resolve(repoRoot));
  return runs[0]?.id;
}

export function extractRunMetrics(
  repoRoot: string,
  runId: string,
): SwarmRunMetrics {
  const resolvedRoot = path.resolve(repoRoot);
  const runDir = getRunDir(resolvedRoot, runId);
  const dbPath = path.join(runDir, "state.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(`Run "${runId}" does not exist in ${resolvedRoot}`);
  }

  const store = new TroopStore(resolvedRoot, runId);
  try {
    const run = store.getRun();
    if (!run) {
      throw new Error(`Run "${runId}" not found in store at ${resolvedRoot}`);
    }

    const tasks = store.listTasks();
    const events = store.readEvents();

    const attemptsByOutcome: Record<string, number> = {};
    let totalAttempts = 0;
    let tasksIntegrated = 0;
    let tasksFailed = 0;
    let tasksSkipped = 0;

    for (const task of tasks) {
      if (task.status === "integrated") tasksIntegrated++;
      else if (task.status === "failed") tasksFailed++;
      else if (task.status === "skipped") tasksSkipped++;

      for (const attempt of task.attempts) {
        totalAttempts++;
        attemptsByOutcome[attempt.outcome] =
          (attemptsByOutcome[attempt.outcome] ?? 0) + 1;
      }
    }

    const stallDetections = events.filter(
      (event) => event.type === "stall_detected",
    ).length;

    const createdMs = Date.parse(run.createdAt);
    const updatedMs = Date.parse(run.updatedAt);
    let endMs = updatedMs;
    if (events.length > 0) {
      const lastEventMs = Date.parse(events[events.length - 1]!.timestamp);
      if (Number.isFinite(lastEventMs) && (!Number.isFinite(endMs) || lastEventMs > endMs)) {
        endMs = lastEventMs;
      }
    }
    const durationMs =
      Number.isFinite(createdMs) && Number.isFinite(endMs)
        ? Math.max(0, endMs - createdMs)
        : 0;

    return {
      runId: run.id,
      status: run.status,
      tasksTotal: tasks.length,
      tasksIntegrated,
      tasksFailed,
      tasksSkipped,
      totalAttempts,
      attemptsByOutcome,
      stallDetections,
      budget: { ...run.budget },
      durationMs,
    };
  } finally {
    store.close();
  }
}

export async function runReferenceSmoke(
  scenario: DogfoodScenario,
): Promise<ReferenceSmokeResult> {
  const { repoRoot, baseCommit } = await materializeScenarioRepo(scenario);
  const cacheRoot = mkdtempSync(
    path.join(tmpdir(), `pi-troop-bench-cache-${scenario.id}-`),
  );

  let controller: TroopController | undefined;

  try {
    const baselineCommands =
      scenario.finalVerifyCommands.length > 0
        ? scenario.finalVerifyCommands
        : scenario.perMergeVerifyCommands;

    const baselineRes = await runCommandsOnExportedRef(
      repoRoot,
      baseCommit,
      baselineCommands,
      undefined,
      `pi-troop-baseline-${scenario.id}-`,
    );
    const baselinePassed = baselineRes.passed;

    const preGrade = await gradeScenarioRepo(scenario, repoRoot, baseCommit);
    const preGradeFailed = !preGrade.passed;

    const stepByTaskId = new Map(
      scenario.reference.steps.map((step) => [step.taskId, step]),
    );

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });

    const passVerdict: VerifierVerdict = {
      pass: true,
      blockers: [],
      nonBlockingNotes: ["Reference smoke verification passed"],
    };

    const runner = new FakeRunnerAdapter({
      onSpawn: async (req, handle) => {
        if (req.agent === "troop-scout") {
          handle.complete({
            structuredOutput: scenario.reference.draft,
            usage: { inputTokens: 1000, outputTokens: 400, costUsd: 0.01 },
          });
          return;
        }
        if (req.agent === "troop-verifier") {
          handle.complete({
            structuredOutput: passVerdict,
            usage: { inputTokens: 600, outputTokens: 150, costUsd: 0.005 },
          });
          return;
        }

        const binding = readWorkerBinding(req.cwd);
        const step = stepByTaskId.get(binding.taskId);
        if (!step) {
          handle.fail(
            `No reference worker step defined for task "${binding.taskId}" in scenario "${scenario.id}"`,
          );
          return;
        }

        try {
          for (const delPath of step.deleteFiles ?? []) {
            const fullPath = safeResolveInside(req.cwd, delPath);
            rmSync(fullPath, { force: true });
          }
          writeFilesMap(req.cwd, step.files);
          handle.complete({
            output: `Applied reference step for ${binding.taskId}`,
            usage: { inputTokens: 800, outputTokens: 350, costUsd: 0.01 },
          });
        } catch (err) {
          handle.fail(err instanceof Error ? err.message : String(err));
        }
      },
    });

    const { controller: startedController, draft: scouted } =
      await TroopController.startScout(scenario.goal, {
        repoRoot,
        runner,
        worktreeManager: wm,
      });
    controller = startedController;

    const rawPerMerge =
      scenario.perMergeVerifyCommands.length > 0
        ? scenario.perMergeVerifyCommands
        : scouted.suggestedPerMergeVerifyCommands;
    const rawFinal =
      scenario.finalVerifyCommands.length > 0
        ? scenario.finalVerifyCommands
        : scouted.suggestedFinalVerifyCommands;

    const freezeOverrides: Partial<RunConfig> = {
      perMergeVerifyCommands: sanitizeNestedTestCommands(rawPerMerge),
      finalVerifyCommands: sanitizeNestedTestCommands(rawFinal),
    };

    await controller.approveAndFreeze(scouted, freezeOverrides);
    const settled = await controller.waitUntilSettled();
    const runId = controller.runId;
    const integrationBranchName = settled.integrationBranch;

    await controller.shutdown();
    controller = undefined;

    const postGrade = await gradeScenarioRepo(
      scenario,
      repoRoot,
      integrationBranchName,
    );
    const metrics = extractRunMetrics(repoRoot, runId);

    return {
      scenarioId: scenario.id,
      baselinePassed,
      preGradeFailed,
      runStatus: settled.status,
      postGrade,
      metrics,
    };
  } finally {
    if (controller) {
      await controller.shutdown();
    }
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(cacheRoot, { recursive: true, force: true });
  }
}
