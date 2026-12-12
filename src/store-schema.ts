import type { DatabaseSync } from "node:sqlite";
import { resolveRunConfig } from "./config.ts";
import type {
  AttemptOutcome,
  BlackboardEntry,
  BlackboardEntryKind,
  BlackboardEntryStatus,
  BudgetState,
  PauseReason,
  ProposalStatus,
  ProposedTask,
  RunConfig,
  RunStatus,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TaskStatus,
  VerifierVerdict,
} from "./types.ts";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  goal TEXT NOT NULL,
  base_commit TEXT NOT NULL,
  integration_branch TEXT NOT NULL,
  expected_integration_sha TEXT NOT NULL,
  contract_version INTEGER NOT NULL,
  contract_sha256 TEXT NOT NULL,
  status TEXT NOT NULL,
  pause_reason TEXT,
  last_escalated_task_id TEXT,
  target_branch TEXT,
  pre_apply_head_sha TEXT,
  applied_head_sha TEXT,
  config_json TEXT NOT NULL,
  budget_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  ord INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  owned_paths_json TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  verify_commands_json TEXT,
  skip_per_merge_verify INTEGER NOT NULL DEFAULT 0,
  skip_verifier INTEGER NOT NULL DEFAULT 0,
  proposal_depth INTEGER NOT NULL DEFAULT 0,
  lease_held INTEGER NOT NULL DEFAULT 0,
  unblock_dependents_on_skip INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  active_contract_version INTEGER,
  integrated_contract_version INTEGER,
  retry_reset_attempt INTEGER,
  pending_spawn_request_id TEXT,
  active_run_id TEXT,
  attempt_base_sha TEXT,
  worktree_path TEXT,
  worktree_branch TEXT,
  candidate_commit_sha TEXT,
  retry_context_json TEXT,
  steering_notes_json TEXT
);

CREATE TABLE IF NOT EXISTS attempts (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  run_id TEXT,
  contract_version INTEGER NOT NULL,
  base_integration_sha TEXT NOT NULL,
  attempt_base_sha TEXT NOT NULL,
  verified_integration_sha TEXT,
  worker_head_sha TEXT,
  outcome TEXT NOT NULL,
  summary TEXT NOT NULL,
  verdict_json TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT NOT NULL,
  PRIMARY KEY (task_id, attempt)
);

CREATE TABLE IF NOT EXISTS blackboard (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  task_id TEXT NOT NULL,
  attempt INTEGER,
  status TEXT NOT NULL,
  kind TEXT NOT NULL,
  summary TEXT NOT NULL,
  paths_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_blackboard_task_attempt
  ON blackboard(task_id, attempt);

CREATE TABLE IF NOT EXISTS active_tokens (
  token TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_active_tokens_task
  ON active_tokens(task_id, attempt);

CREATE TABLE IF NOT EXISTS proposals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  proposed_by_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  proposed_by_attempt INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  depends_on_json TEXT NOT NULL,
  blocks_json TEXT,
  owned_paths_json TEXT NOT NULL,
  acceptance_criteria_json TEXT NOT NULL,
  rationale TEXT NOT NULL,
  status TEXT NOT NULL,
  rejection_reason TEXT,
  admitted_task_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_proposals_task_attempt
  ON proposals(proposed_by_task_id, proposed_by_attempt);

CREATE INDEX IF NOT EXISTS idx_proposals_status
  ON proposals(status);

CREATE TABLE IF NOT EXISTS proposal_holds (
  proposal_id TEXT NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  target_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (proposal_id, target_task_id)
);

CREATE INDEX IF NOT EXISTS idx_proposal_holds_target
  ON proposal_holds(target_task_id);
`;

export interface RunRow {
  id: string;
  schema_version: number;
  goal: string;
  base_commit: string;
  integration_branch: string;
  expected_integration_sha: string;
  contract_version: number;
  contract_sha256: string;
  status: string;
  pause_reason: string | null;
  target_branch?: string | null;
  pre_apply_head_sha?: string | null;
  applied_head_sha?: string | null;
  config_json: string;
  budget_json: string;
  created_at: string;
  updated_at: string;
}

export interface TaskRow {
  id: string;
  ord: number;
  title: string;
  description: string;
  depends_on_json: string;
  owned_paths_json: string;
  acceptance_criteria_json: string;
  verify_commands_json: string | null;
  skip_per_merge_verify: number;
  skip_verifier: number;
  proposal_depth: number;
  lease_held: number;
  unblock_dependents_on_skip: number;
  status: string;
  active_contract_version: number | null;
  integrated_contract_version: number | null;
  retry_reset_attempt: number | null;
  pending_spawn_request_id: string | null;
  active_run_id: string | null;
  attempt_base_sha: string | null;
  worktree_path: string | null;
  worktree_branch: string | null;
  candidate_commit_sha: string | null;
  steering_notes_json?: string | null;
}

export interface AttemptRow {
  task_id: string;
  attempt: number;
  run_id: string | null;
  contract_version: number;
  base_integration_sha: string;
  attempt_base_sha: string;
  verified_integration_sha: string | null;
  worker_head_sha: string | null;
  outcome: string;
  summary: string;
  verdict_json: string | null;
  started_at: string;
  ended_at: string;
}

export interface BlackboardRow {
  seq: number;
  id: string;
  task_id: string;
  attempt: number | null;
  status: string;
  kind: string;
  summary: string;
  paths_json: string | null;
  created_at: string;
}

export interface ProposalRow {
  seq: number;
  id: string;
  proposed_by_task_id: string;
  proposed_by_attempt: number;
  title: string;
  description: string;
  depends_on_json: string;
  blocks_json: string | null;
  owned_paths_json: string;
  acceptance_criteria_json: string;
  rationale: string;
  status: string;
  rejection_reason: string | null;
  admitted_task_id: string | null;
  created_at: string;
  updated_at: string;
}

export function ensureAdditiveColumns(db: DatabaseSync): void {
  const ensureColumn = (table: string, column: string, definition: string) => {
    const cols = db
      .prepare(`PRAGMA table_info(${table})`)
      .all() as unknown as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  };
  ensureColumn("runs", "last_escalated_task_id", "TEXT");
  ensureColumn("runs", "target_branch", "TEXT");
  ensureColumn("runs", "pre_apply_head_sha", "TEXT");
  ensureColumn("runs", "applied_head_sha", "TEXT");
  ensureColumn("tasks", "retry_context_json", "TEXT");
  ensureColumn("tasks", "steering_notes_json", "TEXT");
}

export function rowToSwarmRun(row: RunRow): SwarmRun {
  if (row.schema_version !== 1) {
    throw new Error(
      `Unsupported pi-troop schemaVersion ${row.schema_version} for run "${row.id}"`,
    );
  }
  const run: SwarmRun = {
    schemaVersion: 1,
    id: row.id,
    goal: row.goal,
    baseCommit: row.base_commit,
    integrationBranch: row.integration_branch,
    expectedIntegrationSha: row.expected_integration_sha,
    contractVersion: row.contract_version,
    contractSha256: row.contract_sha256,
    status: row.status as RunStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    config: resolveRunConfig(JSON.parse(row.config_json) as Partial<RunConfig>),
    budget: JSON.parse(row.budget_json) as BudgetState,
  };
  if (row.pause_reason !== null) {
    run.pauseReason = row.pause_reason as PauseReason;
  }
  if (typeof row.target_branch === "string" && row.target_branch.length > 0) {
    run.targetBranch = row.target_branch;
  }
  if (
    typeof row.pre_apply_head_sha === "string" &&
    row.pre_apply_head_sha.length > 0
  ) {
    run.preApplyHeadSha = row.pre_apply_head_sha;
  }
  if (
    typeof row.applied_head_sha === "string" &&
    row.applied_head_sha.length > 0
  ) {
    run.appliedHeadSha = row.applied_head_sha;
  }
  return run;
}

export function rowToAttempt(row: AttemptRow): TaskAttempt {
  const attempt: TaskAttempt = {
    attempt: row.attempt,
    contractVersion: row.contract_version,
    baseIntegrationSha: row.base_integration_sha,
    attemptBaseSha: row.attempt_base_sha,
    outcome: row.outcome as AttemptOutcome,
    summary: row.summary,
    startedAt: row.started_at,
    endedAt: row.ended_at,
  };
  if (row.run_id !== null) attempt.runId = row.run_id;
  if (row.verified_integration_sha !== null) {
    attempt.verifiedIntegrationSha = row.verified_integration_sha;
  }
  if (row.worker_head_sha !== null) attempt.workerHeadSha = row.worker_head_sha;
  if (row.verdict_json !== null) {
    attempt.verdict = JSON.parse(row.verdict_json) as VerifierVerdict;
  }
  return attempt;
}

export function rowToTaskNode(row: TaskRow, attempts: TaskAttempt[]): TaskNode {
  const node: TaskNode = {
    id: row.id,
    title: row.title,
    description: row.description,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    ownedPaths: JSON.parse(row.owned_paths_json) as string[],
    acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
    proposalDepth: row.proposal_depth,
    leaseHeld: row.lease_held !== 0,
    status: row.status as TaskStatus,
    attempts,
  };
  if (row.verify_commands_json !== null) {
    node.verifyCommands = JSON.parse(row.verify_commands_json) as string[];
  }
  if (row.skip_per_merge_verify !== 0) node.skipPerMergeVerify = true;
  if (row.skip_verifier !== 0) node.skipVerifier = true;
  if (row.unblock_dependents_on_skip !== 0) node.unblockDependentsOnSkip = true;
  if (row.active_contract_version !== null) {
    node.activeContractVersion = row.active_contract_version;
  }
  if (row.integrated_contract_version !== null) {
    node.integratedContractVersion = row.integrated_contract_version;
  }
  if (row.retry_reset_attempt !== null) {
    node.retryResetAttempt = row.retry_reset_attempt;
  }
  if (row.pending_spawn_request_id !== null) {
    node.pendingSpawnRequestId = row.pending_spawn_request_id;
  }
  if (row.active_run_id !== null) node.activeRunId = row.active_run_id;
  if (row.attempt_base_sha !== null) node.attemptBaseSha = row.attempt_base_sha;
  if (row.worktree_path !== null) node.worktreePath = row.worktree_path;
  if (row.worktree_branch !== null) node.worktreeBranch = row.worktree_branch;
  if (row.candidate_commit_sha !== null) {
    node.candidateCommitSha = row.candidate_commit_sha;
  }
  if (
    typeof row.steering_notes_json === "string" &&
    row.steering_notes_json.length > 0
  ) {
    const parsed: unknown = JSON.parse(row.steering_notes_json);
    if (Array.isArray(parsed)) {
      const notes = parsed.filter((v): v is string => typeof v === "string");
      if (notes.length > 0) {
        node.steeringNotes = notes;
      }
    }
  }
  return node;
}

export function rowToBlackboardEntry(row: BlackboardRow): BlackboardEntry {
  const entry: BlackboardEntry = {
    id: row.id,
    taskId: row.task_id,
    status: row.status as BlackboardEntryStatus,
    kind: row.kind as BlackboardEntryKind,
    summary: row.summary,
    createdAt: row.created_at,
  };
  if (row.attempt !== null) entry.attempt = row.attempt;
  if (row.paths_json !== null) {
    entry.paths = JSON.parse(row.paths_json) as string[];
  }
  return entry;
}

export function rowToProposedTask(row: ProposalRow): ProposedTask {
  const proposal: ProposedTask = {
    id: row.id,
    proposedByTaskId: row.proposed_by_task_id,
    proposedByAttempt: row.proposed_by_attempt,
    title: row.title,
    description: row.description,
    dependsOn: JSON.parse(row.depends_on_json) as string[],
    ownedPaths: JSON.parse(row.owned_paths_json) as string[],
    acceptanceCriteria: JSON.parse(row.acceptance_criteria_json) as string[],
    rationale: row.rationale,
    status: row.status as ProposalStatus,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.blocks_json !== null) {
    proposal.blocks = JSON.parse(row.blocks_json) as string[];
  }
  if (row.rejection_reason !== null) {
    proposal.rejectionReason = row.rejection_reason;
  }
  if (row.admitted_task_id !== null) {
    proposal.admittedTaskId = row.admitted_task_id;
  }
  return proposal;
}
