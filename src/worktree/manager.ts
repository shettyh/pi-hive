import fs from "node:fs/promises";
import path from "node:path";
import { assertValidId, sha256 } from "../config.ts";
import type { RunConfig } from "../types.ts";
import {
  checkDependencyProvisioningPreFlight,
  detectDependencyTraps,
  hasDependencyManifestDivergence,
  isPreservableVerifyCachePath,
  provisionWorktreeDeps,
  resetVerifyWorktree,
} from "./deps.ts";
import {
  applyIntegration,
  canonicalKey,
  getCurrentBranch,
  gitExec,
  integrationRef,
  isWithinDirectory,
  isWorkingTreeClean,
  normalizePosixRelPath,
  pathExists,
  resolveWorktreeCacheRoot,
  taskBranch,
  taskRef,
  truncateUtf8,
} from "./git.ts";
import {
  advanceIntegrationRefCas,
  checkScope,
  createCandidateCommit,
  pinAttemptRef,
  restoreInScopeEdits,
  runVerifyCommands,
  snapshotWorkerWorktree,
} from "./pipeline.ts";
import {
  DEFAULT_DIFF_MAX_BYTES,
  type AdvanceCasResult,
  type AdvanceCleanWorktreeResult,
  type ApplyIntegrationMode,
  type ApplyIntegrationResult,
  type CreateCandidateCommitOptions,
  type CreateCandidateCommitResult,
  type DependencyPreFlightResult,
  type DependencyTrapReport,
  type DiffStatAndPatchResult,
  type InScopeEntry,
  type ProvisionDepsOptions,
  type ProvisionDepsResult,
  type RepoContext,
  type ResetVerifyWorktreeOptions,
  type RestoreInScopeResult,
  type RunVerifyCommandsOptions,
  type RunVerifyCommandsResult,
  type ScopeCheckResult,
  type SnapshotWorkerOptions,
  type SnapshotWorkerResult,
  type WorktreeManagerOptions,
} from "./types.ts";

export class WorktreeManager {
  readonly repoRoot: string;
  readonly gitCommonDir: string;
  readonly subdirPrefix: string;
  readonly headCommit: string;
  readonly caseInsensitive: boolean;
  readonly cacheRoot: string;
  readonly repoHash: string;

  private readonly syntheticPathsByWorktree = new Map<string, Set<string>>();

  constructor(context: RepoContext) {
    this.repoRoot = context.repoRoot;
    this.gitCommonDir = context.gitCommonDir;
    this.subdirPrefix = context.subdirPrefix;
    this.headCommit = context.headCommit;
    this.caseInsensitive = context.caseInsensitive;
    this.cacheRoot = context.cacheRoot;
    this.repoHash = context.repoHash;
  }

  static async create(
    cwd: string,
    options?: WorktreeManagerOptions,
  ): Promise<WorktreeManager> {
    const resolvedCwd = path.resolve(cwd);
    const topRaw = (
      await gitExec(resolvedCwd, ["rev-parse", "--show-toplevel"])
    ).stdout.trim();
    const repoRoot = await fs.realpath(topRaw);

    const commonRaw = (
      await gitExec(resolvedCwd, ["rev-parse", "--git-common-dir"])
    ).stdout.trim();
    const gitCommonDir = await fs.realpath(
      path.resolve(resolvedCwd, commonRaw),
    );

    const prefixRaw = (
      await gitExec(resolvedCwd, ["rev-parse", "--show-prefix"])
    ).stdout.trim();
    const subdirPrefix = normalizePosixRelPath(prefixRaw);

    const headCommit = (
      await gitExec(repoRoot, ["rev-parse", "HEAD"])
    ).stdout.trim();

    const ignoreCaseRes = await gitExec(
      repoRoot,
      ["config", "--bool", "core.ignorecase"],
      { allowFailure: true },
    );
    const caseInsensitive =
      ignoreCaseRes.code === 0 &&
      ignoreCaseRes.stdout.trim().toLowerCase() === "true";

    const cacheRoot = options?.cacheRoot
      ? path.resolve(options.cacheRoot)
      : resolveWorktreeCacheRoot();
    const repoHash = sha256(gitCommonDir).slice(0, 16);

    return new WorktreeManager({
      repoRoot,
      gitCommonDir,
      subdirPrefix,
      headCommit,
      caseInsensitive,
      cacheRoot,
      repoHash,
    });
  }

  // -------------------------------------------------------------------------
  // Layout & Exclude Helpers
  // -------------------------------------------------------------------------

  runWorktreeRoot(runId: string): string {
    assertValidId(runId, "runId");
    return path.join(this.cacheRoot, this.repoHash, runId);
  }

  scoutWorktreePath(runId: string): string {
    return path.join(this.runWorktreeRoot(runId), "scout");
  }

  verifyWorktreePath(runId: string): string {
    return path.join(this.runWorktreeRoot(runId), "verify");
  }

  workerWorktreePath(runId: string, taskId: string): string {
    assertValidId(taskId, "taskId");
    return path.join(this.runWorktreeRoot(runId), "tasks", taskId);
  }

  commandCwd(worktreePath: string): string {
    return this.subdirPrefix
      ? path.join(worktreePath, this.subdirPrefix)
      : worktreePath;
  }

  async ensureGitExclude(): Promise<string> {
    const excludeRaw = (
      await gitExec(this.repoRoot, ["rev-parse", "--git-path", "info/exclude"])
    ).stdout.trim();
    const excludePath = path.resolve(this.repoRoot, excludeRaw);
    await fs.mkdir(path.dirname(excludePath), { recursive: true });

    let content = "";
    try {
      content = await fs.readFile(excludePath, "utf8");
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const hasEntry = content
      .split(/\r?\n/)
      .some((line) => line.trim() === ".pi/troop/");
    if (!hasEntry) {
      const prefix =
        content.length === 0 || content.endsWith("\n") ? "" : "\n";
      await fs.writeFile(excludePath, `${content}${prefix}.pi/troop/\n`, "utf8");
    }
    return excludePath;
  }

  async getWorktreeBindingPath(worktreePath: string): Promise<string> {
    const raw = (
      await gitExec(worktreePath, [
        "rev-parse",
        "--git-path",
        "pi-troop-binding.json",
      ])
    ).stdout.trim();
    return path.resolve(worktreePath, raw);
  }

  async getWorktreeGitDir(worktreePath: string): Promise<string> {
    return path.dirname(await this.getWorktreeBindingPath(worktreePath));
  }

  // -------------------------------------------------------------------------
  // Synthetic Paths Tracking
  // -------------------------------------------------------------------------

  getSyntheticPaths(worktreePath: string): string[] {
    const set = this.syntheticPathsByWorktree.get(canonicalKey(worktreePath));
    return set ? [...set] : [];
  }

  recordSyntheticPaths(worktreePath: string, paths: readonly string[]): void {
    if (paths.length === 0) return;
    const key = canonicalKey(worktreePath);
    let set = this.syntheticPathsByWorktree.get(key);
    if (!set) {
      set = new Set<string>();
      this.syntheticPathsByWorktree.set(key, set);
    }
    for (const p of paths) {
      const norm = normalizePosixRelPath(p);
      if (norm) set.add(norm);
    }
  }

  deleteSyntheticPaths(worktreePath: string, paths: readonly string[]): void {
    const set = this.syntheticPathsByWorktree.get(canonicalKey(worktreePath));
    if (!set) return;
    for (const p of paths) {
      const norm = normalizePosixRelPath(p);
      if (norm) set.delete(norm);
    }
  }

  clearSyntheticPaths(worktreePath: string): void {
    this.syntheticPathsByWorktree.delete(canonicalKey(worktreePath));
  }

  private async stripSyntheticPaths(worktreePath: string): Promise<void> {
    const key = canonicalKey(worktreePath);
    const set = this.syntheticPathsByWorktree.get(key);
    if (!set || set.size === 0) return;
    for (const rel of set) {
      const target = path.resolve(key, rel);
      if (target !== key && isWithinDirectory(target, key)) {
        await fs.rm(target, { recursive: true, force: true });
      }
    }
    this.syntheticPathsByWorktree.delete(key);
  }

  // -------------------------------------------------------------------------
  // Worktree Lifecycle
  // -------------------------------------------------------------------------

  async initIntegrationBranch(
    runId: string,
    baseCommit: string,
  ): Promise<string> {
    assertValidId(runId, "runId");
    const sha = (
      await gitExec(this.repoRoot, [
        "rev-parse",
        "--verify",
        `${baseCommit}^{commit}`,
      ])
    ).stdout.trim();
    const ref = integrationRef(runId);
    const existing = await this.resolveRef(ref);
    if (existing !== null) {
      if (existing === sha) return sha;
      throw new Error(
        `Integration ref "${ref}" already exists at ${existing} (expected ${sha})`,
      );
    }
    await gitExec(this.repoRoot, ["update-ref", ref, sha, ""]);
    return sha;
  }

  async isValidWorktree(wtPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(wtPath);
      if (!stat.isDirectory()) return false;
    } catch {
      return false;
    }
    const res = await gitExec(wtPath, ["rev-parse", "--show-toplevel"], {
      allowFailure: true,
    });
    if (res.code !== 0) return false;
    try {
      const [wtReal, topReal] = await Promise.all([
        fs.realpath(wtPath),
        fs.realpath(res.stdout.trim()),
      ]);
      return wtReal === topReal;
    } catch {
      return false;
    }
  }

  private async removeWorktreeAtPath(wtPath: string): Promise<void> {
    this.clearSyntheticPaths(wtPath);
    await gitExec(this.repoRoot, ["worktree", "remove", "--force", wtPath], {
      allowFailure: true,
    });
    await fs.rm(wtPath, { recursive: true, force: true });
    await gitExec(this.repoRoot, ["worktree", "prune"], { allowFailure: true });
  }

  private async abortLingeringGitOperations(wtPath: string): Promise<void> {
    const gitDirRes = await gitExec(wtPath, ["rev-parse", "--git-dir"], {
      allowFailure: true,
    });
    if (gitDirRes.code !== 0) return;
    const gitDir = path.resolve(wtPath, gitDirRes.stdout.trim());

    const rebaseApplyDir = path.join(gitDir, "rebase-apply");
    const rebaseMergeDir = path.join(gitDir, "rebase-merge");
    if (await pathExists(path.join(rebaseApplyDir, "applying"))) {
      await gitExec(wtPath, ["am", "--abort"], { allowFailure: true });
    }
    if (
      (await pathExists(rebaseMergeDir)) ||
      (await pathExists(rebaseApplyDir))
    ) {
      await gitExec(wtPath, ["rebase", "--abort"], { allowFailure: true });
      await fs.rm(rebaseMergeDir, { recursive: true, force: true });
      await fs.rm(rebaseApplyDir, { recursive: true, force: true });
    }
    if (await pathExists(path.join(gitDir, "MERGE_HEAD"))) {
      await gitExec(wtPath, ["merge", "--abort"], { allowFailure: true });
      await gitExec(wtPath, ["reset", "--merge"], { allowFailure: true });
      await fs.rm(path.join(gitDir, "MERGE_HEAD"), { force: true });
      await fs.rm(path.join(gitDir, "MERGE_MSG"), { force: true });
      await fs.rm(path.join(gitDir, "MERGE_MODE"), { force: true });
    }
    if (await pathExists(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
      await gitExec(wtPath, ["cherry-pick", "--abort"], { allowFailure: true });
      await fs.rm(path.join(gitDir, "CHERRY_PICK_HEAD"), { force: true });
    }
    if (await pathExists(path.join(gitDir, "REVERT_HEAD"))) {
      await gitExec(wtPath, ["revert", "--abort"], { allowFailure: true });
      await fs.rm(path.join(gitDir, "REVERT_HEAD"), { force: true });
    }
    await fs.rm(path.join(gitDir, "SQUASH_MSG"), { force: true });
  }

  async createScoutWorktree(runId: string, commitSha: string): Promise<string> {
    assertValidId(runId, "runId");
    const scoutPath = this.scoutWorktreePath(runId);
    await this.removeScoutWorktree(runId);
    await fs.mkdir(path.dirname(scoutPath), { recursive: true });
    await gitExec(this.repoRoot, [
      "worktree",
      "add",
      "--detach",
      scoutPath,
      commitSha,
    ]);
    return scoutPath;
  }

  async removeScoutWorktree(runId: string): Promise<void> {
    assertValidId(runId, "runId");
    await this.removeWorktreeAtPath(this.scoutWorktreePath(runId));
  }

  async ensureVerifyWorktree(
    runId: string,
    integrationSha: string,
  ): Promise<string> {
    assertValidId(runId, "runId");
    const verifyPath = this.verifyWorktreePath(runId);
    if (await this.isValidWorktree(verifyPath)) {
      await this.abortLingeringGitOperations(verifyPath);
      await gitExec(verifyPath, [
        "checkout",
        "--detach",
        "--force",
        integrationSha,
      ]);
      return verifyPath;
    }
    await this.removeWorktreeAtPath(verifyPath);
    await fs.mkdir(path.dirname(verifyPath), { recursive: true });
    await gitExec(this.repoRoot, [
      "worktree",
      "add",
      "--detach",
      verifyPath,
      integrationSha,
    ]);
    return verifyPath;
  }

  async ensureWorkerWorktree(
    runId: string,
    taskId: string,
    baseSha: string,
  ): Promise<string> {
    assertValidId(runId, "runId");
    assertValidId(taskId, "taskId");
    const wtPath = this.workerWorktreePath(runId, taskId);
    if (await this.isValidWorktree(wtPath)) {
      return wtPath;
    }
    await this.removeWorktreeAtPath(wtPath);
    await fs.mkdir(path.dirname(wtPath), { recursive: true });

    const branch = taskBranch(runId, taskId);
    const existingBranch = await this.resolveRef(taskRef(runId, taskId));
    if (existingBranch !== null) {
      await gitExec(this.repoRoot, ["worktree", "add", wtPath, branch]);
    } else {
      await gitExec(this.repoRoot, [
        "worktree",
        "add",
        "-b",
        branch,
        wtPath,
        baseSha,
      ]);
    }
    return wtPath;
  }

  async rollbackWorkerWorktree(
    runId: string,
    taskId: string,
    targetSha: string,
  ): Promise<string> {
    assertValidId(runId, "runId");
    assertValidId(taskId, "taskId");
    const wtPath = this.workerWorktreePath(runId, taskId);
    const branch = taskBranch(runId, taskId);
    const resolvedTarget = (
      await gitExec(this.repoRoot, [
        "rev-parse",
        "--verify",
        `${targetSha}^{commit}`,
      ])
    ).stdout.trim();

    if (!(await this.isValidWorktree(wtPath))) {
      await this.removeWorktreeAtPath(wtPath);
      await fs.mkdir(path.dirname(wtPath), { recursive: true });
      await gitExec(this.repoRoot, [
        "worktree",
        "add",
        "-B",
        branch,
        wtPath,
        resolvedTarget,
      ]);
      return resolvedTarget;
    }

    await this.abortLingeringGitOperations(wtPath);
    await this.stripSyntheticPaths(wtPath);
    await gitExec(wtPath, ["checkout", "-f", "-B", branch, resolvedTarget]);
    await gitExec(wtPath, ["clean", "-fdx"]);
    return resolvedTarget;
  }

  async advanceCleanWorkerWorktree(
    runId: string,
    taskId: string,
    attemptBaseSha: string,
    integrationSha: string,
  ): Promise<AdvanceCleanWorktreeResult> {
    assertValidId(runId, "runId");
    assertValidId(taskId, "taskId");
    const wtPath = this.workerWorktreePath(runId, taskId);
    if (!(await this.isValidWorktree(wtPath))) {
      return { advanced: false, headSha: attemptBaseSha };
    }

    const headSha = (
      await gitExec(wtPath, ["rev-parse", "HEAD"])
    ).stdout.trim();
    const resolvedBase = await this.resolveRef(`${attemptBaseSha}^{commit}`);
    const resolvedIntegration = await this.resolveRef(
      `${integrationSha}^{commit}`,
    );

    if (
      !resolvedBase ||
      !resolvedIntegration ||
      headSha !== resolvedBase ||
      resolvedBase === resolvedIntegration ||
      !(await this.isAncestor(resolvedBase, resolvedIntegration))
    ) {
      return { advanced: false, headSha };
    }

    await this.rollbackWorkerWorktree(runId, taskId, resolvedIntegration);
    return { advanced: true, headSha: resolvedIntegration };
  }

  async pruneWorkerWorktree(
    runId: string,
    taskId: string,
    deleteBranch = true,
  ): Promise<void> {
    assertValidId(runId, "runId");
    assertValidId(taskId, "taskId");
    await this.removeWorktreeAtPath(this.workerWorktreePath(runId, taskId));
    if (deleteBranch) {
      const ref = taskRef(runId, taskId);
      if ((await this.resolveRef(ref)) !== null) {
        await gitExec(this.repoRoot, ["update-ref", "-d", ref]);
      }
    }
  }

  private async deleteRefsUnderPrefix(prefix: string): Promise<number> {
    const res = await gitExec(this.repoRoot, [
      "for-each-ref",
      "--format=%(refname)",
      prefix,
    ]);
    const refs = res.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const ref of refs) {
      await gitExec(this.repoRoot, ["update-ref", "-d", ref]);
    }
    return refs.length;
  }

  async pruneTaskAttemptRefs(runId: string, taskId: string): Promise<number> {
    assertValidId(runId, "runId");
    assertValidId(taskId, "taskId");
    return this.deleteRefsUnderPrefix(`refs/troop/${runId}/attempts/${taskId}`);
  }

  async cleanupRunWorktrees(
    runId: string,
    deleteBranches = false,
  ): Promise<void> {
    assertValidId(runId, "runId");
    const runRoot = this.runWorktreeRoot(runId);
    const runRootCanonical = canonicalKey(runRoot);

    const listRes = await gitExec(
      this.repoRoot,
      ["worktree", "list", "--porcelain"],
      { allowFailure: true },
    );
    if (listRes.code === 0) {
      for (const line of listRes.stdout.split(/\r?\n/)) {
        if (!line.startsWith("worktree ")) continue;
        const wtPath = line.slice("worktree ".length).trim();
        const wtCanonical = canonicalKey(wtPath);
        if (
          wtCanonical === runRootCanonical ||
          isWithinDirectory(wtCanonical, runRootCanonical)
        ) {
          await this.removeWorktreeAtPath(wtPath);
        }
      }
    }

    await this.removeScoutWorktree(runId);
    await this.removeWorktreeAtPath(this.verifyWorktreePath(runId));
    await fs.rm(runRoot, { recursive: true, force: true });
    await gitExec(this.repoRoot, ["worktree", "prune"], { allowFailure: true });

    await this.deleteRefsUnderPrefix(`refs/troop/${runId}/attempts`);

    if (deleteBranches) {
      await this.deleteRefsUnderPrefix(`refs/heads/troop/${runId}/tasks`);
      const intRef = integrationRef(runId);
      if ((await this.resolveRef(intRef)) !== null) {
        await gitExec(this.repoRoot, ["update-ref", "-d", intRef]);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Delegated Dependency Provisioning & Verify Reset
  // -------------------------------------------------------------------------

  hasDependencyManifestDivergence(
    baseSha: string,
    targetSha: string,
  ): Promise<boolean> {
    return hasDependencyManifestDivergence(
      this.repoRoot,
      this.caseInsensitive,
      baseSha,
      targetSha,
    );
  }

  detectDependencyTraps(
    opts?: Pick<
      ProvisionDepsOptions,
      "baseCommit" | "targetSha" | "taskOwnedPaths"
    >,
  ): Promise<DependencyTrapReport> {
    return detectDependencyTraps(this, opts);
  }

  checkDependencyProvisioningPreFlight(
    config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
    opts?: Pick<
      ProvisionDepsOptions,
      "baseCommit" | "targetSha" | "taskOwnedPaths"
    >,
  ): Promise<DependencyPreFlightResult> {
    return checkDependencyProvisioningPreFlight(this, config, opts);
  }

  provisionWorktreeDeps(
    wtPath: string,
    config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
    opts?: ProvisionDepsOptions,
  ): Promise<ProvisionDepsResult> {
    return provisionWorktreeDeps(this, wtPath, config, opts);
  }

  isPreservableVerifyCachePath(
    wtPath: string,
    candidatePath: string,
    protectedPaths: readonly string[],
  ): Promise<{ valid: boolean; error?: string }> {
    return isPreservableVerifyCachePath(
      this.caseInsensitive,
      wtPath,
      candidatePath,
      protectedPaths,
    );
  }

  resetVerifyWorktree(
    runId: string,
    targetSha: string,
    config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">,
    opts?: ResetVerifyWorktreeOptions,
  ): Promise<string> {
    return resetVerifyWorktree(this, runId, targetSha, config, opts);
  }

  // -------------------------------------------------------------------------
  // Delegated Verification & Merge Pipeline
  // -------------------------------------------------------------------------

  snapshotWorkerWorktree(
    opts: SnapshotWorkerOptions,
  ): Promise<SnapshotWorkerResult> {
    return snapshotWorkerWorktree(this, opts);
  }

  checkScope(
    mergeBaseSha: string,
    headSha: string,
    ownedPaths: readonly string[],
    protectedPaths: readonly string[],
  ): Promise<ScopeCheckResult> {
    return checkScope(
      this.repoRoot,
      this.caseInsensitive,
      mergeBaseSha,
      headSha,
      ownedPaths,
      protectedPaths,
    );
  }

  pinAttemptRef(
    runId: string,
    taskId: string,
    attempt: number,
    sha: string,
  ): Promise<string> {
    return pinAttemptRef(this.repoRoot, runId, taskId, attempt, sha);
  }

  restoreInScopeEdits(
    wtPath: string,
    attemptBaseSha: string,
    attemptRefName: string,
    inScopeEntries: readonly InScopeEntry[],
  ): Promise<RestoreInScopeResult> {
    return restoreInScopeEdits(
      this,
      wtPath,
      attemptBaseSha,
      attemptRefName,
      inScopeEntries,
    );
  }

  createCandidateCommit(
    opts: CreateCandidateCommitOptions,
  ): Promise<CreateCandidateCommitResult> {
    return createCandidateCommit(this, opts);
  }

  runVerifyCommands(
    worktreePath: string,
    commands: readonly string[],
    opts?: RunVerifyCommandsOptions,
  ): Promise<RunVerifyCommandsResult> {
    return runVerifyCommands(this, worktreePath, commands, opts);
  }

  advanceIntegrationRefCas(
    runId: string,
    candidateCommitSha: string,
    expectedIntegrationSha: string,
  ): Promise<AdvanceCasResult> {
    return advanceIntegrationRefCas(
      this.repoRoot,
      runId,
      candidateCommitSha,
      expectedIntegrationSha,
    );
  }

  // -------------------------------------------------------------------------
  // Recovery & Operator Git Helpers
  // -------------------------------------------------------------------------

  async isAncestor(ancestorSha: string, refOrSha: string): Promise<boolean> {
    const res = await gitExec(
      this.repoRoot,
      ["merge-base", "--is-ancestor", ancestorSha, refOrSha],
      { allowFailure: true },
    );
    return res.code === 0;
  }

  async resolveRef(ref: string): Promise<string | null> {
    const res = await gitExec(
      this.repoRoot,
      ["rev-parse", "--verify", "--quiet", ref],
      { allowFailure: true },
    );
    return res.code === 0 ? res.stdout.trim() : null;
  }

  getCurrentBranch(): Promise<string | undefined> {
    return getCurrentBranch(this.repoRoot);
  }

  isWorkingTreeClean(): Promise<boolean> {
    return isWorkingTreeClean(this.repoRoot);
  }

  async resetHard(targetSha: string): Promise<void> {
    await gitExec(this.repoRoot, ["reset", "--hard", targetSha]);
  }

  async diffStat(baseSha: string, headSha: string): Promise<string> {
    const res = await gitExec(
      this.repoRoot,
      ["diff", "--stat", `${baseSha}..${headSha}`],
      { allowFailure: true },
    );
    return res.code === 0 ? res.stdout.trim() : "";
  }

  async diffStatAndPatch(
    baseSha: string,
    headSha: string,
    maxBytes: number = DEFAULT_DIFF_MAX_BYTES,
  ): Promise<DiffStatAndPatchResult> {
    const stat = (
      await gitExec(this.repoRoot, ["diff", "--stat", `${baseSha}..${headSha}`])
    ).stdout;
    const rawPatch = (
      await gitExec(this.repoRoot, ["diff", `${baseSha}..${headSha}`])
    ).stdout;
    const bounded = truncateUtf8(rawPatch, maxBytes);
    return { stat, patch: bounded.text, truncated: bounded.truncated };
  }

  applyIntegration(
    integrationRefName: string,
    mode: ApplyIntegrationMode,
    branchName?: string,
  ): Promise<ApplyIntegrationResult> {
    return applyIntegration(this.repoRoot, integrationRefName, mode, branchName);
  }
}
