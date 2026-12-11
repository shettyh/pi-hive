import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  registerRunBridge,
  unregisterRunBridge,
  writeWorkerBinding,
  type BridgeBlackboardPostParams,
  type BridgeBlackboardReadParams,
  type BridgeHandler,
} from "./bridge.ts";
import {
  DEFAULT_PROTECTED_PATHS,
  assertValidId,
  generateRunId,
  resolveRunConfig,
} from "./config.ts";
import {
  computeTopologicalDepths,
  countFailedAttempts,
  countInterruptedAttempts,
  isMergeEligible,
  recomputeTaskStates,
  selectNextDispatchTasks,
  selectNextMergeTask,
} from "./dag.ts";
import {
  SCOUT_DRAFT_JSON_SCHEMA,
  VERIFIER_VERDICT_JSON_SCHEMA,
  buildScoutPrompt,
  buildVerifierPrompt,
  buildWorkerPrompt,
  selectRetryFailureContext,
  validateScoutDraft,
  validateVerifierVerdict,
  type WorkerRetryContext,
} from "./prompts.ts";
import {
  TroopStore,
  findActiveRun,
  isRunTerminal,
} from "./store.ts";
import type {
  AttemptOutcome,
  BlackboardEntry,
  PauseReason,
  RunConfig,
  RunStatus,
  RunUsage,
  RunnerAdapter,
  RunnerEvent,
  ScoutDraft,
  SpawnRequest,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TroopEvent,
  TroopRole,
  VerifierVerdict,
} from "./types.ts";
import {
  WorktreeManager,
  attemptRef,
  integrationRef,
  taskBranch,
  taskRef,
  type ApplyIntegrationMode,
  type ApplyIntegrationResult,
  type DiffStatAndPatchResult,
} from "./worktree.ts";

export interface TroopControllerOptions {
  repoRoot: string;
  cwd?: string;
  runner: RunnerAdapter;
  worktreeManager?: WorktreeManager;
  onStateChange?: (snapshot: TroopStatusSnapshot) => void;
  onAlert?: (message: string, level: "info" | "warning" | "error") => void;
}

export interface TroopStatusSnapshot {
  run: SwarmRun;
  tasks: TaskNode[];
  blackboardCount: number;
  contractsMarkdown: string;
  activeWorkers: number;
  mergeQueueDepth: number;
}

export interface AddTaskInput {
  id?: string;
  title: string;
  description: string;
  ownedPaths: string[];
  dependsOn?: string[];
  beforeTaskId?: string;
  acceptanceCriteria: string[];
  verifyCommands?: string[];
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
}

export interface PauseOptions {
  stopActive?: boolean;
  reason?: PauseReason;
}

export interface ResumeOptions {
  maxBudgetUsd?: number;
  maxTotalSpawns?: number;
}

export interface SkipTaskOptions {
  unblockDependents?: boolean;
}

export interface ApplyDiagnosisOptions {
  beforeTaskId?: string;
}

export interface CleanOptions {
  deleteBranches?: boolean;
}

interface PinnedTaskFlags {
  verifyCommands?: readonly string[];
  skipPerMergeVerify: boolean;
  skipVerifier: boolean;
}

interface PinnedRunIntegrity {
  contractVersion: number;
  contractSha256: string;
  expectedIntegrationSha: string;
  perMergeVerifyCommands: readonly string[];
  finalVerifyCommands: readonly string[];
  worktreeSetupCommand?: string;
  preserveVerifyCachePaths: readonly string[];
  protectedPaths: readonly string[];
  taskFlags: Map<string, PinnedTaskFlags>;
}

interface PendingDelegationWaiter {
  requestId: string;
  runId?: string;
  role: TroopRole;
  taskId?: string;
  resolve: (event: RunnerEvent) => void;
}

interface ChildWatchdogEntry {
  requestId: string;
  role: TroopRole;
  taskId?: string;
  runnerRunId?: string;
  label: string;
  lastActivityAt: number;
  stallAlerted: boolean;
  timer?: NodeJS.Timeout;
}

interface ActiveWorkerMeta {
  taskId: string;
  attempt: number;
  requestId: string;
  runnerRunId?: string;
  startedAt: string;
  baseIntegrationSha: string;
  attemptBaseSha: string;
  contractVersion: number;
}

const SCOUT_DRAFT_FILENAME = "scout-draft.json";
const LAST_DIAGNOSTIC_FILENAME = "last-diagnostic.txt";
const READ_SEARCH_BLOCK_TOOLS = ["read", "grep", "find", "ls"];

function nowIso(): string {
  return new Date().toISOString();
}

function isSettledRunStatus(status: RunStatus): boolean {
  return (
    status === "paused" ||
    status === "completed" ||
    status === "failed" ||
    status === "aborted"
  );
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, "utf8");
  renameSync(tmpPath, filePath);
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

  private unsubscribeRunner?: () => void;
  private lockChain: Promise<void> = Promise.resolve();
  private pinned?: PinnedRunIntegrity;
  private currentDraft?: ScoutDraft;
  private lastDiagnostic?: string;

  private readonly pendingDelegations = new Map<
    string,
    PendingDelegationWaiter
  >();
  private readonly pendingDelegationByRunId = new Map<string, string>();
  private readonly activeWorkersByRequest = new Map<string, ActiveWorkerMeta>();
  private readonly activeWorkersByRunId = new Map<string, ActiveWorkerMeta>();
  private readonly watchdogsByRequest = new Map<string, ChildWatchdogEntry>();
  private readonly watchdogRequestByRunId = new Map<string, string>();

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

    this.subscribeRunnerEvents();
  }

  // -------------------------------------------------------------------------
  // Static Constructors & Reconciliation
  // -------------------------------------------------------------------------

  private static async resolveWorktreeManager(
    opts: TroopControllerOptions,
  ): Promise<WorktreeManager> {
    if (opts.worktreeManager) {
      return opts.worktreeManager;
    }
    return WorktreeManager.create(opts.cwd ?? opts.repoRoot);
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
      const draft = await controller.runScoutSession({
        commitSha: run.baseCommit,
        goal: trimmedGoal,
        mode: "initial",
      });
      controller.persistDraft(draft);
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
      controller.appendAudit({
        type: "error",
        scope: "scouting",
        message: msg,
      });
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
    return TroopController.openRun(active.id, { ...opts, worktreeManager: worktree });
  }

  static async openRun(
    runId: string,
    opts: TroopControllerOptions,
  ): Promise<TroopController> {
    assertValidId(runId, "runId");
    const worktree = await TroopController.resolveWorktreeManager(opts);
    const store = new TroopStore(worktree.repoRoot, runId);
    const existing = store.getRun();
    if (!existing) {
      store.close();
      throw new Error(`Run "${runId}" does not exist in ${worktree.repoRoot}`);
    }

    const controller = new TroopController(runId, store, worktree, opts);
    try {
      await controller.reconcileOnOpen();
    } catch (err) {
      await controller.shutdown();
      throw err;
    }
    return controller;
  }

  private async reconcileOnOpen(): Promise<void> {
    await this.worktree.ensureGitExclude();
    await this.worktree.removeScoutWorktree(this.runId);

    this.currentDraft = this.loadPersistedDraft();
    this.lastDiagnostic = this.loadPersistedDiagnostic();

    const run = this.requireRun();
    if (isRunTerminal(run.status)) {
      this.emitStateChange();
      return;
    }

    const tasks = this.store.listTasks();

    // Prune worktrees & temp attempt refs of already-integrated tasks.
    for (const task of tasks) {
      if (task.status === "integrated") {
        await this.worktree.pruneWorkerWorktree(this.runId, task.id, true);
        await this.worktree.pruneTaskAttemptRefs(this.runId, task.id);
      }
    }

    // Re-pin & verify post-freeze integrity before recovery.
    if (run.contractVersion >= 1) {
      this.store.readContracts(run.contractSha256);
      this.pinFromStore(run, tasks);

      const intRef = integrationRef(this.runId);
      const actualIntSha = await this.worktree.resolveRef(intRef);
      if (!actualIntSha) {
        throw new Error(
          `Integrity check failed: integration ref "${intRef}" is missing for frozen run "${this.runId}"`,
        );
      }

      // Check for split-brain Step 5 verifying task whose CAS already advanced integrationRef.
      const verifyingTasks = tasks.filter((t) => t.status === "verifying");
      let splitBrainCompleted = false;
      for (const task of verifyingTasks) {
        if (
          task.candidateCommitSha &&
          (await this.worktree.isAncestor(task.candidateCommitSha, intRef))
        ) {
          await this.completeSplitBrainIntegration(task, actualIntSha);
          splitBrainCompleted = true;
        } else {
          await this.worktree.resetVerifyWorktree(
            this.runId,
            actualIntSha,
            run.config,
            { baseCommit: run.baseCommit },
          );
          this.store.updateTask(task.id, {
            status: "queued_for_merge",
            candidateCommitSha: null,
          });
          this.appendAudit({
            type: "recovery_action",
            action: "verifying_rollback_to_queued",
            taskId: task.id,
          });
        }
      }

      const refreshedRun = this.requireRun();
      if (!splitBrainCompleted && actualIntSha !== refreshedRun.expectedIntegrationSha) {
        throw new Error(
          `Integrity check failed: "${intRef}" is at ${actualIntSha}, expected ${refreshedRun.expectedIntegrationSha}`,
        );
      }
      if (this.pinned) {
        this.pinned.expectedIntegrationSha = refreshedRun.expectedIntegrationSha;
      }
    }

    // Reconcile running tasks via RunnerAdapter.status (listener is ALREADY subscribed!).
    const latestTasks = this.store.listTasks();
    const currentRun = this.requireRun();
    for (const task of latestTasks) {
      if (task.status !== "running") continue;

      let activeRunId = task.activeRunId;
      if (!activeRunId && task.pendingSpawnRequestId) {
        const probe = await this.runner.status(
          `rpc-spawn-${task.pendingSpawnRequestId}`,
        );
        if (probe.state !== "unknown") {
          activeRunId = probe.runId;
          this.store.updateTask(task.id, { activeRunId });
        }
      }

      const statusSnap = activeRunId
        ? await this.runner.status(activeRunId)
        : { runId: "", state: "unknown" as const };

      if (statusSnap.state === "queued" || statusSnap.state === "running") {
        // Re-attach live runner session.
        const nextAttempt = this.nextAttemptNumber(task);
        const meta: ActiveWorkerMeta = {
          taskId: task.id,
          attempt: nextAttempt,
          requestId: task.pendingSpawnRequestId ?? `reattached-${task.id}`,
          runnerRunId: activeRunId,
          startedAt: nowIso(),
          baseIntegrationSha: currentRun.expectedIntegrationSha,
          attemptBaseSha: task.attemptBaseSha ?? currentRun.expectedIntegrationSha,
          contractVersion: task.activeContractVersion ?? currentRun.contractVersion,
        };
        this.activeWorkersByRequest.set(meta.requestId, meta);
        if (activeRunId) {
          this.activeWorkersByRunId.set(activeRunId, meta);
        }
        this.armStallWatchdog({
          requestId: meta.requestId,
          role: "troop-worker",
          taskId: task.id,
          runnerRunId: activeRunId,
          label: `troop ${task.id} #${nextAttempt}`,
        });
        this.appendAudit({
          type: "recovery_action",
          action: "reattached_running_worker",
          taskId: task.id,
          details: activeRunId,
        });
      } else if (statusSnap.state === "completed") {
        this.store.revokeAttemptTokens(task.id);
        this.store.updateTask(task.id, {
          status: "queued_for_merge",
          activeRunId: null,
          pendingSpawnRequestId: null,
        });
        this.appendAudit({
          type: "recovery_action",
          action: "recovered_completed_worker_to_queued",
          taskId: task.id,
        });
      } else {
        await this.recoverInterruptedWorker(task, currentRun);
      }
    }

    // Recompute derived states after any recovery changes.
    this.applyRecomputedStates();

    // State-specific cold-start status transitions.
    const postRun = this.requireRun();
    if (postRun.status === "running" || postRun.status === "verifying_final") {
      this.store.updateRun({ status: "paused", pauseReason: "recovered" });
      this.appendAudit({
        type: "run_status_changed",
        from: postRun.status,
        to: "paused",
        pauseReason: "recovered",
        reason: "Cold-start recovery",
      });
    } else if (postRun.status === "scouting") {
      if (this.currentDraft) {
        this.store.updateRun({ status: "contract_review" });
        this.appendAudit({
          type: "run_status_changed",
          from: "scouting",
          to: "contract_review",
          reason: "Reverted interrupted scouting to prior draft",
        });
      } else {
        this.store.updateRun({ status: "aborted" });
        this.appendAudit({
          type: "run_status_changed",
          from: "scouting",
          to: "aborted",
          reason: "Interrupted scouting with no prior draft",
        });
      }
    }
    // `paused` preserves its existing pauseReason; `contract_review` stays `contract_review`.

    // Register bridge if run is non-terminal and post-freeze (for any re-attached worker).
    const finalRun = this.requireRun();
    if (!isRunTerminal(finalRun.status) && finalRun.contractVersion >= 1) {
      this.installBridge();
    }

    this.emitStateChange();
  }

  private async completeSplitBrainIntegration(
    task: TaskNode,
    actualIntegrationSha: string,
  ): Promise<void> {
    const attemptNum = this.nextAttemptNumber(task);
    const run = this.requireRun();
    const now = nowIso();

    this.store.transaction(() => {
      this.store.recordAttempt(task.id, {
        attempt: attemptNum,
        runId: task.activeRunId,
        contractVersion: task.activeContractVersion ?? run.contractVersion,
        baseIntegrationSha: run.expectedIntegrationSha,
        attemptBaseSha: task.attemptBaseSha ?? run.expectedIntegrationSha,
        verifiedIntegrationSha: actualIntegrationSha,
        workerHeadSha: task.candidateCommitSha,
        outcome: "integrated",
        summary: "Recovered post-CAS integration after controller restart",
        startedAt: now,
        endedAt: now,
      });
      this.store.updateRun({ expectedIntegrationSha: actualIntegrationSha });
      this.store.updateTask(task.id, {
        status: "integrated",
        leaseHeld: false,
        candidateCommitSha: null,
        activeRunId: null,
        pendingSpawnRequestId: null,
        integratedContractVersion:
          task.activeContractVersion ?? run.contractVersion,
      });
      this.store.commitAttemptBlackboard(task.id, attemptNum);
      this.store.setTaskRetryContext(task.id, null);
      if (this.store.getLastEscalatedTaskId() === task.id) {
        this.store.setLastEscalatedTaskId(null);
      }
      this.applyRecomputedStates();
    });

    if (this.pinned) {
      this.pinned.expectedIntegrationSha = actualIntegrationSha;
    }

    await this.worktree.pruneWorkerWorktree(this.runId, task.id, true);
    await this.worktree.pruneTaskAttemptRefs(this.runId, task.id);

    this.appendAudit({
      type: "recovery_action",
      action: "split_brain_cas_completed",
      taskId: task.id,
      details: actualIntegrationSha,
    });
  }

  private async recoverInterruptedWorker(
    task: TaskNode,
    run: SwarmRun,
  ): Promise<void> {
    const attemptNum = this.nextAttemptNumber(task);
    const attemptBase = task.attemptBaseSha ?? run.expectedIntegrationSha;
    const now = nowIso();

    this.store.revokeAttemptTokens(task.id);
    this.store.transaction(() => {
      this.store.recordAttempt(task.id, {
        attempt: attemptNum,
        runId: task.activeRunId,
        contractVersion: task.activeContractVersion ?? run.contractVersion,
        baseIntegrationSha: run.expectedIntegrationSha,
        attemptBaseSha: attemptBase,
        outcome: "interrupted",
        summary: "Worker interrupted by controller restart or /reload",
        startedAt: now,
        endedAt: now,
      });
      this.store.discardAttemptBlackboard(task.id, attemptNum, false);
    });

    const refreshed = this.store.getTask(task.id)!;
    const interruptedCount = countInterruptedAttempts(refreshed);
    if (interruptedCount > run.config.maxInterruptionsPerTask) {
      this.store.updateTask(task.id, {
        status: "failed",
        leaseHeld: false,
        activeRunId: null,
        pendingSpawnRequestId: null,
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "running",
        to: "failed",
        reason: `Exceeded maxInterruptionsPerTask (${run.config.maxInterruptionsPerTask})`,
      });
    } else {
      await this.worktree.rollbackWorkerWorktree(this.runId, task.id, attemptBase);
      this.store.updateTask(task.id, {
        status: "ready",
        leaseHeld: true,
        activeRunId: null,
        pendingSpawnRequestId: null,
      });
      this.appendAudit({
        type: "recovery_action",
        action: "interrupted_worker_rolled_back",
        taskId: task.id,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Contract Review & Freeze
  // -------------------------------------------------------------------------

  getDraft(): ScoutDraft | undefined {
    return this.currentDraft;
  }

  async rescout(feedback: string): Promise<ScoutDraft> {
    return this.withLock(async () => {
      const run = this.requireRun();
      if (run.status !== "contract_review") {
        throw new Error(
          `rescout() is only allowed in contract_review (current status: "${run.status}")`,
        );
      }

      const priorDraft = this.currentDraft;
      this.store.updateRun({ status: "scouting" });
      this.appendAudit({
        type: "run_status_changed",
        from: "contract_review",
        to: "scouting",
        reason: "Operator requested re-scout",
      });

      try {
        const draft = await this.runScoutSession({
          commitSha: run.baseCommit,
          goal: run.goal,
          mode: "initial",
          feedback,
          priorDraft,
        });
        this.persistDraft(draft);
        this.store.writeContracts(draft.contractsMarkdown);
        this.store.updateRun({ status: "contract_review" });
        this.appendAudit({
          type: "run_status_changed",
          from: "scouting",
          to: "contract_review",
        });
        this.emitStateChange();
        return draft;
      } catch (err) {
        // Revert cleanly to contract_review if priorDraft existed.
        if (priorDraft) {
          this.store.updateRun({ status: "contract_review" });
        }
        throw err;
      }
    });
  }

  async approveAndFreeze(
    draft: ScoutDraft,
    overrides?: Partial<RunConfig>,
  ): Promise<SwarmRun> {
    const frozenRun = await this.withLock(async () => {
      const run = this.requireRun();
      if (run.status !== "contract_review") {
        throw new Error(
          `approveAndFreeze() requires contract_review status (current status: "${run.status}")`,
        );
      }

      const mergedConfig = resolveRunConfig({
        ...run.config,
        ...overrides,
        perMergeVerifyCommands:
          overrides?.perMergeVerifyCommands ??
          (run.config.perMergeVerifyCommands.length > 0
            ? run.config.perMergeVerifyCommands
            : draft.suggestedPerMergeVerifyCommands),
        finalVerifyCommands:
          overrides?.finalVerifyCommands ??
          (run.config.finalVerifyCommands.length > 0
            ? run.config.finalVerifyCommands
            : draft.suggestedFinalVerifyCommands),
        worktreeSetupCommand:
          overrides?.worktreeSetupCommand ??
          run.config.worktreeSetupCommand ??
          draft.suggestedWorktreeSetupCommand,
        preserveVerifyCachePaths:
          overrides?.preserveVerifyCachePaths ??
          run.config.preserveVerifyCachePaths ??
          draft.suggestedPreserveVerifyCachePaths,
      });

      const validation = validateScoutDraft(draft, mergedConfig.protectedPaths, {
        caseInsensitive: this.worktree.caseInsensitive,
        allowEmptyTasks: false,
      });
      if (!validation.ok) {
        throw new Error(
          `Invalid ScoutDraft: ${validation.errors.join("; ")}`,
        );
      }
      if (validation.value.tasks.length === 0) {
        throw new Error("Cannot freeze a run with zero tasks");
      }

      await this.worktree.ensureGitExclude();
      await this.worktree.initIntegrationBranch(this.runId, run.baseCommit);
      const verifyWt = await this.worktree.ensureVerifyWorktree(
        this.runId,
        run.baseCommit,
      );

      // Validate preserveVerifyCachePaths against Git (canonical + untracked + ignored).
      for (const cachePath of mergedConfig.preserveVerifyCachePaths ?? []) {
        const check = await this.worktree.isPreservableVerifyCachePath(
          verifyWt,
          cachePath,
          mergedConfig.protectedPaths,
        );
        if (!check.valid) {
          throw new Error(
            check.error ?? `Invalid preserveVerifyCachePath "${cachePath}"`,
          );
        }
      }

      const { sha256: contractHash } = this.store.writeContracts(
        validation.value.contractsMarkdown,
      );
      this.persistDraft(validation.value);

      const updatedRun = this.store.transaction(() => {
        const nextRun = this.store.updateRun({
          status: "running",
          pauseReason: null,
          contractVersion: 1,
          contractSha256: contractHash,
          expectedIntegrationSha: run.baseCommit,
          config: mergedConfig,
        });

        this.store.insertTasks(
          validation.value.tasks.map((t) => ({
            id: t.id,
            title: t.title,
            description: t.description,
            dependsOn: [...t.dependsOn],
            ownedPaths: [...t.ownedPaths],
            acceptanceCriteria: [...t.acceptanceCriteria],
            verifyCommands: t.verifyCommands ? [...t.verifyCommands] : undefined,
            skipPerMergeVerify: t.skipPerMergeVerify,
            skipVerifier: t.skipVerifier,
            proposalDepth: 0,
            leaseHeld: false,
            status: "pending",
            worktreeBranch: taskBranch(this.runId, t.id),
          })),
        );

        this.applyRecomputedStates();
        return nextRun;
      });

      this.pinFromStore(updatedRun, this.store.listTasks());
      this.installBridge();

      this.appendAudit({
        type: "contract_frozen",
        contractVersion: 1,
        contractSha256: contractHash,
        taskCount: validation.value.tasks.length,
      });
      this.appendAudit({
        type: "run_status_changed",
        from: "contract_review",
        to: "running",
      });
      this.emitStateChange();
      return updatedRun;
    });

    await this.startLoop();
    return frozenRun;
  }

  // -------------------------------------------------------------------------
  // Scheduling Loop & Waiting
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
          const tasks = this.store.listTasks();
          const nextMerge = selectNextMergeTask(tasks);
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
            this.mergeLanePromise = this.runMergeLane(mergeTaskId)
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

        await this.dispatchReadyTasksLocked();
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
            this.finalVerifyPromise = this.runFinalVerification()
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
                  this.onAlert?.(diag, "error");
                  const liveRun = this.requireRun();
                  if (liveRun.status === "verifying_final") {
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

        // No dispatchable work left and no tasks failed/integrated (e.g., all skipped).
        if (nonSkipped.length === 0) {
          this.completeRunLocked();
          return;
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

  private maybeResolveSettled(run: SwarmRun): void {
    if (
      !isSettledRunStatus(run.status) ||
      this.mergeLanePromise ||
      this.finalVerifyPromise
    ) {
      return;
    }
    if (this.settledWaiters.length === 0) return;
    const waiters = this.settledWaiters;
    this.settledWaiters = [];
    for (const resolve of waiters) {
      resolve(run);
    }
  }

  private scheduleTick(): void {
    if (this.closed || this.tickScheduled) return;
    this.tickScheduled = true;
    queueMicrotask(() => {
      this.tickScheduled = false;
      void this.tick().catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendAudit({ type: "error", scope: "tick", message: msg });
        this.onAlert?.(`Controller tick error: ${msg}`, "error");
      });
    });
  }

  // -------------------------------------------------------------------------
  // Worker Dispatch & Completion
  // -------------------------------------------------------------------------

  private checkCeilingsLocked(run: SwarmRun): PauseReason | null {
    if (run.budget.spawnsUsed >= run.config.maxTotalSpawns) {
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

  private verifyPinnedContractsLocked(): string {
    const run = this.requireRun();
    const expectedHash = this.pinned?.contractSha256 ?? run.contractSha256;
    const { markdown } = this.store.readContracts(expectedHash);
    return markdown;
  }

  private async dispatchReadyTasksLocked(): Promise<void> {
    const run = this.requireRun();
    if (run.status !== "running") return;

    const tasks = this.store.listTasks();
    const candidates = selectNextDispatchTasks(tasks, run.config, {
      caseInsensitive: this.worktree.caseInsensitive,
    });
    if (candidates.length === 0) return;

    for (const candidate of candidates) {
      const currentRun = this.requireRun();
      if (currentRun.status !== "running" || this.pendingDrainPauseReason) {
        break;
      }

      const ceiling = this.checkCeilingsLocked(currentRun);
      if (ceiling) {
        this.initiateDrainPauseLocked(
          ceiling,
          ceiling === "budget_exceeded"
            ? `Budget ceiling reached ($${currentRun.budget.estimatedCostUsd.toFixed(4)} >= $${currentRun.config.maxBudgetUsd})`
            : `Spawn ceiling reached (${currentRun.budget.spawnsUsed} >= ${currentRun.config.maxTotalSpawns})`,
        );
        break;
      }

      const contractsMarkdown = this.verifyPinnedContractsLocked();
      await this.dispatchSingleWorkerLocked(candidate, currentRun, contractsMarkdown);
    }
  }

  private async dispatchSingleWorkerLocked(
    task: TaskNode,
    run: SwarmRun,
    contractsMarkdown: string,
  ): Promise<void> {
    const wasLeased = task.leaseHeld;
    const attemptNum = this.nextAttemptNumber(task);
    const integrationSha = this.pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;

    // 1. Ensure worker worktree exists; advance cleanly if unleased with zero unmerged commits.
    const initialBase = task.attemptBaseSha ?? integrationSha;
    const wtPath = await this.worktree.ensureWorkerWorktree(
      this.runId,
      task.id,
      initialBase,
    );

    let attemptBaseSha = initialBase;
    if (!wasLeased && task.attemptBaseSha) {
      const adv = await this.worktree.advanceCleanWorkerWorktree(
        this.runId,
        task.id,
        task.attemptBaseSha,
        integrationSha,
      );
      if (adv.advanced) {
        attemptBaseSha = adv.headSha;
      }
    } else if (!task.attemptBaseSha) {
      attemptBaseSha = integrationSha;
    }

    // 2. Provision dependencies (setup command / CoW / symlink).
    const prov = await this.worktree.provisionWorktreeDeps(wtPath, run.config, {
      baseCommit: run.baseCommit,
      targetSha: attemptBaseSha,
      taskOwnedPaths: task.ownedPaths,
      signal: this.verifyAbortController.signal,
    });
    if (prov.strategy === "blocked") {
      throw new Error(
        prov.error ?? `Dependency provisioning blocked for task "${task.id}"`,
      );
    }
    if (prov.warning) {
      this.onAlert?.(prov.warning, "warning");
    }

    // 3. Same-contract scope_violation pre-restoration of validated in-scope A/M/D edits.
    const retryState = selectRetryFailureContext(task, run.contractVersion);
    let retryContext: WorkerRetryContext | undefined =
      this.store.getTaskRetryContext(task.id);
    if (retryState.kind === "failed_attempt") {
      const lastFailed = retryState.attempt;
      if (
        lastFailed.outcome === "scope_violation" &&
        lastFailed.contractVersion === run.contractVersion &&
        attemptBaseSha === lastFailed.attemptBaseSha
      ) {
        const ref = attemptRef(this.runId, task.id, lastFailed.attempt);
        const refSha = await this.worktree.resolveRef(ref);
        if (refSha) {
          const scope = await this.worktree.checkScope(
            attemptBaseSha,
            refSha,
            task.ownedPaths,
            this.pinned?.protectedPaths ?? run.config.protectedPaths,
          );
          const restored = await this.worktree.restoreInScopeEdits(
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
    const token = this.store.issueAttemptToken(task.id, attemptNum);
    const bindingPath = await this.worktree.getWorktreeBindingPath(wtPath);
    writeWorkerBinding(bindingPath, {
      runId: this.runId,
      taskId: task.id,
      attempt: attemptNum,
      token,
      transport: "in_process",
    });

    const requestId = randomUUID();
    const startedAt = nowIso();
    const branch = taskBranch(this.runId, task.id);

    // 5. Persist running state + increment spawnsUsed BEFORE calling runner.spawn.
    this.store.transaction(() => {
      this.store.updateTask(task.id, {
        status: "running",
        leaseHeld: true,
        activeContractVersion: run.contractVersion,
        pendingSpawnRequestId: requestId,
        activeRunId: null,
        attemptBaseSha,
        worktreePath: wtPath,
        worktreeBranch: branch,
      });
      this.store.addBudgetUsage(undefined, true);
    });

    if (!wasLeased) {
      this.appendAudit({
        type: "lease_acquired",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
      });
    }
    this.appendAudit({
      type: "task_status_changed",
      taskId: task.id,
      from: "ready",
      to: "running",
    });

    const updatedTask = this.store.getTask(task.id)!;
    const allTasks = this.store.listTasks();
    const blackboardEntries = this.store.readBlackboard({
      callerTaskId: task.id,
      callerAttempt: attemptNum,
    });
    const prompt = buildWorkerPrompt({
      run: this.requireRun(),
      task: updatedTask,
      contractsMarkdown,
      allTasks,
      blackboardEntries,
      subdirPrefix: this.worktree.subdirPrefix,
      retryContext,
    });

    const roleModel = run.config.roleModels?.["troop-worker"];
    const spawnReq: SpawnRequest = {
      ownerRunId: this.runId,
      nodeId: `${task.id}:work:${attemptNum}`,
      requestId,
      agent: "troop-worker",
      task: prompt,
      cwd: wtPath,
      context: "fresh",
      label: `troop ${task.id} #${attemptNum}`,
      model: roleModel?.model,
      thinking: roleModel?.thinking,
      troopBinding: {
        runId: this.runId,
        taskId: task.id,
        attempt: attemptNum,
        token,
        transport: "in_process",
      },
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
    this.activeWorkersByRequest.set(requestId, meta);
    this.armStallWatchdog({
      requestId,
      role: "troop-worker",
      taskId: task.id,
      label: spawnReq.label ?? `troop ${task.id} #${attemptNum}`,
    });
    this.emitStateChange();

    try {
      const { runId: runnerRunId } = await this.runner.spawn(spawnReq);
      meta.runnerRunId = runnerRunId;
      this.activeWorkersByRunId.set(runnerRunId, meta);
      this.attachWatchdogRunId(requestId, runnerRunId);
      // Only update activeRunId if the task is still running (it might have completed synchronously).
      const liveTask = this.store.getTask(task.id);
      if (liveTask && liveTask.status === "running") {
        this.store.updateTask(task.id, { activeRunId: runnerRunId });
      }
      this.appendAudit({
        type: "worker_spawned",
        taskId: task.id,
        attempt: attemptNum,
        requestId,
        runnerRunId,
        agent: "troop-worker",
      });
    } catch (err) {
      this.clearStallWatchdog(requestId);
      this.activeWorkersByRequest.delete(requestId);
      this.store.revokeAttemptTokens(task.id, attemptNum);
      const msg = err instanceof Error ? err.message : String(err);
      await this.handleWorkerBounceLocked(
        this.store.getTask(task.id)!,
        meta,
        "worker_error",
        `Worker spawn failed: ${msg}`,
        undefined,
        undefined,
        attemptBaseSha,
      );
    }
  }

  private async handleWorkerTerminalEvent(event: RunnerEvent): Promise<void> {
    await this.withLock(async () => {
      if (this.closed) return;

      const meta =
        (event.requestId
          ? this.activeWorkersByRequest.get(event.requestId)
          : undefined) ?? this.activeWorkersByRunId.get(event.runId);
      if (!meta) return;

      this.clearStallWatchdog(meta.requestId);
      this.activeWorkersByRequest.delete(meta.requestId);
      if (meta.runnerRunId) {
        this.activeWorkersByRunId.delete(meta.runnerRunId);
      }
      this.activeWorkersByRunId.delete(event.runId);

      const task = this.store.getTask(meta.taskId);
      if (!task || task.status !== "running") {
        return;
      }

      // Revoke bearer token & account per-attempt usage immediately.
      this.store.revokeAttemptTokens(task.id, meta.attempt);
      if (event.usage) {
        const totalBudget = this.store.addBudgetUsage(event.usage, false);
        this.appendAudit({
          type: "budget_updated",
          role: "troop-worker",
          runnerRunId: event.runId,
          usage: event.usage,
          totalBudget,
        });
      }

      // Check for unresolved contract_blocker posted during this attempt.
      const contractBlockers = this.store
        .readBlackboard({
          kind: "contract_blocker",
          includeProvisional: true,
        })
        .filter(
          (e) =>
            e.taskId === task.id &&
            e.attempt === meta.attempt &&
            e.status === "provisional",
        );

      if (contractBlockers.length > 0) {
        const blockerSummary = contractBlockers
          .map((b) => b.summary)
          .join("\n");
        this.setLastDiagnostic(
          `Task "${task.id}" posted contract_blocker:\n${blockerSummary}`,
        );
        const now = nowIso();
        const run = this.requireRun();
        const integrationSha =
          this.pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
        await this.worktree.rollbackWorkerWorktree(
          this.runId,
          task.id,
          meta.attemptBaseSha,
        );
        const zeroUnmerged = await this.worktree.isAncestor(
          meta.attemptBaseSha,
          integrationSha,
        );

        this.store.transaction(() => {
          this.store.recordAttempt(task.id, {
            attempt: meta.attempt,
            runId: event.runId,
            contractVersion: meta.contractVersion,
            baseIntegrationSha: meta.baseIntegrationSha,
            attemptBaseSha: meta.attemptBaseSha,
            outcome: "contract_blocked",
            summary: blockerSummary,
            startedAt: meta.startedAt,
            endedAt: now,
          });
          this.store.discardAttemptBlackboard(task.id, meta.attempt, true);
          this.store.setTaskRetryContext(task.id, null);
          this.store.updateTask(task.id, {
            status: "ready",
            leaseHeld: !zeroUnmerged,
            activeRunId: null,
            pendingSpawnRequestId: null,
          });
        });

        this.appendAudit({
          type: "attempt_recorded",
          taskId: task.id,
          attempt: meta.attempt,
          outcome: "contract_blocked",
          summary: blockerSummary,
        });
        if (zeroUnmerged) {
          this.appendAudit({
            type: "lease_released",
            taskId: task.id,
            ownedPaths: [...task.ownedPaths],
            reason: "contract_blocked_zero_unmerged",
          });
        }
        this.initiateDrainPauseLocked(
          "contract_amendment",
          `Task "${task.id}" reported contract_blocker`,
        );
        this.emitStateChange();
        this.scheduleTick();
        return;
      }

      if (event.type === "stopped") {
        await this.handleWorkerInterruptedLocked(
          task,
          meta,
          event.runId,
          event.error ?? "Worker cancelled or interrupted",
        );
        this.emitStateChange();
        this.scheduleTick();
        return;
      }

      if (event.type === "failed") {
        const errMsg = event.error ?? "Worker execution failed";
        await this.handleWorkerBounceLocked(
          task,
          meta,
          "worker_error",
          errMsg,
          event.runId,
          undefined,
          meta.attemptBaseSha,
        );
        this.emitStateChange();
        this.scheduleTick();
        return;
      }

      // Worker completed normally -> enter serialized merge queue.
      this.store.updateTask(task.id, {
        status: "queued_for_merge",
        activeRunId: event.runId,
        pendingSpawnRequestId: null,
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "running",
        to: "queued_for_merge",
      });
      this.emitStateChange();
      this.scheduleTick();
    });
  }

  private async handleWorkerInterruptedLocked(
    task: TaskNode,
    meta: ActiveWorkerMeta,
    runnerRunId: string,
    summary: string,
  ): Promise<void> {
    const run = this.requireRun();
    const now = nowIso();

    this.store.transaction(() => {
      this.store.recordAttempt(task.id, {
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
      this.store.discardAttemptBlackboard(task.id, meta.attempt, false);
    });

    this.appendAudit({
      type: "attempt_recorded",
      taskId: task.id,
      attempt: meta.attempt,
      outcome: "interrupted",
      summary,
    });

    const refreshed = this.store.getTask(task.id)!;
    const interruptedCount = countInterruptedAttempts(refreshed);
    if (interruptedCount > run.config.maxInterruptionsPerTask) {
      this.store.transaction(() => {
        this.store.updateTask(task.id, {
          status: "failed",
          leaseHeld: false,
          activeRunId: null,
          pendingSpawnRequestId: null,
        });
        this.applyRecomputedStates();
      });
      this.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "max_interruptions_exceeded",
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "running",
        to: "failed",
        reason: `Exceeded maxInterruptionsPerTask (${run.config.maxInterruptionsPerTask})`,
      });
      if (run.config.onTaskFailure === "pause_immediately") {
        this.initiateDrainPauseLocked(
          "task_failed",
          `Task "${task.id}" exceeded maxInterruptionsPerTask`,
        );
      }
    } else {
      await this.worktree.rollbackWorkerWorktree(
        this.runId,
        task.id,
        meta.attemptBaseSha,
      );
      this.store.updateTask(task.id, {
        status: "ready",
        leaseHeld: true,
        activeRunId: null,
        pendingSpawnRequestId: null,
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "running",
        to: "ready",
        reason: "Interrupted; rolled back cleanly",
      });
    }
  }

  private async handleWorkerBounceLocked(
    task: TaskNode,
    meta: ActiveWorkerMeta,
    outcome: Exclude<AttemptOutcome, "integrated" | "interrupted" | "contract_blocked">,
    summary: string,
    runnerRunId: string | undefined,
    opts?: {
      verifiedIntegrationSha?: string;
      workerHeadSha?: string;
      verdict?: VerifierVerdict;
      retryContext?: WorkerRetryContext;
      rollbackTargetSha?: string;
      updateAttemptBaseSha?: string;
      keepWorktreeOnFailure?: boolean;
    },
    defaultRollbackSha?: string,
  ): Promise<void> {
    const run = this.requireRun();
    const now = nowIso();

    this.store.transaction(() => {
      this.store.recordAttempt(task.id, {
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
      this.store.discardAttemptBlackboard(task.id, meta.attempt, false);
      this.store.setTaskRetryContext(task.id, opts?.retryContext ?? null);
    });

    this.appendAudit({
      type: "attempt_recorded",
      taskId: task.id,
      attempt: meta.attempt,
      outcome,
      summary,
      workerHeadSha: opts?.workerHeadSha,
      verifiedIntegrationSha: opts?.verifiedIntegrationSha,
    });

    const refreshed = this.store.getTask(task.id)!;
    const failedAttempts = countFailedAttempts(refreshed);
    const willRetry = failedAttempts <= run.config.maxRetriesPerTask;

    const rollbackTarget = opts?.rollbackTargetSha ?? defaultRollbackSha;
    if (willRetry) {
      if (rollbackTarget) {
        await this.worktree.rollbackWorkerWorktree(
          this.runId,
          task.id,
          rollbackTarget,
        );
      }
      this.store.updateTask(task.id, {
        status: "ready",
        leaseHeld: true,
        activeRunId: null,
        pendingSpawnRequestId: null,
        candidateCommitSha: null,
        attemptBaseSha: opts?.updateAttemptBaseSha ?? meta.attemptBaseSha,
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: task.status,
        to: "ready",
        reason: `Retry after ${outcome} (${failedAttempts}/${run.config.maxRetriesPerTask})`,
      });
    } else {
      if (!opts?.keepWorktreeOnFailure && rollbackTarget && opts?.updateAttemptBaseSha) {
        await this.worktree.rollbackWorkerWorktree(
          this.runId,
          task.id,
          rollbackTarget,
        );
      }
      this.store.transaction(() => {
        this.store.updateTask(task.id, {
          status: "failed",
          leaseHeld: false,
          activeRunId: null,
          pendingSpawnRequestId: null,
          candidateCommitSha: null,
          attemptBaseSha: opts?.updateAttemptBaseSha ?? meta.attemptBaseSha,
        });
        this.applyRecomputedStates();
      });
      this.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: `exhausted_retries_${outcome}`,
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: task.status,
        to: "failed",
        reason: `Exhausted retries after ${outcome}`,
      });
      if (run.config.onTaskFailure === "pause_immediately") {
        this.initiateDrainPauseLocked(
          "task_failed",
          `Task "${task.id}" failed (${outcome})`,
        );
      }
    }
  }

  // -------------------------------------------------------------------------
  // Serialized Merge & Verification Queue (Steps 0–5)
  // -------------------------------------------------------------------------

  private async runMergeLane(taskId: string): Promise<void> {
    const startSnap = await this.withLock(async () => {
      const run = this.requireRun();
      const task = this.store.getTask(taskId);
      if (!task || task.status !== "verifying") return null;
      return { run, task };
    });
    if (!startSnap) return;

    const { run, task } = startSnap;
    const pinned = this.pinned;
    const expectedIntegrationSha =
      pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
    const protectedPaths = pinned?.protectedPaths ?? run.config.protectedPaths;
    const attemptNum = this.nextAttemptNumber(task);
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

    const verifyResetConfig = {
      preserveVerifyCachePaths: pinned
        ? [...pinned.preserveVerifyCachePaths]
        : run.config.preserveVerifyCachePaths,
      protectedPaths: [...protectedPaths],
    };

    const resetVerifyClean = async () => {
      await this.worktree.resetVerifyWorktree(
        this.runId,
        expectedIntegrationSha,
        verifyResetConfig,
        { baseCommit: run.baseCommit },
      );
    };

    // Stale-contract defense-in-depth check before Step 0.
    if (
      task.activeContractVersion !== undefined &&
      task.activeContractVersion < run.contractVersion
    ) {
      await this.withLock(async () => {
        const now = nowIso();
        await this.worktree.rollbackWorkerWorktree(
          this.runId,
          task.id,
          expectedIntegrationSha,
        );
        this.store.transaction(() => {
          this.store.recordAttempt(task.id, {
            attempt: attemptNum,
            runId: task.activeRunId,
            contractVersion: meta.contractVersion,
            baseIntegrationSha: expectedIntegrationSha,
            attemptBaseSha,
            verifiedIntegrationSha: expectedIntegrationSha,
            outcome: "contract_blocked",
            summary: `Stale contractVersion v${task.activeContractVersion} < v${run.contractVersion}`,
            startedAt: meta.startedAt,
            endedAt: now,
          });
          this.store.discardAttemptBlackboard(task.id, attemptNum, false);
          this.store.setTaskRetryContext(task.id, null);
          this.store.updateTask(task.id, {
            status: "ready",
            leaseHeld: false,
            activeContractVersion: null,
            activeRunId: null,
            attemptBaseSha: expectedIntegrationSha,
          });
        });
        this.emitStateChange();
      });
      return;
    }

    // ---- Step 0: Worker Snapshot & No-op Guard ----
    const priorRetry = selectRetryFailureContext(task, run.contractVersion);
    const lastFailedAttempt =
      priorRetry.kind === "failed_attempt" ? priorRetry.attempt : undefined;

    const snap = await this.worktree.snapshotWorkerWorktree({
      runId: this.runId,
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
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        await this.handleWorkerBounceLocked(
          live,
          meta,
          "worker_error",
          snap.summary,
          task.activeRunId,
          {
            verifiedIntegrationSha: expectedIntegrationSha,
            workerHeadSha: snap.workerHeadSha,
            rollbackTargetSha: attemptBaseSha,
            keepWorktreeOnFailure: true,
          },
        );
        this.emitStateChange();
      });
      return;
    }

    if (!snap.hasDiff) {
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        await this.handleWorkerBounceLocked(
          live,
          meta,
          "worker_error",
          "Worker produced an empty diff relative to integration merge-base",
          task.activeRunId,
          {
            verifiedIntegrationSha: expectedIntegrationSha,
            workerHeadSha: snap.workerHeadSha,
            rollbackTargetSha: attemptBaseSha,
            keepWorktreeOnFailure: true,
          },
        );
        this.emitStateChange();
      });
      return;
    }

    // ---- Step 1: Strict Scope Check ----
    const scope = await this.worktree.checkScope(
      snap.mergeBaseSha,
      snap.workerHeadSha,
      task.ownedPaths,
      protectedPaths,
    );

    if (!scope.ok) {
      const ref = await this.worktree.pinAttemptRef(
        this.runId,
        task.id,
        attemptNum,
        snap.workerHeadSha,
      );
      const summary = scope.violations
        .map((v) => `${v.path} (${v.reason}): ${v.detail}`)
        .join("\n");
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        await this.handleWorkerBounceLocked(
          live,
          meta,
          "scope_violation",
          summary,
          task.activeRunId,
          {
            verifiedIntegrationSha: expectedIntegrationSha,
            workerHeadSha: snap.workerHeadSha,
            rollbackTargetSha: attemptBaseSha,
            keepWorktreeOnFailure: true,
            retryContext: {
              attemptRef: ref,
              violatingPaths: scope.violations.map((v) => v.path),
            },
          },
        );
        this.emitStateChange();
      });
      return;
    }

    // ---- Step 2: Candidate Squash Merge in <verifyWt> ----
    const cand = await this.worktree.createCandidateCommit({
      runId: this.runId,
      taskId: task.id,
      workerHeadSha: snap.workerHeadSha,
      expectedIntegrationSha,
      ownedPaths: task.ownedPaths,
      protectedPaths,
      config: verifyResetConfig,
      baseCommit: run.baseCommit,
    });

    if (cand.status === "conflict") {
      const ref = await this.worktree.pinAttemptRef(
        this.runId,
        task.id,
        attemptNum,
        snap.workerHeadSha,
      );
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        await this.handleWorkerBounceLocked(
          live,
          meta,
          "rebase_conflict",
          cand.summary,
          task.activeRunId,
          {
            verifiedIntegrationSha: expectedIntegrationSha,
            workerHeadSha: snap.workerHeadSha,
            rollbackTargetSha: expectedIntegrationSha,
            updateAttemptBaseSha: expectedIntegrationSha,
            keepWorktreeOnFailure: true,
            retryContext: {
              attemptRef: ref,
              conflictingPaths: cand.conflictingPaths,
              conflictDiff: cand.summary,
            },
          },
        );
        this.emitStateChange();
      });
      return;
    }

    if (cand.status === "empty") {
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        await this.handleWorkerBounceLocked(
          live,
          meta,
          "worker_error",
          cand.summary,
          task.activeRunId,
          {
            verifiedIntegrationSha: expectedIntegrationSha,
            workerHeadSha: snap.workerHeadSha,
            rollbackTargetSha: attemptBaseSha,
            keepWorktreeOnFailure: true,
          },
        );
        this.emitStateChange();
      });
      return;
    }

    if (cand.status === "scope_violation") {
      const ref = await this.worktree.pinAttemptRef(
        this.runId,
        task.id,
        attemptNum,
        snap.workerHeadSha,
      );
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (!live || live.status !== "verifying") return;
        await this.handleWorkerBounceLocked(
          live,
          meta,
          "scope_violation",
          cand.summary,
          task.activeRunId,
          {
            verifiedIntegrationSha: expectedIntegrationSha,
            workerHeadSha: snap.workerHeadSha,
            rollbackTargetSha: attemptBaseSha,
            keepWorktreeOnFailure: true,
            retryContext: {
              attemptRef: ref,
              violatingPaths: cand.violations.map((v) => v.path),
            },
          },
        );
        this.emitStateChange();
      });
      return;
    }

    const { candidateCommitSha, diffText } = cand;
    const verifyWt = this.worktree.verifyWorktreePath(this.runId);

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
      const prov = await this.worktree.provisionWorktreeDeps(
        verifyWt,
        run.config,
        {
          baseCommit: run.baseCommit,
          targetSha: candidateCommitSha,
          taskOwnedPaths: task.ownedPaths,
          signal: this.verifyAbortController.signal,
        },
      );
      if (prov.strategy === "blocked") {
        await resetVerifyClean();
        throw new Error(
          prov.error ?? `Dependency provisioning blocked in <verifyWt>`,
        );
      }

      const verifyRes = await this.worktree.runVerifyCommands(
        verifyWt,
        allStep3Cmds,
        { signal: this.verifyAbortController.signal },
      );

      for (const cmdRes of verifyRes.results) {
        this.appendAudit({
          type: "verify_command_finished",
          phase: "per_merge",
          taskId: task.id,
          command: cmdRes.command,
          exitCode: cmdRes.exitCode,
          durationMs: cmdRes.durationMs,
          outputSnippet: (cmdRes.stderr || cmdRes.stdout).slice(0, 2000),
          dirtyPaths: verifyRes.dirtyPaths.length > 0 ? verifyRes.dirtyPaths : undefined,
        });
      }

      if (this.closed || this.verifyAbortController.signal.aborted) {
        await resetVerifyClean();
        return;
      }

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

        await this.worktree.rollbackWorkerWorktree(
          this.runId,
          task.id,
          candidateCommitSha,
        );
        await resetVerifyClean();

        await this.withLock(async () => {
          const live = this.store.getTask(task.id);
          if (!live || live.status !== "verifying") return;
          await this.handleWorkerBounceLocked(
            live,
            meta,
            "verify_cmd_failed",
            summary,
            task.activeRunId,
            {
              verifiedIntegrationSha: expectedIntegrationSha,
              workerHeadSha: snap.workerHeadSha,
              updateAttemptBaseSha: candidateCommitSha,
              keepWorktreeOnFailure: true,
              retryContext: {
                failedCommand: failedCmd?.command,
                exitCode: failedCmd?.exitCode,
                commandOutput: output,
                dirtyPaths: verifyRes.dirtyPaths,
              },
            },
          );
          this.emitStateChange();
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
      const reviewOutcome = await this.runFreshVerifierStep({
        task,
        attemptNum,
        verifyWt,
        diffText,
        expectedIntegrationSha,
        candidateCommitSha,
        resetVerifyClean,
      });

      if (reviewOutcome.kind === "return_to_queue_and_pause") {
        await resetVerifyClean();
        await this.withLock(async () => {
          if (this.closed) return;
          const live = this.store.getTask(task.id);
          if (!live || live.status !== "verifying") return;
          this.store.updateTask(task.id, {
            status: "queued_for_merge",
            candidateCommitSha: null,
          });
          this.appendAudit({
            type: "task_status_changed",
            taskId: task.id,
            from: "verifying",
            to: "queued_for_merge",
            reason: reviewOutcome.diagnostic,
          });
          if (reviewOutcome.pauseReason === "verifier_escalation") {
            this.store.setLastEscalatedTaskId(task.id);
          }
          if (reviewOutcome.diagnostic) {
            this.setLastDiagnostic(reviewOutcome.diagnostic);
          }
          if (!isRunTerminal(this.requireRun().status)) {
            this.initiateDrainPauseLocked(
              reviewOutcome.pauseReason,
              reviewOutcome.diagnostic,
            );
          }
          this.emitStateChange();
        });
        return;
      }

      if (reviewOutcome.kind === "rejected") {
        await this.worktree.rollbackWorkerWorktree(
          this.runId,
          task.id,
          candidateCommitSha,
        );
        await resetVerifyClean();
        const summary = reviewOutcome.verdict.blockers
          .map((b) => `[${b.category}] ${b.path}: ${b.description}`)
          .join("\n");
        await this.withLock(async () => {
          const live = this.store.getTask(task.id);
          if (!live || live.status !== "verifying") return;
          await this.handleWorkerBounceLocked(
            live,
            meta,
            "verifier_rejected",
            summary,
            task.activeRunId,
            {
              verifiedIntegrationSha: expectedIntegrationSha,
              workerHeadSha: snap.workerHeadSha,
              verdict: reviewOutcome.verdict,
              updateAttemptBaseSha: candidateCommitSha,
              keepWorktreeOnFailure: true,
              retryContext: {
                diffSummary: diffText.slice(0, 4000),
              },
            },
          );
          this.emitStateChange();
        });
        return;
      }

      finalVerdict = reviewOutcome.verdict;
    }

    // ---- Step 5: Atomic CAS Integration ----
    await this.withLock(async () => {
      const live = this.store.getTask(task.id);
      if (!live || live.status !== "verifying") return;
      this.store.updateTask(task.id, { candidateCommitSha });
    });

    const cas = await this.worktree.advanceIntegrationRefCas(
      this.runId,
      candidateCommitSha,
      expectedIntegrationSha,
    );
    if (!cas.ok) {
      await resetVerifyClean();
      await this.withLock(async () => {
        const live = this.store.getTask(task.id);
        if (live && live.status === "verifying") {
          this.store.updateTask(task.id, {
            status: "queued_for_merge",
            candidateCommitSha: null,
          });
        }
        this.appendAudit({
          type: "error",
          scope: "cas_integration",
          taskId: task.id,
          message: cas.error ?? "CAS integration ref update failed",
        });
        this.initiateDrainPauseLocked(
          "recovered",
          cas.error ?? "Integration ref diverged unexpectedly during CAS",
        );
        this.emitStateChange();
      });
      return;
    }

    await this.withLock(async () => {
      const now = nowIso();
      const currentRun = this.requireRun();
      const transitions = this.store.transaction(() => {
        this.store.recordAttempt(task.id, {
          attempt: attemptNum,
          runId: task.activeRunId,
          contractVersion: meta.contractVersion,
          baseIntegrationSha: meta.baseIntegrationSha,
          attemptBaseSha,
          verifiedIntegrationSha: candidateCommitSha,
          workerHeadSha: snap.workerHeadSha,
          outcome: "integrated",
          summary: "Integrated cleanly onto integration branch",
          verdict: finalVerdict,
          startedAt: meta.startedAt,
          endedAt: now,
        });
        this.store.updateRun({ expectedIntegrationSha: candidateCommitSha });
        this.store.updateTask(task.id, {
          status: "integrated",
          leaseHeld: false,
          candidateCommitSha: null,
          activeRunId: null,
          pendingSpawnRequestId: null,
          integratedContractVersion: meta.contractVersion,
        });
        const committedCount = this.store.commitAttemptBlackboard(
          task.id,
          attemptNum,
        );
        this.store.setTaskRetryContext(task.id, null);
        if (this.store.getLastEscalatedTaskId() === task.id) {
          this.store.setLastEscalatedTaskId(null);
        }
        const trs = this.applyRecomputedStates();
        return { committedCount, trs };
      });

      if (this.pinned) {
        this.pinned.expectedIntegrationSha = candidateCommitSha;
      }

      this.appendAudit({
        type: "integration_advanced",
        taskId: task.id,
        previousSha: expectedIntegrationSha,
        newSha: candidateCommitSha,
      });
      this.appendAudit({
        type: "attempt_recorded",
        taskId: task.id,
        attempt: attemptNum,
        outcome: "integrated",
        summary: "Integrated cleanly",
        workerHeadSha: snap.workerHeadSha,
        verifiedIntegrationSha: candidateCommitSha,
      });
      if (transitions.committedCount > 0) {
        this.appendAudit({
          type: "blackboard_status_changed",
          taskId: task.id,
          attempt: attemptNum,
          from: "provisional",
          to: "committed",
          count: transitions.committedCount,
        });
      }
      this.appendAudit({
        type: "lease_released",
        taskId: task.id,
        ownedPaths: [...task.ownedPaths],
        reason: "integrated",
      });
      this.appendAudit({
        type: "task_status_changed",
        taskId: task.id,
        from: "verifying",
        to: "integrated",
      });

      // Keep verifyWt in sync at new integration tip (non-blocking cleanup of workerWt follows).
      void currentRun;
      this.emitStateChange();
    });

    await this.worktree.pruneWorkerWorktree(this.runId, task.id, true);
    await this.worktree.pruneTaskAttemptRefs(this.runId, task.id);
  }

  private async runFreshVerifierStep(args: {
    task: TaskNode;
    attemptNum: number;
    verifyWt: string;
    diffText: string;
    expectedIntegrationSha: string;
    candidateCommitSha: string;
    resetVerifyClean: () => Promise<void>;
  }): Promise<
    | { kind: "passed"; verdict: VerifierVerdict }
    | { kind: "rejected"; verdict: VerifierVerdict }
    | { kind: "return_to_queue_and_pause"; pauseReason: PauseReason; diagnostic: string }
  > {
    const { task, attemptNum, verifyWt, diffText } = args;
    const priorRejected = [...task.attempts]
      .reverse()
      .find((a) => a.outcome === "verifier_rejected" && a.verdict)?.verdict;

    const runSnap = this.requireRun();
    const maxRetries = runSnap.config.maxVerifierRetries;
    const stepAbortSignal = this.verifyAbortController.signal;
    let schemaFeedback: string | undefined;

    for (let retry = 0; retry <= maxRetries; retry++) {
      if (
        this.closed ||
        stepAbortSignal.aborted ||
        this.pendingDrainPauseReason !== null ||
        isRunTerminal(this.requireRun().status)
      ) {
        return {
          kind: "return_to_queue_and_pause",
          pauseReason: this.pendingDrainPauseReason ?? "user",
          diagnostic: `troop-verifier interrupted for task "${task.id}"`,
        };
      }

      // Check ceilings & contracts integrity inside lock before each verifier spawn.
      const preCheck = await this.withLock(async () => {
        const currentRun = this.requireRun();
        const ceiling = this.checkCeilingsLocked(currentRun);
        if (ceiling) {
          return { blocked: ceiling as PauseReason };
        }
        const contractsMarkdown = this.verifyPinnedContractsLocked();
        const allTasks = this.store.listTasks();
        const blackboardEntries = this.store.readBlackboard({
          callerTaskId: task.id,
          callerAttempt: attemptNum,
        });
        this.store.addBudgetUsage(undefined, true);
        return {
          blocked: null,
          run: currentRun,
          contractsMarkdown,
          allTasks,
          blackboardEntries,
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
        subdirPrefix: this.worktree.subdirPrefix,
        priorVerdict: priorRejected,
        schemaFeedback,
      });

      const roleModel = preCheck.run!.config.roleModels?.["troop-verifier"];
      const requestId = randomUUID();
      const event = await this.spawnAndWaitDelegation({
        ownerRunId: this.runId,
        nodeId: `${task.id}:verify:${attemptNum}:${retry}`,
        requestId,
        agent: "troop-verifier",
        task: prompt,
        cwd: verifyWt,
        context: "fresh",
        label: `troop verify ${task.id} #${attemptNum}${retry > 0 ? ` (retry ${retry})` : ""}`,
        model: roleModel?.model,
        thinking: roleModel?.thinking,
        outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
        toolBudget: {
          soft: preCheck.run!.config.verifierToolBudget.soft,
          hard: preCheck.run!.config.verifierToolBudget.hard,
          block: READ_SEARCH_BLOCK_TOOLS,
        },
      });

      if (event.usage) {
        await this.withLock(async () => {
          const totalBudget = this.store.addBudgetUsage(event.usage, false);
          this.appendAudit({
            type: "budget_updated",
            role: "troop-verifier",
            runnerRunId: event.runId,
            usage: event.usage!,
            totalBudget,
          });
        });
      }

      if (event.type !== "completed") {
        if (
          this.closed ||
          stepAbortSignal.aborted ||
          this.pendingDrainPauseReason !== null ||
          isRunTerminal(this.requireRun().status)
        ) {
          return {
            kind: "return_to_queue_and_pause",
            pauseReason: this.pendingDrainPauseReason ?? "user",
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
        { caseInsensitive: this.worktree.caseInsensitive },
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
      this.appendAudit({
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
          esc.affectedPaths && esc.affectedPaths.length > 0
            ? `Affected paths: ${esc.affectedPaths.join(", ")}`
            : "",
        ]
          .filter(Boolean)
          .join("\n");

        await this.withLock(async () => {
          this.store.postBlackboardEntry({
            taskId: "controller",
            kind: "warning",
            summary: detail.slice(0, 2000),
            paths: esc.affectedPaths,
          });
        });

        return {
          kind: "return_to_queue_and_pause",
          pauseReason,
          diagnostic: detail,
        };
      }

      return { kind: "rejected", verdict };
    }

    return {
      kind: "return_to_queue_and_pause",
      pauseReason: "verifier_error",
      diagnostic: `troop-verifier exhausted retries for task "${task.id}"`,
    };
  }

  // -------------------------------------------------------------------------
  // Final Verification (`verifying_final`)
  // -------------------------------------------------------------------------

  private async runFinalVerification(): Promise<void> {
    const run = this.requireRun();
    const pinned = this.pinned;
    const expectedSha =
      pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
    const finalCmds =
      pinned?.finalVerifyCommands ?? run.config.finalVerifyCommands;
    const verifyConfig = {
      preserveVerifyCachePaths: pinned
        ? [...pinned.preserveVerifyCachePaths]
        : run.config.preserveVerifyCachePaths,
      protectedPaths: [
        ...(pinned?.protectedPaths ?? run.config.protectedPaths),
      ],
    };

    const verifyWt = await this.worktree.resetVerifyWorktree(
      this.runId,
      expectedSha,
      verifyConfig,
      { baseCommit: run.baseCommit },
    );

    if (finalCmds.length > 0) {
      const prov = await this.worktree.provisionWorktreeDeps(
        verifyWt,
        run.config,
        {
          baseCommit: run.baseCommit,
          targetSha: expectedSha,
          signal: this.verifyAbortController.signal,
        },
      );
      if (prov.strategy === "blocked") {
        await this.withLock(async () => {
          this.setLastDiagnostic(
            prov.error ?? "Dependency provisioning blocked in verifying_final",
          );
          this.transitionToPausedLocked("final_verify_failed");
        });
        return;
      }

      const verifyRes = await this.worktree.runVerifyCommands(
        verifyWt,
        finalCmds,
        { signal: this.verifyAbortController.signal },
      );

      for (const cmdRes of verifyRes.results) {
        this.appendAudit({
          type: "verify_command_finished",
          phase: "final",
          command: cmdRes.command,
          exitCode: cmdRes.exitCode,
          durationMs: cmdRes.durationMs,
          outputSnippet: (cmdRes.stderr || cmdRes.stdout).slice(0, 2000),
          dirtyPaths:
            verifyRes.dirtyPaths.length > 0 ? verifyRes.dirtyPaths : undefined,
        });
      }

      if (this.closed || this.verifyAbortController.signal.aborted) {
        return;
      }

      if (!verifyRes.ok) {
        const failed = verifyRes.failedCommand;
        const diag = failed
          ? `Final verification command "${failed.command}" failed (exit ${failed.exitCode}):\n${[failed.stdout.trim(), failed.stderr.trim()].filter(Boolean).join("\n")}`
          : `Final verification left unexpected dirty paths: ${verifyRes.dirtyPaths.join(", ")}`;
        await this.withLock(async () => {
          this.setLastDiagnostic(diag);
          this.transitionToPausedLocked("final_verify_failed");
        });
        return;
      }
    }

    await this.withLock(async () => {
      const live = this.requireRun();
      if (live.status !== "verifying_final") return;
      this.completeRunLocked();
    });
  }

  private completeRunLocked(): void {
    const current = this.requireRun();
    const updated = this.store.updateRun({
      status: "completed",
      pauseReason: null,
    });
    unregisterRunBridge(this.runId);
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
    if (alertMsg) {
      this.onAlert?.(alertMsg, "warning");
    }
    // If nothing is currently running or verifying, transition immediately.
    const tasks = this.store.listTasks();
    const activeCount = tasks.filter(
      (t) => t.status === "running" || t.status === "verifying",
    ).length;
    if (activeCount === 0 && !this.mergeLanePromise && !this.finalVerifyPromise) {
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
    const updated = this.store.updateRun({
      status: "paused",
      pauseReason: reason,
    });
    this.appendAudit({
      type: "run_status_changed",
      from: current.status,
      to: "paused",
      pauseReason: reason,
    });
    this.emitStateChange();
    this.maybeResolveSettled(updated);
  }

  // -------------------------------------------------------------------------
  // Operator Actions
  // -------------------------------------------------------------------------

  async pause(opts?: PauseOptions): Promise<SwarmRun> {
    const reason: PauseReason = opts?.reason ?? "user";
    const activeRunIdsToStop: string[] = [];

    await this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        throw new Error(`Cannot pause terminal run "${this.runId}" (${run.status})`);
      }
      if (run.status === "paused") return;

      this.pendingDrainPauseReason = reason;
      if (opts?.stopActive) {
        this.verifyAbortController.abort();
        this.verifyAbortController = new AbortController();
        for (const meta of this.activeWorkersByRequest.values()) {
          if (meta.runnerRunId) {
            activeRunIdsToStop.push(meta.runnerRunId);
          }
        }
        for (const waiter of this.pendingDelegations.values()) {
          if (waiter.runId && !activeRunIdsToStop.includes(waiter.runId)) {
            activeRunIdsToStop.push(waiter.runId);
          }
        }
        const tasks = this.store.listTasks();
        for (const t of tasks) {
          if (t.status === "running" && t.activeRunId && !activeRunIdsToStop.includes(t.activeRunId)) {
            activeRunIdsToStop.push(t.activeRunId);
          }
        }
      }
    });

    for (const rId of activeRunIdsToStop) {
      await this.runner.stop(rId);
    }

    await this.withLock(async () => {
      const tasks = this.store.listTasks();
      const activeCount = tasks.filter(
        (t) => t.status === "running" || t.status === "verifying",
      ).length;
      if (activeCount === 0 && !this.mergeLanePromise && !this.finalVerifyPromise) {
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
      if (opts?.maxBudgetUsd !== undefined) {
        if (!Number.isFinite(opts.maxBudgetUsd) || opts.maxBudgetUsd <= 0) {
          throw new Error("--max-budget must be a positive number");
        }
        nextConfig.maxBudgetUsd = opts.maxBudgetUsd;
      }
      if (opts?.maxTotalSpawns !== undefined) {
        if (
          !Number.isInteger(opts.maxTotalSpawns) ||
          opts.maxTotalSpawns < 1
        ) {
          throw new Error("--max-spawns must be a positive integer");
        }
        nextConfig.maxTotalSpawns = opts.maxTotalSpawns;
      }

      if (
        run.pauseReason === "budget_exceeded" &&
        nextConfig.maxBudgetUsd !== undefined &&
        run.budget.estimatedCostUsd >= nextConfig.maxBudgetUsd
      ) {
        throw new Error(
          `Budget ceiling still reached ($${run.budget.estimatedCostUsd.toFixed(4)} >= $${nextConfig.maxBudgetUsd}). Pass --max-budget <usd> greater than current spend to resume.`,
        );
      }
      if (
        run.pauseReason === "spawn_ceiling" &&
        run.budget.spawnsUsed >= nextConfig.maxTotalSpawns
      ) {
        throw new Error(
          `Spawn ceiling still reached (${run.budget.spawnsUsed} >= ${nextConfig.maxTotalSpawns}). Pass --max-spawns <n> greater than ${run.budget.spawnsUsed} to resume.`,
        );
      }

      this.pendingDrainPauseReason = null;
      this.verifyAbortController = new AbortController();

      const updated = this.store.updateRun({
        status: "running",
        pauseReason: null,
        config: nextConfig,
      });

      this.pinFromStore(updated, this.store.listTasks());
      this.installBridge();
      this.applyRecomputedStates();

      this.appendAudit({
        type: "run_status_changed",
        from: "paused",
        to: "running",
        reason: "Resumed by operator",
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
      if (!task) {
        throw new Error(`Unknown task "${taskId}"`);
      }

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
          const nextAttemptNum = this.nextAttemptNumber(task);
          this.store.discardAttemptBlackboard(task.id, nextAttemptNum, false);
        }
        if (staleContract) {
          this.store.setTaskRetryContext(task.id, null);
        }
        if (this.store.getLastEscalatedTaskId() === task.id) {
          this.store.setLastEscalatedTaskId(null);
        }
        const nextTask = this.store.updateTask(task.id, {
          status: "ready",
          retryResetAttempt: latestAttemptNum,
          attemptBaseSha: targetSha,
          activeRunId: null,
          pendingSpawnRequestId: null,
          candidateCommitSha: null,
          leaseHeld: task.status === "queued_for_merge" ? task.leaseHeld : false,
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
      if (!task) {
        throw new Error(`Unknown task "${taskId}"`);
      }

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
      const nextAttemptNum = this.nextAttemptNumber(task);

      const updated = this.store.transaction(() => {
        this.store.discardAttemptBlackboard(task.id, nextAttemptNum, false);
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
        while (existingIds.has(`t_add_${idx}`)) {
          idx++;
        }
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

      if (this.pinned) {
        this.pinned.taskFlags.set(inserted.id, {
          verifyCommands: inserted.verifyCommands
            ? [...inserted.verifyCommands]
            : undefined,
          skipPerMergeVerify: Boolean(inserted.skipPerMergeVerify),
          skipVerifier: Boolean(inserted.skipVerifier),
        });
      }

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

  async diagnose(): Promise<ScoutDraft> {
    return this.withLock(async () => {
      const run = this.requireRun();
      if (
        run.status !== "paused" ||
        (run.pauseReason !== "final_verify_failed" &&
          run.pauseReason !== "verifier_escalation")
      ) {
        throw new Error(
          `diagnose() is only available when paused on final_verify_failed or verifier_escalation (current: ${run.status}/${run.pauseReason ?? "none"})`,
        );
      }

      const integrationSha =
        this.pinned?.expectedIntegrationSha ?? run.expectedIntegrationSha;
      const existingTasks = this.store.listTasks();
      const draft = await this.runScoutSession({
        commitSha: integrationSha,
        goal: run.goal,
        mode: "diagnose",
        diagnosticOutput:
          this.lastDiagnostic ?? "Final verification or verifier escalation failed.",
        existingTasks,
      });
      return draft;
    });
  }

  async applyDiagnosis(
    draft: ScoutDraft,
    opts?: ApplyDiagnosisOptions,
  ): Promise<TaskNode[]> {
    return this.withLock(async () => {
      const run = this.requireRun();
      const existingTasks = this.store.listTasks();
      const protectedPaths =
        this.pinned?.protectedPaths ?? run.config.protectedPaths;

      const validation = validateScoutDraft(draft, protectedPaths, {
        caseInsensitive: this.worktree.caseInsensitive,
        existingTaskIds: existingTasks.map((t) => t.id),
        allowEmptyTasks: false,
      });
      if (!validation.ok) {
        throw new Error(
          `Invalid diagnosis draft: ${validation.errors.join("; ")}`,
        );
      }
      if (validation.value.tasks.length === 0) {
        throw new Error("Diagnosis draft contains no remediation tasks");
      }

      // Identify leaf remediation tasks (no other remediation task depends on them)
      // so beforeTaskId waits for the entire remediation chain.
      const dependedOnWithinDraft = new Set<string>();
      for (const t of validation.value.tasks) {
        for (const dep of t.dependsOn) {
          dependedOnWithinDraft.add(dep);
        }
      }
      const leafIds = new Set(
        validation.value.tasks
          .filter((t) => !dependedOnWithinDraft.has(t.id))
          .map((t) => t.id),
      );

      const topo = computeTopologicalDepths(validation.value.tasks);
      const taskById = new Map(validation.value.tasks.map((t) => [t.id, t]));
      const orderedTasks = topo.topologicalOrder
        .map((id) => taskById.get(id)!)
        .filter(Boolean);

      let effectiveBeforeTaskId = opts?.beforeTaskId;
      const persistedEscalatedTaskId = this.store.getLastEscalatedTaskId();
      if (!effectiveBeforeTaskId && run.pauseReason === "verifier_escalation") {
        const existingMap = new Map(existingTasks.map((t) => [t.id, t]));
        if (
          persistedEscalatedTaskId &&
          existingMap.get(persistedEscalatedTaskId)?.status === "queued_for_merge"
        ) {
          effectiveBeforeTaskId = persistedEscalatedTaskId;
        } else {
          effectiveBeforeTaskId = existingTasks.find((t) =>
            isMergeEligible(t, existingMap),
          )?.id;
        }
      }

      const inserted = this.store.transaction(() => {
        const createdIds: string[] = [];
        for (const t of orderedTasks) {
          const created = this.store.addTask(
            {
              id: t.id,
              title: t.title,
              description: t.description,
              dependsOn: [...t.dependsOn],
              ownedPaths: [...t.ownedPaths],
              acceptanceCriteria: [...t.acceptanceCriteria],
              verifyCommands: t.verifyCommands
                ? [...t.verifyCommands]
                : undefined,
              skipPerMergeVerify: t.skipPerMergeVerify,
              skipVerifier: t.skipVerifier,
              status: "pending",
              leaseHeld: false,
              worktreeBranch: taskBranch(this.runId, t.id),
            },
            {
              beforeTaskId:
                effectiveBeforeTaskId && leafIds.has(t.id)
                  ? effectiveBeforeTaskId
                  : undefined,
              protectedPaths,
              caseInsensitive: this.worktree.caseInsensitive,
            },
          );
          createdIds.push(created.id);
        }
        this.applyRecomputedStates();
        return createdIds.map((id) => this.store.getTask(id)!);
      });

      if (
        effectiveBeforeTaskId &&
        effectiveBeforeTaskId === persistedEscalatedTaskId
      ) {
        this.store.setLastEscalatedTaskId(null);
      }

      for (const task of inserted) {
        if (this.pinned) {
          this.pinned.taskFlags.set(task.id, {
            verifyCommands: task.verifyCommands
              ? [...task.verifyCommands]
              : undefined,
            skipPerMergeVerify: Boolean(task.skipPerMergeVerify),
            skipVerifier: Boolean(task.skipVerifier),
          });
        }
        this.appendAudit({
          type: "task_added",
          taskId: task.id,
          title: task.title,
          beforeTaskId:
            effectiveBeforeTaskId && leafIds.has(task.id)
              ? effectiveBeforeTaskId
              : undefined,
        });
      }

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
    if (!task) {
      throw new Error(`Unknown task "${taskId}"`);
    }
    const branchSha = await this.worktree.resolveRef(taskRef(this.runId, taskId));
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

  async failRun(reason?: string): Promise<SwarmRun> {
    await this.stopAllActiveRunners();
    return this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        return run;
      }
      this.verifyAbortController.abort();
      this.clearAllStallWatchdogs();
      unregisterRunBridge(this.runId);
      const updated = this.store.updateRun({
        status: "failed",
        pauseReason: null,
      });
      this.appendAudit({
        type: "run_status_changed",
        from: run.status,
        to: "failed",
        reason: reason ?? "Marked failed by operator",
      });
      this.emitStateChange();
      this.maybeResolveSettled(updated);
      return updated;
    });
  }

  async abort(): Promise<SwarmRun> {
    await this.stopAllActiveRunners();
    await this.worktree.removeScoutWorktree(this.runId);
    return this.withLock(async () => {
      const run = this.requireRun();
      if (isRunTerminal(run.status)) {
        return run;
      }
      this.verifyAbortController.abort();
      this.clearAllStallWatchdogs();
      unregisterRunBridge(this.runId);
      const updated = this.store.updateRun({
        status: "aborted",
        pauseReason: null,
      });
      this.appendAudit({
        type: "run_status_changed",
        from: run.status,
        to: "aborted",
        reason: "Aborted by operator",
      });
      this.emitStateChange();
      this.maybeResolveSettled(updated);
      return updated;
    });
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
    let contractsMarkdown = "";
    if (existsSync(this.store.contractsPath)) {
      contractsMarkdown = readFileSync(this.store.contractsPath, "utf8");
    }
    return {
      run,
      tasks,
      blackboardCount,
      contractsMarkdown,
      activeWorkers,
      mergeQueueDepth,
    };
  }

  getLastDiagnostic(): string | undefined {
    return this.lastDiagnostic;
  }

  async shutdown(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.verifyAbortController.abort();
    this.clearAllStallWatchdogs();
    this.unsubscribeRunner?.();
    this.unsubscribeRunner = undefined;
    unregisterRunBridge(this.runId);

    // Reject/resolve any dangling delegation waiters cleanly.
    for (const waiter of this.pendingDelegations.values()) {
      waiter.resolve({
        type: "stopped",
        runId: waiter.runId ?? "",
        requestId: waiter.requestId,
        error: "Controller shutdown",
      });
    }
    this.pendingDelegations.clear();
    this.pendingDelegationByRunId.clear();

    // Wait for any active merge/final-verify promises to settle before closing SQLite.
    await Promise.allSettled(
      [this.mergeLanePromise, this.finalVerifyPromise].filter(
        Boolean,
      ) as Promise<void>[],
    );
    await this.lockChain.catch(() => {});
    this.store.close();
  }

  // -------------------------------------------------------------------------
  // Scout Delegation Helper
  // -------------------------------------------------------------------------

  private async runScoutSession(args: {
    commitSha: string;
    goal: string;
    mode: "initial" | "diagnose";
    feedback?: string;
    priorDraft?: ScoutDraft;
    diagnosticOutput?: string;
    existingTasks?: readonly TaskNode[];
  }): Promise<ScoutDraft> {
    const run = this.requireRun();
    const scoutWt = await this.worktree.createScoutWorktree(
      this.runId,
      args.commitSha,
    );
    try {
      const prompt = buildScoutPrompt({
        goal: args.goal,
        subdirPrefix: this.worktree.subdirPrefix,
        feedback: args.feedback,
        priorDraft: args.priorDraft,
        mode: args.mode,
        diagnosticOutput: args.diagnosticOutput,
        existingTasks: args.existingTasks,
        protectedPaths: run.config.protectedPaths,
      });

      this.store.addBudgetUsage(undefined, true);
      const roleModel = run.config.roleModels?.["troop-scout"];
      const requestId = randomUUID();
      const event = await this.spawnAndWaitDelegation({
        ownerRunId: this.runId,
        nodeId: `${args.mode}:scout:${requestId.slice(0, 8)}`,
        requestId,
        agent: "troop-scout",
        task: prompt,
        cwd: scoutWt,
        context: "fresh",
        label: args.mode === "diagnose" ? "troop diagnose scout" : "troop scout",
        model: roleModel?.model,
        thinking: roleModel?.thinking,
        outputSchema: SCOUT_DRAFT_JSON_SCHEMA,
        toolBudget: {
          soft: run.config.scoutToolBudget.soft,
          hard: run.config.scoutToolBudget.hard,
          block: READ_SEARCH_BLOCK_TOOLS,
        },
      });

      if (event.usage) {
        const totalBudget = this.store.addBudgetUsage(event.usage, false);
        this.appendAudit({
          type: "budget_updated",
          role: "troop-scout",
          runnerRunId: event.runId,
          usage: event.usage,
          totalBudget,
        });
      }

      if (event.type !== "completed") {
        throw new Error(
          `troop-scout ended with "${event.type}": ${event.error ?? "unknown error"}`,
        );
      }

      const validated = validateScoutDraft(
        event.structuredOutput,
        run.config.protectedPaths,
        {
          caseInsensitive: this.worktree.caseInsensitive,
          existingTaskIds: args.existingTasks?.map((t) => t.id),
          allowEmptyTasks: args.mode === "initial",
        },
      );
      if (!validated.ok) {
        throw new Error(
          `troop-scout returned invalid ScoutDraft: ${validated.errors.join("; ")}`,
        );
      }

      return validated.value;
    } finally {
      await this.worktree.removeScoutWorktree(this.runId);
    }
  }

  // -------------------------------------------------------------------------
  // Internal Bridge, Runner Wiring & Utilities
  // -------------------------------------------------------------------------

  private installBridge(): void {
    const handler: BridgeHandler = {
      readBlackboard: (token: string, params: BridgeBlackboardReadParams) => {
        const validated = this.store.validateAttemptToken(token);
        if (!validated) {
          throw new Error(
            "Invalid or inactive worker token for troop_blackboard_read",
          );
        }
        this.touchWorkerWatchdogByTask(validated.taskId);
        const run = this.requireRun();
        const entries = this.store.readBlackboard({
          sinceId: params.sinceId,
          kind: params.kind,
          includeProvisional: params.includeProvisional,
          callerTaskId: validated.taskId,
          callerAttempt: validated.attempt,
        });
        return {
          contractVersion: run.contractVersion,
          entries,
        };
      },
      postBlackboard: (token: string, params: BridgeBlackboardPostParams) => {
        const validated = this.store.validateAttemptToken(token);
        if (!validated) {
          throw new Error(
            "Invalid or inactive worker token for troop_blackboard_post",
          );
        }
        this.touchWorkerWatchdogByTask(validated.taskId);
        const entry: BlackboardEntry = this.store.postBlackboardEntry({
          taskId: validated.taskId,
          attempt: validated.attempt,
          kind: params.kind,
          summary: params.summary,
          paths: params.paths,
        });
        this.appendAudit({
          type: "blackboard_posted",
          entryId: entry.id,
          taskId: entry.taskId,
          attempt: entry.attempt,
          kind: entry.kind,
          status: entry.status,
        });
        if (params.kind === "contract_blocker") {
          this.pendingDrainPauseReason = "contract_amendment";
          this.onAlert?.(
            `Task "${validated.taskId}" posted contract_blocker: ${params.summary.slice(0, 200)}`,
            "warning",
          );
        }
        this.emitStateChange();
        return { entry };
      },
    };
    registerRunBridge(this.runId, handler);
  }

  private subscribeRunnerEvents(): void {
    this.unsubscribeRunner = this.runner.onEvent((event) => {
      if (this.closed) return;

      const isTerminal =
        event.type === "completed" ||
        event.type === "failed" ||
        event.type === "stopped";
      if (!isTerminal) {
        this.touchStallWatchdog(event.requestId, event.runId);
        return;
      }

      // 1. Check one-shot delegation waiters (scout / verifier) first.
      const waiterReqId =
        (event.requestId && this.pendingDelegations.has(event.requestId)
          ? event.requestId
          : undefined) ?? this.pendingDelegationByRunId.get(event.runId);
      if (waiterReqId) {
        this.clearStallWatchdog(waiterReqId, event.runId);
        const waiter = this.pendingDelegations.get(waiterReqId);
        if (waiter) {
          this.pendingDelegations.delete(waiterReqId);
          if (waiter.runId) {
            this.pendingDelegationByRunId.delete(waiter.runId);
          }
          this.pendingDelegationByRunId.delete(event.runId);
          waiter.resolve(event);
        }
        return;
      }

      // Clear watchdog immediately on worker terminal event before lock queue.
      this.clearStallWatchdog(event.requestId, event.runId);

      // 2. Otherwise handle worker terminal event inside serialized lock.
      void this.handleWorkerTerminalEvent(event).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.appendAudit({
          type: "error",
          scope: "worker_event",
          message: msg,
        });
        this.onAlert?.(`Worker event error: ${msg}`, "error");
      });
    });
  }

  private async spawnAndWaitDelegation(
    req: SpawnRequest,
  ): Promise<RunnerEvent> {
    let resolveWaiter!: (event: RunnerEvent) => void;
    let settled = false;
    const waitPromise = new Promise<RunnerEvent>((resolve) => {
      resolveWaiter = (ev) => {
        if (settled) return;
        settled = true;
        resolve(ev);
      };
    });

    const taskIdFromNode =
      req.agent === "troop-verifier" ? req.nodeId.split(":")[0] : undefined;
    const waiter: PendingDelegationWaiter = {
      requestId: req.requestId,
      role: req.agent,
      taskId: taskIdFromNode,
      resolve: resolveWaiter,
    };
    this.pendingDelegations.set(req.requestId, waiter);
    this.armStallWatchdog({
      requestId: req.requestId,
      role: req.agent,
      taskId: taskIdFromNode,
      label: req.label ?? `${req.agent}:${req.nodeId}`,
    });

    try {
      const { runId } = await this.runner.spawn(req);
      waiter.runId = runId;
      if (!settled) {
        this.pendingDelegationByRunId.set(runId, req.requestId);
        this.attachWatchdogRunId(req.requestId, runId);
      }
      return await waitPromise;
    } catch (err) {
      this.clearStallWatchdog(req.requestId);
      this.pendingDelegations.delete(req.requestId);
      if (waiter.runId) {
        this.pendingDelegationByRunId.delete(waiter.runId);
      }
      return {
        type: "failed",
        runId: waiter.runId ?? "",
        requestId: req.requestId,
        nodeId: req.nodeId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private resolveStallTimeoutMs(): number {
    if (this.closed) return 0;
    try {
      const ms = this.store.getRun()?.config.stallTimeoutMs ?? 0;
      return Number.isFinite(ms) && ms > 0 ? ms : 0;
    } catch {
      return 0;
    }
  }

  private armStallWatchdog(entry: {
    requestId: string;
    role: TroopRole;
    taskId?: string;
    runnerRunId?: string;
    label: string;
  }): void {
    this.clearStallWatchdog(entry.requestId);
    if (this.closed) return;

    const record: ChildWatchdogEntry = {
      requestId: entry.requestId,
      role: entry.role,
      taskId: entry.taskId,
      runnerRunId: entry.runnerRunId,
      label: entry.label,
      lastActivityAt: Date.now(),
      stallAlerted: false,
    };
    this.watchdogsByRequest.set(entry.requestId, record);
    if (entry.runnerRunId) {
      this.watchdogRequestByRunId.set(entry.runnerRunId, entry.requestId);
    }
    this.scheduleStallTimer(record);
  }

  private scheduleStallTimer(record: ChildWatchdogEntry): void {
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    const timeoutMs = this.resolveStallTimeoutMs();
    if (this.closed || timeoutMs <= 0) return;

    const timer = setTimeout(() => {
      this.handleChildStall(record.requestId);
    }, timeoutMs);
    timer.unref();
    record.timer = timer;
  }

  private attachWatchdogRunId(requestId: string, runnerRunId: string): void {
    const record = this.watchdogsByRequest.get(requestId);
    if (!record) return;
    record.runnerRunId = runnerRunId;
    this.watchdogRequestByRunId.set(runnerRunId, requestId);
  }

  private resolveWatchdogRequestId(
    requestId?: string,
    runnerRunId?: string,
  ): string | undefined {
    if (requestId && this.watchdogsByRequest.has(requestId)) {
      return requestId;
    }
    if (runnerRunId) {
      return this.watchdogRequestByRunId.get(runnerRunId);
    }
    return undefined;
  }

  private touchStallWatchdog(requestId?: string, runnerRunId?: string): void {
    if (this.closed) return;
    const reqId = this.resolveWatchdogRequestId(requestId, runnerRunId);
    if (!reqId) return;
    const record = this.watchdogsByRequest.get(reqId);
    if (!record) return;
    record.lastActivityAt = Date.now();
    record.stallAlerted = false;
    this.scheduleStallTimer(record);
  }

  private touchWorkerWatchdogByTask(taskId: string): void {
    for (const record of this.watchdogsByRequest.values()) {
      if (record.role === "troop-worker" && record.taskId === taskId) {
        this.touchStallWatchdog(record.requestId);
      }
    }
  }

  private clearStallWatchdog(requestId?: string, runnerRunId?: string): void {
    const reqId = this.resolveWatchdogRequestId(requestId, runnerRunId);
    if (!reqId) return;
    const record = this.watchdogsByRequest.get(reqId);
    if (!record) return;
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    if (record.runnerRunId) {
      this.watchdogRequestByRunId.delete(record.runnerRunId);
    }
    this.watchdogsByRequest.delete(reqId);
  }

  private clearAllStallWatchdogs(): void {
    for (const record of this.watchdogsByRequest.values()) {
      if (record.timer) {
        clearTimeout(record.timer);
        record.timer = undefined;
      }
    }
    this.watchdogsByRequest.clear();
    this.watchdogRequestByRunId.clear();
  }

  private handleChildStall(requestId: string): void {
    if (this.closed) return;
    const record = this.watchdogsByRequest.get(requestId);
    if (!record || record.stallAlerted) return;

    record.stallAlerted = true;
    record.timer = undefined;
    const idleMs = Math.max(0, Date.now() - record.lastActivityAt);
    const idleSec = Math.max(1, Math.round(idleMs / 1000));
    const targetDesc = record.taskId
      ? `${record.label} (${record.role}, task "${record.taskId}")`
      : `${record.label} (${record.role})`;

    this.appendAudit({
      type: "stall_detected",
      role: record.role,
      taskId: record.taskId,
      requestId: record.requestId,
      runnerRunId: record.runnerRunId,
      idleMs,
    });
    this.onAlert?.(
      `Stall detected: ${targetDesc} has produced no progress for ${idleSec}s. Use /troop pause --stop-active to cancel and retry, or /troop abort.`,
      "warning",
    );
  }

  private async stopAllActiveRunners(): Promise<void> {
    const runIds = new Set<string>();
    for (const meta of this.activeWorkersByRequest.values()) {
      if (meta.runnerRunId) runIds.add(meta.runnerRunId);
    }
    for (const waiter of this.pendingDelegations.values()) {
      if (waiter.runId) runIds.add(waiter.runId);
    }
    for (const t of this.store.listTasks()) {
      if (t.status === "running" && t.activeRunId) {
        runIds.add(t.activeRunId);
      }
    }
    for (const rId of runIds) {
      try {
        await this.runner.stop(rId);
      } catch {
        // Best-effort stop during abort/fail.
      }
    }
  }

  private pinFromStore(run: SwarmRun, tasks: readonly TaskNode[]): void {
    const taskFlags = new Map<string, PinnedTaskFlags>();
    for (const t of tasks) {
      taskFlags.set(t.id, {
        verifyCommands: t.verifyCommands ? [...t.verifyCommands] : undefined,
        skipPerMergeVerify: Boolean(t.skipPerMergeVerify),
        skipVerifier: Boolean(t.skipVerifier),
      });
    }
    this.pinned = {
      contractVersion: run.contractVersion,
      contractSha256: run.contractSha256,
      expectedIntegrationSha: run.expectedIntegrationSha,
      perMergeVerifyCommands: [...run.config.perMergeVerifyCommands],
      finalVerifyCommands: [...run.config.finalVerifyCommands],
      worktreeSetupCommand: run.config.worktreeSetupCommand,
      preserveVerifyCachePaths: [
        ...(run.config.preserveVerifyCachePaths ?? []),
      ],
      protectedPaths: [...run.config.protectedPaths],
      taskFlags,
    };
  }

  private applyRecomputedStates(): ReturnType<typeof recomputeTaskStates> {
    const tasks = this.store.listTasks();
    const transitions = recomputeTaskStates(tasks);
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

  private nextAttemptNumber(task: TaskNode): number {
    if (task.attempts.length === 0) return 1;
    return task.attempts[task.attempts.length - 1].attempt + 1;
  }

  private requireRun(): SwarmRun {
    const run = this.store.getRun();
    if (!run) {
      throw new Error(`Run "${this.runId}" not found in TroopStore`);
    }
    return run;
  }

  private persistDraft(draft: ScoutDraft): void {
    this.currentDraft = draft;
    const draftPath = path.join(this.store.runDir, SCOUT_DRAFT_FILENAME);
    writeFileAtomic(draftPath, `${JSON.stringify(draft, null, 2)}\n`);
  }

  private loadPersistedDraft(): ScoutDraft | undefined {
    const draftPath = path.join(this.store.runDir, SCOUT_DRAFT_FILENAME);
    if (!existsSync(draftPath)) return undefined;
    try {
      const raw = JSON.parse(readFileSync(draftPath, "utf8")) as unknown;
      const run = this.store.getRun();
      const validated = validateScoutDraft(
        raw,
        run?.config.protectedPaths ?? DEFAULT_PROTECTED_PATHS,
        {
          caseInsensitive: this.worktree.caseInsensitive,
          allowEmptyTasks: true,
        },
      );
      return validated.ok ? validated.value : undefined;
    } catch {
      return undefined;
    }
  }

  private setLastDiagnostic(diagnostic: string): void {
    this.lastDiagnostic = diagnostic;
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    writeFileAtomic(diagPath, diagnostic);
  }

  private loadPersistedDiagnostic(): string | undefined {
    const diagPath = path.join(this.store.runDir, LAST_DIAGNOSTIC_FILENAME);
    if (!existsSync(diagPath)) return undefined;
    try {
      return readFileSync(diagPath, "utf8");
    } catch {
      return undefined;
    }
  }

  private appendAudit(
    payload: TroopEvent extends infer E
      ? E extends { schemaVersion: 1; timestamp: string; runId: string }
        ? Omit<E, "schemaVersion" | "timestamp" | "runId">
        : never
      : never,
  ): void {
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

  private withLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lockChain.then(fn, fn);
    this.lockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}
