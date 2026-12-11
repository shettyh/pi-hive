import type { BudgetState, RunStatus, ScoutDraft } from "../src/types.ts";

export interface ReferenceWorkerStep {
  taskId: string;
  files: Record<string, string>;
  deleteFiles?: string[];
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
  reference: {
    draft: ScoutDraft;
    steps: ReferenceWorkerStep[];
  };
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
  tasksTotal: number;
  tasksIntegrated: number;
  tasksFailed: number;
  tasksSkipped: number;
  totalAttempts: number;
  attemptsByOutcome: Record<string, number>;
  stallDetections: number;
  budget: BudgetState;
  durationMs: number;
}

export interface MaterializedScenarioRepo {
  repoRoot: string;
  baseCommit: string;
}

export interface ReferenceSmokeResult {
  scenarioId: string;
  baselinePassed: boolean;
  preGradeFailed: boolean;
  runStatus: RunStatus;
  postGrade: GradeResult;
  metrics: SwarmRunMetrics;
}
