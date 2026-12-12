import { createHash, randomBytes } from "node:crypto";
import { isPlainObject } from "./io.ts";
import type {
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  ToolBudget,
  TroopRole,
  WorkerExecutionMode,
  WorktreeNodeModulesMode,
} from "./types.ts";

export const VALID_ROLES = Object.freeze([
  "troop-scout",
  "troop-worker",
  "troop-verifier",
] as const satisfies readonly TroopRole[]);

export const VALID_PROPOSAL_POLICIES = Object.freeze([
  "human_gate",
  "auto_admit",
] as const satisfies readonly ProposalPolicy[]);

export const VALID_WORKER_MODES = Object.freeze([
  "delegation",
  "rpc_detached",
] as const satisfies readonly WorkerExecutionMode[]);

export const VALID_NODE_MODULES_MODES = Object.freeze([
  "auto",
  "setup_command",
  "cow_clone",
  "symlink",
] as const satisfies readonly WorktreeNodeModulesMode[]);

/** Maximum timeoutMs accepted by both pi-subagents delegation and RPC spawn paths (INT32_MAX, ~24.85 days). */
export const MAX_SUBAGENT_TIMEOUT_MS = 2_147_483_647;

export const DEFAULT_PROTECTED_PATHS: readonly string[] = Object.freeze([
  ".pi/**",
  ".git/**",
  ".github/**",
  ".githooks/**",
  ".husky/**",
  ".gitignore",
  ".gitmodules",
  ".gitattributes",
]);

export const DEFAULT_RUN_CONFIG: Readonly<RunConfig> = Object.freeze({
  maxConcurrency: 4,
  maxQueuedForMerge: 4,
  maxRetriesPerTask: 2,
  maxInterruptionsPerTask: 3,
  maxVerifierRetries: 1,
  stallTimeoutMs: 300_000,
  perMergeVerifyCommands: Object.freeze([]) as unknown as string[],
  finalVerifyCommands: Object.freeze([]) as unknown as string[],
  worktreeNodeModulesMode: "auto",
  requireFreshVerifier: true,
  autoApply: true,
  scopePolicy: "strict",
  protectedPaths: DEFAULT_PROTECTED_PATHS as unknown as string[],
  proposalPolicy: "human_gate",
  maxProposedTasksPerRun: 8,
  maxProposalDepth: 2,
  onTaskFailure: "continue_independent",
  workerExecutionMode: "delegation",
});

export const VALID_ID_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export function assertValidId(id: string, label = "id"): void {
  if (typeof id !== "string" || !VALID_ID_REGEX.test(id)) {
    throw new Error(
      `Invalid ${label} "${String(id)}": must match ${VALID_ID_REGEX.source}`,
    );
  }
}

export function generateRunId(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = [
    now.getUTCFullYear(),
    pad(now.getUTCMonth() + 1),
    pad(now.getUTCDate()),
    "-",
    pad(now.getUTCHours()),
    pad(now.getUTCMinutes()),
    pad(now.getUTCSeconds()),
  ].join("");
  const suffix = randomBytes(3).toString("hex");
  return `${stamp}-${suffix}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function validateToolBudget(
  value: unknown,
  field: string,
  prefix = "",
): ToolBudget {
  if (!isPlainObject(value)) {
    throw new Error(
      `${prefix}Invalid "${field}": expected an object with positive integer "hard" and optional "soft"`,
    );
  }
  for (const key of Object.keys(value)) {
    if (key !== "soft" && key !== "hard") {
      throw new Error(
        `${prefix}Unknown field "${key}" in "${field}" (expected "soft" or "hard")`,
      );
    }
  }
  const hard = value.hard;
  if (typeof hard !== "number" || !Number.isSafeInteger(hard) || hard < 1) {
    throw new Error(
      `${prefix}Invalid "${field}.hard": expected a positive integer`,
    );
  }
  if (value.soft !== undefined) {
    const soft = value.soft;
    if (typeof soft !== "number" || !Number.isSafeInteger(soft) || soft < 1) {
      throw new Error(
        `${prefix}Invalid "${field}.soft": expected a positive integer`,
      );
    }
    if (soft > hard) {
      throw new Error(
        `${prefix}Invalid "${field}": "soft" (${soft}) must be <= "hard" (${hard})`,
      );
    }
    return { soft, hard };
  }
  return { hard };
}

export function formatToolBudget(budget: ToolBudget): string {
  return budget.soft !== undefined
    ? `${budget.soft}/${budget.hard}`
    : String(budget.hard);
}

function cloneRoleModels(
  roleModels: Partial<Record<TroopRole, RoleModelOverride>> | undefined,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!roleModels) return undefined;
  const result: Partial<Record<TroopRole, RoleModelOverride>> = {};
  for (const role of VALID_ROLES) {
    const override = roleModels[role];
    if (override) {
      result[role] = { ...override };
    }
  }
  return result;
}

export function resolveRunConfig(partial?: Partial<RunConfig>): RunConfig {
  const maxConcurrency =
    partial?.maxConcurrency ?? DEFAULT_RUN_CONFIG.maxConcurrency;
  const maxQueuedForMerge = partial?.maxQueuedForMerge ?? maxConcurrency;

  const proposalPolicy: ProposalPolicy =
    partial?.proposalPolicy ?? DEFAULT_RUN_CONFIG.proposalPolicy;
  if (proposalPolicy !== "human_gate" && proposalPolicy !== "auto_admit") {
    throw new Error(
      `Invalid proposalPolicy "${String(proposalPolicy)}": expected "human_gate" or "auto_admit"`,
    );
  }

  const maxProposedTasksPerRun =
    partial?.maxProposedTasksPerRun ??
    DEFAULT_RUN_CONFIG.maxProposedTasksPerRun;
  if (
    typeof maxProposedTasksPerRun !== "number" ||
    !Number.isInteger(maxProposedTasksPerRun) ||
    maxProposedTasksPerRun < 0
  ) {
    throw new Error(
      `Invalid maxProposedTasksPerRun "${String(maxProposedTasksPerRun)}": expected a non-negative integer`,
    );
  }

  const maxProposalDepth =
    partial?.maxProposalDepth ?? DEFAULT_RUN_CONFIG.maxProposalDepth;
  if (
    typeof maxProposalDepth !== "number" ||
    !Number.isInteger(maxProposalDepth) ||
    maxProposalDepth < 0
  ) {
    throw new Error(
      `Invalid maxProposalDepth "${String(maxProposalDepth)}": expected a non-negative integer`,
    );
  }

  const workerExecutionMode: WorkerExecutionMode =
    partial?.workerExecutionMode ?? DEFAULT_RUN_CONFIG.workerExecutionMode;
  if (
    workerExecutionMode !== "delegation" &&
    workerExecutionMode !== "rpc_detached"
  ) {
    throw new Error(
      `Invalid workerExecutionMode "${String(workerExecutionMode)}": expected "delegation" or "rpc_detached"`,
    );
  }

  const config: RunConfig = {
    maxConcurrency,
    maxQueuedForMerge,
    maxRetriesPerTask:
      partial?.maxRetriesPerTask ?? DEFAULT_RUN_CONFIG.maxRetriesPerTask,
    maxInterruptionsPerTask:
      partial?.maxInterruptionsPerTask ??
      DEFAULT_RUN_CONFIG.maxInterruptionsPerTask,
    maxVerifierRetries:
      partial?.maxVerifierRetries ?? DEFAULT_RUN_CONFIG.maxVerifierRetries,
    stallTimeoutMs:
      partial?.stallTimeoutMs ?? DEFAULT_RUN_CONFIG.stallTimeoutMs,
    perMergeVerifyCommands: [
      ...(partial?.perMergeVerifyCommands ??
        DEFAULT_RUN_CONFIG.perMergeVerifyCommands),
    ],
    finalVerifyCommands: [
      ...(partial?.finalVerifyCommands ??
        DEFAULT_RUN_CONFIG.finalVerifyCommands),
    ],
    worktreeNodeModulesMode:
      partial?.worktreeNodeModulesMode ??
      DEFAULT_RUN_CONFIG.worktreeNodeModulesMode,
    requireFreshVerifier:
      partial?.requireFreshVerifier ?? DEFAULT_RUN_CONFIG.requireFreshVerifier,
    autoApply: partial?.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
    scopePolicy: "strict",
    protectedPaths: [
      ...(partial?.protectedPaths ?? DEFAULT_PROTECTED_PATHS),
    ],
    proposalPolicy,
    maxProposedTasksPerRun,
    maxProposalDepth,
    onTaskFailure: partial?.onTaskFailure ?? DEFAULT_RUN_CONFIG.onTaskFailure,
    workerExecutionMode,
  };

  if (
    partial?.scoutToolBudget !== undefined &&
    partial.scoutToolBudget !== null
  ) {
    config.scoutToolBudget = validateToolBudget(
      partial.scoutToolBudget,
      "scoutToolBudget",
    );
  }
  if (
    partial?.verifierToolBudget !== undefined &&
    partial.verifierToolBudget !== null
  ) {
    config.verifierToolBudget = validateToolBudget(
      partial.verifierToolBudget,
      "verifierToolBudget",
    );
  }
  if (
    partial?.maxTotalSpawns !== undefined &&
    partial.maxTotalSpawns !== null
  ) {
    if (
      typeof partial.maxTotalSpawns !== "number" ||
      !Number.isSafeInteger(partial.maxTotalSpawns) ||
      partial.maxTotalSpawns < 1
    ) {
      throw new Error(
        `Invalid maxTotalSpawns "${String(partial.maxTotalSpawns)}": expected a positive integer`,
      );
    }
    config.maxTotalSpawns = partial.maxTotalSpawns;
  }
  if (
    partial?.subagentTimeoutMs !== undefined &&
    partial.subagentTimeoutMs !== null
  ) {
    if (
      typeof partial.subagentTimeoutMs !== "number" ||
      !Number.isSafeInteger(partial.subagentTimeoutMs) ||
      partial.subagentTimeoutMs < 1 ||
      partial.subagentTimeoutMs > MAX_SUBAGENT_TIMEOUT_MS
    ) {
      throw new Error(
        `Invalid subagentTimeoutMs "${String(partial.subagentTimeoutMs)}": expected an integer between 1 and ${MAX_SUBAGENT_TIMEOUT_MS}`,
      );
    }
    config.subagentTimeoutMs = partial.subagentTimeoutMs;
  }
  if (
    partial?.maxBudgetUsd !== undefined &&
    partial.maxBudgetUsd !== null
  ) {
    if (
      typeof partial.maxBudgetUsd !== "number" ||
      !Number.isFinite(partial.maxBudgetUsd) ||
      partial.maxBudgetUsd <= 0
    ) {
      throw new Error(
        `Invalid maxBudgetUsd "${String(partial.maxBudgetUsd)}": expected a positive number`,
      );
    }
    config.maxBudgetUsd = partial.maxBudgetUsd;
  }
  if (partial?.worktreeSetupCommand !== undefined) {
    config.worktreeSetupCommand = partial.worktreeSetupCommand;
  }
  if (partial?.preserveVerifyCachePaths !== undefined) {
    config.preserveVerifyCachePaths = [...partial.preserveVerifyCachePaths];
  }
  const roleModels = cloneRoleModels(partial?.roleModels);
  if (roleModels !== undefined) {
    config.roleModels = roleModels;
  }

  return config;
}

export interface ResolveWorkerExecutionModeOptions {
  explicitMode?: WorkerExecutionMode;
  rpcCapabilities?: {
    asyncSpawn?: boolean;
    suppressNotify?: boolean;
    [key: string]: unknown;
  };
  supportsSuppressNotify?: boolean;
}

/**
 * Resolves the preferred worker execution mode.
 * Explicit overrides always win (preserving existing configs & tests).
 * When omitted, auto-prefers `rpc_detached` if `pi-subagents` advertises
 * `suppressNotify` capability alongside async spawn support.
 */
export function resolvePreferredWorkerExecutionMode(
  opts?: ResolveWorkerExecutionModeOptions,
): WorkerExecutionMode {
  if (opts?.explicitMode !== undefined) {
    if (
      opts.explicitMode !== "delegation" &&
      opts.explicitMode !== "rpc_detached"
    ) {
      throw new Error(
        `Invalid workerExecutionMode "${String(opts.explicitMode)}": expected "delegation" or "rpc_detached"`,
      );
    }
    return opts.explicitMode;
  }
  if (
    opts?.supportsSuppressNotify === true ||
    (opts?.rpcCapabilities?.suppressNotify === true &&
      opts.rpcCapabilities.asyncSpawn !== false)
  ) {
    return "rpc_detached";
  }
  return DEFAULT_RUN_CONFIG.workerExecutionMode;
}
