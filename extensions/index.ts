import { execFileSync } from "node:child_process";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  TROOP_SUBCOMMAND_SPECS,
  formatContractReviewSummary,
  formatHelpText,
  formatStatusReport,
  formatWidgetLines,
  parseContractReviewFromEditor,
  parseTroopCommand,
  serializeContractReviewForEditor,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import {
  TroopController,
  type AddTaskInput,
  type TroopControllerOptions,
  type TroopStatusSnapshot,
} from "../src/controller.ts";
import { listRuns } from "../src/store.ts";
import {
  FleetRunsPublisher,
  PiSubagentsAdapter,
  registerTroopRuntimeRoles,
  resolveFleetSessionId,
  type PiLike,
  type RuntimeRolesRegistrationResult,
} from "../src/runner/pi-subagents.ts";
import type {
  PauseReason,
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
}

const WIDGET_KEY = "pi-troop";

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
        },
        onAlert: (message, level) => {
          activeCtx?.ui.notify(message, level);
        },
      };
    }

    function ensureSessionServices(ctx: ExtensionContext): void {
      if (!rolesReg || !rolesReg.ok) {
        try {
          rolesReg?.dispose();
        } catch {
          // Ignore prior failed registration cleanup.
        }
        rolesReg = deps.registerRoles(pi);
      }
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
      controller = opened;
      const snap = controller.getSnapshot();
      if (snap.run.status !== "aborted" && snap.run.status !== "failed") {
        refreshWidget(ctx, snap);
      }
      return controller;
    }

    async function runContractReviewGate(
      ctx: ExtensionCommandContext,
      ctrl: TroopControllerLike,
      initialDraft: ScoutDraft,
      opts: { mode: "plan" | "run"; yes: boolean },
    ): Promise<void> {
      let draft = initialDraft;
      ctx.ui.notify(formatContractReviewSummary(draft), "info");

      if (opts.mode === "run" && opts.yes) {
        await ctrl.approveAndFreeze(draft);
        refreshWidget(ctx, ctrl.getSnapshot());
        await ctrl.waitUntilSettled();
        const finalSnap = ctrl.getSnapshot();
        refreshWidget(ctx, finalSnap);
        ctx.ui.notify(
          formatStatusReport(finalSnap),
          finalSnap.run.status === "completed" ? "info" : "warning",
        );
        return;
      }

      if (!ctx.hasUI) {
        ctx.ui.notify(
          "Run is in contract_review (non-interactive session). Use /troop run --yes <goal> to auto-approve in headless mode, or run interactively.",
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
            "Edit contracts.md & tasks",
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

    pi.on("session_start", async (_event, ctx: ExtensionContext) => {
      await teardownSession(activeCtx ?? undefined);
      activeCtx = ctx;
      ensureSessionServices(ctx);

      const repoRoot = deps.resolveRepoRoot(ctx.cwd);
      if (!repoRoot || !runner) return;

      try {
        const opened = await deps.openActive({
          repoRoot,
          cwd: ctx.cwd,
          runner,
          ...makeControllerCallbacks(),
        });
        if (opened) {
          controller = opened;
          const snap = opened.getSnapshot();
          refreshWidget(ctx, snap);
          if (
            snap.run.status === "paused" &&
            snap.run.pauseReason === "recovered"
          ) {
            ctx.ui.notify(
              `Recovered pi-troop run ${snap.run.id} (paused). Run /troop status or /troop resume.`,
              "info",
            );
          }
        }
      } catch (err) {
        ctx.ui.notify(
          `pi-troop failed to reconcile active run: ${formatError(err)}`,
          "error",
        );
      }
    });

    pi.on("session_shutdown", async (_event, ctx: ExtensionContext) => {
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

            ctx.ui.notify("Scouting repository...", "info");
            const { controller: startedCtrl, draft } = await deps.startScout(
              cmd.goal,
              {
                repoRoot,
                cwd: ctx.cwd,
                runner,
                config: cmd.configOverrides,
                ...makeControllerCallbacks(),
              },
            );
            controller = startedCtrl;
            refreshWidget(ctx, startedCtrl.getSnapshot());

            await runContractReviewGate(ctx, startedCtrl, draft, {
              mode: cmd.kind,
              yes: cmd.kind === "run" ? cmd.yes : false,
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
