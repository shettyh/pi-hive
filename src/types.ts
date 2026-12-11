export type RunStatus =
  | "scouting"
  | "contract_review"
  | "running"
  | "verifying_final"
  | "paused"
  | "completed"
  | "failed"
  | "aborted";

export type PauseReason =
  | "user"
  | "budget_exceeded"
  | "spawn_ceiling"
  | "task_failed"
  | "proposal_review"
  | "contract_amendment"
  | "verifier_error"
  | "verifier_escalation"
  | "final_verify_failed"
  | "recovered";

export type TaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "queued_for_merge"
  | "verifying"
  | "integrated"
  | "failed"
  | "blocked"
  | "skipped";

export type TroopRole = "troop-scout" | "troop-worker" | "troop-verifier";

export interface ToolBudget {
  soft: number;
  hard: number;
}

export type WorktreeNodeModulesMode =
  | "auto"
  | "setup_command"
  | "cow_clone"
  | "symlink";

export type ProposalPolicy = "human_gate" | "auto_admit";

export type TaskFailurePolicy = "continue_independent" | "pause_immediately";

export type WorkerExecutionMode = "delegation" | "rpc_detached";

export interface RoleModelOverride {
  model?: string;
  thinking?: string;
}

export interface RunConfig {
  maxConcurrency: number;
  maxQueuedForMerge?: number;
  maxRetriesPerTask: number;
  maxInterruptionsPerTask: number;
  maxVerifierRetries: number;
  scoutToolBudget: ToolBudget;
  verifierToolBudget: ToolBudget;
  maxTotalSpawns: number;
  stallTimeoutMs: number;
  maxBudgetUsd?: number;
  perMergeVerifyCommands: string[];
  finalVerifyCommands: string[];
  worktreeSetupCommand?: string;
  preserveVerifyCachePaths?: string[];
  worktreeNodeModulesMode: WorktreeNodeModulesMode;
  requireFreshVerifier: boolean;
  scopePolicy: "strict";
  protectedPaths: string[];
  proposalPolicy?: ProposalPolicy;
  maxProposedTasksPerRun?: number;
  maxProposalDepth?: number;
  onTaskFailure: TaskFailurePolicy;
  workerExecutionMode: WorkerExecutionMode;
  roleModels?: Partial<Record<TroopRole, RoleModelOverride>>;
}

export interface BudgetState {
  spawnsUsed: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface SwarmRun {
  schemaVersion: 1;
  id: string;
  goal: string;
  baseCommit: string;
  integrationBranch: string;
  expectedIntegrationSha: string;
  contractVersion: number;
  contractSha256: string;
  status: RunStatus;
  pauseReason?: PauseReason;
  createdAt: string;
  updatedAt: string;
  config: RunConfig;
  budget: BudgetState;
}

export type AttemptOutcome =
  | "scope_violation"
  | "rebase_conflict"
  | "verify_cmd_failed"
  | "verifier_rejected"
  | "worker_error"
  | "interrupted"
  | "contract_blocked"
  | "integrated";

export type VerifierBlockerCategory =
  | "contract_violation"
  | "acceptance_criteria_unmet"
  | "correctness_bug"
  | "security_or_regression";

export interface VerifierBlocker {
  category: VerifierBlockerCategory;
  path: string;
  line?: number;
  description: string;
  requiredFix: string;
}

export interface VerifierEscalation {
  kind: "contract_gap" | "upstream_bug";
  summary: string;
  affectedPaths?: string[];
  upstreamTaskId?: string;
}

export interface VerifierVerdict {
  pass: boolean;
  blockers: VerifierBlocker[];
  escalation?: VerifierEscalation;
  nonBlockingNotes: string[];
}

export interface WorkerRetryContext {
  lastFailedAttempt?: TaskAttempt;
  interruptedCountSinceLastFailure?: number;
  attemptRef?: string;
  inScopeRestored?: boolean;
  violatingPaths?: readonly string[];
  conflictingPaths?: readonly string[];
  conflictDiff?: string;
  failedCommand?: string;
  exitCode?: number;
  commandOutput?: string;
  dirtyPaths?: readonly string[];
  diffSummary?: string;
  contractAmendedNote?: string;
}

export interface TaskAttempt {
  attempt: number;
  runId?: string;
  contractVersion: number;
  baseIntegrationSha: string;
  attemptBaseSha: string;
  verifiedIntegrationSha?: string;
  workerHeadSha?: string;
  outcome: AttemptOutcome;
  summary: string;
  verdict?: VerifierVerdict;
  startedAt: string;
  endedAt: string;
}

export interface TaskNode {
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
  leaseHeld: boolean;
  unblockDependentsOnSkip?: boolean;
  status: TaskStatus;
  activeContractVersion?: number;
  integratedContractVersion?: number;
  retryResetAttempt?: number;
  attempts: TaskAttempt[];
  pendingSpawnRequestId?: string;
  activeRunId?: string;
  attemptBaseSha?: string;
  worktreePath?: string;
  worktreeBranch?: string;
  candidateCommitSha?: string;
}

export type BlackboardEntryStatus = "provisional" | "committed" | "discarded";

export type BlackboardEntryKind =
  | "discovery"
  | "decision"
  | "warning"
  | "interface_note"
  | "contract_blocker";

export interface BlackboardEntry {
  id: string;
  taskId: string;
  attempt?: number;
  status: BlackboardEntryStatus;
  kind: BlackboardEntryKind;
  summary: string;
  paths?: string[];
  createdAt: string;
}

export interface ProposedTask {
  id: string;
  proposedByTaskId: string;
  proposedByAttempt: number;
  title: string;
  description: string;
  dependsOn: string[];
  blocks?: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  rationale: string;
  status: "pending" | "approved" | "rejected" | "discarded";
  rejectionReason?: string;
}

export interface ScoutTaskDraft {
  id: string;
  title: string;
  description: string;
  dependsOn: string[];
  ownedPaths: string[];
  acceptanceCriteria: string[];
  verifyCommands?: string[];
  skipPerMergeVerify?: boolean;
  skipVerifier?: boolean;
}

export interface ScoutDraft {
  swarmRecommendation: {
    recommended: boolean;
    rationale: string;
  };
  contractsMarkdown: string;
  tasks: ScoutTaskDraft[];
  suggestedPerMergeVerifyCommands: string[];
  suggestedFinalVerifyCommands: string[];
  suggestedWorktreeSetupCommand?: string;
  suggestedPreserveVerifyCachePaths?: string[];
  assumptions: string[];
  risks: string[];
}

export interface TroopExtensionBinding {
  runId: string;
  taskId: string;
  attempt: number;
  token: string;
  transport: "in_process" | "unix_socket";
  socketPath?: string;
}

export interface SpawnRequest {
  ownerRunId: string;
  nodeId: string;
  requestId: string;
  agent: TroopRole;
  task: string;
  cwd: string;
  context: "fresh";
  label?: string;
  model?: string;
  thinking?: string;
  outputSchema?: Record<string, unknown>;
  toolBudget?: { soft?: number; hard: number; block?: string[] | "*" };
  troopBinding?: TroopExtensionBinding;
}

export interface RunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costUsd: number;
  turns?: number;
}

export interface RunnerStatusSnapshot {
  runId: string;
  state: "queued" | "running" | "completed" | "failed" | "stopped" | "unknown";
  usage?: RunUsage;
}

export interface RunnerEvent {
  type: "started" | "progress" | "completed" | "failed" | "stopped";
  runId: string;
  requestId?: string;
  nodeId?: string;
  output?: string;
  structuredOutput?: unknown;
  error?: string;
  usage?: RunUsage;
}

export interface RunnerAdapter {
  readonly name: string;
  readonly supportsSteer: boolean;
  isAvailable(): Promise<boolean>;
  spawn(req: SpawnRequest): Promise<{ runId: string }>;
  status(runIdOrAlias: string): Promise<RunnerStatusSnapshot>;
  steer(runId: string, message: string): Promise<void>;
  stop(runId: string): Promise<void>;
  onEvent(handler: (event: RunnerEvent) => void): () => void;
}

export interface TroopEventBase {
  schemaVersion: 1;
  timestamp: string;
  runId: string;
}

export type TroopEvent =
  | (TroopEventBase & {
      type: "run_created";
      goal: string;
      baseCommit: string;
    })
  | (TroopEventBase & {
      type: "run_status_changed";
      from: RunStatus;
      to: RunStatus;
      pauseReason?: PauseReason;
      reason?: string;
    })
  | (TroopEventBase & {
      type: "contract_frozen";
      contractVersion: number;
      contractSha256: string;
      taskCount: number;
    })
  | (TroopEventBase & {
      type: "task_status_changed";
      taskId: string;
      from: TaskStatus;
      to: TaskStatus;
      reason?: string;
    })
  | (TroopEventBase & {
      type: "task_added";
      taskId: string;
      title: string;
      beforeTaskId?: string;
    })
  | (TroopEventBase & {
      type: "lease_acquired";
      taskId: string;
      ownedPaths: string[];
    })
  | (TroopEventBase & {
      type: "lease_released";
      taskId: string;
      ownedPaths: string[];
      reason: string;
    })
  | (TroopEventBase & {
      type: "worker_spawned";
      taskId: string;
      attempt: number;
      requestId: string;
      runnerRunId: string;
      agent: TroopRole;
    })
  | (TroopEventBase & {
      type: "attempt_recorded";
      taskId: string;
      attempt: number;
      outcome: AttemptOutcome;
      summary: string;
      workerHeadSha?: string;
      verifiedIntegrationSha?: string;
    })
  | (TroopEventBase & {
      type: "verify_command_finished";
      phase: "per_merge" | "final";
      taskId?: string;
      command: string;
      exitCode: number;
      durationMs: number;
      outputSnippet?: string;
      dirtyPaths?: string[];
    })
  | (TroopEventBase & {
      type: "verifier_verdict";
      taskId: string;
      attempt: number;
      verdict: VerifierVerdict;
      verifierRetry: number;
    })
  | (TroopEventBase & {
      type: "integration_advanced";
      taskId: string;
      previousSha: string;
      newSha: string;
    })
  | (TroopEventBase & {
      type: "blackboard_posted";
      entryId: string;
      taskId: string;
      attempt?: number;
      kind: BlackboardEntryKind;
      status: BlackboardEntryStatus;
    })
  | (TroopEventBase & {
      type: "blackboard_status_changed";
      taskId: string;
      attempt: number;
      from: BlackboardEntryStatus;
      to: BlackboardEntryStatus;
      count: number;
    })
  | (TroopEventBase & {
      type: "budget_updated";
      role: TroopRole;
      runnerRunId: string;
      usage: RunUsage;
      totalBudget: BudgetState;
    })
  | (TroopEventBase & {
      type: "recovery_action";
      action: string;
      taskId?: string;
      details?: string;
    })
  | (TroopEventBase & {
      type: "stall_detected";
      role: TroopRole;
      taskId?: string;
      requestId: string;
      runnerRunId?: string;
      idleMs: number;
    })
  | (TroopEventBase & {
      type: "error";
      scope: string;
      taskId?: string;
      message: string;
    });
