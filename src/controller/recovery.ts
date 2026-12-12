import { RPC_SPAWN_TOOL_CALL_PREFIX } from "../runner/common.ts";
import { isRunTerminal } from "../store.ts";
import type { PauseReason } from "../types.ts";
import { integrationRef } from "../worktree.ts";
import { loadPersistedDraft } from "./contract-lifecycle.ts";
import { commitIntegratedTask } from "./merge-pipeline.ts";
import {
  nextAttemptNumber,
  nowIso,
  type ActiveWorkerMeta,
  type ControllerHost,
} from "./types.ts";
import {
  enqueueCompletedWorkerForMergeLocked,
  findAttemptProvisionalContractBlockers,
  recordContractBlockedLocked,
  recordWorkerInterruptedLocked,
} from "./worker-lifecycle.ts";

/**
 * Cold-start recovery & integrity reconciliation executed when opening an
 * existing run (e.g., after `/reload` or process restart).
 */
export async function reconcileRunOnOpen(host: ControllerHost): Promise<void> {
  await host.worktree.ensureGitExclude();
  await host.worktree.removeScoutWorktree(host.runId);

  host.setCurrentDraft(loadPersistedDraft(host));
  host.loadPersistedDiagnostic();

  const run = host.requireRun();
  if (isRunTerminal(run.status)) {
    host.emitStateChange();
    return;
  }

  const tasks = host.store.listTasks();

  // Prune worktrees & temp attempt refs of already-integrated tasks.
  for (const task of tasks) {
    if (task.status === "integrated") {
      await host.worktree.pruneWorkerWorktree(host.runId, task.id, true);
      await host.worktree.pruneTaskAttemptRefs(host.runId, task.id);
    }
  }

  // Re-pin & verify post-freeze integrity before recovery.
  if (run.contractVersion >= 1) {
    host.store.readContracts(run.contractSha256);
    host.pinFromStore(run, tasks);

    const intRef = integrationRef(host.runId);
    const actualIntSha = await host.worktree.resolveRef(intRef);
    if (!actualIntSha) {
      throw new Error(
        `Integrity check failed: integration ref "${intRef}" is missing for frozen run "${host.runId}"`,
      );
    }

    const verifyingTasks = tasks.filter((t) => t.status === "verifying");
    let splitBrainCompleted = false;
    for (const task of verifyingTasks) {
      if (
        task.candidateCommitSha &&
        (await host.worktree.isAncestor(task.candidateCommitSha, intRef))
      ) {
        await commitIntegratedTask(host, {
          task,
          attemptNum: nextAttemptNumber(task),
          runId: task.activeRunId,
          contractVersion: task.activeContractVersion ?? run.contractVersion,
          baseIntegrationSha: run.expectedIntegrationSha,
          attemptBaseSha: task.attemptBaseSha ?? run.expectedIntegrationSha,
          expectedIntegrationSha: run.expectedIntegrationSha,
          newIntegrationSha: actualIntSha,
          workerHeadSha: task.candidateCommitSha,
          summary: "Recovered post-CAS integration after controller restart",
          startedAt: nowIso(),
          mode: "recovery",
        });
        splitBrainCompleted = true;
      } else {
        await host.worktree.resetVerifyWorktree(
          host.runId,
          actualIntSha,
          run.config,
          { baseCommit: run.baseCommit },
        );
        host.store.updateTask(task.id, {
          status: "queued_for_merge",
          candidateCommitSha: null,
        });
        host.appendAudit({
          type: "recovery_action",
          action: "verifying_rollback_to_queued",
          taskId: task.id,
        });
      }
    }

    const refreshedRun = host.requireRun();
    if (
      !splitBrainCompleted &&
      actualIntSha !== refreshedRun.expectedIntegrationSha
    ) {
      throw new Error(
        `Integrity check failed: "${intRef}" is at ${actualIntSha}, expected ${refreshedRun.expectedIntegrationSha}`,
      );
    }
    const pinned = host.getPinned();
    if (pinned) {
      pinned.expectedIntegrationSha = refreshedRun.expectedIntegrationSha;
    }
  }

  // Install controller bridge (including UDS IPC server in rpc_detached mode)
  // BEFORE probing RunnerAdapter.status() so surviving detached workers can
  // reconnect immediately during startup / reload.
  const preProbeRun = host.requireRun();
  if (!isRunTerminal(preProbeRun.status) && preProbeRun.contractVersion >= 1) {
    await host.bridgeHost.install();
  }

  // Reconcile running tasks via RunnerAdapter.status (listener & bridge ALREADY active!).
  const latestTasks = host.store.listTasks();
  const currentRun = host.requireRun();
  let recoveredContractBlocker = false;

  for (const task of latestTasks) {
    if (task.status !== "running") continue;

    let activeRunId = task.activeRunId;
    if (!activeRunId && task.pendingSpawnRequestId) {
      const probe = await host.runner.status(
        `${RPC_SPAWN_TOOL_CALL_PREFIX}${task.pendingSpawnRequestId}`,
      );
      if (probe.state !== "unknown") {
        activeRunId = probe.runId;
        host.store.updateTask(task.id, { activeRunId });
      }
    }

    const statusSnap = activeRunId
      ? await host.runner.status(activeRunId)
      : { runId: "", state: "unknown" as const };

    const attemptNum = nextAttemptNumber(task);
    const attemptBase = task.attemptBaseSha ?? currentRun.expectedIntegrationSha;
    const contractVersion =
      task.activeContractVersion ?? currentRun.contractVersion;

    if (statusSnap.state === "queued" || statusSnap.state === "running") {
      const meta: ActiveWorkerMeta = {
        taskId: task.id,
        attempt: attemptNum,
        requestId: task.pendingSpawnRequestId ?? `reattached-${task.id}`,
        runnerRunId: activeRunId,
        startedAt: nowIso(),
        baseIntegrationSha: currentRun.expectedIntegrationSha,
        attemptBaseSha: attemptBase,
        contractVersion,
      };
      host.sessions.reattachWorker(
        meta,
        activeRunId,
        `troop ${task.id} #${attemptNum}`,
      );
      host.appendAudit({
        type: "recovery_action",
        action: "reattached_running_worker",
        taskId: task.id,
        details: activeRunId,
      });
    } else if (statusSnap.state === "completed") {
      host.store.revokeAttemptTokens(task.id);
      if (statusSnap.usage) {
        const totalBudget = host.store.addBudgetUsage(statusSnap.usage, false);
        host.appendAudit({
          type: "budget_updated",
          role: "troop-worker",
          runnerRunId: activeRunId ?? statusSnap.runId,
          usage: statusSnap.usage,
          totalBudget,
        });
      }

      const contractBlockers = findAttemptProvisionalContractBlockers(
        host.store,
        task.id,
        attemptNum,
      );
      if (contractBlockers.length > 0) {
        recoveredContractBlocker = true;
        await recordContractBlockedLocked(
          host,
          task,
          {
            attempt: attemptNum,
            startedAt: nowIso(),
            baseIntegrationSha:
              host.getPinned()?.expectedIntegrationSha ??
              currentRun.expectedIntegrationSha,
            attemptBaseSha: attemptBase,
            contractVersion,
          },
          contractBlockers.map((b) => b.summary).join("\n"),
          activeRunId,
          "recovery",
        );
      } else {
        enqueueCompletedWorkerForMergeLocked(
          host,
          task.id,
          attemptNum,
          activeRunId,
          "recovery",
        );
      }
    } else {
      host.store.revokeAttemptTokens(task.id);
      await recordWorkerInterruptedLocked(
        host,
        task,
        {
          attempt: attemptNum,
          startedAt: nowIso(),
          baseIntegrationSha: currentRun.expectedIntegrationSha,
          attemptBaseSha: attemptBase,
          contractVersion,
        },
        task.activeRunId,
        "Worker interrupted by controller restart or /reload",
        "recovery",
      );
    }
  }

  host.applyRecomputedStates();

  // State-specific cold-start status transitions.
  const postRun = host.requireRun();
  if (postRun.status === "running" || postRun.status === "verifying_final") {
    const pauseReason: PauseReason = recoveredContractBlocker
      ? "contract_amendment"
      : "recovered";
    host.store.updateRun({ status: "paused", pauseReason });
    host.appendAudit({
      type: "run_status_changed",
      from: postRun.status,
      to: "paused",
      pauseReason,
      reason: recoveredContractBlocker
        ? "Cold-start recovery with pending contract_blocker"
        : "Cold-start recovery",
    });
  } else if (postRun.status === "scouting") {
    if (host.getCurrentDraft()) {
      host.store.updateRun({ status: "contract_review" });
      host.appendAudit({
        type: "run_status_changed",
        from: "scouting",
        to: "contract_review",
        reason: "Reverted interrupted scouting to prior draft",
      });
    } else {
      host.store.updateRun({ status: "aborted" });
      host.appendAudit({
        type: "run_status_changed",
        from: "scouting",
        to: "aborted",
        reason: "Interrupted scouting with no prior draft",
      });
    }
  }

  host.emitStateChange();
}
