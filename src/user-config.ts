import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RUN_CONFIG,
  resolveRunConfig,
  sha256,
} from "./config.ts";
import type {
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  TroopRole,
  WorkerExecutionMode,
  WorktreeNodeModulesMode,
} from "./types.ts";

export const VALID_THINKING_LEVELS = Object.freeze([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);

export type ThinkingLevelValue = (typeof VALID_THINKING_LEVELS)[number];

const VALID_THINKING_SET = new Set<string>(VALID_THINKING_LEVELS);

const VALID_ROLES = Object.freeze([
  "troop-scout",
  "troop-worker",
  "troop-verifier",
] as const);

const VALID_PROPOSAL_POLICIES = new Set<ProposalPolicy>([
  "human_gate",
  "auto_admit",
]);

const VALID_WORKER_MODES = new Set<WorkerExecutionMode>([
  "delegation",
  "rpc_detached",
]);

const VALID_NODE_MODULES_MODES = new Set<WorktreeNodeModulesMode>([
  "auto",
  "setup_command",
  "cow_clone",
  "symlink",
]);

export const CONFIGURABLE_KEYS = Object.freeze([
  "scout.model",
  "scout.thinking",
  "worker.model",
  "worker.thinking",
  "verifier.model",
  "verifier.thinking",
  "workerExecutionMode",
  "proposalPolicy",
  "maxConcurrency",
  "maxBudgetUsd",
  "maxTotalSpawns",
  "requireFreshVerifier",
  "autoApply",
  "stallTimeoutMs",
  "maxProposedTasksPerRun",
  "maxProposalDepth",
  "worktreeNodeModulesMode",
  "worktreeSetupCommand",
  "perMergeVerifyCommands",
  "finalVerifyCommands",
  "protectedPaths",
  "preserveVerifyCachePaths",
] as const);

export type ConfigurableKey = (typeof CONFIGURABLE_KEYS)[number];

const CONFIGURABLE_KEY_SET = new Set<string>(CONFIGURABLE_KEYS);

const ROLE_KEY_MAP: Readonly<
  Record<
    "scout" | "worker" | "verifier",
    TroopRole
  >
> = Object.freeze({
  scout: "troop-scout",
  worker: "troop-worker",
  verifier: "troop-verifier",
});

export interface PersistedTroopConfig {
  roleModels?: Partial<Record<TroopRole, RoleModelOverride>>;
  workerExecutionMode?: WorkerExecutionMode;
  proposalPolicy?: ProposalPolicy;
  maxConcurrency?: number;
  maxBudgetUsd?: number;
  maxTotalSpawns?: number;
  requireFreshVerifier?: boolean;
  autoApply?: boolean;
  stallTimeoutMs?: number;
  maxProposedTasksPerRun?: number;
  maxProposalDepth?: number;
  worktreeNodeModulesMode?: WorktreeNodeModulesMode;
  preserveVerifyCachePaths?: string[];
  protectedPaths?: string[];
  worktreeSetupCommand?: string;
  perMergeVerifyCommands?: string[];
  finalVerifyCommands?: string[];
  /** Global-only map of normalized repoRoot -> sha256 fingerprint of trusted project shell commands. */
  trustedProjectCommands?: Record<string, string>;
}

const KNOWN_PERSISTED_KEYS = new Set<string>([
  "$schema",
  "roleModels",
  "workerExecutionMode",
  "proposalPolicy",
  "maxConcurrency",
  "maxBudgetUsd",
  "maxTotalSpawns",
  "requireFreshVerifier",
  "autoApply",
  "stallTimeoutMs",
  "maxProposedTasksPerRun",
  "maxProposalDepth",
  "worktreeNodeModulesMode",
  "preserveVerifyCachePaths",
  "protectedPaths",
  "worktreeSetupCommand",
  "perMergeVerifyCommands",
  "finalVerifyCommands",
  "trustedProjectCommands",
]);

export interface UserConfigOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export type ConfigSource = "default" | "global" | "project";

export interface UntrustedProjectShellCommands {
  repoRoot: string;
  projectConfigPath: string;
  fingerprint: string;
  worktreeSetupCommand?: string;
  perMergeVerifyCommands?: string[];
  finalVerifyCommands?: string[];
}

export interface EffectiveConfigResult {
  config: RunConfig;
  overrides: Partial<RunConfig>;
  globalConfigPath: string;
  globalConfigExists: boolean;
  projectConfigPath?: string;
  projectConfigExists: boolean;
  globalConfig: PersistedTroopConfig;
  projectConfig: PersistedTroopConfig;
  sources: Record<ConfigurableKey, ConfigSource>;
  untrustedProjectShellCommands?: UntrustedProjectShellCommands;
}

export interface ParsedModelThinkingSpec {
  model?: string;
  thinking?: ThinkingLevelValue;
  clear?: boolean;
}

export function resolveGlobalConfigPath(opts?: UserConfigOptions): string {
  const env = opts?.env ?? process.env;
  const override = env.PI_TROOP_GLOBAL_CONFIG?.trim();
  if (override) {
    return path.resolve(override);
  }
  const home = opts?.homeDir ?? os.homedir();
  return path.join(home, ".pi", "agent", "troop.json");
}

export function resolveProjectConfigPath(repoRoot: string): string {
  return path.join(repoRoot, ".pi", "troop.json");
}

function normalizeRepoRootKey(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dedupeStrings(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function mergeAdditiveProtectedPaths(
  ...lists: ReadonlyArray<readonly string[] | undefined>
): string[] {
  const combined: string[] = [...DEFAULT_PROTECTED_PATHS];
  for (const list of lists) {
    if (!list) continue;
    for (const p of list) {
      const trimmed = p.trim();
      if (trimmed.length > 0) {
        combined.push(trimmed);
      }
    }
  }
  return dedupeStrings(combined);
}

function clonePersistedConfig(cfg: PersistedTroopConfig): PersistedTroopConfig {
  const out: PersistedTroopConfig = {};
  if (cfg.roleModels) {
    const rm: Partial<Record<TroopRole, RoleModelOverride>> = {};
    for (const role of VALID_ROLES) {
      const entry = cfg.roleModels[role];
      if (entry && (entry.model !== undefined || entry.thinking !== undefined)) {
        const cloned: RoleModelOverride = {};
        if (entry.model !== undefined) cloned.model = entry.model;
        if (entry.thinking !== undefined) cloned.thinking = entry.thinking;
        rm[role] = cloned;
      }
    }
    if (Object.keys(rm).length > 0) {
      out.roleModels = rm;
    }
  }
  if (cfg.workerExecutionMode !== undefined) {
    out.workerExecutionMode = cfg.workerExecutionMode;
  }
  if (cfg.proposalPolicy !== undefined) {
    out.proposalPolicy = cfg.proposalPolicy;
  }
  if (cfg.maxConcurrency !== undefined) {
    out.maxConcurrency = cfg.maxConcurrency;
  }
  if (cfg.maxBudgetUsd !== undefined) {
    out.maxBudgetUsd = cfg.maxBudgetUsd;
  }
  if (cfg.maxTotalSpawns !== undefined) {
    out.maxTotalSpawns = cfg.maxTotalSpawns;
  }
  if (cfg.requireFreshVerifier !== undefined) {
    out.requireFreshVerifier = cfg.requireFreshVerifier;
  }
  if (cfg.autoApply !== undefined) {
    out.autoApply = cfg.autoApply;
  }
  if (cfg.stallTimeoutMs !== undefined) {
    out.stallTimeoutMs = cfg.stallTimeoutMs;
  }
  if (cfg.maxProposedTasksPerRun !== undefined) {
    out.maxProposedTasksPerRun = cfg.maxProposedTasksPerRun;
  }
  if (cfg.maxProposalDepth !== undefined) {
    out.maxProposalDepth = cfg.maxProposalDepth;
  }
  if (cfg.worktreeNodeModulesMode !== undefined) {
    out.worktreeNodeModulesMode = cfg.worktreeNodeModulesMode;
  }
  if (cfg.preserveVerifyCachePaths !== undefined) {
    out.preserveVerifyCachePaths = [...cfg.preserveVerifyCachePaths];
  }
  if (cfg.protectedPaths !== undefined) {
    out.protectedPaths = [...cfg.protectedPaths];
  }
  if (cfg.worktreeSetupCommand !== undefined) {
    out.worktreeSetupCommand = cfg.worktreeSetupCommand;
  }
  if (cfg.perMergeVerifyCommands !== undefined) {
    out.perMergeVerifyCommands = [...cfg.perMergeVerifyCommands];
  }
  if (cfg.finalVerifyCommands !== undefined) {
    out.finalVerifyCommands = [...cfg.finalVerifyCommands];
  }
  if (cfg.trustedProjectCommands !== undefined) {
    const entries = Object.entries(cfg.trustedProjectCommands);
    if (entries.length > 0) {
      out.trustedProjectCommands = Object.fromEntries(entries);
    }
  }
  return out;
}

function validateStringArray(
  value: unknown,
  field: string,
  opts?: { allowEmpty?: boolean },
): string[] {
  if (!Array.isArray(value)) {
    throw new Error(`Invalid "${field}": expected an array of strings`);
  }
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.trim().length === 0) {
      throw new Error(
        `Invalid "${field}": every element must be a non-empty string`,
      );
    }
    out.push(item.trim());
  }
  if (!opts?.allowEmpty && out.length === 0) {
    return out;
  }
  return out;
}

export function validatePersistedConfig(
  raw: unknown,
  opts?: { scope?: "global" | "project"; sourceLabel?: string },
): PersistedTroopConfig {
  const scope = opts?.scope ?? "global";
  const prefix = opts?.sourceLabel ? `${opts.sourceLabel}: ` : "";

  if (!isPlainObject(raw)) {
    throw new Error(`${prefix}Config must be a JSON object`);
  }

  for (const key of Object.keys(raw)) {
    if (!KNOWN_PERSISTED_KEYS.has(key)) {
      throw new Error(
        `${prefix}Unknown config key "${key}". Allowed keys: ${Array.from(KNOWN_PERSISTED_KEYS)
          .filter((k) => k !== "$schema")
          .join(", ")}`,
      );
    }
  }

  const out: PersistedTroopConfig = {};

  if (raw.roleModels !== undefined) {
    if (!isPlainObject(raw.roleModels)) {
      throw new Error(`${prefix}Invalid "roleModels": expected an object`);
    }
    const rm: Partial<Record<TroopRole, RoleModelOverride>> = {};
    for (const [roleKey, roleVal] of Object.entries(raw.roleModels)) {
      if (!(VALID_ROLES as readonly string[]).includes(roleKey)) {
        throw new Error(
          `${prefix}Invalid role "${roleKey}" in "roleModels". Expected one of: ${VALID_ROLES.join(", ")}`,
        );
      }
      if (!isPlainObject(roleVal)) {
        throw new Error(
          `${prefix}Invalid "roleModels.${roleKey}": expected an object with optional "model" and "thinking"`,
        );
      }
      for (const field of Object.keys(roleVal)) {
        if (field !== "model" && field !== "thinking") {
          throw new Error(
            `${prefix}Unknown field "${field}" in "roleModels.${roleKey}" (expected "model" or "thinking")`,
          );
        }
      }
      const entry: RoleModelOverride = {};
      if (roleVal.model !== undefined) {
        if (typeof roleVal.model !== "string" || roleVal.model.trim().length === 0) {
          throw new Error(
            `${prefix}Invalid "roleModels.${roleKey}.model": expected a non-empty string`,
          );
        }
        entry.model = roleVal.model.trim();
      }
      if (roleVal.thinking !== undefined) {
        if (typeof roleVal.thinking !== "string") {
          throw new Error(
            `${prefix}Invalid "roleModels.${roleKey}.thinking": expected one of ${VALID_THINKING_LEVELS.join(", ")}`,
          );
        }
        const normThinking = roleVal.thinking.trim().toLowerCase();
        if (!VALID_THINKING_SET.has(normThinking)) {
          throw new Error(
            `${prefix}Invalid "roleModels.${roleKey}.thinking" "${roleVal.thinking}": expected one of ${VALID_THINKING_LEVELS.join(", ")}`,
          );
        }
        entry.thinking = normThinking;
      }
      if (entry.model !== undefined || entry.thinking !== undefined) {
        rm[roleKey as TroopRole] = entry;
      }
    }
    if (Object.keys(rm).length > 0) {
      out.roleModels = rm;
    }
  }

  if (raw.workerExecutionMode !== undefined) {
    if (
      typeof raw.workerExecutionMode !== "string" ||
      !VALID_WORKER_MODES.has(raw.workerExecutionMode as WorkerExecutionMode)
    ) {
      throw new Error(
        `${prefix}Invalid "workerExecutionMode": expected "delegation" or "rpc_detached"`,
      );
    }
    out.workerExecutionMode = raw.workerExecutionMode as WorkerExecutionMode;
  }

  if (raw.proposalPolicy !== undefined) {
    if (
      typeof raw.proposalPolicy !== "string" ||
      !VALID_PROPOSAL_POLICIES.has(raw.proposalPolicy as ProposalPolicy)
    ) {
      throw new Error(
        `${prefix}Invalid "proposalPolicy": expected "human_gate" or "auto_admit"`,
      );
    }
    out.proposalPolicy = raw.proposalPolicy as ProposalPolicy;
  }

  if (raw.maxConcurrency !== undefined) {
    if (
      typeof raw.maxConcurrency !== "number" ||
      !Number.isSafeInteger(raw.maxConcurrency) ||
      raw.maxConcurrency < 1
    ) {
      throw new Error(
        `${prefix}Invalid "maxConcurrency": expected a positive integer`,
      );
    }
    out.maxConcurrency = raw.maxConcurrency;
  }

  if (raw.maxBudgetUsd !== undefined) {
    if (
      typeof raw.maxBudgetUsd !== "number" ||
      !Number.isFinite(raw.maxBudgetUsd) ||
      raw.maxBudgetUsd <= 0
    ) {
      throw new Error(
        `${prefix}Invalid "maxBudgetUsd": expected a positive number`,
      );
    }
    out.maxBudgetUsd = raw.maxBudgetUsd;
  }

  if (raw.maxTotalSpawns !== undefined) {
    if (
      typeof raw.maxTotalSpawns !== "number" ||
      !Number.isSafeInteger(raw.maxTotalSpawns) ||
      raw.maxTotalSpawns < 1
    ) {
      throw new Error(
        `${prefix}Invalid "maxTotalSpawns": expected a positive integer`,
      );
    }
    out.maxTotalSpawns = raw.maxTotalSpawns;
  }

  if (raw.requireFreshVerifier !== undefined) {
    if (typeof raw.requireFreshVerifier !== "boolean") {
      throw new Error(
        `${prefix}Invalid "requireFreshVerifier": expected a boolean`,
      );
    }
    out.requireFreshVerifier = raw.requireFreshVerifier;
  }

  if (raw.autoApply !== undefined) {
    if (typeof raw.autoApply !== "boolean") {
      throw new Error(
        `${prefix}Invalid "autoApply": expected a boolean`,
      );
    }
    out.autoApply = raw.autoApply;
  }

  if (raw.stallTimeoutMs !== undefined) {
    if (
      typeof raw.stallTimeoutMs !== "number" ||
      !Number.isSafeInteger(raw.stallTimeoutMs) ||
      raw.stallTimeoutMs < 1
    ) {
      throw new Error(
        `${prefix}Invalid "stallTimeoutMs": expected a positive integer`,
      );
    }
    out.stallTimeoutMs = raw.stallTimeoutMs;
  }

  if (raw.maxProposedTasksPerRun !== undefined) {
    if (
      typeof raw.maxProposedTasksPerRun !== "number" ||
      !Number.isSafeInteger(raw.maxProposedTasksPerRun) ||
      raw.maxProposedTasksPerRun < 0
    ) {
      throw new Error(
        `${prefix}Invalid "maxProposedTasksPerRun": expected a non-negative integer`,
      );
    }
    out.maxProposedTasksPerRun = raw.maxProposedTasksPerRun;
  }

  if (raw.maxProposalDepth !== undefined) {
    if (
      typeof raw.maxProposalDepth !== "number" ||
      !Number.isSafeInteger(raw.maxProposalDepth) ||
      raw.maxProposalDepth < 0
    ) {
      throw new Error(
        `${prefix}Invalid "maxProposalDepth": expected a non-negative integer`,
      );
    }
    out.maxProposalDepth = raw.maxProposalDepth;
  }

  if (raw.worktreeNodeModulesMode !== undefined) {
    if (
      typeof raw.worktreeNodeModulesMode !== "string" ||
      !VALID_NODE_MODULES_MODES.has(
        raw.worktreeNodeModulesMode as WorktreeNodeModulesMode,
      )
    ) {
      throw new Error(
        `${prefix}Invalid "worktreeNodeModulesMode": expected one of auto, setup_command, cow_clone, symlink`,
      );
    }
    out.worktreeNodeModulesMode =
      raw.worktreeNodeModulesMode as WorktreeNodeModulesMode;
  }

  if (raw.preserveVerifyCachePaths !== undefined) {
    try {
      out.preserveVerifyCachePaths = dedupeStrings(
        validateStringArray(
          raw.preserveVerifyCachePaths,
          "preserveVerifyCachePaths",
          { allowEmpty: true },
        ),
      );
    } catch (err) {
      throw new Error(
        `${prefix}${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (raw.protectedPaths !== undefined) {
    try {
      out.protectedPaths = dedupeStrings(
        validateStringArray(raw.protectedPaths, "protectedPaths", {
          allowEmpty: true,
        }),
      );
    } catch (err) {
      throw new Error(
        `${prefix}${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (raw.worktreeSetupCommand !== undefined) {
    if (
      typeof raw.worktreeSetupCommand !== "string" ||
      raw.worktreeSetupCommand.trim().length === 0
    ) {
      throw new Error(
        `${prefix}Invalid "worktreeSetupCommand": expected a non-empty string`,
      );
    }
    out.worktreeSetupCommand = raw.worktreeSetupCommand.trim();
  }

  if (raw.perMergeVerifyCommands !== undefined) {
    try {
      out.perMergeVerifyCommands = validateStringArray(
        raw.perMergeVerifyCommands,
        "perMergeVerifyCommands",
        { allowEmpty: true },
      );
    } catch (err) {
      throw new Error(
        `${prefix}${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (raw.finalVerifyCommands !== undefined) {
    try {
      out.finalVerifyCommands = validateStringArray(
        raw.finalVerifyCommands,
        "finalVerifyCommands",
        { allowEmpty: true },
      );
    } catch (err) {
      throw new Error(
        `${prefix}${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  // trustedProjectCommands is global-only; silently ignored if present in project configs
  // so an untrusted repository can never self-trust its own shell commands.
  if (scope === "global" && raw.trustedProjectCommands !== undefined) {
    if (!isPlainObject(raw.trustedProjectCommands)) {
      throw new Error(
        `${prefix}Invalid "trustedProjectCommands": expected a map of repoRoot -> sha256 string`,
      );
    }
    const trusted: Record<string, string> = {};
    for (const [repoKey, fp] of Object.entries(raw.trustedProjectCommands)) {
      if (typeof fp !== "string" || fp.trim().length === 0) {
        throw new Error(
          `${prefix}Invalid "trustedProjectCommands.${repoKey}": expected a non-empty fingerprint string`,
        );
      }
      trusted[repoKey] = fp.trim();
    }
    if (Object.keys(trusted).length > 0) {
      out.trustedProjectCommands = trusted;
    }
  }

  return out;
}

function readConfigFile(
  filePath: string,
  scope: "global" | "project",
): { exists: boolean; config: PersistedTroopConfig } {
  if (!fs.existsSync(filePath)) {
    return { exists: false, config: {} };
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read ${scope} config (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Malformed JSON in ${scope} config (${filePath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const validated = validatePersistedConfig(parsed, {
    scope,
    sourceLabel: `${scope} config (${filePath})`,
  });
  return { exists: true, config: validated };
}

function writeConfigFileAtomic(
  filePath: string,
  cfg: PersistedTroopConfig,
  scope: "global" | "project",
): string {
  const validated = validatePersistedConfig(cfg, {
    scope,
    sourceLabel: `${scope} config (${filePath})`,
  });
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, serialized, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp file cleanup failure.
    }
    throw err;
  }
  return filePath;
}

export function loadGlobalConfig(opts?: UserConfigOptions): PersistedTroopConfig {
  const filePath = resolveGlobalConfigPath(opts);
  return readConfigFile(filePath, "global").config;
}

export function saveGlobalConfig(
  cfg: PersistedTroopConfig,
  opts?: UserConfigOptions,
): string {
  const filePath = resolveGlobalConfigPath(opts);
  return writeConfigFileAtomic(filePath, cfg, "global");
}

export function loadProjectConfig(repoRoot: string): PersistedTroopConfig {
  const filePath = resolveProjectConfigPath(repoRoot);
  return readConfigFile(filePath, "project").config;
}

export function saveProjectConfig(
  repoRoot: string,
  cfg: PersistedTroopConfig,
): string {
  const filePath = resolveProjectConfigPath(repoRoot);
  const sanitized = clonePersistedConfig(cfg);
  delete sanitized.trustedProjectCommands;
  return writeConfigFileAtomic(filePath, sanitized, "project");
}

export function computeProjectCommandsFingerprint(
  cfg: Pick<
    PersistedTroopConfig,
    "worktreeSetupCommand" | "perMergeVerifyCommands" | "finalVerifyCommands"
  >,
): string | undefined {
  const setup = cfg.worktreeSetupCommand?.trim() || undefined;
  const perMerge =
    cfg.perMergeVerifyCommands && cfg.perMergeVerifyCommands.length > 0
      ? cfg.perMergeVerifyCommands.map((c) => c.trim()).filter((c) => c.length > 0)
      : [];
  const finalVerify =
    cfg.finalVerifyCommands && cfg.finalVerifyCommands.length > 0
      ? cfg.finalVerifyCommands.map((c) => c.trim()).filter((c) => c.length > 0)
      : [];

  if (!setup && perMerge.length === 0 && finalVerify.length === 0) {
    return undefined;
  }

  return sha256(
    JSON.stringify({
      worktreeSetupCommand: setup ?? null,
      perMergeVerifyCommands: perMerge,
      finalVerifyCommands: finalVerify,
    }),
  );
}

export function isProjectCommandsTrusted(
  globalCfg: PersistedTroopConfig,
  repoRoot: string,
  fingerprint: string | undefined,
): boolean {
  if (!fingerprint) return false;
  const map = globalCfg.trustedProjectCommands;
  if (!map) return false;
  const normalized = normalizeRepoRootKey(repoRoot);
  const resolved = path.resolve(repoRoot);
  return (
    map[normalized] === fingerprint ||
    map[resolved] === fingerprint ||
    map[repoRoot] === fingerprint
  );
}

export function trustProjectCommands(
  repoRoot: string,
  fingerprint: string,
  opts?: UserConfigOptions,
): PersistedTroopConfig {
  if (!fingerprint || !fingerprint.trim()) {
    throw new Error("Project command fingerprint must be a non-empty string");
  }
  const current = loadGlobalConfig(opts);
  const next = clonePersistedConfig(current);
  const normalized = normalizeRepoRootKey(repoRoot);
  next.trustedProjectCommands = {
    ...(next.trustedProjectCommands ?? {}),
    [normalized]: fingerprint.trim(),
  };
  saveGlobalConfig(next, opts);
  return next;
}

function deepMergeRoleModels(
  base: Partial<Record<TroopRole, RoleModelOverride>> | undefined,
  override: Partial<Record<TroopRole, RoleModelOverride>> | undefined,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!base && !override) return undefined;
  const merged: Partial<Record<TroopRole, RoleModelOverride>> = {};

  for (const role of VALID_ROLES) {
    const b = base?.[role];
    const o = override?.[role];
    if (!b && !o) continue;

    const nextRole: RoleModelOverride = {};
    if (b?.model !== undefined) nextRole.model = b.model;
    if (b?.thinking !== undefined) nextRole.thinking = b.thinking;

    if (o) {
      if ("model" in o) {
        if (o.model === undefined) {
          delete nextRole.model;
        } else {
          nextRole.model = o.model;
        }
      }
      if ("thinking" in o) {
        if (o.thinking === undefined) {
          delete nextRole.thinking;
        } else {
          nextRole.thinking = o.thinking;
        }
      }
    }

    if (nextRole.model !== undefined || nextRole.thinking !== undefined) {
      merged[role] = nextRole;
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function mergeConfigOverrides(
  base: Partial<RunConfig>,
  cliOverrides?: Partial<RunConfig>,
): Partial<RunConfig> {
  const merged: Partial<RunConfig> = { ...base };

  if (base.preserveVerifyCachePaths !== undefined) {
    merged.preserveVerifyCachePaths = [...base.preserveVerifyCachePaths];
  }
  if (base.perMergeVerifyCommands !== undefined) {
    merged.perMergeVerifyCommands = [...base.perMergeVerifyCommands];
  }
  if (base.finalVerifyCommands !== undefined) {
    merged.finalVerifyCommands = [...base.finalVerifyCommands];
  }
  if (base.protectedPaths !== undefined) {
    merged.protectedPaths = mergeAdditiveProtectedPaths(base.protectedPaths);
  }
  const baseRoles = deepMergeRoleModels(undefined, base.roleModels);
  if (baseRoles !== undefined) {
    merged.roleModels = baseRoles;
  } else {
    delete merged.roleModels;
  }

  if (!cliOverrides) {
    return merged;
  }

  for (const [k, v] of Object.entries(cliOverrides) as Array<
    [keyof RunConfig, RunConfig[keyof RunConfig] | undefined]
  >) {
    if (k === "roleModels" || k === "protectedPaths") continue;
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      (merged as Record<string, unknown>)[k] = [...v];
    } else if (isPlainObject(v)) {
      (merged as Record<string, unknown>)[k] = { ...v };
    } else {
      (merged as Record<string, unknown>)[k] = v;
    }
  }

  if (cliOverrides.protectedPaths !== undefined) {
    merged.protectedPaths = mergeAdditiveProtectedPaths(
      base.protectedPaths,
      cliOverrides.protectedPaths,
    );
  }

  if (cliOverrides.roleModels !== undefined) {
    const mergedRoles = deepMergeRoleModels(
      merged.roleModels,
      cliOverrides.roleModels,
    );
    if (mergedRoles !== undefined) {
      merged.roleModels = mergedRoles;
    } else {
      delete merged.roleModels;
    }
  }

  return merged;
}

export function loadEffectiveConfig(
  repoRoot?: string | null,
  opts?: UserConfigOptions,
): EffectiveConfigResult {
  const globalConfigPath = resolveGlobalConfigPath(opts);
  const globalLoaded = readConfigFile(globalConfigPath, "global");
  const globalConfig = globalLoaded.config;

  const hasRepo = typeof repoRoot === "string" && repoRoot.trim().length > 0;
  const projectConfigPath = hasRepo
    ? resolveProjectConfigPath(repoRoot)
    : undefined;
  const projectLoaded = projectConfigPath
    ? readConfigFile(projectConfigPath, "project")
    : { exists: false, config: {} as PersistedTroopConfig };
  const projectConfig = projectLoaded.config;

  const sources = {} as Record<ConfigurableKey, ConfigSource>;
  for (const key of CONFIGURABLE_KEYS) {
    sources[key] = "default";
  }

  const overrides: Partial<RunConfig> = {};

  const applyScalarKey = <K extends keyof PersistedTroopConfig & keyof RunConfig>(
    key: K & ConfigurableKey,
    src: PersistedTroopConfig,
    sourceLabel: "global" | "project",
  ): void => {
    const val = src[key];
    if (val === undefined) return;
    if (Array.isArray(val)) {
      (overrides as Record<string, unknown>)[key] = [...val];
    } else {
      (overrides as Record<string, unknown>)[key] = val;
    }
    sources[key] = sourceLabel;
  };

  const nonShellScalarKeys = [
    "workerExecutionMode",
    "proposalPolicy",
    "maxConcurrency",
    "maxBudgetUsd",
    "maxTotalSpawns",
    "requireFreshVerifier",
    "autoApply",
    "stallTimeoutMs",
    "maxProposedTasksPerRun",
    "maxProposalDepth",
    "worktreeNodeModulesMode",
    "preserveVerifyCachePaths",
  ] as const;

  const shellKeys = [
    "worktreeSetupCommand",
    "perMergeVerifyCommands",
    "finalVerifyCommands",
  ] as const;

  // 1. Apply global layer
  for (const key of nonShellScalarKeys) {
    applyScalarKey(key, globalConfig, "global");
  }
  for (const key of shellKeys) {
    applyScalarKey(key, globalConfig, "global");
  }
  if (globalConfig.protectedPaths !== undefined) {
    overrides.protectedPaths = mergeAdditiveProtectedPaths(
      globalConfig.protectedPaths,
    );
    sources.protectedPaths = "global";
  }
  if (globalConfig.roleModels) {
    const rm = deepMergeRoleModels(undefined, globalConfig.roleModels);
    if (rm) {
      overrides.roleModels = rm;
    }
    for (const [prefix, role] of Object.entries(ROLE_KEY_MAP) as Array<
      ["scout" | "worker" | "verifier", TroopRole]
    >) {
      if (globalConfig.roleModels[role]?.model !== undefined) {
        sources[`${prefix}.model`] = "global";
      }
      if (globalConfig.roleModels[role]?.thinking !== undefined) {
        sources[`${prefix}.thinking`] = "global";
      }
    }
  }

  // 2. Apply project layer (safe keys unconditionally; protectedPaths additively; shell commands only if trusted)
  for (const key of nonShellScalarKeys) {
    applyScalarKey(key, projectConfig, "project");
  }

  if (projectConfig.protectedPaths !== undefined) {
    overrides.protectedPaths = mergeAdditiveProtectedPaths(
      globalConfig.protectedPaths,
      projectConfig.protectedPaths,
    );
    sources.protectedPaths = "project";
  }

  if (projectConfig.roleModels) {
    const rm = deepMergeRoleModels(
      overrides.roleModels,
      projectConfig.roleModels,
    );
    if (rm) {
      overrides.roleModels = rm;
    }
    for (const [prefix, role] of Object.entries(ROLE_KEY_MAP) as Array<
      ["scout" | "worker" | "verifier", TroopRole]
    >) {
      if (projectConfig.roleModels[role]?.model !== undefined) {
        sources[`${prefix}.model`] = "project";
      }
      if (projectConfig.roleModels[role]?.thinking !== undefined) {
        sources[`${prefix}.thinking`] = "project";
      }
    }
  }

  let untrustedProjectShellCommands: UntrustedProjectShellCommands | undefined;
  const projectFingerprint = computeProjectCommandsFingerprint(projectConfig);
  if (projectFingerprint && hasRepo && projectConfigPath) {
    const trusted = isProjectCommandsTrusted(
      globalConfig,
      repoRoot,
      projectFingerprint,
    );
    if (trusted) {
      for (const key of shellKeys) {
        applyScalarKey(key, projectConfig, "project");
      }
    } else {
      const untrusted: UntrustedProjectShellCommands = {
        repoRoot,
        projectConfigPath,
        fingerprint: projectFingerprint,
      };
      if (projectConfig.worktreeSetupCommand?.trim()) {
        untrusted.worktreeSetupCommand = projectConfig.worktreeSetupCommand.trim();
      }
      if (
        projectConfig.perMergeVerifyCommands &&
        projectConfig.perMergeVerifyCommands.length > 0
      ) {
        untrusted.perMergeVerifyCommands = [
          ...projectConfig.perMergeVerifyCommands,
        ];
      }
      if (
        projectConfig.finalVerifyCommands &&
        projectConfig.finalVerifyCommands.length > 0
      ) {
        untrusted.finalVerifyCommands = [...projectConfig.finalVerifyCommands];
      }
      untrustedProjectShellCommands = untrusted;
    }
  } else {
    // Empty verify command arrays execute nothing, so they are safe to apply without trust.
    if (
      projectConfig.perMergeVerifyCommands !== undefined &&
      projectConfig.perMergeVerifyCommands.length === 0
    ) {
      overrides.perMergeVerifyCommands = [];
      sources.perMergeVerifyCommands = "project";
    }
    if (
      projectConfig.finalVerifyCommands !== undefined &&
      projectConfig.finalVerifyCommands.length === 0
    ) {
      overrides.finalVerifyCommands = [];
      sources.finalVerifyCommands = "project";
    }
  }

  const config = resolveRunConfig(overrides);

  const result: EffectiveConfigResult = {
    config,
    overrides,
    globalConfigPath,
    globalConfigExists: globalLoaded.exists,
    projectConfigExists: projectLoaded.exists,
    globalConfig,
    projectConfig,
    sources,
  };
  if (projectConfigPath !== undefined) {
    result.projectConfigPath = projectConfigPath;
  }
  if (untrustedProjectShellCommands !== undefined) {
    result.untrustedProjectShellCommands = untrustedProjectShellCommands;
  }
  return result;
}

export function parseModelThinkingSpec(raw: string): ParsedModelThinkingSpec {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Model specification cannot be empty");
  }
  const lower = trimmed.toLowerCase();
  if (lower === "inherit" || lower === "none") {
    return { clear: true };
  }

  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon !== -1) {
    const suffix = trimmed.slice(lastColon + 1).trim().toLowerCase();
    if (VALID_THINKING_SET.has(suffix)) {
      const modelPart = trimmed.slice(0, lastColon).trim();
      if (!modelPart) {
        throw new Error(
          `Invalid model specification "${raw}": missing model name before ":${suffix}"`,
        );
      }
      return {
        model: modelPart,
        thinking: suffix as ThinkingLevelValue,
      };
    }
  }

  return { model: trimmed };
}

export function isValidThinkingLevel(value: string): value is ThinkingLevelValue {
  return VALID_THINKING_SET.has(value.trim().toLowerCase());
}

export function isConfigurableKey(key: string): key is ConfigurableKey {
  return CONFIGURABLE_KEY_SET.has(key);
}

function assertConfigurableKey(key: string): ConfigurableKey {
  if (!isConfigurableKey(key)) {
    throw new Error(
      `Unknown config key "${key}". Supported keys: ${CONFIGURABLE_KEYS.join(", ")}`,
    );
  }
  return key;
}

function parseBooleanValue(raw: string, key: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
    return true;
  }
  if (lower === "false" || lower === "0" || lower === "no" || lower === "off") {
    return false;
  }
  throw new Error(
    `Invalid boolean value "${raw}" for "${key}". Expected true or false`,
  );
}

function parseIntValue(raw: string, key: string, min: number): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid integer value "${raw}" for "${key}". Expected an integer >= ${min}`,
    );
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new Error(
      `Invalid integer value "${raw}" for "${key}". Expected an integer >= ${min}`,
    );
  }
  return n;
}

function parsePositiveNumberValue(raw: string, key: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid number value "${raw}" for "${key}". Expected a positive number`);
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid number value "${raw}" for "${key}". Expected a positive number`);
  }
  return n;
}

function parseStringListValue(
  raw: string,
  key: string,
  delimiter: "," | ";",
  opts?: { dedupe?: boolean },
): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Invalid JSON array for "${key}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const items = validateStringArray(parsed, key, { allowEmpty: true });
    return opts?.dedupe ? dedupeStrings(items) : items;
  }
  const items = trimmed
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return opts?.dedupe ? dedupeStrings(items) : items;
}

function parseRoleKey(
  key: ConfigurableKey,
): { role: TroopRole; field: "model" | "thinking" } | null {
  const dot = key.indexOf(".");
  if (dot === -1) return null;
  const prefix = key.slice(0, dot) as "scout" | "worker" | "verifier";
  const field = key.slice(dot + 1) as "model" | "thinking";
  const role = ROLE_KEY_MAP[prefix];
  if (!role || (field !== "model" && field !== "thinking")) return null;
  return { role, field };
}

function cleanEmptyRoleModels(cfg: PersistedTroopConfig): void {
  if (!cfg.roleModels) return;
  for (const role of VALID_ROLES) {
    const entry = cfg.roleModels[role];
    if (entry && entry.model === undefined && entry.thinking === undefined) {
      delete cfg.roleModels[role];
    }
  }
  if (Object.keys(cfg.roleModels).length === 0) {
    delete cfg.roleModels;
  }
}

export function setPersistedConfigKey(
  cfg: PersistedTroopConfig,
  key: string,
  rawValue: string,
): PersistedTroopConfig {
  const validKey = assertConfigurableKey(key);
  const next = clonePersistedConfig(cfg);

  const roleRef = parseRoleKey(validKey);
  if (roleRef) {
    const { role, field } = roleRef;
    if (field === "model") {
      const spec = parseModelThinkingSpec(rawValue);
      if (spec.clear) {
        if (next.roleModels?.[role]) {
          delete next.roleModels[role]!.model;
          cleanEmptyRoleModels(next);
        }
        return next;
      }
      next.roleModels = next.roleModels ?? {};
      next.roleModels[role] = {
        ...(next.roleModels[role] ?? {}),
        model: spec.model,
        ...(spec.thinking !== undefined ? { thinking: spec.thinking } : {}),
      };
      return next;
    }

    // field === "thinking"
    const trimmed = rawValue.trim().toLowerCase();
    if (!trimmed || trimmed === "inherit" || trimmed === "none") {
      if (next.roleModels?.[role]) {
        delete next.roleModels[role]!.thinking;
        cleanEmptyRoleModels(next);
      }
      return next;
    }
    if (!VALID_THINKING_SET.has(trimmed)) {
      throw new Error(
        `Invalid thinking level "${rawValue}" for "${validKey}". Expected one of: ${VALID_THINKING_LEVELS.join(", ")}, or inherit/none`,
      );
    }
    next.roleModels = next.roleModels ?? {};
    next.roleModels[role] = {
      ...(next.roleModels[role] ?? {}),
      thinking: trimmed,
    };
    return next;
  }

  switch (validKey) {
    case "workerExecutionMode": {
      const val = rawValue.trim();
      if (!VALID_WORKER_MODES.has(val as WorkerExecutionMode)) {
        throw new Error(
          `Invalid workerExecutionMode "${rawValue}". Expected one of: delegation, rpc_detached`,
        );
      }
      next.workerExecutionMode = val as WorkerExecutionMode;
      break;
    }
    case "proposalPolicy": {
      const val = rawValue.trim();
      if (!VALID_PROPOSAL_POLICIES.has(val as ProposalPolicy)) {
        throw new Error(
          `Invalid proposalPolicy "${rawValue}". Expected one of: human_gate, auto_admit`,
        );
      }
      next.proposalPolicy = val as ProposalPolicy;
      break;
    }
    case "maxConcurrency":
      next.maxConcurrency = parseIntValue(rawValue, validKey, 1);
      break;
    case "maxBudgetUsd": {
      const lower = rawValue.trim().toLowerCase();
      if (lower === "none" || lower === "unlimited") {
        delete next.maxBudgetUsd;
      } else {
        next.maxBudgetUsd = parsePositiveNumberValue(rawValue, validKey);
      }
      break;
    }
    case "maxTotalSpawns":
      next.maxTotalSpawns = parseIntValue(rawValue, validKey, 1);
      break;
    case "requireFreshVerifier":
      next.requireFreshVerifier = parseBooleanValue(rawValue, validKey);
      break;
    case "autoApply":
      next.autoApply = parseBooleanValue(rawValue, validKey);
      break;
    case "stallTimeoutMs":
      next.stallTimeoutMs = parseIntValue(rawValue, validKey, 1);
      break;
    case "maxProposedTasksPerRun":
      next.maxProposedTasksPerRun = parseIntValue(rawValue, validKey, 0);
      break;
    case "maxProposalDepth":
      next.maxProposalDepth = parseIntValue(rawValue, validKey, 0);
      break;
    case "worktreeNodeModulesMode": {
      const val = rawValue.trim();
      if (!VALID_NODE_MODULES_MODES.has(val as WorktreeNodeModulesMode)) {
        throw new Error(
          `Invalid worktreeNodeModulesMode "${rawValue}". Expected one of: auto, setup_command, cow_clone, symlink`,
        );
      }
      next.worktreeNodeModulesMode = val as WorktreeNodeModulesMode;
      break;
    }
    case "worktreeSetupCommand": {
      const trimmed = rawValue.trim();
      if (!trimmed) {
        throw new Error(
          `Invalid "worktreeSetupCommand": expected a non-empty command (use unset to clear)`,
        );
      }
      next.worktreeSetupCommand = trimmed;
      break;
    }
    case "perMergeVerifyCommands":
      next.perMergeVerifyCommands = parseStringListValue(rawValue, validKey, ";");
      break;
    case "finalVerifyCommands":
      next.finalVerifyCommands = parseStringListValue(rawValue, validKey, ";");
      break;
    case "protectedPaths":
      next.protectedPaths = parseStringListValue(rawValue, validKey, ",", {
        dedupe: true,
      });
      break;
    case "preserveVerifyCachePaths":
      next.preserveVerifyCachePaths = parseStringListValue(
        rawValue,
        validKey,
        ",",
        { dedupe: true },
      );
      break;
  }

  return next;
}

export function unsetPersistedConfigKey(
  cfg: PersistedTroopConfig,
  key: string,
): PersistedTroopConfig {
  const validKey = assertConfigurableKey(key);
  const next = clonePersistedConfig(cfg);

  const roleRef = parseRoleKey(validKey);
  if (roleRef) {
    const { role, field } = roleRef;
    if (next.roleModels?.[role]) {
      delete next.roleModels[role]![field];
      cleanEmptyRoleModels(next);
    }
    return next;
  }

  delete (next as Record<string, unknown>)[validKey];
  return next;
}

export function getEffectiveConfigValue(
  config: RunConfig,
  key: ConfigurableKey,
): unknown {
  const roleRef = parseRoleKey(key);
  if (roleRef) {
    return config.roleModels?.[roleRef.role]?.[roleRef.field];
  }
  return config[key as keyof RunConfig];
}

export function getPersistedConfigValue(
  cfg: PersistedTroopConfig,
  key: ConfigurableKey,
): unknown {
  const roleRef = parseRoleKey(key);
  if (roleRef) {
    return cfg.roleModels?.[roleRef.role]?.[roleRef.field];
  }
  return cfg[key as keyof PersistedTroopConfig];
}

export { DEFAULT_RUN_CONFIG, DEFAULT_PROTECTED_PATHS };
