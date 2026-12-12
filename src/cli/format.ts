import type {
  ApplyAmendmentResult,
  ContractAmendmentDraft,
  PauseReason,
  ProposalSpliceDiagnostics,
  ScoutDraft,
  ScoutTaskDraft,
  SwarmRun,
  TaskNode,
} from "../types.ts";
import {
  CONFIG_FIELD_SPECS,
  getEffectiveConfigValue,
  type ConfigSource,
  type ConfigurableKey,
  type EffectiveConfigResult,
  type UntrustedProjectShellCommands,
} from "../user-config.ts";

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

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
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
          ? pluralize(pendingProposals, "pending proposal")
          : "proposals awaiting review";
      const failedSuffix =
        failedTasks.length > 0
          ? ` (${pluralize(failedTasks.length, "failed task")})`
          : "";
      return `paused (proposal_review) — ${propLabel}${failedSuffix}; run /troop proposals, then /troop resume`;
    }
    case "contract_amendment": {
      const blockerLabel =
        pendingBlockers > 0
          ? pluralize(pendingBlockers, "contract blocker")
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
    if (pendingProposals > 0) hints.push("/troop proposals");
    if (pendingBlockers > 0) hints.push("/troop amend");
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
        if (firstFailed) hints.push(`/troop retry ${firstFailed.id}`);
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
        if (pendingProposals > 0) hints.push("/troop proposals");
        if (pendingBlockers > 0) hints.push("/troop amend");
        hints.push("/troop resume");
        break;
      }
      default:
        if (pendingProposals > 0) hints.push("/troop proposals");
        if (pendingBlockers > 0) hints.push("/troop amend");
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
    pluralize(blackboardCount, "blackboard entry", "blackboard entries"),
  ];
  if (pendingProposals > 0) {
    activityParts.push(pluralize(pendingProposals, "pending proposal"));
  }
  if (pendingBlockers > 0) {
    activityParts.push(pluralize(pendingBlockers, "contract blocker"));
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
      `${pluralize(pendingProposals, "pending proposal")} (/troop proposals)`,
    );
  }
  if (pendingBlockers > 0) {
    attentionItems.push(
      `${pluralize(pendingBlockers, "contract blocker")} (/troop amend)`,
    );
  }
  if (counts.failed > 0 && pendingProposals > 0) {
    attentionItems.push(pluralize(counts.failed, "failed task"));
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
    budgetParts.push(pluralize(pendingProposals, "proposal"));
  }
  if (pendingBlockers > 0) {
    budgetParts.push(pluralize(pendingBlockers, "blocker"));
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
        `${pluralize(pendingBlockers, "contract blocker")} — /troop amend`,
      );
    } else if (pendingProposals > 0) {
      lines.push(
        `${pluralize(pendingProposals, "pending proposal")} — /troop proposals`,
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
      if (ready) waveIndices.push(idx);
    }
    if (waveIndices.length === 0) break;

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
  for (const item of items.slice(0, maxItems)) {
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
    for (const group of computeTaskWaves(draft.tasks)) {
      lines.push(
        group.fallback
          ? `  Wave ${group.wave} (unresolved deps):`
          : `  Wave ${group.wave}:`,
      );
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
      const requested =
        p.blocks && p.blocks.length > 0 ? p.blocks.join(", ") : "(none)";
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

  if (
    draft.contractsUnifiedDiff &&
    draft.contractsUnifiedDiff.trim().length > 0
  ) {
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
  const orderedStaleIds = [
    ...new Set([
      ...staleTaskIds,
      ...draft.staleTaskDispositions.map((d) => d.taskId),
    ]),
  ];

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

function formatConfigDisplayValue(key: ConfigurableKey, value: unknown): string {
  if (key.endsWith(".model") || key.endsWith(".thinking")) {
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

const EFFECTIVE_CONFIG_SECTIONS: ReadonlyArray<{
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
    keys: CONFIG_FIELD_SPECS.filter((s) => s.section === "execution").map(
      (s) => s.key,
    ),
  },
  {
    title: "Worktree & Verification",
    keys: CONFIG_FIELD_SPECS.filter((s) => s.section === "worktree").map(
      (s) => s.key,
    ),
  },
];

export function formatEffectiveConfig(effective: EffectiveConfigResult): string {
  const { config, sources } = effective;
  const lines: string[] = [
    "pi-troop effective configuration",
    `Global config:  ${effective.globalConfigPath} (${effective.globalConfigExists ? "exists" : "not created"})`,
    `Project config: ${effective.projectConfigPath ? `${effective.projectConfigPath} (${effective.projectConfigExists ? "exists" : "not created"})` : "(not in a Git repository)"}`,
  ];

  for (const section of EFFECTIVE_CONFIG_SECTIONS) {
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
