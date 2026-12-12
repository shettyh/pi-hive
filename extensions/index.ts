import { execFileSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatAuditLogs,
  formatContractReviewSummary,
  formatFooterStatus,
  formatHelpText,
  formatPauseReasonMessage,
  formatProposalsList,
  formatStatusReport,
  formatTaskInspection,
  formatWidgetLines,
  parseTroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import {
  TroopController,
  type ApproveProposalOptions,
  type TroopControllerOptions,
} from "../src/controller.ts";
import {
  TroopLifecycleCoordinator,
  applyAutoWithFallback,
  resolveAppliedStrategy,
} from "../src/extension/completion.ts";
import {
  handleConfigureCommand,
  resolveRunEffectiveOverrides,
} from "../src/extension/configure-ui.ts";
import { registerTroopOrchestratorHooksAndTools } from "../src/extension/orchestrator-tools.ts";
import {
  approveProposalAndNotify,
  rejectProposalAndNotify,
  runContractAmendmentGate,
  runContractReviewGate,
  runProposalsInteractiveLoop,
} from "../src/extension/review-flows.ts";
import { registerTroopScrollbackRenderers } from "../src/extension/scrollback.ts";
import {
  formatError,
  type ApplyIntegrationModeWithAuto,
  type ApplyIntegrationResultLike,
  type ExtensionFlowHooks,
  type PiTroopExtensionDeps,
  type SteerTaskResultLike,
  type TroopControllerLike,
} from "../src/extension/types.ts";
import { buildCleanGitEnv } from "../src/io.ts";
import {
  FleetRunsPublisher,
  PiSubagentsAdapter,
  SUBAGENT_RPC_READY_EVENT,
  registerTroopRuntimeRoles,
  resolveFleetSessionId,
  type RuntimeRolesRegistrationResult,
} from "../src/runner/pi-subagents.ts";
import { listRuns } from "../src/store.ts";
import type { RunnerAdapter, ScoutDraft } from "../src/types.ts";
import { DEFAULT_RUN_CONFIG } from "../src/user-config.ts";
import type { DiffStatAndPatchResult } from "../src/worktree.ts";

export type { PiTroopExtensionDeps, TroopControllerLike };

const WIDGET_KEY = "pi-troop";
const DEFAULT_SESSION_START_RETRY_DELAYS_MS: readonly number[] = [250, 1000];

function isTransientSessionStartRpcError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const code = (err as { code?: unknown }).code;
    if (
      code === "no_active_session" ||
      code === "rpc_unavailable" ||
      code === "not_ready"
    ) {
      return true;
    }
  }
  const msg = formatError(err).toLowerCase();
  return (
    msg.includes("no active extension context for subagent rpc") ||
    msg.includes("no_active_session") ||
    msg.includes("subagent rpc") ||
    (msg.includes("pi-subagents") && msg.includes("not ready"))
  );
}

function defaultResolveRepoRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: buildCleanGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

function createDefaultDeps(): PiTroopExtensionDeps {
  return {
    resolveRepoRoot: defaultResolveRepoRoot,
    registerRoles: (pi) => registerTroopRuntimeRoles(pi),
    createFleetPublisher: (sessionId) => new FleetRunsPublisher(sessionId),
    createRunner: (pi, opts) => new PiSubagentsAdapter(pi, opts),
    startScout: async (goal, opts) => {
      const res = await TroopController.startScout(goal, opts);
      return {
        controller: res.controller as unknown as TroopControllerLike,
        draft: res.draft,
      };
    },
    openActive: async (opts) => {
      const ctrl = await TroopController.openActive(opts);
      return (ctrl as unknown as TroopControllerLike | null) ?? null;
    },
    openLatestRun: async (opts) => {
      const runs = listRuns(opts.repoRoot);
      if (runs.length === 0) return null;
      const ctrl = await TroopController.openRun(runs[0].id, opts);
      return ctrl as unknown as TroopControllerLike;
    },
  };
}

function formatDiffResult(res: DiffStatAndPatchResult): string {
  const parts: string[] = [];
  if (res.stat.trim()) parts.push(res.stat.trim());
  if (res.patch.trim()) parts.push(res.patch.trim());
  if (res.truncated) parts.push("... [diff truncated]");
  return parts.join("\n\n") || "(no diff)";
}

function formatApplyResult(res: ApplyIntegrationResultLike): string {
  if (!res.ok) {
    return (
      res.error ?? `Failed to apply integration branch (mode: ${res.mode}).`
    );
  }
  const strategy = resolveAppliedStrategy(res);
  const details: string[] = [];
  const branch = res.targetBranch ?? res.branchName;
  if (branch) details.push(`branch: ${branch}`);
  const head = res.appliedHeadSha ?? res.headSha;
  if (head) details.push(`head: ${head.slice(0, 8)}`);
  if (res.fallbackReason) details.push(res.fallbackReason);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Applied integration branch via ${strategy}${suffix}.`;
}

function requireContractReviewDraft(
  ctx: ExtensionCommandContext,
  ctrl: TroopControllerLike,
  verb: "review" | "approve",
): ScoutDraft | null {
  const snap = ctrl.getSnapshot();
  if (snap.run.status !== "contract_review") {
    ctx.ui.notify(
      `Cannot ${verb} contracts: run ${snap.run.id} is "${snap.run.status}" (expected "contract_review").`,
      "error",
    );
    return null;
  }
  const draft = ctrl.getDraft?.();
  if (!draft) {
    ctx.ui.notify(
      `Cannot ${verb} contracts: no persisted draft found for run ${snap.run.id}. Run /troop abort to discard this run.`,
      "error",
    );
    return null;
  }
  return draft;
}

export function createPiTroopExtension(
  overrides?: Partial<PiTroopExtensionDeps>,
): (pi: ExtensionAPI) => void {
  const deps: PiTroopExtensionDeps = {
    ...createDefaultDeps(),
    ...overrides,
  };

  return function piTroop(pi: ExtensionAPI): void {
    // Detached pi-subagents children load ambient package extensions; exit immediately.
    if (process.env.PI_SUBAGENT_CHILD === "1") {
      return;
    }

    registerTroopScrollbackRenderers(pi);

    let rolesReg: RuntimeRolesRegistrationResult | null = null;
    let fleetPublisher: FleetRunsPublisher | null = null;
    let runner: (RunnerAdapter & { dispose?: () => void }) | null = null;
    let controller: TroopControllerLike | null = null;
    let activeCtx: ExtensionContext | null = null;
    let unsubscribeRpcReady: (() => void) | null = null;
    let sessionGeneration = 0;
    let pendingStartupReconcile: {
      ctx: ExtensionContext;
      repoRoot: string;
      attempt: number;
      timer: ReturnType<typeof setTimeout> | null;
      inFlight: boolean;
      sessionGen: number;
    } | null = null;
    const runAutoApplyOverrides = new Map<string, boolean>();

    function refreshWidget(
      ctx: ExtensionContext | null,
      snapshot: TroopStatusSnapshotLike | null,
    ): void {
      if (!ctx || !ctx.hasUI) return;
      const lines = formatWidgetLines(snapshot);
      ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined, {
        placement: "aboveEditor",
      });
      ctx.ui.setStatus(WIDGET_KEY, formatFooterStatus(snapshot));
    }

    const lifecycle = new TroopLifecycleCoordinator({
      pi,
      refreshWidget,
      getAutoApplyOverride: (runId) => runAutoApplyOverrides.get(runId),
    });

    function clearPendingStartupReconcile(): void {
      if (pendingStartupReconcile?.timer) {
        clearTimeout(pendingStartupReconcile.timer);
        pendingStartupReconcile.timer = null;
      }
      pendingStartupReconcile = null;
    }

    const flowHooks: ExtensionFlowHooks = {
      refreshWidget: (ctx, snapshot) => refreshWidget(ctx, snapshot),
      syncAndRefresh: (ctx, snapshot) => {
        if (snapshot && snapshot.run.status === "running") {
          lifecycle.notifyPlanStarted(snapshot);
        } else {
          lifecycle.syncBaseline(snapshot, { markTerminalHandled: false });
        }
        refreshWidget(ctx, snapshot);
      },
      clearController: (ctx) => {
        controller = null;
        lifecycle.clearWarmState();
        refreshWidget(ctx, null);
      },
      onRunSettled: async (ctx, ctrl) => {
        const finalSnap = ctrl.getSnapshot();
        if (
          finalSnap.run.status === "completed" ||
          finalSnap.run.status === "failed"
        ) {
          await lifecycle.handleTerminal(ctrl, finalSnap, ctx, {
            autoApplyOverride: runAutoApplyOverrides.get(finalSnap.run.id),
          });
          return;
        }
        refreshWidget(ctx, finalSnap);
        ctx.ui.notify(formatStatusReport(finalSnap), "warning");
      },
    };

    function tryRegisterRoles(): void {
      if (rolesReg?.ok) return;
      try {
        rolesReg?.dispose();
      } catch {
        // Ignore prior failed registration cleanup.
      }
      rolesReg = deps.registerRoles(pi);
    }

    function ensureRpcReadySubscription(): void {
      if (unsubscribeRpcReady) return;
      unsubscribeRpcReady = pi.events.on(SUBAGENT_RPC_READY_EVENT, () => {
        tryRegisterRoles();
        triggerPendingStartupReconcile();
      });
    }

    // Subscribe immediately so pi-troop retries role registration if loaded before pi-subagents.
    ensureRpcReadySubscription();

    function makeControllerCallbacks(): Pick<
      TroopControllerOptions,
      "onStateChange" | "onAlert"
    > {
      return {
        onStateChange: (snapshot) => {
          lifecycle.handleStateChange(controller, snapshot, activeCtx);
        },
        onAlert: (message, level) => {
          activeCtx?.ui.notify(message, level);
        },
      };
    }

    function ensureSessionServices(ctx: ExtensionContext): void {
      ensureRpcReadySubscription();
      tryRegisterRoles();
      if (!fleetPublisher) {
        const sessionId = resolveFleetSessionId(ctx.sessionManager);
        fleetPublisher = deps.createFleetPublisher(sessionId);
      }
      if (!runner) {
        runner = deps.createRunner(pi, {
          isAvailable: () => Boolean(rolesReg?.ok),
          fleetPublisher,
        });
      }
    }

    async function teardownSession(ctx?: ExtensionContext): Promise<void> {
      sessionGeneration++;
      clearPendingStartupReconcile();
      const uiCtx = ctx ?? activeCtx;
      if (controller) {
        try {
          await controller.shutdown();
        } catch {
          // Ignore shutdown cleanup errors.
        }
        controller = null;
      }
      if (runner) {
        try {
          runner.dispose?.();
        } catch {
          // Ignore runner dispose errors.
        }
        runner = null;
      }
      if (rolesReg) {
        try {
          rolesReg.dispose();
        } catch {
          // Ignore role dispose errors.
        }
        rolesReg = null;
      }
      if (fleetPublisher) {
        try {
          fleetPublisher.dispose();
        } catch {
          // Ignore fleet cleanup errors.
        }
        fleetPublisher = null;
      }
      if (uiCtx?.hasUI) {
        uiCtx.ui.setWidget(WIDGET_KEY, undefined);
        uiCtx.ui.setStatus(WIDGET_KEY, undefined);
      }
      runAutoApplyOverrides.clear();
      lifecycle.reset();
      activeCtx = null;
    }

    async function ensureController(
      ctx: ExtensionContext,
      opts?: { allowTerminal?: boolean; silent?: boolean },
    ): Promise<TroopControllerLike | null> {
      if (controller) return controller;
      ensureSessionServices(ctx);
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) {
        if (!opts?.silent) {
          ctx.ui.notify(
            "No active pi-troop run (not inside a Git repository).",
            "warning",
          );
        }
        return null;
      }
      const openOpts: TroopControllerOptions = {
        repoRoot,
        cwd: ctx.cwd,
        runner,
        ...makeControllerCallbacks(),
      };
      let opened = await deps.openActive(openOpts);
      if (!opened && opts?.allowTerminal) {
        opened = await deps.openLatestRun(openOpts);
      }
      if (!opened) {
        if (!opts?.silent) {
          ctx.ui.notify(
            opts?.allowTerminal
              ? 'No pi-troop runs found in this repository. Start one with /troop "<goal>".'
              : 'No active pi-troop run. Start one with /troop "<goal>".',
            "warning",
          );
        }
        return null;
      }
      clearPendingStartupReconcile();
      controller = opened;
      const snap = controller.getSnapshot();
      lifecycle.syncBaseline(snap);
      if (snap.run.status !== "aborted" && snap.run.status !== "failed") {
        refreshWidget(ctx, snap);
      }
      return controller;
    }

    function triggerPendingStartupReconcile(): void {
      const pending = pendingStartupReconcile;
      if (!pending || pending.inFlight) return;
      if (
        pending.sessionGen !== sessionGeneration ||
        activeCtx !== pending.ctx ||
        controller !== null
      ) {
        clearPendingStartupReconcile();
        return;
      }
      if (pending.timer) {
        clearTimeout(pending.timer);
        pending.timer = null;
      }
      pending.inFlight = true;
      void reconcileActiveRunOnStart(
        pending.ctx,
        pending.repoRoot,
        pending.attempt,
        pending.sessionGen,
      );
    }

    async function reconcileActiveRunOnStart(
      ctx: ExtensionContext,
      repoRoot: string,
      attempt: number,
      sessionGen: number,
    ): Promise<void> {
      const isStale = () =>
        sessionGen !== sessionGeneration ||
        activeCtx !== ctx ||
        controller !== null;

      if (isStale() || !runner) {
        clearPendingStartupReconcile();
        return;
      }

      if (attempt > 0) {
        tryRegisterRoles();
      }

      try {
        const opened = await deps.openActive({
          repoRoot,
          cwd: ctx.cwd,
          runner,
          ...makeControllerCallbacks(),
        });
        if (isStale()) {
          if (opened) {
            await opened.shutdown().catch(() => {});
          }
          clearPendingStartupReconcile();
          return;
        }
        clearPendingStartupReconcile();
        if (opened) {
          controller = opened;
          const snap = opened.getSnapshot();
          lifecycle.syncBaseline(snap);
          refreshWidget(ctx, snap);
          if (
            snap.run.status === "paused" &&
            snap.run.pauseReason === "recovered"
          ) {
            ctx.ui.notify(
              `Recovered pi-troop run ${snap.run.id} (paused). Run /troop status or /troop resume.`,
              "info",
            );
          } else if (
            snap.run.status === "paused" &&
            (snap.run.pauseReason === "proposal_review" ||
              snap.run.pauseReason === "contract_amendment" ||
              snap.run.pauseReason === "setup_required")
          ) {
            ctx.ui.notify(
              formatPauseReasonMessage(snap.run.pauseReason, snap),
              "warning",
            );
          }
        }
      } catch (err) {
        if (isStale()) {
          clearPendingStartupReconcile();
          return;
        }
        const retryDelays =
          deps.sessionStartRetryDelaysMs ??
          DEFAULT_SESSION_START_RETRY_DELAYS_MS;
        if (
          isTransientSessionStartRpcError(err) &&
          attempt < retryDelays.length
        ) {
          const delayMs = retryDelays[attempt]!;
          const nextAttempt = attempt + 1;
          clearPendingStartupReconcile();
          const timer = setTimeout(() => {
            triggerPendingStartupReconcile();
          }, delayMs);
          timer.unref?.();
          pendingStartupReconcile = {
            ctx,
            repoRoot,
            attempt: nextAttempt,
            timer,
            inFlight: false,
            sessionGen,
          };
          return;
        }
        clearPendingStartupReconcile();
        ctx.ui.notify(
          `pi-troop failed to reconcile active run: ${formatError(err)}`,
          "error",
        );
      }
    }

    async function executeUndo(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
    ): Promise<void> {
      const snap = ctrl.getSnapshot();
      if (typeof ctrl.undo !== "function") {
        ctx.ui.notify(
          "Undo is not supported by this controller instance.",
          "error",
        );
        return;
      }
      const res = await ctrl.undo();
      if (!res.ok) {
        const manual = res.manualCommand
          ? `\nManual command: ${res.manualCommand}`
          : "";
        ctx.ui.notify(
          `Could not undo run ${snap.run.id}: ${res.error ?? "preconditions not met"}.${manual}`,
          "warning",
        );
        return;
      }
      lifecycle.emitUndoMilestone(snap.run.id, res);
      refreshWidget(ctx, null);
      const fromShort = res.revertedFromSha?.slice(0, 8) ?? "unknown";
      const toShort = res.restoredHeadSha?.slice(0, 8) ?? "unknown";
      ctx.ui.notify(
        `Reverted swarm wave ${snap.run.id}${res.branchName ? ` on ${res.branchName}` : ""} (${fromShort} -> ${toShort}).`,
        "info",
      );
    }

    async function executeStop(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
      force: boolean,
    ): Promise<void> {
      const snap = ctrl.getSnapshot();
      const isTerminal =
        snap.run.status === "completed" ||
        snap.run.status === "failed" ||
        snap.run.status === "aborted";
      if (!isTerminal) {
        await ctrl.abort();
      }
      if (force) {
        try {
          await ctrl.clean({ deleteBranches: true });
        } catch {
          // Best-effort forced cleanup.
        }
      }
      controller = null;
      lifecycle.clearWarmState();
      refreshWidget(ctx, null);
      ctx.ui.notify(
        `Stopped pi-troop run ${snap.run.id}${force ? " (cleaned worktrees & branches)" : ""}.`,
        "warning",
      );
    }

    async function executeApply(
      ctx: ExtensionContext,
      ctrl: TroopControllerLike,
      requestedMode?: ApplyIntegrationModeWithAuto,
      requestedBranchName?: string,
    ): Promise<void> {
      let mode = requestedMode;
      let branchName = requestedBranchName;
      if (!mode) {
        if (ctx.hasUI) {
          const selected = await ctx.ui.select("Apply integration branch", [
            "auto",
            "ff",
            "merge",
            "cherry-pick",
            "branch",
          ]);
          if (!selected) return;
          mode = selected as ApplyIntegrationModeWithAuto;
        } else {
          mode = "ff";
        }
      }
      if (mode === "branch" && !branchName && ctx.hasUI) {
        const entered = await ctx.ui.input(
          "Target branch name",
          "review/troop-result",
        );
        if (!entered || !entered.trim()) return;
        branchName = entered.trim();
      }

      const snap = ctrl.getSnapshot();
      const res =
        mode === "auto"
          ? await applyAutoWithFallback(ctrl)
          : await ctrl.apply(mode, branchName);

      if (res.ok) {
        const strategy = resolveAppliedStrategy(res);
        if (strategy === "ff" || strategy === "merge") {
          lifecycle.setLandingState({
            runId: snap.run.id,
            status: "applied",
            strategyUsed: strategy,
            targetBranch: res.targetBranch ?? res.branchName,
            preApplyHeadSha: res.preApplyHeadSha ?? snap.run.baseCommit,
            appliedHeadSha:
              res.appliedHeadSha ??
              res.headSha ??
              snap.run.expectedIntegrationSha,
          });
        } else if (strategy === "branch") {
          lifecycle.setLandingState({
            runId: snap.run.id,
            status: "fallback_branch",
            strategyUsed: "branch",
            branchName: res.branchName ?? branchName ?? snap.run.integrationBranch,
            fallbackReason: res.fallbackReason,
            appliedHeadSha: res.appliedHeadSha ?? res.headSha,
          });
        }
      }

      ctx.ui.notify(formatApplyResult(res), res.ok ? "info" : "error");
    }

    async function startFollowupRun(
      ctx: ExtensionContext,
      message: string,
    ): Promise<{ runId: string; status: string; taskCount: number }> {
      activeCtx = ctx;
      ensureSessionServices(ctx);
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot) {
        throw new Error(
          "pi-troop requires a Git repository (could not resolve repo root from cwd).",
        );
      }
      if (!rolesReg?.ok || !runner) {
        throw new Error(
          rolesReg?.error?.message ??
            "pi-subagents runtime roles unavailable",
        );
      }

      const prevWarm = lifecycle.getWarmSnapshot();
      if (controller) {
        const prevStatus = controller.getSnapshot().run.status;
        if (
          prevStatus !== "completed" &&
          prevStatus !== "failed" &&
          prevStatus !== "aborted"
        ) {
          throw new Error(
            `Cannot start a follow-up swarm while run ${controller.getSnapshot().run.id} is "${prevStatus}". Steer the active run or stop it first.`,
          );
        }
        await controller.shutdown();
        controller = null;
      }

      // Enforce two-tier untrusted project shell command trust checks.
      const mergedConfig = await resolveRunEffectiveOverrides(
        ctx,
        repoRoot,
        {},
        deps.userConfigOpts,
      );

      const goal =
        prevWarm && prevWarm.run.goal
          ? `Follow-up to "${prevWarm.run.goal}": ${message}`
          : message;

      const { controller: startedCtrl, draft } = await deps.startScout(goal, {
        repoRoot,
        cwd: ctx.cwd,
        runner,
        config: mergedConfig,
        ...makeControllerCallbacks(),
      });
      clearPendingStartupReconcile();
      controller = startedCtrl;
      const initialSnap = startedCtrl.getSnapshot();
      lifecycle.beginNewRun(initialSnap.run.id);
      runAutoApplyOverrides.set(
        initialSnap.run.id,
        mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
      );
      lifecycle.syncBaseline(initialSnap);

      await startedCtrl.approveAndFreeze(draft);
      const startedSnap = startedCtrl.getSnapshot();
      lifecycle.notifyPlanStarted(startedSnap);
      refreshWidget(ctx, startedSnap);
      return {
        runId: startedSnap.run.id,
        status: startedSnap.run.status,
        taskCount: startedSnap.tasks.length,
      };
    }

    registerTroopOrchestratorHooksAndTools(pi, {
      getActiveOrWarmSnapshot: () => {
        if (controller) {
          return controller.getSnapshot();
        }
        return lifecycle.getWarmSnapshot();
      },
      getLandingState: () => lifecycle.getLandingState(),
      recordLandingState: (state) => lifecycle.setLandingState(state),
      getController: (ctx, opts) => {
        activeCtx = ctx;
        return ensureController(ctx, { ...opts, silent: true });
      },
      refreshWidget: (ctx, snapshot) => refreshWidget(ctx, snapshot),
      syncAndRefresh: (ctx, snapshot) => {
        if (snapshot && snapshot.run.status === "running") {
          lifecycle.notifyPlanStarted(snapshot);
        } else {
          lifecycle.syncBaseline(snapshot, { markTerminalHandled: false });
        }
        refreshWidget(ctx, snapshot);
      },
      clearController: (ctx) => {
        controller = null;
        lifecycle.clearWarmState();
        refreshWidget(ctx, null);
      },
      startFollowupRun,
      emitUndoMilestone: (runId, res) =>
        lifecycle.emitUndoMilestone(runId, res),
    });

    async function runBareTroopHub(ctx: ExtensionCommandContext): Promise<void> {
      if (!ctx.hasUI) {
        ctx.ui.notify(formatHelpText(), "info");
        return;
      }
      const ctrl = await ensureController(ctx, {
        allowTerminal: true,
        silent: true,
      });
      if (!ctrl) {
        ctx.ui.notify(formatHelpText(), "info");
        return;
      }

      const snap = ctrl.getSnapshot();
      const landing = lifecycle.getLandingState();
      const options: string[] = ["Status", "Diff"];
      if (snap.run.status === "paused") {
        options.push("Resume");
      } else if (
        snap.run.status === "running" ||
        snap.run.status === "verifying_final"
      ) {
        options.push("Pause");
      }
      if (snap.run.status === "completed") {
        const isApplied =
          (landing?.runId === snap.run.id && landing.status === "applied") ||
          Boolean(snap.run.appliedHeadSha);
        if (isApplied) {
          options.push("Undo");
        } else {
          options.push("Apply");
        }
      }
      if (snap.run.status !== "aborted") {
        options.push("Stop");
      }
      options.push("Configure", "Help");

      const choice = await ctx.ui.select(
        `pi-troop [${snap.run.id}: ${snap.run.status}]`,
        options,
      );
      if (!choice) return;

      switch (choice) {
        case "Status":
          refreshWidget(ctx, snap);
          ctx.ui.notify(formatStatusReport(snap), "info");
          return;
        case "Diff": {
          const diffOut = await ctrl.diff();
          ctx.ui.notify(formatDiffResult(diffOut), "info");
          return;
        }
        case "Pause":
          await ctrl.pause({ stopActive: false, reason: "user" });
          refreshWidget(ctx, ctrl.getSnapshot());
          ctx.ui.notify(
            `Pausing run ${snap.run.id} (draining active workers).`,
            "info",
          );
          return;
        case "Resume":
          await ctrl.resume({});
          refreshWidget(ctx, ctrl.getSnapshot());
          ctx.ui.notify(`Resumed run ${snap.run.id}.`, "info");
          return;
        case "Apply":
          await executeApply(ctx, ctrl, "auto");
          return;
        case "Undo":
          await executeUndo(ctx, ctrl);
          return;
        case "Stop":
          await executeStop(ctx, ctrl, false);
          return;
        case "Configure":
          await handleConfigureCommand(
            ctx,
            { kind: "configure", action: "wizard" },
            deps.resolveRepoRoot(ctx.cwd),
            deps.userConfigOpts,
          );
          return;
        case "Help":
          ctx.ui.notify(formatHelpText(), "info");
          return;
      }
    }

    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
      if (activeCtx !== null) {
        await teardownSession(activeCtx);
      }
      sessionGeneration++;
      const currentGen = sessionGeneration;
      activeCtx = ctx;
      ensureSessionServices(ctx);

      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) return;

      await reconcileActiveRunOnStart(ctx, repoRoot, 0, currentGen);
    });

    pi.on("session_shutdown", async (_event, ctx: ExtensionContext) => {
      if (unsubscribeRpcReady) {
        try {
          unsubscribeRpcReady();
        } catch {
          // Ignore unsubscribe errors.
        }
        unsubscribeRpcReady = null;
      }
      await teardownSession(ctx);
    });

    pi.registerCommand("troop", {
      description: "Orchestrate and inspect pi-troop contract-first swarms",
      getArgumentCompletions(argumentPrefix: string) {
        if (/\s/.test(argumentPrefix.trimStart())) {
          return null;
        }
        const prefix = argumentPrefix.trim().toLowerCase();
        return TROOP_SUBCOMMAND_SPECS.filter((spec) =>
          spec.name.startsWith(prefix),
        ).map((spec) => ({
          value: spec.name,
          label: spec.name,
          description: spec.description,
        }));
      },
      async handler(args: string, ctx: ExtensionCommandContext) {
        activeCtx = ctx;
        const trimmedArgs = args.trim();
        if (trimmedArgs.length === 0) {
          try {
            await runBareTroopHub(ctx);
          } catch (err) {
            ctx.ui.notify(`pi-troop error: ${formatError(err)}`, "error");
          }
          return;
        }

        const cmd = parseTroopCommand(trimmedArgs);

        if (cmd.kind === "error") {
          ctx.ui.notify(cmd.message, "error");
          return;
        }

        if (cmd.kind === "help") {
          ctx.ui.notify(formatHelpText({ all: cmd.all }), "info");
          return;
        }

        if (cmd.kind === "configure") {
          try {
            await handleConfigureCommand(
              ctx,
              cmd,
              deps.resolveRepoRoot(ctx.cwd),
              deps.userConfigOpts,
            );
          } catch (err) {
            ctx.ui.notify(
              `pi-troop configure error: ${formatError(err)}`,
              "error",
            );
          }
          return;
        }

        ensureSessionServices(ctx);

        try {
          if (cmd.kind === "plan" || cmd.kind === "run") {
            const repoRoot = deps.resolveRepoRoot(ctx.cwd);
            if (!repoRoot) {
              ctx.ui.notify(
                "pi-troop requires a Git repository (could not resolve repo root from cwd).",
                "error",
              );
              return;
            }
            if (!rolesReg?.ok || !runner) {
              ctx.ui.notify(
                `pi-troop cannot start: ${rolesReg?.error?.message ?? "pi-subagents runtime roles unavailable"}`,
                "error",
              );
              return;
            }

            if (controller) {
              const prevStatus = controller.getSnapshot().run.status;
              if (
                prevStatus === "completed" ||
                prevStatus === "failed" ||
                prevStatus === "aborted"
              ) {
                await controller.shutdown();
                controller = null;
              }
            }

            const mergedConfig = await resolveRunEffectiveOverrides(
              ctx,
              repoRoot,
              cmd.configOverrides,
              deps.userConfigOpts,
            );

            ctx.ui.notify("Scouting repository...", "info");
            const { controller: startedCtrl, draft } = await deps.startScout(
              cmd.goal,
              {
                repoRoot,
                cwd: ctx.cwd,
                runner,
                config: mergedConfig,
                ...makeControllerCallbacks(),
              },
            );
            clearPendingStartupReconcile();
            controller = startedCtrl;
            const startedSnap = startedCtrl.getSnapshot();
            lifecycle.beginNewRun(startedSnap.run.id);
            runAutoApplyOverrides.set(
              startedSnap.run.id,
              mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
            );
            flowHooks.syncAndRefresh(ctx, startedSnap);

            await runContractReviewGate(
              ctx,
              startedCtrl,
              draft,
              {
                mode: cmd.kind,
                yes: cmd.kind === "run" ? cmd.yes : false,
                autoApply:
                  mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
              },
              flowHooks,
            );
            return;
          }

          const allowTerminal =
            cmd.kind === "status" ||
            cmd.kind === "inspect" ||
            cmd.kind === "logs" ||
            cmd.kind === "diff" ||
            cmd.kind === "apply" ||
            cmd.kind === "undo" ||
            cmd.kind === "stop" ||
            cmd.kind === "clean";
          const ctrl = await ensureController(ctx, { allowTerminal });
          if (!ctrl) return;

          switch (cmd.kind) {
            case "review": {
              const draft = requireContractReviewDraft(ctx, ctrl, "review");
              if (!draft) break;
              await runContractReviewGate(
                ctx,
                ctrl,
                draft,
                {
                  mode: "plan",
                  yes: false,
                  autoApply: ctrl.getSnapshot().run.config.autoApply,
                },
                flowHooks,
              );
              break;
            }

            case "approve": {
              const draft = requireContractReviewDraft(ctx, ctrl, "approve");
              if (!draft) break;
              try {
                await ctrl.approveAndFreeze(draft);
              } catch (err) {
                refreshWidget(ctx, ctrl.getSnapshot());
                ctx.ui.notify(
                  `Contract freeze failed: ${formatError(err)}. Run /troop review to inspect/edit the draft, or /troop abort.`,
                  "error",
                );
                break;
              }
              const nextSnap = ctrl.getSnapshot();
              flowHooks.syncAndRefresh(ctx, nextSnap);
              ctx.ui.notify(
                `Swarm ${nextSnap.run.id} approved and running. Milestones will stream into chat and changes will auto-apply on completion.`,
                "info",
              );
              break;
            }

            case "status": {
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(formatStatusReport(snap), "info");
              break;
            }

            case "inspect": {
              const inspection = ctrl.inspectTask(cmd.taskId);
              ctx.ui.notify(formatTaskInspection(inspection), "info");
              break;
            }

            case "logs": {
              const snap = ctrl.getSnapshot();
              const events = ctrl.getRecentAuditEvents(cmd.limit);
              ctx.ui.notify(
                formatAuditLogs(events, { runId: snap.run.id, limit: cmd.limit }),
                "info",
              );
              break;
            }

            case "diff": {
              const diffOut = await ctrl.diff(cmd.taskId);
              ctx.ui.notify(formatDiffResult(diffOut), "info");
              break;
            }

            case "apply": {
              await executeApply(ctx, ctrl, cmd.mode, cmd.branchName);
              break;
            }

            case "undo": {
              await executeUndo(ctx, ctrl);
              break;
            }

            case "stop": {
              await executeStop(ctx, ctrl, cmd.force);
              break;
            }

            case "pause": {
              await ctrl.pause({ stopActive: cmd.stopActive, reason: "user" });
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(
                cmd.stopActive
                  ? `Paused run ${snap.run.id} (active workers stopped).`
                  : `Pausing run ${snap.run.id} (draining active workers).`,
                "info",
              );
              break;
            }

            case "resume": {
              await ctrl.resume({
                maxBudgetUsd: cmd.maxBudgetUsd,
                maxTotalSpawns: cmd.maxTotalSpawns,
                ...(cmd.worktreeSetupCommand !== undefined
                  ? { worktreeSetupCommand: cmd.worktreeSetupCommand }
                  : {}),
              });
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(`Resumed run ${snap.run.id}.`, "info");
              break;
            }

            case "retry": {
              await ctrl.retryTask(cmd.taskId);
              refreshWidget(ctx, ctrl.getSnapshot());
              ctx.ui.notify(
                `Task ${cmd.taskId} reset and queued for retry.`,
                "info",
              );
              break;
            }

            case "skip": {
              await ctrl.skipTask(cmd.taskId, {
                unblockDependents: cmd.unblockDependents,
              });
              refreshWidget(ctx, ctrl.getSnapshot());
              ctx.ui.notify(
                `Skipped task ${cmd.taskId}${cmd.unblockDependents ? " (dependents unblocked)" : ""}.`,
                "info",
              );
              break;
            }

            case "add-task": {
              const created = await ctrl.addTask({
                id: cmd.id,
                beforeTaskId: cmd.beforeTaskId,
                title: cmd.title,
                description: cmd.description,
                ownedPaths: cmd.ownedPaths,
                dependsOn: cmd.dependsOn,
                acceptanceCriteria: cmd.acceptanceCriteria,
              });
              refreshWidget(ctx, ctrl.getSnapshot());
              ctx.ui.notify(
                `Added task ${created.id} (${created.status}): ${created.title}`,
                "info",
              );
              break;
            }

            case "diagnose": {
              ctx.ui.notify("Running read-only scout diagnosis...", "info");
              const draft = await ctrl.diagnose();
              ctx.ui.notify(formatContractReviewSummary(draft), "info");
              if (ctx.hasUI) {
                const ok = await ctx.ui.confirm(
                  "Apply remediation tasks?",
                  `Add ${draft.tasks.length} remediation task(s) from diagnosis?`,
                );
                if (ok) {
                  const added = await ctrl.applyDiagnosis(draft);
                  refreshWidget(ctx, ctrl.getSnapshot());
                  ctx.ui.notify(
                    `Added ${added.length} remediation task(s). Run /troop resume to execute.`,
                    "info",
                  );
                }
              } else {
                ctx.ui.notify(
                  "Diagnosis drafted. Apply interactively or inject tasks via /troop add-task, then /troop resume.",
                  "info",
                );
              }
              break;
            }

            case "proposals": {
              if (cmd.action === "list") {
                const diagnostics = ctrl.listProposals();
                ctx.ui.notify(formatProposalsList(diagnostics), "info");
                if (
                  ctx.hasUI &&
                  diagnostics.some((d) => d.proposal.status === "pending")
                ) {
                  await runProposalsInteractiveLoop(ctx, ctrl, flowHooks);
                }
                break;
              }

              if (cmd.action === "approve") {
                const approveOpts: ApproveProposalOptions = {};
                if (cmd.dependsOn !== undefined) {
                  approveOpts.dependsOn = cmd.dependsOn;
                }
                if (cmd.blocks !== undefined) {
                  approveOpts.blocks = cmd.blocks;
                }
                if (cmd.ownedPaths !== undefined) {
                  approveOpts.ownedPaths = cmd.ownedPaths;
                }
                await approveProposalAndNotify(
                  ctx,
                  ctrl,
                  cmd.proposalId,
                  approveOpts,
                  flowHooks,
                );
                break;
              }

              await rejectProposalAndNotify(
                ctx,
                ctrl,
                cmd.proposalId,
                cmd.reason,
                flowHooks,
              );
              break;
            }

            case "amend": {
              await runContractAmendmentGate(ctx, ctrl, cmd, flowHooks);
              break;
            }

            case "steer": {
              const steerRes = (await ctrl.steerTask(
                cmd.taskId,
                cmd.message,
              )) as SteerTaskResultLike | void;
              flowHooks.syncAndRefresh(ctx, ctrl.getSnapshot());
              const mode = steerRes?.mode ?? "live";
              const msg =
                mode === "retry_with_note"
                  ? `Scheduled retry with steering note for task ${cmd.taskId}.`
                  : mode === "queued_note"
                    ? `Queued steering note for task ${cmd.taskId}.`
                    : `Sent live steer message to running task ${cmd.taskId}.`;
              ctx.ui.notify(msg, "info");
              break;
            }

            case "fail": {
              await ctrl.failRun(cmd.reason);
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(
                `Marked run ${snap.run.id} as failed${cmd.reason ? `: ${cmd.reason}` : "."}`,
                "warning",
              );
              break;
            }

            case "abort": {
              if (ctx.hasUI) {
                const ok = await ctx.ui.confirm(
                  "Abort swarm run?",
                  `Abort pi-troop run ${ctrl.getSnapshot().run.id}?`,
                );
                if (!ok) return;
              }
              await ctrl.abort();
              flowHooks.clearController(ctx);
              ctx.ui.notify("Swarm run aborted.", "warning");
              break;
            }

            case "clean": {
              await ctrl.clean({ deleteBranches: cmd.deleteBranches });
              flowHooks.clearController(ctx);
              ctx.ui.notify(
                `Cleaned up run worktrees${cmd.deleteBranches ? " and branches" : ""}.`,
                "info",
              );
              break;
            }
          }
        } catch (err) {
          ctx.ui.notify(`pi-troop error: ${formatError(err)}`, "error");
        }
      },
    });
  };
}

export default function piTroop(pi: ExtensionAPI): void {
  createPiTroopExtension()(pi);
}
