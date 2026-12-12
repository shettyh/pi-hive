import type { RunConfig } from "../types.ts";

export const DEFAULT_GIT_MAX_BUFFER = 32 * 1024 * 1024;
export const DEFAULT_VERIFY_MAX_OUTPUT_BYTES = 64 * 1024;
export const DEFAULT_DIFF_MAX_BYTES = 64 * 1024;
export const DEFAULT_CONFLICT_SUMMARY_MAX_BYTES = 16 * 1024;

export const DEPENDENCY_MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

export interface GitExecOptions {
  allowFailure?: boolean;
  maxBuffer?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface WorktreeManagerOptions {
  cacheRoot?: string;
}

export interface RepoContext {
  repoRoot: string;
  gitCommonDir: string;
  subdirPrefix: string;
  headCommit: string;
  caseInsensitive: boolean;
  cacheRoot: string;
  repoHash: string;
}

export interface DependencyTrapReport {
  hasWorkspaceTrap: boolean;
  hasManifestTrap: boolean;
  reasons: string[];
}

export interface DependencyPreFlightResult {
  blocked: boolean;
  traps: DependencyTrapReport;
  existingNodeModules: string[];
  reason?: string;
}

export interface ProvisionDepsOptions {
  baseCommit?: string;
  targetSha?: string;
  taskOwnedPaths?: readonly string[];
  signal?: AbortSignal;
  forceSetup?: boolean;
}

export interface ProvisionDepsResult {
  strategy: "setup_command" | "cow_clone" | "symlink" | "none" | "blocked";
  syntheticPaths: string[];
  traps: DependencyTrapReport;
  warning?: string;
  error?: string;
}

export interface ResetVerifyWorktreeOptions {
  baseCommit?: string;
  manifestsChanged?: boolean;
}

export interface SnapshotWorkerOptions {
  runId: string;
  taskId: string;
  attemptBaseSha: string;
  expectedIntegrationSha: string;
  contractVersion?: number;
  lastFailedAttempt?: {
    attemptBaseSha?: string;
    verifiedIntegrationSha?: string;
    contractVersion?: number;
  };
}

export type SnapshotWorkerResult =
  | {
      ok: true;
      workerHeadSha: string;
      mergeBaseSha: string;
      hasDiff: boolean;
      autoCommitted: boolean;
    }
  | {
      ok: false;
      outcome: "worker_error";
      reason: "wrong_branch" | "history_rewritten" | "noop_retry";
      summary: string;
      workerHeadSha?: string;
      mergeBaseSha?: string;
    };

export interface RawDiffEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
  path: string;
}

export type ScopeViolationReason =
  | "submodule"
  | "symlink_escape"
  | "symlink_protected"
  | "protected_path"
  | "out_of_scope";

export interface ScopeViolation {
  path: string;
  reason: ScopeViolationReason;
  detail: string;
}

export interface InScopeEntry {
  path: string;
  status: "A" | "M" | "D";
}

export interface ScopeCheckResult {
  ok: boolean;
  entries: RawDiffEntry[];
  violations: ScopeViolation[];
  inScopeEntries: InScopeEntry[];
}

export interface RestoreInScopeResult {
  restored: boolean;
  restoredPaths: string[];
  error?: string;
}

export interface CreateCandidateCommitOptions {
  runId: string;
  taskId: string;
  workerHeadSha: string;
  expectedIntegrationSha: string;
  ownedPaths: readonly string[];
  protectedPaths: readonly string[];
  config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">;
  baseCommit?: string;
}

export type CreateCandidateCommitResult =
  | {
      status: "ok";
      candidateCommitSha: string;
      diffText: string;
    }
  | {
      status: "conflict";
      summary: string;
      conflictingPaths: string[];
    }
  | {
      status: "empty";
      summary: string;
    }
  | {
      status: "scope_violation";
      violations: ScopeViolation[];
      summary: string;
    };

export interface VerifyCommandResult {
  command: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  aborted: boolean;
}

export interface RunVerifyCommandsOptions {
  signal?: AbortSignal;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunVerifyCommandsResult {
  ok: boolean;
  results: VerifyCommandResult[];
  failedCommand?: VerifyCommandResult;
  dirtyPaths: string[];
}

export interface AdvanceCasResult {
  ok: boolean;
  error?: string;
}

export interface AdvanceCleanWorktreeResult {
  advanced: boolean;
  headSha: string;
}

export interface DiffStatAndPatchResult {
  stat: string;
  patch: string;
  truncated: boolean;
}

export type ApplyIntegrationStrategy =
  | "ff"
  | "merge"
  | "cherry-pick"
  | "branch";

export type ApplyIntegrationMode = "auto" | ApplyIntegrationStrategy;

export interface ApplyIntegrationResult {
  ok: boolean;
  mode: ApplyIntegrationMode;
  strategyUsed?: ApplyIntegrationStrategy;
  fallbackReason?: string;
  headSha?: string;
  preApplyHeadSha?: string;
  appliedHeadSha?: string;
  targetBranch?: string;
  branchName?: string;
  error?: string;
}

export interface PorcelainEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  origPath?: string;
}
