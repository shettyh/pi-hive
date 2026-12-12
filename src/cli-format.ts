import type {
  ApplyAmendmentResult,
  ContractAmendmentDraft,
  PauseReason,
  ProposalPolicy,
  ProposalSpliceDiagnostics,
  RoleModelOverride,
  RunConfig,
  ScoutDraft,
  ScoutTaskDraft,
  SwarmRun,
  TaskNode,
  TroopRole,
  WorkerExecutionMode,
} from "./types.ts";
import {
  VALID_THINKING_LEVELS,
  getEffectiveConfigValue,
  isValidThinkingLevel,
  parseModelThinkingSpec,
  type ConfigSource,
  type ConfigurableKey,
  type EffectiveConfigResult,
  type UntrustedProjectShellCommands,
} from "./user-config.ts";
import type { ApplyIntegrationMode } from "./worktree.ts";

export interface TroopStatusSnapshotLike {
  run: SwarmRun;
  tasks: TaskNode[];
  blackboardCount: number;
  contractsMarkdown: string;
  activeWorkers: number;
  mergeQueueDepth: number;
  pendingProposalsCount?: number;
  pendingContractBlockersCount?: number;
  draftTaskCount?: number;
}

export interface SubcommandSpec {
  name: string;
  usage: string;
  description: string;
}

export const TROOP_SUBCOMMAND_SPECS: readonly SubcommandSpec[] = Object.freeze([
  {
    name: "plan",
    usage:
      "/troop plan <goal> [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier] [--proposal-policy <human_gate|auto_admit>] [--worker-mode <delegation|rpc_detached>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>] [--scout-thinking <lvl>] [--worker-thinking <lvl>] [--verifier-thinking <lvl>]",
    description: "Scout repo, review/edit contracts, and start swarm on approval",
  },
  {
    name: "run",
    usage:
      "/troop run <goal> [--yes] [--no-apply] [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier] [--proposal-policy <human_gate|auto_admit>] [--worker-mode <delegation|rpc_detached>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>] [--scout-thinking <lvl>] [--worker-thinking <lvl>] [--verifier-thinking <lvl>]",
    description: "Scout, review/freeze contracts, run swarm to completion, and apply to branch",
  },
  {
    name: "review",
    usage: "/troop review",
    description: "Re-open interactive contract review for a pending contract_review run",
  },
  {
    name: "approve",
    usage: "/troop approve",
    description: "Approve and freeze the current contract_review draft and start the swarm",
  },
  {
    name: "configure",
    usage:
      "/troop configure [show | set <key> <value> [--project] | unset <key> [--project] | reset [--project]]",
    description:
      "Configure global (~/.pi/agent/troop.json) or project (.pi/troop.json) defaults and role models",
  },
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
    name: "apply",
    usage: "/troop apply [ff|merge|cherry-pick|branch] [branchName]",
    description: "Land a completed run's integration branch",
  },
  {
    name: "pause",
    usage: "/troop pause [--stop-active]",
    description: "Pause dispatching (drains active workers unless --stop-active)",
  },
  {
    name: "resume",
    usage: "/troop resume [--max-budget <usd>] [--max-spawns <n>]",
    description: "Resume a paused swarm run (optionally raising budget/spawn caps)",
  },
  {
    name: "retry",
    usage: "/troop retry <taskId>",
    description: "Reset retry budget and re-queue a failed or paused task",
  },
  {
    name: "skip",
    usage: "/troop skip <taskId> [--unblock-dependents]",
    description: "Skip a task (blocks dependents unless --unblock-dependents)",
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
    description: "Run read-only scout diagnosis on final_verify_failed or verifier_escalation",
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
      "Send a live steering message to a running detached worker (rpc_detached mode)",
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
  {
    name: "help",
    usage: "/troop help",
    description: "Show /troop command help",
  },
]);

export type TroopCommand =
  | { kind: "help" }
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
  | { kind: "diff"; taskId?: string }
  | { kind: "apply"; mode?: ApplyIntegrationMode; branchName?: string }
  | { kind: "pause"; stopActive: boolean }
  | { kind: "resume"; maxBudgetUsd?: number; maxTotalSpawns?: number }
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
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    return { ok: false, error: `${flag} requires a positive integer` };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    return { ok: false, error: `${flag} requires a positive integer` };
  }
  return { ok: true, value: n };
}

function parsePositiveNumber(
  raw: string | undefined,
  flag: string,
): { ok: true; value: number } | { ok: false; error: string } {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: false, error: `${flag} requires a positive number` };
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return { ok: false, error: `${flag} requires a positive number` };
  }
  return { ok: true, value: n };
}

function splitList(raw: string, delimiter: string): string[] {
  return raw
    .split(delimiter)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const VALID_PROPOSAL_POLICIES = new Set<ProposalPolicy>([
  "human_gate",
  "auto_admit",
]);

const VALID_WORKER_MODES = new Set<WorkerExecutionMode>([
  "delegation",
  "rpc_detached",
]);

function parseProposalPolicy(
  raw: string | undefined,
): { ok: true; value: ProposalPolicy } | { ok: false; error: string } {
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      error: "--proposal-policy requires a value: human_gate or auto_admit",
    };
  }
  if (!VALID_PROPOSAL_POLICIES.has(raw as ProposalPolicy)) {
    return {
      ok: false,
      error: `Invalid --proposal-policy "${raw}". Expected one of: human_gate, auto_admit`,
    };
  }
  return { ok: true, value: raw as ProposalPolicy };
}

function parseWorkerMode(
  raw: string | undefined,
): { ok: true; value: WorkerExecutionMode } | { ok: false; error: string } {
  if (raw === undefined || raw.length === 0) {
    return {
      ok: false,
      error: "--worker-mode requires a value: delegation or rpc_detached",
    };
  }
  if (!VALID_WORKER_MODES.has(raw as WorkerExecutionMode)) {
    return {
      ok: false,
      error: `Invalid --worker-mode "${raw}". Expected one of: delegation, rpc_detached`,
    };
  }
  return { ok: true, value: raw as WorkerExecutionMode };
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

  for (let i = 0; i < rest.length; i++) {
    const { value: tok, quoted } = rest[i];
    if (quoted) {
      goalParts.push(tok);
      continue;
    }
    const { flag, inlineValue } = splitFlagEquals(tok);
    if (tok === "--concurrency") {
      const parsed = parsePositiveInt(rest[++i]?.value, "--concurrency");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxConcurrency = parsed.value;
    } else if (tok === "--max-budget") {
      const parsed = parsePositiveNumber(rest[++i]?.value, "--max-budget");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxBudgetUsd = parsed.value;
    } else if (tok === "--max-spawns") {
      const parsed = parsePositiveInt(rest[++i]?.value, "--max-spawns");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxTotalSpawns = parsed.value;
    } else if (tok === "--no-verifier") {
      configOverrides.requireFreshVerifier = false;
    } else if (sub !== "plan" && tok === "--no-apply") {
      configOverrides.autoApply = false;
    } else if (sub !== "plan" && tok === "--apply") {
      configOverrides.autoApply = true;
    } else if (tok === "--proposal-policy") {
      const parsed = parseProposalPolicy(rest[++i]?.value);
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.proposalPolicy = parsed.value;
    } else if (tok.startsWith("--proposal-policy=")) {
      const parsed = parseProposalPolicy(tok.slice("--proposal-policy=".length));
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.proposalPolicy = parsed.value;
    } else if (tok === "--worker-mode") {
      const parsed = parseWorkerMode(rest[++i]?.value);
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.workerExecutionMode = parsed.value;
    } else if (tok.startsWith("--worker-mode=")) {
      const parsed = parseWorkerMode(tok.slice("--worker-mode=".length));
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.workerExecutionMode = parsed.value;
    } else if (flag in ROLE_MODEL_FLAGS) {
      const rawVal = inlineValue !== undefined ? inlineValue : rest[++i]?.value;
      const res = applyRoleModelFlag(
        configOverrides,
        ROLE_MODEL_FLAGS[flag],
        flag,
        rawVal,
      );
      if (!res.ok) return { kind: "error", message: res.error };
    } else if (flag in ROLE_THINKING_FLAGS) {
      const rawVal = inlineValue !== undefined ? inlineValue : rest[++i]?.value;
      const res = applyRoleThinkingFlag(
        configOverrides,
        ROLE_THINKING_FLAGS[flag],
        flag,
        rawVal,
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
    const flagsSummary =
      "[--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier] [--proposal-policy <human_gate|auto_admit>] [--worker-mode <delegation|rpc_detached>] [--scout-model <m[:t]>] [--worker-model <m[:t]>] [--verifier-model <m[:t]>] [--scout-thinking <lvl>] [--worker-thinking <lvl>] [--verifier-thinking <lvl>]";
    const usage =
      sub === "default"
        ? `Usage: /troop "<goal>" [--no-apply] ${flagsSummary}`
        : `Usage: /troop ${sub} <goal>${sub === "run" ? " [--yes] [--no-apply]" : ""} ${flagsSummary}`;
    return { kind: "error", message: usage };
  }

  if (sub === "plan") {
    return { kind: "plan", goal, configOverrides };
  }
  return { kind: "run", goal, yes, configOverrides };
}

function parseConfigureCommand(rest: readonly string[]): TroopCommand {
  const usage =
    "Usage: /troop configure [show | set <key> <value> [--project] | unset <key> [--project] | reset [--project]]";
  if (rest.length === 0) {
    return { kind: "configure", action: "wizard" };
  }

  const [action, ...tail] = rest;
  if (action === "wizard") {
    if (tail.length > 0) {
      return { kind: "error", message: usage };
    }
    return { kind: "configure", action: "wizard" };
  }

  if (action === "show") {
    if (tail.length > 0) {
      return { kind: "error", message: usage };
    }
    return { kind: "configure", action: "show" };
  }

  if (action === "set") {
    let scope: "global" | "project" = "global";
    const positionals: string[] = [];
    for (const tok of tail) {
      if (tok === "--project") {
        scope = "project";
      } else if (tok === "--global") {
        scope = "global";
      } else if (positionals.length === 0 && tok.startsWith("-")) {
        return {
          kind: "error",
          message: `Unknown flag "${tok}" for /troop configure set. ${usage}`,
        };
      } else {
        positionals.push(tok);
      }
    }
    if (positionals.length < 2) {
      return { kind: "error", message: usage };
    }
    const [key, ...valueParts] = positionals;
    const value = valueParts.join(" ");
    return { kind: "configure", action: "set", key, value, scope };
  }

  if (action === "unset") {
    let scope: "global" | "project" = "global";
    let key: string | undefined;
    for (const tok of tail) {
      if (tok === "--project") {
        scope = "project";
      } else if (tok === "--global") {
        scope = "global";
      } else if (tok.startsWith("-")) {
        return {
          kind: "error",
          message: `Unknown flag "${tok}" for /troop configure unset. ${usage}`,
        };
      } else if (!key) {
        key = tok;
      } else {
        return { kind: "error", message: usage };
      }
    }
    if (!key) {
      return { kind: "error", message: usage };
    }
    return { kind: "configure", action: "unset", key, scope };
  }

  if (action === "reset") {
    let scope: "global" | "project" = "global";
    for (const tok of tail) {
      if (tok === "--project") {
        scope = "project";
      } else if (tok === "--global") {
        scope = "global";
      } else {
        return {
          kind: "error",
          message: `Unknown argument "${tok}" for /troop configure reset. ${usage}`,
        };
      }
    }
    return { kind: "configure", action: "reset", scope };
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
    if (tail.length > 0) {
      return { kind: "error", message: usage };
    }
    return { kind: "proposals", action: "list" };
  }

  if (action === "approve") {
    let proposalId: string | undefined;
    let dependsOn: string[] | undefined;
    let blocks: string[] | undefined;
    let ownedPaths: string[] | undefined;

    for (let i = 0; i < tail.length; i++) {
      const tok = tail[i];
      if (tok === "--deps" || tok.startsWith("--deps=")) {
        const val =
          tok === "--deps" ? tail[++i] : tok.slice("--deps=".length);
        if (val === undefined || val.startsWith("-")) {
          return {
            kind: "error",
            message:
              '--deps requires comma-separated task IDs (or "" to clear)',
          };
        }
        dependsOn = splitList(val, ",");
      } else if (tok === "--blocks" || tok.startsWith("--blocks=")) {
        const val =
          tok === "--blocks" ? tail[++i] : tok.slice("--blocks=".length);
        if (val === undefined || val.startsWith("-")) {
          return {
            kind: "error",
            message:
              '--blocks requires comma-separated task IDs (or "" to clear)',
          };
        }
        blocks = splitList(val, ",");
      } else if (tok === "--paths" || tok.startsWith("--paths=")) {
        const val =
          tok === "--paths" ? tail[++i] : tok.slice("--paths=".length);
        if (val === undefined || val.startsWith("-")) {
          return {
            kind: "error",
            message: "--paths requires comma-separated owned paths",
          };
        }
        const parsedPaths = splitList(val, ",");
        if (parsedPaths.length === 0) {
          return {
            kind: "error",
            message: "--paths requires at least one owned path",
          };
        }
        ownedPaths = parsedPaths;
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

    const cmd: Extract<TroopCommand, { kind: "proposals"; action: "approve" }> = {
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

const VALID_APPLY_MODES = new Set<ApplyIntegrationMode>([
  "ff",
  "merge",
  "cherry-pick",
  "branch",
]);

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
  switch (sub) {
    case "help":
    case "--help":
    case "-h":
      return { kind: "help" };

    case "plan":
    case "run":
      return parsePlanOrRun(sub, restDetailed);

    case "review":
      if (rest.length > 0) {
        return { kind: "error", message: "Usage: /troop review" };
      }
      return { kind: "review" };

    case "approve":
      if (rest.length > 0) {
        return { kind: "error", message: "Usage: /troop approve" };
      }
      return { kind: "approve" };

    case "configure":
      return parseConfigureCommand(rest);

    case "status":
      if (rest.length > 0) {
        return { kind: "error", message: "Usage: /troop status" };
      }
      return { kind: "status" };

    case "diff":
      if (rest.length > 1 || (rest[0] && rest[0].startsWith("-"))) {
        return { kind: "error", message: "Usage: /troop diff [taskId]" };
      }
      return rest[0] ? { kind: "diff", taskId: rest[0] } : { kind: "diff" };

    case "apply": {
      if (rest.length === 0) {
        return { kind: "apply" };
      }
      const mode = rest[0] as ApplyIntegrationMode;
      if (!VALID_APPLY_MODES.has(mode)) {
        return {
          kind: "error",
          message: `Invalid apply mode "${rest[0]}". Expected one of: ff, merge, cherry-pick, branch`,
        };
      }
      if (rest.length > 2) {
        return {
          kind: "error",
          message: "Usage: /troop apply [ff|merge|cherry-pick|branch] [branchName]",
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
      let maxBudgetUsd: number | undefined;
      let maxTotalSpawns: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const tok = rest[i];
        if (tok === "--max-budget") {
          const parsed = parsePositiveNumber(rest[++i], "--max-budget");
          if (!parsed.ok) return { kind: "error", message: parsed.error };
          maxBudgetUsd = parsed.value;
        } else if (tok === "--max-spawns") {
          const parsed = parsePositiveInt(rest[++i], "--max-spawns");
          if (!parsed.ok) return { kind: "error", message: parsed.error };
          maxTotalSpawns = parsed.value;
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

    case "add-task": {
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
          if (!val) return { kind: "error", message: "--paths requires comma-separated paths" };
          ownedPaths = splitList(val, ",");
        } else if (tok === "--deps") {
          const val = nextVal();
          if (val === undefined) {
            return { kind: "error", message: "--deps requires comma-separated task IDs" };
          }
          dependsOn = splitList(val, ",");
        } else if (tok === "--criteria") {
          const val = nextVal();
          if (!val) {
            return { kind: "error", message: "--criteria requires semicolon-separated criteria" };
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

    case "diagnose":
      if (rest.length > 0) {
        return { kind: "error", message: "Usage: /troop diagnose" };
      }
      return { kind: "diagnose" };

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

    case "abort":
      if (rest.length > 0) {
        return { kind: "error", message: "Usage: /troop abort" };
      }
      return { kind: "abort" };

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

export function formatHelpText(): string {
  const specByName = new Map(TROOP_SUBCOMMAND_SPECS.map((s) => [s.name, s]));
  const lines = [
    "pi-troop — multi-agent swarm orchestration",
    "",
    "Quick start:",
    '  /troop "<goal>" [--no-apply] [flags]',
    "    Scout, run the swarm to completion, and apply changes to your current branch",
    "",
    "Common commands:",
  ];

  const pushSpecs = (names: readonly string[]) => {
    for (const name of names) {
      const spec = specByName.get(name);
      if (!spec) continue;
      lines.push(`  ${spec.usage}`);
      lines.push(`    ${spec.description}`);
    }
  };

  pushSpecs(["plan", "review", "approve", "configure", "status", "diff", "apply", "clean"]);

  lines.push("", "Advanced commands:");
  pushSpecs([
    "run",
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
    "help",
  ]);

  return lines.join("\n");
}

function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function formatBudgetCost(budget: SwarmRun["budget"]): string {
  if (
    budget.estimatedCostUsd === 0 &&
    (budget.inputTokens > 0 || budget.outputTokens > 0)
  ) {
    return "n/a";
  }
  return formatUsd(budget.estimatedCostUsd);
}

function shortSha(sha: string): string {
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

function countTasksByStatus(tasks: readonly TaskNode[]): {
  total: number;
  integrated: number;
  active: number;
  queued: number;
  failed: number;
  blocked: number;
  skipped: number;
} {
  let integrated = 0;
  let active = 0;
  let queued = 0;
  let failed = 0;
  let blocked = 0;
  let skipped = 0;
  for (const t of tasks) {
    switch (t.status) {
      case "integrated":
        integrated++;
        break;
      case "running":
      case "verifying":
        active++;
        break;
      case "queued_for_merge":
        queued++;
        break;
      case "failed":
        failed++;
        break;
      case "blocked":
        blocked++;
        break;
      case "skipped":
        skipped++;
        break;
    }
  }
  return {
    total: tasks.length,
    integrated,
    active,
    queued,
    failed,
    blocked,
    skipped,
  };
}

export function formatPauseReasonMessage(
  pauseReason: PauseReason | undefined,
  snapshot?: TroopStatusSnapshotLike,
): string {
  const reason = pauseReason ?? "user";
  const pendingProposals = snapshot?.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot?.pendingContractBlockersCount ?? 0;
  const failedTasks = snapshot
    ? snapshot.tasks.filter((t) => t.status === "failed")
    : [];

  switch (pauseReason) {
    case "proposal_review": {
      const propLabel =
        pendingProposals > 0
          ? `${pendingProposals} pending proposal${pendingProposals === 1 ? "" : "s"}`
          : "proposals awaiting review";
      const failedSuffix =
        failedTasks.length > 0
          ? ` (${failedTasks.length} failed task${failedTasks.length === 1 ? "" : "s"})`
          : "";
      return `paused (proposal_review) — ${propLabel}${failedSuffix}; run /troop proposals, then /troop resume`;
    }
    case "contract_amendment": {
      const blockerLabel =
        pendingBlockers > 0
          ? `${pendingBlockers} contract blocker${pendingBlockers === 1 ? "" : "s"}`
          : "contract amendment needed";
      return `paused (contract_amendment) — ${blockerLabel}; run /troop amend, then /troop resume`;
    }
    case "budget_exceeded":
      return "paused (budget_exceeded) — run /troop resume --max-budget <usd>";
    case "spawn_ceiling":
      return "paused (spawn_ceiling) — run /troop resume --max-spawns <n>";
    case "final_verify_failed":
      return "paused (final_verify_failed) — run /troop diagnose or /troop add-task, then /troop resume";
    case "verifier_escalation":
      return "paused (verifier_escalation) — run /troop diagnose or /troop add-task --before <taskId>, then /troop resume";
    case "task_failed": {
      const target = failedTasks[0]?.id ?? "<taskId>";
      return `paused (task_failed) — run /troop retry ${target} or /troop skip ${target}, then /troop resume`;
    }
    case "verifier_error":
      return "paused (verifier_error) — run /troop status or /troop resume";
    case "recovered":
      return "paused (recovered) — run /troop status or /troop resume";
    default:
      return `paused (${reason}) — /troop status or /troop resume`;
  }
}

function buildNextCommandHints(snapshot: TroopStatusSnapshotLike): string[] {
  const { run, tasks, activeWorkers } = snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const hints: string[] = [];

  if (run.status === "completed") {
    hints.push("/troop diff", "/troop apply [ff|merge|cherry-pick|branch]", "/troop clean");
    return hints;
  }
  if (run.status === "contract_review") {
    hints.push("/troop review", "/troop approve", "/troop abort");
    return hints;
  }
  if (run.status === "running") {
    if (pendingProposals > 0) {
      hints.push("/troop proposals");
    }
    if (pendingBlockers > 0) {
      hints.push("/troop amend");
    }
    if (run.config.workerExecutionMode === "rpc_detached" && activeWorkers > 0) {
      const runningTask = tasks.find((t) => t.status === "running");
      hints.push(`/troop steer ${runningTask ? runningTask.id : "<taskId>"} <message>`);
    }
    hints.push("/troop pause", "/troop diff", "/troop abort");
    return hints;
  }
  if (run.status === "paused") {
    switch (run.pauseReason) {
      case "proposal_review": {
        hints.push(
          "/troop proposals",
          "/troop proposals approve <id>",
          "/troop proposals reject <id> [reason]",
        );
        const firstFailed = tasks.find((t) => t.status === "failed");
        if (firstFailed) {
          hints.push(`/troop retry ${firstFailed.id}`);
        }
        hints.push("/troop resume");
        break;
      }
      case "contract_amendment":
        hints.push("/troop amend", "/troop amend --manual", "/troop resume");
        break;
      case "budget_exceeded":
        hints.push("/troop resume --max-budget <usd>");
        break;
      case "spawn_ceiling":
        hints.push("/troop resume --max-spawns <n>");
        break;
      case "final_verify_failed":
      case "verifier_escalation":
        hints.push("/troop diagnose", "/troop add-task --before <taskId> ...", "/troop resume");
        break;
      case "task_failed": {
        const firstFailed = tasks.find((t) => t.status === "failed");
        if (firstFailed) {
          hints.push(`/troop retry ${firstFailed.id}`, `/troop skip ${firstFailed.id}`);
        }
        if (pendingProposals > 0) {
          hints.push("/troop proposals");
        }
        if (pendingBlockers > 0) {
          hints.push("/troop amend");
        }
        hints.push("/troop resume");
        break;
      }
      default:
        if (pendingProposals > 0) {
          hints.push("/troop proposals");
        }
        if (pendingBlockers > 0) {
          hints.push("/troop amend");
        }
        hints.push("/troop resume", "/troop diff", "/troop abort");
        break;
    }
  }
  return hints;
}

export function formatStatusReport(snapshot: TroopStatusSnapshotLike): string {
  const { run, tasks, blackboardCount, activeWorkers, mergeQueueDepth } =
    snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const counts = countTasksByStatus(tasks);
  const statusLabel =
    run.status === "paused" && run.pauseReason
      ? `paused (${run.pauseReason})`
      : run.status;

  const activityParts: string[] = [
    `${activeWorkers} active worker(s)`,
    `${mergeQueueDepth} queued for merge`,
    `${blackboardCount} blackboard entr${blackboardCount === 1 ? "y" : "ies"}`,
  ];
  if (pendingProposals > 0) {
    activityParts.push(
      `${pendingProposals} pending proposal${pendingProposals === 1 ? "" : "s"}`,
    );
  }
  if (pendingBlockers > 0) {
    activityParts.push(
      `${pendingBlockers} contract blocker${pendingBlockers === 1 ? "" : "s"}`,
    );
  }

  const lines: string[] = [
    `pi-troop run ${run.id}`,
    `Goal: ${run.goal}`,
    `Status: ${statusLabel} | Contract: v${run.contractVersion} | Policy: ${run.config.proposalPolicy} | Workers: ${run.config.workerExecutionMode}`,
    `Integration: ${run.integrationBranch} @ ${shortSha(run.expectedIntegrationSha)} (base ${shortSha(run.baseCommit)})`,
    `Budget: ${formatBudgetCost(run.budget)}${run.config.maxBudgetUsd ? ` / ${formatUsd(run.config.maxBudgetUsd)}` : ""} | Tokens: ${run.budget.inputTokens} in / ${run.budget.outputTokens} out | Spawns: ${run.budget.spawnsUsed}/${run.config.maxTotalSpawns}`,
    `Activity: ${activityParts.join(", ")}`,
  ];

  if (run.status === "paused") {
    lines.push(`Pause: ${formatPauseReasonMessage(run.pauseReason, snapshot)}`);
  }

  const attentionItems: string[] = [];
  if (pendingProposals > 0) {
    attentionItems.push(
      `${pendingProposals} pending proposal${pendingProposals === 1 ? "" : "s"} (/troop proposals)`,
    );
  }
  if (pendingBlockers > 0) {
    attentionItems.push(
      `${pendingBlockers} contract blocker${pendingBlockers === 1 ? "" : "s"} (/troop amend)`,
    );
  }
  if (counts.failed > 0 && pendingProposals > 0) {
    attentionItems.push(
      `${counts.failed} failed task${counts.failed === 1 ? "" : "s"}`,
    );
  }
  if (attentionItems.length > 0) {
    lines.push(`Attention: ${attentionItems.join(" | ")}`);
  }

  if (tasks.length > 0) {
    lines.push("", "Tasks:");
    for (const task of tasks) {
      const attemptsStr = `${task.attempts.length} att`;
      const lastOutcome =
        task.attempts.length > 0
          ? ` (${task.attempts[task.attempts.length - 1].outcome})`
          : "";
      lines.push(
        `  - ${task.id} [${task.status}] ${task.title} | ${attemptsStr}${lastOutcome} | ${task.ownedPaths.join(", ")}`,
      );
    }
  } else if (run.status === "contract_review") {
    if (
      typeof snapshot.draftTaskCount === "number" &&
      snapshot.draftTaskCount > 0
    ) {
      lines.push("", `Draft: ${snapshot.draftTaskCount} task(s) awaiting review`);
    } else {
      lines.push("", "Tasks: (awaiting contract approval)");
    }
  } else {
    lines.push("", "Tasks: (none yet)");
  }

  const hints = buildNextCommandHints(snapshot);
  if (hints.length > 0) {
    lines.push("", `Next: ${hints.join("  |  ")}`);
  }

  return lines.join("\n");
}

export const formatTroopStatus = formatStatusReport;

export function formatWidgetLines(
  snapshot: TroopStatusSnapshotLike | null,
): string[] {
  if (!snapshot) return [];
  const { run, tasks, blackboardCount, activeWorkers, mergeQueueDepth } =
    snapshot;
  const pendingProposals = snapshot.pendingProposalsCount ?? 0;
  const pendingBlockers = snapshot.pendingContractBlockersCount ?? 0;
  const counts = countTasksByStatus(tasks);
  const pauseTag =
    run.status === "paused" && run.pauseReason ? ` (${run.pauseReason})` : "";
  const modeTag =
    run.config.workerExecutionMode === "rpc_detached" ? " · rpc_detached" : "";

  const budgetParts: string[] = [
    `budget: ${formatBudgetCost(run.budget)}`,
    `spawns ${run.budget.spawnsUsed}/${run.config.maxTotalSpawns}`,
    `bb ${blackboardCount}`,
  ];
  if (pendingProposals > 0) {
    budgetParts.push(
      `${pendingProposals} proposal${pendingProposals === 1 ? "" : "s"}`,
    );
  }
  if (pendingBlockers > 0) {
    budgetParts.push(
      `${pendingBlockers} blocker${pendingBlockers === 1 ? "" : "s"}`,
    );
  }

  const lines: string[] = [
    `pi-troop [${run.id}] ${run.status}${pauseTag} · v${run.contractVersion}${modeTag}`,
    `tasks: ${counts.integrated}/${counts.total} done · ${activeWorkers} active · ${mergeQueueDepth} merge-q · ${counts.failed} failed${counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ""}`,
    budgetParts.join(" · "),
  ];

  if (run.status === "paused") {
    lines.push(formatPauseReasonMessage(run.pauseReason, snapshot));
  } else if (run.status === "completed") {
    lines.push("completed — /troop diff or /troop apply");
  } else if (run.status === "running") {
    if (pendingBlockers > 0 && pendingProposals > 0) {
      lines.push(
        `attention: ${pendingBlockers} contract blocker(s) (/troop amend) · ${pendingProposals} proposal(s) (/troop proposals)`,
      );
    } else if (pendingBlockers > 0) {
      lines.push(
        `${pendingBlockers} contract blocker${pendingBlockers === 1 ? "" : "s"} — /troop amend`,
      );
    } else if (pendingProposals > 0) {
      lines.push(
        `${pendingProposals} pending proposal${pendingProposals === 1 ? "" : "s"} — /troop proposals`,
      );
    }
  }

  return lines;
}

const MAX_SUMMARY_OWNED_PATHS = 2;
const MAX_SUMMARY_BULLETS = 5;

interface TaskWaveGroup {
  wave: number;
  fallback: boolean;
  tasks: ScoutTaskDraft[];
}

function computeTaskWaves(tasks: readonly ScoutTaskDraft[]): TaskWaveGroup[] {
  if (tasks.length === 0) return [];
  const waves: TaskWaveGroup[] = [];
  const resolvedIds = new Set<string>();
  const remaining = new Set<number>(tasks.map((_, i) => i));

  let waveNum = 0;
  while (remaining.size > 0) {
    const waveIndices: number[] = [];
    for (const idx of remaining) {
      const task = tasks[idx];
      const ready =
        waveNum === 0
          ? task.dependsOn.length === 0
          : task.dependsOn.every((dep) => resolvedIds.has(dep));
      if (ready) {
        waveIndices.push(idx);
      }
    }
    if (waveIndices.length === 0) {
      break;
    }
    const waveTasks: ScoutTaskDraft[] = [];
    for (const idx of waveIndices) {
      remaining.delete(idx);
      waveTasks.push(tasks[idx]);
      resolvedIds.add(tasks[idx].id);
    }
    waves.push({ wave: waveNum, fallback: false, tasks: waveTasks });
    waveNum++;
  }

  if (remaining.size > 0) {
    waves.push({
      wave: waveNum,
      fallback: true,
      tasks: [...remaining].map((idx) => tasks[idx]),
    });
  }

  return waves;
}

function formatCompactOwnedPaths(
  paths: readonly string[],
  maxShown = MAX_SUMMARY_OWNED_PATHS,
): string {
  if (paths.length === 0) return "(none)";
  if (paths.length <= maxShown) return paths.join(", ");
  return `${paths.slice(0, maxShown).join(", ")} (+${paths.length - maxShown} more)`;
}

function appendCappedBulletSection(
  lines: string[],
  heading: string,
  items: readonly string[],
  maxItems = MAX_SUMMARY_BULLETS,
): void {
  if (items.length === 0) return;
  lines.push("", `${heading}:`);
  const shown = items.slice(0, maxItems);
  for (const item of shown) {
    lines.push(`  - ${item}`);
  }
  if (items.length > maxItems) {
    lines.push(`  ... (+${items.length - maxItems} more)`);
  }
}

export function formatContractReviewSummary(draft: ScoutDraft): string {
  const lines: string[] = [];

  if (!draft.swarmRecommendation.recommended) {
    lines.push(
      `[WARNING] Swarm NOT recommended: ${draft.swarmRecommendation.rationale}`,
      "",
    );
  } else {
    lines.push(
      `Swarm recommended: ${draft.swarmRecommendation.rationale}`,
      "",
    );
  }

  if (draft.tasks.length === 0) {
    lines.push("Tasks (0): (none)");
  } else {
    lines.push(`Tasks (${draft.tasks.length}):`);
    const waves = computeTaskWaves(draft.tasks);
    for (const group of waves) {
      const waveHeader = group.fallback
        ? `  Wave ${group.wave} (unresolved deps):`
        : `  Wave ${group.wave}:`;
      lines.push(waveHeader);
      for (const t of group.tasks) {
        const flags: string[] = [];
        if (t.skipPerMergeVerify) flags.push("skipPerMergeVerify");
        if (t.skipVerifier) flags.push("skipVerifier");
        const flagStr = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
        lines.push(`    - ${t.id}: ${t.title}${flagStr}`);

        const detailParts: string[] = [];
        if ((group.wave > 0 || group.fallback) && t.dependsOn.length > 0) {
          detailParts.push(`deps: ${t.dependsOn.join(", ")}`);
        }
        detailParts.push(`paths: ${formatCompactOwnedPaths(t.ownedPaths)}`);
        lines.push(`      ${detailParts.join(" | ")}`);
      }
    }
  }

  lines.push(
    "",
    `Per-merge verify: ${draft.suggestedPerMergeVerifyCommands.length > 0 ? draft.suggestedPerMergeVerifyCommands.join(" && ") : "(none)"}`,
    `Final verify: ${draft.suggestedFinalVerifyCommands.length > 0 ? draft.suggestedFinalVerifyCommands.join(" && ") : "(none)"}`,
  );

  if (draft.suggestedWorktreeSetupCommand) {
    lines.push(`Worktree setup: ${draft.suggestedWorktreeSetupCommand}`);
  }
  if (
    draft.suggestedPreserveVerifyCachePaths &&
    draft.suggestedPreserveVerifyCachePaths.length > 0
  ) {
    lines.push(
      `Preserve verify caches: ${draft.suggestedPreserveVerifyCachePaths.join(", ")}`,
    );
  }

  appendCappedBulletSection(lines, "Assumptions", draft.assumptions);
  appendCappedBulletSection(lines, "Risks", draft.risks);

  const contractBytes = Buffer.byteLength(draft.contractsMarkdown, "utf8");
  lines.push("", `contracts.md: ${contractBytes} bytes`);

  return lines.join("\n");
}

const CONTRACTS_START_MARKER = "<!-- pi-troop:contracts:start -->";
const CONTRACTS_END_MARKER = "<!-- pi-troop:contracts:end -->";
const TASKS_START_MARKER = "<!-- pi-troop:tasks:json:start -->";
const TASKS_END_MARKER = "<!-- pi-troop:tasks:json:end -->";
const CONFIG_START_MARKER = "<!-- pi-troop:config:json:start -->";
const CONFIG_END_MARKER = "<!-- pi-troop:config:json:end -->";
const ALLOWED_EDITOR_CONFIG_KEYS = new Set([
  "suggestedPerMergeVerifyCommands",
  "suggestedFinalVerifyCommands",
  "suggestedWorktreeSetupCommand",
  "suggestedPreserveVerifyCachePaths",
]);

function parseStringArrayConfigField(
  raw: unknown,
  fieldName: string,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: `Config field "${fieldName}" must be an array of non-empty strings`,
    };
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      return {
        ok: false,
        error: `Config field "${fieldName}[${i}]" must be a non-empty string`,
      };
    }
    out.push(item.trim());
  }
  return { ok: true, value: out };
}

export function serializeContractReviewForEditor(draft: ScoutDraft): string {
  const editableConfig = {
    suggestedPerMergeVerifyCommands: draft.suggestedPerMergeVerifyCommands,
    suggestedFinalVerifyCommands: draft.suggestedFinalVerifyCommands,
    suggestedWorktreeSetupCommand: draft.suggestedWorktreeSetupCommand ?? null,
    suggestedPreserveVerifyCachePaths:
      draft.suggestedPreserveVerifyCachePaths ?? [],
  };
  return [
    CONTRACTS_START_MARKER,
    draft.contractsMarkdown.trimEnd(),
    CONTRACTS_END_MARKER,
    "",
    TASKS_START_MARKER,
    JSON.stringify(draft.tasks, null, 2),
    TASKS_END_MARKER,
    "",
    CONFIG_START_MARKER,
    JSON.stringify(editableConfig, null, 2),
    CONFIG_END_MARKER,
    "",
  ].join("\n");
}

export function parseContractReviewFromEditor(
  text: string,
  baseDraft: ScoutDraft,
): { ok: true; draft: ScoutDraft } | { ok: false; error: string } {
  const cStart = text.indexOf(CONTRACTS_START_MARKER);
  const cEnd = text.indexOf(CONTRACTS_END_MARKER);
  const tStart = text.indexOf(TASKS_START_MARKER);
  const tEnd = text.indexOf(TASKS_END_MARKER);
  const cfgStart = text.indexOf(CONFIG_START_MARKER);
  const cfgEnd = text.indexOf(CONFIG_END_MARKER);

  // If markers were removed or user edited raw contracts.md, update contractsMarkdown only
  if (
    cStart === -1 &&
    cEnd === -1 &&
    tStart === -1 &&
    tEnd === -1 &&
    cfgStart === -1 &&
    cfgEnd === -1
  ) {
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: "Edited contracts.md cannot be empty" };
    }
    return {
      ok: true,
      draft: {
        ...baseDraft,
        contractsMarkdown: trimmed,
      },
    };
  }

  if (cStart === -1 || cEnd === -1 || cEnd < cStart) {
    return {
      ok: false,
      error: `Missing or malformed ${CONTRACTS_START_MARKER} / ${CONTRACTS_END_MARKER} markers`,
    };
  }
  if (tStart === -1 || tEnd === -1 || tEnd < tStart) {
    return {
      ok: false,
      error: `Missing or malformed ${TASKS_START_MARKER} / ${TASKS_END_MARKER} markers`,
    };
  }
  if ((cfgStart !== -1 || cfgEnd !== -1) && (cfgStart === -1 || cfgEnd === -1 || cfgEnd < cfgStart)) {
    return {
      ok: false,
      error: `Missing or malformed ${CONFIG_START_MARKER} / ${CONFIG_END_MARKER} markers`,
    };
  }

  const contractsMarkdown = text
    .slice(cStart + CONTRACTS_START_MARKER.length, cEnd)
    .trim();
  if (!contractsMarkdown) {
    return { ok: false, error: "contractsMarkdown section cannot be empty" };
  }

  const tasksJson = text.slice(tStart + TASKS_START_MARKER.length, tEnd).trim();
  let parsedTasks: unknown;
  try {
    parsedTasks = JSON.parse(tasksJson);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid tasks JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!Array.isArray(parsedTasks)) {
    return { ok: false, error: "Tasks section must be a JSON array" };
  }

  let suggestedPerMergeVerifyCommands = baseDraft.suggestedPerMergeVerifyCommands;
  let suggestedFinalVerifyCommands = baseDraft.suggestedFinalVerifyCommands;
  let suggestedWorktreeSetupCommand = baseDraft.suggestedWorktreeSetupCommand;
  let suggestedPreserveVerifyCachePaths = baseDraft.suggestedPreserveVerifyCachePaths;

  if (cfgStart !== -1 && cfgEnd !== -1) {
    const configJson = text
      .slice(cfgStart + CONFIG_START_MARKER.length, cfgEnd)
      .trim();
    let parsedConfig: unknown;
    try {
      parsedConfig = JSON.parse(configJson);
    } catch (err) {
      return {
        ok: false,
        error: `Invalid config JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (
      !parsedConfig ||
      typeof parsedConfig !== "object" ||
      Array.isArray(parsedConfig)
    ) {
      return { ok: false, error: "Config section must be a JSON object" };
    }

    const cfgObj = parsedConfig as Record<string, unknown>;
    for (const key of Object.keys(cfgObj)) {
      if (!ALLOWED_EDITOR_CONFIG_KEYS.has(key)) {
        return {
          ok: false,
          error: `Unknown config field "${key}". Allowed fields: ${[...ALLOWED_EDITOR_CONFIG_KEYS].join(", ")}`,
        };
      }
    }

    if (
      "suggestedPerMergeVerifyCommands" in cfgObj &&
      cfgObj.suggestedPerMergeVerifyCommands !== undefined
    ) {
      const res = parseStringArrayConfigField(
        cfgObj.suggestedPerMergeVerifyCommands,
        "suggestedPerMergeVerifyCommands",
      );
      if (!res.ok) return res;
      suggestedPerMergeVerifyCommands = res.value;
    }

    if (
      "suggestedFinalVerifyCommands" in cfgObj &&
      cfgObj.suggestedFinalVerifyCommands !== undefined
    ) {
      const res = parseStringArrayConfigField(
        cfgObj.suggestedFinalVerifyCommands,
        "suggestedFinalVerifyCommands",
      );
      if (!res.ok) return res;
      suggestedFinalVerifyCommands = res.value;
    }

    if ("suggestedWorktreeSetupCommand" in cfgObj) {
      const raw = cfgObj.suggestedWorktreeSetupCommand;
      if (raw === null || raw === undefined) {
        suggestedWorktreeSetupCommand = undefined;
      } else if (typeof raw === "string") {
        const trimmed = raw.trim();
        suggestedWorktreeSetupCommand = trimmed.length > 0 ? trimmed : undefined;
      } else {
        return {
          ok: false,
          error:
            'Config field "suggestedWorktreeSetupCommand" must be a string or null',
        };
      }
    }

    if ("suggestedPreserveVerifyCachePaths" in cfgObj) {
      const raw = cfgObj.suggestedPreserveVerifyCachePaths;
      if (raw === null || raw === undefined) {
        suggestedPreserveVerifyCachePaths = undefined;
      } else {
        const res = parseStringArrayConfigField(
          raw,
          "suggestedPreserveVerifyCachePaths",
        );
        if (!res.ok) return res;
        suggestedPreserveVerifyCachePaths = res.value;
      }
    }
  }

  return {
    ok: true,
    draft: {
      ...baseDraft,
      contractsMarkdown,
      tasks: parsedTasks as ScoutTaskDraft[],
      suggestedPerMergeVerifyCommands,
      suggestedFinalVerifyCommands,
      suggestedWorktreeSetupCommand,
      suggestedPreserveVerifyCachePaths,
    },
  };
}

export function formatProposalsList(
  diagnostics: readonly ProposalSpliceDiagnostics[],
): string {
  if (diagnostics.length === 0) {
    return "No task proposals found.";
  }

  const pendingCount = diagnostics.filter(
    (d) => d.proposal.status === "pending",
  ).length;
  const lines: string[] = [
    `Task proposals (${diagnostics.length} total, ${pendingCount} pending):`,
  ];

  for (const diag of diagnostics) {
    const p = diag.proposal;
    const admittedSuffix = p.admittedTaskId ? ` -> task ${p.admittedTaskId}` : "";
    lines.push(
      `  - ${p.id} [${p.status}] ${p.title} (by ${p.proposedByTaskId}#${p.proposedByAttempt}${admittedSuffix})`,
    );
    lines.push(
      `    Paths: ${p.ownedPaths.length > 0 ? p.ownedPaths.join(", ") : "(none)"}`,
    );
    lines.push(
      `    Deps: ${p.dependsOn.length > 0 ? p.dependsOn.join(", ") : "(none)"}`,
    );

    const hasBlocksInfo =
      (p.blocks && p.blocks.length > 0) ||
      diag.spliceableBlocks.length > 0 ||
      diag.nonSpliceableBlocks.length > 0 ||
      (diag.missingBlocks && diag.missingBlocks.length > 0);
    if (hasBlocksInfo) {
      const requested = p.blocks && p.blocks.length > 0 ? p.blocks.join(", ") : "(none)";
      lines.push(`    Blocks: ${requested}`);
    }
    if (diag.spliceableBlocks.length > 0) {
      lines.push(
        `    Spliceable blocks (held): ${diag.spliceableBlocks.join(", ")}`,
      );
    }
    if (diag.nonSpliceableBlocks.length > 0) {
      const formatted = diag.nonSpliceableBlocks
        .map((t) => `${t.taskId} (${t.status}${t.leaseHeld ? ", leased" : ""})`)
        .join(", ");
      lines.push(
        `    [WARNING] Non-spliceable blocks: ${formatted} — override with --blocks/--deps when approving`,
      );
    }
    if (diag.missingBlocks && diag.missingBlocks.length > 0) {
      lines.push(
        `    [WARNING] Missing block targets: ${diag.missingBlocks.join(", ")}`,
      );
    }

    lines.push(`    Rationale: ${p.rationale}`);
    if (p.acceptanceCriteria.length > 0) {
      lines.push(`    Criteria: ${p.acceptanceCriteria.join("; ")}`);
    }
    if (p.status === "rejected" && p.rejectionReason) {
      lines.push(`    Rejection reason: ${p.rejectionReason}`);
    } else if (p.status === "discarded" && p.rejectionReason) {
      lines.push(`    Discard reason: ${p.rejectionReason}`);
    }
  }

  if (pendingCount > 0) {
    lines.push(
      "",
      "Actions: /troop proposals approve <id> [--deps <csv>] [--blocks <csv>] [--paths <csv>]  |  /troop proposals reject <id> [reason...]",
    );
  }

  return lines.join("\n");
}

const MAX_AMENDMENT_DIFF_DISPLAY_CHARS = 8192;

export function formatAmendmentDraft(
  draft: ContractAmendmentDraft,
  staleTaskIds: readonly string[],
): string {
  const lines: string[] = [
    "Contract Amendment Draft",
    `Summary: ${draft.summary}`,
    `Amended contracts.md: ${Buffer.byteLength(draft.amendedContractsMarkdown, "utf8")} bytes`,
  ];

  if (draft.contractsUnifiedDiff && draft.contractsUnifiedDiff.trim().length > 0) {
    const rawDiff = draft.contractsUnifiedDiff.trimEnd();
    const displayDiff =
      rawDiff.length > MAX_AMENDMENT_DIFF_DISPLAY_CHARS
        ? `${rawDiff.slice(0, MAX_AMENDMENT_DIFF_DISPLAY_CHARS)}\n... [diff truncated]`
        : rawDiff;
    lines.push("", "Contract diff:", displayDiff);
  }

  if (draft.reconciliationTasks.length > 0) {
    lines.push("", `Reconciliation tasks (${draft.reconciliationTasks.length}):`);
    for (const t of draft.reconciliationTasks) {
      const deps =
        t.dependsOn.length > 0 ? `deps: ${t.dependsOn.join(",")}` : "wave-0";
      lines.push(
        `  - ${t.id}: ${t.title} (${deps}) -> ${t.ownedPaths.join(", ")}`,
      );
    }
  } else {
    lines.push("", "Reconciliation tasks: (none)");
  }

  const dispByTask = new Map(
    draft.staleTaskDispositions.map((d) => [d.taskId, d]),
  );
  const orderedStaleIds: string[] = [];
  const seen = new Set<string>();
  for (const id of staleTaskIds) {
    if (!seen.has(id)) {
      seen.add(id);
      orderedStaleIds.push(id);
    }
  }
  for (const disp of draft.staleTaskDispositions) {
    if (!seen.has(disp.taskId)) {
      seen.add(disp.taskId);
      orderedStaleIds.push(disp.taskId);
    }
  }

  if (orderedStaleIds.length > 0) {
    lines.push("", `Stale in-progress tasks (${orderedStaleIds.length}):`);
    for (const taskId of orderedStaleIds) {
      const disp = dispByTask.get(taskId);
      if (disp) {
        lines.push(`  - ${taskId}: [${disp.action}] ${disp.rationale}`);
      } else {
        lines.push(
          `  - ${taskId}: [reset (default)] not whitelisted — will reset cleanly to amended integration`,
        );
      }
    }
  } else {
    lines.push("", "Stale in-progress tasks: (none)");
  }

  return lines.join("\n");
}

export function formatAmendmentApplied(result: ApplyAmendmentResult): string {
  const lines: string[] = [
    `Applied contract amendment for run ${result.run.id}: now at Contract v${result.run.contractVersion} (${shortSha(result.run.contractSha256)}).`,
    `Resolved contract blockers: ${result.resolvedBlockersCount}`,
    `Added reconciliation tasks (${result.addedTasks.length}): ${result.addedTasks.length > 0 ? result.addedTasks.map((t) => `${t.id} (${t.title})`).join(", ") : "(none)"}`,
    `Whitelisted stale tasks (${result.whitelistedTaskIds.length}): ${result.whitelistedTaskIds.length > 0 ? result.whitelistedTaskIds.join(", ") : "(none)"}`,
    `Reset stale tasks (${result.resetTaskIds.length}): ${result.resetTaskIds.length > 0 ? result.resetTaskIds.join(", ") : "(none)"}`,
    "Next: /troop status  |  /troop resume",
  ];
  return lines.join("\n");
}

const AMENDMENT_SUMMARY_START_MARKER =
  "<!-- pi-troop:amendment:summary:start -->";
const AMENDMENT_SUMMARY_END_MARKER = "<!-- pi-troop:amendment:summary:end -->";
const AMENDMENT_CONTRACTS_START_MARKER =
  "<!-- pi-troop:amendment:contracts:start -->";
const AMENDMENT_CONTRACTS_END_MARKER =
  "<!-- pi-troop:amendment:contracts:end -->";
const AMENDMENT_TASKS_START_MARKER =
  "<!-- pi-troop:amendment:tasks:json:start -->";
const AMENDMENT_TASKS_END_MARKER = "<!-- pi-troop:amendment:tasks:json:end -->";

export function serializeAmendmentForEditor(
  draft: ContractAmendmentDraft,
): string {
  return [
    AMENDMENT_SUMMARY_START_MARKER,
    draft.summary.trimEnd(),
    AMENDMENT_SUMMARY_END_MARKER,
    "",
    AMENDMENT_CONTRACTS_START_MARKER,
    draft.amendedContractsMarkdown.trimEnd(),
    AMENDMENT_CONTRACTS_END_MARKER,
    "",
    AMENDMENT_TASKS_START_MARKER,
    JSON.stringify(draft.reconciliationTasks, null, 2),
    AMENDMENT_TASKS_END_MARKER,
    "",
  ].join("\n");
}

export function parseAmendmentFromEditor(
  text: string,
  baseDraft: ContractAmendmentDraft,
): { ok: true; draft: ContractAmendmentDraft } | { ok: false; error: string } {
  const sStart = text.indexOf(AMENDMENT_SUMMARY_START_MARKER);
  const sEnd = text.indexOf(AMENDMENT_SUMMARY_END_MARKER);
  const cStart = text.indexOf(AMENDMENT_CONTRACTS_START_MARKER);
  const cEnd = text.indexOf(AMENDMENT_CONTRACTS_END_MARKER);
  const tStart = text.indexOf(AMENDMENT_TASKS_START_MARKER);
  const tEnd = text.indexOf(AMENDMENT_TASKS_END_MARKER);

  // If all markers are absent (e.g. --manual raw contracts.md edit), update contracts markdown only
  if (
    sStart === -1 &&
    sEnd === -1 &&
    cStart === -1 &&
    cEnd === -1 &&
    tStart === -1 &&
    tEnd === -1
  ) {
    const trimmed = text.trim();
    if (!trimmed) {
      return {
        ok: false,
        error: "Edited contracts.md cannot be empty",
      };
    }
    const nextDraft: ContractAmendmentDraft = {
      ...baseDraft,
      amendedContractsMarkdown: trimmed,
    };
    if (trimmed !== baseDraft.amendedContractsMarkdown.trim()) {
      delete nextDraft.contractsUnifiedDiff;
    }
    return { ok: true, draft: nextDraft };
  }

  if (sStart === -1 || sEnd === -1 || sEnd < sStart) {
    return {
      ok: false,
      error: `Missing or malformed ${AMENDMENT_SUMMARY_START_MARKER} / ${AMENDMENT_SUMMARY_END_MARKER} markers`,
    };
  }
  if (cStart === -1 || cEnd === -1 || cEnd < cStart) {
    return {
      ok: false,
      error: `Missing or malformed ${AMENDMENT_CONTRACTS_START_MARKER} / ${AMENDMENT_CONTRACTS_END_MARKER} markers`,
    };
  }
  if (tStart === -1 || tEnd === -1 || tEnd < tStart) {
    return {
      ok: false,
      error: `Missing or malformed ${AMENDMENT_TASKS_START_MARKER} / ${AMENDMENT_TASKS_END_MARKER} markers`,
    };
  }

  const summary =
    text
      .slice(sStart + AMENDMENT_SUMMARY_START_MARKER.length, sEnd)
      .trim() || baseDraft.summary;
  const amendedContractsMarkdown = text
    .slice(cStart + AMENDMENT_CONTRACTS_START_MARKER.length, cEnd)
    .trim();
  if (!amendedContractsMarkdown) {
    return {
      ok: false,
      error: "amendedContractsMarkdown section cannot be empty",
    };
  }

  const tasksJson = text
    .slice(tStart + AMENDMENT_TASKS_START_MARKER.length, tEnd)
    .trim();
  let parsedTasks: unknown;
  try {
    parsedTasks = JSON.parse(tasksJson);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid reconciliation tasks JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  if (!Array.isArray(parsedTasks)) {
    return {
      ok: false,
      error: "Reconciliation tasks section must be a JSON array",
    };
  }

  const nextDraft: ContractAmendmentDraft = {
    ...baseDraft,
    summary,
    amendedContractsMarkdown,
    reconciliationTasks: parsedTasks as ScoutTaskDraft[],
  };
  if (amendedContractsMarkdown !== baseDraft.amendedContractsMarkdown.trim()) {
    delete nextDraft.contractsUnifiedDiff;
  }

  return { ok: true, draft: nextDraft };
}

function formatConfigDisplayValue(key: ConfigurableKey, value: unknown): string {
  if (
    key.endsWith(".model") ||
    key.endsWith(".thinking")
  ) {
    return typeof value === "string" && value.length > 0 ? value : "(inherit)";
  }
  if (key === "maxBudgetUsd") {
    return typeof value === "number" ? formatUsd(value) : "(unlimited)";
  }
  if (key === "worktreeSetupCommand") {
    return typeof value === "string" && value.length > 0 ? value : "(none)";
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? value.join(", ") : "(none)";
  }
  if (value === undefined) {
    return "(none)";
  }
  return String(value);
}

export function formatUntrustedProjectCommandsDetails(
  untrusted: UntrustedProjectShellCommands,
): string {
  const lines: string[] = [
    `Project config: ${untrusted.projectConfigPath}`,
    `Fingerprint: ${untrusted.fingerprint.slice(0, 12)}`,
  ];
  if (untrusted.worktreeSetupCommand) {
    lines.push(`  worktreeSetupCommand: ${untrusted.worktreeSetupCommand}`);
  }
  if (
    untrusted.perMergeVerifyCommands &&
    untrusted.perMergeVerifyCommands.length > 0
  ) {
    lines.push(
      `  perMergeVerifyCommands: ${untrusted.perMergeVerifyCommands.join(" ; ")}`,
    );
  }
  if (
    untrusted.finalVerifyCommands &&
    untrusted.finalVerifyCommands.length > 0
  ) {
    lines.push(
      `  finalVerifyCommands: ${untrusted.finalVerifyCommands.join(" ; ")}`,
    );
  }
  return lines.join("\n");
}

function formatConfigRow(
  key: ConfigurableKey,
  value: unknown,
  source: ConfigSource,
): string {
  return `  ${key}: ${formatConfigDisplayValue(key, value)} [${source}]`;
}

export function formatEffectiveConfig(effective: EffectiveConfigResult): string {
  const { config, sources } = effective;
  const lines: string[] = [
    "pi-troop effective configuration",
    `Global config:  ${effective.globalConfigPath} (${effective.globalConfigExists ? "exists" : "not created"})`,
    `Project config: ${effective.projectConfigPath ? `${effective.projectConfigPath} (${effective.projectConfigExists ? "exists" : "not created"})` : "(not in a Git repository)"}`,
  ];

  const sections: ReadonlyArray<{
    title: string;
    keys: readonly ConfigurableKey[];
  }> = [
    {
      title: "Models & Thinking",
      keys: [
        "scout.model",
        "scout.thinking",
        "worker.model",
        "worker.thinking",
        "verifier.model",
        "verifier.thinking",
      ],
    },
    {
      title: "Execution & Guardrails",
      keys: [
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
      ],
    },
    {
      title: "Worktree & Verification",
      keys: [
        "worktreeNodeModulesMode",
        "worktreeSetupCommand",
        "perMergeVerifyCommands",
        "finalVerifyCommands",
        "protectedPaths",
        "preserveVerifyCachePaths",
      ],
    },
  ];

  for (const section of sections) {
    lines.push("", `${section.title}:`);
    for (const key of section.keys) {
      lines.push(
        formatConfigRow(
          key,
          getEffectiveConfigValue(config, key),
          sources[key],
        ),
      );
    }
  }

  if (effective.untrustedProjectShellCommands) {
    lines.push(
      "",
      "[WARNING] Untrusted project shell commands in .pi/troop.json (NOT applied until trusted):",
      formatUntrustedProjectCommandsDetails(
        effective.untrustedProjectShellCommands,
      ),
      "These commands will prompt for confirmation on /troop plan or /troop run (ignored in headless mode).",
    );
  }

  lines.push(
    "",
    "Commands: /troop configure  |  /troop configure set <key> <value> [--project]  |  /troop configure unset <key> [--project]  |  /troop configure reset [--project]",
  );

  return lines.join("\n");
}
