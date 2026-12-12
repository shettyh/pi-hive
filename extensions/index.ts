import { execFileSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatAmendmentApplied,
  formatAmendmentDraft,
  formatContractReviewSummary,
  formatEffectiveConfig,
  formatHelpText,
  formatPauseReasonMessage,
  formatProposalsList,
  formatStatusReport,
  formatUntrustedProjectCommandsDetails,
  formatWidgetLines,
  parseAmendmentFromEditor,
  parseContractReviewFromEditor,
  parseTroopCommand,
  serializeAmendmentForEditor,
  serializeContractReviewForEditor,
  type TroopCommand,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import {
  TroopController,
  type AddTaskInput,
  type ApplyAmendmentOptions,
  type ApproveProposalOptions,
  type TroopControllerOptions,
  type TroopStatusSnapshot,
} from "../src/controller.ts";
import { computeUnifiedDiff } from "../src/diff-util.ts";
import { listRuns } from "../src/store.ts";
import {
  DEFAULT_RUN_CONFIG,
  VALID_THINKING_LEVELS,
  getPersistedConfigValue,
  loadEffectiveConfig,
  loadGlobalConfig,
  loadProjectConfig,
  mergeConfigOverrides,
  resolveGlobalConfigPath,
  resolveProjectConfigPath,
  saveGlobalConfig,
  saveProjectConfig,
  setPersistedConfigKey,
  trustProjectCommands,
  unsetPersistedConfigKey,
  validatePersistedConfig,
  type ConfigurableKey,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../src/user-config.ts";
import {
  FleetRunsPublisher,
  PiSubagentsAdapter,
  SUBAGENT_RPC_READY_EVENT,
  registerTroopRuntimeRoles,
  resolveFleetSessionId,
  type PiLike,
  type RuntimeRolesRegistrationResult,
} from "../src/runner/pi-subagents.ts";
import type {
  ApplyAmendmentResult,
  ContractAmendmentDraft,
  PauseReason,
  ProposalSpliceDiagnostics,
  ProposalStatus,
  ProposedTask,
  RunConfig,
  RunnerAdapter,
  ScoutDraft,
  SwarmRun,
  TaskNode,
} from "../src/types.ts";
import type {
  ApplyIntegrationMode,
  ApplyIntegrationResult,
  DiffStatAndPatchResult,
} from "../src/worktree.ts";

export interface TroopControllerLike {
  getDraft?(): ScoutDraft | undefined;
  rescout(feedback: string): Promise<ScoutDraft>;
  approveAndFreeze(
    draft: ScoutDraft,
    overrides?: Partial<RunConfig>,
  ): Promise<SwarmRun>;
  waitUntilSettled(): Promise<SwarmRun>;
  pause(opts?: { stopActive?: boolean; reason?: PauseReason }): Promise<unknown>;
  resume(opts?: {
    maxBudgetUsd?: number;
    maxTotalSpawns?: number;
  }): Promise<unknown>;
  retryTask(taskId: string): Promise<unknown>;
  skipTask(
    taskId: string,
    opts?: { unblockDependents?: boolean },
  ): Promise<unknown>;
  addTask(input: AddTaskInput): Promise<TaskNode>;
  diagnose(): Promise<ScoutDraft>;
  applyDiagnosis(
    draft: ScoutDraft,
    opts?: { beforeTaskId?: string },
  ): Promise<TaskNode[]>;
  listProposals(status?: ProposalStatus): ProposalSpliceDiagnostics[];
  approveProposal(
    proposalId: string,
    opts?: ApproveProposalOptions,
  ): Promise<{ proposal: ProposedTask; task: TaskNode }>;
  rejectProposal(proposalId: string, reason?: string): Promise<ProposedTask>;
  listStaleTasksForAmendment(): TaskNode[];
  draftAmendment(feedback?: string): Promise<ContractAmendmentDraft>;
  applyAmendment(
    draft: ContractAmendmentDraft,
    opts?: ApplyAmendmentOptions,
  ): Promise<ApplyAmendmentResult>;
  steerTask(taskId: string, message: string): Promise<void>;
  diff(taskId?: string): Promise<DiffStatAndPatchResult>;
  apply(
    mode: ApplyIntegrationMode,
    branchName?: string,
  ): Promise<ApplyIntegrationResult>;
  failRun(reason?: string): Promise<unknown>;
  abort(): Promise<unknown>;
  clean(opts?: { deleteBranches?: boolean }): Promise<void>;
  getSnapshot(): TroopStatusSnapshot;
  getLastDiagnostic(): string | undefined;
  shutdown(): Promise<void>;
}

export interface PiTroopExtensionDeps {
  resolveRepoRoot(cwd: string): string | null;
  registerRoles(pi: PiLike): RuntimeRolesRegistrationResult;
  createFleetPublisher(sessionId: string): FleetRunsPublisher;
  createRunner(
    pi: PiLike,
    opts: {
      isAvailable: () => boolean;
      fleetPublisher: FleetRunsPublisher;
    },
  ): RunnerAdapter & { dispose?: () => void };
  startScout(
    goal: string,
    opts: TroopControllerOptions & { config?: Partial<RunConfig> },
  ): Promise<{ controller: TroopControllerLike; draft: ScoutDraft }>;
  openActive(
    opts: TroopControllerOptions,
  ): Promise<TroopControllerLike | null>;
  openLatestRun(
    opts: TroopControllerOptions,
  ): Promise<TroopControllerLike | null>;
  userConfigOpts?: UserConfigOptions;
  sessionStartRetryDelaysMs?: readonly number[];
}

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

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

function defaultResolveRepoRoot(cwd: string): string | null {
  try {
    const out = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      env: cleanGitEnv(),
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
    startScout: (goal, opts) => TroopController.startScout(goal, opts),
    openActive: (opts) => TroopController.openActive(opts),
    openLatestRun: async (opts) => {
      const runs = listRuns(opts.repoRoot);
      if (runs.length === 0) return null;
      return TroopController.openRun(runs[0].id, opts);
    },
  };
}

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function formatDiffResult(res: DiffStatAndPatchResult): string {
  const parts: string[] = [];
  if (res.stat.trim()) parts.push(res.stat.trim());
  if (res.patch.trim()) parts.push(res.patch.trim());
  if (res.truncated) parts.push("... [diff truncated]");
  return parts.join("\n\n") || "(no diff)";
}

function formatApplyResult(res: ApplyIntegrationResult): string {
  if (!res.ok) {
    return res.error ?? `Failed to apply integration branch (mode: ${res.mode}).`;
  }
  const details: string[] = [];
  if (res.branchName) details.push(`branch: ${res.branchName}`);
  if (res.headSha) details.push(`head: ${res.headSha.slice(0, 8)}`);
  const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
  return `Applied integration branch via ${res.mode}${suffix}.`;
}

function parseCsvList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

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

function getAvailableModelIds(ctx: ExtensionCommandContext): string[] {
  try {
    const registry = (
      ctx as unknown as {
        modelRegistry?: { getAvailable?: () => unknown };
      }
    ).modelRegistry;
    const avail = registry?.getAvailable?.();
    if (!Array.isArray(avail)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of avail) {
      let id: string | undefined;
      if (typeof item === "string") {
        id = item.trim();
      } else if (item && typeof item === "object") {
        const rec = item as { provider?: unknown; id?: unknown };
        if (typeof rec.id === "string" && rec.id.trim().length > 0) {
          id =
            typeof rec.provider === "string" && rec.provider.trim().length > 0
              ? `${rec.provider.trim()}/${rec.id.trim()}`
              : rec.id.trim();
        }
      }
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function formatScopeValueSummary(
  cfg: PersistedTroopConfig,
  key: ConfigurableKey,
): string {
  const val = getPersistedConfigValue(cfg, key);
  if (val === undefined) return "unset";
  if (Array.isArray(val)) {
    return val.length > 0 ? val.join(", ") : "(empty)";
  }
  return String(val);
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
    let lastObservedRunId: string | null = null;
    let lastObservedPendingProposals = 0;
    let lastObservedPauseKey: string | null = null;

    function clearPendingStartupReconcile(): void {
      if (pendingStartupReconcile?.timer) {
        clearTimeout(pendingStartupReconcile.timer);
        pendingStartupReconcile.timer = null;
      }
      pendingStartupReconcile = null;
    }

    function syncObservedSnapshot(
      snapshot: TroopStatusSnapshotLike | null,
    ): void {
      if (!snapshot) {
        lastObservedRunId = null;
        lastObservedPendingProposals = 0;
        lastObservedPauseKey = null;
        return;
      }
      lastObservedRunId = snapshot.run.id;
      lastObservedPendingProposals = snapshot.pendingProposalsCount ?? 0;
      lastObservedPauseKey =
        snapshot.run.status === "paused"
          ? `${snapshot.run.id}:${snapshot.run.pauseReason ?? "user"}`
          : null;
    }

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

    function refreshWidget(
      ctx: ExtensionContext | null,
      snapshot: TroopStatusSnapshotLike | null,
    ): void {
      if (!ctx || !ctx.hasUI) return;
      const lines = formatWidgetLines(snapshot);
      ctx.ui.setWidget(WIDGET_KEY, lines.length > 0 ? lines : undefined, {
        placement: "aboveEditor",
      });
    }

    function makeControllerCallbacks(): Pick<
      TroopControllerOptions,
      "onStateChange" | "onAlert"
    > {
      return {
        onStateChange: (snapshot) => {
          refreshWidget(activeCtx, snapshot);
          const sameRun = lastObservedRunId === snapshot.run.id;
          const nextPending = snapshot.pendingProposalsCount ?? 0;
          const prevPending = sameRun ? lastObservedPendingProposals : 0;
          const nextPauseKey =
            snapshot.run.status === "paused"
              ? `${snapshot.run.id}:${snapshot.run.pauseReason ?? "user"}`
              : null;

          if (nextPending > prevPending && activeCtx) {
            activeCtx.ui.notify(
              `${nextPending} pending task proposal${nextPending === 1 ? "" : "s"} — use /troop proposals to review.`,
              "info",
            );
          }

          if (
            nextPauseKey &&
            nextPauseKey !== lastObservedPauseKey &&
            (snapshot.run.pauseReason === "proposal_review" ||
              snapshot.run.pauseReason === "contract_amendment") &&
            activeCtx
          ) {
            activeCtx.ui.notify(
              formatPauseReasonMessage(snapshot.run.pauseReason, snapshot),
              "warning",
            );
          }

          syncObservedSnapshot(snapshot);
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
      syncObservedSnapshot(null);
      activeCtx = null;
    }

    async function ensureController(
      ctx: ExtensionCommandContext,
      opts?: { allowTerminal?: boolean },
    ): Promise<TroopControllerLike | null> {
      if (controller) return controller;
      ensureSessionServices(ctx);
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) {
        ctx.ui.notify(
          "No active pi-troop run (not inside a Git repository).",
          "warning",
        );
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
        ctx.ui.notify(
          opts?.allowTerminal
            ? "No pi-troop runs found in this repository. Start one with /troop plan <goal> or /troop run <goal>."
            : "No active pi-troop run. Start one with /troop plan <goal> or /troop run <goal>.",
          "warning",
        );
        return null;
      }
      clearPendingStartupReconcile();
      controller = opened;
      const snap = controller.getSnapshot();
      syncObservedSnapshot(snap);
      if (snap.run.status !== "aborted" && snap.run.status !== "failed") {
        refreshWidget(ctx, snap);
      }
      return controller;
    }

    async function maybeAutoApplyCompletedRun(
      ctx: ExtensionCommandContext,
      ctrl: TroopControllerLike,
      finalSnap: TroopStatusSnapshot,
      shouldAutoApply: boolean,
    ): Promise<void> {
      if (!shouldAutoApply || finalSnap.run.status !== "completed") {
        return;
      }
      const applyRes = await ctrl.apply("ff");
      if (applyRes.ok) {
        try {
          await ctrl.clean({ deleteBranches: true });
        } catch {
          // Best-effort cleanup after a successful apply.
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

    async function runContractReviewGate(
      ctx: ExtensionCommandContext,
      ctrl: TroopControllerLike,
      initialDraft: ScoutDraft,
      opts: { mode: "plan" | "run"; yes: boolean; autoApply: boolean },
    ): Promise<void> {
      let draft = initialDraft;
      ctx.ui.notify(formatContractReviewSummary(draft), "info");

      if (opts.mode === "run" && opts.yes) {
        try {
          await ctrl.approveAndFreeze(draft);
        } catch (err) {
          refreshWidget(ctx, ctrl.getSnapshot());
          ctx.ui.notify(
            `Contract freeze failed: ${formatError(err)}. Run /troop review to inspect/edit the draft, or /troop abort.`,
            "error",
          );
          return;
        }
        refreshWidget(ctx, ctrl.getSnapshot());
        await ctrl.waitUntilSettled();
        const finalSnap = ctrl.getSnapshot();
        refreshWidget(ctx, finalSnap);
        ctx.ui.notify(
          formatStatusReport(finalSnap),
          finalSnap.run.status === "completed" ? "info" : "warning",
        );
        await maybeAutoApplyCompletedRun(ctx, ctrl, finalSnap, opts.autoApply);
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
        if (recChoice !== "Override & proceed to contract review") {
          await ctrl.abort();
          controller = null;
          refreshWidget(ctx, null);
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
          refreshWidget(ctx, ctrl.getSnapshot());
          if (opts.mode === "run") {
            ctx.ui.notify(
              `Swarm ${ctrl.getSnapshot().run.id} started — running to completion...`,
              "info",
            );
            await ctrl.waitUntilSettled();
            const finalSnap = ctrl.getSnapshot();
            refreshWidget(ctx, finalSnap);
            ctx.ui.notify(
              formatStatusReport(finalSnap),
              finalSnap.run.status === "completed" ? "info" : "warning",
            );
            await maybeAutoApplyCompletedRun(ctx, ctrl, finalSnap, opts.autoApply);
          } else {
            ctx.ui.notify(
              `Swarm ${ctrl.getSnapshot().run.id} approved and running. Use /troop status or /troop pause to monitor.`,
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

        await ctrl.abort();
        controller = null;
        refreshWidget(ctx, null);
        ctx.ui.notify("Swarm aborted from contract review.", "info");
        return;
      }
    }

    async function runProposalsInteractiveLoop(
      ctx: ExtensionCommandContext,
      ctrl: TroopControllerLike,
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
        if (!choice || choice === "Done") {
          return;
        }

        const selected = actionByLabel.get(choice);
        if (!selected) {
          return;
        }

        const p = selected.diag.proposal;
        if (selected.kind === "approve") {
          let approveOpts: ApproveProposalOptions | undefined;
          if (selected.diag.nonSpliceableBlocks.length > 0) {
            const nonSpliceableStr = selected.diag.nonSpliceableBlocks
              .map(
                (b) =>
                  `${b.taskId} (${b.status}${b.leaseHeld ? ", leased" : ""})`,
              )
              .join(", ");
            const blocksRaw = await ctx.ui.input(
              `Override --blocks for ${p.id} (non-spliceable: ${nonSpliceableStr}; comma-separated or blank to clear)`,
              selected.diag.spliceableBlocks.join(","),
            );
            if (blocksRaw === undefined) {
              continue;
            }
            approveOpts = { blocks: parseCsvList(blocksRaw) };
          }
          try {
            const { proposal, task } = await ctrl.approveProposal(
              p.id,
              approveOpts,
            );
            const snap = ctrl.getSnapshot();
            syncObservedSnapshot(snap);
            refreshWidget(ctx, snap);
            const effectiveBlocks =
              approveOpts?.blocks !== undefined
                ? approveOpts.blocks
                : (proposal.blocks ?? []);
            ctx.ui.notify(
              formatProposalApprovedMessage(proposal, task, effectiveBlocks),
              "info",
            );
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
        try {
          const rejected = await ctrl.rejectProposal(
            p.id,
            reason && reason.trim().length > 0 ? reason.trim() : undefined,
          );
          const snap = ctrl.getSnapshot();
          syncObservedSnapshot(snap);
          refreshWidget(ctx, snap);
          ctx.ui.notify(
            `Rejected proposal ${rejected.id}${rejected.rejectionReason ? `: ${rejected.rejectionReason}` : "."}`,
            "info",
          );
        } catch (err) {
          ctx.ui.notify(
            `Failed to reject proposal ${p.id}: ${formatError(err)}`,
            "error",
          );
        }
      }
    }

    async function runContractAmendmentGate(
      ctx: ExtensionCommandContext,
      ctrl: TroopControllerLike,
      cmd: { manual: boolean; feedback?: string },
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
        draft = await ctrl.draftAmendment(cmd.feedback);
        if (draft.contractsUnifiedDiff === undefined) {
          draft = {
            ...draft,
            contractsUnifiedDiff: computeUnifiedDiff(
              currentContracts,
              draft.amendedContractsMarkdown,
            ),
          };
        }
      }

      const initialStaleIds = ctrl
        .listStaleTasksForAmendment()
        .map((t) => t.id);
      ctx.ui.notify(formatAmendmentDraft(draft, initialStaleIds), "info");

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
          const staleIds = ctrl
            .listStaleTasksForAmendment()
            .map((t) => t.id);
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
            if (!staleChoice || staleChoice === "Back to review") {
              continue;
            }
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
              if (rawSelected === undefined) {
                continue;
              }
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
            const result = await ctrl.applyAmendment(draft, {
              whitelistedTaskIds,
            });
            const nextSnap = ctrl.getSnapshot();
            syncObservedSnapshot(nextSnap);
            refreshWidget(ctx, nextSnap);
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
              draft = {
                ...parsed.draft,
                contractsUnifiedDiff: computeUnifiedDiff(
                  currentContracts,
                  parsed.draft.amendedContractsMarkdown,
                ),
              };
              const staleIds = ctrl
                .listStaleTasksForAmendment()
                .map((t) => t.id);
              ctx.ui.notify(
                `Updated contract amendment draft.\n\n${formatAmendmentDraft(draft, staleIds)}`,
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
            draft = await ctrl.draftAmendment(feedback.trim());
            if (draft.contractsUnifiedDiff === undefined) {
              draft = {
                ...draft,
                contractsUnifiedDiff: computeUnifiedDiff(
                  currentContracts,
                  draft.amendedContractsMarkdown,
                ),
              };
            }
            const staleIds = ctrl
              .listStaleTasksForAmendment()
              .map((t) => t.id);
            ctx.ui.notify(formatAmendmentDraft(draft, staleIds), "info");
          }
          continue;
        }

        ctx.ui.notify("Contract amendment cancelled.", "info");
        return;
      }
    }

    async function resolveRunEffectiveOverrides(
      ctx: ExtensionCommandContext,
      repoRoot: string,
      cliOverrides: Partial<RunConfig>,
    ): Promise<Partial<RunConfig>> {
      let effective = loadEffectiveConfig(repoRoot, deps.userConfigOpts);
      if (effective.untrustedProjectShellCommands) {
        const untrusted = effective.untrustedProjectShellCommands;
        const details = formatUntrustedProjectCommandsDetails(untrusted);
        if (ctx.hasUI) {
          const ok = await ctx.ui.confirm(
            "Trust project shell commands?",
            `Allow pi-troop to run project-configured shell commands from .pi/troop.json?\n\n${details}`,
          );
          if (ok) {
            trustProjectCommands(
              repoRoot,
              untrusted.fingerprint,
              deps.userConfigOpts,
            );
            effective = loadEffectiveConfig(repoRoot, deps.userConfigOpts);
            ctx.ui.notify(
              `Trusted project shell commands for ${repoRoot} (${untrusted.fingerprint.slice(0, 12)}).`,
              "info",
            );
          } else {
            ctx.ui.notify(
              "Ignored untrusted project shell commands in .pi/troop.json for this run.",
              "warning",
            );
          }
        } else {
          ctx.ui.notify(
            `Ignoring untrusted project shell commands in non-interactive mode:\n${details}`,
            "warning",
          );
        }
      }
      return mergeConfigOverrides(effective.overrides, cliOverrides);
    }

    async function runConfigureWizard(
      ctx: ExtensionCommandContext,
      repoRoot: string | null,
    ): Promise<void> {
      let scope: "global" | "project" = "global";

      const loadScopeCfg = (
        targetScope: "global" | "project",
      ): PersistedTroopConfig => {
        if (targetScope === "project") {
          if (!repoRoot) {
            throw new Error("Project config requires a Git repository");
          }
          return loadProjectConfig(repoRoot);
        }
        return loadGlobalConfig(deps.userConfigOpts);
      };

      const saveScopeCfg = (
        targetScope: "global" | "project",
        cfg: PersistedTroopConfig,
      ): string => {
        if (targetScope === "project") {
          if (!repoRoot) {
            throw new Error("Project config requires a Git repository");
          }
          return saveProjectConfig(repoRoot, cfg);
        }
        return saveGlobalConfig(cfg, deps.userConfigOpts);
      };

      const scopePath = (targetScope: "global" | "project"): string =>
        targetScope === "project" && repoRoot
          ? resolveProjectConfigPath(repoRoot)
          : resolveGlobalConfigPath(deps.userConfigOpts);

      const editModelsSubmenu = async (): Promise<void> => {
        const roles: ReadonlyArray<{
          prefix: "scout" | "worker" | "verifier";
          label: string;
        }> = [
          { prefix: "scout", label: "Scout" },
          { prefix: "worker", label: "Worker" },
          { prefix: "verifier", label: "Verifier" },
        ];

        while (true) {
          const cfg = loadScopeCfg(scope);
          const optionToPrefix = new Map<string, "scout" | "worker" | "verifier">();
          const options: string[] = [];
          for (const r of roles) {
            const m = getPersistedConfigValue(
              cfg,
              `${r.prefix}.model` as ConfigurableKey,
            );
            const t = getPersistedConfigValue(
              cfg,
              `${r.prefix}.thinking` as ConfigurableKey,
            );
            const summary = `${typeof m === "string" ? m : "inherit"}${typeof t === "string" ? ` (thinking: ${t})` : ""}`;
            const label = `${r.label}: ${summary}`;
            optionToPrefix.set(label, r.prefix);
            options.push(label);
          }
          options.push("Back");

          const picked = await ctx.ui.select(
            `Models & Thinking (${scope})`,
            options,
          );
          if (!picked || picked === "Back") return;
          const prefix = optionToPrefix.get(picked);
          if (!prefix) return;

          const modelKey = `${prefix}.model` as ConfigurableKey;
          const thinkingKey = `${prefix}.thinking` as ConfigurableKey;
          let updated = loadScopeCfg(scope);
          const curModel = getPersistedConfigValue(updated, modelKey) as
            | string
            | undefined;
          const curThinking = getPersistedConfigValue(updated, thinkingKey) as
            | string
            | undefined;

          const available = getAvailableModelIds(ctx);
          const keepModelOpt = `Keep current (${curModel ?? "inherit"})`;
          const inheritModelOpt = "Inherit (clear override)";
          const customModelOpt = "Custom model string...";
          const modelChoice = await ctx.ui.select(
            `Select ${prefix} model (${scope})`,
            [
              keepModelOpt,
              inheritModelOpt,
              customModelOpt,
              ...available,
              "Cancel",
            ],
          );
          if (!modelChoice || modelChoice === "Cancel") continue;

          if (modelChoice === inheritModelOpt) {
            updated = unsetPersistedConfigKey(updated, modelKey);
          } else if (modelChoice === customModelOpt) {
            const rawModel = await ctx.ui.input(
              `Enter ${prefix} model (e.g. provider/model or provider/model:high, or inherit)`,
              curModel ?? "",
            );
            if (rawModel === undefined) continue;
            if (rawModel.trim().length === 0) {
              updated = unsetPersistedConfigKey(updated, modelKey);
            } else {
              try {
                updated = setPersistedConfigKey(updated, modelKey, rawModel);
              } catch (err) {
                ctx.ui.notify(formatError(err), "error");
                continue;
              }
            }
          } else if (modelChoice !== keepModelOpt) {
            updated = setPersistedConfigKey(updated, modelKey, modelChoice);
          }

          const nextThinking = getPersistedConfigValue(updated, thinkingKey) as
            | string
            | undefined;
          const keepThinkingOpt = `Keep current (${nextThinking ?? curThinking ?? "inherit"})`;
          const inheritThinkingOpt = "Inherit (clear override)";
          const thinkingChoice = await ctx.ui.select(
            `Select ${prefix} thinking level (${scope})`,
            [
              keepThinkingOpt,
              inheritThinkingOpt,
              ...VALID_THINKING_LEVELS,
              "Cancel",
            ],
          );
          if (!thinkingChoice || thinkingChoice === "Cancel") continue;

          if (thinkingChoice === inheritThinkingOpt) {
            updated = unsetPersistedConfigKey(updated, thinkingKey);
          } else if (thinkingChoice !== keepThinkingOpt) {
            updated = setPersistedConfigKey(
              updated,
              thinkingKey,
              thinkingChoice,
            );
          }

          const saved = saveScopeCfg(scope, updated);
          ctx.ui.notify(
            `Saved ${prefix} model settings to ${saved}.`,
            "info",
          );
        }
      };

      const editKeyMenu = async (
        title: string,
        keys: ReadonlyArray<{
          key: ConfigurableKey;
          choices?: readonly string[];
          hint: string;
        }>,
      ): Promise<void> => {
        while (true) {
          const cfg = loadScopeCfg(scope);
          const optionMap = new Map<string, (typeof keys)[number]>();
          const options: string[] = [];
          for (const item of keys) {
            const label = `${item.key} (${formatScopeValueSummary(cfg, item.key)})`;
            optionMap.set(label, item);
            options.push(label);
          }
          options.push("Back");

          const picked = await ctx.ui.select(`${title} (${scope})`, options);
          if (!picked || picked === "Back") return;
          const item = optionMap.get(picked);
          if (!item) return;

          if (item.choices) {
            const unsetOpt = "Unset (inherit default)";
            const val = await ctx.ui.select(
              `${item.key}: ${item.hint}`,
              [...item.choices, unsetOpt, "Cancel"],
            );
            if (!val || val === "Cancel") continue;
            const updated =
              val === unsetOpt
                ? unsetPersistedConfigKey(cfg, item.key)
                : setPersistedConfigKey(cfg, item.key, val);
            const saved = saveScopeCfg(scope, updated);
            ctx.ui.notify(
              `Updated ${item.key} in ${saved}.`,
              "info",
            );
            continue;
          }

          const curVal = getPersistedConfigValue(cfg, item.key);
          const prefill = Array.isArray(curVal)
            ? curVal.join(
                item.key === "perMergeVerifyCommands" ||
                  item.key === "finalVerifyCommands"
                  ? "; "
                  : ", ",
              )
            : curVal !== undefined
              ? String(curVal)
              : "";
          const raw = await ctx.ui.input(
            `${item.key} (${item.hint}; leave blank to unset)`,
            prefill,
          );
          if (raw === undefined) continue;
          try {
            const updated =
              raw.trim().length === 0
                ? unsetPersistedConfigKey(cfg, item.key)
                : setPersistedConfigKey(cfg, item.key, raw);
            const saved = saveScopeCfg(scope, updated);
            ctx.ui.notify(`Updated ${item.key} in ${saved}.`, "info");
          } catch (err) {
            ctx.ui.notify(formatError(err), "error");
          }
        }
      };

      while (true) {
        const targetPath = scopePath(scope);
        const switchLabel = repoRoot
          ? `Switch scope -> ${scope === "global" ? "project (.pi/troop.json)" : "global (~/.pi/agent/troop.json)"}`
          : null;
        const resetLabel = `Reset ${scope} config`;
        const options = [
          ...(switchLabel ? [switchLabel] : []),
          "Models & Thinking",
          "Execution & Guardrails",
          "Project Worktree & Verify",
          "Show effective config",
          "Open JSON in editor",
          resetLabel,
          "Done",
        ];

        const choice = await ctx.ui.select(
          `pi-troop configure [${scope}: ${targetPath}]`,
          options,
        );
        if (!choice || choice === "Done") {
          return;
        }

        if (switchLabel && choice === switchLabel) {
          scope = scope === "global" ? "project" : "global";
          continue;
        }

        if (choice === "Models & Thinking") {
          await editModelsSubmenu();
          continue;
        }

        if (choice === "Execution & Guardrails") {
          await editKeyMenu("Execution & Guardrails", [
            {
              key: "workerExecutionMode",
              choices: ["delegation", "rpc_detached"],
              hint: "worker execution backend",
            },
            {
              key: "proposalPolicy",
              choices: ["human_gate", "auto_admit"],
              hint: "worker task proposal admission policy",
            },
            {
              key: "maxConcurrency",
              hint: "positive integer max parallel workers",
            },
            {
              key: "maxBudgetUsd",
              hint: "positive USD cap (or none)",
            },
            {
              key: "maxTotalSpawns",
              hint: "positive integer max total spawns per run",
            },
            {
              key: "requireFreshVerifier",
              choices: ["true", "false"],
              hint: "require fresh-context verifier before merge",
            },
            {
              key: "autoApply",
              choices: ["true", "false"],
              hint: "auto-apply completed swarm changes to current branch",
            },
            {
              key: "stallTimeoutMs",
              hint: "positive integer milliseconds before stall detection",
            },
            {
              key: "maxProposedTasksPerRun",
              hint: "non-negative integer max worker proposals per run",
            },
            {
              key: "maxProposalDepth",
              hint: "non-negative integer max proposal nesting depth",
            },
          ]);
          continue;
        }

        if (choice === "Project Worktree & Verify") {
          await editKeyMenu("Worktree & Verify", [
            {
              key: "worktreeNodeModulesMode",
              choices: ["auto", "setup_command", "cow_clone", "symlink"],
              hint: "how worktrees provision node_modules",
            },
            {
              key: "worktreeSetupCommand",
              hint: "shell command to run when initializing a worktree",
            },
            {
              key: "perMergeVerifyCommands",
              hint: "semicolon-separated commands or JSON array",
            },
            {
              key: "finalVerifyCommands",
              hint: "semicolon-separated commands or JSON array",
            },
            {
              key: "protectedPaths",
              hint: "comma-separated globs or JSON array (merged additively with defaults)",
            },
            {
              key: "preserveVerifyCachePaths",
              hint: "comma-separated cache paths or JSON array",
            },
          ]);
          continue;
        }

        if (choice === "Show effective config") {
          const effective = loadEffectiveConfig(repoRoot, deps.userConfigOpts);
          ctx.ui.notify(formatEffectiveConfig(effective), "info");
          continue;
        }

        if (choice === "Open JSON in editor") {
          const curCfg = loadScopeCfg(scope);
          const edited = await ctx.ui.editor(
            `Edit ${scope} config (${targetPath})`,
            `${JSON.stringify(curCfg, null, 2)}\n`,
          );
          if (edited === undefined) continue;
          try {
            const parsed = JSON.parse(edited);
            const validated = validatePersistedConfig(parsed, {
              scope,
              sourceLabel: `${scope} config`,
            });
            const saved = saveScopeCfg(scope, validated);
            ctx.ui.notify(`Saved validated ${scope} config to ${saved}.`, "info");
          } catch (err) {
            ctx.ui.notify(
              `Invalid ${scope} config JSON (not saved): ${formatError(err)}`,
              "error",
            );
          }
          continue;
        }

        if (choice === resetLabel) {
          const confirmed = await ctx.ui.confirm(
            `Reset ${scope} config?`,
            `Clear all saved settings in ${targetPath}?`,
          );
          if (confirmed) {
            const saved = saveScopeCfg(scope, {});
            ctx.ui.notify(`Reset ${scope} config (${saved}).`, "info");
          }
        }
      }
    }

    async function handleConfigureCommand(
      ctx: ExtensionCommandContext,
      cmd: Extract<TroopCommand, { kind: "configure" }>,
    ): Promise<void> {
      const repoRoot = deps.resolveRepoRoot(ctx.cwd);

      if (cmd.action === "show") {
        const effective = loadEffectiveConfig(repoRoot, deps.userConfigOpts);
        ctx.ui.notify(formatEffectiveConfig(effective), "info");
        return;
      }

      if (cmd.action === "wizard") {
        if (!ctx.hasUI) {
          const effective = loadEffectiveConfig(repoRoot, deps.userConfigOpts);
          ctx.ui.notify(
            `${formatEffectiveConfig(effective)}\n\nInteractive /troop configure wizard requires a TUI session. Use /troop configure show|set|unset|reset in non-interactive mode.`,
            "info",
          );
          return;
        }
        await runConfigureWizard(ctx, repoRoot);
        return;
      }

      if (cmd.scope === "project" && !repoRoot) {
        ctx.ui.notify(
          "Project config (.pi/troop.json) requires a Git repository (could not resolve repo root from cwd).",
          "error",
        );
        return;
      }

      if (cmd.action === "set") {
        if (cmd.scope === "project") {
          const cur = loadProjectConfig(repoRoot!);
          const updated = setPersistedConfigKey(cur, cmd.key, cmd.value);
          const savedPath = saveProjectConfig(repoRoot!, updated);
          ctx.ui.notify(
            `Updated project config (${savedPath}): ${cmd.key} = ${cmd.value}`,
            "info",
          );
        } else {
          const cur = loadGlobalConfig(deps.userConfigOpts);
          const updated = setPersistedConfigKey(cur, cmd.key, cmd.value);
          const savedPath = saveGlobalConfig(updated, deps.userConfigOpts);
          ctx.ui.notify(
            `Updated global config (${savedPath}): ${cmd.key} = ${cmd.value}`,
            "info",
          );
        }
        return;
      }

      if (cmd.action === "unset") {
        if (cmd.scope === "project") {
          const cur = loadProjectConfig(repoRoot!);
          const updated = unsetPersistedConfigKey(cur, cmd.key);
          const savedPath = saveProjectConfig(repoRoot!, updated);
          ctx.ui.notify(
            `Unset ${cmd.key} in project config (${savedPath}).`,
            "info",
          );
        } else {
          const cur = loadGlobalConfig(deps.userConfigOpts);
          const updated = unsetPersistedConfigKey(cur, cmd.key);
          const savedPath = saveGlobalConfig(updated, deps.userConfigOpts);
          ctx.ui.notify(
            `Unset ${cmd.key} in global config (${savedPath}).`,
            "info",
          );
        }
        return;
      }

      // action === "reset"
      const targetPath =
        cmd.scope === "project"
          ? resolveProjectConfigPath(repoRoot!)
          : resolveGlobalConfigPath(deps.userConfigOpts);
      if (ctx.hasUI) {
        const ok = await ctx.ui.confirm(
          `Reset ${cmd.scope} config?`,
          `Clear all saved settings in ${targetPath}?`,
        );
        if (!ok) {
          ctx.ui.notify("Config reset cancelled.", "info");
          return;
        }
      }
      if (cmd.scope === "project") {
        const savedPath = saveProjectConfig(repoRoot!, {});
        ctx.ui.notify(`Reset project config (${savedPath}).`, "info");
      } else {
        const savedPath = saveGlobalConfig({}, deps.userConfigOpts);
        ctx.ui.notify(`Reset global config (${savedPath}).`, "info");
      }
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
      if (
        sessionGen !== sessionGeneration ||
        activeCtx !== ctx ||
        controller !== null ||
        !runner
      ) {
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
        if (
          sessionGen !== sessionGeneration ||
          activeCtx !== ctx ||
          controller !== null
        ) {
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
          syncObservedSnapshot(snap);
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
              snap.run.pauseReason === "contract_amendment")
          ) {
            ctx.ui.notify(
              formatPauseReasonMessage(snap.run.pauseReason, snap),
              "warning",
            );
          }
        }
      } catch (err) {
        if (
          sessionGen !== sessionGeneration ||
          activeCtx !== ctx ||
          controller !== null
        ) {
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
        const cmd = parseTroopCommand(args);

        if (cmd.kind === "error") {
          ctx.ui.notify(cmd.message, "error");
          return;
        }

        if (cmd.kind === "help") {
          ctx.ui.notify(formatHelpText(), "info");
          return;
        }

        if (cmd.kind === "configure") {
          try {
            await handleConfigureCommand(ctx, cmd);
          } catch (err) {
            ctx.ui.notify(`pi-troop configure error: ${formatError(err)}`, "error");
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
            syncObservedSnapshot(startedSnap);
            refreshWidget(ctx, startedSnap);

            await runContractReviewGate(ctx, startedCtrl, draft, {
              mode: cmd.kind,
              yes: cmd.kind === "run" ? cmd.yes : false,
              autoApply: mergedConfig.autoApply ?? DEFAULT_RUN_CONFIG.autoApply,
            });
            return;
          }

          const allowTerminal =
            cmd.kind === "status" ||
            cmd.kind === "diff" ||
            cmd.kind === "apply" ||
            cmd.kind === "clean";
          const ctrl = await ensureController(ctx, { allowTerminal });
          if (!ctrl) return;

          switch (cmd.kind) {
            case "review": {
              const snap = ctrl.getSnapshot();
              if (snap.run.status !== "contract_review") {
                ctx.ui.notify(
                  `Cannot review contracts: run ${snap.run.id} is "${snap.run.status}" (expected "contract_review").`,
                  "error",
                );
                break;
              }
              const draft = ctrl.getDraft?.();
              if (!draft) {
                ctx.ui.notify(
                  `Cannot review contracts: no persisted draft found for run ${snap.run.id}. Run /troop abort to discard this run.`,
                  "error",
                );
                break;
              }
              await runContractReviewGate(ctx, ctrl, draft, {
                mode: "plan",
                yes: false,
                autoApply: snap.run.config.autoApply,
              });
              break;
            }

            case "approve": {
              const snap = ctrl.getSnapshot();
              if (snap.run.status !== "contract_review") {
                ctx.ui.notify(
                  `Cannot approve contracts: run ${snap.run.id} is "${snap.run.status}" (expected "contract_review").`,
                  "error",
                );
                break;
              }
              const draft = ctrl.getDraft?.();
              if (!draft) {
                ctx.ui.notify(
                  `Cannot approve contracts: no persisted draft found for run ${snap.run.id}. Run /troop abort to discard this run.`,
                  "error",
                );
                break;
              }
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
              syncObservedSnapshot(nextSnap);
              refreshWidget(ctx, nextSnap);
              ctx.ui.notify(
                `Swarm ${nextSnap.run.id} approved and running. Use /troop status or /troop pause to monitor.`,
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

            case "diff": {
              const diffOut = await ctrl.diff(cmd.taskId);
              ctx.ui.notify(formatDiffResult(diffOut), "info");
              break;
            }

            case "apply": {
              let mode = cmd.mode;
              let branchName = cmd.branchName;
              if (!mode) {
                if (ctx.hasUI) {
                  const selected = await ctx.ui.select(
                    "Apply integration branch",
                    ["ff", "merge", "cherry-pick", "branch"],
                  );
                  if (!selected) return;
                  mode = selected as ApplyIntegrationMode;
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
              const res = await ctrl.apply(mode, branchName);
              ctx.ui.notify(
                formatApplyResult(res),
                res.ok ? "info" : "error",
              );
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
              });
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
              ctx.ui.notify(`Resumed run ${snap.run.id}.`, "info");
              break;
            }

            case "retry": {
              await ctrl.retryTask(cmd.taskId);
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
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
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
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
              const snap = ctrl.getSnapshot();
              refreshWidget(ctx, snap);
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
                  await runProposalsInteractiveLoop(ctx, ctrl);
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
                const { proposal, task } = await ctrl.approveProposal(
                  cmd.proposalId,
                  approveOpts,
                );
                const snap = ctrl.getSnapshot();
                syncObservedSnapshot(snap);
                refreshWidget(ctx, snap);
                const effectiveBlocks =
                  cmd.blocks !== undefined
                    ? cmd.blocks
                    : (proposal.blocks ?? []);
                ctx.ui.notify(
                  formatProposalApprovedMessage(proposal, task, effectiveBlocks),
                  "info",
                );
                break;
              }

              const rejected = await ctrl.rejectProposal(
                cmd.proposalId,
                cmd.reason,
              );
              const snap = ctrl.getSnapshot();
              syncObservedSnapshot(snap);
              refreshWidget(ctx, snap);
              ctx.ui.notify(
                `Rejected proposal ${rejected.id}${rejected.rejectionReason ? `: ${rejected.rejectionReason}` : "."}`,
                "info",
              );
              break;
            }

            case "amend": {
              await runContractAmendmentGate(ctx, ctrl, cmd);
              break;
            }

            case "steer": {
              await ctrl.steerTask(cmd.taskId, cmd.message);
              const snap = ctrl.getSnapshot();
              syncObservedSnapshot(snap);
              refreshWidget(ctx, snap);
              ctx.ui.notify(
                `Sent live steer message to running task ${cmd.taskId}.`,
                "info",
              );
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
              controller = null;
              refreshWidget(ctx, null);
              ctx.ui.notify("Swarm run aborted.", "warning");
              break;
            }

            case "clean": {
              await ctrl.clean({ deleteBranches: cmd.deleteBranches });
              controller = null;
              refreshWidget(ctx, null);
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
