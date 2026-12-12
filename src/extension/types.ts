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
  DiffStatAndPatchResult,
} from "../worktree.ts";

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
  retryTask(taskId: string): Promise<unknown>;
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
  steerTask(taskId: string, message: string): Promise<void>;
  diff(taskId?: string): Promise<DiffStatAndPatchResult>;
  apply(
    mode: ApplyIntegrationMode,
    branchName?: string,
  ): Promise<ApplyIntegrationResult>;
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
