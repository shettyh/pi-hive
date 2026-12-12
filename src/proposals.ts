import { assertNoForbiddenProposalFields } from "./bridge.ts";
import { classifyBlocksTargets, validateDag } from "./dag.ts";
import { validateOwnedPaths, type PathMatchOptions } from "./paths.ts";
import type { TroopStore } from "./store.ts";
import type {
  NonSpliceableBlockTarget,
  ProposalSpliceDiagnostics,
  ProposedTask,
  RunConfig,
  TaskNode,
} from "./types.ts";
import { taskBranch } from "./worktree.ts";

export interface ProposalValidationOptions extends PathMatchOptions {
  protectedPaths: readonly string[];
  maxProposalDepth: number;
  maxProposedTasksPerRun: number;
  approvedCount: number;
  proposerDepth: number;
  overrideDependsOn?: readonly string[];
  overrideBlocks?: readonly string[];
  overrideOwnedPaths?: readonly string[];
}

export interface ProposalStage1Result {
  valid: boolean;
  errors: string[];
  dependsOn: string[];
  blocks: string[];
  ownedPaths: string[];
  spliceableBlocks: string[];
  nonSpliceableBlocks: NonSpliceableBlockTarget[];
}

export interface AdmitProposalOptions extends PathMatchOptions {
  protectedPaths: readonly string[];
  maxProposalDepth: number;
  maxProposedTasksPerRun: number;
  dependsOn?: readonly string[];
  blocks?: readonly string[];
  ownedPaths?: readonly string[];
  requireAllBlocksSpliceable: boolean;
}

export interface ProposalArbitrationResult {
  autoAdmitted: Array<{ proposal: ProposedTask; task: TaskNode }>;
  rejected: Array<{ proposal: ProposedTask; reason: string }>;
  pendingReview: ProposalSpliceDiagnostics[];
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

/**
 * Allocates a unique controller-owned task ID for an admitted ProposedTask.
 */
export function allocateProposalTaskId(
  existingTasks: readonly Pick<TaskNode, "id">[],
): string {
  const existingIds = new Set(existingTasks.map((t) => t.id));
  let idx = 1;
  while (existingIds.has(`t_prop_${idx}`)) {
    idx++;
  }
  return `t_prop_${idx}`;
}

/**
 * Computes spliceability diagnostics for a list of proposals against the
 * current DAG task set (used by `/troop proposals` and TUI alerts).
 */
export function buildProposalDiagnostics(
  proposals: readonly ProposedTask[],
  tasks: readonly TaskNode[],
): ProposalSpliceDiagnostics[] {
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  return proposals.map((proposal) => {
    const classified = classifyBlocksTargets(proposal.blocks, taskMap);
    const diag: ProposalSpliceDiagnostics = {
      proposal,
      spliceableBlocks: classified.spliceable,
      nonSpliceableBlocks: classified.nonSpliceable,
    };
    if (classified.missing.length > 0) {
      diag.missingBlocks = classified.missing;
    }
    return diag;
  });
}

/**
 * Places atomic `proposal_holds` on all currently spliceable (`pending` or
 * unleased `ready`) `blocks` targets for pending proposals from `(taskId, attempt)`.
 * Called inside an active SQLite transaction when a worker completes into
 * `queued_for_merge`.
 */
export function placeAttemptProposalHolds(
  store: TroopStore,
  taskId: string,
  attempt: number,
): number {
  const pending = store.listProposals({
    status: "pending",
    taskId,
    attempt,
  });
  if (pending.length === 0) return 0;

  const taskMap = new Map(store.listTasks().map((t) => [t.id, t]));
  let totalPlaced = 0;
  for (const proposal of pending) {
    if (!proposal.blocks || proposal.blocks.length === 0) continue;
    const classified = classifyBlocksTargets(proposal.blocks, taskMap);
    if (classified.spliceable.length > 0) {
      totalPlaced += store.placeProposalHolds(
        proposal.id,
        classified.spliceable,
      );
    }
  }
  return totalPlaced;
}

/**
 * Performs deterministic Stage 1 structural validation on a `ProposedTask`
 * alongside separate `blocks` spliceability classification.
 *
 * Per RFC-0001:
 * - Hard structural failures (depth, run cap, forbidden fields, invalid paths,
 *   protected path overlap, unknown dep/block IDs, or DAG cycle) fail `valid`.
 * - Non-spliceable `blocks` targets (leased/running/queued/terminal/blocked)
 *   are reported in `nonSpliceableBlocks` and NEVER cause silent auto-rejection.
 */
export function validateProposalStage1(
  proposal: ProposedTask,
  existingTasks: readonly TaskNode[],
  opts: ProposalValidationOptions,
): ProposalStage1Result {
  const errors: string[] = [];

  try {
    assertNoForbiddenProposalFields(proposal);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : String(err));
  }

  if (opts.proposerDepth + 1 > opts.maxProposalDepth) {
    errors.push(
      `Proposal depth ${opts.proposerDepth + 1} exceeds maxProposalDepth (${opts.maxProposalDepth})`,
    );
  }

  if (opts.approvedCount >= opts.maxProposedTasksPerRun) {
    errors.push(
      `Run proposal cap reached (${opts.approvedCount}/${opts.maxProposedTasksPerRun})`,
    );
  }

  if (typeof proposal.title !== "string" || proposal.title.trim().length === 0) {
    errors.push("Proposal title must be non-empty");
  }
  if (
    typeof proposal.description !== "string" ||
    proposal.description.trim().length === 0
  ) {
    errors.push("Proposal description must be non-empty");
  }
  if (
    typeof proposal.rationale !== "string" ||
    proposal.rationale.trim().length === 0
  ) {
    errors.push("Proposal rationale must be non-empty");
  }
  if (
    !Array.isArray(proposal.acceptanceCriteria) ||
    proposal.acceptanceCriteria.length === 0 ||
    proposal.acceptanceCriteria.some(
      (c) => typeof c !== "string" || c.trim().length === 0,
    )
  ) {
    errors.push("Proposal acceptanceCriteria must contain non-empty strings");
  }

  const ownedPaths = dedupeStrings(opts.overrideOwnedPaths ?? proposal.ownedPaths);
  const ownedCheck = validateOwnedPaths(ownedPaths, opts.protectedPaths, opts);
  if (!ownedCheck.valid) {
    errors.push(...ownedCheck.errors);
  }

  const dependsOn = dedupeStrings(opts.overrideDependsOn ?? proposal.dependsOn);
  const blocks = dedupeStrings(opts.overrideBlocks ?? proposal.blocks ?? []);
  const taskMap = new Map(existingTasks.map((t) => [t.id, t]));

  for (const depId of dependsOn) {
    if (!taskMap.has(depId)) {
      errors.push(`Proposal dependsOn unknown task "${depId}"`);
    }
  }

  const classified = classifyBlocksTargets(blocks, taskMap);
  for (const missingId of classified.missing) {
    errors.push(`Proposal blocks unknown task "${missingId}"`);
  }

  const depSet = new Set(dependsOn);
  for (const blockId of blocks) {
    if (depSet.has(blockId)) {
      errors.push(
        `Proposal cannot both depend on and block task "${blockId}" (creates cycle)`,
      );
    }
  }

  // Acyclicity check across dep -> t_new -> B (when IDs exist and ownedPaths valid)
  if (errors.length === 0) {
    const candidateId = allocateProposalTaskId(existingTasks);
    const blockSet = new Set(blocks);
    const candidateDag = existingTasks.map((t) => ({
      id: t.id,
      dependsOn: blockSet.has(t.id)
        ? dedupeStrings([...t.dependsOn, candidateId])
        : [...t.dependsOn],
      ownedPaths: t.ownedPaths,
    }));
    candidateDag.push({
      id: candidateId,
      dependsOn,
      ownedPaths,
    });

    const dagCheck = validateDag(candidateDag, opts.protectedPaths, opts);
    if (!dagCheck.valid) {
      errors.push(...dagCheck.errors);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    dependsOn,
    blocks,
    ownedPaths,
    spliceableBlocks: classified.spliceable,
    nonSpliceableBlocks: classified.nonSpliceable,
  };
}

function commitAdmittedProposal(
  store: TroopStore,
  runId: string,
  proposal: ProposedTask,
  existingTasks: readonly TaskNode[],
  proposerDepth: number,
  stage1: ProposalStage1Result,
): { proposal: ProposedTask; task: TaskNode } {
  const newTaskId = allocateProposalTaskId(existingTasks);
  const [inserted] = store.insertTasks([
    {
      id: newTaskId,
      title: proposal.title,
      description: proposal.description,
      dependsOn: stage1.dependsOn,
      ownedPaths: stage1.ownedPaths,
      acceptanceCriteria: [...proposal.acceptanceCriteria],
      proposalDepth: proposerDepth + 1,
      leaseHeld: false,
      status: "pending",
      worktreeBranch: taskBranch(runId, newTaskId),
    },
  ]);

  const taskMap = new Map(existingTasks.map((t) => [t.id, t]));
  for (const targetId of stage1.spliceableBlocks) {
    const target = taskMap.get(targetId);
    if (!target) continue;
    const nextDeps = target.dependsOn.includes(newTaskId)
      ? [...target.dependsOn]
      : [...target.dependsOn, newTaskId];
    store.updateTask(targetId, {
      dependsOn: nextDeps,
      status: target.status === "ready" ? "pending" : target.status,
    });
  }

  const updatedProposal = store.updateProposalStatus(proposal.id, {
    status: "approved",
    admittedTaskId: inserted.id,
    rejectionReason: null,
  });

  return {
    proposal: updatedProposal,
    task: store.getTask(inserted.id)!,
  };
}

/**
 * Admits a pending `ProposedTask` into the task DAG atomically inside the
 * caller's active SQLite transaction. Re-validates all Stage 1 invariants,
 * inserts the new TaskNode (strictly without verify/verifier bypass flags),
 * splices `blocks` targets (demoting `ready -> pending`), and marks the
 * proposal `"approved"` (auto-clearing its `proposal_holds`).
 */
export function admitProposalInTransaction(
  store: TroopStore,
  runId: string,
  proposal: ProposedTask,
  opts: AdmitProposalOptions,
): { proposal: ProposedTask; task: TaskNode } {
  const existingTasks = store.listTasks();
  const proposer = existingTasks.find((t) => t.id === proposal.proposedByTaskId);
  const proposerDepth = proposer?.proposalDepth ?? 0;

  const stage1 = validateProposalStage1(proposal, existingTasks, {
    protectedPaths: opts.protectedPaths,
    maxProposalDepth: opts.maxProposalDepth,
    maxProposedTasksPerRun: opts.maxProposedTasksPerRun,
    approvedCount: store.countApprovedProposals(),
    proposerDepth,
    overrideDependsOn: opts.dependsOn,
    overrideBlocks: opts.blocks,
    overrideOwnedPaths: opts.ownedPaths,
    caseInsensitive: opts.caseInsensitive,
  });

  if (!stage1.valid) {
    throw new Error(
      `Cannot admit proposal "${proposal.id}": ${stage1.errors.join("; ")}`,
    );
  }

  if (
    opts.requireAllBlocksSpliceable &&
    stage1.nonSpliceableBlocks.length > 0
  ) {
    const details = stage1.nonSpliceableBlocks
      .map(
        (b) =>
          `${b.taskId} (${b.status}${b.leaseHeld ? ", leased" : ""})`,
      )
      .join(", ");
    throw new Error(
      `Cannot splice proposal "${proposal.id}" before non-spliceable target(s): ${details}. Re-approve with adjusted --blocks or --deps overrides.`,
    );
  }

  return commitAdmittedProposal(
    store,
    runId,
    proposal,
    existingTasks,
    proposerDepth,
    stage1,
  );
}

/**
 * Runs deterministic Stage 1 + Stage 2 arbitration for all pending proposals
 * submitted by `(proposerTaskId, proposerAttempt)`. Must be invoked inside the
 * SAME SQLite `BEGIN IMMEDIATE` transaction that marks the proposer `integrated`.
 */
export function arbitrateAttemptProposalsOnIntegrate(
  store: TroopStore,
  runId: string,
  proposerTaskId: string,
  proposerAttempt: number,
  config: Pick<
    RunConfig,
    | "proposalPolicy"
    | "maxProposalDepth"
    | "maxProposedTasksPerRun"
    | "protectedPaths"
  >,
  opts?: PathMatchOptions,
): ProposalArbitrationResult {
  const result: ProposalArbitrationResult = {
    autoAdmitted: [],
    rejected: [],
    pendingReview: [],
  };

  const pending = store.listProposals({
    status: "pending",
    taskId: proposerTaskId,
    attempt: proposerAttempt,
  });
  if (pending.length === 0) {
    return result;
  }

  for (const proposal of pending) {
    const existingTasks = store.listTasks();
    const proposer = existingTasks.find((t) => t.id === proposerTaskId);
    const proposerDepth = proposer?.proposalDepth ?? 0;

    const stage1 = validateProposalStage1(proposal, existingTasks, {
      protectedPaths: config.protectedPaths,
      maxProposalDepth: config.maxProposalDepth,
      maxProposedTasksPerRun: config.maxProposedTasksPerRun,
      approvedCount: store.countApprovedProposals(),
      proposerDepth,
      caseInsensitive: opts?.caseInsensitive,
    });

    if (!stage1.valid) {
      const reason = stage1.errors.join("; ");
      const rejectedProp = store.updateProposalStatus(proposal.id, {
        status: "rejected",
        rejectionReason: reason,
      });
      result.rejected.push({ proposal: rejectedProp, reason });
      continue;
    }

    if (
      config.proposalPolicy === "auto_admit" &&
      stage1.nonSpliceableBlocks.length === 0
    ) {
      result.autoAdmitted.push(
        commitAdmittedProposal(
          store,
          runId,
          proposal,
          existingTasks,
          proposerDepth,
          stage1,
        ),
      );
      continue;
    }

    // human_gate OR auto_admit fallback when >= 1 blocks target is non-spliceable:
    // Refresh holds strictly on spliceable targets and leave pending for review.
    store.clearProposalHolds(proposal.id);
    if (stage1.spliceableBlocks.length > 0) {
      store.placeProposalHolds(proposal.id, stage1.spliceableBlocks);
    }
    result.pendingReview.push({
      proposal,
      spliceableBlocks: stage1.spliceableBlocks,
      nonSpliceableBlocks: stage1.nonSpliceableBlocks,
    });
  }

  return result;
}
