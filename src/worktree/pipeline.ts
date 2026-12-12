import fs from "node:fs/promises";
import path from "node:path";
import { assertValidId } from "../config.ts";
import { isPathOwned, isPathProtected } from "../paths.ts";
import type { RunConfig } from "../types.ts";
import {
  attemptRef,
  commitWithHygiene,
  findAllMatchingSyntheticPaths,
  gitExec,
  integrationRef,
  isWithinDirectory,
  parseRawDiffZ,
  parseStatusPorcelainZ,
  resolveFallbackIdentityArgs,
  runShellCommand,
  taskRef,
  truncateUtf8,
} from "./git.ts";
import {
  DEFAULT_CONFLICT_SUMMARY_MAX_BYTES,
  type AdvanceCasResult,
  type CreateCandidateCommitOptions,
  type CreateCandidateCommitResult,
  type InScopeEntry,
  type ResetVerifyWorktreeOptions,
  type RestoreInScopeResult,
  type RunVerifyCommandsOptions,
  type RunVerifyCommandsResult,
  type ScopeCheckResult,
  type ScopeViolation,
  type SnapshotWorkerOptions,
  type SnapshotWorkerResult,
  type VerifyCommandResult,
} from "./types.ts";

export interface WorktreePipelineHost {
  readonly repoRoot: string;
  readonly caseInsensitive: boolean;
  workerWorktreePath(runId: string, taskId: string): string;
  commandCwd(worktreePath: string): string;
  getSyntheticPaths(worktreePath: string): string[];
  resetVerifyWorktree(
    runId: string,
    targetSha: string,
    config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">,
    opts?: ResetVerifyWorktreeOptions,
  ): Promise<string>;
}

async function getDirtyPathsExcludingSynthetic(
  host: Pick<WorktreePipelineHost, "caseInsensitive" | "getSyntheticPaths">,
  wtPath: string,
): Promise<{ dirtyPaths: string[]; untrackedSyntheticPaths: string[] }> {
  const syntheticSet = new Set(host.getSyntheticPaths(wtPath));
  const statusOut = (
    await gitExec(wtPath, ["status", "--porcelain=v1", "-z", "-uall"])
  ).stdout;
  const entries = parseStatusPorcelainZ(statusOut);

  const dirtyPaths: string[] = [];
  const untrackedSyntheticSet = new Set<string>();

  for (const entry of entries) {
    const isUntracked =
      entry.indexStatus === "?" && entry.worktreeStatus === "?";
    if (isUntracked) {
      const matched = findAllMatchingSyntheticPaths(
        entry.path,
        syntheticSet,
        host.caseInsensitive,
      );
      if (matched.length > 0) {
        for (const sp of matched) {
          untrackedSyntheticSet.add(sp);
        }
        continue;
      }
    }
    dirtyPaths.push(entry.path);
  }

  return {
    dirtyPaths,
    untrackedSyntheticPaths: [...untrackedSyntheticSet],
  };
}

// ---------------------------------------------------------------------------
// Step 0: Worker Snapshot & Commit Hygiene
// ---------------------------------------------------------------------------

export async function snapshotWorkerWorktree(
  host: WorktreePipelineHost,
  opts: SnapshotWorkerOptions,
): Promise<SnapshotWorkerResult> {
  assertValidId(opts.runId, "runId");
  assertValidId(opts.taskId, "taskId");

  const wtPath = host.workerWorktreePath(opts.runId, opts.taskId);
  const expectedRef = taskRef(opts.runId, opts.taskId);

  // 1. Assert HEAD is attached to refs/heads/troop/<runId>/tasks/<taskId>.
  const symRes = await gitExec(wtPath, ["symbolic-ref", "-q", "HEAD"], {
    allowFailure: true,
  });
  const actualRef = symRes.code === 0 ? symRes.stdout.trim() : "";
  if (symRes.code !== 0 || actualRef !== expectedRef) {
    const headRes = await gitExec(wtPath, ["rev-parse", "--short", "HEAD"], {
      allowFailure: true,
    });
    const currentDesc = actualRef || "(detached HEAD)";
    const headShort = headRes.code === 0 ? headRes.stdout.trim() : "<unborn>";
    return {
      ok: false,
      outcome: "worker_error",
      reason: "wrong_branch",
      summary: `Worker worktree HEAD is on ${currentDesc} (${headShort}); expected ${expectedRef}`,
    };
  }

  const headBeforeCommit = (
    await gitExec(wtPath, ["rev-parse", "HEAD"])
  ).stdout.trim();

  // 2. Assert attemptBaseSha is an ancestor of HEAD.
  const resolvedAttemptBase = (
    await gitExec(host.repoRoot, [
      "rev-parse",
      "--verify",
      `${opts.attemptBaseSha}^{commit}`,
    ])
  ).stdout.trim();

  const isAnc = await gitExec(
    wtPath,
    ["merge-base", "--is-ancestor", resolvedAttemptBase, "HEAD"],
    { allowFailure: true },
  );
  if (isAnc.code !== 0) {
    return {
      ok: false,
      outcome: "worker_error",
      reason: "history_rewritten",
      summary: `attemptBaseSha ${resolvedAttemptBase.slice(0, 12)} is not an ancestor of worker HEAD ${headBeforeCommit.slice(0, 12)}`,
      workerHeadSha: headBeforeCommit,
    };
  }

  // 3. Auto-commit dirty working tree excluding untracked non-ignored syntheticPaths.
  const { dirtyPaths, untrackedSyntheticPaths } =
    await getDirtyPathsExcludingSynthetic(host, wtPath);
  let autoCommitted = false;

  if (dirtyPaths.length > 0) {
    const addArgs = ["add", "-A", "--", "."];
    for (const sp of untrackedSyntheticPaths) {
      addArgs.push(`:(exclude,top)${sp}`);
    }
    await gitExec(wtPath, addArgs);

    // Defensively unstage any untracked synthetic path that might have been staged by the worker.
    for (const sp of host.getSyntheticPaths(wtPath)) {
      const inHead = await gitExec(wtPath, ["ls-tree", "HEAD", "--", sp], {
        allowFailure: true,
      });
      if (inHead.code === 0 && inHead.stdout.trim().length === 0) {
        await gitExec(wtPath, ["reset", "-q", "HEAD", "--", sp], {
          allowFailure: true,
        });
      }
    }

    const cachedQuiet = await gitExec(wtPath, ["diff", "--cached", "--quiet"], {
      allowFailure: true,
    });
    if (cachedQuiet.code === 1) {
      await commitWithHygiene(wtPath, `pi-troop: snapshot ${opts.taskId}`);
      autoCommitted = true;
    }
  }

  const workerHeadSha = (
    await gitExec(wtPath, ["rev-parse", "HEAD"])
  ).stdout.trim();
  const resolvedExpectedInt = (
    await gitExec(host.repoRoot, [
      "rev-parse",
      "--verify",
      `${opts.expectedIntegrationSha}^{commit}`,
    ])
  ).stdout.trim();
  const mergeBaseSha = (
    await gitExec(host.repoRoot, [
      "merge-base",
      resolvedExpectedInt,
      workerHeadSha,
    ])
  ).stdout.trim();

  // 4. Optional no-op retry guard when caller supplies lastFailedAttempt context.
  if (
    opts.lastFailedAttempt &&
    workerHeadSha === resolvedAttemptBase &&
    opts.lastFailedAttempt.verifiedIntegrationSha === resolvedExpectedInt &&
    (opts.contractVersion === undefined ||
      opts.lastFailedAttempt.contractVersion === undefined ||
      opts.contractVersion === opts.lastFailedAttempt.contractVersion)
  ) {
    return {
      ok: false,
      outcome: "worker_error",
      reason: "noop_retry",
      summary: `Retry made no changes atop ${resolvedAttemptBase.slice(0, 12)} against unchanged integration tip ${resolvedExpectedInt.slice(0, 12)}`,
      workerHeadSha,
      mergeBaseSha,
    };
  }

  const diffQuiet = await gitExec(
    host.repoRoot,
    ["diff", "--quiet", `${mergeBaseSha}..${workerHeadSha}`],
    { allowFailure: true },
  );
  if (diffQuiet.code > 1) {
    throw new Error(`git diff --quiet failed: ${diffQuiet.stderr.trim()}`);
  }

  return {
    ok: true,
    workerHeadSha,
    mergeBaseSha,
    hasDiff: diffQuiet.code === 1,
    autoCommitted,
  };
}

// ---------------------------------------------------------------------------
// Step 1: Strict Scope Check, Attempt Pinning & In-Scope Pre-Restoration
// ---------------------------------------------------------------------------

function validateSymlinkTarget(
  caseInsensitive: boolean,
  linkPath: string,
  target: string,
  protectedPaths: readonly string[],
): ScopeViolation | null {
  if (
    target.length === 0 ||
    target.includes("\0") ||
    target.startsWith("/") ||
    /^[a-zA-Z]:[\\/]/.test(target)
  ) {
    return {
      path: linkPath,
      reason: "symlink_escape",
      detail: `Symlink "${linkPath}" targets "${target}" outside repository root`,
    };
  }

  const posixTarget = target.replace(/\\/g, "/");
  const linkDir = path.posix.dirname(linkPath);
  const joined = linkDir === "." ? posixTarget : `${linkDir}/${posixTarget}`;
  const normalized = path.posix.normalize(joined).replace(/\/+$/, "");

  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/")
  ) {
    return {
      path: linkPath,
      reason: "symlink_escape",
      detail: `Symlink "${linkPath}" -> "${target}" resolves outside repository root ("${normalized}")`,
    };
  }

  if (
    normalized !== "." &&
    normalized !== "" &&
    isPathProtected(normalized, protectedPaths, { caseInsensitive })
  ) {
    return {
      path: linkPath,
      reason: "symlink_protected",
      detail: `Symlink "${linkPath}" -> "${target}" resolves to protected path "${normalized}"`,
    };
  }

  return null;
}

export async function checkScope(
  repoRoot: string,
  caseInsensitive: boolean,
  mergeBaseSha: string,
  headSha: string,
  ownedPaths: readonly string[],
  protectedPaths: readonly string[],
): Promise<ScopeCheckResult> {
  const rawOut = (
    await gitExec(repoRoot, [
      "diff",
      "--raw",
      "-z",
      "--no-renames",
      `${mergeBaseSha}..${headSha}`,
    ])
  ).stdout;
  const entries = parseRawDiffZ(rawOut);
  const matchOpts = { caseInsensitive };

  const violations: ScopeViolation[] = [];
  const inScopeEntries: InScopeEntry[] = [];

  for (const entry of entries) {
    if (entry.newMode === "160000" || entry.oldMode === "160000") {
      violations.push({
        path: entry.path,
        reason: "submodule",
        detail: `Submodule/gitlink modification (mode 160000) is forbidden at "${entry.path}"`,
      });
      continue;
    }
    if (isPathProtected(entry.path, protectedPaths, matchOpts)) {
      violations.push({
        path: entry.path,
        reason: "protected_path",
        detail: `Path "${entry.path}" matches protectedPaths`,
      });
      continue;
    }
    if (!isPathOwned(entry.path, ownedPaths, matchOpts)) {
      violations.push({
        path: entry.path,
        reason: "out_of_scope",
        detail: `Path "${entry.path}" is not covered by task.ownedPaths`,
      });
      continue;
    }
    if (entry.newMode === "120000" && entry.status !== "D") {
      const targetRaw = (
        await gitExec(repoRoot, ["cat-file", "blob", entry.newSha])
      ).stdout;
      const symlinkViolation = validateSymlinkTarget(
        caseInsensitive,
        entry.path,
        targetRaw,
        protectedPaths,
      );
      if (symlinkViolation) {
        violations.push(symlinkViolation);
        continue;
      }
    }

    const normalizedStatus: "A" | "M" | "D" =
      entry.status === "A" ? "A" : entry.status === "D" ? "D" : "M";
    inScopeEntries.push({ path: entry.path, status: normalizedStatus });
  }

  return {
    ok: violations.length === 0,
    entries,
    violations,
    inScopeEntries,
  };
}

export async function pinAttemptRef(
  repoRoot: string,
  runId: string,
  taskId: string,
  attempt: number,
  sha: string,
): Promise<string> {
  const ref = attemptRef(runId, taskId, attempt);
  const resolvedSha = (
    await gitExec(repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`])
  ).stdout.trim();
  await gitExec(repoRoot, ["update-ref", ref, resolvedSha]);
  return ref;
}

export async function restoreInScopeEdits(
  host: Pick<WorktreePipelineHost, "repoRoot" | "getSyntheticPaths">,
  wtPath: string,
  attemptBaseSha: string,
  attemptRefName: string,
  inScopeEntries: readonly InScopeEntry[],
): Promise<RestoreInScopeResult> {
  if (inScopeEntries.length === 0) {
    return { restored: true, restoredPaths: [] };
  }

  const amPaths: string[] = [];
  const dPaths: string[] = [];
  for (const entry of inScopeEntries) {
    if (entry.status === "D") dPaths.push(entry.path);
    else amPaths.push(entry.path);
  }

  try {
    const headSha = (
      await gitExec(wtPath, ["rev-parse", "HEAD"])
    ).stdout.trim();
    const resolvedBase = (
      await gitExec(host.repoRoot, [
        "rev-parse",
        "--verify",
        `${attemptBaseSha}^{commit}`,
      ])
    ).stdout.trim();
    if (headSha !== resolvedBase) {
      throw new Error(
        `Worktree HEAD (${headSha}) does not match attemptBaseSha (${resolvedBase})`,
      );
    }

    if (amPaths.length > 0) {
      await gitExec(wtPath, [
        "restore",
        `--source=${attemptRefName}`,
        "--worktree",
        "--",
        ...amPaths,
      ]);
    }

    const wtReal = await fs.realpath(wtPath);
    for (const rel of dPaths) {
      const fullPath = path.resolve(wtReal, rel);
      if (fullPath === wtReal || !isWithinDirectory(fullPath, wtReal)) {
        throw new Error(`Refusing to unlink path outside worktree: "${rel}"`);
      }
      await fs.rm(fullPath, { force: true });
    }

    return {
      restored: true,
      restoredPaths: inScopeEntries.map((e) => e.path),
    };
  } catch (err: unknown) {
    await gitExec(wtPath, ["checkout", "--force", "HEAD", "--", "."], {
      allowFailure: true,
    });
    const cleanArgs = ["clean", "-fd"];
    for (const sp of host.getSyntheticPaths(wtPath)) {
      cleanArgs.push("-e", `/${sp}`);
    }
    await gitExec(wtPath, cleanArgs, { allowFailure: true });
    return {
      restored: false,
      restoredPaths: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ---------------------------------------------------------------------------
// Step 2: Candidate Squash Merge in <verifyWt>
// ---------------------------------------------------------------------------

async function buildConflictSummary(
  repoRoot: string,
  verifyPath: string,
  expectedIntegrationSha: string,
  workerHeadSha: string,
  conflictingPaths: readonly string[],
  mergeStdout: string,
  mergeStderr: string,
): Promise<string> {
  const sections: string[] = [];
  const mergeMsg = [mergeStdout.trim(), mergeStderr.trim()]
    .filter(Boolean)
    .join("\n");
  if (mergeMsg) {
    sections.push(`Merge output:\n${mergeMsg}`);
  }
  if (conflictingPaths.length > 0) {
    sections.push(
      `Conflicting paths:\n${conflictingPaths.map((p) => `- ${p}`).join("\n")}`,
    );
    for (const rel of conflictingPaths.slice(0, 8)) {
      try {
        const content = await fs.readFile(path.join(verifyPath, rel), "utf8");
        const snippet = truncateUtf8(content, 2048);
        sections.push(
          `Conflict file "${rel}":\n${snippet.text}${snippet.truncated ? "\n...(truncated)" : ""}`,
        );
      } catch {
        // File may be delete/modify conflict and absent on disk.
      }
    }
    const mbRes = await gitExec(
      repoRoot,
      ["merge-base", expectedIntegrationSha, workerHeadSha],
      { allowFailure: true },
    );
    if (mbRes.code === 0) {
      const mb = mbRes.stdout.trim();
      const incomingRes = await gitExec(
        repoRoot,
        ["diff", `${mb}..${workerHeadSha}`, "--", ...conflictingPaths],
        { allowFailure: true },
      );
      if (incomingRes.code === 0 && incomingRes.stdout.trim()) {
        const inc = truncateUtf8(incomingRes.stdout, 4096);
        sections.push(
          `Incoming worker diff:\n${inc.text}${inc.truncated ? "\n...(truncated)" : ""}`,
        );
      }
    }
  }
  const combined = sections.join("\n\n") || "3-way squash merge conflict";
  const bounded = truncateUtf8(combined, DEFAULT_CONFLICT_SUMMARY_MAX_BYTES);
  return bounded.truncated ? `${bounded.text}\n...(truncated)` : bounded.text;
}

export async function createCandidateCommit(
  host: WorktreePipelineHost,
  opts: CreateCandidateCommitOptions,
): Promise<CreateCandidateCommitResult> {
  assertValidId(opts.runId, "runId");
  assertValidId(opts.taskId, "taskId");

  const resetVerify = () =>
    host.resetVerifyWorktree(opts.runId, opts.expectedIntegrationSha, opts.config, {
      baseCommit: opts.baseCommit,
    });

  const verifyPath = await resetVerify();

  const identityArgs = await resolveFallbackIdentityArgs(verifyPath);
  const mergeRes = await gitExec(
    verifyPath,
    [
      ...identityArgs,
      "-c",
      "merge.renames=false",
      "merge",
      "--squash",
      "--no-commit",
      opts.workerHeadSha,
    ],
    { allowFailure: true },
  );

  const unmergedRes = await gitExec(
    verifyPath,
    ["diff", "--name-only", "--diff-filter=U", "-z"],
    { allowFailure: true },
  );
  const conflictingPaths = unmergedRes.stdout
    .split("\0")
    .map((s) => s.trim())
    .filter(Boolean);

  if (
    mergeRes.code !== 0 &&
    mergeRes.code !== 1 &&
    conflictingPaths.length === 0
  ) {
    await resetVerify();
    throw new Error(
      `git merge --squash --no-commit failed (code ${mergeRes.code}): ${mergeRes.stderr.trim() || mergeRes.stdout.trim() || "unknown error"}`,
    );
  }

  if (mergeRes.code !== 0 || conflictingPaths.length > 0) {
    const summary = await buildConflictSummary(
      host.repoRoot,
      verifyPath,
      opts.expectedIntegrationSha,
      opts.workerHeadSha,
      conflictingPaths,
      mergeRes.stdout,
      mergeRes.stderr,
    );
    await resetVerify();
    return { status: "conflict", summary, conflictingPaths };
  }

  const cachedQuiet = await gitExec(verifyPath, ["diff", "--cached", "--quiet"], {
    allowFailure: true,
  });
  if (cachedQuiet.code === 0) {
    await resetVerify();
    return {
      status: "empty",
      summary: "Squash merge produced no changes relative to integration tip",
    };
  }

  await commitWithHygiene(verifyPath, `pi-troop: integrate ${opts.taskId}`);
  const candidateCommitSha = (
    await gitExec(verifyPath, ["rev-parse", "HEAD"])
  ).stdout.trim();

  const scope = await checkScope(
    host.repoRoot,
    host.caseInsensitive,
    opts.expectedIntegrationSha,
    candidateCommitSha,
    opts.ownedPaths,
    opts.protectedPaths,
  );
  if (!scope.ok) {
    await resetVerify();
    return {
      status: "scope_violation",
      violations: scope.violations,
      summary: scope.violations.map((v) => v.detail).join("; "),
    };
  }

  const diffRes = await gitExec(host.repoRoot, [
    "diff",
    `${opts.expectedIntegrationSha}..${candidateCommitSha}`,
  ]);
  const boundedDiff = truncateUtf8(diffRes.stdout, 256 * 1024);

  return {
    status: "ok",
    candidateCommitSha,
    diffText: boundedDiff.text,
  };
}

// ---------------------------------------------------------------------------
// Step 3 & Step 5: Verify Commands & Atomic CAS Ref Advancement
// ---------------------------------------------------------------------------

export async function runVerifyCommands(
  host: Pick<
    WorktreePipelineHost,
    "caseInsensitive" | "commandCwd" | "getSyntheticPaths"
  >,
  worktreePath: string,
  commands: readonly string[],
  opts?: RunVerifyCommandsOptions,
): Promise<RunVerifyCommandsResult> {
  const cwd = host.commandCwd(worktreePath);
  const results: VerifyCommandResult[] = [];

  for (const command of commands) {
    const res = await runShellCommand(command, cwd, opts);
    results.push(res);
    if (res.exitCode !== 0 || res.aborted) {
      const { dirtyPaths } = await getDirtyPathsExcludingSynthetic(
        host,
        worktreePath,
      );
      return { ok: false, results, failedCommand: res, dirtyPaths };
    }
  }

  const { dirtyPaths } = await getDirtyPathsExcludingSynthetic(
    host,
    worktreePath,
  );
  return { ok: dirtyPaths.length === 0, results, dirtyPaths };
}

export async function advanceIntegrationRefCas(
  repoRoot: string,
  runId: string,
  candidateCommitSha: string,
  expectedIntegrationSha: string,
): Promise<AdvanceCasResult> {
  assertValidId(runId, "runId");
  const ref = integrationRef(runId);
  const res = await gitExec(
    repoRoot,
    ["update-ref", ref, candidateCommitSha, expectedIntegrationSha],
    { allowFailure: true },
  );
  if (res.code === 0) {
    return { ok: true };
  }
  return {
    ok: false,
    error: res.stderr.trim() || `CAS update-ref failed for ${ref}`,
  };
}
