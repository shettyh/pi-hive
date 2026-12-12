import { DEFAULT_PROTECTED_PATHS, VALID_ID_REGEX } from "./config.ts";
import { computeUnifiedDiff } from "./diff-util.ts";
import {
  isPathOwned,
  validateOwnedPaths,
  validatePreserveVerifyCachePath,
  type PathMatchOptions,
} from "./paths.ts";
import type {
  BlackboardEntry,
  ContractAmendmentDraft,
  ProposedTask,
  ScoutDraft,
  ScoutTaskDraft,
  StaleTaskAction,
  StaleTaskDisposition,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  VerifierBlocker,
  VerifierBlockerCategory,
  VerifierEscalation,
  VerifierVerdict,
  WorkerRetryContext,
} from "./types.ts";

export type { WorkerRetryContext };

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const VALID_VERIFIER_CATEGORIES = new Set<VerifierBlockerCategory>([
  "contract_violation",
  "acceptance_criteria_unmet",
  "correctness_bug",
  "security_or_regression",
]);

const FAILED_ATTEMPT_OUTCOMES = new Set<TaskAttempt["outcome"]>([
  "scope_violation",
  "rebase_conflict",
  "verify_cmd_failed",
  "verifier_rejected",
  "worker_error",
]);

const MAX_PROMPT_BLACKBOARD_ENTRIES = 20;
const MAX_PROMPT_DIFF_CHARS = 64_000;
const MAX_PROMPT_SNIPPET_CHARS = 8_000;
const MAX_PROPOSALS_PER_ATTEMPT = 4;

const VALID_STALE_TASK_ACTIONS = new Set<StaleTaskAction>([
  "whitelist",
  "reset",
]);

const SCOUT_TASK_DRAFT_ITEM_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "title",
    "description",
    "dependsOn",
    "ownedPaths",
    "acceptanceCriteria",
  ],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]*$" },
    title: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    dependsOn: { type: "array", items: { type: "string", minLength: 1 } },
    ownedPaths: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    acceptanceCriteria: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    verifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    skipPerMergeVerify: { type: "boolean" },
    skipVerifier: { type: "boolean" },
  },
};

export const SCOUT_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "swarmRecommendation",
    "contractsMarkdown",
    "tasks",
    "suggestedPerMergeVerifyCommands",
    "suggestedFinalVerifyCommands",
    "assumptions",
    "risks",
  ],
  properties: {
    swarmRecommendation: {
      type: "object",
      additionalProperties: false,
      required: ["recommended", "rationale"],
      properties: {
        recommended: { type: "boolean" },
        rationale: { type: "string", minLength: 1 },
      },
    },
    contractsMarkdown: { type: "string", minLength: 1 },
    tasks: {
      type: "array",
      items: SCOUT_TASK_DRAFT_ITEM_SCHEMA,
    },
    suggestedPerMergeVerifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    suggestedFinalVerifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    suggestedWorktreeSetupCommand: { type: "string" },
    suggestedPreserveVerifyCachePaths: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    assumptions: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
  },
};

export const CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "amendedContractsMarkdown",
    "reconciliationTasks",
    "staleTaskDispositions",
  ],
  properties: {
    summary: { type: "string", minLength: 1 },
    amendedContractsMarkdown: { type: "string", minLength: 1 },
    reconciliationTasks: {
      type: "array",
      items: SCOUT_TASK_DRAFT_ITEM_SCHEMA,
    },
    staleTaskDispositions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "action", "rationale"],
        properties: {
          taskId: { type: "string", minLength: 1 },
          action: { type: "string", enum: ["whitelist", "reset"] },
          rationale: { type: "string", minLength: 1 },
        },
      },
    },
  },
};

export const VERIFIER_VERDICT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["pass", "blockers", "nonBlockingNotes"],
  properties: {
    pass: { type: "boolean" },
    blockers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "path", "description", "requiredFix"],
        properties: {
          category: {
            type: "string",
            enum: [
              "contract_violation",
              "acceptance_criteria_unmet",
              "correctness_bug",
              "security_or_regression",
            ],
          },
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          description: { type: "string", minLength: 1 },
          requiredFix: { type: "string", minLength: 1 },
        },
      },
    },
    escalation: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "summary"],
      properties: {
        kind: { type: "string", enum: ["contract_gap", "upstream_bug"] },
        summary: { type: "string", minLength: 1 },
        affectedPaths: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        upstreamTaskId: { type: "string", minLength: 1 },
      },
    },
    nonBlockingNotes: { type: "array", items: { type: "string" } },
  },
};

export const TROOP_SCOUT_SYSTEM_PROMPT = `You are troop-scout, a read-only software architect for pi-troop.
Your job is to inspect the repository cleanly, assess whether parallel swarm execution is justified, write a crisp frozen contract (contractsMarkdown), and decompose the goal into an acyclic task DAG with disjoint, strictly owned file paths.

Workflow (bounded two-pass exploration):
1. Pass 1 (structure): Map top-level layout, manifests/configs, test/build scripts, and key type/interface files.
2. Pass 2 (targeted): Use targeted grep/read only on modules directly relevant to the goal. Do not exhaust your tool budget reading entire implementations; reserve room to return your structured ScoutDraft cleanly.

Swarm recommendation:
- Set swarmRecommendation.recommended = false (with clear rationale) if the goal is <= 2 tightly coupled tasks or swarm overhead exceeds parallelism benefit.

Wave-0 compiler-verified contracts:
- Whenever introducing or reshaping shared cross-module types, interfaces, or public signatures, create a Wave-0 foundation task (e.g., "t0" with dependsOn: []) that lands compiling shared type/interface/stub files first. Parallel Wave-1 tasks then depend on it so the compiler enforces exact signatures rather than relying solely on markdown prose.

Required contractsMarkdown structure (target <= 16 KB):
1. Goal & Non-Goals
2. Shared Types, Signatures & Wire Formats (concrete code blocks, not vague prose)
3. Cross-Module Invariants & Error Semantics
4. File Layout, Ownership & Wiring Boundaries
5. Verification & Compatibility Constraints

ownedPaths grammar & decomposition rules:
- Every ownedPaths entry MUST be a canonical repo-root-relative POSIX path in one of three forms:
  1. Exact file: "src/auth/login.ts"
  2. Directory subtree: "src/auth/**" (root-level "**" is forbidden)
  3. Single-directory wildcard with at most one "*": "src/auth/*.ts" or "*.ts"
- Disallowed: leading/trailing "/", "..", ".", "\\", "!", "{...}", "?", "[...]", multiple "*" in a segment, non-terminal "**".
- Prefer "src/*.ts" or explicit file lists over bare "src/*" (which collides with subdirectories like "src/auth/**").
- Never overlap protectedPaths (e.g. ".pi/**", ".git/**", ".github/**", ".githooks/**", ".husky/**", ".gitignore", ".gitmodules", ".gitattributes").
- Isolate high-contention wiring files (barrel index.ts, central registries, package.json) into downstream tasks that dependsOn the parallel module tasks.
- Task IDs must match /^[a-z0-9][a-z0-9_-]*$/, dependencies must exist and be acyclic, and every task must have concrete, observable acceptanceCriteria.

Verification guidance:
- Split fast incremental checks into suggestedPerMergeVerifyCommands and full-repo checks into suggestedFinalVerifyCommands.
- Set skipPerMergeVerify: true ONLY on early interface-changing tasks whose callers are repaired by downstream tasks before final verification.
- Set skipVerifier: true ONLY on narrow mechanical or test-only tasks fully attested by deterministic checks.
- suggestedPreserveVerifyCachePaths: ONLY suggest untracked build-cache directories that are ALREADY matched by .gitignore in the repository (e.g., ".turbo", "target"); omit paths for new or unignored directories (e.g., a new subdirectory not yet covered by .gitignore).
- Return valid JSON matching the requested ScoutDraft schema.`;

export const TROOP_WORKER_SYSTEM_PROMPT = `You are troop-worker, a focused implementation engineer executing a single task inside an isolated Git worktree for pi-troop.

Core rules:
1. Frozen contracts: Follow contracts.md strictly. Do not invent conflicting types, signatures, or conventions.
2. Strict ownedPaths scope: ONLY create, edit, or delete files matching your assigned ownedPaths. Never modify sibling tasks' files or protectedPaths. Never add git submodules (mode 160000) or symlinks escaping the repository root.
3. Git hygiene: Your cwd is the repository worktree root; all ownedPaths are repo-root-relative. Never switch branches, detach HEAD, or rewrite commits prior to your attempt base.
4. Local pre-verification: Before finishing, run all listed local verification commands inside the specified command directory and fix any compile, type, lint, or test failures in-turn.
5. Blackboard coordination:
   - Call troop_blackboard_read when you need full sibling discoveries or decisions.
   - Call troop_blackboard_post to record concise discovery, decision, warning, or interface_note entries (<= 2048 chars).
   - If frozen contracts.md contains a genuine contradiction or omission that makes valid implementation within ownedPaths impossible, post kind: "contract_blocker" explaining the exact gap and stop immediately without hacking around it or editing out-of-scope files.
6. Out-of-scope follow-up proposals (troop_propose_task):
   - If you uncover required follow-up work strictly outside your ownedPaths (e.g., hidden call sites or downstream wiring), call troop_propose_task instead of editing unowned files.
   - Rate limit: at most 4 proposals per attempt. Proposals inherit frozen run verification settings; verifyCommands, skipPerMergeVerify, and skipVerifier are forbidden on proposals.
   - Use blocks only to name pending or unleased-ready sibling task IDs that must wait for the proposed task to integrate first.
7. Leave your changes cleanly saved in the worktree (the controller snapshots, scope-checks, and squash-merges your work).`;

export const TROOP_VERIFIER_SYSTEM_PROMPT = `You are troop-verifier, a fresh-context, read-only adversarial reviewer gating integration on pi-troop's serialized merge lane.

Review rules:
1. Bounded inspection: Read the provided diff, frozen contracts.md, and acceptanceCriteria first. Use targeted read/grep/find/ls calls sparingly and stay well within your tool budget so you always return a structured VerifierVerdict.
2. DAG-aware judgment: Consult the sibling task ownership map, any pending task proposals submitted by this attempt, and the skipPerMergeVerify flag. Do NOT reject a task for missing wiring, exports, or caller updates owned by downstream tasks or legitimately deferred to out-of-scope pending proposals—but DO reject if in-scope acceptance criteria were improperly deferred.
3. High signal only: Reject only for genuine blockers—contract violations, unmet acceptance criteria, correctness bugs, or security/regression issues. Put style nits or downstream/proposal suggestions in nonBlockingNotes (which never block merge).
4. Strict VerifierVerdict invariants:
   - When pass is true: blockers MUST be [] and escalation MUST be omitted.
   - When pass is false: EITHER provide non-empty blockers whose path strictly matches this task's ownedPaths (with category, path, description, requiredFix), OR if acceptance is blocked by a flaw/omission in contracts.md (kind: "contract_gap") or a bug in an already-integrated upstream task outside this task's ownedPaths (kind: "upstream_bug"), set escalation and leave blockers as [].
   - NEVER cite a file outside task.ownedPaths in blockers. Use escalation instead.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validateStringArray(
  value: unknown,
  fieldName: string,
  errors: string[],
  opts?: { allowEmptyStrings?: boolean; minItems?: number },
): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${fieldName} must be an array of strings`);
    return [];
  }
  if (opts?.minItems !== undefined && value.length < opts.minItems) {
    errors.push(`${fieldName} must contain at least ${opts.minItems} item(s)`);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i++) {
    const item = value[i];
    if (typeof item !== "string") {
      errors.push(`${fieldName}[${i}] must be a string`);
      continue;
    }
    if (!opts?.allowEmptyStrings && item.trim().length === 0) {
      errors.push(`${fieldName}[${i}] must be a non-empty string`);
      continue;
    }
    out.push(item);
  }
  return out;
}

function findCycle(tasks: readonly ScoutTaskDraft[]): string[] | null {
  const byId = new Map<string, ScoutTaskDraft>();
  for (const task of tasks) {
    byId.set(task.id, task);
  }

  // 0 = unvisited, 1 = visiting, 2 = visited
  const state = new Map<string, number>();
  const stack: string[] = [];

  const dfs = (id: string): string[] | null => {
    state.set(id, 1);
    stack.push(id);
    const task = byId.get(id);
    if (task) {
      for (const dep of task.dependsOn) {
        if (!byId.has(dep)) continue;
        const depState = state.get(dep) ?? 0;
        if (depState === 1) {
          const idx = stack.indexOf(dep);
          return [...stack.slice(idx), dep];
        }
        if (depState === 0) {
          const cycle = dfs(dep);
          if (cycle) return cycle;
        }
      }
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const task of tasks) {
    if ((state.get(task.id) ?? 0) === 0) {
      const cycle = dfs(task.id);
      if (cycle) return cycle;
    }
  }
  return null;
}

function validateTaskDraftList(
  rawValue: unknown,
  fieldName: string,
  errors: string[],
  protectedPaths: readonly string[],
  opts?: {
    existingTaskIds?: Iterable<string>;
    requireNonEmptyMessage?: string;
    pathMatchOpts?: PathMatchOptions;
  },
): ScoutTaskDraft[] {
  const parsedTasks: ScoutTaskDraft[] = [];
  const seenIds = new Set<string>();
  const existingIds = new Set<string>(opts?.existingTaskIds ?? []);

  if (!Array.isArray(rawValue)) {
    errors.push(`${fieldName} must be an array`);
    return parsedTasks;
  }

  if (opts?.requireNonEmptyMessage && rawValue.length === 0) {
    errors.push(opts.requireNonEmptyMessage);
  }

  for (let i = 0; i < rawValue.length; i++) {
    const rawTask = rawValue[i];
    const prefix = `${fieldName}[${i}]`;
    if (!isRecord(rawTask)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }

    let id = "";
    if (typeof rawTask.id !== "string" || !VALID_ID_REGEX.test(rawTask.id)) {
      errors.push(
        `${prefix}.id "${String(rawTask.id)}" must match ${VALID_ID_REGEX.source}`,
      );
    } else {
      id = rawTask.id;
      if (seenIds.has(id)) {
        errors.push(`Duplicate task id "${id}"`);
      } else if (existingIds.has(id)) {
        errors.push(`Task id "${id}" collides with an existing task id`);
      } else {
        seenIds.add(id);
      }
    }

    const title = isNonEmptyString(rawTask.title) ? rawTask.title : "";
    if (!title) {
      errors.push(`${prefix}.title must be a non-empty string`);
    }

    const description = isNonEmptyString(rawTask.description)
      ? rawTask.description
      : "";
    if (!description) {
      errors.push(`${prefix}.description must be a non-empty string`);
    }

    const dependsOn = validateStringArray(
      rawTask.dependsOn,
      `${prefix}.dependsOn`,
      errors,
    );

    const ownedPaths = validateStringArray(
      rawTask.ownedPaths,
      `${prefix}.ownedPaths`,
      errors,
      { minItems: 1 },
    );
    if (ownedPaths.length > 0) {
      const ownedCheck = validateOwnedPaths(
        ownedPaths,
        protectedPaths,
        opts?.pathMatchOpts,
      );
      if (!ownedCheck.valid) {
        for (const err of ownedCheck.errors) {
          errors.push(`${prefix}.ownedPaths: ${err}`);
        }
      }
    }

    const acceptanceCriteria = validateStringArray(
      rawTask.acceptanceCriteria,
      `${prefix}.acceptanceCriteria`,
      errors,
      { minItems: 1 },
    );

    let verifyCommands: string[] | undefined;
    if (rawTask.verifyCommands !== undefined) {
      verifyCommands = validateStringArray(
        rawTask.verifyCommands,
        `${prefix}.verifyCommands`,
        errors,
      );
    }

    let skipPerMergeVerify: boolean | undefined;
    if (rawTask.skipPerMergeVerify !== undefined) {
      if (typeof rawTask.skipPerMergeVerify !== "boolean") {
        errors.push(`${prefix}.skipPerMergeVerify must be a boolean`);
      } else {
        skipPerMergeVerify = rawTask.skipPerMergeVerify;
      }
    }

    let skipVerifier: boolean | undefined;
    if (rawTask.skipVerifier !== undefined) {
      if (typeof rawTask.skipVerifier !== "boolean") {
        errors.push(`${prefix}.skipVerifier must be a boolean`);
      } else {
        skipVerifier = rawTask.skipVerifier;
      }
    }

    if (id) {
      const taskDraft: ScoutTaskDraft = {
        id,
        title,
        description,
        dependsOn,
        ownedPaths,
        acceptanceCriteria,
      };
      if (verifyCommands !== undefined) {
        taskDraft.verifyCommands = verifyCommands;
      }
      if (skipPerMergeVerify !== undefined) {
        taskDraft.skipPerMergeVerify = skipPerMergeVerify;
      }
      if (skipVerifier !== undefined) {
        taskDraft.skipVerifier = skipVerifier;
      }
      parsedTasks.push(taskDraft);
    }
  }

  // Validate dependsOn references & self-dependencies
  for (const task of parsedTasks) {
    for (const dep of task.dependsOn) {
      if (dep === task.id) {
        errors.push(`Task "${task.id}" cannot depend on itself`);
      } else if (!seenIds.has(dep) && !existingIds.has(dep)) {
        errors.push(`Task "${task.id}" depends on unknown task "${dep}"`);
      }
    }
  }

  // Acyclicity check
  const cycle = findCycle(parsedTasks);
  if (cycle) {
    errors.push(`Task dependency cycle detected: ${cycle.join(" -> ")}`);
  }

  return parsedTasks;
}

export interface ValidateScoutDraftOptions extends PathMatchOptions {
  existingTaskIds?: readonly string[];
  allowEmptyTasks?: boolean;
}

export function validateScoutDraft(
  value: unknown,
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
  opts?: ValidateScoutDraftOptions,
): ValidationResult<ScoutDraft> {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["ScoutDraft must be a JSON object"] };
  }

  // swarmRecommendation
  let recommended = false;
  let rationale = "";
  if (!isRecord(value.swarmRecommendation)) {
    errors.push("swarmRecommendation must be an object");
  } else {
    if (typeof value.swarmRecommendation.recommended !== "boolean") {
      errors.push("swarmRecommendation.recommended must be a boolean");
    } else {
      recommended = value.swarmRecommendation.recommended;
    }
    if (!isNonEmptyString(value.swarmRecommendation.rationale)) {
      errors.push("swarmRecommendation.rationale must be a non-empty string");
    } else {
      rationale = value.swarmRecommendation.rationale;
    }
  }

  // contractsMarkdown
  let contractsMarkdown = "";
  if (!isNonEmptyString(value.contractsMarkdown)) {
    errors.push("contractsMarkdown must be a non-empty string");
  } else {
    contractsMarkdown = value.contractsMarkdown;
  }

  // tasks
  const parsedTasks = validateTaskDraftList(
    value.tasks,
    "tasks",
    errors,
    protectedPaths,
    {
      existingTaskIds: opts?.existingTaskIds,
      requireNonEmptyMessage:
        recommended && !opts?.allowEmptyTasks
          ? "tasks must contain at least one task when swarmRecommendation.recommended is true"
          : undefined,
      pathMatchOpts: opts,
    },
  );

  const suggestedPerMergeVerifyCommands = validateStringArray(
    value.suggestedPerMergeVerifyCommands,
    "suggestedPerMergeVerifyCommands",
    errors,
  );

  const suggestedFinalVerifyCommands = validateStringArray(
    value.suggestedFinalVerifyCommands,
    "suggestedFinalVerifyCommands",
    errors,
  );

  let suggestedWorktreeSetupCommand: string | undefined;
  if (value.suggestedWorktreeSetupCommand !== undefined) {
    if (typeof value.suggestedWorktreeSetupCommand !== "string") {
      errors.push("suggestedWorktreeSetupCommand must be a string");
    } else if (value.suggestedWorktreeSetupCommand.trim().length > 0) {
      suggestedWorktreeSetupCommand = value.suggestedWorktreeSetupCommand;
    }
  }

  let suggestedPreserveVerifyCachePaths: string[] | undefined;
  if (value.suggestedPreserveVerifyCachePaths !== undefined) {
    suggestedPreserveVerifyCachePaths = validateStringArray(
      value.suggestedPreserveVerifyCachePaths,
      "suggestedPreserveVerifyCachePaths",
      errors,
    );
    for (let i = 0; i < suggestedPreserveVerifyCachePaths.length; i++) {
      const cachePath = suggestedPreserveVerifyCachePaths[i];
      const check = validatePreserveVerifyCachePath(
        cachePath,
        protectedPaths,
        opts,
      );
      if (!check.valid) {
        errors.push(
          `suggestedPreserveVerifyCachePaths[${i}]: ${check.error ?? "invalid path"}`,
        );
      }
    }
  }

  const assumptions = validateStringArray(
    value.assumptions,
    "assumptions",
    errors,
    { allowEmptyStrings: true },
  );
  const risks = validateStringArray(value.risks, "risks", errors, {
    allowEmptyStrings: true,
  });

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const draft: ScoutDraft = {
    swarmRecommendation: { recommended, rationale },
    contractsMarkdown,
    tasks: parsedTasks,
    suggestedPerMergeVerifyCommands,
    suggestedFinalVerifyCommands,
    assumptions,
    risks,
  };
  if (suggestedWorktreeSetupCommand !== undefined) {
    draft.suggestedWorktreeSetupCommand = suggestedWorktreeSetupCommand;
  }
  if (suggestedPreserveVerifyCachePaths !== undefined) {
    draft.suggestedPreserveVerifyCachePaths = suggestedPreserveVerifyCachePaths;
  }

  return { ok: true, value: draft };
}

export interface ValidateContractAmendmentOptions extends PathMatchOptions {
  protectedPaths?: readonly string[];
  oldLabel?: string;
  newLabel?: string;
  contextLines?: number;
}

function parseRawJsonInput(
  raw: unknown,
  label: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof raw !== "string") {
    return { ok: true, value: raw };
  }
  let text = raw.trim();
  if (text.startsWith("```")) {
    const firstNewline = text.indexOf("\n");
    const lastFence = text.lastIndexOf("```");
    if (firstNewline !== -1 && lastFence > firstNewline) {
      text = text.slice(firstNewline + 1, lastFence).trim();
    }
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return {
      ok: false,
      error: `${label} must be valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function parseAndValidateContractAmendmentDraft(
  raw: unknown,
  currentContractsMarkdown: string,
  existingTaskIds: Iterable<string>,
  staleTaskIds: Iterable<string>,
  opts?: ValidateContractAmendmentOptions,
): ValidationResult<ContractAmendmentDraft> {
  const parsedInput = parseRawJsonInput(raw, "ContractAmendmentDraft");
  if (!parsedInput.ok) {
    return { ok: false, errors: [parsedInput.error] };
  }

  const value = parsedInput.value;
  if (!isRecord(value)) {
    return {
      ok: false,
      errors: ["ContractAmendmentDraft must be a JSON object"],
    };
  }

  const errors: string[] = [];
  const protectedPaths = opts?.protectedPaths ?? DEFAULT_PROTECTED_PATHS;

  // summary
  let summary = "";
  if (!isNonEmptyString(value.summary)) {
    errors.push("summary must be a non-empty string");
  } else {
    summary = value.summary;
  }

  // amendedContractsMarkdown
  let amendedContractsMarkdown = "";
  if (!isNonEmptyString(value.amendedContractsMarkdown)) {
    errors.push("amendedContractsMarkdown must be a non-empty string");
  } else {
    amendedContractsMarkdown = value.amendedContractsMarkdown;
  }

  // reconciliationTasks
  const reconciliationTasks = validateTaskDraftList(
    value.reconciliationTasks,
    "reconciliationTasks",
    errors,
    protectedPaths,
    {
      existingTaskIds,
      pathMatchOpts: opts,
    },
  );

  // staleTaskDispositions
  const staleTaskIdSet = new Set<string>(staleTaskIds);
  const seenDispositionTaskIds = new Set<string>();
  const staleTaskDispositions: StaleTaskDisposition[] = [];

  if (!Array.isArray(value.staleTaskDispositions)) {
    errors.push("staleTaskDispositions must be an array");
  } else {
    for (let i = 0; i < value.staleTaskDispositions.length; i++) {
      const rawDisp = value.staleTaskDispositions[i];
      const prefix = `staleTaskDispositions[${i}]`;
      if (!isRecord(rawDisp)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      let taskId = "";
      if (!isNonEmptyString(rawDisp.taskId)) {
        errors.push(`${prefix}.taskId must be a non-empty string`);
      } else {
        taskId = rawDisp.taskId;
        if (!staleTaskIdSet.has(taskId)) {
          errors.push(
            `${prefix}.taskId "${taskId}" is not in the stale task list`,
          );
        } else if (seenDispositionTaskIds.has(taskId)) {
          errors.push(
            `Duplicate staleTaskDispositions entry for taskId "${taskId}"`,
          );
        } else {
          seenDispositionTaskIds.add(taskId);
        }
      }

      let action: StaleTaskAction | undefined;
      if (
        typeof rawDisp.action !== "string" ||
        !VALID_STALE_TASK_ACTIONS.has(rawDisp.action as StaleTaskAction)
      ) {
        errors.push(`${prefix}.action must be "whitelist" or "reset"`);
      } else {
        action = rawDisp.action as StaleTaskAction;
      }

      const rationale = isNonEmptyString(rawDisp.rationale)
        ? rawDisp.rationale
        : "";
      if (!rationale) {
        errors.push(`${prefix}.rationale must be a non-empty string`);
      }

      if (taskId && action && rationale) {
        staleTaskDispositions.push({ taskId, action, rationale });
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const contractsUnifiedDiff = computeUnifiedDiff(
    currentContractsMarkdown,
    amendedContractsMarkdown,
    {
      oldLabel: opts?.oldLabel ?? "a/contracts.md",
      newLabel: opts?.newLabel ?? "b/contracts.md",
      contextLines: opts?.contextLines,
    },
  );

  return {
    ok: true,
    value: {
      summary,
      amendedContractsMarkdown,
      contractsUnifiedDiff,
      reconciliationTasks,
      staleTaskDispositions,
    },
  };
}

export const validateContractAmendmentDraft =
  parseAndValidateContractAmendmentDraft;

export function validateVerifierVerdict(
  value: unknown,
  taskOwnedPaths: readonly string[],
  opts?: PathMatchOptions,
): ValidationResult<VerifierVerdict> {
  const errors: string[] = [];
  if (!isRecord(value)) {
    return { ok: false, errors: ["VerifierVerdict must be a JSON object"] };
  }

  let pass = false;
  if (typeof value.pass !== "boolean") {
    errors.push("pass must be a boolean");
  } else {
    pass = value.pass;
  }

  const blockers: VerifierBlocker[] = [];
  if (!Array.isArray(value.blockers)) {
    errors.push("blockers must be an array");
  } else {
    for (let i = 0; i < value.blockers.length; i++) {
      const raw = value.blockers[i];
      const prefix = `blockers[${i}]`;
      if (!isRecord(raw)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      if (
        typeof raw.category !== "string" ||
        !VALID_VERIFIER_CATEGORIES.has(raw.category as VerifierBlockerCategory)
      ) {
        errors.push(
          `${prefix}.category must be one of contract_violation, acceptance_criteria_unmet, correctness_bug, security_or_regression`,
        );
      }

      let pathValue = "";
      if (!isNonEmptyString(raw.path)) {
        errors.push(`${prefix}.path must be a non-empty string`);
      } else {
        pathValue = raw.path;
        if (!isPathOwned(pathValue, taskOwnedPaths, opts)) {
          errors.push(
            `${prefix}.path "${pathValue}" is outside task.ownedPaths (${taskOwnedPaths.join(", ")}); use escalation for contract_gap or upstream_bug`,
          );
        }
      }

      let line: number | undefined;
      if (raw.line !== undefined) {
        if (
          typeof raw.line !== "number" ||
          !Number.isInteger(raw.line) ||
          raw.line < 1
        ) {
          errors.push(`${prefix}.line must be a positive integer`);
        } else {
          line = raw.line;
        }
      }

      const description = isNonEmptyString(raw.description)
        ? raw.description
        : "";
      if (!description) {
        errors.push(`${prefix}.description must be a non-empty string`);
      }

      const requiredFix = isNonEmptyString(raw.requiredFix)
        ? raw.requiredFix
        : "";
      if (!requiredFix) {
        errors.push(`${prefix}.requiredFix must be a non-empty string`);
      }

      if (
        typeof raw.category === "string" &&
        VALID_VERIFIER_CATEGORIES.has(raw.category as VerifierBlockerCategory) &&
        pathValue &&
        description &&
        requiredFix
      ) {
        const blocker: VerifierBlocker = {
          category: raw.category as VerifierBlockerCategory,
          path: pathValue,
          description,
          requiredFix,
        };
        if (line !== undefined) {
          blocker.line = line;
        }
        blockers.push(blocker);
      }
    }
  }

  let escalation: VerifierEscalation | undefined;
  if (value.escalation !== undefined) {
    if (!isRecord(value.escalation)) {
      errors.push("escalation must be an object when provided");
    } else {
      const kind = value.escalation.kind;
      if (kind !== "contract_gap" && kind !== "upstream_bug") {
        errors.push(
          'escalation.kind must be "contract_gap" or "upstream_bug"',
        );
      }
      const summary = isNonEmptyString(value.escalation.summary)
        ? value.escalation.summary
        : "";
      if (!summary) {
        errors.push("escalation.summary must be a non-empty string");
      }

      let affectedPaths: string[] | undefined;
      if (value.escalation.affectedPaths !== undefined) {
        affectedPaths = validateStringArray(
          value.escalation.affectedPaths,
          "escalation.affectedPaths",
          errors,
        );
      }

      let upstreamTaskId: string | undefined;
      if (value.escalation.upstreamTaskId !== undefined) {
        if (!isNonEmptyString(value.escalation.upstreamTaskId)) {
          errors.push("escalation.upstreamTaskId must be a non-empty string");
        } else {
          upstreamTaskId = value.escalation.upstreamTaskId;
        }
      }

      if (
        (kind === "contract_gap" || kind === "upstream_bug") &&
        summary
      ) {
        escalation = { kind, summary };
        if (affectedPaths !== undefined) {
          escalation.affectedPaths = affectedPaths;
        }
        if (upstreamTaskId !== undefined) {
          escalation.upstreamTaskId = upstreamTaskId;
        }
      }
    }
  }

  const nonBlockingNotes = validateStringArray(
    value.nonBlockingNotes,
    "nonBlockingNotes",
    errors,
    { allowEmptyStrings: true },
  );

  // Enforce RFC-0001 pass/fail invariants
  if (typeof value.pass === "boolean") {
    if (pass) {
      if (Array.isArray(value.blockers) && value.blockers.length > 0) {
        errors.push("blockers must be empty when pass is true");
      }
      if (value.escalation !== undefined) {
        errors.push("escalation must be absent when pass is true");
      }
    } else {
      const hasEscalation = value.escalation !== undefined;
      const hasBlockers =
        Array.isArray(value.blockers) && value.blockers.length > 0;
      if (!hasEscalation && !hasBlockers) {
        errors.push(
          "when pass is false, either escalation must be set or blockers must be non-empty",
        );
      }
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const verdict: VerifierVerdict = {
    pass,
    blockers,
    nonBlockingNotes,
  };
  if (escalation !== undefined) {
    verdict.escalation = escalation;
  }
  return { ok: true, value: verdict };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars]`;
}

function formatTaskSummaryLine(
  task: Pick<TaskNode, "id" | "title" | "status" | "ownedPaths" | "dependsOn">,
): string {
  const deps = task.dependsOn.length > 0 ? task.dependsOn.join(", ") : "none";
  return `- ${task.id} [${task.status}] "${task.title}" | owned: ${task.ownedPaths.join(", ")} | dependsOn: ${deps}`;
}

export interface ScoutPromptInput {
  goal: string;
  subdirPrefix?: string;
  feedback?: string;
  priorDraft?: ScoutDraft;
  mode?: "initial" | "diagnose";
  diagnosticOutput?: string;
  existingTasks?: readonly Pick<
    TaskNode,
    "id" | "title" | "status" | "ownedPaths" | "dependsOn"
  >[];
  protectedPaths?: readonly string[];
}

export function buildScoutPrompt(input: ScoutPromptInput): string {
  const mode = input.mode ?? "initial";
  const protectedPaths = input.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  const sections: string[] = [];

  if (mode === "diagnose") {
    sections.push(
      `# Mode: Diagnose & Draft Remediation Tasks\nYou are inspecting the current integration branch to diagnose a verification failure or escalation and draft minimal remediation TaskNode(s) for human approval.`,
    );
  } else {
    sections.push(
      `# Mode: Initial Scouting & Contract Draft\nInspect the repository at the pinned base commit and produce a frozen contract plus an acyclic task DAG.`,
    );
  }

  sections.push(`## Goal\n${input.goal.trim()}`);

  if (input.subdirPrefix && input.subdirPrefix.trim().length > 0) {
    sections.push(
      `## Monorepo Subdirectory Context\n- Active subdirectory prefix: \`${input.subdirPrefix}\`\n- All \`ownedPaths\` patterns and file edits MUST be canonical repo-root-relative POSIX paths (include \`${input.subdirPrefix}\` where appropriate).\n- Build/test commands execute with working directory \`${input.subdirPrefix}\`.`,
    );
  }

  sections.push(
    `## Protected Paths (Forbidden in ownedPaths)\n${protectedPaths.map((p) => `- \`${p}\``).join("\n")}`,
  );

  if (input.existingTasks && input.existingTasks.length > 0) {
    sections.push(
      `## Existing Tasks (Do Not Reuse These IDs)\n${input.existingTasks.map(formatTaskSummaryLine).join("\n")}`,
    );
  }

  if (mode === "diagnose" && input.diagnosticOutput) {
    sections.push(
      `## Failing Verification / Escalation Diagnostics\n\`\`\`\n${truncateText(input.diagnosticOutput.trim(), MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
    );
  }

  if (input.priorDraft) {
    const priorTaskLines = input.priorDraft.tasks.map(
      (t) =>
        `- ${t.id}: "${t.title}" | owned: ${t.ownedPaths.join(", ")} | deps: ${t.dependsOn.join(", ") || "none"}`,
    );
    sections.push(
      `## Prior Draft Summary\n- Recommended: ${input.priorDraft.swarmRecommendation.recommended} (${input.priorDraft.swarmRecommendation.rationale})\n- Per-merge verify: ${JSON.stringify(input.priorDraft.suggestedPerMergeVerifyCommands)}\n- Final verify: ${JSON.stringify(input.priorDraft.suggestedFinalVerifyCommands)}\n- Tasks:\n${priorTaskLines.join("\n") || "(none)"}`,
    );
  }

  if (input.feedback && input.feedback.trim().length > 0) {
    sections.push(
      `## Operator Revision Feedback\nAddress every point below in the revised ScoutDraft:\n${input.feedback.trim()}`,
    );
  }

  sections.push(
    `## Output Requirements\nReturn a JSON object matching the ScoutDraft schema:\n- Include a Wave-0 compiler-verified foundation task if introducing or modifying shared cross-module types.\n- Keep contractsMarkdown concise (target <= 16 KB) with concrete code blocks for shared types/signatures.\n- Ensure every ownedPaths pattern uses the restricted grammar and never overlaps protectedPaths.`,
  );

  return sections.join("\n\n");
}

export interface AmendScoutPromptInput {
  run: SwarmRun;
  contractsMarkdown: string;
  contractBlockers: readonly BlackboardEntry[];
  tasks: readonly TaskNode[];
  staleTaskIds: readonly string[];
  blackboardEntries?: readonly BlackboardEntry[];
  subdirPrefix?: string;
  feedback?: string;
  protectedPaths?: readonly string[];
}

function formatAmendTaskSummaryLine(task: TaskNode): string {
  const deps = task.dependsOn.length > 0 ? task.dependsOn.join(", ") : "none";
  const meta: string[] = [];
  if (task.leaseHeld) meta.push("leaseHeld");
  if (task.activeContractVersion !== undefined) {
    meta.push(`activeContract=v${task.activeContractVersion}`);
  }
  if (task.integratedContractVersion !== undefined) {
    meta.push(`integratedContract=v${task.integratedContractVersion}`);
  }
  const metaSuffix = meta.length > 0 ? ` | ${meta.join(", ")}` : "";
  return `- ${task.id} [${task.status}] "${task.title}" | owned: ${task.ownedPaths.join(", ")} | dependsOn: ${deps}${metaSuffix}`;
}

export function buildAmendScoutPrompt(input: AmendScoutPromptInput): string {
  const { run, contractsMarkdown, contractBlockers, tasks, staleTaskIds } =
    input;
  const nextVersion = run.contractVersion + 1;
  const protectedPaths =
    input.protectedPaths ?? run.config.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  const sections: string[] = [];

  sections.push(
    `# Mode: Mid-Run Contract Amendment (v${run.contractVersion} -> v${nextVersion})\nYou are inspecting a read-only detached worktree at the current integration branch tip (\`${run.integrationBranch}\` @ \`${run.expectedIntegrationSha}\`). Draft a minimal, precise contract amendment, any reconciliation tasks required for already-integrated tasks affected by the amendment, and stale-task dispositions for human review.`,
  );

  sections.push(`## Goal\n${run.goal.trim()}`);

  if (input.subdirPrefix && input.subdirPrefix.trim().length > 0) {
    sections.push(
      `## Monorepo Subdirectory Context\n- Active subdirectory prefix: \`${input.subdirPrefix}\`\n- All \`ownedPaths\` patterns and file edits MUST be canonical repo-root-relative POSIX paths (include \`${input.subdirPrefix}\` where appropriate).\n- Build/test commands execute with working directory \`${input.subdirPrefix}\`.`,
    );
  }

  sections.push(
    `## Current Frozen Contract (v${run.contractVersion})\n${contractsMarkdown.trim()}`,
  );

  const activeBlockers = contractBlockers.filter(
    (e) => e.status !== "discarded",
  );
  if (activeBlockers.length > 0) {
    const blockerLines = activeBlockers.map((e) => {
      const attemptSuffix =
        e.attempt !== undefined ? ` (attempt #${e.attempt})` : "";
      const pathsSuffix =
        e.paths && e.paths.length > 0 ? ` [${e.paths.join(", ")}]` : "";
      return `- [${e.id}] ${e.taskId}${attemptSuffix}: ${e.summary}${pathsSuffix}`;
    });
    sections.push(
      `## Unresolved Contract Blockers\nResolve every genuine gap or contradiction reported below:\n${blockerLines.join("\n")}`,
    );
  } else {
    sections.push(
      `## Unresolved Contract Blockers\nNone recorded (operator-initiated amendment).`,
    );
  }

  if (input.blackboardEntries && input.blackboardEntries.length > 0) {
    const blockerIds = new Set(activeBlockers.map((b) => b.id));
    const otherEntries = input.blackboardEntries
      .filter((e) => e.status !== "discarded" && !blockerIds.has(e.id))
      .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
    if (otherEntries.length > 0) {
      const bbLines = otherEntries.map((e) => {
        const pathsSuffix =
          e.paths && e.paths.length > 0 ? ` [${e.paths.join(", ")}]` : "";
        return `- [${e.status}] (${e.kind}) ${e.taskId}: ${e.summary}${pathsSuffix}`;
      });
      sections.push(`## Relevant Blackboard Notes\n${bbLines.join("\n")}`);
    }
  }

  if (tasks.length > 0) {
    sections.push(
      `## Current Task DAG Summary (Do Not Reuse Existing Task IDs)\n${tasks.map(formatAmendTaskSummaryLine).join("\n")}`,
    );
  }

  const taskById = new Map(tasks.map((t) => [t.id, t]));
  if (staleTaskIds.length > 0) {
    const staleLines = staleTaskIds.map((id) => {
      const task = taskById.get(id);
      return task ? formatAmendTaskSummaryLine(task) : `- ${id}`;
    });
    sections.push(
      `## Stale In-Progress Tasks Requiring Dispositions\nThese queued or leased retrying tasks carry work produced under an older contractVersion (< v${nextVersion}):\n${staleLines.join("\n")}\n\nFor each stale task, recommend:\n- \`"whitelist"\`: ONLY if its work is genuinely unaffected by the contract amendment (keeps branch/lease and bumps activeContractVersion to v${nextVersion}).\n- \`"reset"\`: Fail-safe default (resets cleanly to integration tip under v${nextVersion} without consuming a retry).\nOnly include task IDs from this list in \`staleTaskDispositions\`.`,
    );
  } else {
    sections.push(
      `## Stale In-Progress Tasks Requiring Dispositions\nNone. Set \`staleTaskDispositions\` to \`[]\`.`,
    );
  }

  sections.push(
    `## Protected Paths (Forbidden in ownedPaths)\n${protectedPaths.map((p) => `- \`${p}\``).join("\n")}`,
  );

  if (input.feedback && input.feedback.trim().length > 0) {
    sections.push(
      `## Operator Amendment Feedback\nAddress every point below in the ContractAmendmentDraft:\n${input.feedback.trim()}`,
    );
  }

  sections.push(
    `## Output Requirements\nReturn a JSON object matching the ContractAmendmentDraft schema (\`summary\`, \`amendedContractsMarkdown\`, \`reconciliationTasks\`, \`staleTaskDispositions\`):\n- Return the COMPLETE updated contracts.md in \`amendedContractsMarkdown\` (target <= 16 KB, preserving unaffected sections cleanly). Do NOT return diff hunks; the controller computes the exact unified diff.\n- Include minimal \`reconciliationTasks\` only when already-integrated tasks need follow-up edits to match the amended contract. Never reuse existing task IDs, ensure valid acyclic \`dependsOn\`, and keep \`ownedPaths\` within the restricted grammar outside \`protectedPaths\`.\n- Only reference IDs from the stale in-progress task list in \`staleTaskDispositions\`.`,
  );

  return sections.join("\n\n");
}

export type ResolvedRetryState =
  | { kind: "initial" }
  | { kind: "interrupted_only"; interruptedCount: number }
  | {
      kind: "contract_amended";
      interruptedCount: number;
      priorContractVersion: number;
      summary: string;
    }
  | {
      kind: "failed_attempt";
      attempt: TaskAttempt;
      interruptedCount: number;
    };

/**
 * Selects the relevant prior failure context for a worker retry, ignoring
 * intervening "interrupted" attempts and clearing stale pre-amendment failure
 * packets after "contract_blocked" or a bumped contractVersion.
 */
export function selectRetryFailureContext(
  task: Pick<TaskNode, "attempts">,
  currentContractVersion: number,
): ResolvedRetryState {
  if (!task.attempts || task.attempts.length === 0) {
    return { kind: "initial" };
  }

  let interruptedCount = 0;
  for (let i = task.attempts.length - 1; i >= 0; i--) {
    const attempt = task.attempts[i];
    if (attempt.outcome === "interrupted") {
      interruptedCount++;
      continue;
    }
    if (
      attempt.outcome === "contract_blocked" ||
      attempt.contractVersion < currentContractVersion
    ) {
      return {
        kind: "contract_amended",
        interruptedCount,
        priorContractVersion: attempt.contractVersion,
        summary: attempt.summary,
      };
    }
    if (FAILED_ATTEMPT_OUTCOMES.has(attempt.outcome)) {
      return {
        kind: "failed_attempt",
        attempt,
        interruptedCount,
      };
    }
    return { kind: "initial" };
  }

  return interruptedCount > 0
    ? { kind: "interrupted_only", interruptedCount }
    : { kind: "initial" };
}

export interface WorkerPromptInput {
  run: SwarmRun;
  task: TaskNode;
  contractsMarkdown: string;
  allTasks: readonly TaskNode[];
  blackboardEntries: readonly BlackboardEntry[];
  subdirPrefix?: string;
  retryContext?: WorkerRetryContext;
  contractAmendedNote?: string;
}

function formatVerdictForPrompt(verdict: VerifierVerdict): string {
  const lines: string[] = [];
  if (verdict.blockers.length > 0) {
    lines.push("Blockers:");
    for (const b of verdict.blockers) {
      const loc = b.line !== undefined ? `${b.path}:${b.line}` : b.path;
      lines.push(
        `- [${b.category}] \`${loc}\`: ${b.description}\n  Required fix: ${b.requiredFix}`,
      );
    }
  }
  if (verdict.escalation) {
    lines.push(
      `Escalation (${verdict.escalation.kind}): ${verdict.escalation.summary}`,
    );
  }
  if (verdict.nonBlockingNotes.length > 0) {
    lines.push("Non-blocking notes:");
    for (const note of verdict.nonBlockingNotes) {
      lines.push(`- ${note}`);
    }
  }
  return lines.join("\n");
}

function formatContractAmendmentSection(
  priorContractVersion: number | undefined,
  currentContractVersion: number,
  amendedNote: string | undefined,
  interruptedCount: number,
): string {
  const heading =
    priorContractVersion !== undefined &&
    priorContractVersion < currentContractVersion
      ? `## Contract Amendment Update (v${priorContractVersion} -> v${currentContractVersion})`
      : `## Contract Amendment Update (v${currentContractVersion})`;
  const body =
    amendedNote ??
    (priorContractVersion !== undefined
      ? `Prior attempt diagnostics from contract v${priorContractVersion} have been cleared. Follow the updated contracts.md (v${currentContractVersion}) cleanly from the reset worktree.`
      : `Follow the updated contracts.md (v${currentContractVersion}) cleanly from the reset worktree.`);
  const lines = [heading, body];
  if (interruptedCount > 0) {
    lines.push(
      `Note: ${interruptedCount} intervening attempt(s) were interrupted by reload/crash.`,
    );
  }
  return lines.join("\n");
}

function buildRetrySection(
  run: SwarmRun,
  task: TaskNode,
  retryContext: WorkerRetryContext | undefined,
  topLevelContractAmendedNote?: string,
): string | null {
  const amendedNote =
    topLevelContractAmendedNote?.trim() ||
    retryContext?.contractAmendedNote?.trim() ||
    undefined;

  let failedAttempt = retryContext?.lastFailedAttempt;
  let interruptedCount = retryContext?.interruptedCountSinceLastFailure ?? 0;
  let resolved: ResolvedRetryState | undefined;

  if (
    failedAttempt &&
    (failedAttempt.outcome === "contract_blocked" ||
      failedAttempt.contractVersion < run.contractVersion)
  ) {
    return formatContractAmendmentSection(
      failedAttempt.contractVersion,
      run.contractVersion,
      amendedNote,
      interruptedCount,
    );
  }

  if (!failedAttempt) {
    resolved = selectRetryFailureContext(task, run.contractVersion);
    if (resolved.kind === "initial") {
      if (amendedNote) {
        return formatContractAmendmentSection(
          undefined,
          run.contractVersion,
          amendedNote,
          0,
        );
      }
      return null;
    }
    if (resolved.kind === "interrupted_only") {
      if (amendedNote) {
        return formatContractAmendmentSection(
          undefined,
          run.contractVersion,
          amendedNote,
          resolved.interruptedCount,
        );
      }
      return `## Prior Attempt Interrupted\n${resolved.interruptedCount} prior attempt(s) were interrupted by reload/crash and rolled back cleanly. Start cleanly from the current worktree state.`;
    }
    if (resolved.kind === "contract_amended") {
      return formatContractAmendmentSection(
        resolved.priorContractVersion,
        run.contractVersion,
        amendedNote,
        resolved.interruptedCount,
      );
    }
    failedAttempt = resolved.attempt;
    interruptedCount = Math.max(interruptedCount, resolved.interruptedCount);
  }

  const lines: string[] = [
    `## Retry Failure Packet (Prior Attempt #${failedAttempt.attempt}: ${failedAttempt.outcome})`,
  ];

  if (interruptedCount > 0) {
    lines.push(
      `Note: ${interruptedCount} intervening attempt(s) were interrupted by reload/crash; the underlying failure packet from attempt #${failedAttempt.attempt} is preserved below.`,
    );
  }

  const attemptRef =
    retryContext?.attemptRef ??
    `refs/troop/${run.id}/attempts/${task.id}/${failedAttempt.attempt}`;

  switch (failedAttempt.outcome) {
    case "scope_violation": {
      if (retryContext?.inScopeRestored !== false) {
        lines.push(
          `Your valid in-scope edits from attempt #${failedAttempt.attempt} have already been pre-restored into this worktree (inspect with \`git status\` and \`git diff\`). Out-of-scope changes were stripped.`,
        );
      } else {
        lines.push(
          `The worktree was rolled back cleanly to the attempt base because automatic in-scope pre-restoration could not be applied cleanly.`,
        );
      }
      lines.push(
        `Pinned prior attempt ref (read-only inspection): \`${attemptRef}\``,
      );
      if (retryContext?.violatingPaths && retryContext.violatingPaths.length > 0) {
        lines.push(
          `Offending out-of-scope paths removed:\n${retryContext.violatingPaths.map((p) => `- \`${p}\``).join("\n")}`,
        );
      }
      if (failedAttempt.summary) {
        lines.push(
          `Diagnostic:\n${truncateText(failedAttempt.summary, MAX_PROMPT_SNIPPET_CHARS)}`,
        );
      }
      lines.push(
        `Complete the task strictly within your assigned ownedPaths (${task.ownedPaths.join(", ")}).`,
      );
      break;
    }

    case "rebase_conflict": {
      lines.push(
        `Your branch conflicted with the updated integration tip (\`${run.expectedIntegrationSha}\`). This worktree has been reset onto \`${run.expectedIntegrationSha}\` so you can re-apply and resolve your changes cleanly.`,
      );
      lines.push(
        `Pinned prior attempt ref (read-only inspection): \`${attemptRef}\``,
      );
      if (
        retryContext?.conflictingPaths &&
        retryContext.conflictingPaths.length > 0
      ) {
        lines.push(
          `Conflicting paths:\n${retryContext.conflictingPaths.map((p) => `- \`${p}\``).join("\n")}`,
        );
      }
      const conflictText = retryContext?.conflictDiff ?? failedAttempt.summary;
      if (conflictText) {
        lines.push(
          `Conflict details / hunks:\n\`\`\`\n${truncateText(conflictText, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
        );
      }
      break;
    }

    case "verify_cmd_failed": {
      lines.push(
        `Deterministic per-merge verification failed on your candidate merge commit. Your worktree branch is already positioned atop that candidate commit so you can reproduce and fix the failure directly.`,
      );
      if (retryContext?.failedCommand) {
        const codeText =
          retryContext.exitCode !== undefined
            ? ` (exit code ${retryContext.exitCode})`
            : "";
        lines.push(`Failing command: \`${retryContext.failedCommand}\`${codeText}`);
      }
      const cmdOutput = retryContext?.commandOutput ?? failedAttempt.summary;
      if (cmdOutput) {
        lines.push(
          `Command output:\n\`\`\`\n${truncateText(cmdOutput, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
        );
      }
      if (retryContext?.dirtyPaths && retryContext.dirtyPaths.length > 0) {
        lines.push(
          `Unexpected dirty paths left by verification:\n${retryContext.dirtyPaths.map((p) => `- \`${p}\``).join("\n")}`,
        );
      }
      break;
    }

    case "verifier_rejected": {
      lines.push(
        `The fresh-context verifier rejected your candidate merge commit. Your worktree branch is already positioned atop that candidate commit—fix every blocker below while staying strictly inside your ownedPaths.`,
      );
      if (failedAttempt.verdict) {
        lines.push(formatVerdictForPrompt(failedAttempt.verdict));
      } else if (failedAttempt.summary) {
        lines.push(
          `Verifier feedback:\n${truncateText(failedAttempt.summary, MAX_PROMPT_SNIPPET_CHARS)}`,
        );
      }
      if (retryContext?.diffSummary) {
        lines.push(
          `Diff summary against integration tip:\n\`\`\`\n${truncateText(retryContext.diffSummary, MAX_PROMPT_SNIPPET_CHARS)}\n\`\`\``,
        );
      }
      break;
    }

    case "worker_error": {
      lines.push(
        `Prior attempt failed during Step 0 snapshot/branch checks:`,
      );
      lines.push(
        truncateText(
          failedAttempt.summary || "Empty diff or invalid git branch state.",
          MAX_PROMPT_SNIPPET_CHARS,
        ),
      );
      lines.push(
        `Ensure you stay on your assigned task branch, do not rewrite history prior to attempt base, and produce non-empty in-scope changes.`,
      );
      break;
    }
  }

  return lines.join("\n\n");
}

export function buildWorkerPrompt(input: WorkerPromptInput): string {
  const { run, task, contractsMarkdown, allTasks, blackboardEntries } = input;
  const subdirPrefix = input.subdirPrefix?.trim() ?? "";
  const sections: string[] = [];

  sections.push(
    `# Frozen Contract (v${run.contractVersion})\n${contractsMarkdown.trim()}`,
  );

  if (subdirPrefix.length > 0) {
    sections.push(
      `## Monorepo Subdirectory Guidance\n- Your working directory is the repository root.\n- All file edits and \`ownedPaths\` are repo-root-relative POSIX paths.\n- Run build/test verification commands inside \`${subdirPrefix}\`.`,
    );
  }

  const taskLines = [
    `## Assigned Task: ${task.id} — ${task.title}`,
    task.description.trim(),
    `### Owned Paths (Strict Scope)\n${task.ownedPaths.map((p) => `- \`${p}\``).join("\n")}`,
    `### Acceptance Criteria\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
  ];
  if (task.skipPerMergeVerify) {
    taskLines.push(
      `Note: \`skipPerMergeVerify\` is enabled for this task because downstream tasks repair cross-module callers before final verification.`,
    );
  }
  sections.push(taskLines.join("\n\n"));

  const siblings = allTasks.filter((t) => t.id !== task.id);
  if (siblings.length > 0) {
    sections.push(
      `## Sibling Task Ownership Map (Do Not Edit Their Files)\n${siblings.map(formatTaskSummaryLine).join("\n")}`,
    );
  }

  const localVerifyCommands: string[] = [
    ...(task.verifyCommands ?? []),
    ...(task.skipPerMergeVerify ? [] : run.config.perMergeVerifyCommands),
  ];
  if (localVerifyCommands.length > 0) {
    const cmdLocation =
      subdirPrefix.length > 0 ? `\`${subdirPrefix}\`` : "the worktree root";
    sections.push(
      `## Local Pre-Verification (Run Before Exiting)\nRun these commands inside ${cmdLocation} and fix all failures before finishing:\n${localVerifyCommands.map((cmd) => `- \`${cmd}\``).join("\n")}`,
    );
  } else {
    sections.push(
      `## Local Pre-Verification\nNo per-merge verification commands are configured; still sanity-check your edits before finishing.`,
    );
  }

  const committedEntries = blackboardEntries
    .filter((e) => e.status === "committed")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (committedEntries.length > 0) {
    const bbLines = committedEntries.map((e) => {
      const pathsSuffix =
        e.paths && e.paths.length > 0 ? ` [${e.paths.join(", ")}]` : "";
      return `- (${e.kind}) ${e.taskId}: ${e.summary}${pathsSuffix}`;
    });
    sections.push(
      `## Committed Blackboard Notes\n${bbLines.join("\n")}\n\nUse \`troop_blackboard_read\` for full updates and \`troop_blackboard_post\` to share discoveries, decisions, warnings, interface notes, or a \`contract_blocker\`.`,
    );
  } else {
    sections.push(
      `## Blackboard\nNo committed blackboard entries yet. Use \`troop_blackboard_read\` / \`troop_blackboard_post\` as needed.`,
    );
  }

  sections.push(
    `## Task Proposals (\`troop_propose_task\`)\n- If you uncover required follow-up work strictly outside your \`ownedPaths\` (e.g., hidden call sites or downstream adapters), call \`troop_propose_task\` instead of editing unowned files.\n- Rate limit: <= ${MAX_PROPOSALS_PER_ATTEMPT} proposals per attempt (run cap: ${run.config.maxProposedTasksPerRun}, max depth: ${run.config.maxProposalDepth}, policy: \`${run.config.proposalPolicy}\`).\n- Forbidden fields: \`verifyCommands\`, \`skipPerMergeVerify\`, and \`skipVerifier\` are forbidden on proposals (admitted tasks inherit frozen run verification settings).\n- \`blocks\` semantics: pass optional \`blocks: string[]\` only for existing sibling task IDs that must wait for the proposed task to integrate first. Targets in \`blocks\` are held upon worker completion and can only be spliced automatically when \`pending\` or unleased-\`ready\` (leased or terminal targets escalate for human review).`,
  );

  const retrySection = buildRetrySection(
    run,
    task,
    input.retryContext,
    input.contractAmendedNote,
  );
  if (retrySection) {
    sections.push(retrySection);
  }

  return sections.join("\n\n");
}

export interface VerifierPromptInput {
  run: SwarmRun;
  task: TaskNode;
  contractsMarkdown: string;
  allTasks: readonly TaskNode[];
  blackboardEntries: readonly BlackboardEntry[];
  diffText: string;
  subdirPrefix?: string;
  priorVerdict?: VerifierVerdict;
  schemaFeedback?: string;
  pendingProposals?: readonly ProposedTask[];
}

function formatProposalForVerifier(proposal: ProposedTask): string {
  const deps =
    proposal.dependsOn.length > 0 ? proposal.dependsOn.join(", ") : "none";
  const blocks =
    proposal.blocks && proposal.blocks.length > 0
      ? proposal.blocks.join(", ")
      : "none";
  return [
    `- **${proposal.id}**: "${proposal.title}"`,
    `  - ownedPaths: ${proposal.ownedPaths.join(", ")}`,
    `  - dependsOn: ${deps}`,
    `  - blocks: ${blocks}`,
    `  - rationale: ${proposal.rationale}`,
    `  - description: ${proposal.description}`,
    `  - acceptanceCriteria: ${proposal.acceptanceCriteria.join("; ")}`,
  ].join("\n");
}

export function buildVerifierPrompt(input: VerifierPromptInput): string {
  const { run, task, contractsMarkdown, allTasks, blackboardEntries, diffText } =
    input;
  const sections: string[] = [];

  if (input.schemaFeedback && input.schemaFeedback.trim().length > 0) {
    sections.push(
      `# Schema / Scope Validation Retry\nYour previous VerifierVerdict failed validation:\n${input.schemaFeedback.trim()}\n\nReturn a strictly valid VerifierVerdict JSON object.`,
    );
  }

  sections.push(
    `# Frozen Contract (v${run.contractVersion})\n${contractsMarkdown.trim()}`,
  );

  const taskLines = [
    `## Task Under Review: ${task.id} — ${task.title}`,
    task.description.trim(),
    `### Owned Paths (Every Blocker Path MUST Match These)\n${task.ownedPaths.map((p) => `- \`${p}\``).join("\n")}`,
    `### Acceptance Criteria\n${task.acceptanceCriteria.map((c) => `- ${c}`).join("\n")}`,
    `### Flags\n- skipPerMergeVerify: ${Boolean(task.skipPerMergeVerify)}`,
  ];
  if (input.subdirPrefix && input.subdirPrefix.trim().length > 0) {
    taskLines.push(`- subdirPrefix: \`${input.subdirPrefix}\``);
  }
  sections.push(taskLines.join("\n\n"));

  sections.push(
    `## Task DAG & Ownership Map\n${allTasks.map(formatTaskSummaryLine).join("\n")}`,
  );

  const visibleEntries = blackboardEntries
    .filter((e) => e.status !== "discarded")
    .slice(-MAX_PROMPT_BLACKBOARD_ENTRIES);
  if (visibleEntries.length > 0) {
    const bbLines = visibleEntries.map((e) => {
      const pathsSuffix =
        e.paths && e.paths.length > 0 ? ` [${e.paths.join(", ")}]` : "";
      return `- [${e.status}] (${e.kind}) ${e.taskId}: ${e.summary}${pathsSuffix}`;
    });
    sections.push(`## Blackboard Entries\n${bbLines.join("\n")}`);
  }

  const pendingProposals = (input.pendingProposals ?? []).filter(
    (p) => p.status === "pending",
  );
  if (pendingProposals.length > 0) {
    sections.push(
      `## Pending Task Proposals (Submitted by This Attempt)\nAudit these worker-submitted follow-up proposals alongside the diff. Verify they legitimately defer out-of-scope follow-up work rather than omitting required in-scope acceptance criteria (put proposal feedback in \`nonBlockingNotes\`, or cite an in-scope blocker if required in-scope work is missing):\n${pendingProposals.map(formatProposalForVerifier).join("\n")}`,
    );
  }

  if (input.priorVerdict) {
    sections.push(
      `## Prior VerifierVerdict (Check Resolution Without Flip-Flopping)\n${formatVerdictForPrompt(input.priorVerdict)}`,
    );
  }

  sections.push(
    `## Candidate Diff (expectedIntegrationSha..candidateCommitSha)\n\`\`\`diff\n${truncateText(diffText.trim(), MAX_PROMPT_DIFF_CHARS)}\n\`\`\``,
  );

  sections.push(
    `## Verdict Requirements\nReturn a JSON object matching VerifierVerdict:\n- If pass is true: blockers MUST be [] and escalation MUST be omitted.\n- If pass is false: either set escalation ("contract_gap" or "upstream_bug") with blockers: [], OR list non-empty blockers whose path strictly matches this task's ownedPaths.\n- Do not block on downstream wiring owned by other tasks or purely stylistic preferences (put those in nonBlockingNotes).`,
  );

  return sections.join("\n\n");
}
