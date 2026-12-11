import type {
  BridgeBlackboardPostParams,
  BridgeProposeTaskParams,
} from "../src/bridge.ts";
import type {
  BudgetState,
  ContractAmendmentDraft,
  RunConfig,
  RunStatus,
  ScoutDraft,
  WorkerExecutionMode,
} from "../src/types.ts";

export interface ReferenceWorkerStep {
  taskId: string;
  attempt?: number;
  contractVersion?: number;
  files: Record<string, string>;
  deleteFiles?: string[];
  blackboardPosts?: BridgeBlackboardPostParams[];
  readBlackboard?: boolean;
  proposals?: BridgeProposeTaskParams[];
  awaitTaskRunning?: string;
  awaitContractBlockerFromTask?: string;
}

export interface ReferenceAmendmentPlan {
  guidance: string;
  draft: ContractAmendmentDraft;
  whitelistedTaskIds?: string[];
}

export interface ReferenceDetachedReloadPlan {
  survivingTaskId: string;
  steerMessage: string;
  waitForIntegratedTaskId?: string;
  expectedBlackboardSummary?: string;
  postReloadBlackboardPost?: BridgeBlackboardPostParams;
}

export interface ReferenceScenario {
  draft: ScoutDraft;
  steps: ReferenceWorkerStep[];
  configOverrides?: Partial<RunConfig>;
  amendments?: ReferenceAmendmentPlan[];
  detachedReload?: ReferenceDetachedReloadPlan;
}

export interface DogfoodScenario {
  id: string;
  title: string;
  description: string;
  goal: string;
  files: Record<string, string>;
  perMergeVerifyCommands: string[];
  finalVerifyCommands: string[];
  acceptanceTests: Record<string, string>;
  gradeCommands: string[];
  reference: ReferenceScenario;
}

export interface GradeCommandOutput {
  command: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
}

export interface GradeResult {
  scenarioId: string;
  ref: string;
  commitSha: string;
  passed: boolean;
  durationMs: number;
  commands: GradeCommandOutput[];
}

export interface SwarmRunMetrics {
  runId: string;
  status: RunStatus;
  contractVersion: number;
  workerExecutionMode: WorkerExecutionMode;
  tasksTotal: number;
  tasksIntegrated: number;
  tasksFailed: number;
  tasksSkipped: number;
  totalAttempts: number;
  attemptsByOutcome: Record<string, number>;
  stallDetections: number;
  proposalsTotal: number;
  proposalsApproved: number;
  proposalsRejected: number;
  proposalsDiscarded: number;
  contractAmendments: number;
  workerSteers: number;
  reattachedWorkers: number;
  blackboardCommitted: number;
  budget: BudgetState;
  durationMs: number;
}

export interface MaterializedScenarioRepo {
  repoRoot: string;
  baseCommit: string;
}

export interface ReferenceSmokePhase2Summary {
  admittedTaskIds: string[];
  amendmentsApplied: number;
  reloaded: boolean;
  steeredTaskIds: string[];
  udsRequestsVerified: number;
}

export interface ReferenceSmokeResult {
  scenarioId: string;
  baselinePassed: boolean;
  preGradeFailed: boolean;
  runStatus: RunStatus;
  postGrade: GradeResult;
  metrics: SwarmRunMetrics;
  phase2?: ReferenceSmokePhase2Summary;
}
