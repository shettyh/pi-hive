import { DEFAULT_PROTECTED_PATHS, VALID_ID_REGEX } from "../config.ts";
import { computeUnifiedDiff } from "../diff-util.ts";
import { isPlainObject } from "../io.ts";
import {
  isPathOwned,
  validateOwnedPaths,
  validatePreserveVerifyCachePath,
  type PathMatchOptions,
} from "../paths.ts";
import type {
  ContractAmendmentDraft,
  ScoutDraft,
  ScoutTaskDraft,
  StaleTaskAction,
  StaleTaskDisposition,
  VerifierBlocker,
  VerifierBlockerCategory,
  VerifierEscalation,
  VerifierVerdict,
} from "../types.ts";

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[] };

const VALID_VERIFIER_CATEGORIES = new Set<VerifierBlockerCategory>([
  "contract_violation",
  "acceptance_criteria_unmet",
  "correctness_bug",
  "security_or_regression",
]);

const VALID_STALE_TASK_ACTIONS = new Set<StaleTaskAction>([
  "whitelist",
  "reset",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function requireNonEmptyString(
  value: unknown,
  fieldName: string,
  errors: string[],
): string {
  if (isNonEmptyString(value)) return value;
  errors.push(`${fieldName} must be a non-empty string`);
  return "";
}

function optionalBoolean(
  value: unknown,
  fieldName: string,
  errors: string[],
): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  errors.push(`${fieldName} must be a boolean`);
  return undefined;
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
  const byId = new Map<string, ScoutTaskDraft>(tasks.map((t) => [t.id, t]));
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
          return [...stack.slice(stack.indexOf(dep)), dep];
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
    if (!isPlainObject(rawTask)) {
      errors.push(`${prefix} must be an object`);
      continue;
    }

    let id = "";
    if (typeof rawTask.id !== "string" || !VALID_ID_REGEX.test(rawTask.id)) {
      errors.push(
        `${prefix}.id "${String(rawTask.id)}" must match ${VALID_ID_REGEX.source}`,
      );
    } else if (seenIds.has(rawTask.id)) {
      id = rawTask.id;
      errors.push(`Duplicate task id "${id}"`);
    } else if (existingIds.has(rawTask.id)) {
      id = rawTask.id;
      errors.push(`Task id "${id}" collides with an existing task id`);
    } else {
      id = rawTask.id;
      seenIds.add(id);
    }

    const title = requireNonEmptyString(rawTask.title, `${prefix}.title`, errors);
    const description = requireNonEmptyString(
      rawTask.description,
      `${prefix}.description`,
      errors,
    );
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

    const verifyCommands =
      rawTask.verifyCommands !== undefined
        ? validateStringArray(
            rawTask.verifyCommands,
            `${prefix}.verifyCommands`,
            errors,
          )
        : undefined;
    const skipPerMergeVerify = optionalBoolean(
      rawTask.skipPerMergeVerify,
      `${prefix}.skipPerMergeVerify`,
      errors,
    );
    const skipVerifier = optionalBoolean(
      rawTask.skipVerifier,
      `${prefix}.skipVerifier`,
      errors,
    );

    if (id) {
      const taskDraft: ScoutTaskDraft = {
        id,
        title,
        description,
        dependsOn,
        ownedPaths,
        acceptanceCriteria,
      };
      if (verifyCommands !== undefined) taskDraft.verifyCommands = verifyCommands;
      if (skipPerMergeVerify !== undefined) {
        taskDraft.skipPerMergeVerify = skipPerMergeVerify;
      }
      if (skipVerifier !== undefined) taskDraft.skipVerifier = skipVerifier;
      parsedTasks.push(taskDraft);
    }
  }

  for (const task of parsedTasks) {
    for (const dep of task.dependsOn) {
      if (dep === task.id) {
        errors.push(`Task "${task.id}" cannot depend on itself`);
      } else if (!seenIds.has(dep) && !existingIds.has(dep)) {
        errors.push(`Task "${task.id}" depends on unknown task "${dep}"`);
      }
    }
  }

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
  if (!isPlainObject(value)) {
    return { ok: false, errors: ["ScoutDraft must be a JSON object"] };
  }

  let recommended = false;
  let rationale = "";
  if (!isPlainObject(value.swarmRecommendation)) {
    errors.push("swarmRecommendation must be an object");
  } else {
    if (typeof value.swarmRecommendation.recommended !== "boolean") {
      errors.push("swarmRecommendation.recommended must be a boolean");
    } else {
      recommended = value.swarmRecommendation.recommended;
    }
    rationale = requireNonEmptyString(
      value.swarmRecommendation.rationale,
      "swarmRecommendation.rationale",
      errors,
    );
  }

  const contractsMarkdown = requireNonEmptyString(
    value.contractsMarkdown,
    "contractsMarkdown",
    errors,
  );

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
      const check = validatePreserveVerifyCachePath(
        suggestedPreserveVerifyCachePaths[i],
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
  if (!isPlainObject(value)) {
    return {
      ok: false,
      errors: ["ContractAmendmentDraft must be a JSON object"],
    };
  }

  const errors: string[] = [];
  const protectedPaths = opts?.protectedPaths ?? DEFAULT_PROTECTED_PATHS;

  const summary = requireNonEmptyString(value.summary, "summary", errors);
  const amendedContractsMarkdown = requireNonEmptyString(
    value.amendedContractsMarkdown,
    "amendedContractsMarkdown",
    errors,
  );
  const reconciliationTasks = validateTaskDraftList(
    value.reconciliationTasks,
    "reconciliationTasks",
    errors,
    protectedPaths,
    { existingTaskIds, pathMatchOpts: opts },
  );

  const staleTaskIdSet = new Set<string>(staleTaskIds);
  const seenDispositionTaskIds = new Set<string>();
  const staleTaskDispositions: StaleTaskDisposition[] = [];

  if (!Array.isArray(value.staleTaskDispositions)) {
    errors.push("staleTaskDispositions must be an array");
  } else {
    for (let i = 0; i < value.staleTaskDispositions.length; i++) {
      const rawDisp = value.staleTaskDispositions[i];
      const prefix = `staleTaskDispositions[${i}]`;
      if (!isPlainObject(rawDisp)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      const taskId = requireNonEmptyString(
        rawDisp.taskId,
        `${prefix}.taskId`,
        errors,
      );
      if (taskId) {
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

      const rationale = requireNonEmptyString(
        rawDisp.rationale,
        `${prefix}.rationale`,
        errors,
      );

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
  if (!isPlainObject(value)) {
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
      if (!isPlainObject(raw)) {
        errors.push(`${prefix} must be an object`);
        continue;
      }

      const validCategory =
        typeof raw.category === "string" &&
        VALID_VERIFIER_CATEGORIES.has(raw.category as VerifierBlockerCategory);
      if (!validCategory) {
        errors.push(
          `${prefix}.category must be one of contract_violation, acceptance_criteria_unmet, correctness_bug, security_or_regression`,
        );
      }

      const pathValue = requireNonEmptyString(raw.path, `${prefix}.path`, errors);
      if (pathValue && !isPathOwned(pathValue, taskOwnedPaths, opts)) {
        errors.push(
          `${prefix}.path "${pathValue}" is outside task.ownedPaths (${taskOwnedPaths.join(", ")}); use escalation for contract_gap or upstream_bug`,
        );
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

      const description = requireNonEmptyString(
        raw.description,
        `${prefix}.description`,
        errors,
      );
      const requiredFix = requireNonEmptyString(
        raw.requiredFix,
        `${prefix}.requiredFix`,
        errors,
      );

      if (validCategory && pathValue && description && requiredFix) {
        const blocker: VerifierBlocker = {
          category: raw.category as VerifierBlockerCategory,
          path: pathValue,
          description,
          requiredFix,
        };
        if (line !== undefined) blocker.line = line;
        blockers.push(blocker);
      }
    }
  }

  let escalation: VerifierEscalation | undefined;
  if (value.escalation !== undefined) {
    if (!isPlainObject(value.escalation)) {
      errors.push("escalation must be an object when provided");
    } else {
      const kind = value.escalation.kind;
      const validKind = kind === "contract_gap" || kind === "upstream_bug";
      if (!validKind) {
        errors.push(
          'escalation.kind must be "contract_gap" or "upstream_bug"',
        );
      }
      const summary = requireNonEmptyString(
        value.escalation.summary,
        "escalation.summary",
        errors,
      );
      const affectedPaths =
        value.escalation.affectedPaths !== undefined
          ? validateStringArray(
              value.escalation.affectedPaths,
              "escalation.affectedPaths",
              errors,
            )
          : undefined;
      let upstreamTaskId: string | undefined;
      if (value.escalation.upstreamTaskId !== undefined) {
        upstreamTaskId = requireNonEmptyString(
          value.escalation.upstreamTaskId,
          "escalation.upstreamTaskId",
          errors,
        );
      }

      if (validKind && summary) {
        escalation = { kind, summary };
        if (affectedPaths !== undefined) {
          escalation.affectedPaths = affectedPaths;
        }
        if (upstreamTaskId !== undefined && upstreamTaskId.length > 0) {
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

  const verdict: VerifierVerdict = { pass, blockers, nonBlockingNotes };
  if (escalation !== undefined) verdict.escalation = escalation;
  return { ok: true, value: verdict };
}
