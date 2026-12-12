import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_PROTECTED_PATHS,
  assertValidId,
  generateRunId,
} from "../config.ts";
import {
  isMergeEligible,
  recomputeTaskStates,
  selectNextMergeTask,
} from "../dag.ts";
import { writeFileAtomic } from "../io.ts";
import {
  admitProposalInTransaction,
  buildProposalDiagnostics,
  type ProposalArbitrationResult,
} from "../proposals.ts";
import { TroopStore, findActiveRun, isRunTerminal } from "../store.ts";
import type {
  ApplyAmendmentResult,
  ContractAmendmentDraft,
  PauseReason,
  ProposalSpliceDiagnostics,
  ProposalStatus,
  ProposedTask,
  RunConfig,
  RunnerAdapter,
  ScoutDraft,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopEvent,
  TroopStatusSnapshot,
} from "../types.ts";
import {
  WorktreeManager,
  integrationRef,
  taskBranch,
  taskRef,
  type ApplyIntegrationMode,
  type ApplyIntegrationResult,
  type DiffStatAndPatchResult,
} from "../worktree.ts";
import { WorkerBridgeHost } from "./bridge-host.ts";
import {
  applyContractAmendment,
  applyDiagnosisDraft,
  approveAndFreezeContract,
  diagnoseRun,
  draftContractAmendment,
  listStaleTasksForAmendment,
  persistDraft,
  rescoutContract,
  runScoutSession,
} from "./contract-lifecycle.ts";
import { runFinalVerification, runMergeLane } from "./merge-pipeline.ts";
import { reconcileRunOnOpen } from "./recovery.ts";
import { RunnerSessionTracker } from "./runner-sessions.ts";
import {
  isSettledRunStatus,
  makePinnedTaskFlags,
  nextAttemptNumber,
  nowIso,
  type AddTaskInput,
  type ApplyAmendmentOptions,
  type ApplyDiagnosisOptions,
  type ApproveProposalOptions,
  type AuditEventPayload,
  type CleanOptions,
  type ControllerHost,
  type PauseOptions,
  type PinnedRunIntegrity,
  type PinnedTaskFlags,
  type ResumeOptions,
  type SkipTaskOptions,
  type TroopControllerOptions,
} from "./types.ts";
import {
  dispatchReadyTasksLocked,
  handleWorkerTerminalEvent,
} from "./worker-lifecycle.ts";

const LAST_DIAGNOSTIC_FILENAME = "last-diagnostic.txt";
const DEFAULT_AUDIT_LOGS_LIMIT = 20;
const MAX_AUDIT_LOGS_LIMIT = 200;

function formatElapsedDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m${String(secs).padStart(2, "0")}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h${String(remMins).padStart(2, "0")}m`;
}

export class TroopController {
  readonly runId: string;
  readonly repoRoot: string;
  readonly store: TroopStore;
  readonly worktree: WorktreeManager;
  readonly runner: RunnerAdapter;

  private readonly onStateChange?: (snapshot: TroopStatusSnapshot) => void;
  private readonly onAlert?: (
    message: string,
    level: "info" | "warning" | "error",
  ) => void;

  private readonly sessions: RunnerSessionTracker;
  private readonly bridgeHost: WorkerBridgeHost;
  private readonly host: ControllerHost;

  private lockChain: Promise<void> = Promise.resolve();
  private pinned?: PinnedRunIntegrity;
  private currentDraft?: ScoutDraft;
  private lastDiagnostic?: string;

  private mergeLanePromise: Promise<void> | null = null;
  private finalVerifyPromise: Promise<void> | null = null;
  private pendingDrainPauseReason: PauseReason | null = null;
  private verifyAbortController = new AbortController();
  private tickScheduled = false;
  private closed = false;
  private settledWaiters: Array<(run: SwarmRun) => void> = [];

  private constructor(
    runId: string,
    store: TroopStore,
    worktree: WorktreeManager,
    opts: TroopControllerOptions,
  ) {
    this.runId = runId;
    this.repoRoot = worktree.repoRoot;
    this.store = store;
    this.worktree = worktree;
    this.runner = opts.runner;
    this.onStateChange = opts.onStateChange;
    this.onAlert = opts.onAlert;

    this.sessions = new RunnerSessionTracker({
      runner: opts.runner,
      pollIntervalMs: opts.reattachedWorkerPollIntervalMs,
      isClosed: () => this.closed,
      getStallConfig: () => {
        if (this.closed) return { stallTimeoutMs: 0, isRpcDetached: false };
        try {
          const cfg = this.store.getRun()?.config;
          return {
            stallTimeoutMs: cfg?.stallTimeoutMs ?? 0,
            isRpcDetached: cfg?.workerExecutionMode === "rpc_detached",
          };
        } catch {
          return { stallTimeoutMs: 0, isRpcDetached: false };
        }
      },
      onWorkerTerminal: (event) => {
        void handleWorkerTerminalEvent(this.host, event).catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          this.appendAudit({ type: "error", scope: "worker_event", message: msg });
          this.emitAlert(`Worker event error: ${msg}`, "error");
        });
      },
      onActivityChange: () => {
        this.emitStateChange();
      },
      onStallDetected: (info) => {
        const idleSec = Math.max(1, Math.round(info.idleMs / 1000));
        const elapsedStr = formatElapsedDuration(info.elapsedMs);
        const detailParts = [`running ${elapsedStr}`];
        if (info.currentAction) {
          detailParts.push(`last action: ${info.currentAction}`);
        }
        const targetDesc = info.taskId
          ? `${info.label} (${info.role}, task "${info.taskId}")`
          : `${info.label} (${info.role})`;
        this.appendAudit({
          type: "stall_detected",
          role: info.role,
          taskId: info.taskId,
          requestId: info.requestId,
          runnerRunId: info.runnerRunId,
          idleMs: info.idleMs,
        });
        const steerHint =
          info.role === "troop-worker" &&
          info.isRpcDetached &&
          this.runner.supportsSteer &&
          info.taskId
            ? `Use /troop inspect ${info.taskId}, /troop steer ${info.taskId} "<message>", /troop pause --stop-active to cancel and retry, or /troop abort.`
            : info.taskId
              ? `Use /troop inspect ${info.taskId}, /troop pause --stop-active to cancel and retry, or /troop abort.`
              : `Use /troop pause --stop-active to cancel and retry, or /troop abort.`;
        this.emitAlert(
          `Stall detected: ${targetDesc} has been quiet for ${idleSec}s (${detailParts.join(", ")}). ${steerHint}`,
          "warning",
        );
      },
    });

    this.bridgeHost = new WorkerBridgeHost({
      runId,
      repoRoot: worktree.repoRoot,
      store,
      worktree,
      requireRun: () => this.requireRun(),
      touchTaskActivity: (taskId) => this.sessions.touchTaskActivity(taskId),
      appendAudit: (payload) => this.appendAudit(payload),
      emitStateChange: () => this.emitStateChange(),
      emitAlert: (msg, level) => this.emitAlert(msg, level),
      onContractBlockerPosted: () => {
        this.pendingDrainPauseReason = "contract_amendment";
      },
    });

    this.host = {
      runId: this.runId,
      repoRoot: this.repoRoot,
      store: this.store,
      worktree: this.worktree,
      runner: this.runner,
      sessions: this.sessions,
      bridgeHost: this.bridgeHost,
      isClosed: () => this.closed,
      withLock: (fn) => this.withLock(fn),
      requireRun: () => this.requireRun(),
      getPinned: () => this.pinned,
      pinFromStore: (run, tasks) => this.pinFromStore(run, tasks),
      pinTaskFlags: (task) => this.pinTaskFlags(task),
      getCurrentDraft: () => this.currentDraft,
      setCurrentDraft: (draft) => {
        this.currentDraft = draft;
      },
      getLastDiagnostic: () => this.lastDiagnostic,
      setLastDiagnostic: (diag) => this.setLastDiagnostic(diag),
      loadPersistedDiagnostic: () => this.loadPersistedDiagnostic(),
      getPendingDrainPauseReason: () => this.pendingDrainPauseReason,
      setPendingDrainPauseReason: (reason) => {
        this.pendingDrainPauseReason = reason;
      },
      getVerifyAbortSignal: () => this.verifyAbortController.signal,
      applyRecomputedStates: () => this.applyRecomputedStates(),
      appendAudit: (payload) => this.appendAudit(payload),
      emitStateChange: () => this.emitStateChange(),
      emitAlert: (msg, level) => this.emitAlert(msg, level),
      scheduleTick: () => this.scheduleTick(),
      startLoop: () => this.startLoop(),
      completeRunLocked: () => this.completeRunLocked(),
      initiateDrainPauseLocked: (reason, msg) =>
        this.initiateDrainPauseLocked(reason, msg),
      transitionToPausedLocked: (reason) =>
        this.transitionToPausedLocked(reason),
      finalizeProposalArbitrationSideEffects: (arb) =>
        this.finalizeProposalArbitrationSideEffects(arb),
    };
  }

  // -------------------------------------------------------------------------
  // Static Constructors
  // -------------------------------------------------------------------------

  private static async resolveWorktreeManager(
    opts: TroopControllerOptions,
  ): Promise<WorktreeManager> {
    return opts.worktreeManager ?? WorktreeManager.create(opts.cwd ?? opts.repoRoot);
  }

  static async startScout(
    goal: string,
    opts: TroopControllerOptions & { config?: Partial<RunConfig> },
  ): Promise<{ controller: TroopController; draft: ScoutDraft }> {
    const trimmedGoal = goal.trim();
    if (!trimmedGoal) {
      throw new Error("Goal must be a non-empty string");
    }

    const worktree = await TroopController.resolveWorktreeManager(opts);
    const active = findActiveRun(worktree.repoRoot);
    if (active) {
      throw new Error(
        `Active pi-troop run "${active.id}" (${active.status}) already exists in ${worktree.repoRoot}. Use /troop status, /troop resume, or /troop abort first.`,
      );
    }

    await worktree.ensureGitExclude();
    const runId = generateRunId();
    const store = new TroopStore(worktree.repoRoot, runId);
    const controller = new TroopController(runId, store, worktree, opts);

    const run = store.createRun({
      goal: trimmedGoal,
      baseCommit: worktree.headCommit,
      config: opts.config,
      status: "scouting",
      contractVersion: 0,
      contractSha256: "",
    });
    controller.appendAudit({
      type: "run_created",
      goal: trimmedGoal,
      baseCommit: run.baseCommit,
    });

    try {
      const draft = await runScoutSession(controller.host, {
        commitSha: run.baseCommit,
        goal: trimmedGoal,
        mode: "initial",
      });
      persistDraft(controller.host, draft);
      store.writeContracts(draft.contractsMarkdown);
      store.updateRun({ status: "contract_review" });
      controller.appendAudit({
        type: "run_status_changed",
        from: "scouting",
        to: "contract_review",
      });
      controller.emitStateChange();
      return { controller, draft };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      store.updateRun({ status: "aborted" });
      controller.appendAudit({
        type: "run_status_changed",
        from: "scouting",
        to: "aborted",
        reason: `Scout failed: ${msg}`,
      });
      controller.appendAudit({ type: "error", scope: "scouting", message: msg });
      controller.emitStateChange();
      await controller.shutdown();
      throw err;
    }
  }

  static async openActive(
    opts: TroopControllerOptions,
  ): Promise<TroopController | null> {
    const worktree = await TroopController.resolveWorktreeManager(opts);
    const active = findActiveRun(worktree.repoRoot);
    if (!active) return null;
    return TroopController.openRun(active.id, {
      ...opts,
      worktreeManager: worktree,
    });
  }

  static async openRun(
    runId: string,
    opts: TroopControllerOptions,
  ): Promise<TroopController> {
    assertValidId(runId, "runId");
    const worktree = await TroopController.resolveWorktreeManager(opts);
    const store = new TroopStore(worktree.repoRoot, runId);
    if (!store.getRun()) {
      store.close();
      throw new Error(`Run "${runId}" does not exist in ${worktree.repoRoot}`);
    }

    const controller = new TroopController(runId, store, worktree, opts);
    try {
      await reconcileRunOnOpen(controller.host);
    } catch (err) {
      await controller.shutdown();
      throw err;
    }
    return controller;
  }

  // -------------------------------------------------------------------------
  // Contract Review, Diagnosis & Amendments (Delegated)
  // -------------------------------------------------------------------------

  getDraft(): ScoutDraft | undefined {
    return this.currentDraft;
  }

  rescout(feedback: string): Promise<ScoutDraft> {
    return rescoutContract(this.host, feedback);
  }

  approveAndFreeze(
    draft: ScoutDraft,
    overrides?: Partial<RunConfig>,
  ): Promise<SwarmRun> {
    return approveAndFreezeContract(this.host, draft, overrides);
  }

  diagnose(): Promise<ScoutDraft> {
    return diagnoseRun(this.host);
  }

  applyDiagnosis(
    draft: ScoutDraft,
    opts?: ApplyDiagnosisOptions,
  ): Promise<TaskNode[]> {
    return applyDiagnosisDraft(this.host, draft, opts);
  }

  listStaleTasksForAmendment(): TaskNode[] {
    return listStaleTasksForAmendment(this.host);
  }

  draftAmendment(feedback?: string): Promise<ContractAmendmentDraft> {
    return draftContractAmendment(this.host, feedback);
  }

  applyAmendment(
    draft: ContractAmendmentDraft,
    opts?: ApplyAmendmentOptions,
  ): Promise<ApplyAmendmentResult> {
    return applyContractAmendment(this.host, draft, opts);
  }

  // -------------------------------------------------------------------------
  // Scheduling Loop & Settling
  // -------------------------------------------------------------------------

  async startLoop(): Promise<void> {
    await this.tick();
  }

  async tick(): Promise<void> {
    await this.withLock(async () => {
      if (this.closed) return;
      const run = this.requireRun();
      if (run.status !== "running") {
        this.maybeResolveSettled(run);
        return;
      }

      this.applyRecomputedStates();

      // 1. Unless draining toward a pause, start serialized merge lane and dispatch ready workers.
      if (!this.pendingDrainPauseReason) {
        if (!this.mergeLanePromise) {
          const nextMerge = selectNextMergeTask(this.store.listTasks());
          if (nextMerge) {
            this.store.updateTask(nextMerge.id, { status: "verifying" });
            this.appendAudit({
              type: "task_status_changed",
              taskId: nextMerge.id,
              from: "queued_for_merge",
              to: "verifying",
            });
            this.emitStateChange();
            const mergeTaskId = nextMerge.id;
            this.mergeLanePromise = runMergeLane(this.host, mergeTaskId)
              .catch(async (err) => {
                if (this.closed) return;
                const msg = err instanceof Error ? err.message : String(err);
                try {
                  const liveRun = this.requireRun();
                  const intSha =
                    this.pinned?.expectedIntegrationSha ??
                    liveRun.expectedIntegrationSha;
                  await this.worktree.resetVerifyWorktree(
                    this.runId,
                    intSha,
                    liveRun.config,
                    { baseCommit: liveRun.baseCommit },
                  );
                } catch {
                  // Best-effort verify worktree reset on unexpected merge-lane error.
                }
                await this.withLock(async () => {
                  if (this.closed) return;
                  const liveTask = this.store.getTask(mergeTaskId);
                  if (liveTask && liveTask.status === "verifying") {
                    this.store.updateTask(mergeTaskId, {
                      status: "queued_for_merge",
                      candidateCommitSha: null,
                    });
                  }
                  const diag = `Merge/verify lane error for task "${mergeTaskId}": ${msg}`;
                  this.setLastDiagnostic(diag);
                  this.appendAudit({
                    type: "error",
                    scope: "merge_lane",
                    taskId: mergeTaskId,
                    message: msg,
                  });
                  this.initiateDrainPauseLocked("verifier_error", diag);
                  this.emitStateChange();
                });
              })
              .finally(() => {
                this.mergeLanePromise = null;
                this.scheduleTick();
              });
          }
        }

        await dispatchReadyTasksLocked(this.host);
      }

      // 2. Check drain completion or quiescence.
      const afterTasks = this.store.listTasks();
      const activeWorkerCount = afterTasks.filter(
        (t) => t.status === "running",
      ).length;
      const verifyingCount = afterTasks.filter(
        (t) => t.status === "verifying",
      ).length;

      if (this.pendingDrainPauseReason) {
        if (
          activeWorkerCount === 0 &&
          verifyingCount === 0 &&
          !this.mergeLanePromise &&
          !this.finalVerifyPromise
        ) {
          const reason = this.pendingDrainPauseReason;
          this.pendingDrainPauseReason = null;
          this.transitionToPausedLocked(reason);
        }
        return;
      }

      const taskMap = new Map(afterTasks.map((t) => [t.id, t]));
      const mergeEligibleCount = afterTasks.filter((t) =>
        isMergeEligible(t, taskMap),
      ).length;

      if (
        activeWorkerCount === 0 &&
        verifyingCount === 0 &&
        !this.mergeLanePromise &&
        mergeEligibleCount === 0
      ) {
        const actionablePendingProposals = this.store
          .listProposals({ status: "pending" })
          .filter(
            (p) => taskMap.get(p.proposedByTaskId)?.status === "integrated",
          );
        if (actionablePendingProposals.length > 0) {
          this.transitionToPausedLocked("proposal_review");
          return;
        }

        const nonSkipped = afterTasks.filter((t) => t.status !== "skipped");
        const allIntegrated =
          nonSkipped.length > 0 &&
          nonSkipped.every((t) => t.status === "integrated");
        const anyFailed = afterTasks.some((t) => t.status === "failed");

        if (allIntegrated) {
          if (!this.finalVerifyPromise) {
            this.store.updateRun({ status: "verifying_final" });
            this.appendAudit({
              type: "run_status_changed",
              from: "running",
              to: "verifying_final",
            });
            this.emitStateChange();
            this.finalVerifyPromise = runFinalVerification(this.host)
              .catch(async (err) => {
                if (this.closed) return;
                const msg = err instanceof Error ? err.message : String(err);
                await this.withLock(async () => {
                  if (this.closed) return;
                  const diag = `Final verification error: ${msg}`;
                  this.setLastDiagnostic(diag);
                  this.appendAudit({
                    type: "error",
                    scope: "verifying_final",
                    message: msg,
                  });
                  this.emitAlert(diag, "error");
                  if (this.requireRun().status === "verifying_final") {
                    this.transitionToPausedLocked("final_verify_failed");
                  }
                });
              })
              .finally(() => {
                this.finalVerifyPromise = null;
                this.scheduleTick();
              });
          }
          return;
        }

        if (anyFailed) {
          this.transitionToPausedLocked("task_failed");
          return;
        }

        if (nonSkipped.length === 0) {
          await this.completeRunLocked();
        }
      }
    });
  }

  waitUntilSettled(): Promise<SwarmRun> {
    const run = this.requireRun();
    if (
      isSettledRunStatus(run.status) &&
      !this.mergeLanePromise &&
      !this.finalVerifyPromise
    ) {
      return Promise.resolve(run);
    }
    return new Promise<SwarmRun>((resolve) => {
      this.settledWaiters.push(resolve);
    });
  }

  // -------------------------------------------------------------------------
  // Operator Controls
  // -------------------------------------------------------------------------

  async pause(opts?: PauseOptions): Promise<SwarmRun> {
    const reason: PauseReason = opts?.reason ?? "user";
    let activeRunIdsToStop: string[] = [];

    await this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        throw new Error(
          `Cannot pause terminal run "${this.runId}" (${run.status})`,
        );
      }
      const wasPaused = run.status === "paused";
      if (wasPaused && !opts?.stopActive) return;

      if (!wasPaused) {
        this.pendingDrainPauseReason = reason;
      }
      if (opts?.stopActive) {
        this.verifyAbortController.abort();
        this.verifyAbortController = new AbortController();
        activeRunIdsToStop = this.sessions.collectActiveRunIds(
          this.store
            .listTasks()
            .filter((t) => t.status === "running" && t.activeRunId)
            .map((t) => t.activeRunId!),
        );
      }
    });

    for (const rId of activeRunIdsToStop) {
      await this.runner.stop(rId);
    }

    await this.withLock(async () => {
      const liveRun = this.requireRun();
      if (liveRun.status === "paused") {
        this.emitStateChange();
        this.maybeResolveSettled(liveRun);
        return;
      }
      const activeCount = this.store
        .listTasks()
        .filter((t) => t.status === "running" || t.status === "verifying").length;
      if (
        activeCount === 0 &&
        !this.mergeLanePromise &&
        !this.finalVerifyPromise
      ) {
        const pending = this.pendingDrainPauseReason ?? reason;
        this.pendingDrainPauseReason = null;
        this.transitionToPausedLocked(pending);
      }
    });

    return this.requireRun();
  }

  async resume(opts?: ResumeOptions): Promise<SwarmRun> {
    const resumed = await this.withLock(async () => {
      const run = this.requireRun();
      if (run.status !== "paused") {
        throw new Error(
          `Cannot resume run "${this.runId}" from status "${run.status}" (must be paused)`,
        );
      }

      const nextConfig: RunConfig = { ...run.config };
      if (opts?.maxBudgetUsd === null) {
        delete nextConfig.maxBudgetUsd;
      } else if (opts?.maxBudgetUsd !== undefined) {
        if (
          typeof opts.maxBudgetUsd !== "number" ||
          !Number.isFinite(opts.maxBudgetUsd) ||
          opts.maxBudgetUsd <= 0
        ) {
          throw new Error(
            "--max-budget must be a positive number or none/unlimited",
          );
        }
        nextConfig.maxBudgetUsd = opts.maxBudgetUsd;
      }
      if (opts?.maxTotalSpawns === null) {
        delete nextConfig.maxTotalSpawns;
      } else if (opts?.maxTotalSpawns !== undefined) {
        if (
          typeof opts.maxTotalSpawns !== "number" ||
          !Number.isSafeInteger(opts.maxTotalSpawns) ||
          opts.maxTotalSpawns < 1
        ) {
          throw new Error(
            "--max-spawns must be a positive integer or none/unlimited",
          );
        }
        nextConfig.maxTotalSpawns = opts.maxTotalSpawns;
      }
      if (opts?.worktreeSetupCommand !== undefined) {
        const trimmedSetup = opts.worktreeSetupCommand.trim();
        if (!trimmedSetup) {
          throw new Error("--worktree-setup must be a non-empty command");
        }
        nextConfig.worktreeSetupCommand = trimmedSetup;
      }

      if (
        run.pauseReason === "budget_exceeded" &&
        nextConfig.maxBudgetUsd !== undefined &&
        run.budget.estimatedCostUsd >= nextConfig.maxBudgetUsd
      ) {
        throw new Error(
          `Budget ceiling still reached ($${run.budget.estimatedCostUsd.toFixed(4)} >= $${nextConfig.maxBudgetUsd}). Pass --max-budget <usd|none> greater than current spend (or none/unlimited) to resume.`,
        );
      }
      if (
        run.pauseReason === "spawn_ceiling" &&
        nextConfig.maxTotalSpawns !== undefined &&
        run.budget.spawnsUsed >= nextConfig.maxTotalSpawns
      ) {
        throw new Error(
          `Spawn ceiling still reached (${run.budget.spawnsUsed} >= ${nextConfig.maxTotalSpawns}). Pass --max-spawns <n|none> greater than ${run.budget.spawnsUsed} (or none/unlimited) to resume.`,
        );
      }

      this.pendingDrainPauseReason = null;
      this.verifyAbortController = new AbortController();
      this.clearLastDiagnostic();

      const updated = this.store.updateRun({
        status: "running",
        pauseReason: null,
        config: nextConfig,
      });

      this.pinFromStore(updated, this.store.listTasks());
      await this.bridgeHost.install();
      this.applyRecomputedStates();

      this.appendAudit({
        type: "run_status_changed",
        from: "paused",
        to: "running",
        reason:
          opts?.worktreeSetupCommand !== undefined
            ? "Resumed by operator (updated worktreeSetupCommand)"
            : "Resumed by operator",
      });
      this.emitStateChange();
      return updated;
    });

    await this.startLoop();
    return resumed;
  }

  async retryTask(taskId: string): Promise<TaskNode> {
    return this.withLock(async () => {
      const run = this.requireRun();
      const task = this.store.getTask(taskId);
      if (!task) throw new Error(`Unknown task "${taskId}"`);

      const allowed =
        task.status === "failed" ||
        (task.status === "queued_for_merge" && run.status === "paused");
      if (!allowed) {
        throw new Error(
          `Cannot retry task "${taskId}" in status "${task.status}" (run status: "${run.status}")`,
        );
      }

      const latestAttempt =
        task.attempts.length > 0
          ? task.attempts[task.attempts.length - 1]
          : undefined;
      const latestAttemptNum = latestAttempt?.attempt ?? 0;

      const integrationSha =
        this.pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
      const staleContract =
        (task.activeContractVersion ?? 0) < run.contractVersion;
      const wasRebaseConflict = latestAttempt?.outcome === "rebase_conflict";
      const targetSha =
        staleContract || wasRebaseConflict
          ? integrationSha
          : (task.attemptBaseSha ?? integrationSha);

      await this.worktree.rollbackWorkerWorktree(this.runId, task.id, targetSha);

      const updated = this.store.transaction(() => {
        if (task.status === "queued_for_merge") {
          const nextAttemptNum = nextAttemptNumber(task);
          this.store.discardAttemptBlackboard(task.id, nextAttemptNum, false);
          this.store.discardAttemptProposals(
            task.id,
            nextAttemptNum,
            "Manual /troop retry",
          );
        }
        if (staleContract) {
          this.store.setTaskRetryContext(task.id, {
            contractAmendedNote: `Contract amended to v${run.contractVersion}; prior attempt diagnostics cleared and worktree reset to current integration.`,
          });
        }
        if (this.store.getLastEscalatedTaskId() === task.id) {
          this.store.setLastEscalatedTaskId(null);
        }
        const nextTask = this.store.updateTask(task.id, {
          status: "ready",
          retryResetAttempt: latestAttemptNum,
          attemptBaseSha: targetSha,
          activeContractVersion: staleContract
            ? null
            : task.activeContractVersion,
          activeRunId: null,
          pendingSpawnRequestId: null,
          candidateCommitSha: null,
          leaseHeld:
            task.status === "queued_for_merge" && !staleContract
              ? task.leaseHeld
              : false,
        });
        this.applyRecomputedStates();
        return nextTask;
      });

      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: task.status,
        to: "ready",
        reason: `Manual /troop retry (reset budget after attempt #${latestAttemptNum})`,
      });
      this.emitStateChange();
      return updated;
    });
  }

  async skipTask(taskId: string, opts?: SkipTaskOptions): Promise<TaskNode> {
    return this.withLock(async () => {
      const run = this.requireRun();
      const task = this.store.getTask(taskId);
      if (!task) throw new Error(`Unknown task "${taskId}"`);

      const allowed =
        task.status === "pending" ||
        task.status === "ready" ||
        task.status === "blocked" ||
        task.status === "failed" ||
        (task.status === "queued_for_merge" && run.status === "paused");
      if (!allowed) {
        throw new Error(
          `Cannot skip task "${taskId}" in status "${task.status}" (run status: "${run.status}")`,
        );
      }

      const unblock = Boolean(opts?.unblockDependents);
      const nextAttemptNum = nextAttemptNumber(task);

      const updated = this.store.transaction(() => {
        this.store.discardAttemptBlackboard(task.id, nextAttemptNum, false);
        this.store.discardAttemptProposals(
          task.id,
          nextAttemptNum,
          "Task skipped",
        );
        this.store.setTaskRetryContext(task.id, null);
        if (this.store.getLastEscalatedTaskId() === task.id) {
          this.store.setLastEscalatedTaskId(null);
        }
        const nextTask = this.store.updateTask(task.id, {
          status: "skipped",
          leaseHeld: false,
          unblockDependentsOnSkip: unblock,
          activeRunId: null,
          pendingSpawnRequestId: null,
          candidateCommitSha: null,
        });
        this.applyRecomputedStates();
        return nextTask;
      });

      if (task.leaseHeld) {
        this.appendAudit({
          type: "lease_released",
          taskId: task.id,
          ownedPaths: [...task.ownedPaths],
          reason: "skipped",
        });
      }
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: task.status,
        to: "skipped",
        reason: unblock ? "Skipped with --unblock-dependents" : "Skipped",
      });
      this.emitStateChange();
      return updated;
    });
  }

  async addTask(input: AddTaskInput): Promise<TaskNode> {
    return this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        throw new Error(
          `Cannot add tasks to terminal run "${this.runId}" (${run.status})`,
        );
      }

      const existingTasks = this.store.listTasks();
      const existingIds = new Set(existingTasks.map((t) => t.id));
      let taskId = input.id;
      if (!taskId) {
        let idx = existingTasks.length + 1;
        while (existingIds.has(`t_add_${idx}`)) idx++;
        taskId = `t_add_${idx}`;
      }
      assertValidId(taskId, "taskId");

      const protectedPaths =
        this.pinned?.protectedPaths ??
        run.config.protectedPaths ??
        DEFAULT_PROTECTED_PATHS;

      const inserted = this.store.transaction(() => {
        const created = this.store.addTask(
          {
            id: taskId!,
            title: input.title,
            description: input.description,
            dependsOn: input.dependsOn ? [...input.dependsOn] : [],
            ownedPaths: [...input.ownedPaths],
            acceptanceCriteria: [...input.acceptanceCriteria],
            verifyCommands: input.verifyCommands
              ? [...input.verifyCommands]
              : undefined,
            skipPerMergeVerify: input.skipPerMergeVerify,
            skipVerifier: input.skipVerifier,
            status: "pending",
            leaseHeld: false,
            worktreeBranch: taskBranch(this.runId, taskId!),
          },
          {
            beforeTaskId: input.beforeTaskId,
            protectedPaths,
            caseInsensitive: this.worktree.caseInsensitive,
          },
        );
        this.applyRecomputedStates();
        return this.store.getTask(created.id)!;
      });

      this.pinTaskFlags(inserted);
      this.appendAudit({
        type: "task_added",
        taskId: inserted.id,
        title: inserted.title,
        beforeTaskId: input.beforeTaskId,
      });
      this.emitStateChange();
      return inserted;
    });
  }

  async diff(taskId?: string): Promise<DiffStatAndPatchResult> {
    const run = this.requireRun();
    if (!taskId) {
      const head =
        (await this.worktree.resolveRef(integrationRef(this.runId))) ??
        run.expectedIntegrationSha;
      return this.worktree.diffStatAndPatch(run.baseCommit, head);
    }

    const task = this.store.getTask(taskId);
    if (!task) throw new Error(`Unknown task "${taskId}"`);

    const branchSha = await this.worktree.resolveRef(
      taskRef(this.runId, taskId),
    );
    if (branchSha) {
      let base = task.attemptBaseSha ?? run.baseCommit;
      if (base === branchSha) {
        const lastAttempt = task.attempts[task.attempts.length - 1];
        base =
          lastAttempt?.verifiedIntegrationSha ??
          lastAttempt?.baseIntegrationSha ??
          run.baseCommit;
      }
      return this.worktree.diffStatAndPatch(base, branchSha);
    }

    const lastIntegrated = [...task.attempts]
      .reverse()
      .find((a) => a.outcome === "integrated" && a.verifiedIntegrationSha);
    if (lastIntegrated?.verifiedIntegrationSha) {
      return this.worktree.diffStatAndPatch(
        lastIntegrated.baseIntegrationSha,
        lastIntegrated.verifiedIntegrationSha,
      );
    }
    return { stat: "", patch: "", truncated: false };
  }

  async apply(
    mode: ApplyIntegrationMode,
    branchName?: string,
  ): Promise<ApplyIntegrationResult> {
    const run = this.requireRun();
    if (run.status !== "completed") {
      return {
        ok: false,
        mode,
        error: `Run "${this.runId}" is "${run.status}"; only completed runs can be applied.`,
      };
    }
    return this.worktree.applyIntegration(
      integrationRef(this.runId),
      mode,
      branchName,
    );
  }

  listProposals(status?: ProposalStatus): ProposalSpliceDiagnostics[] {
    const proposals = this.store.listProposals(status ? { status } : undefined);
    return buildProposalDiagnostics(proposals, this.store.listTasks());
  }

  async approveProposal(
    proposalId: string,
    opts?: ApproveProposalOptions,
  ): Promise<{ proposal: ProposedTask; task: TaskNode }> {
    let shouldKickLoop = false;
    const admitted = await this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        throw new Error(
          `Cannot approve proposal in terminal run "${this.runId}" (${run.status})`,
        );
      }
      if (run.contractVersion < 1) {
        throw new Error("Cannot approve proposals before contract freeze");
      }

      const proposal = this.store.getProposal(proposalId);
      if (!proposal) throw new Error(`Unknown proposal "${proposalId}"`);
      if (proposal.status !== "pending") {
        throw new Error(
          `Proposal "${proposalId}" is "${proposal.status}" (only pending proposals can be approved)`,
        );
      }

      const proposer = this.store.getTask(proposal.proposedByTaskId);
      if (!proposer || proposer.status !== "integrated") {
        throw new Error(
          `Proposal "${proposalId}" cannot be approved until proposing task "${proposal.proposedByTaskId}" is integrated (current status: "${proposer?.status ?? "unknown"}")`,
        );
      }

      const protectedPaths =
        this.pinned?.protectedPaths ?? run.config.protectedPaths;

      const res = this.store.transaction(() => {
        const out = admitProposalInTransaction(
          this.store,
          this.runId,
          proposal,
          {
            protectedPaths: [...protectedPaths],
            maxProposalDepth: run.config.maxProposalDepth,
            maxProposedTasksPerRun: run.config.maxProposedTasksPerRun,
            caseInsensitive: this.worktree.caseInsensitive,
            dependsOn: opts?.dependsOn,
            blocks: opts?.blocks,
            ownedPaths: opts?.ownedPaths,
            requireAllBlocksSpliceable: true,
          },
        );
        this.applyRecomputedStates();
        return {
          proposal: out.proposal,
          task: this.store.getTask(out.task.id)!,
        };
      });

      this.pinTaskFlags({
        id: res.task.id,
        verifyCommands: undefined,
        skipPerMergeVerify: false,
        skipVerifier: false,
      });

      this.appendAudit({
        type: "proposal_resolved",
        proposalId: res.proposal.id,
        status: "approved",
        admittedTaskId: res.task.id,
      });
      this.appendAudit({
        type: "task_added",
        taskId: res.task.id,
        title: res.task.title,
      });
      this.emitStateChange();
      shouldKickLoop = run.status === "running";
      return res;
    });

    if (shouldKickLoop) this.scheduleTick();
    return admitted;
  }

  async rejectProposal(
    proposalId: string,
    reason?: string,
  ): Promise<ProposedTask> {
    let shouldKickLoop = false;
    const rejected = await this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        throw new Error(
          `Cannot reject proposal in terminal run "${this.runId}" (${run.status})`,
        );
      }

      const proposal = this.store.getProposal(proposalId);
      if (!proposal) throw new Error(`Unknown proposal "${proposalId}"`);
      if (proposal.status !== "pending") {
        throw new Error(
          `Proposal "${proposalId}" is "${proposal.status}" (only pending proposals can be rejected)`,
        );
      }

      const rejectionReason = reason?.trim() || "Rejected by operator";
      const updated = this.store.transaction(() => {
        const res = this.store.updateProposalStatus(proposalId, {
          status: "rejected",
          rejectionReason,
        });
        this.applyRecomputedStates();
        return res;
      });

      this.appendAudit({
        type: "proposal_resolved",
        proposalId: updated.id,
        status: "rejected",
        rejectionReason,
      });
      this.emitStateChange();
      shouldKickLoop = run.status === "running";
      return updated;
    });

    if (shouldKickLoop) this.scheduleTick();
    return rejected;
  }

  async steerTask(taskId: string, message: string): Promise<void> {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("Steer message must be a non-empty string");
    }
    const currentRun = this.requireRun();
    if (currentRun.config.workerExecutionMode !== "rpc_detached") {
      throw new Error(
        `Cannot steer task "${taskId}" in workerExecutionMode "${currentRun.config.workerExecutionMode}" (requires "rpc_detached")`,
      );
    }
    if (!this.runner.supportsSteer) {
      throw new Error(
        'Active runner does not support live steer (start run with workerExecutionMode: "rpc_detached")',
      );
    }

    const runnerRunId = await this.withLock(async () => {
      const task = this.store.getTask(taskId);
      if (!task) throw new Error(`Unknown task "${taskId}"`);
      if (task.status !== "running") {
        throw new Error(
          `Cannot steer task "${taskId}" in status "${task.status}" (must be running)`,
        );
      }
      const activeRunId =
        task.activeRunId ?? this.sessions.findActiveRunIdForTask(taskId);
      if (!activeRunId) {
        throw new Error(
          `Cannot steer task "${taskId}": runner runId is not yet assigned`,
        );
      }
      return activeRunId;
    });

    await this.runner.steer(runnerRunId, trimmed);
    this.sessions.touchTaskActivity(taskId);
    this.appendAudit({
      type: "worker_steered",
      taskId,
      runnerRunId,
      message: trimmed,
    });
  }

  getBridgeSocketPath(): string | undefined {
    return this.bridgeHost.getSocketPath();
  }

  private async terminateRun(
    targetStatus: "failed" | "aborted",
    reason: string,
    removeScoutWorktree: boolean,
  ): Promise<SwarmRun> {
    const extraRunIds = this.store
      .listTasks()
      .filter((t) => t.status === "running" && t.activeRunId)
      .map((t) => t.activeRunId!);
    await this.sessions.stopAll(extraRunIds);
    if (removeScoutWorktree) {
      await this.worktree.removeScoutWorktree(this.runId);
    }
    return this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) return run;
      this.verifyAbortController.abort();
      this.sessions.stopAllTimers();
      await this.bridgeHost.uninstall();
      const updated = this.store.updateRun({
        status: targetStatus,
        pauseReason: null,
      });
      this.appendAudit({
        type: "run_status_changed",
        from: run.status,
        to: targetStatus,
        reason,
      });
      this.emitStateChange();
      this.maybeResolveSettled(updated);
      return updated;
    });
  }

  failRun(reason?: string): Promise<SwarmRun> {
    return this.terminateRun("failed", reason ?? "Marked failed by operator", false);
  }

  abort(): Promise<SwarmRun> {
    return this.terminateRun("aborted", "Aborted by operator", true);
  }

  async clean(opts?: CleanOptions): Promise<void> {
    const run = this.requireRun();
    if (!isRunTerminal(run.status)) {
      throw new Error(
        `Cannot clean active run "${this.runId}" (${run.status}); abort or complete it first.`,
      );
    }
    await this.worktree.cleanupRunWorktrees(
      this.runId,
      Boolean(opts?.deleteBranches),
    );
  }

  getSnapshot(): TroopStatusSnapshot {
    const run = this.requireRun();
    const tasks = this.store.listTasks();
    const taskMap = new Map(tasks.map((t) => [t.id, t]));
    const activeWorkers = tasks.filter((t) => t.status === "running").length;
    const mergeQueueDepth = tasks.filter((t) =>
      isMergeEligible(t, taskMap),
    ).length;
    const blackboardCount = this.store.readBlackboard({
      includeProvisional: true,
    }).length;
    const pendingProposalsCount = this.store
      .listProposals({ status: "pending" })
      .filter((p) => taskMap.get(p.proposedByTaskId)?.status === "integrated")
      .length;
    const pendingContractBlockersCount =
      this.store.listPendingContractBlockers().length;
    const contractsMarkdown = existsSync(this.store.contractsPath)
      ? readFileSync(this.store.contractsPath, "utf8")
      : "";
    const draftTaskCount =
      run.status === "contract_review" && this.currentDraft
        ? this.currentDraft.tasks.length
        : undefined;
    const activeWorkerActivities = this.sessions.getActiveWorkerActivities();
    const activeVerifyingTaskId = tasks.find(
      (t) => t.status === "verifying",
    )?.id;
    const lastDiagnostic = this.lastDiagnostic;
    return {
      run,
      tasks,
      blackboardCount,
      contractsMarkdown,
      activeWorkers,
      mergeQueueDepth,
      pendingProposalsCount,
      pendingContractBlockersCount,
      ...(draftTaskCount !== undefined ? { draftTaskCount } : {}),
      activeWorkerActivities,
      ...(lastDiagnostic !== undefined ? { lastDiagnostic } : {}),
      ...(activeVerifyingTaskId !== undefined
        ? { activeVerifyingTaskId }
        : {}),
    };
  }

  inspectTask(taskId: string): TaskInspection {
    const run = this.requireRun();
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new Error(`Unknown task "${taskId}"`);
    }
    const blackboard = this.store
      .readBlackboard({ includeProvisional: true })
      .filter((entry) => entry.taskId === taskId);
    const proposals = this.store.listProposals({ taskId });
    const activeActivity = this.sessions.getActiveWorkerActivities()[taskId];
    return {
      runId: run.id,
      task,
      blackboard,
      proposals,
      ...(activeActivity ? { activeActivity } : {}),
    };
  }

  getRecentAuditEvents(limit = DEFAULT_AUDIT_LOGS_LIMIT): TroopEvent[] {
    this.requireRun();
    const safeLimit =
      typeof limit === "number" && Number.isFinite(limit)
        ? Math.min(MAX_AUDIT_LOGS_LIMIT, Math.max(1, Math.floor(limit)))
        : DEFAULT_AUDIT_LOGS_LIMIT;
    if (!existsSync(this.store.eventsPath)) return [];
    const raw = readFileSync(this.store.eventsPath, "utf8");
    const events: TroopEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          typeof (parsed as Record<string, unknown>).type === "string" &&
          (parsed as Record<string, unknown>).type !== "" &&
          typeof (parsed as Record<string, unknown>).timestamp === "string" &&
          (parsed as Record<string, unknown>).timestamp !== ""
        ) {
          events.push(parsed as TroopEvent);
        }
      } catch {
        // Ignore truncated/corrupted audit lines so /troop logs stays resilient.
      }
    }
    return events.slice(-safeLimit);
  }

  getLastDiagnostic(): string | undefined {
    return this.lastDiagnostic;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.verifyAbortController.abort();
    this.sessions.shutdown();
    // Close & unlink UDS IPC server and unregister in-process bridge WITHOUT
    // calling runner.stop() so detached rpc_detached workers survive /reload.
    await this.bridgeHost.uninstall();

    await Promise.allSettled(
      [this.mergeLanePromise, this.finalVerifyPromise].filter(
        Boolean,
      ) as Promise<void>[],
    );
    await this.lockChain.catch(() => {});
    this.store.close();
  }

  // -------------------------------------------------------------------------
  // Internal State & Lifecycle Helpers
  // -------------------------------------------------------------------------

  private async completeRunLocked(): Promise<void> {
    const current = this.requireRun();
    const updated = this.store.updateRun({
      status: "completed",
      pauseReason: null,
    });
    await this.bridgeHost.uninstall();
    this.appendAudit({
      type: "run_status_changed",
      from: current.status,
      to: "completed",
    });
    this.emitStateChange();
    this.maybeResolveSettled(updated);
  }

  private initiateDrainPauseLocked(reason: PauseReason, alertMsg?: string): void {
    if (!this.pendingDrainPauseReason) {
      this.pendingDrainPauseReason = reason;
    }
    if (alertMsg) this.emitAlert(alertMsg, "warning");

    const activeCount = this.store
      .listTasks()
      .filter((t) => t.status === "running" || t.status === "verifying").length;
    if (
      activeCount === 0 &&
      !this.mergeLanePromise &&
      !this.finalVerifyPromise
    ) {
      const pendingReason = this.pendingDrainPauseReason;
      this.pendingDrainPauseReason = null;
      this.transitionToPausedLocked(pendingReason);
    }
  }

  private transitionToPausedLocked(reason: PauseReason): void {
    const current = this.requireRun();
    if (isRunTerminal(current.status)) return;
    if (current.status === "paused" && current.pauseReason === reason) {
      this.maybeResolveSettled(current);
      return;
    }
    const updated = this.store.updateRun({ status: "paused", pauseReason: reason });
    this.appendAudit({
      type: "run_status_changed",
      from: current.status,
      to: "paused",
      pauseReason: reason,
    });
    this.emitStateChange();
    this.maybeResolveSettled(updated);
  }

  private maybeResolveSettled(run: SwarmRun): void {
    if (
      !isSettledRunStatus(run.status) ||
      this.mergeLanePromise ||
      this.finalVerifyPromise ||
      this.settledWaiters.length === 0
    ) {
      return;
    }
    const waiters = this.settledWaiters;
    this.settledWaiters = [];
    for (const resolve of waiters) resolve(run);
  }

  private scheduleTick(): void {
    if (this.closed || this.tickScheduled) return;
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      void this.tick().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendAudit({ type: "error", scope: "tick", message: msg });
        this.emitAlert(`Controller tick error: ${msg}`, "error");
      });
    });
  }

  private finalizeProposalArbitrationSideEffects(
    arbitration: ProposalArbitrationResult,
  ): void {
    for (const { proposal, task } of arbitration.autoAdmitted) {
      this.pinTaskFlags({
        id: task.id,
        verifyCommands: undefined,
        skipPerMergeVerify: false,
        skipVerifier: false,
      });
      this.appendAudit({
        type: "proposal_resolved",
        proposalId: proposal.id,
        status: "approved",
        admittedTaskId: task.id,
      });
      this.appendAudit({
        type: "task_added",
        taskId: task.id,
        title: task.title,
      });
    }

    for (const { proposal, reason } of arbitration.rejected) {
      this.appendAudit({
        type: "proposal_resolved",
        proposalId: proposal.id,
        status: "rejected",
        rejectionReason: reason,
      });
    }

    if (arbitration.pendingReview.length > 0) {
      const details = arbitration.pendingReview.map((diag) => {
        const nonSpliceNote =
          diag.nonSpliceableBlocks.length > 0
            ? ` (non-spliceable blocks: ${diag.nonSpliceableBlocks.map((b) => `${b.taskId}[${b.status}${b.leaseHeld ? ",leased" : ""}]`).join(", ")})`
            : "";
        return `${diag.proposal.id}: "${diag.proposal.title}"${nonSpliceNote}`;
      });
      this.emitAlert(
        `${arbitration.pendingReview.length} task proposal(s) awaiting review: ${details.join("; ")}. Use /troop proposals to approve or reject live.`,
        "info",
      );
    }
  }

  private pinFromStore(run: SwarmRun, tasks: readonly TaskNode[]): void {
    const taskFlags = new Map<string, PinnedTaskFlags>();
    for (const t of tasks) {
      taskFlags.set(t.id, makePinnedTaskFlags(t));
    }
    this.pinned = {
      contractSha256: run.contractSha256,
      expectedIntegrationSha: run.expectedIntegrationSha,
      perMergeVerifyCommands: [...run.config.perMergeVerifyCommands],
      finalVerifyCommands: [...run.config.finalVerifyCommands],
      preserveVerifyCachePaths: [
        ...(run.config.preserveVerifyCachePaths ?? []),
      ],
      protectedPaths: [...run.config.protectedPaths],
      taskFlags,
    };
  }

  private pinTaskFlags(
    task: Pick<
      TaskNode,
      "id" | "verifyCommands" | "skipPerMergeVerify" | "skipVerifier"
    >,
  ): void {
    this.pinned?.taskFlags.set(task.id, makePinnedTaskFlags(task));
  }

  private applyRecomputedStates(): ReturnType<typeof recomputeTaskStates> {
    const transitions = recomputeTaskStates(this.store.listTasks());
    for (const tr of transitions) {
      this.store.updateTask(tr.taskId, { status: tr.to });
      this.appendAudit({
        type: "task_status_changed",
        taskId: tr.taskId,
        from: tr.from,
        to: tr.to,
      });
    }
    return transitions;
  }

  private requireRun(): SwarmRun {
    const run = this.store.getRun();
    if (!run) {
      throw new Error(`Run "${this.runId}" not found in TroopStore`);
    }
    return run;
  }

  private setLastDiagnostic(diagnostic: string): void {
    this.lastDiagnostic = diagnostic;
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    writeFileAtomic(diagPath, diagnostic);
  }

  private clearLastDiagnostic(): void {
    this.lastDiagnostic = undefined;
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    try {
      rmSync(diagPath, { force: true });
    } catch {
      // Best-effort cleanup of persisted diagnostic file.
    }
  }

  private loadPersistedDiagnostic(): string | undefined {
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    if (!existsSync(diagPath)) {
      this.lastDiagnostic = undefined;
      return undefined;
    }
    try {
      this.lastDiagnostic = readFileSync(diagPath, "utf8");
      return this.lastDiagnostic;
    } catch {
      this.lastDiagnostic = undefined;
      return undefined;
    }
  }

  private appendAudit(payload: AuditEventPayload): void {
    if (this.closed) return;
    const event = {
      schemaVersion: 1 as const,
      timestamp: nowIso(),
      runId: this.runId,
      ...payload,
    } as TroopEvent;
    this.store.appendEvent(event);
  }

  private emitStateChange(): void {
    if (this.closed || !this.onStateChange) return;
    try {
      this.onStateChange(this.getSnapshot());
    } catch {
      // Listener errors must never destabilize controller state machine.
    }
  }

  private emitAlert(
    message: string,
    level: "info" | "warning" | "error",
  ): void {
    this.onAlert?.(message, level);
  }

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lockChain.then(fn, fn);
    this.lockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
