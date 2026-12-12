import {
  MAX_SUBAGENT_TIMEOUT_MS,
  VALID_PROPOSAL_POLICIES,
  VALID_WORKER_MODES,
} from "../config.ts";
import type {
  ProposalPolicy,
  RoleModelOverride,
  RunConfig,
  TroopRole,
  WorkerExecutionMode,
} from "../types.ts";
import {
  VALID_THINKING_LEVELS,
  isValidThinkingLevel,
  parseModelThinkingSpec,
  parseToolBudgetValue,
} from "../user-config.ts";
import type { ApplyIntegrationMode } from "../worktree.ts";

export interface SubcommandSpec {
  name: string;
  usage: string;
  description: string;
}

const PLAN_RUN_COMMON_FLAGS =
  "[--concurrency <n>] [--max-budget <usd|none>] [--max-spawns <n|none>] [--subagent-timeout <ms|none>] [--scout-tool-budget <soft/hard|hard|none>] [--verifier-tool-budget <soft/hard|hard|none>] [--no-verifier] [--proposal-policy <human_gate|auto_admit>] [--worker-mode <delegation|rpc_detached>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>] [--scout-thinking <lvl>] [--worker-thinking <lvl>] [--verifier-thinking <lvl>]";

export const TROOP_SUBCOMMAND_SPECS: readonly SubcommandSpec[] = Object.freeze([
  {
    name: "status",
    usage: "/troop status",
    description: "Show current swarm run status, tasks, and budget",
  },
  {
    name: "diff",
    usage: "/troop diff [taskId]",
    description: "Show diff for the integration branch or a specific task",
  },
  {
    name: "undo",
    usage: "/troop undo",
    description: "Safely revert the most recently auto-applied swarm wave",
  },
  {
    name: "stop",
    usage: "/troop stop [--force]",
    description: "Stop the active swarm run immediately (alias: exit)",
  },
  {
    name: "configure",
    usage:
      "/troop configure [show | set <key> <value> [--project] | unset <key> [--project] | reset [--project]]",
    description:
      "Configure global (~/.pi/agent/troop.json) or project (.pi/troop.json) defaults and role models",
  },
  {
    name: "help",
    usage: "/troop help [--all]",
    description: "Show /troop command help (--all includes advanced/legacy aliases)",
  },
]);

export const TROOP_LEGACY_SUBCOMMAND_SPECS: readonly SubcommandSpec[] =
  Object.freeze([
    {
      name: "plan",
      usage: `/troop plan <goal> ${PLAN_RUN_COMMON_FLAGS}`,
      description:
        "Scout repo, review/edit contracts, and start swarm on approval",
    },
    {
      name: "run",
      usage: `/troop run <goal> [--yes] [--plan] [--no-apply] ${PLAN_RUN_COMMON_FLAGS}`,
      description:
        "Scout, review/freeze contracts, run swarm to completion, and apply to branch",
    },
    {
      name: "review",
      usage: "/troop review",
      description:
        "Re-open interactive contract review for a pending contract_review run",
    },
    {
      name: "approve",
      usage: "/troop approve",
      description:
        "Approve and freeze the current contract_review draft and start the swarm",
    },
    {
      name: "inspect",
      usage: "/troop inspect <taskId>",
      description:
        "Show full task details, attempts, blackboard entries, proposals, and live activity",
    },
    {
      name: "logs",
      usage: "/troop logs [limit]",
      description: "Show recent run audit log events (default 20, max 200)",
    },
    {
      name: "apply",
      usage: "/troop apply [auto|ff|merge|cherry-pick|branch] [branchName]",
      description: "Land a completed run's integration branch",
    },
    {
      name: "pause",
      usage: "/troop pause [--stop-active]",
      description:
        "Pause dispatching (drains active workers unless --stop-active)",
    },
    {
      name: "resume",
      usage:
        '/troop resume [--max-budget <usd|none>] [--max-spawns <n|none>] [--worktree-setup "<cmd>"]',
      description:
        "Resume a paused swarm run (optionally raising/clearing caps or setting worktree setup command)",
    },
    {
      name: "retry",
      usage: "/troop retry <taskId>",
      description: "Reset retry budget and re-queue a failed or paused task",
    },
    {
      name: "skip",
      usage: "/troop skip <taskId> [--unblock-dependents]",
      description:
        "Skip a task (blocks dependents unless --unblock-dependents)",
    },
    {
      name: "add-task",
      usage:
        '/troop add-task [--before <taskId>] --title "<t>" --paths "<p1,p2>" [--deps "<d1,d2>"] [--criteria "<c1;c2>"] [--description "<d>"]',
      description: "Inject a new task into the active run's DAG",
    },
    {
      name: "diagnose",
      usage: "/troop diagnose",
      description:
        "Run read-only scout diagnosis on final_verify_failed or verifier_escalation",
    },
    {
      name: "proposals",
      usage:
        "/troop proposals [approve <proposalId> [--deps <csv>] [--blocks <csv>] [--paths <csv>] | reject <proposalId> [reason...]]",
      description:
        "List, approve, or reject pending worker task proposals (live while running or paused)",
    },
    {
      name: "amend",
      usage: "/troop amend [--manual] [feedback...]",
      description:
        "Draft (via scout) or manually edit a mid-run contract amendment and reconcile stale tasks",
    },
    {
      name: "steer",
      usage: "/troop steer <taskId> <message...>",
      description:
        "Send a steering message to a running worker (live RPC or retry-with-note fallback)",
    },
    {
      name: "fail",
      usage: "/troop fail [reason]",
      description: "Mark a paused run as failed",
    },
    {
      name: "abort",
      usage: "/troop abort",
      description: "Abort the active swarm run",
    },
    {
      name: "clean",
      usage: "/troop clean [--delete-branches]",
      description: "Clean up worktrees and temporary refs for the run",
    },
  ]);

export const TROOP_ALL_SUBCOMMAND_SPECS: readonly SubcommandSpec[] =
  Object.freeze([...TROOP_SUBCOMMAND_SPECS, ...TROOP_LEGACY_SUBCOMMAND_SPECS]);

export type TroopCommand =
  | { kind: "help"; all?: boolean }
  | { kind: "undo" }
  | { kind: "stop"; force: boolean }
  | {
      kind: "plan";
      goal: string;
      configOverrides: Partial<RunConfig>;
    }
  | {
      kind: "run";
      goal: string;
      yes: boolean;
      configOverrides: Partial<RunConfig>;
    }
  | { kind: "configure"; action: "wizard" }
  | { kind: "configure"; action: "show" }
  | {
      kind: "configure";
      action: "set";
      key: string;
      value: string;
      scope: "global" | "project";
    }
  | {
      kind: "configure";
      action: "unset";
      key: string;
      scope: "global" | "project";
    }
  | {
      kind: "configure";
      action: "reset";
      scope: "global" | "project";
    }
  | { kind: "review" }
  | { kind: "approve" }
  | { kind: "status" }
  | { kind: "inspect"; taskId: string }
  | { kind: "logs"; limit?: number }
  | { kind: "diff"; taskId?: string }
  | {
      kind: "apply";
      mode?: ApplyIntegrationMode | "auto";
      branchName?: string;
    }
  | { kind: "pause"; stopActive: boolean }
  | {
      kind: "resume";
      maxBudgetUsd?: number | null;
      maxTotalSpawns?: number | null;
      worktreeSetupCommand?: string;
    }
  | { kind: "retry"; taskId: string }
  | { kind: "skip"; taskId: string; unblockDependents: boolean }
  | {
      kind: "add-task";
      id?: string;
      beforeTaskId?: string;
      title: string;
      description: string;
      ownedPaths: string[];
      dependsOn: string[];
      acceptanceCriteria: string[];
    }
  | { kind: "diagnose" }
  | { kind: "proposals"; action: "list" }
  | {
      kind: "proposals";
      action: "approve";
      proposalId: string;
      dependsOn?: string[];
      blocks?: string[];
      ownedPaths?: string[];
    }
  | {
      kind: "proposals";
      action: "reject";
      proposalId: string;
      reason?: string;
    }
  | { kind: "amend"; manual: boolean; feedback?: string }
  | { kind: "steer"; taskId: string; message: string }
  | { kind: "fail"; reason?: string }
  | { kind: "abort" }
  | { kind: "clean"; deleteBranches: boolean }
  | { kind: "error"; message: string };

interface DetailedToken {
  value: string;
  quoted: boolean;
}

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function tokenizeArgsDetailed(
  input: string,
): { ok: true; tokens: DetailedToken[] } | { ok: false; error: string } {
  const tokens: DetailedToken[] = [];
  let current = "";
  let inToken = false;
  let tokenQuoted = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];

    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (quote === '"' && ch === "\\" && i + 1 < input.length) {
        i++;
        current += input[i];
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      tokenQuoted = true;
      continue;
    }

    if (ch === "\\" && i + 1 < input.length) {
      i++;
      current += input[i];
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push({ value: current, quoted: tokenQuoted });
        current = "";
        inToken = false;
        tokenQuoted = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (quote !== null) {
    return { ok: false, error: `Unterminated ${quote} quote in arguments` };
  }
  if (inToken) {
    tokens.push({ value: current, quoted: tokenQuoted });
  }
  return { ok: true, tokens };
}

export function tokenizeArgs(
  input: string,
): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const res = tokenizeArgsDetailed(input);
  if (!res.ok) return res;
  return { ok: true, tokens: res.tokens.map((t) => t.value) };
}

function parsePositiveInt(
  raw: string | undefined,
  flag: string,
): ParseResult<number> {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return { ok: false, error: `${flag} requires a positive integer` };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    return { ok: false, error: `${flag} requires a positive integer` };
  }
  return { ok: true, value: n };
}

function parseClearablePositiveInt(
  raw: string | undefined,
  flag: string,
  max?: number,
): ParseResult<number | null> {
  const errMsg =
    max !== undefined
      ? `${flag} requires an integer between 1 and ${max} or none/unlimited`
      : `${flag} requires a positive integer or none/unlimited`;
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: errMsg,
    };
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "unlimited") {
    return { ok: true, value: null };
  }
  if (!/^\d+$/.test(trimmed)) {
    return {
      ok: false,
      error: errMsg,
    };
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1 || (max !== undefined && n > max)) {
    return {
      ok: false,
      error: errMsg,
    };
  }
  return { ok: true, value: n };
}

function parseClearablePositiveNumber(
  raw: string | undefined,
  flag: string,
): ParseResult<number | null> {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a positive number or none/unlimited`,
    };
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (lower === "none" || lower === "unlimited") {
    return { ok: true, value: null };
  }
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n <= 0) {
    return {
      ok: false,
      error: `${flag} requires a positive number or none/unlimited`,
    };
  }
  return { ok: true, value: n };
}

function splitList(raw: string, delimiter: string): string[] {
  return raw
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const VALID_PROPOSAL_POLICY_SET = new Set<string>(VALID_PROPOSAL_POLICIES);
const VALID_WORKER_MODE_SET = new Set<string>(VALID_WORKER_MODES);

function parseEnumFlag<T extends string>(
  raw: string | undefined,
  flag: string,
  allowed: readonly T[],
  allowedSet: ReadonlySet<string>,
): ParseResult<T> {
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      error: `${flag} requires a value: ${allowed.join(" or ")}`,
    };
  }
  if (!allowedSet.has(raw)) {
    return {
      ok: false,
      error: `Invalid ${flag} "${raw}". Expected one of: ${allowed.join(", ")}`,
    };
  }
  return { ok: true, value: raw as T };
}

const ROLE_MODEL_FLAGS: Readonly<Record<string, TroopRole>> = Object.freeze({
  "--scout-model": "troop-scout",
  "--worker-model": "troop-worker",
  "--verifier-model": "troop-verifier",
});

const ROLE_THINKING_FLAGS: Readonly<Record<string, TroopRole>> = Object.freeze({
  "--scout-thinking": "troop-scout",
  "--worker-thinking": "troop-worker",
  "--verifier-thinking": "troop-verifier",
});

function applyRoleModelFlag(
  configOverrides: Partial<RunConfig>,
  role: TroopRole,
  flag: string,
  raw: string | undefined,
): { ok: true } | { ok: false; error: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a model specification (e.g. provider/model, provider/model:high, or inherit)`,
    };
  }
  let spec;
  try {
    spec = parseModelThinkingSpec(raw);
  } catch (err) {
    return {
      ok: false,
      error: `${flag}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  configOverrides.roleModels = configOverrides.roleModels ?? {};
  const existing: RoleModelOverride = {
    ...(configOverrides.roleModels[role] ?? {}),
  };
  if (spec.clear) {
    existing.model = undefined;
  } else {
    existing.model = spec.model;
    if (spec.thinking !== undefined) {
      existing.thinking = spec.thinking;
    }
  }
  configOverrides.roleModels[role] = existing;
  return { ok: true };
}

function applyRoleThinkingFlag(
  configOverrides: Partial<RunConfig>,
  role: TroopRole,
  flag: string,
  raw: string | undefined,
): { ok: true } | { ok: false; error: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a thinking level (${VALID_THINKING_LEVELS.join("|")}|inherit)`,
    };
  }
  const lower = raw.trim().toLowerCase();
  configOverrides.roleModels = configOverrides.roleModels ?? {};
  const existing: RoleModelOverride = {
    ...(configOverrides.roleModels[role] ?? {}),
  };
  if (lower === "inherit" || lower === "none") {
    existing.thinking = undefined;
    configOverrides.roleModels[role] = existing;
    return { ok: true };
  }
  if (!isValidThinkingLevel(lower)) {
    return {
      ok: false,
      error: `Invalid ${flag} "${raw}". Expected one of: ${VALID_THINKING_LEVELS.join(", ")}, or inherit/none`,
    };
  }
  existing.thinking = lower;
  configOverrides.roleModels[role] = existing;
  return { ok: true };
}

const TOOL_BUDGET_FLAGS: Readonly<
  Record<string, "scoutToolBudget" | "verifierToolBudget">
> = Object.freeze({
  "--scout-tool-budget": "scoutToolBudget",
  "--verifier-tool-budget": "verifierToolBudget",
});

function applyToolBudgetFlag(
  configOverrides: Partial<RunConfig>,
  field: "scoutToolBudget" | "verifierToolBudget",
  flag: string,
  raw: string | undefined,
): { ok: true } | { ok: false; error: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return {
      ok: false,
      error: `${flag} requires a tool budget (<soft>/<hard>, <hard>, or none/unlimited)`,
    };
  }
  let parsed;
  try {
    parsed = parseToolBudgetValue(raw, field);
  } catch (err) {
    return {
      ok: false,
      error: `${flag}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  configOverrides[field] = parsed ?? undefined;
  return { ok: true };
}

function splitFlagEquals(tok: string): { flag: string; inlineValue?: string } {
  const eq = tok.indexOf("=");
  if (eq === -1) return { flag: tok };
  return { flag: tok.slice(0, eq), inlineValue: tok.slice(eq + 1) };
}

function parsePlanOrRun(
  sub: "default" | "plan" | "run",
  rest: readonly DetailedToken[],
): TroopCommand {
  const configOverrides: Partial<RunConfig> = {};
  const goalParts: string[] = [];
  let yes = sub === "default";
  let forcePlan = sub === "plan";

  for (let i = 0; i < rest.length; i++) {
    const { value: tok, quoted } = rest[i];
    if (quoted) {
      goalParts.push(tok);
      continue;
    }
    const { flag, inlineValue } = splitFlagEquals(tok);
    const readInlineOrNext = (): string | undefined =>
      inlineValue !== undefined ? inlineValue : rest[++i]?.value;

    if (flag === "--concurrency") {
      const parsed = parsePositiveInt(readInlineOrNext(), "--concurrency");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxConcurrency = parsed.value;
    } else if (flag === "--max-budget") {
      const parsed = parseClearablePositiveNumber(
        readInlineOrNext(),
        "--max-budget",
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxBudgetUsd = parsed.value ?? undefined;
    } else if (flag === "--max-spawns") {
      const parsed = parseClearablePositiveInt(
        readInlineOrNext(),
        "--max-spawns",
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxTotalSpawns = parsed.value ?? undefined;
    } else if (flag === "--subagent-timeout") {
      const parsed = parseClearablePositiveInt(
        readInlineOrNext(),
        "--subagent-timeout",
        MAX_SUBAGENT_TIMEOUT_MS,
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.subagentTimeoutMs = parsed.value ?? undefined;
    } else if (tok === "--no-verifier") {
      configOverrides.requireFreshVerifier = false;
    } else if (sub !== "plan" && tok === "--plan") {
      forcePlan = true;
      yes = false;
    } else if (sub !== "plan" && tok === "--no-apply") {
      configOverrides.autoApply = false;
    } else if (sub !== "plan" && tok === "--apply") {
      configOverrides.autoApply = true;
    } else if (flag === "--proposal-policy") {
      const parsed = parseEnumFlag<ProposalPolicy>(
        readInlineOrNext(),
        "--proposal-policy",
        VALID_PROPOSAL_POLICIES,
        VALID_PROPOSAL_POLICY_SET,
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.proposalPolicy = parsed.value;
    } else if (flag === "--worker-mode") {
      const parsed = parseEnumFlag<WorkerExecutionMode>(
        readInlineOrNext(),
        "--worker-mode",
        VALID_WORKER_MODES,
        VALID_WORKER_MODE_SET,
      );
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.workerExecutionMode = parsed.value;
    } else if (Object.hasOwn(TOOL_BUDGET_FLAGS, flag)) {
      const res = applyToolBudgetFlag(
        configOverrides,
        TOOL_BUDGET_FLAGS[flag],
        flag,
        readInlineOrNext(),
      );
      if (!res.ok) return { kind: "error", message: res.error };
    } else if (Object.hasOwn(ROLE_MODEL_FLAGS, flag)) {
      const res = applyRoleModelFlag(
        configOverrides,
        ROLE_MODEL_FLAGS[flag],
        flag,
        readInlineOrNext(),
      );
      if (!res.ok) return { kind: "error", message: res.error };
    } else if (Object.hasOwn(ROLE_THINKING_FLAGS, flag)) {
      const res = applyRoleThinkingFlag(
        configOverrides,
        ROLE_THINKING_FLAGS[flag],
        flag,
        readInlineOrNext(),
      );
      if (!res.ok) return { kind: "error", message: res.error };
    } else if (sub !== "plan" && (tok === "--yes" || tok === "-y")) {
      yes = true;
    } else if (tok.startsWith("-")) {
      const cmdLabel = sub === "default" ? "/troop" : `/troop ${sub}`;
      return { kind: "error", message: `Unknown flag "${tok}" for ${cmdLabel}` };
    } else {
      goalParts.push(tok);
    }
  }

  const goal = goalParts.join(" ").trim();
  if (!goal) {
    const usage =
      sub === "default"
        ? `Usage: /troop "<goal>" [--plan] [--no-apply] ${PLAN_RUN_COMMON_FLAGS}`
        : `Usage: /troop ${sub} <goal>${sub === "run" ? " [--yes] [--plan] [--no-apply]" : ""} ${PLAN_RUN_COMMON_FLAGS}`;
    return { kind: "error", message: usage };
  }

  if (forcePlan) {
    return { kind: "plan", goal, configOverrides };
  }
  return { kind: "run", goal, yes, configOverrides };
}

function extractConfigureScope(
  tail: readonly string[],
  action: "set" | "unset" | "reset",
  usage: string,
):
  | { ok: true; scope: "global" | "project"; positionals: string[] }
  | { ok: false; error: string } {
  let scope: "global" | "project" = "global";
  const positionals: string[] = [];
  for (const tok of tail) {
    if (tok === "--project") {
      scope = "project";
    } else if (tok === "--global") {
      scope = "global";
    } else if (action === "reset") {
      return {
        ok: false,
        error: `Unknown argument "${tok}" for /troop configure reset. ${usage}`,
      };
    } else if (
      tok.startsWith("-") &&
      (action === "unset" || positionals.length === 0)
    ) {
      return {
        ok: false,
        error: `Unknown flag "${tok}" for /troop configure ${action}. ${usage}`,
      };
    } else {
      positionals.push(tok);
    }
  }
  return { ok: true, scope, positionals };
}

function parseConfigureCommand(rest: readonly string[]): TroopCommand {
  const usage =
    "Usage: /troop configure [show | set <key> <value> [--project] | unset <key> [--project] | reset [--project]]";
  if (rest.length === 0) {
    return { kind: "configure", action: "wizard" };
  }

  const [action, ...tail] = rest;
  if (action === "wizard" || action === "show") {
    if (tail.length > 0) return { kind: "error", message: usage };
    return { kind: "configure", action };
  }

  if (action === "set" || action === "unset" || action === "reset") {
    const parsed = extractConfigureScope(tail, action, usage);
    if (!parsed.ok) return { kind: "error", message: parsed.error };
    const { scope, positionals } = parsed;

    if (action === "reset") {
      return { kind: "configure", action: "reset", scope };
    }
    if (action === "unset") {
      if (positionals.length !== 1) return { kind: "error", message: usage };
      return { kind: "configure", action: "unset", key: positionals[0], scope };
    }
    if (positionals.length < 2) return { kind: "error", message: usage };
    const [key, ...valueParts] = positionals;
    return {
      kind: "configure",
      action: "set",
      key,
      value: valueParts.join(" "),
      scope,
    };
  }

  return {
    kind: "error",
    message: `Unknown /troop configure action "${action}". ${usage}`,
  };
}

function parseProposalsCommand(rest: readonly string[]): TroopCommand {
  const usage =
    "Usage: /troop proposals [approve <proposalId> [--deps <csv>] [--blocks <csv>] [--paths <csv>] | reject <proposalId> [reason...]]";
  if (rest.length === 0) {
    return { kind: "proposals", action: "list" };
  }

  const [action, ...tail] = rest;
  if (action === "list") {
    if (tail.length > 0) return { kind: "error", message: usage };
    return { kind: "proposals", action: "list" };
  }

  if (action === "approve") {
    let proposalId: string | undefined;
    let dependsOn: string[] | undefined;
    let blocks: string[] | undefined;
    let ownedPaths: string[] | undefined;

    for (let i = 0; i < tail.length; i++) {
      const tok = tail[i];
      const { flag, inlineValue } = splitFlagEquals(tok);
      if (flag === "--deps" || flag === "--blocks" || flag === "--paths") {
        const val = inlineValue !== undefined ? inlineValue : tail[++i];
        if (val === undefined || val.startsWith("-")) {
          const msg =
            flag === "--paths"
              ? "--paths requires comma-separated owned paths"
              : `${flag} requires comma-separated task IDs (or "" to clear)`;
          return { kind: "error", message: msg };
        }
        const items = splitList(val, ",");
        if (flag === "--paths") {
          if (items.length === 0) {
            return {
              kind: "error",
              message: "--paths requires at least one owned path",
            };
          }
          ownedPaths = items;
        } else if (flag === "--deps") {
          dependsOn = items;
        } else {
          blocks = items;
        }
      } else if (tok.startsWith("-")) {
        return {
          kind: "error",
          message: `Unknown flag "${tok}" for /troop proposals approve. ${usage}`,
        };
      } else if (!proposalId) {
        proposalId = tok;
      } else {
        return { kind: "error", message: usage };
      }
    }

    if (!proposalId) {
      return { kind: "error", message: usage };
    }

    const cmd: Extract<TroopCommand, { kind: "proposals"; action: "approve" }> =
      {
        kind: "proposals",
        action: "approve",
        proposalId,
      };
    if (dependsOn !== undefined) cmd.dependsOn = dependsOn;
    if (blocks !== undefined) cmd.blocks = blocks;
    if (ownedPaths !== undefined) cmd.ownedPaths = ownedPaths;
    return cmd;
  }

  if (action === "reject") {
    if (tail.length === 0 || tail[0].startsWith("-")) {
      return { kind: "error", message: usage };
    }
    const proposalId = tail[0];
    const reason = tail.slice(1).join(" ").trim();
    return reason
      ? { kind: "proposals", action: "reject", proposalId, reason }
      : { kind: "proposals", action: "reject", proposalId };
  }

  return {
    kind: "error",
    message: `Unknown /troop proposals action "${action}". ${usage}`,
  };
}

function parseAmendCommand(rest: readonly string[]): TroopCommand {
  let manual = false;
  const feedbackParts: string[] = [];
  let afterDoubleDash = false;

  for (const tok of rest) {
    if (!afterDoubleDash && tok === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok === "--manual") {
      manual = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith("-") && tok.length > 1) {
      return {
        kind: "error",
        message: `Unknown flag "${tok}" for /troop amend. Usage: /troop amend [--manual] [feedback...]`,
      };
    }
    feedbackParts.push(tok);
  }

  const feedback = feedbackParts.join(" ").trim();
  return feedback
    ? { kind: "amend", manual, feedback }
    : { kind: "amend", manual };
}

function parseSteerCommand(rest: readonly string[]): TroopCommand {
  const usage = "Usage: /troop steer <taskId> <message...>";
  if (rest.length === 0) {
    return { kind: "error", message: usage };
  }
  if (rest[0].startsWith("-")) {
    return {
      kind: "error",
      message: `Unknown flag "${rest[0]}" for /troop steer. ${usage}`,
    };
  }
  const taskId = rest[0];
  const message = rest.slice(1).join(" ").trim();
  if (!message) {
    return { kind: "error", message: usage };
  }
  return { kind: "steer", taskId, message };
}

function parseAddTaskCommand(rest: readonly string[]): TroopCommand {
  let id: string | undefined;
  let beforeTaskId: string | undefined;
  let title: string | undefined;
  let description: string | undefined;
  let ownedPaths: string[] = [];
  let dependsOn: string[] = [];
  let acceptanceCriteria: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    const nextVal = (): string | undefined => rest[++i];
    if (tok === "--id") {
      id = nextVal();
      if (!id) return { kind: "error", message: "--id requires a value" };
    } else if (tok === "--before") {
      beforeTaskId = nextVal();
      if (!beforeTaskId) {
        return { kind: "error", message: "--before requires a taskId" };
      }
    } else if (tok === "--title") {
      title = nextVal();
      if (!title) return { kind: "error", message: "--title requires a value" };
    } else if (tok === "--description") {
      description = nextVal();
      if (!description) {
        return { kind: "error", message: "--description requires a value" };
      }
    } else if (tok === "--paths") {
      const val = nextVal();
      if (!val) {
        return {
          kind: "error",
          message: "--paths requires comma-separated paths",
        };
      }
      ownedPaths = splitList(val, ",");
    } else if (tok === "--deps") {
      const val = nextVal();
      if (val === undefined) {
        return {
          kind: "error",
          message: "--deps requires comma-separated task IDs",
        };
      }
      dependsOn = splitList(val, ",");
    } else if (tok === "--criteria") {
      const val = nextVal();
      if (!val) {
        return {
          kind: "error",
          message: "--criteria requires semicolon-separated criteria",
        };
      }
      acceptanceCriteria = splitList(val, ";");
    } else {
      return {
        kind: "error",
        message: `Unknown argument "${tok}" for /troop add-task`,
      };
    }
  }

  if (!title || ownedPaths.length === 0) {
    return {
      kind: "error",
      message:
        'Usage: /troop add-task [--before <taskId>] --title "<t>" --paths "<p1,p2>" [--deps "<d1,d2>"] [--criteria "<c1;c2>"] [--description "<d>"]',
    };
  }

  const cmd: Extract<TroopCommand, { kind: "add-task" }> = {
    kind: "add-task",
    title,
    description: description ?? title,
    ownedPaths,
    dependsOn,
    acceptanceCriteria:
      acceptanceCriteria.length > 0 ? acceptanceCriteria : [title],
  };
  if (id !== undefined) cmd.id = id;
  if (beforeTaskId !== undefined) cmd.beforeTaskId = beforeTaskId;
  return cmd;
}

const VALID_APPLY_MODES = new Set<ApplyIntegrationMode | "auto">([
  "auto",
  "ff",
  "merge",
  "cherry-pick",
  "branch",
]);

const ZERO_ARG_COMMANDS = new Set<
  "review" | "approve" | "status" | "diagnose" | "abort" | "undo"
>(["review", "approve", "status", "diagnose", "abort", "undo"]);

export function parseTroopCommand(args: string): TroopCommand {
  const tokenized = tokenizeArgsDetailed(args.trim());
  if (!tokenized.ok) {
    return { kind: "error", message: tokenized.error };
  }

  const tokens = tokenized.tokens;
  if (tokens.length === 0) {
    return { kind: "help" };
  }

  const [first, ...restDetailed] = tokens;
  if (first.quoted) {
    return parsePlanOrRun("default", tokens);
  }

  const sub = first.value;
  const rest = restDetailed.map((t) => t.value);

  if (
    ZERO_ARG_COMMANDS.has(
      sub as "review" | "approve" | "status" | "diagnose" | "abort" | "undo",
    )
  ) {
    if (rest.length > 0) {
      return { kind: "error", message: `Usage: /troop ${sub}` };
    }
    return {
      kind: sub as
        | "review"
        | "approve"
        | "status"
        | "diagnose"
        | "abort"
        | "undo",
    };
  }

  switch (sub) {
    case "help":
    case "--help":
    case "-h": {
      if (rest.length === 0) {
        return { kind: "help" };
      }
      if (rest.length === 1 && (rest[0] === "--all" || rest[0] === "-a")) {
        return { kind: "help", all: true };
      }
      return { kind: "error", message: "Usage: /troop help [--all]" };
    }

    case "stop":
    case "exit": {
      let force = false;
      for (const tok of rest) {
        if (tok === "--force" || tok === "-f") {
          force = true;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop stop. Usage: /troop stop [--force]`,
          };
        }
      }
      return { kind: "stop", force };
    }

    case "plan":
    case "run":
      return parsePlanOrRun(sub, restDetailed);

    case "configure":
      return parseConfigureCommand(rest);

    case "inspect":
      if (rest.length !== 1 || rest[0].startsWith("-")) {
        return { kind: "error", message: "Usage: /troop inspect <taskId>" };
      }
      return { kind: "inspect", taskId: rest[0] };

    case "logs": {
      if (rest.length === 0) {
        return { kind: "logs" };
      }
      if (rest.length > 1) {
        return { kind: "error", message: "Usage: /troop logs [limit]" };
      }
      const parsed = parsePositiveInt(rest[0], "limit");
      if (!parsed.ok) {
        return {
          kind: "error",
          message:
            "Usage: /troop logs [limit] (limit must be an integer between 1 and 200)",
        };
      }
      return { kind: "logs", limit: Math.min(parsed.value, 200) };
    }

    case "diff":
      if (rest.length > 1 || (rest[0] && rest[0].startsWith("-"))) {
        return { kind: "error", message: "Usage: /troop diff [taskId]" };
      }
      return rest[0] ? { kind: "diff", taskId: rest[0] } : { kind: "diff" };

    case "apply": {
      if (rest.length === 0) {
        return { kind: "apply" };
      }
      const mode = rest[0] as ApplyIntegrationMode | "auto";
      if (!VALID_APPLY_MODES.has(mode)) {
        return {
          kind: "error",
          message: `Invalid apply mode "${rest[0]}". Expected one of: auto, ff, merge, cherry-pick, branch`,
        };
      }
      if (rest.length > 2) {
        return {
          kind: "error",
          message:
            "Usage: /troop apply [auto|ff|merge|cherry-pick|branch] [branchName]",
        };
      }
      return rest[1]
        ? { kind: "apply", mode, branchName: rest[1] }
        : { kind: "apply", mode };
    }

    case "pause": {
      let stopActive = false;
      for (const tok of rest) {
        if (tok === "--stop-active") {
          stopActive = true;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop pause. Usage: /troop pause [--stop-active]`,
          };
        }
      }
      return { kind: "pause", stopActive };
    }

    case "resume": {
      let maxBudgetUsd: number | null | undefined;
      let maxTotalSpawns: number | null | undefined;
      let worktreeSetupCommand: string | undefined;
      for (let i = 0; i < restDetailed.length; i++) {
        const { value: tok } = restDetailed[i];
        const { flag, inlineValue } = splitFlagEquals(tok);
        if (flag === "--max-budget") {
          const raw =
            inlineValue !== undefined ? inlineValue : restDetailed[++i]?.value;
          const parsed = parseClearablePositiveNumber(raw, "--max-budget");
          if (!parsed.ok) return { kind: "error", message: parsed.error };
          maxBudgetUsd = parsed.value;
        } else if (flag === "--max-spawns") {
          const raw =
            inlineValue !== undefined ? inlineValue : restDetailed[++i]?.value;
          const parsed = parseClearablePositiveInt(raw, "--max-spawns");
          if (!parsed.ok) return { kind: "error", message: parsed.error };
          maxTotalSpawns = parsed.value;
        } else if (flag === "--worktree-setup") {
          let raw: string | undefined;
          if (inlineValue !== undefined) {
            raw = inlineValue;
          } else {
            const nextTok = restDetailed[++i];
            if (!nextTok || (!nextTok.quoted && nextTok.value.startsWith("--"))) {
              return {
                kind: "error",
                message: "--worktree-setup requires a non-empty command",
              };
            }
            raw = nextTok.value;
          }
          const trimmed = raw.trim();
          if (!trimmed) {
            return {
              kind: "error",
              message: "--worktree-setup requires a non-empty command",
            };
          }
          worktreeSetupCommand = trimmed;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop resume`,
          };
        }
      }
      const cmd: TroopCommand = { kind: "resume" };
      if (maxBudgetUsd !== undefined) cmd.maxBudgetUsd = maxBudgetUsd;
      if (maxTotalSpawns !== undefined) cmd.maxTotalSpawns = maxTotalSpawns;
      if (worktreeSetupCommand !== undefined) {
        cmd.worktreeSetupCommand = worktreeSetupCommand;
      }
      return cmd;
    }

    case "retry":
      if (rest.length !== 1 || rest[0].startsWith("-")) {
        return { kind: "error", message: "Usage: /troop retry <taskId>" };
      }
      return { kind: "retry", taskId: rest[0] };

    case "skip": {
      let taskId: string | undefined;
      let unblockDependents = false;
      for (const tok of rest) {
        if (tok === "--unblock-dependents") {
          unblockDependents = true;
        } else if (tok.startsWith("-")) {
          return {
            kind: "error",
            message: `Unknown flag "${tok}" for /troop skip`,
          };
        } else if (!taskId) {
          taskId = tok;
        } else {
          return {
            kind: "error",
            message: "Usage: /troop skip <taskId> [--unblock-dependents]",
          };
        }
      }
      if (!taskId) {
        return {
          kind: "error",
          message: "Usage: /troop skip <taskId> [--unblock-dependents]",
        };
      }
      return { kind: "skip", taskId, unblockDependents };
    }

    case "add-task":
      return parseAddTaskCommand(rest);

    case "proposals":
      return parseProposalsCommand(rest);

    case "amend":
      return parseAmendCommand(rest);

    case "steer":
      return parseSteerCommand(rest);

    case "fail": {
      const reason = rest.join(" ").trim();
      return reason ? { kind: "fail", reason } : { kind: "fail" };
    }

    case "clean": {
      let deleteBranches = false;
      for (const tok of rest) {
        if (tok === "--delete-branches") {
          deleteBranches = true;
        } else {
          return {
            kind: "error",
            message: `Unknown argument "${tok}" for /troop clean. Usage: /troop clean [--delete-branches]`,
          };
        }
      }
      return { kind: "clean", deleteBranches };
    }

    default:
      if (tokens.length === 1 && !sub.startsWith("-")) {
        return {
          kind: "error",
          message: `Unknown /troop subcommand "${sub}". Run /troop help for available commands, or wrap a one-word goal in quotes: /troop "${sub}"`,
        };
      }
      return parsePlanOrRun("default", tokens);
  }
}

export function formatHelpText(opts?: { all?: boolean }): string {
  const allSpecByName = new Map(
    TROOP_ALL_SUBCOMMAND_SPECS.map((s) => [s.name, s]),
  );
  const lines = [
    "pi-troop — live multi-agent swarm orchestration",
    "",
    "Quick start:",
    '  /troop "<goal>" [--plan] [--no-apply] [--max-budget <usd|none>] [--concurrency <n>]',
    "    Scout, run the swarm to completion, auto-apply changes, and summarize results",
    "  /troop",
    "    Open contextual actions hub (when a run exists) or show this help",
    "",
    "Live chat orchestration:",
    "  While a swarm runs (or after it completes/pauses), just talk naturally in Pi chat",
    "  to inspect status, steer workers, raise budget, approve proposals, undo, or follow up.",
    "",
    "Primary commands:",
  ];

  const pushSpecs = (names: readonly string[]) => {
    for (const name of names) {
      const spec = allSpecByName.get(name);
      if (!spec) continue;
      lines.push(`  ${spec.usage}`);
      lines.push(`    ${spec.description}`);
    }
  };

  pushSpecs(TROOP_SUBCOMMAND_SPECS.map((s) => s.name));

  if (opts?.all) {
    lines.push("", "Advanced / compatibility commands:");
    pushSpecs([
      "plan",
      "run",
      "review",
      "approve",
      "inspect",
      "logs",
      "apply",
      "pause",
      "resume",
      "proposals",
      "amend",
      "steer",
      "add-task",
      "diagnose",
      "retry",
      "skip",
      "fail",
      "abort",
      "clean",
    ]);
  } else {
    lines.push(
      "",
      "Run /troop help --all to see all advanced and legacy compatibility subcommands.",
    );
  }

  return lines.join("\n");
}
