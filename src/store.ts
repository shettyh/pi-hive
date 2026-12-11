import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_PROTECTED_PATHS,
  VALID_ID_REGEX,
  assertValidId,
  resolveRunConfig,
  sha256,
} from "./config.ts";
import { validateDag } from "./dag.ts";
import type { PathMatchOptions } from "./paths.ts";
import type {
  AttemptOutcome,
  BlackboardEntry,
  BlackboardEntryKind,
  BlackboardEntryStatus,
  BudgetState,
  TroopEvent,
  PauseReason,
  ProposalStatus,
  ProposedTask,
  RunConfig,
  RunStatus,
  RunUsage,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  TaskStatus,
  VerifierVerdict,
  WorkerRetryContext,
} from "./types.ts";

export const MAX_BLACKBOARD_SUMMARY_LENGTH = 2048;
export const MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT = 32;
export const MAX_PROPOSALS_PER_ATTEMPT = 4;
export const MAX_PROPOSAL_TEXT_LENGTH = 4096;

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "aborted",
]);

const SCHEMA_SQL = `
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
  retry_context_json TEXT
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

export interface CreateRunInput {
  goal: string;
  baseCommit: string;
  config?: Partial<RunConfig>;
  status?: RunStatus;
  pauseReason?: PauseReason;
  contractVersion?: number;
  contractSha256?: string;
  expectedIntegrationSha?: string;
  createdAt?: string;
}

export interface UpdateRunPatch {
  goal?: string;
  expectedIntegrationSha?: string;
  contractVersion?: number;
  contractSha256?: string;
  status?: RunStatus;
  pauseReason?: PauseReason | null;
  config?: RunConfig;
  budget?: BudgetState;
}

export interface TaskNodeInput {
  id: string;
  title: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  verifyCommands?: string[];
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
  proposalDepth?: number;
  leaseHeld?: boolean;
  unblockDependentsOnSkip?: boolean;
  status?: TaskStatus;
  activeContractVersion?: number;
  integratedContractVersion?: number;
  retryResetAttempt?: number;
  pendingSpawnRequestId?: string;
  activeRunId?: string;
  attemptBaseSha?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  candidateCommitSha?: string;
}

export interface UpdateTaskPatch {
  title?: string;
  description?: string;
  dependsOn?: string[];
  ownedPaths?: string[];
  acceptanceCriteria?: string[];
  verifyCommands?: string[] | null;
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
  proposalDepth?: number;
  leaseHeld?: boolean;
  unblockDependentsOnSkip?: boolean;
  status?: TaskStatus;
  activeContractVersion?: number | null;
  integratedContractVersion?: number | null;
  retryResetAttempt?: number | null;
  pendingSpawnRequestId?: string | null;
  activeRunId?: string | null;
  attemptBaseSha?: string | null;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  candidateCommitSha?: string | null;
}

export interface AddTaskOptions extends PathMatchOptions {
  beforeTaskId?: string;
  protectedPaths?: readonly string[];
}

export interface PostBlackboardInput {
  id?: string;
  taskId: string;
  attempt?: number;
  status?: BlackboardEntryStatus;
  kind: BlackboardEntryKind;
  summary: string;
  paths?: string[];
  createdAt?: string;
}

export interface ReadBlackboardOptions {
  sinceId?: string;
  kind?: BlackboardEntryKind;
  includeProvisional?: boolean;
  callerTaskId?: string;
  callerAttempt?: number;
}

export interface ValidatedAttemptToken {
  runId: string;
  taskId: string;
  attempt: number;
}

export interface CreateProposalInput {
  id?: string;
  proposedByTaskId: string;
  proposedByAttempt: number;
  title: string;
  description: string;
  dependsOn: string[];
  blocks?: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  rationale: string;
  createdAt?: string;
}

export interface ListProposalsOptions {
  status?: ProposalStatus;
  taskId?: string;
  attempt?: number;
}

export interface UpdateProposalStatusPatch {
  status: ProposalStatus;
  rejectionReason?: string | null;
  admittedTaskId?: string | null;
  updatedAt?: string;
}

interface RunRow {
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
  config_json: string;
  budget_json: string;
  created_at: string;
  updated_at: string;
}

interface TaskRow {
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
}

interface AttemptRow {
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

interface BlackboardRow {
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

interface ProposalRow {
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

export function isRunTerminal(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

export function getTroopDir(repoRoot: string): string {
  return path.join(repoRoot, ".pi", "troop");
}

export function getRunDir(repoRoot: string, runId: string): string {
  assertValidId(runId, "runId");
  return path.join(getTroopDir(repoRoot), runId);
}

function rowToSwarmRun(row: RunRow): SwarmRun {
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
  return run;
}

function rowToAttempt(row: AttemptRow): TaskAttempt {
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

function rowToTaskNode(row: TaskRow, attempts: TaskAttempt[]): TaskNode {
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
  if (row.skip_per_merge_verify !== 0) {
    node.skipPerMergeVerify = true;
  }
  if (row.skip_verifier !== 0) {
    node.skipVerifier = true;
  }
  if (row.unblock_dependents_on_skip !== 0) {
    node.unblockDependentsOnSkip = true;
  }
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
  if (row.active_run_id !== null) {
    node.activeRunId = row.active_run_id;
  }
  if (row.attempt_base_sha !== null) {
    node.attemptBaseSha = row.attempt_base_sha;
  }
  if (row.worktree_path !== null) {
    node.worktreePath = row.worktree_path;
  }
  if (row.worktree_branch !== null) {
    node.worktreeBranch = row.worktree_branch;
  }
  if (row.candidate_commit_sha !== null) {
    node.candidateCommitSha = row.candidate_commit_sha;
  }
  return node;
}

function rowToBlackboardEntry(row: BlackboardRow): BlackboardEntry {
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

function rowToProposedTask(row: ProposalRow): ProposedTask {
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

export function listRuns(repoRoot: string): SwarmRun[] {
  const troopDir = getTroopDir(repoRoot);
  if (!existsSync(troopDir)) return [];

  const entries = readdirSync(troopDir, { withFileTypes: true });
  const runs: SwarmRun[] = [];

  for (const dirent of entries) {
    if (!dirent.isDirectory()) continue;
    if (!VALID_ID_REGEX.test(dirent.name)) continue;

    const dbPath = path.join(troopDir, dirent.name, "state.sqlite");
    if (!existsSync(dbPath)) continue;

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT * FROM runs LIMIT 1")
        .get() as RunRow | undefined;
      if (row) {
        runs.push(rowToSwarmRun(row));
      }
    } catch {
      // Ignore unreadable/incomplete run directories during discovery.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors.
      }
    }
  }

  runs.sort((a, b) => {
    const cmp = b.createdAt.localeCompare(a.createdAt);
    return cmp !== 0 ? cmp : b.id.localeCompare(a.id);
  });
  return runs;
}

export function findActiveRun(repoRoot: string): SwarmRun | undefined {
  const active = listRuns(repoRoot).filter((r) => !isRunTerminal(r.status));
  if (active.length > 1) {
    throw new Error(
      `Multiple active non-terminal pi-troop runs found in ${repoRoot}: ${active.map((r) => `${r.id} (${r.status})`).join(", ")}`,
    );
  }
  return active[0];
}

export class TroopStore {
  readonly repoRoot: string;
  readonly runId: string;
  readonly runDir: string;
  readonly dbPath: string;
  readonly contractsPath: string;
  readonly eventsPath: string;

  private readonly db: DatabaseSync;
  private txDepth = 0;
  private closed = false;

  constructor(repoRoot: string, runId: string) {
    assertValidId(runId, "runId");
    this.repoRoot = repoRoot;
    this.runId = runId;
    this.runDir = getRunDir(repoRoot, runId);
    this.dbPath = path.join(this.runDir, "state.sqlite");
    this.contractsPath = path.join(this.runDir, "contracts.md");
    this.eventsPath = path.join(this.runDir, "events.jsonl");

    mkdirSync(this.runDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec(SCHEMA_SQL);
    this.ensureAdditiveColumns();
  }

  private ensureAdditiveColumns(): void {
    const ensureColumn = (table: string, column: string, definition: string) => {
      const cols = this.db
        .prepare(`PRAGMA table_info(${table})`)
        .all() as unknown as Array<{ name: string }>;
      if (!cols.some((c) => c.name === column)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    };
    ensureColumn("runs", "last_escalated_task_id", "TEXT");
    ensureColumn("tasks", "retry_context_json", "TEXT");
  }

  transaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      this.txDepth = 1;
      try {
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // Preserve original error.
        }
        throw err;
      } finally {
        this.txDepth = 0;
      }
    }

    const sp = `sp_${this.txDepth}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // Preserve original error.
      }
      throw err;
    } finally {
      this.txDepth--;
    }
  }

  createRun(input: CreateRunInput): SwarmRun {
    const status: RunStatus = input.status ?? "scouting";
    if (!isRunTerminal(status)) {
      const existingActive = findActiveRun(this.repoRoot);
      if (existingActive && existingActive.id !== this.runId) {
        throw new Error(
          `Active pi-troop run "${existingActive.id}" (${existingActive.status}) already exists in ${this.repoRoot}. Use /troop status, /troop resume, or /troop abort first.`,
        );
      }
    }

    const now = input.createdAt ?? new Date().toISOString();
    const config = resolveRunConfig(input.config);
    const budget: BudgetState = {
      spawnsUsed: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    };

    const run: SwarmRun = {
      schemaVersion: 1,
      id: this.runId,
      goal: input.goal,
      baseCommit: input.baseCommit,
      integrationBranch: `troop/${this.runId}/integration`,
      expectedIntegrationSha: input.expectedIntegrationSha ?? input.baseCommit,
      contractVersion: input.contractVersion ?? 0,
      contractSha256: input.contractSha256 ?? "",
      status,
      createdAt: now,
      updatedAt: now,
      config,
      budget,
    };
    if (input.pauseReason !== undefined) {
      run.pauseReason = input.pauseReason;
    }

    this.transaction(() => {
      const existing = this.db
        .prepare("SELECT id FROM runs LIMIT 1")
        .get() as { id: string } | undefined;
      if (existing) {
        throw new Error(`Run already initialized in store "${this.runId}"`);
      }

      this.db
        .prepare(
          `INSERT INTO runs (
            id, schema_version, goal, base_commit, integration_branch,
            expected_integration_sha, contract_version, contract_sha256,
            status, pause_reason, config_json, budget_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          run.id,
          run.schemaVersion,
          run.goal,
          run.baseCommit,
          run.integrationBranch,
          run.expectedIntegrationSha,
          run.contractVersion,
          run.contractSha256,
          run.status,
          run.pauseReason ?? null,
          JSON.stringify(run.config),
          JSON.stringify(run.budget),
          run.createdAt,
          run.updatedAt,
        );
    });

    return run;
  }

  getRun(): SwarmRun | undefined {
    const row = this.db
      .prepare("SELECT * FROM runs WHERE id = ?")
      .get(this.runId) as RunRow | undefined;
    return row ? rowToSwarmRun(row) : undefined;
  }

  updateRun(patch: UpdateRunPatch): SwarmRun {
    return this.transaction(() => {
      const current = this.getRun();
      if (!current) {
        throw new Error(`Run "${this.runId}" does not exist`);
      }

      const updatedAt = new Date().toISOString();
      const next: SwarmRun = {
        ...current,
        goal: patch.goal ?? current.goal,
        expectedIntegrationSha:
          patch.expectedIntegrationSha ?? current.expectedIntegrationSha,
        contractVersion: patch.contractVersion ?? current.contractVersion,
        contractSha256: patch.contractSha256 ?? current.contractSha256,
        status: patch.status ?? current.status,
        config: patch.config ?? current.config,
        budget: patch.budget ?? current.budget,
        updatedAt,
      };

      if ("pauseReason" in patch) {
        if (patch.pauseReason === null || patch.pauseReason === undefined) {
          delete next.pauseReason;
        } else {
          next.pauseReason = patch.pauseReason;
        }
      }

      this.db
        .prepare(
          `UPDATE runs SET
            goal = ?,
            expected_integration_sha = ?,
            contract_version = ?,
            contract_sha256 = ?,
            status = ?,
            pause_reason = ?,
            config_json = ?,
            budget_json = ?,
            updated_at = ?
          WHERE id = ?`,
        )
        .run(
          next.goal,
          next.expectedIntegrationSha,
          next.contractVersion,
          next.contractSha256,
          next.status,
          next.pauseReason ?? null,
          JSON.stringify(next.config),
          JSON.stringify(next.budget),
          next.updatedAt,
          this.runId,
        );

      return next;
    });
  }

  addBudgetUsage(usage?: RunUsage, incrementSpawn = false): BudgetState {
    return this.transaction(() => {
      const current = this.getRun();
      if (!current) {
        throw new Error(`Run "${this.runId}" does not exist`);
      }

      const nextBudget: BudgetState = {
        spawnsUsed: current.budget.spawnsUsed + (incrementSpawn ? 1 : 0),
        inputTokens: current.budget.inputTokens + (usage?.inputTokens ?? 0),
        outputTokens: current.budget.outputTokens + (usage?.outputTokens ?? 0),
        estimatedCostUsd:
          current.budget.estimatedCostUsd + (usage?.costUsd ?? 0),
      };

      this.updateRun({ budget: nextBudget });
      return nextBudget;
    });
  }

  insertTasks(tasks: readonly TaskNodeInput[]): TaskNode[] {
    return this.transaction(() => {
      const maxRow = this.db
        .prepare("SELECT COALESCE(MAX(ord), -1) AS max_ord FROM tasks")
        .get() as { max_ord: number };
      let nextOrd = maxRow.max_ord + 1;

      const stmt = this.db.prepare(
        `INSERT INTO tasks (
          id, ord, title, description, depends_on_json, owned_paths_json,
          acceptance_criteria_json, verify_commands_json, skip_per_merge_verify,
          skip_verifier, proposal_depth, lease_held, unblock_dependents_on_skip,
          status, active_contract_version, integrated_contract_version,
          retry_reset_attempt, pending_spawn_request_id, active_run_id,
          attempt_base_sha, worktree_path, worktree_branch, candidate_commit_sha
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const task of tasks) {
        assertValidId(task.id, "taskId");
        stmt.run(
          task.id,
          nextOrd++,
          task.title,
          task.description,
          JSON.stringify(task.dependsOn),
          JSON.stringify(task.ownedPaths),
          JSON.stringify(task.acceptanceCriteria),
          task.verifyCommands !== undefined
            ? JSON.stringify(task.verifyCommands)
            : null,
          task.skipPerMergeVerify ? 1 : 0,
          task.skipVerifier ? 1 : 0,
          task.proposalDepth ?? 0,
          task.leaseHeld ? 1 : 0,
          task.unblockDependentsOnSkip ? 1 : 0,
          task.status ?? "pending",
          task.activeContractVersion ?? null,
          task.integratedContractVersion ?? null,
          task.retryResetAttempt ?? null,
          task.pendingSpawnRequestId ?? null,
          task.activeRunId ?? null,
          task.attemptBaseSha ?? null,
          task.worktreePath ?? null,
          task.worktreeBranch ?? null,
          task.candidateCommitSha ?? null,
        );
      }

      return tasks.map((t) => {
        const loaded = this.getTask(t.id);
        if (!loaded) {
          throw new Error(`Failed to reload inserted task "${t.id}"`);
        }
        return loaded;
      });
    });
  }

  addTask(task: TaskNodeInput, opts?: AddTaskOptions): TaskNode {
    return this.transaction(() => {
      assertValidId(task.id, "taskId");
      if (this.getTask(task.id)) {
        throw new Error(`Task "${task.id}" already exists`);
      }

      const existingTasks = this.listTasks();
      const run = this.getRun();
      const protectedPaths =
        opts?.protectedPaths ??
        run?.config.protectedPaths ??
        DEFAULT_PROTECTED_PATHS;

      let beforeTask: TaskNode | undefined;
      if (opts?.beforeTaskId !== undefined) {
        beforeTask = existingTasks.find((t) => t.id === opts.beforeTaskId);
        if (!beforeTask) {
          throw new Error(
            `Cannot splice before unknown task "${opts.beforeTaskId}"`,
          );
        }
        if (
          beforeTask.status === "integrated" ||
          beforeTask.status === "failed" ||
          beforeTask.status === "skipped" ||
          beforeTask.status === "running" ||
          beforeTask.status === "verifying"
        ) {
          throw new Error(
            `Cannot splice task "${task.id}" before task "${beforeTask.id}" in status "${beforeTask.status}"`,
          );
        }
        if (beforeTask.status === "ready" && beforeTask.leaseHeld) {
          throw new Error(
            `Cannot splice task "${task.id}" before leased task "${beforeTask.id}"`,
          );
        }
      }

      const candidateDag = existingTasks.map((t) => {
        if (beforeTask && t.id === beforeTask.id) {
          return {
            id: t.id,
            dependsOn: t.dependsOn.includes(task.id)
              ? [...t.dependsOn]
              : [...t.dependsOn, task.id],
            ownedPaths: t.ownedPaths,
          };
        }
        return {
          id: t.id,
          dependsOn: t.dependsOn,
          ownedPaths: t.ownedPaths,
        };
      });
      candidateDag.push({
        id: task.id,
        dependsOn: task.dependsOn,
        ownedPaths: task.ownedPaths,
      });

      const validation = validateDag(candidateDag, protectedPaths, opts);
      if (!validation.valid) {
        throw new Error(
          `Invalid task addition "${task.id}": ${validation.errors.join("; ")}`,
        );
      }

      const [inserted] = this.insertTasks([task]);

      if (beforeTask) {
        const nextDeps = beforeTask.dependsOn.includes(task.id)
          ? [...beforeTask.dependsOn]
          : [...beforeTask.dependsOn, task.id];
        const nextPatch: UpdateTaskPatch = { dependsOn: nextDeps };
        if (beforeTask.status === "ready") {
          nextPatch.status = "pending";
        }
        this.updateTask(beforeTask.id, nextPatch);
      }

      return inserted;
    });
  }

  getTask(taskId: string): TaskNode | undefined {
    const row = this.db
      .prepare("SELECT * FROM tasks WHERE id = ?")
      .get(taskId) as TaskRow | undefined;
    if (!row) return undefined;

    const attemptRows = this.db
      .prepare("SELECT * FROM attempts WHERE task_id = ? ORDER BY attempt ASC")
      .all(taskId) as unknown as AttemptRow[];

    return rowToTaskNode(row, attemptRows.map(rowToAttempt));
  }

  listTasks(): TaskNode[] {
    const taskRows = this.db
      .prepare("SELECT * FROM tasks ORDER BY ord ASC")
      .all() as unknown as TaskRow[];
    if (taskRows.length === 0) return [];

    const attemptRows = this.db
      .prepare("SELECT * FROM attempts ORDER BY task_id ASC, attempt ASC")
      .all() as unknown as AttemptRow[];

    const attemptsByTask = new Map<string, TaskAttempt[]>();
    for (const row of attemptRows) {
      let list = attemptsByTask.get(row.task_id);
      if (!list) {
        list = [];
        attemptsByTask.set(row.task_id, list);
      }
      list.push(rowToAttempt(row));
    }

    return taskRows.map((row) =>
      rowToTaskNode(row, attemptsByTask.get(row.id) ?? []),
    );
  }

  updateTask(taskId: string, patch: UpdateTaskPatch): TaskNode {
    return this.transaction(() => {
      const current = this.db
        .prepare("SELECT * FROM tasks WHERE id = ?")
        .get(taskId) as TaskRow | undefined;
      if (!current) {
        throw new Error(`Task "${taskId}" does not exist`);
      }

      const sets: string[] = [];
      const values: (string | number | null)[] = [];

      const setCol = (col: string, val: string | number | null) => {
        sets.push(`${col} = ?`);
        values.push(val);
      };

      if (patch.title !== undefined) setCol("title", patch.title);
      if (patch.description !== undefined) {
        setCol("description", patch.description);
      }
      if (patch.dependsOn !== undefined) {
        setCol("depends_on_json", JSON.stringify(patch.dependsOn));
      }
      if (patch.ownedPaths !== undefined) {
        setCol("owned_paths_json", JSON.stringify(patch.ownedPaths));
      }
      if (patch.acceptanceCriteria !== undefined) {
        setCol(
          "acceptance_criteria_json",
          JSON.stringify(patch.acceptanceCriteria),
        );
      }
      if ("verifyCommands" in patch) {
        setCol(
          "verify_commands_json",
          patch.verifyCommands === null || patch.verifyCommands === undefined
            ? null
            : JSON.stringify(patch.verifyCommands),
        );
      }
      if (patch.skipPerMergeVerify !== undefined) {
        setCol("skip_per_merge_verify", patch.skipPerMergeVerify ? 1 : 0);
      }
      if (patch.skipVerifier !== undefined) {
        setCol("skip_verifier", patch.skipVerifier ? 1 : 0);
      }
      if (patch.proposalDepth !== undefined) {
        setCol("proposal_depth", patch.proposalDepth);
      }
      if (patch.leaseHeld !== undefined) {
        setCol("lease_held", patch.leaseHeld ? 1 : 0);
      }
      if (patch.unblockDependentsOnSkip !== undefined) {
        setCol(
          "unblock_dependents_on_skip",
          patch.unblockDependentsOnSkip ? 1 : 0,
        );
      }
      if (patch.status !== undefined) setCol("status", patch.status);
      if ("activeContractVersion" in patch) {
        setCol("active_contract_version", patch.activeContractVersion ?? null);
      }
      if ("integratedContractVersion" in patch) {
        setCol(
          "integrated_contract_version",
          patch.integratedContractVersion ?? null,
        );
      }
      if ("retryResetAttempt" in patch) {
        setCol("retry_reset_attempt", patch.retryResetAttempt ?? null);
      }
      if ("pendingSpawnRequestId" in patch) {
        setCol(
          "pending_spawn_request_id",
          patch.pendingSpawnRequestId ?? null,
        );
      }
      if ("activeRunId" in patch) {
        setCol("active_run_id", patch.activeRunId ?? null);
      }
      if ("attemptBaseSha" in patch) {
        setCol("attempt_base_sha", patch.attemptBaseSha ?? null);
      }
      if ("worktreePath" in patch) {
        setCol("worktree_path", patch.worktreePath ?? null);
      }
      if ("worktreeBranch" in patch) {
        setCol("worktree_branch", patch.worktreeBranch ?? null);
      }
      if ("candidateCommitSha" in patch) {
        setCol("candidate_commit_sha", patch.candidateCommitSha ?? null);
      }

      if (sets.length > 0) {
        values.push(taskId);
        this.db
          .prepare(`UPDATE tasks SET ${sets.join(", ")} WHERE id = ?`)
          .run(...values);
      }

      const reloaded = this.getTask(taskId);
      if (!reloaded) {
        throw new Error(`Task "${taskId}" disappeared after update`);
      }
      return reloaded;
    });
  }

  recordAttempt(taskId: string, attempt: TaskAttempt): TaskAttempt {
    return this.transaction(() => {
      if (!this.getTask(taskId)) {
        throw new Error(`Cannot record attempt for unknown task "${taskId}"`);
      }

      this.db
        .prepare(
          `INSERT INTO attempts (
            task_id, attempt, run_id, contract_version, base_integration_sha,
            attempt_base_sha, verified_integration_sha, worker_head_sha,
            outcome, summary, verdict_json, started_at, ended_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          attempt.attempt,
          attempt.runId ?? null,
          attempt.contractVersion,
          attempt.baseIntegrationSha,
          attempt.attemptBaseSha,
          attempt.verifiedIntegrationSha ?? null,
          attempt.workerHeadSha ?? null,
          attempt.outcome,
          attempt.summary,
          attempt.verdict !== undefined
            ? JSON.stringify(attempt.verdict)
            : null,
          attempt.startedAt,
          attempt.endedAt,
        );

      return attempt;
    });
  }

  setTaskRetryContext(
    taskId: string,
    context: WorkerRetryContext | null,
  ): void {
    this.transaction(() => {
      const sanitized = context ? { ...context } : null;
      if (sanitized) {
        // Authoritative attempt history lives in the attempts table; avoid duplicating it.
        delete sanitized.lastFailedAttempt;
      }
      const res = this.db
        .prepare("UPDATE tasks SET retry_context_json = ? WHERE id = ?")
        .run(sanitized ? JSON.stringify(sanitized) : null, taskId);
      if (Number(res.changes) === 0) {
        throw new Error(`Task "${taskId}" does not exist`);
      }
    });
  }

  getTaskRetryContext(taskId: string): WorkerRetryContext | undefined {
    const row = this.db
      .prepare("SELECT retry_context_json FROM tasks WHERE id = ?")
      .get(taskId) as { retry_context_json: string | null } | undefined;
    if (!row || row.retry_context_json === null) {
      return undefined;
    }
    return JSON.parse(row.retry_context_json) as WorkerRetryContext;
  }

  setLastEscalatedTaskId(taskId: string | null): void {
    this.transaction(() => {
      this.db
        .prepare("UPDATE runs SET last_escalated_task_id = ? WHERE id = ?")
        .run(taskId, this.runId);
    });
  }

  getLastEscalatedTaskId(): string | undefined {
    const row = this.db
      .prepare("SELECT last_escalated_task_id FROM runs WHERE id = ?")
      .get(this.runId) as { last_escalated_task_id: string | null } | undefined;
    return row?.last_escalated_task_id ?? undefined;
  }

  postBlackboardEntry(input: PostBlackboardInput): BlackboardEntry {
    if (typeof input.summary !== "string" || input.summary.trim().length === 0) {
      throw new Error("Blackboard entry summary must be a non-empty string");
    }
    if (input.summary.length > MAX_BLACKBOARD_SUMMARY_LENGTH) {
      throw new Error(
        `Blackboard entry summary exceeds ${MAX_BLACKBOARD_SUMMARY_LENGTH} chars (got ${input.summary.length})`,
      );
    }

    const isController = input.taskId === "controller";
    if (!isController) {
      if (
        input.attempt === undefined ||
        !Number.isInteger(input.attempt) ||
        input.attempt < 1
      ) {
        throw new Error(
          `Worker blackboard entry for task "${input.taskId}" requires a positive integer attempt`,
        );
      }
    }

    return this.transaction(() => {
      if (!isController && input.attempt !== undefined) {
        const countRow = this.db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM blackboard WHERE task_id = ? AND attempt = ?",
          )
          .get(input.taskId, input.attempt) as { cnt: number };
        if (countRow.cnt >= MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT) {
          throw new Error(
            `Blackboard rate limit exceeded for task "${input.taskId}" attempt ${input.attempt} (max ${MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT} entries per attempt)`,
          );
        }
      }

      const id = input.id ?? `bb-${randomBytes(6).toString("hex")}`;
      const status: BlackboardEntryStatus =
        input.status ?? (isController ? "committed" : "provisional");
      const createdAt = input.createdAt ?? new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO blackboard (
            id, task_id, attempt, status, kind, summary, paths_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.taskId,
          input.attempt ?? null,
          status,
          input.kind,
          input.summary,
          input.paths !== undefined ? JSON.stringify(input.paths) : null,
          createdAt,
        );

      const entry: BlackboardEntry = {
        id,
        taskId: input.taskId,
        status,
        kind: input.kind,
        summary: input.summary,
        createdAt,
      };
      if (input.attempt !== undefined) entry.attempt = input.attempt;
      if (input.paths !== undefined) entry.paths = [...input.paths];
      return entry;
    });
  }

  readBlackboard(opts?: ReadBlackboardOptions): BlackboardEntry[] {
    const conditions: string[] = ["status != 'discarded'"];
    const params: (string | number)[] = [];

    if (opts?.includeProvisional) {
      conditions.push("status IN ('committed', 'provisional')");
    } else if (opts?.callerTaskId !== undefined) {
      if (opts.callerAttempt !== undefined) {
        conditions.push(
          "(status = 'committed' OR (status = 'provisional' AND task_id = ? AND attempt = ?))",
        );
        params.push(opts.callerTaskId, opts.callerAttempt);
      } else {
        conditions.push(
          "(status = 'committed' OR (status = 'provisional' AND task_id = ?))",
        );
        params.push(opts.callerTaskId);
      }
    } else {
      conditions.push("status = 'committed'");
    }

    if (opts?.kind !== undefined) {
      conditions.push("kind = ?");
      params.push(opts.kind);
    }

    if (opts?.sinceId !== undefined && opts.sinceId.length > 0) {
      const sinceRow = this.db
        .prepare("SELECT seq FROM blackboard WHERE id = ?")
        .get(opts.sinceId) as { seq: number } | undefined;
      if (sinceRow) {
        conditions.push("seq > ?");
        params.push(sinceRow.seq);
      }
    }

    const sql = `SELECT * FROM blackboard WHERE ${conditions.join(" AND ")} ORDER BY seq ASC`;
    const rows = this.db.prepare(sql).all(...params) as unknown as BlackboardRow[];
    return rows.map(rowToBlackboardEntry);
  }

  commitAttemptBlackboard(taskId: string, attempt: number): number {
    const result = this.db
      .prepare(
        `UPDATE blackboard
         SET status = 'committed'
         WHERE task_id = ? AND attempt = ? AND status = 'provisional'`,
      )
      .run(taskId, attempt);
    return Number(result.changes);
  }

  discardAttemptBlackboard(
    taskId: string,
    attempt: number,
    preserveContractBlockers = false,
  ): number {
    const sql = preserveContractBlockers
      ? `UPDATE blackboard
         SET status = 'discarded'
         WHERE task_id = ? AND attempt = ? AND status = 'provisional' AND kind != 'contract_blocker'`
      : `UPDATE blackboard
         SET status = 'discarded'
         WHERE task_id = ? AND attempt = ? AND status = 'provisional'`;
    const result = this.db.prepare(sql).run(taskId, attempt);
    return Number(result.changes);
  }

  listPendingContractBlockers(): BlackboardEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM blackboard
         WHERE kind = 'contract_blocker' AND status = 'provisional'
         ORDER BY seq ASC`,
      )
      .all() as unknown as BlackboardRow[];
    return rows.map(rowToBlackboardEntry);
  }

  resolveContractBlockers(): number {
    return this.transaction(() => {
      const result = this.db
        .prepare(
          `UPDATE blackboard
           SET status = 'discarded'
           WHERE kind = 'contract_blocker' AND status = 'provisional'`,
        )
        .run();
      return Number(result.changes);
    });
  }

  createProposal(input: CreateProposalInput): ProposedTask {
    const raw = input as unknown as Record<string, unknown>;
    for (const forbidden of [
      "verifyCommands",
      "skipPerMergeVerify",
      "skipVerifier",
    ]) {
      if (raw[forbidden] !== undefined) {
        throw new Error(
          `ProposedTask must not specify "${forbidden}" (forbidden on worker proposals)`,
        );
      }
    }

    if (typeof input.title !== "string" || input.title.trim().length === 0) {
      throw new Error("Proposal title must be a non-empty string");
    }
    if (input.title.length > MAX_PROPOSAL_TEXT_LENGTH) {
      throw new Error(
        `Proposal title exceeds ${MAX_PROPOSAL_TEXT_LENGTH} chars`,
      );
    }
    if (
      typeof input.description !== "string" ||
      input.description.trim().length === 0
    ) {
      throw new Error("Proposal description must be a non-empty string");
    }
    if (input.description.length > MAX_PROPOSAL_TEXT_LENGTH) {
      throw new Error(
        `Proposal description exceeds ${MAX_PROPOSAL_TEXT_LENGTH} chars`,
      );
    }
    if (
      typeof input.rationale !== "string" ||
      input.rationale.trim().length === 0
    ) {
      throw new Error("Proposal rationale must be a non-empty string");
    }
    if (input.rationale.length > MAX_PROPOSAL_TEXT_LENGTH) {
      throw new Error(
        `Proposal rationale exceeds ${MAX_PROPOSAL_TEXT_LENGTH} chars`,
      );
    }
    if (
      !Number.isInteger(input.proposedByAttempt) ||
      input.proposedByAttempt < 1
    ) {
      throw new Error(
        `Proposal proposedByAttempt must be a positive integer (got ${String(input.proposedByAttempt)})`,
      );
    }
    if (!Array.isArray(input.ownedPaths) || input.ownedPaths.length === 0) {
      throw new Error("Proposal ownedPaths must be a non-empty array");
    }
    if (
      !Array.isArray(input.acceptanceCriteria) ||
      input.acceptanceCriteria.length === 0
    ) {
      throw new Error("Proposal acceptanceCriteria must be a non-empty array");
    }
    if (!Array.isArray(input.dependsOn)) {
      throw new Error("Proposal dependsOn must be an array");
    }
    if (input.blocks !== undefined && !Array.isArray(input.blocks)) {
      throw new Error("Proposal blocks must be an array when provided");
    }

    return this.transaction(() => {
      if (!this.getTask(input.proposedByTaskId)) {
        throw new Error(
          `Cannot create proposal for unknown task "${input.proposedByTaskId}"`,
        );
      }

      const countRow = this.db
        .prepare(
          `SELECT COUNT(*) AS cnt FROM proposals
           WHERE proposed_by_task_id = ? AND proposed_by_attempt = ?`,
        )
        .get(input.proposedByTaskId, input.proposedByAttempt) as {
        cnt: number;
      };
      if (countRow.cnt >= MAX_PROPOSALS_PER_ATTEMPT) {
        throw new Error(
          `Proposal rate limit exceeded for task "${input.proposedByTaskId}" attempt ${input.proposedByAttempt} (max ${MAX_PROPOSALS_PER_ATTEMPT} proposals per attempt)`,
        );
      }

      const id = input.id ?? `prop-${randomBytes(6).toString("hex")}`;
      assertValidId(id, "proposalId");
      const now = input.createdAt ?? new Date().toISOString();

      this.db
        .prepare(
          `INSERT INTO proposals (
            id, proposed_by_task_id, proposed_by_attempt, title, description,
            depends_on_json, blocks_json, owned_paths_json,
            acceptance_criteria_json, rationale, status, rejection_reason,
            admitted_task_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.proposedByTaskId,
          input.proposedByAttempt,
          input.title,
          input.description,
          JSON.stringify([...input.dependsOn]),
          input.blocks !== undefined ? JSON.stringify([...input.blocks]) : null,
          JSON.stringify([...input.ownedPaths]),
          JSON.stringify([...input.acceptanceCriteria]),
          input.rationale,
          now,
          now,
        );

      const created = this.getProposal(id);
      if (!created) {
        throw new Error(`Failed to reload created proposal "${id}"`);
      }
      return created;
    });
  }

  getProposal(proposalId: string): ProposedTask | undefined {
    const row = this.db
      .prepare("SELECT * FROM proposals WHERE id = ?")
      .get(proposalId) as ProposalRow | undefined;
    return row ? rowToProposedTask(row) : undefined;
  }

  listProposals(opts?: ListProposalsOptions): ProposedTask[] {
    const conditions: string[] = [];
    const params: (string | number)[] = [];

    if (opts?.status !== undefined) {
      conditions.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.taskId !== undefined) {
      conditions.push("proposed_by_task_id = ?");
      params.push(opts.taskId);
    }
    if (opts?.attempt !== undefined) {
      conditions.push("proposed_by_attempt = ?");
      params.push(opts.attempt);
    }

    const where =
      conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM proposals${where} ORDER BY seq ASC`)
      .all(...params) as unknown as ProposalRow[];
    return rows.map(rowToProposedTask);
  }

  countApprovedProposals(): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM proposals WHERE status = 'approved'",
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  updateProposalStatus(
    proposalId: string,
    patch: UpdateProposalStatusPatch,
  ): ProposedTask {
    return this.transaction(() => {
      const current = this.db
        .prepare("SELECT * FROM proposals WHERE id = ?")
        .get(proposalId) as ProposalRow | undefined;
      if (!current) {
        throw new Error(`Proposal "${proposalId}" does not exist`);
      }

      const updatedAt = patch.updatedAt ?? new Date().toISOString();
      const rejectionReason =
        "rejectionReason" in patch
          ? (patch.rejectionReason ?? null)
          : current.rejection_reason;
      const admittedTaskId =
        "admittedTaskId" in patch
          ? (patch.admittedTaskId ?? null)
          : current.admitted_task_id;

      this.db
        .prepare(
          `UPDATE proposals
           SET status = ?, rejection_reason = ?, admitted_task_id = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          patch.status,
          rejectionReason,
          admittedTaskId,
          updatedAt,
          proposalId,
        );

      if (patch.status !== "pending") {
        this.db
          .prepare("DELETE FROM proposal_holds WHERE proposal_id = ?")
          .run(proposalId);
      }

      const reloaded = this.getProposal(proposalId);
      if (!reloaded) {
        throw new Error(`Proposal "${proposalId}" disappeared after update`);
      }
      return reloaded;
    });
  }

  discardAttemptProposals(
    taskId: string,
    attempt: number,
    reason?: string,
  ): number {
    return this.transaction(() => {
      const pendingRows = this.db
        .prepare(
          `SELECT id FROM proposals
           WHERE proposed_by_task_id = ? AND proposed_by_attempt = ? AND status = 'pending'`,
        )
        .all(taskId, attempt) as unknown as Array<{ id: string }>;
      if (pendingRows.length === 0) return 0;

      const updatedAt = new Date().toISOString();
      const deleteHolds = this.db.prepare(
        "DELETE FROM proposal_holds WHERE proposal_id = ?",
      );
      const updateProp = this.db.prepare(
        `UPDATE proposals
         SET status = 'discarded', rejection_reason = COALESCE(?, rejection_reason), updated_at = ?
         WHERE id = ?`,
      );
      for (const row of pendingRows) {
        deleteHolds.run(row.id);
        updateProp.run(reason ?? null, updatedAt, row.id);
      }
      return pendingRows.length;
    });
  }

  placeProposalHolds(
    proposalId: string,
    targetTaskIds: readonly string[],
  ): number {
    return this.transaction(() => {
      const prop = this.getProposal(proposalId);
      if (!prop) {
        throw new Error(`Proposal "${proposalId}" does not exist`);
      }
      if (prop.status !== "pending" || targetTaskIds.length === 0) {
        return 0;
      }

      const now = new Date().toISOString();
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO proposal_holds (proposal_id, target_task_id, created_at)
         VALUES (?, ?, ?)`,
      );
      let inserted = 0;
      for (const targetId of targetTaskIds) {
        const res = stmt.run(proposalId, targetId, now);
        inserted += Number(res.changes);
      }
      return inserted;
    });
  }

  clearProposalHolds(
    proposalId: string,
    targetTaskIds?: readonly string[],
  ): number {
    return this.transaction(() => {
      if (targetTaskIds === undefined) {
        const res = this.db
          .prepare("DELETE FROM proposal_holds WHERE proposal_id = ?")
          .run(proposalId);
        return Number(res.changes);
      }
      if (targetTaskIds.length === 0) return 0;
      const stmt = this.db.prepare(
        "DELETE FROM proposal_holds WHERE proposal_id = ? AND target_task_id = ?",
      );
      let deleted = 0;
      for (const targetId of targetTaskIds) {
        const res = stmt.run(proposalId, targetId);
        deleted += Number(res.changes);
      }
      return deleted;
    });
  }

  listHeldTaskIds(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT h.target_task_id
         FROM proposal_holds h
         JOIN proposals p ON p.id = h.proposal_id
         WHERE p.status = 'pending'`,
      )
      .all() as unknown as Array<{ target_task_id: string }>;
    return new Set(rows.map((r) => r.target_task_id));
  }

  getProposalHoldTargets(proposalId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT target_task_id FROM proposal_holds
         WHERE proposal_id = ?
         ORDER BY target_task_id ASC`,
      )
      .all(proposalId) as unknown as Array<{ target_task_id: string }>;
    return rows.map((r) => r.target_task_id);
  }

  issueAttemptToken(taskId: string, attempt: number): string {
    if (!Number.isInteger(attempt) || attempt < 1) {
      throw new Error(`Attempt must be a positive integer (got ${attempt})`);
    }
    const token = randomBytes(32).toString("hex");
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO active_tokens (token, run_id, task_id, attempt, created_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(token, this.runId, taskId, attempt, createdAt);
    return token;
  }

  validateAttemptToken(token: string): ValidatedAttemptToken | undefined {
    if (typeof token !== "string" || token.length === 0) return undefined;
    const row = this.db
      .prepare(
        `SELECT t.run_id, t.task_id, t.attempt
         FROM active_tokens t
         JOIN tasks tk ON tk.id = t.task_id
         WHERE t.token = ?
           AND t.run_id = ?
           AND t.revoked_at IS NULL
           AND tk.status = 'running'`,
      )
      .get(token, this.runId) as
      | { run_id: string; task_id: string; attempt: number }
      | undefined;

    if (!row) return undefined;
    return {
      runId: row.run_id,
      taskId: row.task_id,
      attempt: row.attempt,
    };
  }

  revokeAttemptTokens(taskId: string, attempt?: number): number {
    const revokedAt = new Date().toISOString();
    const result =
      attempt !== undefined
        ? this.db
            .prepare(
              `UPDATE active_tokens
               SET revoked_at = ?
               WHERE task_id = ? AND attempt = ? AND revoked_at IS NULL`,
            )
            .run(revokedAt, taskId, attempt)
        : this.db
            .prepare(
              `UPDATE active_tokens
               SET revoked_at = ?
               WHERE task_id = ? AND revoked_at IS NULL`,
            )
            .run(revokedAt, taskId);
    return Number(result.changes);
  }

  writeContracts(markdown: string): { sha256: string; path: string } {
    const tmpPath = `${this.contractsPath}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, markdown, "utf8");
    renameSync(tmpPath, this.contractsPath);
    return {
      sha256: sha256(markdown),
      path: this.contractsPath,
    };
  }

  readContracts(expectedSha256?: string): { markdown: string; sha256: string } {
    const markdown = readFileSync(this.contractsPath, "utf8");
    const actualSha = sha256(markdown);
    if (expectedSha256 !== undefined && actualSha !== expectedSha256) {
      throw new Error(
        `contracts.md SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha}`,
      );
    }
    return { markdown, sha256: actualSha };
  }

  appendEvent(event: TroopEvent): void {
    appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, "utf8");
  }

  readEvents(): TroopEvent[] {
    if (!existsSync(this.eventsPath)) return [];
    const raw = readFileSync(this.eventsPath, "utf8");
    const events: TroopEvent[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      events.push(JSON.parse(trimmed) as TroopEvent);
    }
    return events;
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
