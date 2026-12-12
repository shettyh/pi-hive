import { randomUUID } from "node:crypto";
import {
  countFailedAttempts,
  countInterruptedAttempts,
  selectNextDispatchTasks,
} from "../dag.ts";
import {
  buildWorkerPrompt,
  selectRetryFailureContext,
  type WorkerRetryContext,
} from "../prompts.ts";
import { placeAttemptProposalHolds } from "../proposals.ts";
import type { TroopStore } from "../store.ts";
import type {
  AttemptOutcome,
  BlackboardEntry,
  PauseReason,
  RunnerEvent,
  SpawnRequest,
  SwarmRun,
  TaskNode,
  VerifierVerdict,
} from "../types.ts";
import { attemptRef, taskBranch, taskRef } from "../worktree.ts";
import {
  nextAttemptNumber,
  nowIso,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";

export function checkCeilingsLocked(run: SwarmRun): PauseReason | null {
  if (
    run.config.maxTotalSpawns !== undefined &&
    run.budget.spawnsUsed >= run.config.maxTotalSpawns
  ) {
    return "spawn_ceiling";
  }
  if (
    run.config.maxBudgetUsd !== undefined &&
    run.budget.estimatedCostUsd >= run.config.maxBudgetUsd
  ) {
    return "budget_exceeded";
  }
  return null;
}

export function verifyPinnedContractsLocked(host: ControllerHost): string {
  const run = host.requireRun();
  const expectedHash = host.getPinned()?.contractSha256 ?? run.contractSha256;
  return host.store.readContracts(expectedHash).markdown;
}

export function findAttemptProvisionalContractBlockers(
  store: TroopStore,
  taskId: string,
  attemptNum: number,
): BlackboardEntry[] {
  return store
    .readBlackboard({ kind: "contract_blocker", includeProvisional: true })
    .filter(
      (e) =>
        e.taskId === taskId &&
        e.attempt === attemptNum &&
        e.status === "provisional",
    );
}

/**
 * Resets a stale-contract task inside the caller's active SQLite transaction.
 * Shared by merge-lane pre-Step-0 checks and mid-run `applyAmendment`.
 */
export function resetStaleContractTaskInTx(
  store: TroopStore,
  task: TaskNode,
  attemptNum: number,
  fromVersion: number,
  expectedIntegrationSha: string,
  summary: string,
  amendedNote: string,
  now: string,
): void {
  store.recordAttempt(task.id, {
    attempt: attemptNum,
    runId: task.activeRunId,
    contractVersion: task.activeContractVersion ?? fromVersion,
    baseIntegrationSha: expectedIntegrationSha,
    attemptBaseSha: task.attemptBaseSha ?? expectedIntegrationSha,
    verifiedIntegrationSha: expectedIntegrationSha,
    outcome: "contract_blocked",
    summary,
    startedAt: now,
    endedAt: now,
  });
  store.discardAttemptBlackboard(task.id, attemptNum, false);
  store.discardAttemptProposals(task.id, attemptNum, summary);
  store.setTaskRetryContext(task.id, { contractAmendedNote: amendedNote });
  store.updateTask(task.id, {
    status: "ready",
    leaseHeld: false,
    activeContractVersion: null,
    activeRunId: null,
    pendingSpawnRequestId: null,
    candidateCommitSha: null,
    attemptBaseSha: expectedIntegrationSha,
  });
}

export async function recordContractBlockedLocked(
  host: ControllerHost,
  task: TaskNode,
  meta: {
    attempt: number;
    startedAt: string;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    contractVersion: number;
  },
  blockerSummary: string,
  runnerRunId: string | undefined,
  mode: "live" | "recovery",
): Promise<void> {
  host.setLastDiagnostic(
    `Task "${task.id}" posted contract_blocker:\n${blockerSummary}`,
  );
  const run = host.requireRun();
  const integrationSha =
    host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;

  await host.worktree.rollbackWorkerWorktree(
    host.runId,
    task.id,
    meta.attemptBaseSha,
  );
  const zeroUnmerged = await host.worktree.isAncestor(
    meta.attemptBaseSha,
    integrationSha,
  );

  const now = nowIso();
  host.store.transaction(() => {
    host.store.recordAttempt(task.id, {
      attempt: meta.attempt,
      runId: runnerRunId,
      contractVersion: meta.contractVersion,
      baseIntegrationSha: meta.baseIntegrationSha,
      attemptBaseSha: meta.attemptBaseSha,
      outcome: "contract_blocked",
      summary: blockerSummary,
      startedAt: meta.startedAt,
      endedAt: now,
    });
    host.store.discardAttemptBlackboard(task.id, meta.attempt, true);
    host.store.discardAttemptProposals(
      task.id,
      meta.attempt,
      "Discarded on contract_blocked",
    );
    host.store.setTaskRetryContext(task.id, null);
    host.store.updateTask(task.id, {
      status: "ready",
      leaseHeld: !zeroUnmerged,
      activeRunId: null,
      pendingSpawnRequestId: null,
    });
  });

  if (mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "recovered_contract_blocked_worker",
      taskId: task.id,
    });
    return;
  }

  host.appendAudit({
    type: "attempt_recorded",
    taskId: task.id,
    attempt: meta.attempt,
    outcome: "contract_blocked",
    summary: blockerSummary,
  });
  if (zeroUnmerged) {
    host.appendAudit({
      type: "lease_released",
      taskId: task.id,
      ownedPaths: [...task.ownedPaths],
      reason: "contract_blocked_zero_unmerged",
    });
  }
  host.initiateDrainPauseLocked("contract_amendment");
}

export function enqueueCompletedWorkerForMergeLocked(
  host: ControllerHost,
  taskId: string,
  attemptNum: number,
  activeRunId: string | undefined,
  mode: "live" | "recovery",
): void {
  host.store.transaction(() => {
    host.store.updateTask(taskId, {
      status: "queued_for_merge",
      activeRunId: activeRunId ?? null,
      pendingSpawnRequestId: null,
    });
    placeAttemptProposalHolds(host.store, taskId, attemptNum);
  });

  if (mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "recovered_completed_worker_to_queued",
      taskId,
    });
  } else {
    host.appendAudit({
      type: "task_status_changed",
      taskId,
      from: "running",
      to: "queued_for_merge",
    });
  }
}

export async function recordWorkerInterruptedLocked(
  host: ControllerHost,
  task: TaskNode,
  meta: {
    attempt: number;
    startedAt: string;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    contractVersion: number;
  },
  runnerRunId: string | undefined,
  summary: string,
  mode: "live" | "recovery",
): Promise<void> {
  const run = host.requireRun();
  const now = nowIso();

  host.store.transaction(() => {
    host.store.recordAttempt(task.id, {
      attempt: meta.attempt,
      runId: runnerRunId,
      contractVersion: meta.contractVersion,
      baseIntegrationSha: meta.baseIntegrationSha,
      attemptBaseSha: meta.attemptBaseSha,
      outcome: "interrupted",
      summary,
      startedAt: meta.startedAt,
      endedAt: now,
    });
    host.store.discardAttemptBlackboard(task.id, meta.attempt, false);
    host.store.discardAttemptProposals(task.id, meta.attempt, summary);
  });

  if (mode === "live") {
    host.appendAudit({
      type: "attempt_recorded",
      taskId: task.id,
      attempt: meta.attempt,
      outcome: "interrupted",
      summary,
    });
  }

  const refreshed = host.store.getTask(task.id)!;
  const interruptedCount = countInterruptedAttempts(refreshed);
  if (interruptedCount > run.config.maxInterruptionsPerTask) {
    host.store.transaction(() => {
      host.store.updateTask(task.id, {
        status: "failed",
        leaseHeld: false,
        activeRunId: null,
        pendingSpawnRequestId: null,
      });
      if (mode === "live") {
        host.applyRecomputedStates();
      }
    });
    if (mode === "live") {
      host.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "max_interruptions_exceeded",
      });
    }
    host.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: "running",
      to: "failed",
      reason: `Exceeded maxInterruptionsPerTask (${run.config.maxInterruptionsPerTask})`,
    });
    if (mode === "live" && run.config.onTaskFailure === "pause_immediately") {
      host.initiateDrainPauseLocked(
        "task_failed",
        `Task "${task.id}" exceeded maxInterruptionsPerTask`,
      );
    }
    return;
  }

  await host.worktree.rollbackWorkerWorktree(
    host.runId,
    task.id,
    meta.attemptBaseSha,
  );
  host.store.updateTask(task.id, {
    status: "ready",
    leaseHeld: true,
    activeRunId: null,
    pendingSpawnRequestId: null,
  });

  if (mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "interrupted_worker_rolled_back",
      taskId: task.id,
    });
  } else {
    host.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: "running",
      to: "ready",
      reason: "Interrupted; rolled back cleanly",
    });
  }
}

export interface WorkerBounceOptions {
  verifiedIntegrationSha?: string;
  workerHeadSha?: string;
  verdict?: VerifierVerdict;
  retryContext?: WorkerRetryContext;
  rollbackTargetSha?: string;
  updateAttemptBaseSha?: string;
  keepWorktreeOnFailure?: boolean;
}

export async function recordWorkerBounceLocked(
  host: ControllerHost,
  task: TaskNode,
  meta: ActiveWorkerMeta,
  outcome: Exclude<
    AttemptOutcome,
    "integrated" | "interrupted" | "contract_blocked"
  >,
  summary: string,
  runnerRunId: string | undefined,
  opts?: WorkerBounceOptions,
  defaultRollbackSha?: string,
): Promise<void> {
  const run = host.requireRun();
  const now = nowIso();

  host.store.transaction(() => {
    host.store.recordAttempt(task.id, {
      attempt: meta.attempt,
      runId: runnerRunId,
      contractVersion: meta.contractVersion,
      baseIntegrationSha: meta.baseIntegrationSha,
      attemptBaseSha: meta.attemptBaseSha,
      verifiedIntegrationSha: opts?.verifiedIntegrationSha,
      workerHeadSha: opts?.workerHeadSha,
      outcome,
      summary,
      verdict: opts?.verdict,
      startedAt: meta.startedAt,
      endedAt: now,
    });
    host.store.discardAttemptBlackboard(task.id, meta.attempt, false);
    host.store.discardAttemptProposals(task.id, meta.attempt, summary);
    host.store.setTaskRetryContext(task.id, opts?.retryContext ?? null);
  });

  host.appendAudit({
    type: "attempt_recorded",
    taskId: task.id,
    attempt: meta.attempt,
    outcome,
    summary,
    workerHeadSha: opts?.workerHeadSha,
    verifiedIntegrationSha: opts?.verifiedIntegrationSha,
  });

  const refreshed = host.store.getTask(task.id)!;
  const failedAttempts = countFailedAttempts(refreshed);
  const willRetry = failedAttempts <= run.config.maxRetriesPerTask;
  const rollbackTarget = opts?.rollbackTargetSha ?? defaultRollbackSha;

  if (willRetry) {
    if (rollbackTarget) {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        rollbackTarget,
      );
    }
    host.store.updateTask(task.id, {
      status: "ready",
      leaseHeld: true,
      activeRunId: null,
      pendingSpawnRequestId: null,
      candidateCommitSha: null,
      attemptBaseSha: opts?.updateAttemptBaseSha ?? meta.attemptBaseSha,
    });
    host.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: task.status,
      to: "ready",
      reason: `Retry after ${outcome} (${failedAttempts}/${run.config.maxRetriesPerTask})`,
    });
    return;
  }

  if (
    !opts?.keepWorktreeOnFailure &&
    rollbackTarget &&
    opts?.updateAttemptBaseSha
  ) {
    await host.worktree.rollbackWorkerWorktree(
      host.runId,
      task.id,
      rollbackTarget,
    );
  }
  host.store.transaction(() => {
    host.store.updateTask(task.id, {
      status: "failed",
      leaseHeld: false,
      activeRunId: null,
      pendingSpawnRequestId: null,
      candidateCommitSha: null,
      attemptBaseSha: opts?.updateAttemptBaseSha ?? meta.attemptBaseSha,
    });
    host.applyRecomputedStates();
  });
  host.appendAudit({
    type: "lease_released",
    taskId: task.id,
    ownedPaths: [...task.ownedPaths],
    reason: `exhausted_retries_${outcome}`,
  });
  host.appendAudit({
    type: "task_status_changed",
    taskId: task.id,
    from: task.status,
    to: "failed",
    reason: `Exhausted retries after ${outcome}`,
  });
  if (run.config.onTaskFailure === "pause_immediately") {
    host.initiateDrainPauseLocked(
      "task_failed",
      `Task "${task.id}" failed (${outcome})`,
    );
  }
}

export async function dispatchReadyTasksLocked(
  host: ControllerHost,
): Promise<void> {
  const run = host.requireRun();
  if (run.status !== "running") return;

  const tasks = host.store.listTasks();
  const heldTaskIds = host.store.listHeldTaskIds();
  const candidates = selectNextDispatchTasks(tasks, run.config, {
    caseInsensitive: host.worktree.caseInsensitive,
    heldTaskIds,
  });
  if (candidates.length === 0) return;

  for (const candidate of candidates) {
    const currentRun = host.requireRun();
    if (
      currentRun.status !== "running" ||
      host.getPendingDrainPauseReason() !== null
    ) {
      break;
    }

    const ceiling = checkCeilingsLocked(currentRun);
    if (ceiling) {
      host.initiateDrainPauseLocked(
        ceiling,
        ceiling === "budget_exceeded"
          ? `Budget ceiling reached ($${currentRun.budget.estimatedCostUsd.toFixed(4)} >= $${currentRun.config.maxBudgetUsd})`
          : `Spawn ceiling reached (${currentRun.budget.spawnsUsed} >= ${currentRun.config.maxTotalSpawns})`,
      );
      break;
    }

    const contractsMarkdown = verifyPinnedContractsLocked(host);
    await dispatchSingleWorkerLocked(
      host,
      candidate,
      currentRun,
      contractsMarkdown,
    );
  }
}

async function dispatchSingleWorkerLocked(
  host: ControllerHost,
  task: TaskNode,
  run: SwarmRun,
  contractsMarkdown: string,
): Promise<void> {
  const wasLeased = task.leaseHeld;
  const attemptNum = nextAttemptNumber(task);
  const integrationSha =
    host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;

  // 1. Ensure worker worktree exists; advance cleanly if unleased with zero unmerged commits.
  const initialBase = task.attemptBaseSha ?? integrationSha;
  const wtPath = await host.worktree.ensureWorkerWorktree(
    host.runId,
    task.id,
    initialBase,
  );

  let attemptBaseSha = initialBase;
  if (!wasLeased && task.attemptBaseSha) {
    const adv = await host.worktree.advanceCleanWorkerWorktree(
      host.runId,
      task.id,
      task.attemptBaseSha,
      integrationSha,
    );
    if (adv.advanced) attemptBaseSha = adv.headSha;
  } else if (!wasLeased && !task.attemptBaseSha) {
    const resolvedIntegration =
      (await host.worktree.resolveRef(`${integrationSha}^{commit}`)) ??
      integrationSha;
    const currentBranchSha = await host.worktree.resolveRef(
      taskRef(host.runId, task.id),
    );
    if (currentBranchSha !== resolvedIntegration) {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        resolvedIntegration,
      );
    }
    attemptBaseSha = resolvedIntegration;
  } else if (!task.attemptBaseSha) {
    attemptBaseSha = integrationSha;
  }

  // 2. Provision dependencies (setup command / CoW / symlink).
  const prov = await host.worktree.provisionWorktreeDeps(wtPath, run.config, {
    baseCommit: run.baseCommit,
    targetSha: attemptBaseSha,
    taskOwnedPaths: task.ownedPaths,
    signal: host.getVerifyAbortSignal(),
  });
  if (prov.strategy === "blocked") {
    const baseReason =
      prov.error ?? `Dependency provisioning blocked for task "${task.id}"`;
    const msg = baseReason.includes("/troop resume --worktree-setup")
      ? `Task "${task.id}": ${baseReason}`
      : `Task "${task.id}": ${baseReason}. Run /troop resume --worktree-setup "<cmd>" or configure worktreeSetupCommand to continue.`;
    host.setLastDiagnostic(msg);
    host.appendAudit({
      type: "error",
      scope: "worktree_setup",
      taskId: task.id,
      message: msg,
    });
    host.initiateDrainPauseLocked("setup_required", msg);
    return;
  }
  if (prov.warning) {
    host.emitAlert(prov.warning, "warning");
  }

  // 3. Same-contract scope_violation pre-restoration of validated in-scope A/M/D edits.
  const retryState = selectRetryFailureContext(task, run.contractVersion);
  let retryContext: WorkerRetryContext | undefined =
    host.store.getTaskRetryContext(task.id);
  if (retryState.kind === "failed_attempt") {
    const lastFailed = retryState.attempt;
    if (
      lastFailed.outcome === "scope_violation" &&
      lastFailed.contractVersion === run.contractVersion &&
      attemptBaseSha === lastFailed.attemptBaseSha
    ) {
      const ref = attemptRef(host.runId, task.id, lastFailed.attempt);
      const refSha = await host.worktree.resolveRef(ref);
      if (refSha) {
        const scope = await host.worktree.checkScope(
          attemptBaseSha,
          refSha,
          task.ownedPaths,
          host.getPinned()?.protectedPaths ?? run.config.protectedPaths,
        );
        const restored = await host.worktree.restoreInScopeEdits(
          wtPath,
          attemptBaseSha,
          ref,
          scope.inScopeEntries,
        );
        retryContext = {
          ...retryContext,
          lastFailedAttempt: lastFailed,
          interruptedCountSinceLastFailure: retryState.interruptedCount,
          attemptRef: ref,
          inScopeRestored: restored.restored,
          violatingPaths: scope.violations.map((v) => v.path),
        };
      }
    }
  }

  // 4. Issue bearer token & write <worktreeGitDir>/pi-troop-binding.json pre-spawn.
  const isRpcDetached = run.config.workerExecutionMode === "rpc_detached";
  const workerBinding = await host.bridgeHost.issueWorkerBinding(
    task.id,
    attemptNum,
    wtPath,
    isRpcDetached,
  );

  const requestId = randomUUID();
  const startedAt = nowIso();
  const branch = taskBranch(host.runId, task.id);

  // 5. Persist running state + increment spawnsUsed BEFORE calling runner.spawn.
  host.store.transaction(() => {
    host.store.updateTask(task.id, {
      status: "running",
      leaseHeld: true,
      activeContractVersion: run.contractVersion,
      pendingSpawnRequestId: requestId,
      activeRunId: null,
      attemptBaseSha,
      worktreePath: wtPath,
      worktreeBranch: branch,
    });
    host.store.addBudgetUsage(undefined, true);
  });

  if (!wasLeased) {
    host.appendAudit({
      type: "lease_acquired",
      taskId: task.id,
      ownedPaths: [...task.ownedPaths],
    });
  }
  host.appendAudit({
    type: "task_status_changed",
    taskId: task.id,
    from: "ready",
    to: "running",
  });

  const updatedTask = host.store.getTask(task.id)!;
  const prompt = buildWorkerPrompt({
    run: host.requireRun(),
    task: updatedTask,
    contractsMarkdown,
    allTasks: host.store.listTasks(),
    blackboardEntries: host.store.readBlackboard({
      callerTaskId: task.id,
      callerAttempt: attemptNum,
    }),
    subdirPrefix: host.worktree.subdirPrefix,
    retryContext,
  });

  const roleModel = run.config.roleModels?.["troop-worker"];
  const label = `troop ${task.id} #${attemptNum}`;
  const spawnReq: SpawnRequest = {
    ownerRunId: host.runId,
    nodeId: `${task.id}:work:${attemptNum}`,
    requestId,
    agent: "troop-worker",
    task: prompt,
    cwd: wtPath,
    context: "fresh",
    label,
    model: roleModel?.model,
    thinking: roleModel?.thinking,
    ...(run.config.subagentTimeoutMs !== undefined
      ? { timeoutMs: run.config.subagentTimeoutMs }
      : {}),
    troopBinding: workerBinding,
    workerExecutionMode: run.config.workerExecutionMode,
  };

  const meta: ActiveWorkerMeta = {
    taskId: task.id,
    attempt: attemptNum,
    requestId,
    startedAt,
    baseIntegrationSha: integrationSha,
    attemptBaseSha,
    contractVersion: run.contractVersion,
  };
  host.sessions.registerWorker(meta, label);
  host.emitStateChange();

  try {
    const { runId: runnerRunId } = await host.runner.spawn(spawnReq);
    host.sessions.attachWorkerRunId(meta, runnerRunId);
    const liveTask = host.store.getTask(task.id);
    if (liveTask && liveTask.status === "running") {
      host.store.updateTask(task.id, { activeRunId: runnerRunId });
    }
    host.appendAudit({
      type: "worker_spawned",
      taskId: task.id,
      attempt: attemptNum,
      requestId,
      runnerRunId,
      agent: "troop-worker",
    });
  } catch (err) {
    host.sessions.unregisterWorker(requestId);
    host.store.revokeAttemptTokens(task.id, attemptNum);
    const msg = err instanceof Error ? err.message : String(err);
    await recordWorkerBounceLocked(
      host,
      host.store.getTask(task.id)!,
      meta,
      "worker_error",
      `Worker spawn failed: ${msg}`,
      undefined,
      undefined,
      attemptBaseSha,
    );
  }
}

export async function handleWorkerTerminalEvent(
  host: ControllerHost,
  event: RunnerEvent,
): Promise<void> {
  await host.withLock(async () => {
    if (host.isClosed()) return;

    const meta = host.sessions.takeActiveWorkerForEvent(event);
    if (!meta) return;

    const task = host.store.getTask(meta.taskId);
    if (!task || task.status !== "running") return;

    host.store.revokeAttemptTokens(task.id, meta.attempt);
    if (event.usage) {
      const totalBudget = host.store.addBudgetUsage(event.usage, false);
      host.appendAudit({
        type: "budget_updated",
        role: "troop-worker",
        runnerRunId: event.runId,
        usage: event.usage,
        totalBudget,
      });
    }

    const contractBlockers = findAttemptProvisionalContractBlockers(
      host.store,
      task.id,
      meta.attempt,
    );
    if (contractBlockers.length > 0) {
      await recordContractBlockedLocked(
        host,
        task,
        meta,
        contractBlockers.map((b) => b.summary).join("\n"),
        event.runId,
        "live",
      );
      host.emitStateChange();
      host.scheduleTick();
      return;
    }

    if (event.type === "stopped") {
      await recordWorkerInterruptedLocked(
        host,
        task,
        meta,
        event.runId,
        event.error ?? "Worker cancelled or interrupted",
        "live",
      );
      host.emitStateChange();
      host.scheduleTick();
      return;
    }

    if (event.type === "failed") {
      await recordWorkerBounceLocked(
        host,
        task,
        meta,
        "worker_error",
        event.error ?? "Worker execution failed",
        event.runId,
        undefined,
        meta.attemptBaseSha,
      );
      host.emitStateChange();
      host.scheduleTick();
      return;
    }

    enqueueCompletedWorkerForMergeLocked(
      host,
      task.id,
      meta.attempt,
      event.runId,
      "live",
    );
    host.emitStateChange();
    host.scheduleTick();
  });
}
