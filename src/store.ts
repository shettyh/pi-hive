import { randomBytes } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertNoForbiddenProposalFields } from "./bridge.ts";
import {
  DEFAULT_PROTECTED_PATHS,
  VALID_ID_REGEX,
  assertValidId,
  resolveRunConfig,
  sha256,
} from "./config.ts";
import { validateDag } from "./dag.ts";
import { writeFileAtomic } from "./io.ts";
import type { PathMatchOptions } from "./paths.ts";
import {
  SCHEMA_SQL,
  ensureAdditiveColumns,
  rowToAttempt,
  rowToBlackboardEntry,
  rowToProposedTask,
  rowToSwarmRun,
  rowToTaskNode,
  type AttemptRow,
  type BlackboardRow,
  type ProposalRow,
  type RunRow,
  type TaskRow,
} from "./store-schema.ts";
import type {
  BlackboardEntry,
  BlackboardEntryKind,
  BlackboardEntryStatus,
  BudgetState,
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
  TroopEvent,
  WorkerRetryContext,
} from "./types.ts";
import { integrationBranch } from "./worktree/git.ts";

export const MAX_BLACKBOARD_SUMMARY_LENGTH = 2048;
export const MAX_BLACKBOARD_ENTRIES_PER_ATTEMPT = 32;
export const MAX_PROPOSALS_PER_ATTEMPT = 4;
export const MAX_PROPOSAL_TEXT_LENGTH = 4096;

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set([
  "completed",
  "failed",
  "aborted",
]);

export interface CreateRunInput {
  goal: string;
  baseCommit: string;
  config?: Partial<RunConfig>;
  status?: RunStatus;
  pauseReason?: PauseReason;
  targetBranch?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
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
  targetBranch?: string | null;
  preApplyHeadSha?: string | null;
  appliedHeadSha?: string | null;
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
  steeringNotes?: string[];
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
  steeringNotes?: string[] | null;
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

export function listRuns(repoRoot: string): SwarmRun[] {
  const troopDir = getTroopDir(repoRoot);
  if (!existsSync(troopDir)) return [];

  const entries = readdirSync(troopDir, { withFileTypes: true });
  const runs: SwarmRun[] = [];

  for (const dirent of entries) {
    if (!dirent.isDirectory() || !VALID_ID_REGEX.test(dirent.name)) continue;

    const dbPath = path.join(troopDir, dirent.name, "state.sqlite");
    if (!existsSync(dbPath)) continue;

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const row = db
        .prepare("SELECT * FROM runs LIMIT 1")
        .get() as RunRow | undefined;
      if (row) runs.push(rowToSwarmRun(row));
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

const TASK_PATCH_COLUMNS: ReadonlyArray<
  [keyof UpdateTaskPatch, string, "raw" | "json" | "bool" | "nullable" | "nullable_json"]
> = [
  ["title", "title", "raw"],
  ["description", "description", "raw"],
  ["dependsOn", "depends_on_json", "json"],
  ["ownedPaths", "owned_paths_json", "json"],
  ["acceptanceCriteria", "acceptance_criteria_json", "json"],
  ["verifyCommands", "verify_commands_json", "nullable_json"],
  ["skipPerMergeVerify", "skip_per_merge_verify", "bool"],
  ["skipVerifier", "skip_verifier", "bool"],
  ["proposalDepth", "proposal_depth", "raw"],
  ["leaseHeld", "lease_held", "bool"],
  ["unblockDependentsOnSkip", "unblock_dependents_on_skip", "bool"],
  ["status", "status", "raw"],
  ["activeContractVersion", "active_contract_version", "nullable"],
  ["integratedContractVersion", "integrated_contract_version", "nullable"],
  ["retryResetAttempt", "retry_reset_attempt", "nullable"],
  ["pendingSpawnRequestId", "pending_spawn_request_id", "nullable"],
  ["activeRunId", "active_run_id", "nullable"],
  ["attemptBaseSha", "attempt_base_sha", "nullable"],
  ["worktreePath", "worktree_path", "nullable"],
  ["worktreeBranch", "worktree_branch", "nullable"],
  ["candidateCommitSha", "candidate_commit_sha", "nullable"],
  ["steeringNotes", "steering_notes_json", "nullable_json"],
];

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
    ensureAdditiveColumns(this.db);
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

  // -------------------------------------------------------------------------
  // Run CRUD & Budget
  // -------------------------------------------------------------------------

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
      integrationBranch: integrationBranch(this.runId),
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
    if (input.targetBranch !== undefined && input.targetBranch.length > 0) {
      run.targetBranch = input.targetBranch;
    }
    if (input.preApplyHeadSha !== undefined && input.preApplyHeadSha.length > 0) {
      run.preApplyHeadSha = input.preApplyHeadSha;
    }
    if (input.appliedHeadSha !== undefined && input.appliedHeadSha.length > 0) {
      run.appliedHeadSha = input.appliedHeadSha;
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
            status, pause_reason, target_branch, pre_apply_head_sha,
            applied_head_sha, config_json, budget_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          run.targetBranch ?? null,
          run.preApplyHeadSha ?? null,
          run.appliedHeadSha ?? null,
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
      if ("targetBranch" in patch) {
        if (
          patch.targetBranch === null ||
          patch.targetBranch === undefined ||
          patch.targetBranch.length === 0
        ) {
          delete next.targetBranch;
        } else {
          next.targetBranch = patch.targetBranch;
        }
      }
      if ("preApplyHeadSha" in patch) {
        if (
          patch.preApplyHeadSha === null ||
          patch.preApplyHeadSha === undefined ||
          patch.preApplyHeadSha.length === 0
        ) {
          delete next.preApplyHeadSha;
        } else {
          next.preApplyHeadSha = patch.preApplyHeadSha;
        }
      }
      if ("appliedHeadSha" in patch) {
        if (
          patch.appliedHeadSha === null ||
          patch.appliedHeadSha === undefined ||
          patch.appliedHeadSha.length === 0
        ) {
          delete next.appliedHeadSha;
        } else {
          next.appliedHeadSha = patch.appliedHeadSha;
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
            target_branch = ?,
            pre_apply_head_sha = ?,
            applied_head_sha = ?,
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
          next.targetBranch ?? null,
          next.preApplyHeadSha ?? null,
          next.appliedHeadSha ?? null,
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

  // -------------------------------------------------------------------------
  // Task & Attempt CRUD + DAG Splicing
  // -------------------------------------------------------------------------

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
          attempt_base_sha, worktree_path, worktree_branch, candidate_commit_sha,
          steering_notes_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
          task.steeringNotes && task.steeringNotes.length > 0
            ? JSON.stringify(task.steeringNotes)
            : null,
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
        return { id: t.id, dependsOn: t.dependsOn, ownedPaths: t.ownedPaths };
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
        .prepare("SELECT id FROM tasks WHERE id = ?")
        .get(taskId) as { id: string } | undefined;
      if (!current) {
        throw new Error(`Task "${taskId}" does not exist`);
      }

      const sets: string[] = [];
      const values: (string | number | null)[] = [];

      for (const [key, col, mode] of TASK_PATCH_COLUMNS) {
        if (mode === "nullable" || mode === "nullable_json") {
          if (!(key in patch)) continue;
          const v = patch[key];
          sets.push(`${col} = ?`);
          if (v === null || v === undefined) {
            values.push(null);
          } else {
            values.push(
              mode === "nullable_json"
                ? JSON.stringify(v)
                : (v as string | number),
            );
          }
          continue;
        }
        const v = patch[key];
        if (v === undefined) continue;
        sets.push(`${col} = ?`);
        if (mode === "json") values.push(JSON.stringify(v));
        else if (mode === "bool") values.push(v ? 1 : 0);
        else values.push(v as string | number);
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

  getTaskSteeringNotes(taskId: string): string[] {
    const row = this.db
      .prepare("SELECT steering_notes_json FROM tasks WHERE id = ?")
      .get(taskId) as { steering_notes_json: string | null } | undefined;
    if (!row || row.steering_notes_json === null) {
      return [];
    }
    const parsed: unknown = JSON.parse(row.steering_notes_json);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((v): v is string => typeof v === "string");
  }

  appendTaskSteeringNote(taskId: string, note: string): string[] {
    const trimmed = note.trim();
    if (!trimmed) {
      throw new Error("Steering note must be a non-empty string");
    }
    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT steering_notes_json FROM tasks WHERE id = ?")
        .get(taskId) as { steering_notes_json: string | null } | undefined;
      if (!existing) {
        throw new Error(`Task "${taskId}" does not exist`);
      }
      let notes: string[] = [];
      if (existing.steering_notes_json !== null) {
        const parsed: unknown = JSON.parse(existing.steering_notes_json);
        if (Array.isArray(parsed)) {
          notes = parsed.filter((v): v is string => typeof v === "string");
        }
      }
      notes.push(trimmed);
      this.db
        .prepare("UPDATE tasks SET steering_notes_json = ? WHERE id = ?")
        .run(JSON.stringify(notes), taskId);
      return notes;
    });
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

  // -------------------------------------------------------------------------
  // Blackboard & Contract Blockers
  // -------------------------------------------------------------------------

  postBlackboardEntry(input: PostBlackboardInput): BlackboardEntry {
    if (
      typeof input.summary !== "string" ||
      input.summary.trim().length === 0
    ) {
      throw new Error("Blackboard entry summary must be a non-empty string");
    }
    if (input.summary.length > MAX_BLACKBOARD_SUMMARY_LENGTH) {
      throw new Error(
        `Blackboard entry summary exceeds ${MAX_BLACKBOARD_SUMMARY_LENGTH} chars (got ${input.summary.length})`,
      );
    }

    const isController = input.taskId === "controller";
    if (
      !isController &&
      (input.attempt === undefined ||
        !Number.isInteger(input.attempt) ||
        input.attempt < 1)
    ) {
      throw new Error(
        `Worker blackboard entry for task "${input.taskId}" requires a positive integer attempt`,
      );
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

  // -------------------------------------------------------------------------
  // Proposals & Proposal Holds
  // -------------------------------------------------------------------------

  createProposal(input: CreateProposalInput): ProposedTask {
    assertNoForbiddenProposalFields(input);

    for (const field of ["title", "description", "rationale"] as const) {
      const value = input[field];
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(`Proposal ${field} must be a non-empty string`);
      }
      if (value.length > MAX_PROPOSAL_TEXT_LENGTH) {
        throw new Error(
          `Proposal ${field} exceeds ${MAX_PROPOSAL_TEXT_LENGTH} chars`,
        );
      }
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
        inserted += Number(stmt.run(proposalId, targetId, now).changes);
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
        return Number(
          this.db
            .prepare("DELETE FROM proposal_holds WHERE proposal_id = ?")
            .run(proposalId).changes,
        );
      }
      if (targetTaskIds.length === 0) return 0;
      const stmt = this.db.prepare(
        "DELETE FROM proposal_holds WHERE proposal_id = ? AND target_task_id = ?",
      );
      let deleted = 0;
      for (const targetId of targetTaskIds) {
        deleted += Number(stmt.run(proposalId, targetId).changes);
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

  // -------------------------------------------------------------------------
  // Attempt Auth Tokens
  // -------------------------------------------------------------------------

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
    return { runId: row.run_id, taskId: row.task_id, attempt: row.attempt };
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

  // -------------------------------------------------------------------------
  // Flat-File Artifacts & Lifecycle
  // -------------------------------------------------------------------------

  writeContracts(markdown: string): { sha256: string; path: string } {
    writeFileAtomic(this.contractsPath, markdown);
    return { sha256: sha256(markdown), path: this.contractsPath };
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
