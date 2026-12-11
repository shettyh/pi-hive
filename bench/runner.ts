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
import { getRunBridge, readWorkerBinding } from "../src/bridge.ts";
import { TroopController } from "../src/controller.ts";
import { UnixSocketBridgeClient } from "../src/ipc-bridge.ts";
import { FakeRunnerAdapter, type FakeRunHandle } from "../src/runner/fake.ts";
import { TroopStore, getRunDir, listRuns } from "../src/store.ts";
import type {
  RunConfig,
  SpawnRequest,
  TroopExtensionBinding,
  VerifierVerdict,
} from "../src/types.ts";
import { WorktreeManager } from "../src/worktree.ts";
import type {
  DogfoodScenario,
  GradeCommandOutput,
  GradeResult,
  MaterializedScenarioRepo,
  ReferenceSmokePhase2Summary,
  ReferenceSmokeResult,
  ReferenceWorkerStep,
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

async function waitForCondition(
  predicate: () => boolean,
  description: string,
  timeoutMs = 15_000,
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `Timed out after ${timeoutMs}ms waiting for ${description}`,
      );
    }
    await new Promise((r) => setTimeout(r, 15));
  }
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

function applyReferenceStepFiles(cwd: string, step: ReferenceWorkerStep): void {
  for (const delPath of step.deleteFiles ?? []) {
    const fullPath = safeResolveInside(cwd, delPath);
    rmSync(fullPath, { force: true });
  }
  writeFilesMap(cwd, step.files);
}

function selectReferenceStep(
  steps: readonly ReferenceWorkerStep[],
  taskId: string,
  contractVersion: number,
  attempt: number,
): ReferenceWorkerStep | undefined {
  const candidates = steps.filter((s) => s.taskId === taskId);
  if (candidates.length === 0) return undefined;

  return (
    candidates.find(
      (s) => s.contractVersion === contractVersion && s.attempt === attempt,
    ) ??
    candidates.find(
      (s) => s.contractVersion === contractVersion && s.attempt === undefined,
    ) ??
    candidates.find(
      (s) => s.contractVersion === undefined && s.attempt === attempt,
    ) ??
    candidates.find(
      (s) => s.contractVersion === undefined && s.attempt === undefined,
    )
  );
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
    const res = await gitExec(repoRoot, [
      "rev-parse",
      "--verify",
      `${ref}^{commit}`,
    ]);
    commitSha = res.stdout.trim();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Failed to resolve git ref "${ref}" in ${repoRoot}: ${msg}`,
    );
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
    repoRoot = mkdtempSync(
      path.join(tmpdir(), `pi-troop-bench-${scenario.id}-`),
    );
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
    const proposals = store.listProposals();
    const committedBlackboard = store.readBlackboard({
      includeProvisional: false,
    });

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

    let proposalsApproved = 0;
    let proposalsRejected = 0;
    let proposalsDiscarded = 0;
    for (const proposal of proposals) {
      if (proposal.status === "approved") proposalsApproved++;
      else if (proposal.status === "rejected") proposalsRejected++;
      else if (proposal.status === "discarded") proposalsDiscarded++;
    }

    let stallDetections = 0;
    let contractAmendments = 0;
    let workerSteers = 0;
    let reattachedWorkers = 0;
    for (const event of events) {
      if (event.type === "stall_detected") stallDetections++;
      else if (event.type === "contract_amended") contractAmendments++;
      else if (event.type === "worker_steered") workerSteers++;
      else if (
        event.type === "recovery_action" &&
        event.action === "reattached_running_worker"
      ) {
        reattachedWorkers++;
      }
    }

    const createdMs = Date.parse(run.createdAt);
    const updatedMs = Date.parse(run.updatedAt);
    let endMs = updatedMs;
    if (events.length > 0) {
      const lastEventMs = Date.parse(events[events.length - 1]!.timestamp);
      if (
        Number.isFinite(lastEventMs) &&
        (!Number.isFinite(endMs) || lastEventMs > endMs)
      ) {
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
      contractVersion: run.contractVersion,
      workerExecutionMode: run.config.workerExecutionMode,
      tasksTotal: tasks.length,
      tasksIntegrated,
      tasksFailed,
      tasksSkipped,
      totalAttempts,
      attemptsByOutcome,
      stallDetections,
      proposalsTotal: proposals.length,
      proposalsApproved,
      proposalsRejected,
      proposalsDiscarded,
      contractAmendments,
      workerSteers,
      reattachedWorkers,
      blackboardCommitted: committedBlackboard.length,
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

  const configOverrides = scenario.reference.configOverrides;
  const usesDetachedRpc =
    configOverrides?.workerExecutionMode === "rpc_detached";
  const detachedReloadPlan = scenario.reference.detachedReload;

  let savedSockDir: string | undefined;
  let sockDir: string | undefined;
  if (usesDetachedRpc) {
    savedSockDir = process.env.PI_TROOP_SOCK_DIR;
    sockDir = mkdtempSync(path.join(tmpdir(), "troop-sock-"));
    process.env.PI_TROOP_SOCK_DIR = sockDir;
  }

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

    const wm = await WorktreeManager.create(repoRoot, { cacheRoot });
    const udsClient = new UnixSocketBridgeClient({
      retryDelaysMs: [10, 20, 40, 80],
    });

    const passVerdict: VerifierVerdict = {
      pass: true,
      blockers: [],
      nonBlockingNotes: ["Reference smoke verification passed"],
    };

    let scoutSpawnCount = 0;
    let amendmentDraftIndex = 0;
    let amendmentsApplied = 0;
    let reloaded = false;
    let udsRequestsVerified = 0;
    const steeredTaskIds: string[] = [];

    let survivingWorkerCapture:
      | {
          req: SpawnRequest;
          binding: Readonly<TroopExtensionBinding>;
          step: ReferenceWorkerStep;
        }
      | undefined;

    const executeStepBridgeActions = async (
      binding: Readonly<TroopExtensionBinding>,
      step: ReferenceWorkerStep,
    ): Promise<void> => {
      const hasBridgeWork =
        Boolean(step.readBlackboard) ||
        (step.blackboardPosts?.length ?? 0) > 0 ||
        (step.proposals?.length ?? 0) > 0;
      if (!hasBridgeWork) return;

      if (binding.transport === "unix_socket") {
        if (!binding.socketPath) {
          throw new Error(
            `Worker binding for "${binding.taskId}" uses unix_socket without socketPath`,
          );
        }
        if (step.readBlackboard) {
          await udsClient.readBlackboard(binding.socketPath, binding.token, {});
          udsRequestsVerified++;
        }
        for (const post of step.blackboardPosts ?? []) {
          await udsClient.postBlackboard(
            binding.socketPath,
            binding.token,
            post,
          );
          udsRequestsVerified++;
        }
        for (const proposal of step.proposals ?? []) {
          await udsClient.proposeTask(
            binding.socketPath,
            binding.token,
            proposal,
          );
          udsRequestsVerified++;
        }
        return;
      }

      const bridge = getRunBridge(binding.runId);
      if (!bridge) {
        throw new Error(
          `In-process run bridge not registered for run "${binding.runId}"`,
        );
      }
      if (step.readBlackboard) {
        await bridge.readBlackboard(binding.token, {});
      }
      for (const post of step.blackboardPosts ?? []) {
        await bridge.postBlackboard(binding.token, post);
      }
      for (const proposal of step.proposals ?? []) {
        if (!bridge.proposeTask) {
          throw new Error(
            `Run bridge for "${binding.runId}" does not support proposeTask`,
          );
        }
        await bridge.proposeTask(binding.token, proposal);
      }
    };

    const handleSpawn = async (
      req: SpawnRequest,
      handle: FakeRunHandle,
    ): Promise<void> => {
      if (req.agent === "troop-scout") {
        scoutSpawnCount++;
        if (scoutSpawnCount === 1) {
          handle.complete({
            structuredOutput: scenario.reference.draft,
            usage: { inputTokens: 1000, outputTokens: 400, costUsd: 0.01 },
          });
          return;
        }
        const amendPlan = scenario.reference.amendments?.[amendmentDraftIndex];
        if (!amendPlan) {
          handle.fail(
            `Unexpected amendment troop-scout spawn (#${scoutSpawnCount}) in scenario "${scenario.id}"`,
          );
          return;
        }
        amendmentDraftIndex++;
        handle.complete({
          structuredOutput: amendPlan.draft,
          usage: { inputTokens: 900, outputTokens: 350, costUsd: 0.01 },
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
      const currentContractVersion =
        controller?.store.getRun()?.contractVersion ?? 1;
      const step = selectReferenceStep(
        scenario.reference.steps,
        binding.taskId,
        currentContractVersion,
        binding.attempt,
      );
      if (!step) {
        handle.fail(
          `No reference worker step defined for task "${binding.taskId}" (v${currentContractVersion}, attempt ${binding.attempt}) in scenario "${scenario.id}"`,
        );
        return;
      }

      try {
        if (step.awaitTaskRunning) {
          const siblingTaskId = step.awaitTaskRunning;
          await waitForCondition(
            () => controller?.store.getTask(siblingTaskId)?.status === "running",
            `sibling task "${siblingTaskId}" to reach running`,
          );
        }

        if (step.awaitContractBlockerFromTask) {
          const blockerTaskId = step.awaitContractBlockerFromTask;
          await waitForCondition(
            () => {
              const blockerTask = controller?.store.getTask(blockerTaskId);
              if (!blockerTask) return false;
              return blockerTask.attempts.some(
                (a) => a.outcome === "contract_blocked",
              );
            },
            `contract_blocked attempt on "${blockerTaskId}"`,
          );
        }

        await executeStepBridgeActions(binding, step);

        if (
          detachedReloadPlan &&
          !reloaded &&
          binding.taskId === detachedReloadPlan.survivingTaskId
        ) {
          survivingWorkerCapture = { req, binding, step };
          return;
        }

        applyReferenceStepFiles(req.cwd, step);
        handle.complete({
          output: `Applied reference step for ${binding.taskId}`,
          usage: { inputTokens: 800, outputTokens: 350, costUsd: 0.01 },
        });
      } catch (err) {
        handle.fail(err instanceof Error ? err.message : String(err));
      }
    };

    const runner1 = new FakeRunnerAdapter({
      supportsSteer: usesDetachedRpc,
      onSpawn: handleSpawn,
    });

    const { controller: startedController, draft: scouted } =
      await TroopController.startScout(scenario.goal, {
        repoRoot,
        runner: runner1,
        worktreeManager: wm,
        config: configOverrides,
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
      ...configOverrides,
      perMergeVerifyCommands: sanitizeNestedTestCommands(rawPerMerge),
      finalVerifyCommands: sanitizeNestedTestCommands(rawFinal),
    };

    await controller.approveAndFreeze(scouted, freezeOverrides);

    if (detachedReloadPlan) {
      const survivingTaskId = detachedReloadPlan.survivingTaskId;
      await waitForCondition(
        () => {
          const task = controller?.store.getTask(survivingTaskId);
          const readyToReload =
            task?.status === "running" &&
            Boolean(task.activeRunId) &&
            Boolean(survivingWorkerCapture);
          if (!readyToReload) return false;
          if (detachedReloadPlan.waitForIntegratedTaskId) {
            return (
              controller?.store.getTask(
                detachedReloadPlan.waitForIntegratedTaskId,
              )?.status === "integrated"
            );
          }
          return true;
        },
        `detached worker "${survivingTaskId}" ready for /reload`,
      );

      const captured = survivingWorkerCapture!;
      const runId = controller.runId;
      const sockPathBefore = controller.getBridgeSocketPath();
      if (!sockPathBefore || !existsSync(sockPathBefore)) {
        throw new Error(
          `Expected active UDS bridge socket before /reload in scenario "${scenario.id}"`,
        );
      }
      if (captured.binding.transport !== "unix_socket") {
        throw new Error(
          `Expected unix_socket worker binding for "${survivingTaskId}", got "${captured.binding.transport}"`,
        );
      }

      const survivingTask = controller.store.getTask(survivingTaskId)!;
      const survivingRunId = survivingTask.activeRunId!;
      const stopsBeforeReload = runner1.stops.length;

      // Real /reload: shutdown() unlinks UDS without stopping detached worker.
      await controller.shutdown();
      controller = undefined;
      if (runner1.stops.length !== stopsBeforeReload) {
        throw new Error(
          `shutdown() unexpectedly stopped detached worker during /reload in scenario "${scenario.id}"`,
        );
      }
      if (existsSync(sockPathBefore)) {
        throw new Error(
          `UDS socket "${sockPathBefore}" was not unlinked on shutdown() during /reload`,
        );
      }

      const runner2 = new FakeRunnerAdapter({
        supportsSteer: true,
        onSpawn: handleSpawn,
      });
      const survivingHandle = runner2.seedDetachedRun({
        runId: survivingRunId,
        requestId: captured.req.requestId,
        agent: "troop-worker",
        nodeId: captured.req.nodeId,
        state: "running",
        cwd: captured.req.cwd,
      });

      controller = await TroopController.openRun(runId, {
        repoRoot,
        worktreeManager: wm,
        runner: runner2,
      });
      reloaded = true;

      const sockPathAfter = controller.getBridgeSocketPath();
      if (!sockPathAfter || !existsSync(sockPathAfter)) {
        throw new Error(
          `Expected UDS bridge socket to be re-bound after openRun() in scenario "${scenario.id}"`,
        );
      }
      if (controller.store.getRun()?.pauseReason !== "recovered") {
        throw new Error(
          `Expected pauseReason="recovered" after /reload, got "${controller.store.getRun()?.pauseReason ?? "none"}"`,
        );
      }
      if (controller.store.getTask(survivingTaskId)?.status !== "running") {
        throw new Error(
          `Expected surviving detached task "${survivingTaskId}" to re-attach as running`,
        );
      }

      // Exercise real UDS blackboard read/post from the surviving detached worker after /reload.
      const readRes = await udsClient.readBlackboard(
        sockPathAfter,
        captured.binding.token,
        {},
      );
      udsRequestsVerified++;
      if (
        detachedReloadPlan.expectedBlackboardSummary &&
        !readRes.entries.some((e) =>
          e.summary.includes(detachedReloadPlan.expectedBlackboardSummary!),
        )
      ) {
        throw new Error(
          `Post-reload UDS readBlackboard did not observe expected summary "${detachedReloadPlan.expectedBlackboardSummary}"`,
        );
      }
      if (detachedReloadPlan.postReloadBlackboardPost) {
        await udsClient.postBlackboard(
          sockPathAfter,
          captured.binding.token,
          detachedReloadPlan.postReloadBlackboardPost,
        );
        udsRequestsVerified++;
      }

      // Exercise live steerTask() on the re-attached detached worker.
      await controller.steerTask(
        survivingTaskId,
        detachedReloadPlan.steerMessage,
      );
      steeredTaskIds.push(survivingTaskId);
      if (
        !runner2.steers.some(
          (s) =>
            s.runId === survivingRunId &&
            s.message === detachedReloadPlan.steerMessage,
        )
      ) {
        throw new Error(
          `Expected runner.steer() to record steer message for "${survivingTaskId}"`,
        );
      }

      // Apply surviving worker edits and complete into queued_for_merge, then resume.
      applyReferenceStepFiles(captured.req.cwd, captured.step);
      survivingHandle.complete({
        output: `Applied reference step for ${survivingTaskId} after /reload and steer`,
        usage: { inputTokens: 800, outputTokens: 350, costUsd: 0.01 },
      });

      await waitForCondition(
        () =>
          controller?.store.getTask(survivingTaskId)?.status ===
          "queued_for_merge",
        `surviving task "${survivingTaskId}" to reach queued_for_merge`,
      );
      await controller.resume();
    }

    let settled = await controller.waitUntilSettled();
    let amendmentApplyIndex = 0;
    while (
      settled.status === "paused" &&
      settled.pauseReason === "contract_amendment" &&
      amendmentApplyIndex < (scenario.reference.amendments?.length ?? 0)
    ) {
      const amendPlan = scenario.reference.amendments![amendmentApplyIndex++]!;
      const drafted = await controller.draftAmendment(amendPlan.guidance);
      await controller.applyAmendment(
        drafted,
        amendPlan.whitelistedTaskIds
          ? { whitelistedTaskIds: amendPlan.whitelistedTaskIds }
          : undefined,
      );
      amendmentsApplied++;
      await controller.resume();
      settled = await controller.waitUntilSettled();
    }

    const runId = controller.runId;
    const integrationBranchName = settled.integrationBranch;
    const admittedTaskIds = controller.store
      .listProposals({ status: "approved" })
      .map((p) => p.admittedTaskId)
      .filter((id): id is string => Boolean(id));

    await controller.shutdown();
    controller = undefined;

    const postGrade = await gradeScenarioRepo(
      scenario,
      repoRoot,
      integrationBranchName,
    );
    const metrics = extractRunMetrics(repoRoot, runId);

    const hasPhase2Activity =
      admittedTaskIds.length > 0 ||
      amendmentsApplied > 0 ||
      reloaded ||
      steeredTaskIds.length > 0 ||
      udsRequestsVerified > 0;

    const phase2: ReferenceSmokePhase2Summary | undefined = hasPhase2Activity
      ? {
          admittedTaskIds,
          amendmentsApplied,
          reloaded,
          steeredTaskIds,
          udsRequestsVerified,
        }
      : undefined;

    return {
      scenarioId: scenario.id,
      baselinePassed,
      preGradeFailed,
      runStatus: settled.status,
      postGrade,
      metrics,
      ...(phase2 ? { phase2 } : {}),
    };
  } finally {
    if (controller) {
      await controller.shutdown();
    }
    if (usesDetachedRpc) {
      if (savedSockDir !== undefined) {
        process.env.PI_TROOP_SOCK_DIR = savedSockDir;
      } else {
        delete process.env.PI_TROOP_SOCK_DIR;
      }
      if (sockDir) {
        rmSync(sockDir, { recursive: true, force: true });
      }
    }
    rmSync(repoRoot, { recursive: true, force: true });
    rmSync(cacheRoot, { recursive: true, force: true });
  }
}
