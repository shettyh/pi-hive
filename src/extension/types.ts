import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { TroopStatusSnapshotLike } from "../cli-format.ts";
import type {
  AddTaskInput,
  ApplyAmendmentOptions,
  ApproveProposalOptions,
  TroopControllerOptions,
  TroopStatusSnapshot,
} from "../controller.ts";
import type {
  FleetRunsPublisher,
  PiLike,
  RuntimeRolesRegistrationResult,
} from "../runner/pi-subagents.ts";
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
} from "../types.ts";
import type { UserConfigOptions } from "../user-config.ts";
import type {
  ApplyIntegrationMode,
  ApplyIntegrationResult,
  ApplyIntegrationStrategy,
  DiffStatAndPatchResult,
} from "../worktree.ts";

export type ApplyIntegrationModeWithAuto = ApplyIntegrationMode;

export type ApplyIntegrationResultLike = ApplyIntegrationResult;

export interface UndoIntegrationResultLike {
  ok: boolean;
  revertedFromSha?: string;
  restoredHeadSha?: string;
  branchName?: string;
  error?: string;
  manualCommand?: string;
}

export interface SteerTaskResultLike {
  mode: "live" | "retry_with_note" | "queued_note";
  taskId: string;
  message: string;
}

export interface TroopCompletionSummaryTaskLike {
  id: string;
  title: string;
  status: string;
  ownedPaths?: string[];
  summary?: string;
  error?: string;
  commitSha?: string;
  attempts?: number;
  lastOutcome?: string;
  lastSummary?: string;
}

export interface TroopCompletionSummaryHighlightLike {
  id?: string;
  category?: string;
  title?: string;
  body?: string;
  authorTaskId?: string;
  kind?: string;
  taskId?: string;
  summary?: string;
}

export interface TroopCompletionSummaryLike {
  runId: string;
  goal: string;
  status: string;
  pauseReason?: PauseReason;
  durationMs?: number;
  budget?: SwarmRun["budget"];
  counts?: {
    total: number;
    integrated: number;
    active?: number;
    queued?: number;
    failed: number;
    blocked: number;
    skipped: number;
  };
  tasks?: TroopCompletionSummaryTaskLike[];
  blackboardHighlights?: TroopCompletionSummaryHighlightLike[];
  diffStat?: string;
  contractsExcerpt?: string;
  targetBranch?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
}

export interface TroopLandingState {
  runId: string;
  status: "applied" | "fallback_branch" | "failed" | "skipped" | "undone";
  strategyUsed?: ApplyIntegrationStrategy;
  targetBranch?: string;
  branchName?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
  fallbackReason?: string;
  error?: string;
}

export interface TroopControllerLike {
  getDraft?(): ScoutDraft | undefined;
  rescout(feedback: string): Promise<ScoutDraft>;
  approveAndFreeze(
    draft: ScoutDraft,
    overrides?: Partial<RunConfig>,
  ): Promise<SwarmRun>;
  waitUntilSettled(): Promise<SwarmRun>;
  pause(opts?: { stopActive?: boolean; reason?: PauseReason }): Promise<unknown>;
  resume(opts?: {
    maxBudgetUsd?: number | null;
    maxTotalSpawns?: number | null;
    worktreeSetupCommand?: string;
  }): Promise<unknown>;
  retryTask(taskId: string, opts?: { hint?: string }): Promise<unknown>;
  skipTask(
    taskId: string,
    opts?: { unblockDependents?: boolean },
  ): Promise<unknown>;
  addTask(input: AddTaskInput): Promise<TaskNode>;
  diagnose(): Promise<ScoutDraft>;
  applyDiagnosis(
    draft: ScoutDraft,
    opts?: { beforeTaskId?: string },
  ): Promise<TaskNode[]>;
  listProposals(status?: ProposalStatus): ProposalSpliceDiagnostics[];
  approveProposal(
    proposalId: string,
    opts?: ApproveProposalOptions,
  ): Promise<{ proposal: ProposedTask; task: TaskNode }>;
  rejectProposal(proposalId: string, reason?: string): Promise<ProposedTask>;
  listStaleTasksForAmendment(): TaskNode[];
  draftAmendment(feedback?: string): Promise<ContractAmendmentDraft>;
  applyAmendment(
    draft: ContractAmendmentDraft,
    opts?: ApplyAmendmentOptions,
  ): Promise<ApplyAmendmentResult>;
  steerTask(
    taskId: string,
    message: string,
  ): Promise<SteerTaskResultLike | void>;
  diff(taskId?: string): Promise<DiffStatAndPatchResult>;
  apply(
    mode: ApplyIntegrationModeWithAuto,
    branchName?: string,
  ): Promise<ApplyIntegrationResultLike>;
  undo?(): Promise<UndoIntegrationResultLike>;
  getCompletionSummary?(): Promise<TroopCompletionSummaryLike>;
  failRun(reason?: string): Promise<unknown>;
  abort(): Promise<unknown>;
  clean(opts?: { deleteBranches?: boolean }): Promise<void>;
  getSnapshot(): TroopStatusSnapshot;
  inspectTask(taskId: string): TaskInspection;
  getRecentAuditEvents(limit?: number): TroopEvent[];
  getLastDiagnostic(): string | undefined;
  shutdown(): Promise<void>;
}

export interface PiTroopExtensionDeps {
  resolveRepoRoot(cwd: string): string | null;
  registerRoles(pi: PiLike): RuntimeRolesRegistrationResult;
  createFleetPublisher(sessionId: string): FleetRunsPublisher;
  createRunner(
    pi: PiLike,
    opts: {
      isAvailable: () => boolean;
      fleetPublisher: FleetRunsPublisher;
    },
  ): RunnerAdapter & { dispose?: () => void };
  startScout(
    goal: string,
    opts: TroopControllerOptions & { config?: Partial<RunConfig> },
  ): Promise<{ controller: TroopControllerLike; draft: ScoutDraft }>;
  openActive(
    opts: TroopControllerOptions,
  ): Promise<TroopControllerLike | null>;
  openLatestRun(
    opts: TroopControllerOptions,
  ): Promise<TroopControllerLike | null>;
  userConfigOpts?: UserConfigOptions;
  sessionStartRetryDelaysMs?: readonly number[];
}

export interface ExtensionFlowHooks {
  refreshWidget(
    ctx: ExtensionCommandContext,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  syncAndRefresh(
    ctx: ExtensionCommandContext,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  clearController(ctx: ExtensionCommandContext): void;
  onRunSettled?(
    ctx: ExtensionCommandContext,
    ctrl: TroopControllerLike,
  ): Promise<void>;
}

export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function parseCsvList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}
