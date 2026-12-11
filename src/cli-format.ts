import type {
  RunConfig,
  ScoutDraft,
  ScoutTaskDraft,
  SwarmRun,
  TaskNode,
} from "./types.ts";
import type { ApplyIntegrationMode } from "./worktree.ts";

export interface TroopStatusSnapshotLike {
  run: SwarmRun;
  tasks: TaskNode[];
  blackboardCount: number;
  contractsMarkdown: string;
  activeWorkers: number;
  mergeQueueDepth: number;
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
      "/troop plan <goal> [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier]",
    description: "Scout repo, review/edit contracts, and start swarm on approval",
  },
  {
    name: "run",
    usage:
      "/troop run <goal> [--yes] [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier]",
    description: "Scout, review/freeze contracts, and run swarm to completion",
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
  | { kind: "fail"; reason?: string }
  | { kind: "abort" }
  | { kind: "clean"; deleteBranches: boolean }
  | { kind: "error"; message: string };

export function tokenizeArgs(
  input: string,
): { ok: true; tokens: string[] } | { ok: false; error: string } {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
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
        tokens.push(current);
        current = "";
        inToken = false;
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
    tokens.push(current);
  }
  return { ok: true, tokens };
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

function parsePlanOrRun(
  sub: "plan" | "run",
  rest: readonly string[],
): TroopCommand {
  const configOverrides: Partial<RunConfig> = {};
  const goalParts: string[] = [];
  let yes = false;

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === "--concurrency") {
      const parsed = parsePositiveInt(rest[++i], "--concurrency");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxConcurrency = parsed.value;
    } else if (tok === "--max-budget") {
      const parsed = parsePositiveNumber(rest[++i], "--max-budget");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxBudgetUsd = parsed.value;
    } else if (tok === "--max-spawns") {
      const parsed = parsePositiveInt(rest[++i], "--max-spawns");
      if (!parsed.ok) return { kind: "error", message: parsed.error };
      configOverrides.maxTotalSpawns = parsed.value;
    } else if (tok === "--no-verifier") {
      configOverrides.requireFreshVerifier = false;
    } else if (sub === "run" && (tok === "--yes" || tok === "-y")) {
      yes = true;
    } else if (tok.startsWith("-")) {
      return { kind: "error", message: `Unknown flag "${tok}" for /troop ${sub}` };
    } else {
      goalParts.push(tok);
    }
  }

  const goal = goalParts.join(" ").trim();
  if (!goal) {
    return {
      kind: "error",
      message: `Usage: /troop ${sub} <goal> [--concurrency <n>] [--max-budget <usd>] [--max-spawns <n>] [--no-verifier]`,
    };
  }

  if (sub === "plan") {
    return { kind: "plan", goal, configOverrides };
  }
  return { kind: "run", goal, yes, configOverrides };
}

const VALID_APPLY_MODES = new Set<ApplyIntegrationMode>([
  "ff",
  "merge",
  "cherry-pick",
  "branch",
]);

export function parseTroopCommand(args: string): TroopCommand {
  const tokenized = tokenizeArgs(args.trim());
  if (!tokenized.ok) {
    return { kind: "error", message: tokenized.error };
  }

  const tokens = tokenized.tokens;
  if (tokens.length === 0) {
    return { kind: "help" };
  }

  const [sub, ...rest] = tokens;
  switch (sub) {
    case "help":
    case "--help":
    case "-h":
      return { kind: "help" };

    case "plan":
    case "run":
      return parsePlanOrRun(sub, rest);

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
      return {
        kind: "error",
        message: `Unknown /troop subcommand "${sub}". Run /troop help for available commands.`,
      };
  }
}

export function formatHelpText(): string {
  const lines = ["pi-troop commands:"];
  for (const spec of TROOP_SUBCOMMAND_SPECS) {
    lines.push(`  ${spec.usage}`);
    lines.push(`    ${spec.description}`);
  }
  return lines.join("\n");
}

function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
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

function buildNextCommandHints(snapshot: TroopStatusSnapshotLike): string[] {
  const { run, tasks } = snapshot;
  const hints: string[] = [];

  if (run.status === "completed") {
    hints.push("/troop diff", "/troop apply [ff|merge|cherry-pick|branch]", "/troop clean");
    return hints;
  }
  if (run.status === "contract_review") {
    hints.push("/troop status", "/troop abort");
    return hints;
  }
  if (run.status === "running") {
    hints.push("/troop pause", "/troop diff", "/troop abort");
    return hints;
  }
  if (run.status === "paused") {
    switch (run.pauseReason) {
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
        hints.push("/troop resume");
        break;
      }
      default:
        hints.push("/troop resume", "/troop diff", "/troop abort");
        break;
    }
  }
  return hints;
}

export function formatStatusReport(snapshot: TroopStatusSnapshotLike): string {
  const { run, tasks, blackboardCount, activeWorkers, mergeQueueDepth } =
    snapshot;
  const statusLabel =
    run.status === "paused" && run.pauseReason
      ? `paused (${run.pauseReason})`
      : run.status;

  const lines: string[] = [
    `pi-troop run ${run.id}`,
    `Goal: ${run.goal}`,
    `Status: ${statusLabel} | Contract: v${run.contractVersion}`,
    `Integration: ${run.integrationBranch} @ ${shortSha(run.expectedIntegrationSha)} (base ${shortSha(run.baseCommit)})`,
    `Budget: ${formatUsd(run.budget.estimatedCostUsd)}${run.config.maxBudgetUsd ? ` / ${formatUsd(run.config.maxBudgetUsd)}` : ""} | Tokens: ${run.budget.inputTokens} in / ${run.budget.outputTokens} out | Spawns: ${run.budget.spawnsUsed}/${run.config.maxTotalSpawns}`,
    `Activity: ${activeWorkers} active worker(s), ${mergeQueueDepth} queued for merge, ${blackboardCount} blackboard entr${blackboardCount === 1 ? "y" : "ies"}`,
  ];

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
  } else {
    lines.push("", "Tasks: (none yet)");
  }

  const hints = buildNextCommandHints(snapshot);
  if (hints.length > 0) {
    lines.push("", `Next: ${hints.join("  |  ")}`);
  }

  return lines.join("\n");
}

export function formatWidgetLines(
  snapshot: TroopStatusSnapshotLike | null,
): string[] {
  if (!snapshot) return [];
  const { run, tasks, blackboardCount, activeWorkers, mergeQueueDepth } =
    snapshot;
  const counts = countTasksByStatus(tasks);
  const pauseTag =
    run.status === "paused" && run.pauseReason ? ` (${run.pauseReason})` : "";

  const lines: string[] = [
    `pi-troop [${run.id}] ${run.status}${pauseTag} · v${run.contractVersion}`,
    `tasks: ${counts.integrated}/${counts.total} done · ${activeWorkers} active · ${mergeQueueDepth} merge-q · ${counts.failed} failed${counts.blocked > 0 ? ` · ${counts.blocked} blocked` : ""}`,
    `budget: ${formatUsd(run.budget.estimatedCostUsd)} · spawns ${run.budget.spawnsUsed}/${run.config.maxTotalSpawns} · bb ${blackboardCount}`,
  ];

  if (run.status === "paused") {
    lines.push(
      `paused (${run.pauseReason ?? "user"}) — /troop status or /troop resume`,
    );
  } else if (run.status === "completed") {
    lines.push("completed — /troop diff or /troop apply");
  }

  return lines;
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

  lines.push(`Tasks (${draft.tasks.length}):`);
  for (const t of draft.tasks) {
    const deps = t.dependsOn.length > 0 ? `deps: ${t.dependsOn.join(",")}` : "wave-0";
    const flags: string[] = [];
    if (t.skipPerMergeVerify) flags.push("skipPerMergeVerify");
    if (t.skipVerifier) flags.push("skipVerifier");
    const flagStr = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
    lines.push(
      `  - ${t.id}: ${t.title} (${deps})${flagStr} -> ${t.ownedPaths.join(", ")}`,
    );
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
  if (draft.assumptions.length > 0) {
    lines.push(`Assumptions: ${draft.assumptions.join("; ")}`);
  }
  if (draft.risks.length > 0) {
    lines.push(`Risks: ${draft.risks.join("; ")}`);
  }

  const contractBytes = Buffer.byteLength(draft.contractsMarkdown, "utf8");
  lines.push(`contracts.md: ${contractBytes} bytes`);

  return lines.join("\n");
}

const CONTRACTS_START_MARKER = "<!-- pi-troop:contracts:start -->";
const CONTRACTS_END_MARKER = "<!-- pi-troop:contracts:end -->";
const TASKS_START_MARKER = "<!-- pi-troop:tasks:json:start -->";
const TASKS_END_MARKER = "<!-- pi-troop:tasks:json:end -->";

export function serializeContractReviewForEditor(draft: ScoutDraft): string {
  return [
    CONTRACTS_START_MARKER,
    draft.contractsMarkdown.trimEnd(),
    CONTRACTS_END_MARKER,
    "",
    TASKS_START_MARKER,
    JSON.stringify(draft.tasks, null, 2),
    TASKS_END_MARKER,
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

  // If markers were removed or user edited raw contracts.md, update contractsMarkdown only
  if (cStart === -1 && cEnd === -1 && tStart === -1 && tEnd === -1) {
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

  return {
    ok: true,
    draft: {
      ...baseDraft,
      contractsMarkdown,
      tasks: parsedTasks as ScoutTaskDraft[],
    },
  };
}
