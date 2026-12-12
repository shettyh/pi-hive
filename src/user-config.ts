import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RUN_CONFIG,
  MAX_SUBAGENT_TIMEOUT_MS,
  VALID_NODE_MODULES_MODES,
  VALID_PROPOSAL_POLICIES,
  VALID_ROLES,
  VALID_WORKER_MODES,
  resolveRunConfig,
  sha256,
  validateToolBudget,
} from "./config.ts";
import { isPlainObject, writeFileAtomic } from "./io.ts";
import type {
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  ToolBudget,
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

export type ConfigSection = "execution" | "worktree";

export type PersistedFieldKey = Exclude<
  keyof PersistedTroopConfig,
  "roleModels" | "trustedProjectCommands"
>;

export type ConfigFieldSpec =
  | {
      key: PersistedFieldKey;
      kind: "enum";
      section: ConfigSection;
      choices: readonly string[];
      shellCommand?: false;
    }
  | {
      key: PersistedFieldKey;
      kind: "int";
      section: ConfigSection;
      min: 0 | 1;
      max?: number;
      clearableWithNone?: boolean;
      shellCommand?: false;
    }
  | {
      key: PersistedFieldKey;
      kind: "positiveNumber";
      section: ConfigSection;
      clearableWithNone?: boolean;
      shellCommand?: false;
    }
  | {
      key: PersistedFieldKey;
      kind: "toolBudget";
      section: ConfigSection;
      shellCommand?: false;
    }
  | {
      key: PersistedFieldKey;
      kind: "boolean";
      section: ConfigSection;
      shellCommand?: false;
    }
  | {
      key: PersistedFieldKey;
      kind: "string";
      section: ConfigSection;
      shellCommand?: boolean;
    }
  | {
      key: PersistedFieldKey;
      kind: "stringList";
      section: ConfigSection;
      delimiter: "," | ";";
      dedupe?: boolean;
      shellCommand?: boolean;
      additiveProtectedPaths?: boolean;
    };

export const CONFIG_FIELD_SPECS: readonly ConfigFieldSpec[] = Object.freeze([
  {
    key: "workerExecutionMode",
    kind: "enum",
    section: "execution",
    choices: VALID_WORKER_MODES,
  },
  {
    key: "proposalPolicy",
    kind: "enum",
    section: "execution",
    choices: VALID_PROPOSAL_POLICIES,
  },
  { key: "maxConcurrency", kind: "int", section: "execution", min: 1 },
  {
    key: "maxBudgetUsd",
    kind: "positiveNumber",
    section: "execution",
    clearableWithNone: true,
  },
  {
    key: "scoutToolBudget",
    kind: "toolBudget",
    section: "execution",
  },
  {
    key: "verifierToolBudget",
    kind: "toolBudget",
    section: "execution",
  },
  {
    key: "maxTotalSpawns",
    kind: "int",
    section: "execution",
    min: 1,
    clearableWithNone: true,
  },
  { key: "requireFreshVerifier", kind: "boolean", section: "execution" },
  { key: "autoApply", kind: "boolean", section: "execution" },
  {
    key: "subagentTimeoutMs",
    kind: "int",
    section: "execution",
    min: 1,
    max: MAX_SUBAGENT_TIMEOUT_MS,
    clearableWithNone: true,
  },
  { key: "stallTimeoutMs", kind: "int", section: "execution", min: 1 },
  { key: "maxProposedTasksPerRun", kind: "int", section: "execution", min: 0 },
  { key: "maxProposalDepth", kind: "int", section: "execution", min: 0 },
  {
    key: "worktreeNodeModulesMode",
    kind: "enum",
    section: "worktree",
    choices: VALID_NODE_MODULES_MODES,
  },
  {
    key: "worktreeSetupCommand",
    kind: "string",
    section: "worktree",
    shellCommand: true,
  },
  {
    key: "perMergeVerifyCommands",
    kind: "stringList",
    section: "worktree",
    delimiter: ";",
    shellCommand: true,
  },
  {
    key: "finalVerifyCommands",
    kind: "stringList",
    section: "worktree",
    delimiter: ";",
    shellCommand: true,
  },
  {
    key: "protectedPaths",
    kind: "stringList",
    section: "worktree",
    delimiter: ",",
    dedupe: true,
    additiveProtectedPaths: true,
  },
  {
    key: "preserveVerifyCachePaths",
    kind: "stringList",
    section: "worktree",
    delimiter: ",",
    dedupe: true,
  },
]);

const FIELD_SPEC_MAP = new Map<string, ConfigFieldSpec>(
  CONFIG_FIELD_SPECS.map((spec) => [spec.key, spec]),
);

const NON_SHELL_SCALAR_KEYS = CONFIG_FIELD_SPECS.filter(
  (s) => !s.shellCommand && !(s.kind === "stringList" && s.additiveProtectedPaths),
).map((s) => s.key);

const SHELL_COMMAND_KEYS = CONFIG_FIELD_SPECS.filter(
  (s) => s.shellCommand,
).map((s) => s.key);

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
  "scoutToolBudget",
  "verifierToolBudget",
  "maxTotalSpawns",
  "requireFreshVerifier",
  "autoApply",
  "subagentTimeoutMs",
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

const ROLE_KEY_MAP: Readonly<Record<"scout" | "worker" | "verifier", TroopRole>> =
  Object.freeze({
    scout: "troop-scout",
    worker: "troop-worker",
    verifier: "troop-verifier",
  });

export interface PersistedTroopConfig {
  roleModels?: Partial<Record<TroopRole, RoleModelOverride>>;
  workerExecutionMode?: WorkerExecutionMode;
  proposalPolicy?: ProposalPolicy;
  maxConcurrency?: number;
  maxBudgetUsd?: number | null;
  scoutToolBudget?: ToolBudget | null;
  verifierToolBudget?: ToolBudget | null;
  maxTotalSpawns?: number | null;
  requireFreshVerifier?: boolean;
  autoApply?: boolean;
  subagentTimeoutMs?: number | null;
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
  ...CONFIG_FIELD_SPECS.map((s) => s.key),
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

function cloneFieldValue(val: unknown): unknown {
  if (Array.isArray(val)) return [...val];
  if (isPlainObject(val)) return { ...val };
  return val;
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

  for (const spec of CONFIG_FIELD_SPECS) {
    const val = cfg[spec.key];
    if (val === undefined) continue;
    (out as Record<string, unknown>)[spec.key] = cloneFieldValue(val);
  }

  if (cfg.trustedProjectCommands !== undefined) {
    const entries = Object.entries(cfg.trustedProjectCommands);
    if (entries.length > 0) {
      out.trustedProjectCommands = Object.fromEntries(entries);
    }
  }
  return out;
}

function validateStringArray(value: unknown, field: string): string[] {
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
  return out;
}

function formatExpectedChoices(choices: readonly string[]): string {
  if (choices.length === 2) {
    return `"${choices[0]}" or "${choices[1]}"`;
  }
  return `one of ${choices.join(", ")}`;
}

function validateFieldValue(
  spec: ConfigFieldSpec,
  value: unknown,
  prefix: string,
): unknown {
  switch (spec.kind) {
    case "enum":
      if (typeof value !== "string" || !spec.choices.includes(value)) {
        throw new Error(
          `${prefix}Invalid "${spec.key}": expected ${formatExpectedChoices(spec.choices)}`,
        );
      }
      return value;
    case "int":
      if (spec.clearableWithNone && value === null) {
        return null;
      }
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < spec.min ||
        (spec.max !== undefined && value > spec.max)
      ) {
        if (spec.max !== undefined) {
          throw new Error(
            `${prefix}Invalid "${spec.key}": expected an integer between ${spec.min} and ${spec.max}`,
          );
        }
        const label = spec.min === 1 ? "positive integer" : "non-negative integer";
        throw new Error(`${prefix}Invalid "${spec.key}": expected a ${label}`);
      }
      return value;
    case "positiveNumber":
      if (spec.clearableWithNone && value === null) {
        return null;
      }
      if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
        throw new Error(
          `${prefix}Invalid "${spec.key}": expected a positive number`,
        );
      }
      return value;
    case "toolBudget":
      if (value === null) {
        return null;
      }
      return validateToolBudget(value, spec.key, prefix);
    case "boolean":
      if (typeof value !== "boolean") {
        throw new Error(`${prefix}Invalid "${spec.key}": expected a boolean`);
      }
      return value;
    case "string":
      if (typeof value !== "string" || value.trim().length === 0) {
        throw new Error(
          `${prefix}Invalid "${spec.key}": expected a non-empty string`,
        );
      }
      return value.trim();
    case "stringList":
      try {
        const items = validateStringArray(value, spec.key);
        return spec.dedupe ? dedupeStrings(items) : items;
      } catch (err) {
        throw new Error(
          `${prefix}${err instanceof Error ? err.message : String(err)}`,
        );
      }
  }
}

function validateRoleModelsField(
  rawRoleModels: unknown,
  prefix: string,
): Partial<Record<TroopRole, RoleModelOverride>> | undefined {
  if (!isPlainObject(rawRoleModels)) {
    throw new Error(`${prefix}Invalid "roleModels": expected an object`);
  }
  const rm: Partial<Record<TroopRole, RoleModelOverride>> = {};
  for (const [roleKey, roleVal] of Object.entries(rawRoleModels)) {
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
  return Object.keys(rm).length > 0 ? rm : undefined;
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
    const rm = validateRoleModelsField(raw.roleModels, prefix);
    if (rm) out.roleModels = rm;
  }

  for (const spec of CONFIG_FIELD_SPECS) {
    const val = raw[spec.key];
    if (val !== undefined) {
      (out as Record<string, unknown>)[spec.key] = validateFieldValue(
        spec,
        val,
        prefix,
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
  writeFileAtomic(filePath, `${JSON.stringify(validated, null, 2)}\n`, {
    mode: 0o600,
  });
  return filePath;
}

export function loadGlobalConfig(opts?: UserConfigOptions): PersistedTroopConfig {
  return readConfigFile(resolveGlobalConfigPath(opts), "global").config;
}

export function saveGlobalConfig(
  cfg: PersistedTroopConfig,
  opts?: UserConfigOptions,
): string {
  return writeConfigFileAtomic(resolveGlobalConfigPath(opts), cfg, "global");
}

export function loadProjectConfig(repoRoot: string): PersistedTroopConfig {
  return readConfigFile(resolveProjectConfigPath(repoRoot), "project").config;
}

export function saveProjectConfig(
  repoRoot: string,
  cfg: PersistedTroopConfig,
): string {
  const sanitized = clonePersistedConfig(cfg);
  delete sanitized.trustedProjectCommands;
  return writeConfigFileAtomic(
    resolveProjectConfigPath(repoRoot),
    sanitized,
    "project",
  );
}

export function computeProjectCommandsFingerprint(
  cfg: Pick<
    PersistedTroopConfig,
    "worktreeSetupCommand" | "perMergeVerifyCommands" | "finalVerifyCommands"
  >,
): string | undefined {
  const setup = cfg.worktreeSetupCommand?.trim() || undefined;
  const perMerge =
    cfg.perMergeVerifyCommands?.map((c) => c.trim()).filter((c) => c.length > 0) ??
    [];
  const finalVerify =
    cfg.finalVerifyCommands?.map((c) => c.trim()).filter((c) => c.length > 0) ??
    [];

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
  const next = clonePersistedConfig(loadGlobalConfig(opts));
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
        if (o.model === undefined) delete nextRole.model;
        else nextRole.model = o.model;
      }
      if ("thinking" in o) {
        if (o.thinking === undefined) delete nextRole.thinking;
        else nextRole.thinking = o.thinking;
      }
    }

    if (nextRole.model !== undefined || nextRole.thinking !== undefined) {
      merged[role] = nextRole;
    }
  }

  return Object.keys(merged).length > 0 ? merged : undefined;
}

const CLEARABLE_CAP_KEYS = new Set<keyof RunConfig>([
  "scoutToolBudget",
  "verifierToolBudget",
  "maxTotalSpawns",
  "maxBudgetUsd",
  "subagentTimeoutMs",
]);

export function mergeConfigOverrides(
  base: Partial<RunConfig>,
  cliOverrides?: Partial<RunConfig>,
): Partial<RunConfig> {
  const merged: Partial<RunConfig> = { ...base };

  for (const [k, v] of Object.entries(base) as Array<
    [keyof RunConfig, RunConfig[keyof RunConfig] | undefined]
  >) {
    if (k === "roleModels" || k === "protectedPaths") {
      continue;
    }
    if (v === undefined || v === null) {
      delete (merged as Record<string, unknown>)[k];
      continue;
    }
    if (Array.isArray(v)) {
      (merged as Record<string, unknown>)[k] = [...v];
    } else if (isPlainObject(v)) {
      (merged as Record<string, unknown>)[k] = { ...v };
    }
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
    if (k === "roleModels" || k === "protectedPaths") {
      continue;
    }
    if (v === undefined || v === null) {
      if (CLEARABLE_CAP_KEYS.has(k)) {
        delete (merged as Record<string, unknown>)[k];
      }
      continue;
    }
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

function applyRoleModelsLayer(
  overrides: Partial<RunConfig>,
  sources: Record<ConfigurableKey, ConfigSource>,
  roleModels: Partial<Record<TroopRole, RoleModelOverride>> | undefined,
  sourceLabel: "global" | "project",
): void {
  if (!roleModels) return;
  const rm = deepMergeRoleModels(overrides.roleModels, roleModels);
  if (rm) {
    overrides.roleModels = rm;
  }
  for (const [prefix, role] of Object.entries(ROLE_KEY_MAP) as Array<
    ["scout" | "worker" | "verifier", TroopRole]
  >) {
    if (roleModels[role]?.model !== undefined) {
      sources[`${prefix}.model`] = sourceLabel;
    }
    if (roleModels[role]?.thinking !== undefined) {
      sources[`${prefix}.thinking`] = sourceLabel;
    }
  }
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

  const applyFieldKeys = (
    keys: readonly PersistedFieldKey[],
    src: PersistedTroopConfig,
    sourceLabel: "global" | "project",
  ): void => {
    for (const key of keys) {
      const val = src[key];
      if (val === undefined) continue;
      if (val === null) {
        delete (overrides as Record<string, unknown>)[key];
      } else {
        (overrides as Record<string, unknown>)[key] = cloneFieldValue(val);
      }
      sources[key as ConfigurableKey] = sourceLabel;
    }
  };

  // 1. Apply global layer
  applyFieldKeys(NON_SHELL_SCALAR_KEYS, globalConfig, "global");
  applyFieldKeys(SHELL_COMMAND_KEYS, globalConfig, "global");
  if (globalConfig.protectedPaths !== undefined) {
    overrides.protectedPaths = mergeAdditiveProtectedPaths(
      globalConfig.protectedPaths,
    );
    sources.protectedPaths = "global";
  }
  applyRoleModelsLayer(overrides, sources, globalConfig.roleModels, "global");

  // 2. Apply project layer (safe keys unconditionally; protectedPaths additively; shell commands only if trusted)
  applyFieldKeys(NON_SHELL_SCALAR_KEYS, projectConfig, "project");
  if (projectConfig.protectedPaths !== undefined) {
    overrides.protectedPaths = mergeAdditiveProtectedPaths(
      globalConfig.protectedPaths,
      projectConfig.protectedPaths,
    );
    sources.protectedPaths = "project";
  }
  applyRoleModelsLayer(overrides, sources, projectConfig.roleModels, "project");

  let untrustedProjectShellCommands: UntrustedProjectShellCommands | undefined;
  const projectFingerprint = computeProjectCommandsFingerprint(projectConfig);
  if (projectFingerprint && hasRepo && projectConfigPath) {
    const trusted = isProjectCommandsTrusted(
      globalConfig,
      repoRoot,
      projectFingerprint,
    );
    if (trusted) {
      applyFieldKeys(SHELL_COMMAND_KEYS, projectConfig, "project");
    } else {
      const untrusted: UntrustedProjectShellCommands = {
        repoRoot,
        projectConfigPath,
        fingerprint: projectFingerprint,
      };
      if (projectConfig.worktreeSetupCommand?.trim()) {
        untrusted.worktreeSetupCommand = projectConfig.worktreeSetupCommand.trim();
      }
      if (projectConfig.perMergeVerifyCommands?.length) {
        untrusted.perMergeVerifyCommands = [
          ...projectConfig.perMergeVerifyCommands,
        ];
      }
      if (projectConfig.finalVerifyCommands?.length) {
        untrusted.finalVerifyCommands = [...projectConfig.finalVerifyCommands];
      }
      untrustedProjectShellCommands = untrusted;
    }
  } else {
    // Empty verify command arrays execute nothing, so they are safe to apply without trust.
    for (const key of ["perMergeVerifyCommands", "finalVerifyCommands"] as const) {
      if (projectConfig[key] !== undefined && projectConfig[key].length === 0) {
        overrides[key] = [];
        sources[key] = "project";
      }
    }
  }

  const result: EffectiveConfigResult = {
    config: resolveRunConfig(overrides),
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

function parseIntValue(
  raw: string,
  key: string,
  min: number,
  max?: number,
): number {
  const trimmed = raw.trim();
  const rangeMsg =
    max !== undefined
      ? `an integer between ${min} and ${max}`
      : `an integer >= ${min}`;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Invalid integer value "${raw}" for "${key}". Expected ${rangeMsg}`,
    );
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < min || (max !== undefined && n > max)) {
    throw new Error(
      `Invalid integer value "${raw}" for "${key}". Expected ${rangeMsg}`,
    );
  }
  return n;
}

function parsePositiveNumberValue(raw: string, key: string): number {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      `Invalid number value "${raw}" for "${key}". Expected a positive number`,
    );
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(
      `Invalid number value "${raw}" for "${key}". Expected a positive number`,
    );
  }
  return n;
}

export function parseToolBudgetValue(
  raw: string,
  key: string,
): ToolBudget | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(
      `Invalid tool budget "${raw}" for "${key}". Expected <hard>, <soft>/<hard> (positive integers with soft <= hard), or none/unlimited`,
    );
  }
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "unlimited") {
    return null;
  }
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Invalid JSON object for "${key}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return validateToolBudget(parsed, key);
  }
  if (trimmed.includes("/")) {
    const match = /^(\d+)\s*\/\s*(\d+)$/.exec(trimmed);
    if (!match) {
      throw new Error(
        `Invalid tool budget "${raw}" for "${key}". Expected <soft>/<hard> (positive integers with soft <= hard), <hard>, or none/unlimited`,
      );
    }
    return validateToolBudget(
      { soft: Number(match[1]), hard: Number(match[2]) },
      key,
    );
  }
  if (/^\d+$/.test(trimmed)) {
    return validateToolBudget({ hard: Number(trimmed) }, key);
  }
  throw new Error(
    `Invalid tool budget "${raw}" for "${key}". Expected <hard>, <soft>/<hard> (positive integers with soft <= hard), or none/unlimited`,
  );
}

function parseStringListValue(
  raw: string,
  key: string,
  delimiter: "," | ";",
  opts?: { dedupe?: boolean },
): string[] {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(
        `Invalid JSON array for "${key}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const items = validateStringArray(parsed, key);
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

  const spec = FIELD_SPEC_MAP.get(validKey)!;
  const target = next as Record<string, unknown>;
  switch (spec.kind) {
    case "enum": {
      const val = rawValue.trim();
      if (!spec.choices.includes(val)) {
        throw new Error(
          `Invalid ${spec.key} "${rawValue}". Expected one of: ${spec.choices.join(", ")}`,
        );
      }
      target[spec.key] = val;
      break;
    }
    case "int": {
      const lower = rawValue.trim().toLowerCase();
      if (
        spec.clearableWithNone &&
        (lower === "none" || lower === "unlimited")
      ) {
        target[spec.key] = null;
      } else {
        target[spec.key] = parseIntValue(rawValue, validKey, spec.min, spec.max);
      }
      break;
    }
    case "positiveNumber": {
      const lower = rawValue.trim().toLowerCase();
      if (
        spec.clearableWithNone &&
        (lower === "none" || lower === "unlimited")
      ) {
        target[spec.key] = null;
      } else {
        target[spec.key] = parsePositiveNumberValue(rawValue, validKey);
      }
      break;
    }
    case "toolBudget":
      target[spec.key] = parseToolBudgetValue(rawValue, validKey);
      break;
    case "boolean":
      target[spec.key] = parseBooleanValue(rawValue, validKey);
      break;
    case "string": {
      const trimmed = rawValue.trim();
      if (!trimmed) {
        const label = spec.shellCommand ? "command" : "string";
        throw new Error(
          `Invalid "${spec.key}": expected a non-empty ${label} (use unset to clear)`,
        );
      }
      target[spec.key] = trimmed;
      break;
    }
    case "stringList":
      target[spec.key] = parseStringListValue(rawValue, validKey, spec.delimiter, {
        dedupe: spec.dedupe,
      });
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
