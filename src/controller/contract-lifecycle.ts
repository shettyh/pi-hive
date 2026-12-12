import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { DEFAULT_PROTECTED_PATHS, resolveRunConfig } from "../config.ts";
import { computeTopologicalDepths, isMergeEligible } from "../dag.ts";
import { writeFileAtomic } from "../io.ts";
import {
  CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA,
  SCOUT_DRAFT_JSON_SCHEMA,
  buildAmendScoutPrompt,
  buildScoutPrompt,
  parseAndValidateContractAmendmentDraft,
  validateScoutDraft,
} from "../prompts.ts";
import type {
  ApplyAmendmentResult,
  ContractAmendmentDraft,
  RunConfig,
  ScoutDraft,
  SwarmRun,
  TaskNode,
} from "../types.ts";
import { taskBranch } from "../worktree.ts";
import {
  nextAttemptNumber,
  nowIso,
  toDelegationToolBudget,
  type ApplyAmendmentOptions,
  type ApplyDiagnosisOptions,
  type ControllerHost,
} from "./types.ts";
import {
  resetStaleContractTaskInTx,
  verifyPinnedContractsLocked,
} from "./worker-lifecycle.ts";

const SCOUT_DRAFT_FILENAME = "scout-draft.json";

export function persistDraft(host: ControllerHost, draft: ScoutDraft): void {
  host.setCurrentDraft(draft);
  const draftPath = path.join(host.store.runDir, SCOUT_DRAFT_FILENAME);
  writeFileAtomic(draftPath, `${JSON.stringify(draft, null, 2)}\n`);
}

export function loadPersistedDraft(
  host: ControllerHost,
): ScoutDraft | undefined {
  const draftPath = path.join(host.store.runDir, SCOUT_DRAFT_FILENAME);
  if (!existsSync(draftPath)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(draftPath, "utf8")) as unknown;
    const run = host.store.getRun();
    const validated = validateScoutDraft(
      raw,
      run?.config.protectedPaths ?? DEFAULT_PROTECTED_PATHS,
      {
        caseInsensitive: host.worktree.caseInsensitive,
        allowEmptyTasks: true,
      },
    );
    return validated.ok ? validated.value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Shared read-only scout delegation harness used by initial scouting,
 * re-scouting, failure diagnosis, and mid-run contract amendment drafting.
 */
async function runScoutDelegation(
  host: ControllerHost,
  args: {
    commitSha: string;
    nodePrefix: string;
    label: string;
    prompt: string;
    outputSchema: Record<string, unknown>;
    errorPrefix: string;
  },
): Promise<unknown> {
  const run = host.requireRun();
  const scoutWt = await host.worktree.createScoutWorktree(
    host.runId,
    args.commitSha,
  );
  try {
    host.store.addBudgetUsage(undefined, true);
    const roleModel = run.config.roleModels?.["troop-scout"];
    const requestId = randomUUID();
    const scoutToolBudget = toDelegationToolBudget(run.config.scoutToolBudget);
    const event = await host.sessions.runDelegation({
      ownerRunId: host.runId,
      nodeId: `${args.nodePrefix}:scout:${requestId.slice(0, 8)}`,
      requestId,
      agent: "troop-scout",
      task: args.prompt,
      cwd: scoutWt,
      context: "fresh",
      label: args.label,
      model: roleModel?.model,
      thinking: roleModel?.thinking,
      ...(run.config.subagentTimeoutMs !== undefined
        ? { timeoutMs: run.config.subagentTimeoutMs }
        : {}),
      outputSchema: args.outputSchema,
      ...(scoutToolBudget !== undefined ? { toolBudget: scoutToolBudget } : {}),
    });

    if (event.usage) {
      const totalBudget = host.store.addBudgetUsage(event.usage, false);
      host.appendAudit({
        type: "budget_updated",
        role: "troop-scout",
        runnerRunId: event.runId,
        usage: event.usage,
        totalBudget,
      });
    }

    if (event.type !== "completed") {
      throw new Error(
        `${args.errorPrefix} ended with "${event.type}": ${event.error ?? "unknown error"}`,
      );
    }
    return event.structuredOutput;
  } finally {
    await host.worktree.removeScoutWorktree(host.runId);
  }
}

export async function runScoutSession(
  host: ControllerHost,
  args: {
    commitSha: string;
    goal: string;
    mode: "initial" | "diagnose";
    feedback?: string;
    priorDraft?: ScoutDraft;
    diagnosticOutput?: string;
    existingTasks?: readonly TaskNode[];
  },
): Promise<ScoutDraft> {
  const run = host.requireRun();
  const prompt = buildScoutPrompt({
    goal: args.goal,
    subdirPrefix: host.worktree.subdirPrefix,
    feedback: args.feedback,
    priorDraft: args.priorDraft,
    mode: args.mode,
    diagnosticOutput: args.diagnosticOutput,
    existingTasks: args.existingTasks,
    protectedPaths: run.config.protectedPaths,
  });

  const structuredOutput = await runScoutDelegation(host, {
    commitSha: args.commitSha,
    nodePrefix: args.mode,
    label: args.mode === "diagnose" ? "troop diagnose scout" : "troop scout",
    prompt,
    outputSchema: SCOUT_DRAFT_JSON_SCHEMA,
    errorPrefix: "troop-scout",
  });

  const validated = validateScoutDraft(
    structuredOutput,
    run.config.protectedPaths,
    {
      caseInsensitive: host.worktree.caseInsensitive,
      existingTaskIds: args.existingTasks?.map((t) => t.id),
      allowEmptyTasks: args.mode === "initial",
    },
  );
  if (!validated.ok) {
    throw new Error(
      `troop-scout returned invalid ScoutDraft: ${validated.errors.join("; ")}`,
    );
  }
  return validated.value;
}

export async function rescoutContract(
  host: ControllerHost,
  feedback: string,
): Promise<ScoutDraft> {
  return host.withLock(async () => {
    const run = host.requireRun();
    if (run.status !== "contract_review") {
      throw new Error(
        `rescout() is only allowed in contract_review (current status: "${run.status}")`,
      );
    }

    const priorDraft = host.getCurrentDraft();
    host.store.updateRun({ status: "scouting" });
    host.appendAudit({
      type: "run_status_changed",
      from: "contract_review",
      to: "scouting",
      reason: "Operator requested re-scout",
    });

    try {
      const draft = await runScoutSession(host, {
        commitSha: run.baseCommit,
        goal: run.goal,
        mode: "initial",
        feedback,
        priorDraft,
      });
      persistDraft(host, draft);
      host.store.writeContracts(draft.contractsMarkdown);
      host.store.updateRun({ status: "contract_review" });
      host.appendAudit({
        type: "run_status_changed",
        from: "scouting",
        to: "contract_review",
      });
      host.emitStateChange();
      return draft;
    } catch (err) {
      if (priorDraft) {
        host.store.updateRun({ status: "contract_review" });
      }
      throw err;
    }
  });
}

async function validateOrFilterVerifyCachePaths(
  host: ControllerHost,
  verifyWt: string,
  mergedConfig: RunConfig,
  isExplicit: boolean,
): Promise<void> {
  const configuredCachePaths = mergedConfig.preserveVerifyCachePaths ?? [];
  if (isExplicit) {
    for (const cachePath of configuredCachePaths) {
      const check = await host.worktree.isPreservableVerifyCachePath(
        verifyWt,
        cachePath,
        mergedConfig.protectedPaths,
      );
      if (!check.valid) {
        const reason =
          check.error ?? `Invalid preserveVerifyCachePath "${cachePath}"`;
        const hint = reason.includes("not ignored by Git")
          ? `Add "${cachePath}" to .gitignore or remove it from preserveVerifyCachePaths.`
          : `Remove or fix "${cachePath}" in preserveVerifyCachePaths (must be a canonical, untracked, Git-ignored path outside protectedPaths).`;
        throw new Error(`${reason}. ${hint}`);
      }
    }
    return;
  }

  if (mergedConfig.preserveVerifyCachePaths === undefined) return;

  const validCachePaths: string[] = [];
  const skippedCachePaths: Array<{ path: string; reason: string }> = [];
  for (const cachePath of configuredCachePaths) {
    const check = await host.worktree.isPreservableVerifyCachePath(
      verifyWt,
      cachePath,
      mergedConfig.protectedPaths,
    );
    if (check.valid) {
      validCachePaths.push(cachePath);
    } else {
      const rawReason =
        check.error ?? `Invalid preserveVerifyCachePath "${cachePath}"`;
      const prefix = `preserveVerifyCachePath "${cachePath}" `;
      const conciseReason = rawReason.startsWith(prefix)
        ? rawReason.slice(prefix.length)
        : rawReason;
      skippedCachePaths.push({ path: cachePath, reason: conciseReason });
    }
  }

  if (validCachePaths.length > 0) {
    mergedConfig.preserveVerifyCachePaths = validCachePaths;
  } else {
    delete mergedConfig.preserveVerifyCachePaths;
  }

  if (skippedCachePaths.length > 0) {
    const skippedDetails = skippedCachePaths
      .map((s) => `"${s.path}" (${s.reason})`)
      .join("; ");
    const keptNote =
      validCachePaths.length > 0
        ? ` Preserving valid cache path(s): ${validCachePaths.join(", ")}.`
        : "";
    const warningMsg = `Skipped Scout-suggested preserveVerifyCachePaths: ${skippedDetails}.${keptNote}`;
    host.appendAudit({
      type: "recovery_action",
      action: "skipped_suggested_verify_cache_paths",
      details: warningMsg,
    });
    host.emitAlert(warningMsg, "warning");
  }
}

export async function approveAndFreezeContract(
  host: ControllerHost,
  draft: ScoutDraft,
  overrides?: Partial<RunConfig>,
): Promise<SwarmRun> {
  const frozenRun = await host.withLock(async () => {
    const run = host.requireRun();
    if (run.status !== "contract_review") {
      throw new Error(
        `approveAndFreeze() requires contract_review status (current status: "${run.status}")`,
      );
    }

    const explicitPreserveVerifyCachePaths =
      overrides?.preserveVerifyCachePaths !== undefined ||
      run.config.preserveVerifyCachePaths !== undefined;

    const mergedConfig = resolveRunConfig({
      ...run.config,
      ...overrides,
      perMergeVerifyCommands:
        overrides?.perMergeVerifyCommands ??
        (run.config.perMergeVerifyCommands.length > 0
          ? run.config.perMergeVerifyCommands
          : draft.suggestedPerMergeVerifyCommands),
      finalVerifyCommands:
        overrides?.finalVerifyCommands ??
        (run.config.finalVerifyCommands.length > 0
          ? run.config.finalVerifyCommands
          : draft.suggestedFinalVerifyCommands),
      worktreeSetupCommand:
        overrides?.worktreeSetupCommand ??
        run.config.worktreeSetupCommand ??
        draft.suggestedWorktreeSetupCommand,
      preserveVerifyCachePaths:
        overrides?.preserveVerifyCachePaths ??
        run.config.preserveVerifyCachePaths ??
        draft.suggestedPreserveVerifyCachePaths,
    });

    const validation = validateScoutDraft(draft, mergedConfig.protectedPaths, {
      caseInsensitive: host.worktree.caseInsensitive,
      allowEmptyTasks: false,
    });
    if (!validation.ok) {
      throw new Error(`Invalid ScoutDraft: ${validation.errors.join("; ")}`);
    }
    if (validation.value.tasks.length === 0) {
      throw new Error("Cannot freeze a run with zero tasks");
    }

    await host.worktree.ensureGitExclude();
    await host.worktree.initIntegrationBranch(host.runId, run.baseCommit);
    const verifyWt = await host.worktree.ensureVerifyWorktree(
      host.runId,
      run.baseCommit,
    );

    await validateOrFilterVerifyCachePaths(
      host,
      verifyWt,
      mergedConfig,
      explicitPreserveVerifyCachePaths,
    );

    if (!mergedConfig.worktreeSetupCommand?.trim()) {
      const preFlight = await host.worktree.checkDependencyProvisioningPreFlight(
        mergedConfig,
        {
          baseCommit: run.baseCommit,
          targetSha: run.baseCommit,
          taskOwnedPaths: validation.value.tasks.flatMap((t) => t.ownedPaths),
        },
      );
      if (preFlight.blocked) {
        const detail =
          preFlight.reason ??
          "Worktree dependency provisioning requires worktreeSetupCommand";
        throw new Error(
          `Cannot freeze contract: ${detail}. Fix via /troop review ("Re-scout with feedback" to set suggestedWorktreeSetupCommand), or run /troop abort, configure via /troop configure set worktreeSetupCommand "<cmd>" --project, and re-run /troop plan.`,
        );
      }
    }

    const { sha256: contractHash } = host.store.writeContracts(
      validation.value.contractsMarkdown,
    );
    persistDraft(host, validation.value);

    const updatedRun = host.store.transaction(() => {
      const nextRun = host.store.updateRun({
        status: "running",
        pauseReason: null,
        contractVersion: 1,
        contractSha256: contractHash,
        expectedIntegrationSha: run.baseCommit,
        config: mergedConfig,
      });

      host.store.insertTasks(
        validation.value.tasks.map((t) => ({
          id: t.id,
          title: t.title,
          description: t.description,
          dependsOn: [...t.dependsOn],
          ownedPaths: [...t.ownedPaths],
          acceptanceCriteria: [...t.acceptanceCriteria],
          verifyCommands: t.verifyCommands ? [...t.verifyCommands] : undefined,
          skipPerMergeVerify: t.skipPerMergeVerify,
          skipVerifier: t.skipVerifier,
          proposalDepth: 0,
          leaseHeld: false,
          status: "pending",
          worktreeBranch: taskBranch(host.runId, t.id),
        })),
      );

      host.applyRecomputedStates();
      return nextRun;
    });

    host.pinFromStore(updatedRun, host.store.listTasks());
    await host.bridgeHost.install();

    host.appendAudit({
      type: "contract_frozen",
      contractVersion: 1,
      contractSha256: contractHash,
      taskCount: validation.value.tasks.length,
    });
    host.appendAudit({
      type: "run_status_changed",
      from: "contract_review",
      to: "running",
    });
    host.emitStateChange();
    return updatedRun;
  });

  await host.startLoop();
  return frozenRun;
}

export async function diagnoseRun(host: ControllerHost): Promise<ScoutDraft> {
  return host.withLock(async () => {
    const run = host.requireRun();
    if (
      run.status !== "paused" ||
      (run.pauseReason !== "final_verify_failed" &&
        run.pauseReason !== "verifier_escalation")
    ) {
      throw new Error(
        `diagnose() is only available when paused on final_verify_failed or verifier_escalation (current: ${run.status}/${run.pauseReason ?? "none"})`,
      );
    }

    const integrationSha =
      host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;
    return runScoutSession(host, {
      commitSha: integrationSha,
      goal: run.goal,
      mode: "diagnose",
      diagnosticOutput:
        host.getLastDiagnostic() ??
        "Final verification or verifier escalation failed.",
      existingTasks: host.store.listTasks(),
    });
  });
}

export async function applyDiagnosisDraft(
  host: ControllerHost,
  draft: ScoutDraft,
  opts?: ApplyDiagnosisOptions,
): Promise<TaskNode[]> {
  return host.withLock(async () => {
    const run = host.requireRun();
    const existingTasks = host.store.listTasks();
    const protectedPaths =
      host.getPinned()?.protectedPaths ?? run.config.protectedPaths;

    const validation = validateScoutDraft(draft, protectedPaths, {
      caseInsensitive: host.worktree.caseInsensitive,
      existingTaskIds: existingTasks.map((t) => t.id),
      allowEmptyTasks: false,
    });
    if (!validation.ok) {
      throw new Error(
        `Invalid diagnosis draft: ${validation.errors.join("; ")}`,
      );
    }
    if (validation.value.tasks.length === 0) {
      throw new Error("Diagnosis draft contains no remediation tasks");
    }

    const dependedOnWithinDraft = new Set<string>();
    for (const t of validation.value.tasks) {
      for (const dep of t.dependsOn) dependedOnWithinDraft.add(dep);
    }
    const leafIds = new Set(
      validation.value.tasks
        .filter((t) => !dependedOnWithinDraft.has(t.id))
        .map((t) => t.id),
    );

    const topo = computeTopologicalDepths(validation.value.tasks);
    const taskById = new Map(validation.value.tasks.map((t) => [t.id, t]));
    const orderedTasks = topo.topologicalOrder
      .map((id) => taskById.get(id)!)
      .filter(Boolean);

    let effectiveBeforeTaskId = opts?.beforeTaskId;
    const persistedEscalatedTaskId = host.store.getLastEscalatedTaskId();
    if (!effectiveBeforeTaskId && run.pauseReason === "verifier_escalation") {
      const existingMap = new Map(existingTasks.map((t) => [t.id, t]));
      if (
        persistedEscalatedTaskId &&
        existingMap.get(persistedEscalatedTaskId)?.status === "queued_for_merge"
      ) {
        effectiveBeforeTaskId = persistedEscalatedTaskId;
      } else {
        effectiveBeforeTaskId = existingTasks.find((t) =>
          isMergeEligible(t, existingMap),
        )?.id;
      }
    }

    const inserted = host.store.transaction(() => {
      const createdIds: string[] = [];
      for (const t of orderedTasks) {
        const created = host.store.addTask(
          {
            id: t.id,
            title: t.title,
            description: t.description,
            dependsOn: [...t.dependsOn],
            ownedPaths: [...t.ownedPaths],
            acceptanceCriteria: [...t.acceptanceCriteria],
            verifyCommands: t.verifyCommands
              ? [...t.verifyCommands]
              : undefined,
            skipPerMergeVerify: t.skipPerMergeVerify,
            skipVerifier: t.skipVerifier,
            status: "pending",
            leaseHeld: false,
            worktreeBranch: taskBranch(host.runId, t.id),
          },
          {
            beforeTaskId:
              effectiveBeforeTaskId && leafIds.has(t.id)
                ? effectiveBeforeTaskId
                : undefined,
            protectedPaths,
            caseInsensitive: host.worktree.caseInsensitive,
          },
        );
        createdIds.push(created.id);
      }
      host.applyRecomputedStates();
      return createdIds.map((id) => host.store.getTask(id)!);
    });

    if (
      effectiveBeforeTaskId &&
      effectiveBeforeTaskId === persistedEscalatedTaskId
    ) {
      host.store.setLastEscalatedTaskId(null);
    }

    for (const task of inserted) {
      host.pinTaskFlags(task);
      host.appendAudit({
        type: "task_added",
        taskId: task.id,
        title: task.title,
        beforeTaskId:
          effectiveBeforeTaskId && leafIds.has(task.id)
            ? effectiveBeforeTaskId
            : undefined,
      });
    }

    host.emitStateChange();
    return inserted;
  });
}

export function listStaleTasksForAmendment(host: ControllerHost): TaskNode[] {
  const run = host.requireRun();
  const nextVersion = run.contractVersion + 1;
  return host.store
    .listTasks()
    .filter(
      (t) =>
        (t.status === "queued_for_merge" ||
          (t.status === "ready" && t.leaseHeld)) &&
        (t.activeContractVersion ?? 0) < nextVersion,
    );
}

function assertAmendmentPreconditions(
  host: ControllerHost,
  actionName: "draftAmendment" | "applyAmendment",
): { run: SwarmRun; tasks: TaskNode[] } {
  const run = host.requireRun();
  if (run.status !== "paused") {
    throw new Error(
      `${actionName}() requires a paused run (current status: "${run.status}"). Run /troop pause first.`,
    );
  }
  if (run.contractVersion < 1) {
    throw new Error(
      actionName === "draftAmendment"
        ? "Cannot draft an amendment before contract freeze"
        : "Cannot apply an amendment before contract freeze",
    );
  }
  const tasks = host.store.listTasks();
  const activeTasks = tasks.filter(
    (t) => t.status === "running" || t.status === "verifying",
  );
  if (activeTasks.length > 0) {
    throw new Error(
      `Cannot ${actionName === "draftAmendment" ? "draft" : "apply"} amendment while active tasks are still running/verifying: ${activeTasks.map((t) => t.id).join(", ")}`,
    );
  }
  return { run, tasks };
}

export async function draftContractAmendment(
  host: ControllerHost,
  feedback?: string,
): Promise<ContractAmendmentDraft> {
  return host.withLock(async () => {
    const { run, tasks } = assertAmendmentPreconditions(host, "draftAmendment");

    const currentContracts = verifyPinnedContractsLocked(host);
    const staleTaskIds = listStaleTasksForAmendment(host).map((t) => t.id);
    const contractBlockers = host.store.listPendingContractBlockers();
    const blackboardEntries = host.store.readBlackboard({
      includeProvisional: false,
    });
    const integrationSha =
      host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;
    const protectedPaths =
      host.getPinned()?.protectedPaths ?? run.config.protectedPaths;
    const lastDiagnostic = host.getLastDiagnostic();

    const combinedFeedback = [
      feedback?.trim() || "",
      lastDiagnostic && contractBlockers.length === 0
        ? `Last diagnostic:\n${lastDiagnostic}`
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const prompt = buildAmendScoutPrompt({
      run,
      contractsMarkdown: currentContracts,
      contractBlockers,
      tasks,
      staleTaskIds,
      blackboardEntries,
      subdirPrefix: host.worktree.subdirPrefix,
      feedback: combinedFeedback || undefined,
      protectedPaths,
    });

    const structuredOutput = await runScoutDelegation(host, {
      commitSha: integrationSha,
      nodePrefix: "amend",
      label: "troop amend scout",
      prompt,
      outputSchema: CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA,
      errorPrefix: "troop-scout (amend)",
    });

    const validated = parseAndValidateContractAmendmentDraft(
      structuredOutput,
      currentContracts,
      tasks.map((t) => t.id),
      staleTaskIds,
      { protectedPaths, caseInsensitive: host.worktree.caseInsensitive },
    );
    if (!validated.ok) {
      throw new Error(
        `troop-scout returned invalid ContractAmendmentDraft: ${validated.errors.join("; ")}`,
      );
    }
    return validated.value;
  });
}

export async function applyContractAmendment(
  host: ControllerHost,
  draft: ContractAmendmentDraft,
  opts?: ApplyAmendmentOptions,
): Promise<ApplyAmendmentResult> {
  return host.withLock(async () => {
    const { run, tasks: existingTasks } = assertAmendmentPreconditions(
      host,
      "applyAmendment",
    );

    const currentContracts = verifyPinnedContractsLocked(host);
    const staleTasks = listStaleTasksForAmendment(host);
    const staleTaskIds = staleTasks.map((t) => t.id);
    const staleTaskIdSet = new Set(staleTaskIds);
    const protectedPaths =
      host.getPinned()?.protectedPaths ?? run.config.protectedPaths;

    const validatedRes = parseAndValidateContractAmendmentDraft(
      draft,
      currentContracts,
      existingTasks.map((t) => t.id),
      staleTaskIds,
      { protectedPaths, caseInsensitive: host.worktree.caseInsensitive },
    );
    if (!validatedRes.ok) {
      throw new Error(
        `Invalid ContractAmendmentDraft: ${validatedRes.errors.join("; ")}`,
      );
    }
    const validated = validatedRes.value;

    let whitelistSet: Set<string>;
    if (opts?.whitelistedTaskIds !== undefined) {
      for (const id of opts.whitelistedTaskIds) {
        if (!staleTaskIdSet.has(id)) {
          throw new Error(
            `Cannot whitelist "${id}": task is not in the stale in-progress task set (${staleTaskIds.join(", ") || "none"})`,
          );
        }
      }
      whitelistSet = new Set(opts.whitelistedTaskIds);
    } else {
      whitelistSet = new Set(
        validated.staleTaskDispositions
          .filter((d) => d.action === "whitelist")
          .map((d) => d.taskId),
      );
    }

    const fromVersion = run.contractVersion;
    const toVersion = fromVersion + 1;
    const expectedIntegrationSha =
      host.getPinned()?.expectedIntegrationSha ?? run.expectedIntegrationSha;

    // Roll back every non-whitelisted stale task's worktree BEFORE SQLite commit.
    for (const task of staleTasks.filter((t) => !whitelistSet.has(t.id))) {
      await host.worktree.rollbackWorkerWorktree(
        host.runId,
        task.id,
        expectedIntegrationSha,
      );
    }

    const { sha256: newContractSha } = host.store.writeContracts(
      validated.amendedContractsMarkdown,
    );

    const topo = computeTopologicalDepths(validated.reconciliationTasks);
    const recById = new Map(
      validated.reconciliationTasks.map((t) => [t.id, t]),
    );
    const orderedRec = topo.topologicalOrder
      .map((id) => recById.get(id)!)
      .filter(Boolean);

    const now = nowIso();
    const amendmentNote = `Contract amended v${fromVersion} -> v${toVersion}: ${validated.summary}`;

    const txResult = host.store.transaction(() => {
      const updatedRun = host.store.updateRun({
        contractVersion: toVersion,
        contractSha256: newContractSha,
      });
      const resolvedBlockersCount = host.store.resolveContractBlockers();

      host.store.postBlackboardEntry({
        taskId: "controller",
        kind: "decision",
        status: "committed",
        summary: amendmentNote.slice(0, 2048),
      });

      const addedTaskIds: string[] = [];
      for (const t of orderedRec) {
        const created = host.store.addTask(
          {
            id: t.id,
            title: t.title,
            description: t.description,
            dependsOn: [...t.dependsOn],
            ownedPaths: [...t.ownedPaths],
            acceptanceCriteria: [...t.acceptanceCriteria],
            verifyCommands: t.verifyCommands
              ? [...t.verifyCommands]
              : undefined,
            skipPerMergeVerify: t.skipPerMergeVerify,
            skipVerifier: t.skipVerifier,
            proposalDepth: 0,
            leaseHeld: false,
            status: "pending",
            worktreeBranch: taskBranch(host.runId, t.id),
          },
          { protectedPaths, caseInsensitive: host.worktree.caseInsensitive },
        );
        addedTaskIds.push(created.id);
      }

      const whitelistedTaskIds: string[] = [];
      const resetTaskIds: string[] = [];
      const resetAttemptRecords: Array<{
        taskId: string;
        attempt: number;
        ownedPaths: string[];
        hadLease: boolean;
      }> = [];

      for (const task of staleTasks) {
        if (whitelistSet.has(task.id)) {
          host.store.updateTask(task.id, { activeContractVersion: toVersion });
          whitelistedTaskIds.push(task.id);
        } else {
          const attemptNum = nextAttemptNumber(task);
          resetStaleContractTaskInTx(
            host.store,
            task,
            attemptNum,
            fromVersion,
            expectedIntegrationSha,
            amendmentNote,
            amendmentNote,
            now,
          );
          resetTaskIds.push(task.id);
          resetAttemptRecords.push({
            taskId: task.id,
            attempt: attemptNum,
            ownedPaths: [...task.ownedPaths],
            hadLease: task.leaseHeld,
          });
        }
      }

      host.applyRecomputedStates();

      return {
        run: updatedRun,
        addedTasks: addedTaskIds.map((id) => host.store.getTask(id)!),
        whitelistedTaskIds,
        resetTaskIds,
        resolvedBlockersCount,
        resetAttemptRecords,
      };
    });

    host.pinFromStore(txResult.run, host.store.listTasks());

    host.appendAudit({
      type: "contract_amended",
      fromVersion,
      toVersion,
      contractSha256: newContractSha,
      summary: validated.summary,
      addedTaskIds: txResult.addedTasks.map((t) => t.id),
      whitelistedTaskIds: txResult.whitelistedTaskIds,
      resetTaskIds: txResult.resetTaskIds,
      resolvedBlockersCount: txResult.resolvedBlockersCount,
    });

    for (const task of txResult.addedTasks) {
      host.appendAudit({
        type: "task_added",
        taskId: task.id,
        title: task.title,
      });
    }
    for (const rec of txResult.resetAttemptRecords) {
      host.appendAudit({
        type: "attempt_recorded",
        taskId: rec.taskId,
        attempt: rec.attempt,
        outcome: "contract_blocked",
        summary: amendmentNote,
      });
      if (rec.hadLease) {
        host.appendAudit({
          type: "lease_released",
          taskId: rec.taskId,
          ownedPaths: rec.ownedPaths,
          reason: `contract_amended_v${toVersion}`,
        });
      }
    }

    host.emitStateChange();

    return {
      run: txResult.run,
      addedTasks: txResult.addedTasks,
      whitelistedTaskIds: txResult.whitelistedTaskIds,
      resetTaskIds: txResult.resetTaskIds,
      resolvedBlockersCount: txResult.resolvedBlockersCount,
    };
  });
}
