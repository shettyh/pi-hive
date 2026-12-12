import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  extractTaskFailureReason,
  formatAuditLogs,
  formatPauseReasonMessage,
  formatStatusReport,
  formatTaskInspection,
  type TroopStatusSnapshotLike,
} from "../cli-format.ts";
import {
  applyAutoWithFallback,
  resolveAppliedStrategy,
} from "./completion.ts";
import {
  formatError,
  type ApplyIntegrationResultLike,
  type SteerTaskResultLike,
  type TroopControllerLike,
  type TroopLandingState,
  type UndoIntegrationResultLike,
} from "./types.ts";

export interface TroopOrchestratorHost {
  getActiveOrWarmSnapshot(): TroopStatusSnapshotLike | null;
  getLandingState(): TroopLandingState | null;
  recordLandingState(state: TroopLandingState | null): void;
  getController(
    ctx: ExtensionContext,
    opts?: { allowTerminal?: boolean },
  ): Promise<TroopControllerLike | null>;
  refreshWidget(
    ctx: ExtensionContext,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  syncAndRefresh(
    ctx: ExtensionContext,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  clearController(ctx: ExtensionContext): void;
  startFollowupRun(
    ctx: ExtensionContext,
    message: string,
  ): Promise<{ runId: string; status: string; taskCount: number }>;
  emitUndoMilestone(runId: string, res: UndoIntegrationResultLike): void;
}

const ACTIVE_RUN_STATUSES = new Set([
  "scouting",
  "contract_review",
  "running",
  "verifying_final",
  "paused",
]);

const WORKSPACE_MUTATING_STATUSES = new Set([
  "scouting",
  "running",
  "verifying_final",
]);

function shortSha(sha: string | undefined): string {
  if (!sha) return "unknown";
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

/**
 * Builds the ephemeral `[PI-TROOP LIVE ORCHESTRATOR CONTEXT]` system prompt
 * block injected via `pi.on("before_agent_start")` while a Troop run is active
 * or warm in the current session. Returns `undefined` when idle (zero overhead).
 */
export function buildTroopOrchestratorContext(
  snapshot: TroopStatusSnapshotLike | null,
  landing: TroopLandingState | null,
): string | undefined {
  if (!snapshot || snapshot.run.status === "aborted") {
    return undefined;
  }

  const { run, tasks } = snapshot;
  const isActive = ACTIVE_RUN_STATUSES.has(run.status);
  const isWarmRecent = run.status === "completed" || run.status === "failed";
  if (!isActive && !isWarmRecent) {
    return undefined;
  }

  const integrated = tasks.filter((t) => t.status === "integrated").length;
  const failed = tasks.filter((t) => t.status === "failed").length;
  const statusStr =
    run.status === "paused" && run.pauseReason
      ? `paused (${run.pauseReason})`
      : run.status;

  const lines: string[] = [
    "[PI-TROOP LIVE ORCHESTRATOR CONTEXT]",
    `Run ID: ${run.id}`,
    `Goal: ${run.goal}`,
    `Status: ${statusStr} | Contract: v${run.contractVersion} | Workers: ${run.config.workerExecutionMode} | Active workers: ${snapshot.activeWorkers}`,
    `Progress: ${integrated}/${tasks.length} integrated${failed > 0 ? `, ${failed} failed` : ""}`,
    `Budget: ${formatUsd(run.budget.estimatedCostUsd)}${run.config.maxBudgetUsd !== undefined ? ` / ${formatUsd(run.config.maxBudgetUsd)}` : ""} | Spawns: ${run.budget.spawnsUsed}${run.config.maxTotalSpawns !== undefined ? `/${run.config.maxTotalSpawns}` : ""}`,
  ];

  if (run.status === "paused") {
    lines.push(`Pause detail: ${formatPauseReasonMessage(run.pauseReason, snapshot)}`);
    if (snapshot.lastDiagnostic?.trim()) {
      lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 300)}`);
    }
  }
  if ((snapshot.pendingProposalsCount ?? 0) > 0) {
    lines.push(`Pending proposals: ${snapshot.pendingProposalsCount}`);
  }
  if ((snapshot.pendingContractBlockersCount ?? 0) > 0) {
    lines.push(`Pending contract blockers: ${snapshot.pendingContractBlockersCount}`);
  }

  const effectiveLanding: TroopLandingState | null =
    landing && landing.runId === run.id
      ? landing
      : run.appliedHeadSha
        ? {
            runId: run.id,
            status: "applied",
            ...(run.targetBranch ? { targetBranch: run.targetBranch } : {}),
            ...(run.preApplyHeadSha
              ? { preApplyHeadSha: run.preApplyHeadSha }
              : {}),
            appliedHeadSha: run.appliedHeadSha,
          }
        : null;

  if (effectiveLanding) {
    if (effectiveLanding.status === "applied") {
      lines.push(
        `Landing: applied on ${effectiveLanding.targetBranch ?? "current branch"} via ${effectiveLanding.strategyUsed ?? "ff"} (${shortSha(effectiveLanding.preApplyHeadSha ?? run.baseCommit)}..${shortSha(effectiveLanding.appliedHeadSha)})`,
      );
    } else if (effectiveLanding.status === "fallback_branch") {
      lines.push(
        `Landing: saved on review branch ${effectiveLanding.branchName ?? run.integrationBranch}${effectiveLanding.fallbackReason ? ` (${effectiveLanding.fallbackReason})` : ""}`,
      );
    } else if (effectiveLanding.status === "undone") {
      lines.push(
        `Landing: undone on ${effectiveLanding.targetBranch ?? "branch"} (restored ${shortSha(effectiveLanding.preApplyHeadSha)})`,
      );
    } else if (effectiveLanding.status === "failed") {
      lines.push(
        `Landing: auto-apply failed (${effectiveLanding.error ?? "unknown error"}); changes remain on ${run.integrationBranch}`,
      );
    } else if (effectiveLanding.status === "skipped") {
      lines.push(
        `Landing: not auto-applied; changes remain on ${run.integrationBranch}`,
      );
    }
  }

  if (tasks.length > 0) {
    lines.push("Tasks:");
    for (const task of tasks.slice(0, 20)) {
      const failureReason =
        task.status === "failed" || task.status === "blocked"
          ? extractTaskFailureReason(task, tasks)
          : undefined;
      const act =
        task.status === "running"
          ? snapshot.activeWorkerActivities?.[task.id]?.currentAction
          : undefined;
      const suffix = failureReason
        ? ` — ${failureReason}`
        : act
          ? ` — ${act.slice(0, 80)}`
          : "";
      lines.push(`- ${task.id} [${task.status}] ${task.title}${suffix}`);
    }
    if (tasks.length > 20) {
      lines.push(`- ... (+${tasks.length - 20} more)`);
    }
  }

  lines.push(
    "",
    "Orchestrator instructions:",
    "- You are the live orchestrator for this Troop run. Answer status questions directly, inspect details with `troop_inspect`, steer/retry workers or launch follow-up waves with `troop_steer`, and control/pause/resume/skip/approve/apply/undo/stop via `troop_control` when the user asks in plain English.",
  );

  if (WORKSPACE_MUTATING_STATUSES.has(run.status)) {
    lines.push(
      "- WORKSPACE SAFETY GUARDRAIL: While this Troop run is scouting, running, or verifying_final, do NOT directly edit, write, or modify repository files in the main working tree (doing so conflicts with worktree auto-apply). Route changes to workers via `troop_steer` or wait until the run finishes.",
    );
  } else if (run.status === "completed") {
    lines.push(
      "- Run is completed: if changes are applied, you may handle small single-file tweaks directly in the working tree, revert via `troop_control(action: \"undo\")`, or start a parallel multi-file follow-up via `troop_steer(action: \"followup\")`.",
    );
  }

  lines.push(
    "- When responding to a `pi-troop-wakeup` message, synthesize a concise, helpful human summary (what changed, files/diff stat, verification & landing status, `/troop undo` hint if applied, or concrete next options if paused/failed).",
  );

  return lines.join("\n");
}

function formatDiffSummary(diff: {
  stat: string;
  patch: string;
  truncated: boolean;
}): string {
  const parts: string[] = [];
  if (diff.stat.trim()) parts.push(diff.stat.trim());
  if (diff.patch.trim()) {
    const patch = diff.patch.trim();
    parts.push(
      patch.length > 16_000
        ? `${patch.slice(0, 16_000)}\n... [patch truncated]`
        : patch,
    );
  }
  if (diff.truncated) parts.push("... [diff truncated]");
  return parts.join("\n\n") || "(no diff)";
}

function textResult<T>(text: string, details: T) {
  return {
    content: [{ type: "text" as const, text }],
    details,
  };
}

export function registerTroopOrchestratorHooksAndTools(
  pi: ExtensionAPI,
  host: TroopOrchestratorHost,
): void {
  // 1. Dynamic system prompt context injection (zero overhead when idle)
  if (typeof pi.on === "function") {
    pi.on("before_agent_start", (event) => {
      const block = buildTroopOrchestratorContext(
        host.getActiveOrWarmSnapshot(),
        host.getLandingState(),
      );
      if (!block) return undefined;
      return {
        systemPrompt: `${event.systemPrompt}\n\n${block}`,
      };
    });
  }

  if (typeof pi.registerTool !== "function") {
    return;
  }

  // 2. troop_inspect (read-only)
  pi.registerTool({
    name: "troop_inspect",
    label: "Troop Inspect",
    description:
      "Read-only live view into the active or latest pi-troop swarm run (status, task details, diff, audit logs, or frozen contracts.md).",
    promptSnippet:
      "Inspect live or recent pi-troop swarm status, task details, diffs, audit logs, or contracts.",
    annotations: {
      readOnlyHint: true,
    },
    parameters: Type.Object({
      action: Type.Enum(["status", "task", "diff", "logs", "contracts"], {
        description: "What to inspect in the Troop run.",
      }),
      taskId: Type.Optional(
        Type.String({
          description:
            "Task ID (required for action='task', optional for action='diff').",
        }),
      ),
      limit: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: 200,
          description: "Max audit log events for action='logs' (default 20).",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const ctrl = await host.getController(ctx, { allowTerminal: true });
      if (!ctrl) {
        return textResult("No active or recent pi-troop run found.", {
          ok: false,
          action: params.action,
        });
      }

      const snap = ctrl.getSnapshot();
      switch (params.action) {
        case "status": {
          const report = formatStatusReport(snap);
          const landing = host.getLandingState();
          const landingNote =
            landing && landing.runId === snap.run.id
              ? `\nLanding: ${landing.status}${landing.targetBranch ? ` (${landing.targetBranch})` : landing.branchName ? ` (${landing.branchName})` : ""}`
              : "";
          return textResult(`${report}${landingNote}`, {
            ok: true,
            action: "status",
            runId: snap.run.id,
            status: snap.run.status,
            landing,
          });
        }
        case "task": {
          if (!params.taskId?.trim()) {
            throw new Error(
              'troop_inspect(action="task") requires a non-empty taskId.',
            );
          }
          const inspection = ctrl.inspectTask(params.taskId.trim());
          return textResult(formatTaskInspection(inspection), {
            ok: true,
            action: "task",
            taskId: params.taskId.trim(),
            status: inspection.task.status,
          });
        }
        case "diff": {
          const diff = await ctrl.diff(params.taskId?.trim() || undefined);
          return textResult(formatDiffSummary(diff), {
            ok: true,
            action: "diff",
            taskId: params.taskId?.trim(),
            truncated: diff.truncated,
          });
        }
        case "logs": {
          const limit = Math.min(Math.max(1, params.limit ?? 20), 200);
          const events = ctrl.getRecentAuditEvents(limit);
          return textResult(
            formatAuditLogs(events, { runId: snap.run.id, limit }),
            {
              ok: true,
              action: "logs",
              count: events.length,
            },
          );
        }
        case "contracts": {
          const body = snap.contractsMarkdown?.trim() || "(no contracts frozen yet)";
          return textResult(
            `Contract v${snap.run.contractVersion} (run ${snap.run.id}):\n\n${body}`,
            {
              ok: true,
              action: "contracts",
              contractVersion: snap.run.contractVersion,
            },
          );
        }
      }
    },
  });

  // 3. troop_steer
  pi.registerTool({
    name: "troop_steer",
    label: "Troop Steer",
    description:
      "Steer a running/queued worker task in plain English, retry a failed task with a user hint (auto-resuming if paused on task_failed), or launch a follow-up swarm run after completion.",
    promptSnippet:
      "Steer or retry pi-troop tasks in plain English, or start a follow-up swarm wave.",
    parameters: Type.Object({
      action: Type.Enum(["steer_task", "retry_task", "followup"], {
        description:
          "steer_task: steer an active/queued task; retry_task: retry a failed task with a hint; followup: launch a new follow-up swarm run.",
      }),
      taskId: Type.Optional(
        Type.String({
          description:
            "Target task ID (required for steer_task and retry_task).",
        }),
      ),
      message: Type.String({
        minLength: 1,
        description:
          "Plain-English steering instruction, retry hint, or follow-up swarm goal.",
      }),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const msg = params.message.trim();
      if (!msg) {
        throw new Error("troop_steer requires a non-empty message.");
      }

      if (params.action === "followup") {
        const started = await host.startFollowupRun(ctx, msg);
        return textResult(
          `Started follow-up swarm run ${started.runId} (${started.taskCount} tasks, status: ${started.status}). Mid-run milestones will stream into chat and changes will auto-apply on completion.`,
          {
            ok: true,
            action: "followup",
            ...started,
          },
        );
      }

      const taskId = params.taskId?.trim();
      if (!taskId) {
        throw new Error(
          `troop_steer(action="${params.action}") requires a non-empty taskId.`,
        );
      }

      const ctrl = await host.getController(ctx, { allowTerminal: false });
      if (!ctrl) {
        return textResult("No active pi-troop run to steer.", {
          ok: false,
          action: params.action,
        });
      }

      if (params.action === "steer_task") {
        const steerRes = (await ctrl.steerTask(
          taskId,
          msg,
        )) as SteerTaskResultLike | void;
        host.syncAndRefresh(ctx, ctrl.getSnapshot());
        const mode = steerRes?.mode ?? "live";
        const modeLabel =
          mode === "retry_with_note"
            ? "scheduled worker retry with steering note (delegation fallback)"
            : mode === "queued_note"
              ? "queued steering note for next attempt"
              : "sent live steering message";
        return textResult(`Task ${taskId}: ${modeLabel}.`, {
          ok: true,
          action: "steer_task",
          taskId,
          mode,
          message: msg,
        });
      }

      // action === "retry_task"
      await ctrl.retryTask(taskId, { hint: msg });
      let autoResumed = false;
      const afterRetrySnap = ctrl.getSnapshot();
      if (
        afterRetrySnap.run.status === "paused" &&
        afterRetrySnap.run.pauseReason === "task_failed"
      ) {
        await ctrl.resume({});
        autoResumed = true;
      }
      const finalSnap = ctrl.getSnapshot();
      host.syncAndRefresh(ctx, finalSnap);
      return textResult(
        `Queued retry for task ${taskId} with hint${autoResumed ? " and auto-resumed the swarm run" : ""}. Run status: ${finalSnap.run.status}.`,
        {
          ok: true,
          action: "retry_task",
          taskId,
          autoResumed,
          runStatus: finalSnap.run.status,
        },
      );
    },
  });

  // 4. troop_control
  pi.registerTool({
    name: "troop_control",
    label: "Troop Control",
    description:
      "Execute Troop lifecycle and governance actions requested by the user: pause, resume (optionally raising maxBudgetUsd), skip_task, approve_proposal, reject_proposal, apply, undo, or stop. Never modifies protectedPaths or shell command trust.",
    promptSnippet:
      "Control the active/recent pi-troop run (pause, resume, skip_task, approve/reject proposal, apply, undo, stop).",
    parameters: Type.Object({
      action: Type.Enum(
        [
          "pause",
          "resume",
          "skip_task",
          "approve_proposal",
          "reject_proposal",
          "apply",
          "undo",
          "stop",
        ],
        {
          description: "Control action to execute.",
        },
      ),
      taskId: Type.Optional(
        Type.String({ description: "Task ID (required for skip_task)." }),
      ),
      proposalId: Type.Optional(
        Type.String({
          description:
            "Proposal ID (required for approve_proposal / reject_proposal).",
        }),
      ),
      reason: Type.Optional(
        Type.String({ description: "Optional reason (for reject_proposal)." }),
      ),
      maxBudgetUsd: Type.Optional(
        Type.Number({
          exclusiveMinimum: 0,
          description: "Optional new USD budget cap (for resume).",
        }),
      ),
      stopActive: Type.Optional(
        Type.Boolean({
          description: "Stop active workers immediately when pausing.",
        }),
      ),
      unblockDependents: Type.Optional(
        Type.Boolean({
          description: "Unblock dependent tasks when skipping a task.",
        }),
      ),
      force: Type.Optional(
        Type.Boolean({
          description: "Also clean up worktrees/branches when stopping.",
        }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const allowTerminal =
        params.action === "apply" ||
        params.action === "undo" ||
        params.action === "stop";
      const ctrl = await host.getController(ctx, { allowTerminal });
      if (!ctrl) {
        return textResult(
          `No pi-troop run available for action "${params.action}".`,
          { ok: false, action: params.action },
        );
      }

      switch (params.action) {
        case "pause": {
          const stopActive = Boolean(params.stopActive);
          await ctrl.pause({ stopActive, reason: "user" });
          const snap = ctrl.getSnapshot();
          host.syncAndRefresh(ctx, snap);
          return textResult(
            stopActive
              ? `Paused run ${snap.run.id} (active workers stopped).`
              : `Pausing run ${snap.run.id} (draining active workers).`,
            { ok: true, action: "pause", runId: snap.run.id, stopActive },
          );
        }

        case "resume": {
          const resumeOpts: { maxBudgetUsd?: number } = {};
          if (params.maxBudgetUsd !== undefined) {
            if (
              !Number.isFinite(params.maxBudgetUsd) ||
              params.maxBudgetUsd <= 0
            ) {
              throw new Error("maxBudgetUsd must be a positive number.");
            }
            resumeOpts.maxBudgetUsd = params.maxBudgetUsd;
          }
          await ctrl.resume(resumeOpts);
          const snap = ctrl.getSnapshot();
          host.syncAndRefresh(ctx, snap);
          return textResult(
            `Resumed run ${snap.run.id}${resumeOpts.maxBudgetUsd !== undefined ? ` (maxBudgetUsd=${formatUsd(resumeOpts.maxBudgetUsd)})` : ""}.`,
            {
              ok: true,
              action: "resume",
              runId: snap.run.id,
              ...(resumeOpts.maxBudgetUsd !== undefined
                ? { maxBudgetUsd: resumeOpts.maxBudgetUsd }
                : {}),
            },
          );
        }

        case "skip_task": {
          const taskId = params.taskId?.trim();
          if (!taskId) {
            throw new Error(
              'troop_control(action="skip_task") requires a non-empty taskId.',
            );
          }
          const unblockDependents = Boolean(params.unblockDependents);
          await ctrl.skipTask(taskId, { unblockDependents });
          const snap = ctrl.getSnapshot();
          host.syncAndRefresh(ctx, snap);
          return textResult(
            `Skipped task ${taskId}${unblockDependents ? " (dependents unblocked)" : ""}.`,
            { ok: true, action: "skip_task", taskId, unblockDependents },
          );
        }

        case "approve_proposal": {
          const proposalId = params.proposalId?.trim();
          if (!proposalId) {
            throw new Error(
              'troop_control(action="approve_proposal") requires a non-empty proposalId.',
            );
          }
          const { proposal, task } = await ctrl.approveProposal(proposalId);
          host.syncAndRefresh(ctx, ctrl.getSnapshot());
          return textResult(
            `Approved proposal ${proposal.id} -> admitted task ${task.id} [${task.status}]: ${task.title}.`,
            {
              ok: true,
              action: "approve_proposal",
              proposalId: proposal.id,
              taskId: task.id,
            },
          );
        }

        case "reject_proposal": {
          const proposalId = params.proposalId?.trim();
          if (!proposalId) {
            throw new Error(
              'troop_control(action="reject_proposal") requires a non-empty proposalId.',
            );
          }
          const rejected = await ctrl.rejectProposal(
            proposalId,
            params.reason?.trim() || undefined,
          );
          host.syncAndRefresh(ctx, ctrl.getSnapshot());
          return textResult(
            `Rejected proposal ${rejected.id}${rejected.rejectionReason ? `: ${rejected.rejectionReason}` : "."}`,
            { ok: true, action: "reject_proposal", proposalId: rejected.id },
          );
        }

        case "apply": {
          const snap = ctrl.getSnapshot();
          const res: ApplyIntegrationResultLike =
            await applyAutoWithFallback(ctrl);
          if (!res.ok) {
            const err = res.error ?? "Failed to apply integration branch.";
            host.recordLandingState({
              runId: snap.run.id,
              status: "failed",
              error: err,
              branchName: snap.run.integrationBranch,
            });
            return textResult(err, { ok: false, action: "apply", result: res });
          }

          const strategy = resolveAppliedStrategy(res);
          if (strategy === "ff" || strategy === "merge") {
            let cleaned = false;
            try {
              await ctrl.clean({ deleteBranches: true });
              cleaned = true;
            } catch {
              // Best-effort cleanup.
            }
            if (cleaned) {
              host.refreshWidget(ctx, null);
            }
            const preSha = res.preApplyHeadSha ?? snap.run.baseCommit;
            const headSha =
              res.appliedHeadSha ?? res.headSha ?? snap.run.expectedIntegrationSha;
            host.recordLandingState({
              runId: snap.run.id,
              status: "applied",
              strategyUsed: strategy,
              targetBranch: res.targetBranch ?? res.branchName,
              preApplyHeadSha: preSha,
              appliedHeadSha: headSha,
            });
            return textResult(
              `Applied swarm changes via ${strategy} (${shortSha(preSha)}..${shortSha(headSha)}). Use /troop undo to revert.`,
              { ok: true, action: "apply", strategy, result: res },
            );
          }

          host.recordLandingState({
            runId: snap.run.id,
            status: "fallback_branch",
            strategyUsed: strategy,
            branchName: res.branchName ?? snap.run.integrationBranch,
            fallbackReason: res.fallbackReason,
            appliedHeadSha: res.appliedHeadSha ?? res.headSha,
          });
          return textResult(
            `Saved swarm changes to branch ${res.branchName ?? snap.run.integrationBranch}${res.fallbackReason ? ` (${res.fallbackReason})` : ""}.`,
            { ok: true, action: "apply", strategy, result: res },
          );
        }

        case "undo": {
          const snap = ctrl.getSnapshot();
          if (typeof ctrl.undo !== "function") {
            return textResult(
              "Undo is not supported by this controller instance.",
              { ok: false, action: "undo" },
            );
          }
          const res = await ctrl.undo();
          if (!res.ok) {
            const manual = res.manualCommand
              ? ` Manual command: \`${res.manualCommand}\``
              : "";
            return textResult(
              `Could not undo run ${snap.run.id}: ${res.error ?? "preconditions not met"}.${manual}`,
              { ok: false, action: "undo", result: res },
            );
          }
          host.emitUndoMilestone(snap.run.id, res);
          host.refreshWidget(ctx, null);
          return textResult(
            `Reverted swarm wave ${snap.run.id}${res.branchName ? ` on ${res.branchName}` : ""} (${shortSha(res.revertedFromSha)} -> ${shortSha(res.restoredHeadSha)}).`,
            { ok: true, action: "undo", result: res },
          );
        }

        case "stop": {
          const snap = ctrl.getSnapshot();
          const isTerminal =
            snap.run.status === "completed" ||
            snap.run.status === "failed" ||
            snap.run.status === "aborted";
          if (!isTerminal) {
            await ctrl.abort();
          }
          if (params.force) {
            try {
              await ctrl.clean({ deleteBranches: true });
            } catch {
              // Best-effort forced cleanup.
            }
          }
          host.clearController(ctx);
          return textResult(
            `Stopped pi-troop run ${snap.run.id}${params.force ? " (cleaned worktrees & branches)" : ""}.`,
            { ok: true, action: "stop", runId: snap.run.id, force: Boolean(params.force) },
          );
        }
      }
    },
  });
}

export function formatTroopToolError(err: unknown): string {
  return formatError(err);
}
