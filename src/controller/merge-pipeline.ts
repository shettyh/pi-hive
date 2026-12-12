import { randomUUID } from "node:crypto";
import {
  VERIFIER_VERDICT_JSON_SCHEMA,
  buildVerifierPrompt,
  selectRetryFailureContext,
  validateVerifierVerdict,
} from "../prompts.ts";
import { arbitrateAttemptProposalsOnIntegrate } from "../proposals.ts";
import { isRunTerminal } from "../store.ts";
import type {
  AttemptOutcome,
  PauseReason,
  SwarmRun,
  TaskNode,
  VerifierVerdict,
} from "../types.ts";
import type { RunVerifyCommandsResult } from "../worktree.ts";
import {
  getVerifyResetConfig,
  nextAttemptNumber,
  nowIso,
  toDelegationToolBudget,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";
import {
  checkCeilingsLocked,
  recordWorkerBounceLocked,
  resetStaleContractTaskInTx,
  verifyPinnedContractsLocked,
  type WorkerBounceOptions,
} from "./worker-lifecycle.ts";

/**
 * Shared post-CAS SQLite commit & pruning routine for both Step 5 integration
 * and split-brain cold-start recovery.
 */
export async function commitIntegratedTask(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    runId: string | undefined;
    contractVersion: number;
    baseIntegrationSha: string;
    attemptBaseSha: string;
    expectedIntegrationSha: string;
    newIntegrationSha: string;
    workerHeadSha: string | undefined;
    summary: string;
    verdict?: VerifierVerdict;
    startedAt: string;
    mode: "live" | "recovery";
  },
): Promise<void> {
  const { task, attemptNum } = args;

  const commit = () => {
    const currentRun = host.requireRun();
    const pinned = host.getPinned();
    const protectedPaths =
      pinned?.protectedPaths ?? currentRun.config.protectedPaths;
    const now = nowIso();

    const result = host.store.transaction(() => {
      host.store.recordAttempt(task.id, {
        attempt: attemptNum,
        runId: args.runId,
        contractVersion: args.contractVersion,
        baseIntegrationSha: args.baseIntegrationSha,
        attemptBaseSha: args.attemptBaseSha,
        verifiedIntegrationSha: args.newIntegrationSha,
        workerHeadSha: args.workerHeadSha,
        outcome: "integrated",
        summary: args.summary,
        verdict: args.verdict,
        startedAt: args.startedAt,
        endedAt: now,
      });
      host.store.updateRun({ expectedIntegrationSha: args.newIntegrationSha });
      host.store.updateTask(task.id, {
        status: "integrated",
        leaseHeld: false,
        candidateCommitSha: null,
        activeRunId: null,
        pendingSpawnRequestId: null,
        integratedContractVersion: args.contractVersion,
      });
      const committedCount = host.store.commitAttemptBlackboard(
        task.id,
        attemptNum,
      );
      host.store.setTaskRetryContext(task.id, null);
      if (host.store.getLastEscalatedTaskId() === task.id) {
        host.store.setLastEscalatedTaskId(null);
      }
      const arbitration = arbitrateAttemptProposalsOnIntegrate(
        host.store,
        host.runId,
        task.id,
        attemptNum,
        {
          proposalPolicy: currentRun.config.proposalPolicy,
          maxProposalDepth: currentRun.config.maxProposalDepth,
          maxProposedTasksPerRun: currentRun.config.maxProposedTasksPerRun,
          protectedPaths: [...protectedPaths],
        },
        { caseInsensitive: host.worktree.caseInsensitive },
      );
      host.applyRecomputedStates();
      return { committedCount, arbitration };
    });

    if (pinned) {
      pinned.expectedIntegrationSha = args.newIntegrationSha;
    }
    host.finalizeProposalArbitrationSideEffects(result.arbitration);

    if (args.mode === "live") {
      host.appendAudit({
        type: "integration_advanced",
        taskId: task.id,
        previousSha: args.expectedIntegrationSha,
        newSha: args.newIntegrationSha,
      });
      host.appendAudit({
        type: "attempt_recorded",
        taskId: task.id,
        attempt: attemptNum,
        outcome: "integrated",
        summary: "Integrated cleanly",
        workerHeadSha: args.workerHeadSha,
        verifiedIntegrationSha: args.newIntegrationSha,
      });
      if (result.committedCount > 0) {
        host.appendAudit({
          type: "blackboard_status_changed",
          taskId: task.id,
          attempt: attemptNum,
          from: "provisional",
          to: "committed",
          count: result.committedCount,
        });
      }
      host.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "integrated",
      });
      host.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "verifying",
        to: "integrated",
      });
      host.emitStateChange();
    }
  };

  if (args.mode === "live") {
    await host.withLock(async () => {
      commit();
    });
  } else {
    commit();
  }

  await host.worktree.pruneWorkerWorktree(host.runId, task.id, true);
  await host.worktree.pruneTaskAttemptRefs(host.runId, task.id);

  if (args.mode === "recovery") {
    host.appendAudit({
      type: "recovery_action",
      action: "split_brain_cas_completed",
      taskId: task.id,
      details: args.newIntegrationSha,
    });
  }
}

async function executeVerifyCommands(
  host: ControllerHost,
  args: {
    phase: "per_merge" | "final";
    taskId?: string;
    verifyWt: string;
    run: SwarmRun;
    targetSha: string;
    taskOwnedPaths?: readonly string[];
    commands: readonly string[];
    signal: AbortSignal;
  },
): Promise<
  | { kind: "blocked"; error: string }
  | { kind: "aborted" }
  | { kind: "ran"; result: RunVerifyCommandsResult }
> {
  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }

  let prov;
  try {
    prov = await host.worktree.provisionWorktreeDeps(
      args.verifyWt,
      args.run.config,
      {
        baseCommit: args.run.baseCommit,
        targetSha: args.targetSha,
        taskOwnedPaths: args.taskOwnedPaths,
        signal: args.signal,
      },
    );
  } catch (err) {
    if (host.isClosed() || args.signal.aborted) {
      return { kind: "aborted" };
    }
    throw err;
  }
  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }
  if (prov.strategy === "blocked") {
    return {
      kind: "blocked",
      error:
        prov.error ??
        (args.phase === "final"
          ? "Dependency provisioning blocked in verifying_final"
          : "Dependency provisioning blocked in <verifyWt>"),
    };
  }

  const verifyRes = await host.worktree.runVerifyCommands(
    args.verifyWt,
    args.commands,
    { signal: args.signal },
  );

  for (const cmdRes of verifyRes.results) {
    host.appendAudit({
      type: "verify_command_finished",
      phase: args.phase,
      ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
      command: cmdRes.command,
      exitCode: cmdRes.exitCode,
      durationMs: cmdRes.durationMs,
      outputSnippet: (cmdRes.stderr || cmdRes.stdout).slice(0, 2000),
      dirtyPaths:
        verifyRes.dirtyPaths.length > 0 ? verifyRes.dirtyPaths : undefined,
    });
  }

  if (host.isClosed() || args.signal.aborted) {
    return { kind: "aborted" };
  }

  return { kind: "ran", result: verifyRes };
}

export async function runMergeLane(
  host: ControllerHost,
  taskId: string,
): Promise<void> {
  const startSnap = await host.withLock(async () => {
    const run = host.requireRun();
    const task = host.store.getTask(taskId);
    if (!task || task.status !== "verifying") return null;
    return { run, task, verifySignal: host.getVerifyAbortSignal() };
  });
  if (!startSnap) return;

  const { run, task, verifySignal } = startSnap;
  const pinned = host.getPinned();
  const expectedIntegrationSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const protectedPaths = pinned?.protectedPaths ?? run.config.protectedPaths;
  const attemptNum = nextAttemptNumber(task);
  const attemptBaseSha = task.attemptBaseSha ?? expectedIntegrationSha;
  const meta: ActiveWorkerMeta = {
    taskId: task.id,
    attempt: attemptNum,
    requestId: task.pendingSpawnRequestId ?? `merge-${task.id}-${attemptNum}`,
    runnerRunId: task.activeRunId,
    startedAt: nowIso(),
    baseIntegrationSha: expectedIntegrationSha,
    attemptBaseSha,
    contractVersion: task.activeContractVersion ?? run.contractVersion,
  };

  const verifyResetConfig = getVerifyResetConfig(run, pinned);
  const resetVerifyClean = async () => {
    await host.worktree.resetVerifyWorktree(
      host.runId,
      expectedIntegrationSha,
      verifyResetConfig,
      { baseCommit: run.baseCommit },
    );
  };

  const bounceVerifyingTask = async (
    outcome: Exclude<
      AttemptOutcome,
      "integrated" | "interrupted" | "contract_blocked"
    >,
    summary: string,
    opts: WorkerBounceOptions,
  ): Promise<void> => {
    await host.withLock(async () => {
      const live = host.store.getTask(task.id);
      if (!live || live.status !== "verifying") return;
      await recordWorkerBounceLocked(
        host,
        live,
        meta,
        outcome,
        summary,
        task.activeRunId,
        {
          verifiedIntegrationSha: expectedIntegrationSha,
          keepWorktreeOnFailure: true,
          ...opts,
        },
      );
      host.emitStateChange();
    });
  };

  // Stale-contract defense-in-depth check before Step 0.
  if (
    task.activeContractVersion !== undefined &&
    task.activeContractVersion < run.contractVersion
  ) {
    await host.withLock(async () => {
      const staleSummary = `Stale contractVersion v${task.activeContractVersion} < v${run.contractVersion}`;
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        expectedIntegrationSha,
      );
      host.store.transaction(() => {
        resetStaleContractTaskInTx(
          host.store,
          task,
          attemptNum,
          meta.contractVersion,
          expectedIntegrationSha,
          staleSummary,
          `Contract amended to v${run.contractVersion}; prior work under v${task.activeContractVersion} was reset cleanly.`,
          nowIso(),
        );
        host.applyRecomputedStates();
      });
      host.appendAudit({
        type: "attempt_recorded",
        taskId: task.id,
        attempt: attemptNum,
        outcome: "contract_blocked",
        summary: staleSummary,
        verifiedIntegrationSha: expectedIntegrationSha,
      });
      if (task.leaseHeld) {
        host.appendAudit({
          type: "lease_released",
          taskId: task.id,
          ownedPaths: [...task.ownedPaths],
          reason: "stale_contract_version",
        });
      }
      host.emitStateChange();
    });
    return;
  }

  // ---- Step 0: Worker Snapshot & No-op Guard ----
  const priorRetry = selectRetryFailureContext(task, run.contractVersion);
  const lastFailedAttempt =
    priorRetry.kind === "failed_attempt" ? priorRetry.attempt : undefined;

  const snap = await host.worktree.snapshotWorkerWorktree({
    runId: host.runId,
    taskId: task.id,
    attemptBaseSha,
    expectedIntegrationSha,
    contractVersion: run.contractVersion,
    lastFailedAttempt: lastFailedAttempt
      ? {
          attemptBaseSha: lastFailedAttempt.attemptBaseSha,
          verifiedIntegrationSha: lastFailedAttempt.verifiedIntegrationSha,
          contractVersion: lastFailedAttempt.contractVersion,
        }
      : undefined,
  });

  if (!snap.ok) {
    await bounceVerifyingTask("worker_error", snap.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
    });
    return;
  }

  if (!snap.hasDiff) {
    await bounceVerifyingTask(
      "worker_error",
      "Worker produced an empty diff relative to integration merge-base",
      {
        workerHeadSha: snap.workerHeadSha,
        rollbackTargetSha: attemptBaseSha,
      },
    );
    return;
  }

  // ---- Step 1: Strict Scope Check ----
  const scope = await host.worktree.checkScope(
    snap.mergeBaseSha,
    snap.workerHeadSha,
    task.ownedPaths,
    protectedPaths,
  );

  if (!scope.ok) {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    const summary = scope.violations
      .map((v) => `${v.path} (${v.reason}): ${v.detail}`)
      .join("\n");
    await bounceVerifyingTask("scope_violation", summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
      retryContext: {
        attemptRef: ref,
        violatingPaths: scope.violations.map((v) => v.path),
      },
    });
    return;
  }

  // ---- Step 2: Candidate Squash Merge in <verifyWt> ----
  const cand = await host.worktree.createCandidateCommit({
    runId: host.runId,
    taskId: task.id,
    workerHeadSha: snap.workerHeadSha,
    expectedIntegrationSha,
    ownedPaths: task.ownedPaths,
    protectedPaths,
    config: verifyResetConfig,
    baseCommit: run.baseCommit,
  });

  if (cand.status === "conflict") {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    await bounceVerifyingTask("rebase_conflict", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: expectedIntegrationSha,
      updateAttemptBaseSha: expectedIntegrationSha,
      retryContext: {
        attemptRef: ref,
        conflictingPaths: cand.conflictingPaths,
        conflictDiff: cand.summary,
      },
    });
    return;
  }

  if (cand.status === "empty") {
    await bounceVerifyingTask("worker_error", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
    });
    return;
  }

  if (cand.status === "scope_violation") {
    const ref = await host.worktree.pinAttemptRef(
      host.runId,
      task.id,
      attemptNum,
      snap.workerHeadSha,
    );
    await bounceVerifyingTask("scope_violation", cand.summary, {
      workerHeadSha: snap.workerHeadSha,
      rollbackTargetSha: attemptBaseSha,
      retryContext: {
        attemptRef: ref,
        violatingPaths: cand.violations.map((v) => v.path),
      },
    });
    return;
  }

  const { candidateCommitSha, diffText } = cand;
  const verifyWt = host.worktree.verifyWorktreePath(host.runId);

  // ---- Step 3: Deterministic Per-Merge Checks ----
  const pinnedFlags = pinned?.taskFlags.get(task.id);
  const taskVerifyCmds = pinnedFlags?.verifyCommands ?? task.verifyCommands ?? [];
  const skipPerMerge =
    pinnedFlags?.skipPerMergeVerify ?? Boolean(task.skipPerMergeVerify);
  const perMergeCmds = skipPerMerge
    ? []
    : (pinned?.perMergeVerifyCommands ?? run.config.perMergeVerifyCommands);
  const allStep3Cmds = [...taskVerifyCmds, ...perMergeCmds];

  if (allStep3Cmds.length > 0) {
    const execRes = await executeVerifyCommands(host, {
      phase: "per_merge",
      taskId: task.id,
      verifyWt,
      run,
      targetSha: candidateCommitSha,
      taskOwnedPaths: task.ownedPaths,
      commands: allStep3Cmds,
      signal: verifySignal,
    });

    if (execRes.kind === "blocked") {
      await resetVerifyClean();
      throw new Error(execRes.error);
    }
    if (execRes.kind === "aborted") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: "Step 3 verification aborted",
        });
        host.emitStateChange();
      });
      return;
    }

    const verifyRes = execRes.result;
    if (!verifyRes.ok) {
      const failedCmd = verifyRes.failedCommand;
      const output = failedCmd
        ? [failedCmd.stdout.trim(), failedCmd.stderr.trim()]
            .filter(Boolean)
            .join("\n")
        : `Verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
      const summary = failedCmd
        ? `Command "${failedCmd.command}" failed (exit ${failedCmd.exitCode}):\n${output}`
        : output;

      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        candidateCommitSha,
      );
      await resetVerifyClean();
      await bounceVerifyingTask("verify_cmd_failed", summary, {
        workerHeadSha: snap.workerHeadSha,
        updateAttemptBaseSha: candidateCommitSha,
        retryContext: {
          failedCommand: failedCmd?.command,
          exitCode: failedCmd?.exitCode,
          commandOutput: output,
          dirtyPaths: verifyRes.dirtyPaths,
        },
      });
      return;
    }
  }

  // ---- Step 4: Fresh-Context Adversarial Review ----
  const skipVerifier =
    !run.config.requireFreshVerifier ||
    (pinnedFlags?.skipVerifier ?? Boolean(task.skipVerifier));

  let finalVerdict: VerifierVerdict | undefined;

  if (!skipVerifier) {
    const reviewOutcome = await runFreshVerifierStep(host, {
      task,
      attemptNum,
      verifyWt,
      diffText,
      stepAbortSignal: verifySignal,
    });

    if (reviewOutcome.kind === "return_to_queue_and_pause") {
      await resetVerifyClean();
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: reviewOutcome.diagnostic,
        });
        if (reviewOutcome.pauseReason === "verifier_escalation") {
          host.store.setLastEscalatedTaskId(task.id);
        }
        if (reviewOutcome.diagnostic) {
          host.setLastDiagnostic(reviewOutcome.diagnostic);
        }
        if (!isRunTerminal(host.requireRun().status)) {
          host.initiateDrainPauseLocked(
            reviewOutcome.pauseReason,
            reviewOutcome.diagnostic,
          );
        }
        host.emitStateChange();
      });
      return;
    }

    if (reviewOutcome.kind === "rejected") {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        candidateCommitSha,
      );
      await resetVerifyClean();
      const summary = reviewOutcome.verdict.blockers
        .map((b) => `[${b.category}] ${b.path}: ${b.description}`)
        .join("\n");
      await bounceVerifyingTask("verifier_rejected", summary, {
        workerHeadSha: snap.workerHeadSha,
        verdict: reviewOutcome.verdict,
        updateAttemptBaseSha: candidateCommitSha,
        retryContext: { diffSummary: diffText.slice(0, 4000) },
      });
      return;
    }

    finalVerdict = reviewOutcome.verdict;
  }

  // ---- Step 5: Atomic CAS Integration ----
  const step5Disposition = await host.withLock<
    "proceed" | "aborted" | "skip"
  >(async () => {
    if (host.isClosed()) {
      return "skip";
    }
    const liveRun = host.requireRun();
    const live = host.store.getTask(task.id);
    if (!live || live.status !== "verifying") {
      return "skip";
    }
    if (verifySignal.aborted || isRunTerminal(liveRun.status)) {
      return "aborted";
    }
    host.store.updateTask(task.id, { candidateCommitSha });
    return "proceed";
  });

  if (step5Disposition !== "proceed") {
    if (!host.isClosed()) {
      await resetVerifyClean();
    }
    if (step5Disposition === "aborted") {
      await host.withLock(async () => {
        if (host.isClosed()) return;
        const liveRun = host.requireRun();
        const live = host.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        if (isRunTerminal(liveRun.status)) return;
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "task_status_changed",
          taskId: task.id,
          from: "verifying",
          to: "queued_for_merge",
          reason: "Step 5 integration aborted before CAS",
        });
        host.emitStateChange();
      });
    }
    return;
  }

  const cas = await host.worktree.advanceIntegrationRefCas(
    host.runId,
    candidateCommitSha,
    expectedIntegrationSha,
  );
  if (!cas.ok) {
    await resetVerifyClean();
    await host.withLock(async () => {
      const live = host.store.getTask(task.id);
      if (live && live.status === "verifying") {
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
      }
      host.appendAudit({
        type: "error",
        scope: "cas_integration",
        taskId: task.id,
        message: cas.error ?? "CAS integration ref update failed",
      });
      host.initiateDrainPauseLocked(
        "recovered",
        cas.error ?? "Integration ref diverged unexpectedly during CAS",
      );
      host.emitStateChange();
    });
    return;
  }

  await commitIntegratedTask(host, {
    task,
    attemptNum,
    runId: task.activeRunId,
    contractVersion: meta.contractVersion,
    baseIntegrationSha: meta.baseIntegrationSha,
    attemptBaseSha,
    expectedIntegrationSha,
    newIntegrationSha: candidateCommitSha,
    workerHeadSha: snap.workerHeadSha,
    summary: "Integrated cleanly onto integration branch",
    verdict: finalVerdict,
    startedAt: meta.startedAt,
    mode: "live",
  });
}

async function runFreshVerifierStep(
  host: ControllerHost,
  args: {
    task: TaskNode;
    attemptNum: number;
    verifyWt: string;
    diffText: string;
    stepAbortSignal: AbortSignal;
  },
): Promise<
  | { kind: "passed"; verdict: VerifierVerdict }
  | { kind: "rejected"; verdict: VerifierVerdict }
  | {
      kind: "return_to_queue_and_pause";
      pauseReason: PauseReason;
      diagnostic: string;
    }
> {
  const { task, attemptNum, verifyWt, diffText, stepAbortSignal } = args;
  const priorRejected = [...task.attempts]
    .reverse()
    .find((a) => a.outcome === "verifier_rejected" && a.verdict)?.verdict;

  const maxRetries = host.requireRun().config.maxVerifierRetries;
  let schemaFeedback: string | undefined;

  const isInterrupted = () =>
    host.isClosed() ||
    stepAbortSignal.aborted ||
    host.getPendingDrainPauseReason() !== null ||
    isRunTerminal(host.requireRun().status);

  for (let retry = 0; retry <= maxRetries; retry++) {
    if (isInterrupted()) {
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: host.getPendingDrainPauseReason() ?? "user",
        diagnostic: `troop-verifier interrupted for task "${task.id}"`,
      };
    }

    const preCheck = await host.withLock(async () => {
      const currentRun = host.requireRun();
      const ceiling = checkCeilingsLocked(currentRun);
      if (ceiling) return { blocked: ceiling as PauseReason };

      const contractsMarkdown = verifyPinnedContractsLocked(host);
      const allTasks = host.store.listTasks();
      const blackboardEntries = host.store.readBlackboard({
        callerTaskId: task.id,
        callerAttempt: attemptNum,
      });
      const pendingProposals = host.store.listProposals({
        status: "pending",
        taskId: task.id,
        attempt: attemptNum,
      });
      host.store.addBudgetUsage(undefined, true);
      return {
        blocked: null,
        run: currentRun,
        contractsMarkdown,
        allTasks,
        blackboardEntries,
        pendingProposals,
      };
    });

    if (preCheck.blocked) {
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: preCheck.blocked,
        diagnostic:
          preCheck.blocked === "budget_exceeded"
            ? "Budget ceiling reached before spawning troop-verifier"
            : "Spawn ceiling reached before spawning troop-verifier",
      };
    }

    const prompt = buildVerifierPrompt({
      run: preCheck.run!,
      task,
      contractsMarkdown: preCheck.contractsMarkdown!,
      allTasks: preCheck.allTasks!,
      blackboardEntries: preCheck.blackboardEntries!,
      diffText,
      subdirPrefix: host.worktree.subdirPrefix,
      priorVerdict: priorRejected,
      schemaFeedback,
      pendingProposals: preCheck.pendingProposals,
    });

    const roleModel = preCheck.run!.config.roleModels?.["troop-verifier"];
    const verifierToolBudget = toDelegationToolBudget(
      preCheck.run!.config.verifierToolBudget,
    );
    const event = await host.sessions.runDelegation({
      ownerRunId: host.runId,
      nodeId: `${task.id}:verify:${attemptNum}:${retry}`,
      requestId: randomUUID(),
      agent: "troop-verifier",
      task: prompt,
      cwd: verifyWt,
      context: "fresh",
      label: `troop verify ${task.id} #${attemptNum}${retry > 0 ? ` (retry ${retry})` : ""}`,
      model: roleModel?.model,
      thinking: roleModel?.thinking,
      ...(preCheck.run!.config.subagentTimeoutMs !== undefined
        ? { timeoutMs: preCheck.run!.config.subagentTimeoutMs }
        : {}),
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
      ...(verifierToolBudget !== undefined
        ? { toolBudget: verifierToolBudget }
        : {}),
    });

    if (event.usage) {
      await host.withLock(async () => {
        const totalBudget = host.store.addBudgetUsage(event.usage, false);
        host.appendAudit({
          type: "budget_updated",
          role: "troop-verifier",
          runnerRunId: event.runId,
          usage: event.usage!,
          totalBudget,
        });
      });
    }

    if (event.type !== "completed") {
      if (isInterrupted()) {
        return {
          kind: "return_to_queue_and_pause",
          pauseReason: host.getPendingDrainPauseReason() ?? "user",
          diagnostic: `troop-verifier stopped for task "${task.id}": ${event.error ?? event.type}`,
        };
      }
      schemaFeedback = `Verifier run ended with "${event.type}": ${event.error ?? "unknown error"}`;
      if (retry < maxRetries) continue;
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: "verifier_error",
        diagnostic: `troop-verifier failed for task "${task.id}": ${schemaFeedback}`,
      };
    }

    const validated = validateVerifierVerdict(
      event.structuredOutput,
      task.ownedPaths,
      { caseInsensitive: host.worktree.caseInsensitive },
    );
    if (!validated.ok) {
      schemaFeedback = validated.errors.join("\n");
      if (retry < maxRetries) continue;
      return {
        kind: "return_to_queue_and_pause",
        pauseReason: "verifier_error",
        diagnostic: `troop-verifier returned invalid VerifierVerdict for task "${task.id}" after ${retry + 1} attempt(s):\n${schemaFeedback}`,
      };
    }

    const verdict = validated.value;
    host.appendAudit({
      type: "verifier_verdict",
      taskId: task.id,
      attempt: attemptNum,
      verdict,
      verifierRetry: retry,
    });

    if (verdict.pass) {
      return { kind: "passed", verdict };
    }

    if (verdict.escalation) {
      const esc = verdict.escalation;
      const pauseReason: PauseReason =
        esc.kind === "contract_gap"
          ? "contract_amendment"
          : "verifier_escalation";
      const detail = [
        `Verifier escalated task "${task.id}" (${esc.kind}): ${esc.summary}`,
        esc.upstreamTaskId ? `Upstream task: ${esc.upstreamTaskId}` : "",
        esc.affectedPaths?.length
          ? `Affected paths: ${esc.affectedPaths.join(", ")}`
          : "",
      ]
        .filter(Boolean)
        .join("\n");

      await host.withLock(async () => {
        host.store.postBlackboardEntry({
          taskId: "controller",
          kind: "warning",
          summary: detail.slice(0, 2000),
          paths: esc.affectedPaths,
        });
      });

      return { kind: "return_to_queue_and_pause", pauseReason, diagnostic: detail };
    }

    return { kind: "rejected", verdict };
  }

  return {
    kind: "return_to_queue_and_pause",
    pauseReason: "verifier_error",
    diagnostic: `troop-verifier exhausted retries for task "${task.id}"`,
  };
}

export async function runFinalVerification(
  host: ControllerHost,
): Promise<void> {
  const run = host.requireRun();
  const pinned = host.getPinned();
  const verifySignal = host.getVerifyAbortSignal();
  const expectedSha =
    pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
  const finalCmds =
    pinned?.finalVerifyCommands ?? run.config.finalVerifyCommands;
  const verifyConfig = getVerifyResetConfig(run, pinned);

  const resetVerifyClean = async () => {
    if (host.isClosed()) return;
    try {
      await host.worktree.resetVerifyWorktree(
        host.runId,
        expectedSha,
        verifyConfig,
        { baseCommit: run.baseCommit },
      );
    } catch {
      // Best-effort cleanup of <verifyWt> when aborted or closing.
    }
  };

  const pauseFinalVerificationOnAbort = async () => {
    await resetVerifyClean();
    await host.withLock(async () => {
      if (host.isClosed()) return;
      const live = host.requireRun();
      if (live.status !== "verifying_final") return;
      const reason = host.getPendingDrainPauseReason() ?? "user";
      host.setPendingDrainPauseReason(null);
      host.transitionToPausedLocked(reason);
    });
  };

  const verifyWt = await host.worktree.resetVerifyWorktree(
    host.runId,
    expectedSha,
    verifyConfig,
    { baseCommit: run.baseCommit },
  );

  if (host.isClosed() || verifySignal.aborted) {
    await pauseFinalVerificationOnAbort();
    return;
  }

  if (finalCmds.length > 0) {
    const execRes = await executeVerifyCommands(host, {
      phase: "final",
      verifyWt,
      run,
      targetSha: expectedSha,
      commands: finalCmds,
      signal: verifySignal,
    });

    if (execRes.kind === "blocked") {
      await host.withLock(async () => {
        host.setLastDiagnostic(execRes.error);
        host.transitionToPausedLocked("final_verify_failed");
      });
      return;
    }
    if (execRes.kind === "aborted") {
      await pauseFinalVerificationOnAbort();
      return;
    }

    const verifyRes = execRes.result;
    if (!verifyRes.ok) {
      const failed = verifyRes.failedCommand;
      const diag = failed
        ? `Final verification command "${failed.command}" failed (exit ${failed.exitCode}):\n${[failed.stdout.trim(), failed.stderr.trim()].filter(Boolean).join("\n")}`
        : `Final verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
      await host.withLock(async () => {
        host.setLastDiagnostic(diag);
        host.transitionToPausedLocked("final_verify_failed");
      });
      return;
    }
  }

  await host.withLock(async () => {
    if (host.isClosed()) return;
    const live = host.requireRun();
    if (live.status !== "verifying_final") return;
    if (verifySignal.aborted) {
      const reason = host.getPendingDrainPauseReason() ?? "user";
      host.setPendingDrainPauseReason(null);
      host.transitionToPausedLocked(reason);
      return;
    }
    await host.completeRunLocked();
  });
}
