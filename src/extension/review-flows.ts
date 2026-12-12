import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  formatAmendmentApplied,
  formatAmendmentDraft,
  formatContractReviewSummary,
  formatStatusReport,
  parseAmendmentFromEditor,
  parseContractReviewFromEditor,
  serializeAmendmentForEditor,
  serializeContractReviewForEditor,
} from "../cli-format.ts";
import type {
  ApproveProposalOptions,
  TroopStatusSnapshot,
} from "../controller.ts";
import { computeUnifiedDiff } from "../diff-util.ts";
import type {
  ContractAmendmentDraft,
  ProposalSpliceDiagnostics,
  ProposedTask,
  ScoutDraft,
  TaskNode,
} from "../types.ts";
import {
  formatError,
  parseCsvList,
  type ExtensionFlowHooks,
  type TroopControllerLike,
} from "./types.ts";

function formatProposalApprovedMessage(
  proposal: ProposedTask,
  task: TaskNode,
  effectiveBlocks: readonly string[],
): string {
  const spliceInfo =
    effectiveBlocks.length > 0
      ? ` (spliced before: ${effectiveBlocks.join(", ")})`
      : "";
  return `Approved proposal ${proposal.id} -> admitted task ${task.id} [${task.status}]: ${task.title}${spliceInfo}.`;
}

async function maybeAutoApplyCompletedRun(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  finalSnap: TroopStatusSnapshot,
  shouldAutoApply: boolean,
  hooks: ExtensionFlowHooks,
): Promise<void> {
  if (!shouldAutoApply || finalSnap.run.status !== "completed") {
    return;
  }
  const applyRes = await ctrl.apply("ff");
  if (applyRes.ok) {
    let cleaned = false;
    try {
      await ctrl.clean({ deleteBranches: true });
      cleaned = true;
    } catch {
      // Best-effort cleanup after a successful apply.
    }
    if (cleaned) {
      hooks.refreshWidget(ctx, null);
    }
    const baseShort = finalSnap.run.baseCommit.slice(0, 8);
    const headShort = (
      applyRes.headSha ?? finalSnap.run.expectedIntegrationSha
    ).slice(0, 8);
    ctx.ui.notify(
      `Applied swarm changes to your current branch (${baseShort}..${headShort}). Run \`git diff ${baseShort}..HEAD\` to review.`,
      "info",
    );
  } else {
    ctx.ui.notify(
      `Swarm completed, but could not auto-apply to your current branch: ${applyRes.error ?? "fast-forward failed"}. Changes remain safe on ${finalSnap.run.integrationBranch} — run /troop diff or /troop apply when ready.`,
      "warning",
    );
  }
}

async function waitAndReportCompletion(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  autoApply: boolean,
  hooks: ExtensionFlowHooks,
): Promise<void> {
  await ctrl.waitUntilSettled();
  const finalSnap = ctrl.getSnapshot();
  hooks.refreshWidget(ctx, finalSnap);
  ctx.ui.notify(
    formatStatusReport(finalSnap),
    finalSnap.run.status === "completed" ? "info" : "warning",
  );
  await maybeAutoApplyCompletedRun(ctx, ctrl, finalSnap, autoApply, hooks);
}

export async function runContractReviewGate(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  initialDraft: ScoutDraft,
  opts: { mode: "plan" | "run"; yes: boolean; autoApply: boolean },
  hooks: ExtensionFlowHooks,
): Promise<void> {
  let draft = initialDraft;
  ctx.ui.notify(formatContractReviewSummary(draft), "info");

  if (opts.mode === "run" && opts.yes) {
    try {
      await ctrl.approveAndFreeze(draft);
    } catch (err) {
      hooks.refreshWidget(ctx, ctrl.getSnapshot());
      ctx.ui.notify(
        `Contract freeze failed: ${formatError(err)}. Run /troop review to inspect/edit the draft, or /troop abort.`,
        "error",
      );
      return;
    }
    hooks.refreshWidget(ctx, ctrl.getSnapshot());
    await waitAndReportCompletion(ctx, ctrl, opts.autoApply, hooks);
    return;
  }

  if (!ctx.hasUI) {
    ctx.ui.notify(
      "Run is in contract_review (non-interactive session). Run /troop approve to freeze and start, /troop abort to cancel, or /troop review interactively.",
      "info",
    );
    return;
  }

  if (!draft.swarmRecommendation.recommended) {
    const recChoice = await ctx.ui.select(
      `Swarm not recommended: ${draft.swarmRecommendation.rationale}`,
      [
        "Single-agent exit (abort swarm)",
        "Override & proceed to contract review",
      ],
    );
    if (recChoice === undefined) {
      ctx.ui.notify(
        "Left run in contract_review. Run /troop review, /troop approve, or /troop abort when ready.",
        "info",
      );
      return;
    }
    if (recChoice !== "Override & proceed to contract review") {
      await ctrl.abort();
      hooks.clearController(ctx);
      ctx.ui.notify("Swarm aborted (single-agent exit selected).", "info");
      return;
    }
  }

  while (true) {
    const choice = await ctx.ui.select("pi-troop Contract Review", [
      "Approve & start swarm",
      "Edit contracts.md",
      "Re-scout with feedback",
      "Abort",
    ]);

    if (choice === "Approve & start swarm") {
      try {
        await ctrl.approveAndFreeze(draft);
      } catch (err) {
        ctx.ui.notify(
          `Contract validation failed: ${formatError(err)}. Edit the draft or abort.`,
          "error",
        );
        continue;
      }
      const startedSnap = ctrl.getSnapshot();
      hooks.refreshWidget(ctx, startedSnap);
      if (opts.mode === "run") {
        ctx.ui.notify(
          `Swarm ${startedSnap.run.id} started — running to completion...`,
          "info",
        );
        await waitAndReportCompletion(ctx, ctrl, opts.autoApply, hooks);
      } else {
        ctx.ui.notify(
          `Swarm ${startedSnap.run.id} approved and running. Use /troop status or /troop pause to monitor.`,
          "info",
        );
      }
      return;
    }

    if (choice === "Edit contracts.md") {
      const edited = await ctx.ui.editor(
        "Edit contracts.md, tasks & config",
        serializeContractReviewForEditor(draft),
      );
      if (edited !== undefined) {
        const parsed = parseContractReviewFromEditor(edited, draft);
        if (!parsed.ok) {
          ctx.ui.notify(parsed.error, "error");
        } else {
          draft = parsed.draft;
          ctx.ui.notify(
            `Updated contract draft.\n\n${formatContractReviewSummary(draft)}`,
            "info",
          );
        }
      }
      continue;
    }

    if (choice === "Re-scout with feedback") {
      const feedback = await ctx.ui.input(
        "Re-scout feedback",
        "Describe what should change in contracts.md or tasks",
      );
      if (feedback && feedback.trim().length > 0) {
        ctx.ui.notify("Re-scouting with feedback...", "info");
        draft = await ctrl.rescout(feedback.trim());
        ctx.ui.notify(formatContractReviewSummary(draft), "info");
      }
      continue;
    }

    if (choice === "Abort") {
      await ctrl.abort();
      hooks.clearController(ctx);
      ctx.ui.notify("Swarm aborted from contract review.", "info");
      return;
    }

    ctx.ui.notify(
      "Left run in contract_review. Run /troop review, /troop approve, or /troop abort when ready.",
      "info",
    );
    return;
  }
}

export async function approveProposalAndNotify(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  proposalId: string,
  approveOpts: ApproveProposalOptions | undefined,
  hooks: ExtensionFlowHooks,
): Promise<void> {
  const { proposal, task } = await ctrl.approveProposal(proposalId, approveOpts);
  hooks.syncAndRefresh(ctx, ctrl.getSnapshot());
  const effectiveBlocks =
    approveOpts?.blocks !== undefined
      ? approveOpts.blocks
      : (proposal.blocks ?? []);
  ctx.ui.notify(
    formatProposalApprovedMessage(proposal, task, effectiveBlocks),
    "info",
  );
}

export async function rejectProposalAndNotify(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  proposalId: string,
  reason: string | undefined,
  hooks: ExtensionFlowHooks,
): Promise<void> {
  const rejected = await ctrl.rejectProposal(proposalId, reason);
  hooks.syncAndRefresh(ctx, ctrl.getSnapshot());
  ctx.ui.notify(
    `Rejected proposal ${rejected.id}${rejected.rejectionReason ? `: ${rejected.rejectionReason}` : "."}`,
    "info",
  );
}

export async function runProposalsInteractiveLoop(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  hooks: ExtensionFlowHooks,
): Promise<void> {
  while (true) {
    const pending = ctrl
      .listProposals()
      .filter((d) => d.proposal.status === "pending");
    if (pending.length === 0) {
      const snap = ctrl.getSnapshot();
      if (
        snap.run.status === "paused" &&
        snap.run.pauseReason === "proposal_review"
      ) {
        ctx.ui.notify(
          "All pending proposals resolved. Run /troop resume to continue.",
          "info",
        );
      }
      return;
    }

    const actionByLabel = new Map<
      string,
      { kind: "approve" | "reject"; diag: ProposalSpliceDiagnostics }
    >();
    const options: string[] = [];
    for (const diag of pending) {
      const p = diag.proposal;
      const approveLabel = `Approve ${p.id}: ${p.title}`;
      const rejectLabel = `Reject ${p.id}: ${p.title}`;
      actionByLabel.set(approveLabel, { kind: "approve", diag });
      actionByLabel.set(rejectLabel, { kind: "reject", diag });
      options.push(approveLabel, rejectLabel);
    }
    options.push("Done");

    const choice = await ctx.ui.select(
      `Review pending task proposals (${pending.length})`,
      options,
    );
    if (!choice || choice === "Done") return;

    const selected = actionByLabel.get(choice);
    if (!selected) return;

    const p = selected.diag.proposal;
    if (selected.kind === "approve") {
      let approveOpts: ApproveProposalOptions | undefined;
      if (selected.diag.nonSpliceableBlocks.length > 0) {
        const nonSpliceableStr = selected.diag.nonSpliceableBlocks
          .map(
            (b) => `${b.taskId} (${b.status}${b.leaseHeld ? ", leased" : ""})`,
          )
          .join(", ");
        const blocksRaw = await ctx.ui.input(
          `Override --blocks for ${p.id} (non-spliceable: ${nonSpliceableStr}; comma-separated or blank to clear)`,
          selected.diag.spliceableBlocks.join(","),
        );
        if (blocksRaw === undefined) continue;
        approveOpts = { blocks: parseCsvList(blocksRaw) };
      }
      try {
        await approveProposalAndNotify(ctx, ctrl, p.id, approveOpts, hooks);
      } catch (err) {
        ctx.ui.notify(
          `Failed to approve proposal ${p.id}: ${formatError(err)}`,
          "error",
        );
      }
      continue;
    }

    const reason = await ctx.ui.input(
      `Rejection reason for ${p.id} (optional)`,
      "Reason for rejecting proposal",
    );
    if (reason === undefined) continue;
    try {
      await rejectProposalAndNotify(
        ctx,
        ctrl,
        p.id,
        reason && reason.trim().length > 0 ? reason.trim() : undefined,
        hooks,
      );
    } catch (err) {
      ctx.ui.notify(
        `Failed to reject proposal ${p.id}: ${formatError(err)}`,
        "error",
      );
    }
  }
}

function ensureAmendmentDiff(
  currentContracts: string,
  draft: ContractAmendmentDraft,
  force = false,
): ContractAmendmentDraft {
  if (!force && draft.contractsUnifiedDiff !== undefined) return draft;
  return {
    ...draft,
    contractsUnifiedDiff: computeUnifiedDiff(
      currentContracts,
      draft.amendedContractsMarkdown,
    ),
  };
}

export async function runContractAmendmentGate(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  cmd: { manual: boolean; feedback?: string },
  hooks: ExtensionFlowHooks,
): Promise<void> {
  const snap = ctrl.getSnapshot();
  if (
    snap.run.status === "completed" ||
    snap.run.status === "failed" ||
    snap.run.status === "aborted"
  ) {
    ctx.ui.notify(
      `Cannot amend contracts on terminal run ${snap.run.id} (${snap.run.status}).`,
      "error",
    );
    return;
  }
  if (snap.run.contractVersion < 1) {
    ctx.ui.notify(
      "Cannot amend contracts before contract freeze. Edit contracts during contract review instead.",
      "warning",
    );
    return;
  }

  const activeTasks = snap.tasks.filter(
    (t) => t.status === "running" || t.status === "verifying",
  );
  if (snap.activeWorkers > 0 || activeTasks.length > 0) {
    const activeSummary =
      activeTasks.length > 0
        ? activeTasks.map((t) => `${t.id} (${t.status})`).join(", ")
        : `${snap.activeWorkers} active worker(s)`;
    ctx.ui.notify(
      `Cannot amend contracts while workers are active (${activeSummary}). Run /troop pause (or /troop pause --stop-active) first.`,
      "warning",
    );
    return;
  }
  if (snap.run.status !== "paused") {
    ctx.ui.notify(
      `Cannot amend contracts while run is "${snap.run.status}". Run /troop pause first.`,
      "warning",
    );
    return;
  }

  const currentContracts = snap.contractsMarkdown;
  const staleTaskIds = (): string[] =>
    ctrl.listStaleTasksForAmendment().map((t) => t.id);

  let draft: ContractAmendmentDraft;
  if (cmd.manual) {
    if (!ctx.hasUI) {
      ctx.ui.notify(
        "Manual contract amendment (/troop amend --manual) requires an interactive session with an editor.",
        "warning",
      );
      return;
    }
    const edited = await ctx.ui.editor(
      "Amend contracts.md (manual)",
      currentContracts,
    );
    if (edited === undefined) {
      ctx.ui.notify("Contract amendment cancelled.", "info");
      return;
    }
    if (!edited.trim()) {
      ctx.ui.notify("Amended contracts.md cannot be empty.", "error");
      return;
    }
    draft = {
      summary: cmd.feedback?.trim() || "Manual contract amendment",
      amendedContractsMarkdown: edited,
      contractsUnifiedDiff: computeUnifiedDiff(currentContracts, edited),
      reconciliationTasks: [],
      staleTaskDispositions: [],
    };
  } else {
    ctx.ui.notify(
      "Running read-only scout to draft contract amendment...",
      "info",
    );
    draft = ensureAmendmentDiff(
      currentContracts,
      await ctrl.draftAmendment(cmd.feedback),
    );
  }

  ctx.ui.notify(formatAmendmentDraft(draft, staleTaskIds()), "info");

  if (!ctx.hasUI) {
    ctx.ui.notify(
      "Contract amendment drafted (non-interactive session). Run /troop amend interactively to review and apply.",
      "info",
    );
    return;
  }

  while (true) {
    const menuOptions = [
      "Approve & apply amendment",
      "Edit amendment draft",
      ...(cmd.manual ? [] : ["Re-draft with feedback"]),
      "Cancel",
    ];
    const choice = await ctx.ui.select(
      "pi-troop Contract Amendment Review",
      menuOptions,
    );

    if (choice === "Approve & apply amendment") {
      const staleIds = staleTaskIds();
      let whitelistedTaskIds: string[] = [];

      if (staleIds.length > 0) {
        const staleSet = new Set(staleIds);
        const scoutRecommended = draft.staleTaskDispositions
          .filter((d) => d.action === "whitelist" && staleSet.has(d.taskId))
          .map((d) => d.taskId);
        const scoutWhitelistLabel =
          scoutRecommended.length > 0
            ? `Whitelist scout-recommended (${scoutRecommended.join(", ")})`
            : null;
        const staleOptions = [
          "Reset all stale tasks (fail-safe default)",
          ...(scoutWhitelistLabel ? [scoutWhitelistLabel] : []),
          "Choose stale tasks to whitelist...",
          "Back to review",
        ];
        const staleChoice = await ctx.ui.select(
          `Handle ${staleIds.length} stale in-progress task(s) (${staleIds.join(", ")})`,
          staleOptions,
        );
        if (!staleChoice || staleChoice === "Back to review") continue;

        if (staleChoice === "Reset all stale tasks (fail-safe default)") {
          whitelistedTaskIds = [];
        } else if (
          scoutWhitelistLabel &&
          staleChoice === scoutWhitelistLabel
        ) {
          whitelistedTaskIds = scoutRecommended;
        } else if (staleChoice === "Choose stale tasks to whitelist...") {
          const rawSelected = await ctx.ui.input(
            `Stale task IDs to whitelist (comma-separated from: ${staleIds.join(", ")}; blank to reset all)`,
            scoutRecommended.join(","),
          );
          if (rawSelected === undefined) continue;
          const parsedIds = parseCsvList(rawSelected);
          const invalidIds = parsedIds.filter((id) => !staleSet.has(id));
          if (invalidIds.length > 0) {
            ctx.ui.notify(
              `Invalid whitelist task ID(s): ${invalidIds.join(", ")}. Must be in stale set: ${staleIds.join(", ")}.`,
              "error",
            );
            continue;
          }
          whitelistedTaskIds = parsedIds;
        }
      }

      try {
        const result = await ctrl.applyAmendment(draft, { whitelistedTaskIds });
        hooks.syncAndRefresh(ctx, ctrl.getSnapshot());
        ctx.ui.notify(formatAmendmentApplied(result), "info");
        return;
      } catch (err) {
        ctx.ui.notify(
          `Contract amendment validation failed: ${formatError(err)}. Edit the draft or cancel.`,
          "error",
        );
        continue;
      }
    }

    if (choice === "Edit amendment draft") {
      const edited = await ctx.ui.editor(
        "Edit contract amendment draft",
        serializeAmendmentForEditor(draft),
      );
      if (edited !== undefined) {
        const parsed = parseAmendmentFromEditor(edited, draft);
        if (!parsed.ok) {
          ctx.ui.notify(parsed.error, "error");
        } else {
          draft = ensureAmendmentDiff(currentContracts, parsed.draft, true);
          ctx.ui.notify(
            `Updated contract amendment draft.\n\n${formatAmendmentDraft(draft, staleTaskIds())}`,
            "info",
          );
        }
      }
      continue;
    }

    if (choice === "Re-draft with feedback" && !cmd.manual) {
      const feedback = await ctx.ui.input(
        "Amendment re-draft feedback",
        "Describe what should change in contracts.md or reconciliation tasks",
      );
      if (feedback && feedback.trim().length > 0) {
        ctx.ui.notify(
          "Re-drafting contract amendment with feedback...",
          "info",
        );
        draft = ensureAmendmentDiff(
          currentContracts,
          await ctrl.draftAmendment(feedback.trim()),
        );
        ctx.ui.notify(formatAmendmentDraft(draft, staleTaskIds()), "info");
      }
      continue;
    }

    ctx.ui.notify("Contract amendment cancelled.", "info");
    return;
  }
}
