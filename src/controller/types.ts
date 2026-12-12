import type { ProposalArbitrationResult } from "../proposals.ts";
import type { recomputeTaskStates } from "../dag.ts";
import type { TroopStore } from "../store.ts";
import type {
  ActiveWorkerActivity,
  PauseReason,
  RunConfig,
  RunStatus,
  RunnerAdapter,
  ScoutDraft,
  SpawnRequest,
  SteerTaskResult,
  SwarmRun,
  TaskInspection,
  TaskNode,
  ToolBudget,
  TroopCompletionSummary,
  TroopEvent,
  TroopStatusSnapshot,
  UndoApplyResult,
} from "../types.ts";
export type {
  ActiveWorkerActivity,
  SteerTaskResult,
  TaskInspection,
  TroopCompletionSummary,
  UndoApplyResult,
};
import type { WorktreeManager } from "../worktree.ts";
import type { WorkerBridgeHost } from "./bridge-host.ts";
import type { RunnerSessionTracker } from "./runner-sessions.ts";

export interface TroopControllerOptions {
  repoRoot: string;
  cwd?: string;
  runner: RunnerAdapter;
  worktreeManager?: WorktreeManager;
  reattachedWorkerPollIntervalMs?: number;
  onStateChange?: (snapshot: TroopStatusSnapshot) => void;
  onAlert?: (message: string, level: "info" | "warning" | "error") => void;
}

export interface ApproveProposalOptions {
  dependsOn?: string[];
  blocks?: string[];
  ownedPaths?: string[];
}

export interface ApplyAmendmentOptions {
  whitelistedTaskIds?: string[];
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
  maxBudgetUsd?: number | null;
  maxTotalSpawns?: number | null;
  worktreeSetupCommand?: string;
}

export interface SkipTaskOptions {
  unblockDependents?: boolean;
}

export interface RetryTaskOptions {
  hint?: string;
}

export interface ApplyDiagnosisOptions {
  beforeTaskId?: string;
}

export interface CleanOptions {
  deleteBranches?: boolean;
}

export type AuditEventPayload = TroopEvent extends infer E
  ? E extends { schemaVersion: 1; timestamp: string; runId: string }
    ? Omit<E, "schemaVersion" | "timestamp" | "runId">
    : never
  : never;

export interface PinnedTaskFlags {
  verifyCommands?: readonly string[];
  skipPerMergeVerify: boolean;
  skipVerifier: boolean;
}

export interface PinnedRunIntegrity {
  contractSha256: string;
  expectedIntegrationSha: string;
  perMergeVerifyCommands: readonly string[];
  finalVerifyCommands: readonly string[];
  preserveVerifyCachePaths: readonly string[];
  protectedPaths: readonly string[];
  taskFlags: Map<string, PinnedTaskFlags>;
}

export interface ActiveWorkerMeta {
  taskId: string;
  attempt: number;
  requestId: string;
  runnerRunId?: string;
  startedAt: string;
  baseIntegrationSha: string;
  attemptBaseSha: string;
  contractVersion: number;
}

export interface ControllerHost {
  readonly runId: string;
  readonly repoRoot: string;
  readonly store: TroopStore;
  readonly worktree: WorktreeManager;
  readonly runner: RunnerAdapter;
  readonly sessions: RunnerSessionTracker;
  readonly bridgeHost: WorkerBridgeHost;

  isClosed(): boolean;
  withLock<T>(fn: () => Promise<T>): Promise<T>;
  requireRun(): SwarmRun;

  getPinned(): PinnedRunIntegrity | undefined;
  pinFromStore(run: SwarmRun, tasks: readonly TaskNode[]): void;
  pinTaskFlags(task: Pick<TaskNode, "id" | "verifyCommands" | "skipPerMergeVerify" | "skipVerifier">): void;

  getCurrentDraft(): ScoutDraft | undefined;
  setCurrentDraft(draft: ScoutDraft | undefined): void;
  getLastDiagnostic(): string | undefined;
  setLastDiagnostic(diagnostic: string): void;
  loadPersistedDiagnostic(): string | undefined;

  getPendingDrainPauseReason(): PauseReason | null;
  setPendingDrainPauseReason(reason: PauseReason | null): void;
  getVerifyAbortSignal(): AbortSignal;

  applyRecomputedStates(): ReturnType<typeof recomputeTaskStates>;
  appendAudit(payload: AuditEventPayload): void;
  emitStateChange(): void;
  emitAlert(message: string, level: "info" | "warning" | "error"): void;
  scheduleTick(): void;
  startLoop(): Promise<void>;

  completeRunLocked(): Promise<void>;
  initiateDrainPauseLocked(reason: PauseReason, alertMsg?: string): void;
  transitionToPausedLocked(reason: PauseReason): void;
  finalizeProposalArbitrationSideEffects(
    arbitration: ProposalArbitrationResult,
  ): void;
}

export const READ_SEARCH_BLOCK_TOOLS = ["read", "grep", "find", "ls"];

export function toDelegationToolBudget(
  budget: ToolBudget | undefined,
): SpawnRequest["toolBudget"] | undefined {
  if (!budget) return undefined;
  const out: NonNullable<SpawnRequest["toolBudget"]> = {
    hard: budget.hard,
    block: [...READ_SEARCH_BLOCK_TOOLS],
  };
  if (budget.soft !== undefined) {
    out.soft = budget.soft;
  }
  return out;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function isSettledRunStatus(status: RunStatus): boolean {
  return (
    status === "paused" ||
    status === "completed" ||
    status === "failed" ||
    status === "aborted"
  );
}

export function nextAttemptNumber(task: TaskNode): number {
  if (task.attempts.length === 0) return 1;
  return task.attempts[task.attempts.length - 1].attempt + 1;
}

export function makePinnedTaskFlags(
  task: Pick<TaskNode, "verifyCommands" | "skipPerMergeVerify" | "skipVerifier">,
): PinnedTaskFlags {
  return {
    verifyCommands: task.verifyCommands ? [...task.verifyCommands] : undefined,
    skipPerMergeVerify: Boolean(task.skipPerMergeVerify),
    skipVerifier: Boolean(task.skipVerifier),
  };
}

export function getVerifyResetConfig(
  run: SwarmRun,
  pinned?: PinnedRunIntegrity,
): Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths"> {
  return {
    preserveVerifyCachePaths: pinned
      ? [...pinned.preserveVerifyCachePaths]
      : run.config.preserveVerifyCachePaths,
    protectedPaths: [
      ...(pinned?.protectedPaths ?? run.config.protectedPaths),
    ],
  };
}
