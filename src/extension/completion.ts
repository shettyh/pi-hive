import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  extractTaskFailureReason,
  formatPauseReasonMessage,
  formatStatusReport,
  type TroopStatusSnapshotLike,
} from "../cli-format.ts";
import type { PauseReason, RunStatus, TaskStatus } from "../types.ts";
import type { ApplyIntegrationStrategy } from "../worktree.ts";
import {
  emitTroopMilestone,
  emitTroopWakeup,
  type TroopWakeupDetails,
} from "./scrollback.ts";
import {
  formatError,
  type ApplyIntegrationResultLike,
  type TroopCompletionSummaryLike,
  type TroopControllerLike,
  type TroopLandingState,
  type UndoIntegrationResultLike,
} from "./types.ts";

function shortSha(sha: string | undefined): string {
  if (!sha) return "unknown";
  return sha.length > 8 ? sha.slice(0, 8) : sha;
}

function formatDurationMs(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m${String(secs).padStart(2, "0")}s`;
}

function formatUsd(cost: number): string {
  if (!Number.isFinite(cost) || cost <= 0) return "$0.00";
  if (cost < 0.01) return `$${cost.toFixed(4)}`;
  return `$${cost.toFixed(2)}`;
}

function countTasks(snapshot: TroopStatusSnapshotLike): {
  total: number;
  integrated: number;
  failed: number;
  blocked: number;
  skipped: number;
} {
  let integrated = 0;
  let failed = 0;
  let blocked = 0;
  let skipped = 0;
  for (const t of snapshot.tasks) {
    if (t.status === "integrated") integrated++;
    else if (t.status === "failed") failed++;
    else if (t.status === "blocked") blocked++;
    else if (t.status === "skipped") skipped++;
  }
  return {
    total: snapshot.tasks.length,
    integrated,
    failed,
    blocked,
    skipped,
  };
}

export async function applyAutoWithFallback(
  ctrl: TroopControllerLike,
): Promise<ApplyIntegrationResultLike> {
  try {
    const res = await ctrl.apply("auto");
    if (
      !res.ok &&
      typeof res.error === "string" &&
      /(invalid|unsupported|unknown).*mode/i.test(res.error)
    ) {
      return await ctrl.apply("ff");
    }
    return res;
  } catch (err) {
    const msg = formatError(err);
    if (/(invalid|unsupported|unknown).*mode/i.test(msg)) {
      try {
        return await ctrl.apply("ff");
      } catch (ffErr) {
        return { ok: false, mode: "ff", error: formatError(ffErr) };
      }
    }
    return { ok: false, mode: "auto", error: msg };
  }
}

export function resolveAppliedStrategy(
  res: ApplyIntegrationResultLike,
): ApplyIntegrationStrategy {
  if (res.strategyUsed) return res.strategyUsed;
  if (res.mode === "auto") return "ff";
  return res.mode;
}

function buildFallbackSummary(
  snapshot: TroopStatusSnapshotLike,
  landing?: TroopLandingState,
): TroopCompletionSummaryLike {
  const counts = countTasks(snapshot);
  const createdMs = Date.parse(snapshot.run.createdAt);
  const updatedMs = Date.parse(snapshot.run.updatedAt);
  const durationMs =
    Number.isFinite(createdMs) && Number.isFinite(updatedMs)
      ? Math.max(0, updatedMs - createdMs)
      : undefined;

  return {
    runId: snapshot.run.id,
    goal: snapshot.run.goal,
    status: snapshot.run.status,
    ...(snapshot.run.pauseReason
      ? { pauseReason: snapshot.run.pauseReason }
      : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    budget: snapshot.run.budget,
    counts,
    tasks: snapshot.tasks.map((t) => {
      const lastAttempt =
        t.attempts.length > 0 ? t.attempts[t.attempts.length - 1] : undefined;
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        ownedPaths: t.ownedPaths,
        attempts: t.attempts.length,
        ...(lastAttempt
          ? {
              lastOutcome: lastAttempt.outcome,
              lastSummary: lastAttempt.summary,
            }
          : {}),
      };
    }),
    ...(landing?.targetBranch ? { targetBranch: landing.targetBranch } : {}),
    ...(landing?.preApplyHeadSha
      ? { preApplyHeadSha: landing.preApplyHeadSha }
      : {}),
    ...(landing?.appliedHeadSha
      ? { appliedHeadSha: landing.appliedHeadSha }
      : {}),
  };
}

async function safeGetCompletionSummary(
  ctrl: TroopControllerLike,
  snapshot: TroopStatusSnapshotLike,
  landing?: TroopLandingState,
): Promise<TroopCompletionSummaryLike> {
  if (typeof ctrl.getCompletionSummary === "function") {
    try {
      const res = await ctrl.getCompletionSummary();
      if (res && typeof res.runId === "string") {
        return res;
      }
    } catch {
      // Fall back to snapshot-derived summary.
    }
  }
  return buildFallbackSummary(snapshot, landing);
}

export function buildWakeupContent(
  snapshot: TroopStatusSnapshotLike,
  summary: TroopCompletionSummaryLike,
  landing?: TroopLandingState,
): string {
  const counts = summary.counts ?? countTasks(snapshot);
  const statusLine =
    snapshot.run.status === "paused" && snapshot.run.pauseReason
      ? `paused (${snapshot.run.pauseReason})`
      : snapshot.run.status;
  const dur = formatDurationMs(summary.durationMs);
  const budget = summary.budget ?? snapshot.run.budget;

  const lines: string[] = [
    `[PI-TROOP EVENT: ${statusLine.toUpperCase()}]`,
    `Run: ${summary.runId}`,
    `Goal: ${summary.goal}`,
    `Status: ${statusLine}${dur ? ` | Duration: ${dur}` : ""} | Tasks: ${counts.integrated}/${counts.total} integrated, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped`,
    `Budget: ${formatUsd(budget.estimatedCostUsd)}${snapshot.run.config.maxBudgetUsd !== undefined ? ` / ${formatUsd(snapshot.run.config.maxBudgetUsd)}` : ""} | Spawns: ${budget.spawnsUsed}${snapshot.run.config.maxTotalSpawns !== undefined ? `/${snapshot.run.config.maxTotalSpawns}` : ""}`,
  ];

  if (landing) {
    if (landing.status === "applied") {
      const branch = landing.targetBranch ?? "current branch";
      const range = `${shortSha(landing.preApplyHeadSha ?? snapshot.run.baseCommit)}..${shortSha(landing.appliedHeadSha)}`;
      lines.push(
        `Landing: APPLIED on ${branch} via ${landing.strategyUsed ?? "ff"} (${range}). User can run /troop undo (or ask you to undo) to safely revert this wave.`,
      );
    } else if (landing.status === "fallback_branch") {
      lines.push(
        `Landing: SAVED ON REVIEW BRANCH ${landing.branchName ?? snapshot.run.integrationBranch}${landing.fallbackReason ? ` (reason: ${landing.fallbackReason})` : ""}. User can review with /troop diff or apply with /troop apply.`,
      );
    } else if (landing.status === "failed") {
      lines.push(
        `Landing: AUTO-APPLY FAILED (${landing.error ?? "unknown error"}). Changes remain safe on ${snapshot.run.integrationBranch}.`,
      );
    } else if (landing.status === "skipped") {
      lines.push(
        `Landing: NOT AUTO-APPLIED (--no-apply / autoApply=false). Changes remain on ${snapshot.run.integrationBranch}.`,
      );
    }
  }

  if (snapshot.run.status === "paused") {
    lines.push(
      `Checkpoint: ${formatPauseReasonMessage(snapshot.run.pauseReason, snapshot)}`,
    );
    if (snapshot.lastDiagnostic?.trim()) {
      lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 400)}`);
    }
  } else if (snapshot.run.status === "failed" && snapshot.lastDiagnostic?.trim()) {
    lines.push(`Diagnostic: ${snapshot.lastDiagnostic.trim().slice(0, 400)}`);
  }

  const tasks = summary.tasks ?? [];
  if (tasks.length > 0) {
    lines.push("", "Tasks:");
    for (const t of tasks.slice(0, 16)) {
      const snapTask = snapshot.tasks.find((st) => st.id === t.id);
      const failureCause =
        t.error?.trim() ||
        (snapTask &&
        (snapTask.status === "failed" || snapTask.status === "blocked")
          ? extractTaskFailureReason(snapTask, snapshot.tasks)
          : undefined);
      const paths =
        t.ownedPaths && t.ownedPaths.length > 0
          ? ` (${t.ownedPaths.slice(0, 3).join(", ")}${t.ownedPaths.length > 3 ? ", …" : ""})`
          : "";
      const cause = failureCause ? ` — ${failureCause.slice(0, 160)}` : "";
      lines.push(`- ${t.id} [${t.status}] ${t.title}${paths}${cause}`);
    }
    if (tasks.length > 16) {
      lines.push(`- ... (+${tasks.length - 16} more tasks)`);
    }
  }

  if (summary.diffStat?.trim()) {
    lines.push("", "Diff stat:", summary.diffStat.trim().slice(0, 1200));
  }

  if (
    summary.blackboardHighlights &&
    summary.blackboardHighlights.length > 0
  ) {
    const formattedHighlights: string[] = [];
    for (const h of summary.blackboardHighlights.slice(0, 6)) {
      const taskId = h.authorTaskId ?? h.taskId;
      const category = h.category ?? h.kind ?? "note";
      const src = taskId ? `[${taskId}/${category}]` : `[${category}]`;
      const titlePrefix = h.title?.trim() ? `${h.title.trim()}: ` : "";
      const rawBody = h.body ?? h.summary ?? "";
      const text = `${titlePrefix}${rawBody}`.trim();
      if (!text) continue;
      formattedHighlights.push(`- ${src} ${text.slice(0, 200)}`);
    }
    if (formattedHighlights.length > 0) {
      lines.push("", "Blackboard highlights:", ...formattedHighlights);
    }
  }

  lines.push("");
  if (snapshot.run.status === "completed") {
    lines.push(
      "INSTRUCTION: Deliver a concise, human-readable summary directly to the user covering what was built, key files/verification status, and how it landed (mention `/troop undo` if applied, or the review branch and `/troop diff` / `/troop apply` if not). Remind them they can ask for tweaks or follow-up work right here.",
    );
  } else if (snapshot.run.status === "paused") {
    lines.push(
      "INSTRUCTION: Briefly explain to the user why the swarm paused (1-3 sentences) and list their concrete plain-English options (e.g. reply to retry with a hint, skip a task, raise budget, review proposals, or stop) — you can execute their choice via `troop_steer` / `troop_control`.",
    );
  } else {
    lines.push(
      "INSTRUCTION: Briefly explain to the user why the swarm run failed, highlight the failing task/diagnostic, and suggest clear next steps.",
    );
  }

  return lines.join("\n");
}

function isHumanCheckpointPause(reason: PauseReason | undefined): boolean {
  if (!reason) return false;
  return reason !== "user" && reason !== "recovered";
}

export interface LifecycleCoordinatorHost {
  pi: ExtensionAPI;
  refreshWidget(
    ctx: ExtensionContext | null,
    snapshot: TroopStatusSnapshotLike | null,
  ): void;
  getAutoApplyOverride?(runId: string): boolean | undefined;
}

export class TroopLifecycleCoordinator {
  private readonly host: LifecycleCoordinatorHost;
  private observedRunId: string | null = null;
  private observedRunStatus: RunStatus | null = null;
  private observedPendingProposals = 0;
  private observedTaskStatuses = new Map<string, TaskStatus>();
  private planEmittedRunIds = new Set<string>();
  private finalVerifyEmittedRunIds = new Set<string>();
  private inFlightTerminal = new Map<
    string,
    Promise<TroopLandingState | undefined>
  >();
  private handledTerminal = new Set<string>();
  private handledPauseKey: string | null = null;
  private lastLanding: TroopLandingState | null = null;
  private warmSnapshot: TroopStatusSnapshotLike | null = null;

  constructor(host: LifecycleCoordinatorHost) {
    this.host = host;
  }

  reset(): void {
    this.observedRunId = null;
    this.observedRunStatus = null;
    this.observedPendingProposals = 0;
    this.observedTaskStatuses.clear();
    this.planEmittedRunIds.clear();
    this.finalVerifyEmittedRunIds.clear();
    this.inFlightTerminal.clear();
    this.handledTerminal.clear();
    this.handledPauseKey = null;
    this.lastLanding = null;
    this.warmSnapshot = null;
  }

  clearWarmState(): void {
    this.observedRunId = null;
    this.observedRunStatus = null;
    this.observedPendingProposals = 0;
    this.observedTaskStatuses.clear();
    this.handledPauseKey = null;
    this.lastLanding = null;
    this.warmSnapshot = null;
  }

  beginNewRun(runId: string): void {
    this.planEmittedRunIds.delete(runId);
    this.finalVerifyEmittedRunIds.delete(runId);
    this.handledTerminal.delete(`${runId}:completed`);
    this.handledTerminal.delete(`${runId}:failed`);
    this.handledPauseKey = null;
    if (this.lastLanding?.runId === runId) {
      this.lastLanding = null;
    }
  }

  getWarmSnapshot(): TroopStatusSnapshotLike | null {
    return this.warmSnapshot;
  }

  getLandingState(): TroopLandingState | null {
    return this.lastLanding;
  }

  setLandingState(state: TroopLandingState | null): void {
    this.lastLanding = state;
  }

  /**
   * Synchronize baseline state when attaching to an already-existing or
   * historical run (e.g. on session_start or opening a terminal run for
   * /troop status). Never replays old milestones or auto-apply.
   */
  syncBaseline(
    snapshot: TroopStatusSnapshotLike | null,
    opts?: { markTerminalHandled?: boolean },
  ): void {
    if (!snapshot) {
      this.observedRunId = null;
      this.observedRunStatus = null;
      this.observedPendingProposals = 0;
      this.observedTaskStatuses.clear();
      this.handledPauseKey = null;
      return;
    }

    this.observedRunId = snapshot.run.id;
    this.observedRunStatus = snapshot.run.status;
    this.observedPendingProposals = snapshot.pendingProposalsCount ?? 0;
    this.observedTaskStatuses = new Map(
      snapshot.tasks.map((t) => [t.id, t.status]),
    );

    if (snapshot.run.status !== "aborted") {
      this.warmSnapshot = snapshot;
    }

    if (
      snapshot.run.status === "running" ||
      snapshot.run.status === "verifying_final"
    ) {
      this.planEmittedRunIds.add(snapshot.run.id);
    }
    if (snapshot.run.status === "verifying_final") {
      this.finalVerifyEmittedRunIds.add(snapshot.run.id);
    }
    if (snapshot.run.status === "paused") {
      this.handledPauseKey = `${snapshot.run.id}:${snapshot.run.pauseReason ?? "user"}`;
    } else {
      this.handledPauseKey = null;
    }
    if (
      opts?.markTerminalHandled !== false &&
      (snapshot.run.status === "completed" || snapshot.run.status === "failed")
    ) {
      this.handledTerminal.add(`${snapshot.run.id}:${snapshot.run.status}`);
    }

    // Hydrate persisted landing state from SQLite across /reload or reopened runs
    if (snapshot.run.appliedHeadSha) {
      this.lastLanding = {
        runId: snapshot.run.id,
        status: "applied",
        ...(snapshot.run.targetBranch
          ? { targetBranch: snapshot.run.targetBranch }
          : {}),
        ...(snapshot.run.preApplyHeadSha
          ? { preApplyHeadSha: snapshot.run.preApplyHeadSha }
          : {}),
        appliedHeadSha: snapshot.run.appliedHeadSha,
      };
    } else if (this.lastLanding && this.lastLanding.runId !== snapshot.run.id) {
      this.lastLanding = null;
    }
  }

  /**
   * Emit the plan_started scrollback milestone once when a run is approved and
   * enters running (handles both real controllers and mock controllers that do
   * not emit an onStateChange callback on approveAndFreeze).
   */
  notifyPlanStarted(snapshot: TroopStatusSnapshotLike): void {
    this.warmSnapshot = snapshot;
    if (
      snapshot.run.status === "running" &&
      snapshot.tasks.length > 0 &&
      !this.planEmittedRunIds.has(snapshot.run.id)
    ) {
      this.planEmittedRunIds.add(snapshot.run.id);
      const shownTitles = snapshot.tasks.slice(0, 5).map((t) => t.title);
      const extra =
        snapshot.tasks.length > 5
          ? ` (+${snapshot.tasks.length - 5} more)`
          : "";
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "plan_started",
        title: `Plan started (${snapshot.tasks.length} task${snapshot.tasks.length === 1 ? "" : "s"})`,
        detail: `${shownTitles.join(", ")}${extra}`,
        integratedCount: snapshot.tasks.filter((t) => t.status === "integrated")
          .length,
        totalTasks: snapshot.tasks.length,
      });
    }
    this.observedRunId = snapshot.run.id;
    this.observedRunStatus = snapshot.run.status;
    this.observedPendingProposals = snapshot.pendingProposalsCount ?? 0;
    this.observedTaskStatuses = new Map(
      snapshot.tasks.map((t) => [t.id, t.status]),
    );
  }

  emitUndoMilestone(runId: string, res: UndoIntegrationResultLike): void {
    this.lastLanding = {
      runId,
      status: "undone",
      targetBranch: res.branchName,
      preApplyHeadSha: res.restoredHeadSha,
      appliedHeadSha: res.revertedFromSha,
    };
    const branchPart = res.branchName ? ` on ${res.branchName}` : "";
    const shaPart = res.restoredHeadSha
      ? ` (restored ${shortSha(res.restoredHeadSha)})`
      : "";
    emitTroopMilestone(this.host.pi, {
      runId,
      kind: "run_undone",
      title: `Reverted swarm wave${branchPart}${shaPart}`,
    });
  }

  handleStateChange(
    ctrl: TroopControllerLike | null,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
  ): void {
    this.warmSnapshot = snapshot;
    this.host.refreshWidget(ctx, snapshot);

    const sameRun = this.observedRunId === snapshot.run.id;
    const prevRunStatus = sameRun ? this.observedRunStatus : null;
    const prevPending = sameRun ? this.observedPendingProposals : 0;
    const nextPending = snapshot.pendingProposalsCount ?? 0;
    const prevTaskStatuses = sameRun
      ? new Map(this.observedTaskStatuses)
      : new Map<string, TaskStatus>();

    const counts = countTasks(snapshot);

    // 1. Plan started milestone
    if (
      snapshot.run.status === "running" &&
      snapshot.tasks.length > 0 &&
      !this.planEmittedRunIds.has(snapshot.run.id) &&
      (!sameRun ||
        prevRunStatus === "scouting" ||
        prevRunStatus === "contract_review")
    ) {
      this.planEmittedRunIds.add(snapshot.run.id);
      const shownTitles = snapshot.tasks.slice(0, 5).map((t) => t.title);
      const extra =
        snapshot.tasks.length > 5
          ? ` (+${snapshot.tasks.length - 5} more)`
          : "";
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "plan_started",
        title: `Plan started (${snapshot.tasks.length} task${snapshot.tasks.length === 1 ? "" : "s"})`,
        detail: `${shownTitles.join(", ")}${extra}`,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
    }

    // 2. Per-task transitions -> durable scrollback milestones (NO toast spam!)
    if (sameRun) {
      for (const task of snapshot.tasks) {
        const prevStatus = prevTaskStatuses.get(task.id);
        if (prevStatus === undefined || prevStatus === task.status) {
          continue;
        }
        if (task.status === "integrated") {
          emitTroopMilestone(this.host.pi, {
            runId: snapshot.run.id,
            kind: "task_integrated",
            taskId: task.id,
            title: `Integrated ${task.id} (${counts.integrated}/${counts.total}): ${task.title}`,
            integratedCount: counts.integrated,
            totalTasks: counts.total,
          });
        } else if (task.status === "failed") {
          const cause = extractTaskFailureReason(task, snapshot.tasks);
          emitTroopMilestone(this.host.pi, {
            runId: snapshot.run.id,
            kind: "task_failed",
            taskId: task.id,
            title: `Task ${task.id} failed: ${task.title}`,
            ...(cause ? { detail: cause } : {}),
            integratedCount: counts.integrated,
            totalTasks: counts.total,
          });
        }
      }
    }

    // 3. Pending task proposals
    if (nextPending > prevPending) {
      const msg = `${nextPending} pending task proposal${nextPending === 1 ? "" : "s"} — use /troop proposals to review.`;
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "proposal_pending",
        title: `${nextPending} pending task proposal${nextPending === 1 ? "" : "s"}`,
        detail: "Review in chat or run /troop proposals",
      });
      ctx?.ui.notify(msg, "info");
    }

    // 4. Final verification started
    if (
      snapshot.run.status === "verifying_final" &&
      !this.finalVerifyEmittedRunIds.has(snapshot.run.id)
    ) {
      this.finalVerifyEmittedRunIds.add(snapshot.run.id);
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "final_verify_started",
        title: `Final verification started (${counts.integrated}/${counts.total} tasks integrated)`,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
    }

    // 5. Pause checkpoint transitions
    const pauseKey =
      snapshot.run.status === "paused"
        ? `${snapshot.run.id}:${snapshot.run.pauseReason ?? "user"}`
        : null;
    const isNewPause = pauseKey !== null && pauseKey !== this.handledPauseKey;

    if (snapshot.run.status !== "paused") {
      this.handledPauseKey = null;
    } else if (isNewPause) {
      this.handledPauseKey = pauseKey;
      const pauseSummary = formatPauseReasonMessage(
        snapshot.run.pauseReason,
        snapshot,
      );
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "pause_checkpoint",
        title: `Paused (${snapshot.run.pauseReason ?? "user"})`,
        detail: snapshot.lastDiagnostic?.trim()
          ? `${pauseSummary} — ${snapshot.lastDiagnostic.trim().slice(0, 140)}`
          : pauseSummary,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });

      if (
        snapshot.run.pauseReason === "proposal_review" ||
        snapshot.run.pauseReason === "contract_amendment" ||
        snapshot.run.pauseReason === "setup_required"
      ) {
        ctx?.ui.notify(pauseSummary, "warning");
      }

      if (isHumanCheckpointPause(snapshot.run.pauseReason) && ctrl) {
        void this.emitPauseWakeup(ctrl, snapshot, ctx).catch((err) => {
          ctx?.ui.notify(
            `pi-troop pause wakeup failed: ${formatError(err)}`,
            "warning",
          );
        });
      }
    }

    // Update observed state synchronously before kicking off async terminal handling
    this.observedRunId = snapshot.run.id;
    this.observedRunStatus = snapshot.run.status;
    this.observedPendingProposals = nextPending;
    this.observedTaskStatuses = new Map(
      snapshot.tasks.map((t) => [t.id, t.status]),
    );

    // 6. Terminal handling (completed / failed) — idempotent & in-flight guarded
    if (
      ctrl &&
      (snapshot.run.status === "completed" || snapshot.run.status === "failed")
    ) {
      void this.handleTerminal(ctrl, snapshot, ctx).catch((err) => {
        ctx?.ui.notify(
          `pi-troop completion handling failed: ${formatError(err)}`,
          "warning",
        );
      });
    }
  }

  private async emitPauseWakeup(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
  ): Promise<void> {
    if (!ctx || !ctx.hasUI) return;
    try {
      const summary = await safeGetCompletionSummary(ctrl, snapshot);
      const counts = countTasks(snapshot);
      const details: TroopWakeupDetails = {
        runId: snapshot.run.id,
        goal: snapshot.run.goal,
        status: snapshot.run.status,
        pauseReason: snapshot.run.pauseReason,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
        failedCount: counts.failed,
        summary,
      };
      const content = buildWakeupContent(snapshot, summary);
      emitTroopWakeup(this.host.pi, ctx, content, details);
    } catch (err) {
      ctx.ui.notify(
        `pi-troop pause wakeup failed: ${formatError(err)}`,
        "warning",
      );
    }
  }

  /**
   * Idempotent terminal state handler (`completed` or `failed`).
   * Safe to invoke from BOTH `onStateChange` and `waitUntilSettled` — at most
   * one auto-apply, milestone, and wakeup will ever run per `(runId, status)`.
   */
  handleTerminal(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined> {
    if (
      snapshot.run.status !== "completed" &&
      snapshot.run.status !== "failed"
    ) {
      return Promise.resolve(undefined);
    }

    const terminalKey = `${snapshot.run.id}:${snapshot.run.status}`;
    const existing = this.inFlightTerminal.get(terminalKey);
    if (existing) {
      return existing;
    }
    if (this.handledTerminal.has(terminalKey)) {
      return Promise.resolve(
        this.lastLanding?.runId === snapshot.run.id
          ? this.lastLanding
          : undefined,
      );
    }

    const work = this.runTerminalFlow(ctrl, snapshot, ctx, opts).finally(() => {
      this.inFlightTerminal.delete(terminalKey);
      this.handledTerminal.add(terminalKey);
    });
    this.inFlightTerminal.set(terminalKey, work);
    return work;
  }

  private async runTerminalFlow(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined> {
    try {
      return await this.runTerminalFlowInner(ctrl, snapshot, ctx, opts);
    } catch (err) {
      ctx?.ui.notify(
        `pi-troop completion handling failed: ${formatError(err)}`,
        "warning",
      );
      return undefined;
    }
  }

  private async runTerminalFlowInner(
    ctrl: TroopControllerLike,
    snapshot: TroopStatusSnapshotLike,
    ctx: ExtensionContext | null,
    opts?: { autoApplyOverride?: boolean },
  ): Promise<TroopLandingState | undefined> {
    this.warmSnapshot = snapshot;
    this.host.refreshWidget(ctx, snapshot);
    const counts = countTasks(snapshot);

    if (snapshot.run.status === "failed") {
      const diag = snapshot.lastDiagnostic?.trim();
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "run_failed",
        title: `Run ${snapshot.run.id} failed (${counts.integrated}/${counts.total} integrated)`,
        ...(diag ? { detail: diag.slice(0, 180) } : {}),
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
      ctx?.ui.notify(formatStatusReport(snapshot), "warning");

      if (ctx?.hasUI) {
        const summary = await safeGetCompletionSummary(ctrl, snapshot);
        const details: TroopWakeupDetails = {
          runId: snapshot.run.id,
          goal: snapshot.run.goal,
          status: "failed",
          integratedCount: counts.integrated,
          totalTasks: counts.total,
          failedCount: counts.failed,
          summary,
        };
        emitTroopWakeup(
          this.host.pi,
          ctx,
          buildWakeupContent(snapshot, summary),
          details,
        );
      }
      return undefined;
    }

    // status === "completed"
    const shouldAutoApply =
      opts?.autoApplyOverride ??
      this.host.getAutoApplyOverride?.(snapshot.run.id) ??
      snapshot.run.config.autoApply !== false;

    let landing: TroopLandingState;
    if (shouldAutoApply) {
      const applyRes = await applyAutoWithFallback(ctrl);
      const strategy = resolveAppliedStrategy(applyRes);
      const landedOnBranch =
        applyRes.ok && (strategy === "ff" || strategy === "merge");
      const landedOnFallbackBranch = applyRes.ok && strategy === "branch";

      if (landedOnBranch) {
        let cleaned = false;
        try {
          await ctrl.clean({ deleteBranches: true });
          cleaned = true;
        } catch {
          // Best-effort cleanup after a clean landing.
        }
        if (cleaned) {
          this.host.refreshWidget(ctx, null);
        }

        const preSha = applyRes.preApplyHeadSha ?? snapshot.run.baseCommit;
        const headSha =
          applyRes.appliedHeadSha ??
          applyRes.headSha ??
          snapshot.run.expectedIntegrationSha;
        const targetBranch = applyRes.targetBranch ?? applyRes.branchName;

        landing = {
          runId: snapshot.run.id,
          status: "applied",
          strategyUsed: strategy,
          ...(targetBranch ? { targetBranch } : {}),
          preApplyHeadSha: preSha,
          appliedHeadSha: headSha,
        };

        const baseShort = shortSha(preSha);
        const headShort = shortSha(headSha);
        const branchLabel = targetBranch ? ` on ${targetBranch}` : "";
        emitTroopMilestone(this.host.pi, {
          runId: snapshot.run.id,
          kind: "completed_landed",
          title: `Completed & landed${branchLabel} (${baseShort}..${headShort})`,
          detail: `Strategy: ${strategy} · run /troop undo to revert`,
          integratedCount: counts.integrated,
          totalTasks: counts.total,
        });
        ctx?.ui.notify(
          `Applied swarm changes to your current branch (${baseShort}..${headShort}). Run \`git diff ${baseShort}..HEAD\` to review or /troop undo to revert.`,
          "info",
        );
      } else if (landedOnFallbackBranch) {
        const fallbackBranch =
          applyRes.branchName ?? snapshot.run.integrationBranch;
        landing = {
          runId: snapshot.run.id,
          status: "fallback_branch",
          strategyUsed: "branch",
          branchName: fallbackBranch,
          ...(applyRes.fallbackReason
            ? { fallbackReason: applyRes.fallbackReason }
            : {}),
          ...(applyRes.appliedHeadSha ?? applyRes.headSha
            ? { appliedHeadSha: applyRes.appliedHeadSha ?? applyRes.headSha }
            : {}),
        };

        emitTroopMilestone(this.host.pi, {
          runId: snapshot.run.id,
          kind: "completed_branch",
          title: `Completed — saved on ${fallbackBranch}`,
          detail: applyRes.fallbackReason
            ? `${applyRes.fallbackReason} · run /troop diff or /troop apply`
            : "Run /troop diff or /troop apply when ready",
          integratedCount: counts.integrated,
          totalTasks: counts.total,
        });
        ctx?.ui.notify(
          `Swarm completed; could not auto-apply directly to your current branch${applyRes.fallbackReason ? ` (${applyRes.fallbackReason})` : ""}. Changes were saved on ${fallbackBranch} — run /troop diff or /troop apply when ready.`,
          "warning",
        );
      } else {
        const errText = applyRes.error ?? "fast-forward failed";
        landing = {
          runId: snapshot.run.id,
          status: "failed",
          error: errText,
          branchName: snapshot.run.integrationBranch,
        };
        emitTroopMilestone(this.host.pi, {
          runId: snapshot.run.id,
          kind: "completed_not_applied",
          title: `Completed (${counts.integrated}/${counts.total}) — auto-apply skipped`,
          detail: `${errText} · changes remain on ${snapshot.run.integrationBranch}`,
          integratedCount: counts.integrated,
          totalTasks: counts.total,
        });
        ctx?.ui.notify(
          `Swarm completed, but could not auto-apply to your current branch: ${errText}. Changes remain safe on ${snapshot.run.integrationBranch} — run /troop diff or /troop apply when ready.`,
          "warning",
        );
      }
    } else {
      landing = {
        runId: snapshot.run.id,
        status: "skipped",
        branchName: snapshot.run.integrationBranch,
      };
      emitTroopMilestone(this.host.pi, {
        runId: snapshot.run.id,
        kind: "completed_not_applied",
        title: `Completed (${counts.integrated}/${counts.total}) — ready on ${snapshot.run.integrationBranch}`,
        detail: "Run /troop diff or /troop apply when ready",
        integratedCount: counts.integrated,
        totalTasks: counts.total,
      });
      ctx?.ui.notify(formatStatusReport(snapshot), "info");
    }

    this.lastLanding = landing;

    if (ctx?.hasUI) {
      const summary = await safeGetCompletionSummary(ctrl, snapshot, landing);
      const details: TroopWakeupDetails = {
        runId: snapshot.run.id,
        goal: snapshot.run.goal,
        status: "completed",
        landing,
        integratedCount: counts.integrated,
        totalTasks: counts.total,
        failedCount: counts.failed,
        summary,
      };
      emitTroopWakeup(
        this.host.pi,
        ctx,
        buildWakeupContent(snapshot, summary, landing),
        details,
      );
    }

    return landing;
  }
}
