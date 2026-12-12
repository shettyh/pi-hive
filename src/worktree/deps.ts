import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assertValidId } from "../config.ts";
import {
  isPathOwned,
  parseOwnedPattern,
  pathMatchesPattern,
  validatePreserveVerifyCachePath,
  type ParsedOwnedPattern,
} from "../paths.ts";
import type { RunConfig } from "../types.ts";
import {
  canonicalKey,
  execFileAsync,
  gitExec,
  isDependencyManifestPath,
  isWithinDirectory,
  matchesSyntheticPath,
  normalizePosixRelPath,
  parseStatusPorcelainZ,
  pathExists,
  runShellCommand,
} from "./git.ts";
import {
  DEFAULT_GIT_MAX_BUFFER,
  DEPENDENCY_MANIFEST_NAMES,
  type DependencyTrapReport,
  type ProvisionDepsOptions,
  type ProvisionDepsResult,
  type ResetVerifyWorktreeOptions,
} from "./types.ts";

export interface WorktreeDepsHost {
  readonly repoRoot: string;
  readonly subdirPrefix: string;
  readonly caseInsensitive: boolean;
  commandCwd(worktreePath: string): string;
  verifyWorktreePath(runId: string): string;
  isValidWorktree(wtPath: string): Promise<boolean>;
  ensureVerifyWorktree(runId: string, integrationSha: string): Promise<string>;
  getSyntheticPaths(worktreePath: string): string[];
  recordSyntheticPaths(worktreePath: string, paths: readonly string[]): void;
  deleteSyntheticPaths(worktreePath: string, paths: readonly string[]): void;
}

function candidateNodeModulesRelPaths(subdirPrefix: string): string[] {
  const rels = ["node_modules"];
  if (subdirPrefix) {
    rels.push(`${subdirPrefix}/node_modules`);
  }
  return rels;
}

async function existingRepoNodeModulesRelPaths(
  repoRoot: string,
  subdirPrefix: string,
): Promise<string[]> {
  const out: string[] = [];
  for (const rel of candidateNodeModulesRelPaths(subdirPrefix)) {
    if (await pathExists(path.join(repoRoot, rel))) {
      out.push(rel);
    }
  }
  return out;
}

export async function hasDependencyManifestDivergence(
  repoRoot: string,
  caseInsensitive: boolean,
  baseSha: string,
  targetSha: string,
): Promise<boolean> {
  const res = await gitExec(
    repoRoot,
    ["diff", "--name-only", "-z", `${baseSha}..${targetSha}`],
    { allowFailure: true },
  );
  if (res.code !== 0) return false;
  for (const file of res.stdout.split("\0")) {
    if (file && isDependencyManifestPath(file, caseInsensitive)) {
      return true;
    }
  }
  return false;
}

async function hasWorkspaceSymlinksInNodeModules(
  repoRoot: string,
  nodeModulesDir: string,
): Promise<string | null> {
  let entries: fsSync.Dirent[];
  try {
    entries = await fs.readdir(nodeModulesDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const nmReal = canonicalKey(nodeModulesDir);
  const checkSymlink = async (entryPath: string): Promise<string | null> => {
    let resolvedTarget: string;
    try {
      resolvedTarget = await fs.realpath(entryPath);
    } catch {
      try {
        const rawLink = await fs.readlink(entryPath);
        resolvedTarget = path.resolve(path.dirname(entryPath), rawLink);
      } catch {
        return null;
      }
    }
    if (
      isWithinDirectory(resolvedTarget, repoRoot) &&
      !isWithinDirectory(resolvedTarget, nmReal)
    ) {
      return `${path.relative(repoRoot, entryPath)} -> ${path.relative(repoRoot, resolvedTarget)}`;
    }
    return null;
  };

  for (const entry of entries) {
    const fullPath = path.join(nodeModulesDir, entry.name);
    if (entry.isSymbolicLink()) {
      const hit = await checkSymlink(fullPath);
      if (hit) return hit;
    } else if (entry.isDirectory() && entry.name.startsWith("@")) {
      let scopedEntries: fsSync.Dirent[];
      try {
        scopedEntries = await fs.readdir(fullPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const scoped of scopedEntries) {
        if (scoped.isSymbolicLink()) {
          const hit = await checkSymlink(path.join(fullPath, scoped.name));
          if (hit) return hit;
        }
      }
    }
  }
  return null;
}

export async function detectDependencyTraps(
  host: Pick<WorktreeDepsHost, "repoRoot" | "subdirPrefix" | "caseInsensitive">,
  opts?: Pick<
    ProvisionDepsOptions,
    "baseCommit" | "targetSha" | "taskOwnedPaths"
  >,
): Promise<DependencyTrapReport> {
  const reasons: string[] = [];
  let hasWorkspaceTrap = false;
  let hasManifestTrap = false;

  // 1. pnpm-workspace.yaml
  if (await pathExists(path.join(host.repoRoot, "pnpm-workspace.yaml"))) {
    hasWorkspaceTrap = true;
    reasons.push("pnpm-workspace.yaml detected");
  }

  // 2. package.json#workspaces
  const rootPkgPath = path.join(host.repoRoot, "package.json");
  if (await pathExists(rootPkgPath)) {
    try {
      const pkg = JSON.parse(await fs.readFile(rootPkgPath, "utf8")) as {
        workspaces?: unknown;
      };
      const ws = pkg?.workspaces;
      const hasWorkspaces =
        (Array.isArray(ws) && ws.length > 0) ||
        (typeof ws === "object" &&
          ws !== null &&
          Array.isArray((ws as { packages?: unknown }).packages) &&
          (ws as { packages: unknown[] }).packages.length > 0);
      if (hasWorkspaces) {
        hasWorkspaceTrap = true;
        reasons.push("package.json#workspaces detected");
      }
    } catch {
      // Ignore malformed JSON here; manifest checks handle edits separately.
    }
  }

  // 3. node_modules workspace symlinks pointing inside repoRoot outside node_modules
  for (const relNm of candidateNodeModulesRelPaths(host.subdirPrefix)) {
    const symlinkHit = await hasWorkspaceSymlinksInNodeModules(
      host.repoRoot,
      path.join(host.repoRoot, relNm),
    );
    if (symlinkHit) {
      hasWorkspaceTrap = true;
      reasons.push(`workspace symlink in node_modules (${symlinkHit})`);
    }
  }

  // 4. Dependency-manifest ownership by any task
  if (opts?.taskOwnedPaths && opts.taskOwnedPaths.length > 0) {
    const matchOpts = { caseInsensitive: host.caseInsensitive };
    const trackedRes = await gitExec(host.repoRoot, ["ls-files", "-z"], {
      allowFailure: true,
    });
    if (trackedRes.code === 0) {
      for (const file of trackedRes.stdout.split("\0")) {
        if (
          file &&
          isDependencyManifestPath(file, host.caseInsensitive) &&
          isPathOwned(file, opts.taskOwnedPaths, matchOpts)
        ) {
          hasManifestTrap = true;
          reasons.push(`task owns tracked dependency manifest "${file}"`);
          break;
        }
      }
    }
    if (!hasManifestTrap) {
      for (const pattern of opts.taskOwnedPaths) {
        let parsed: ParsedOwnedPattern;
        try {
          parsed = parseOwnedPattern(pattern);
        } catch {
          continue;
        }
        if (parsed.kind === "exact") {
          if (isDependencyManifestPath(pattern, host.caseInsensitive)) {
            hasManifestTrap = true;
            reasons.push(`task owns dependency manifest pattern "${pattern}"`);
            break;
          }
        } else if (parsed.kind === "single_dir_wildcard") {
          const dir = parsed.dirSegments.join("/");
          for (const manifestName of DEPENDENCY_MANIFEST_NAMES) {
            const candidate = dir ? `${dir}/${manifestName}` : manifestName;
            if (pathMatchesPattern(candidate, pattern, matchOpts)) {
              hasManifestTrap = true;
              reasons.push(
                `task pattern "${pattern}" matches dependency manifest "${candidate}"`,
              );
              break;
            }
          }
          if (hasManifestTrap) break;
        }
      }
    }
  }

  // 5. Dependency-manifest divergence from baseCommit to targetSha
  if (
    opts?.baseCommit &&
    opts?.targetSha &&
    opts.baseCommit !== opts.targetSha
  ) {
    if (
      await hasDependencyManifestDivergence(
        host.repoRoot,
        host.caseInsensitive,
        opts.baseCommit,
        opts.targetSha,
      )
    ) {
      hasManifestTrap = true;
      reasons.push("dependency manifests diverged from baseCommit");
    }
  }

  return { hasWorkspaceTrap, hasManifestTrap, reasons };
}

async function tryCowClone(src: string, dst: string): Promise<boolean> {
  await fs.mkdir(path.dirname(dst), { recursive: true });
  let args: string[] | null = null;
  if (process.platform === "darwin") {
    args = ["-c", "-R", src, dst];
  } else if (process.platform === "linux") {
    args = ["--reflink=always", "-a", src, dst];
  }
  if (!args) return false;
  try {
    await execFileAsync("cp", args, { maxBuffer: DEFAULT_GIT_MAX_BUFFER });
    return true;
  } catch {
    await fs.rm(dst, { recursive: true, force: true });
    return false;
  }
}

export async function provisionWorktreeDeps(
  host: WorktreeDepsHost,
  wtPath: string,
  config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
  opts?: ProvisionDepsOptions,
): Promise<ProvisionDepsResult> {
  const traps = await detectDependencyTraps(host, {
    baseCommit: opts?.baseCommit,
    targetSha: opts?.targetSha,
    taskOwnedPaths: opts?.taskOwnedPaths,
  });

  const setupCmd = config.worktreeSetupCommand?.trim();
  if (setupCmd) {
    const beforeStatus = parseStatusPorcelainZ(
      (
        await gitExec(wtPath, ["status", "--porcelain=v1", "-z", "-uall"], {
          allowFailure: true,
        })
      ).stdout,
    );
    const beforeUntracked = new Set(
      beforeStatus
        .filter((e) => e.indexStatus === "?" && e.worktreeStatus === "?")
        .map((e) => e.path),
    );

    const cmdRes = await runShellCommand(setupCmd, host.commandCwd(wtPath), {
      signal: opts?.signal,
    });
    if (cmdRes.exitCode !== 0 || cmdRes.aborted) {
      throw new Error(
        `worktreeSetupCommand failed (exit ${cmdRes.exitCode}): ${cmdRes.stderr.trim() || cmdRes.stdout.trim()}`,
      );
    }

    const afterStatus = parseStatusPorcelainZ(
      (
        await gitExec(wtPath, ["status", "--porcelain=v1", "-z", "-uall"], {
          allowFailure: true,
        })
      ).stdout,
    );
    const addedSynthetic: string[] = [];
    for (const entry of afterStatus) {
      if (
        entry.indexStatus === "?" &&
        entry.worktreeStatus === "?" &&
        !beforeUntracked.has(entry.path)
      ) {
        addedSynthetic.push(entry.path);
      }
    }
    for (const relNm of candidateNodeModulesRelPaths(host.subdirPrefix)) {
      if (await pathExists(path.join(wtPath, relNm))) {
        addedSynthetic.push(relNm);
      }
    }
    host.recordSyntheticPaths(wtPath, addedSynthetic);
    return {
      strategy: "setup_command",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
    };
  }

  const candidates = await existingRepoNodeModulesRelPaths(
    host.repoRoot,
    host.subdirPrefix,
  );
  if (candidates.length === 0) {
    return {
      strategy: "none",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
    };
  }

  if (config.worktreeNodeModulesMode === "setup_command") {
    return {
      strategy: "blocked",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
      error:
        "worktreeNodeModulesMode is 'setup_command' but worktreeSetupCommand is not configured",
    };
  }

  if (traps.hasWorkspaceTrap || traps.hasManifestTrap) {
    return {
      strategy: "blocked",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
      error: `Dependency isolation trap requires worktreeSetupCommand: ${traps.reasons.join("; ")}`,
    };
  }

  if (
    config.worktreeNodeModulesMode === "auto" ||
    config.worktreeNodeModulesMode === "cow_clone"
  ) {
    const cloned: string[] = [];
    for (const relNm of candidates) {
      const src = path.join(host.repoRoot, relNm);
      const dst = path.join(wtPath, relNm);
      if ((await pathExists(dst)) && !opts?.forceSetup) {
        cloned.push(relNm);
        continue;
      }
      if (opts?.forceSetup) {
        await fs.rm(dst, { recursive: true, force: true });
      }
      const ok = await tryCowClone(src, dst);
      if (!ok) {
        for (const prev of cloned) {
          await fs.rm(path.join(wtPath, prev), {
            recursive: true,
            force: true,
          });
        }
        return {
          strategy: "blocked",
          syntheticPaths: host.getSyntheticPaths(wtPath),
          traps,
          error:
            "Copy-on-Write clone unavailable; configure worktreeSetupCommand or opt into worktreeNodeModulesMode='symlink'",
        };
      }
      cloned.push(relNm);
    }
    host.recordSyntheticPaths(wtPath, cloned);
    return {
      strategy: "cow_clone",
      syntheticPaths: host.getSyntheticPaths(wtPath),
      traps,
    };
  }

  // Explicit opt-in "symlink" mode
  const linked: string[] = [];
  for (const relNm of candidates) {
    const src = path.join(host.repoRoot, relNm);
    const dst = path.join(wtPath, relNm);
    if ((await pathExists(dst)) && !opts?.forceSetup) {
      linked.push(relNm);
      continue;
    }
    if (opts?.forceSetup) {
      await fs.rm(dst, { recursive: true, force: true });
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.symlink(src, dst, "dir");
    linked.push(relNm);
  }
  host.recordSyntheticPaths(wtPath, linked);
  return {
    strategy: "symlink",
    syntheticPaths: host.getSyntheticPaths(wtPath),
    traps,
    warning:
      "Symlinking node_modules shares .cache across concurrent worktrees and risks mutating repoRoot/node_modules.",
  };
}

export async function isPreservableVerifyCachePath(
  caseInsensitive: boolean,
  wtPath: string,
  candidatePath: string,
  protectedPaths: readonly string[],
): Promise<{ valid: boolean; error?: string }> {
  const grammar = validatePreserveVerifyCachePath(
    candidatePath,
    protectedPaths,
    { caseInsensitive },
  );
  if (!grammar.valid) {
    return grammar;
  }

  const trackedRes = await gitExec(wtPath, ["ls-files", "--", candidatePath], {
    allowFailure: true,
  });
  if (trackedRes.code !== 0 || trackedRes.stdout.trim().length > 0) {
    return {
      valid: false,
      error: `preserveVerifyCachePath "${candidatePath}" is tracked by Git`,
    };
  }

  const ignFile = await gitExec(
    wtPath,
    ["check-ignore", "-q", "--", candidatePath],
    { allowFailure: true },
  );
  if (ignFile.code === 0) {
    return { valid: true };
  }
  const ignDir = await gitExec(
    wtPath,
    ["check-ignore", "-q", "--", `${candidatePath}/`],
    { allowFailure: true },
  );
  if (ignDir.code === 0) {
    return { valid: true };
  }
  return {
    valid: false,
    error: `preserveVerifyCachePath "${candidatePath}" is not ignored by Git (.gitignore)`,
  };
}

export async function resetVerifyWorktree(
  host: WorktreeDepsHost,
  runId: string,
  targetSha: string,
  config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">,
  opts?: ResetVerifyWorktreeOptions,
): Promise<string> {
  assertValidId(runId, "runId");
  const verifyPath = host.verifyWorktreePath(runId);

  let prevHead: string | null = null;
  if (await host.isValidWorktree(verifyPath)) {
    const headRes = await gitExec(verifyPath, ["rev-parse", "HEAD"], {
      allowFailure: true,
    });
    if (headRes.code === 0) {
      prevHead = headRes.stdout.trim();
    }
  }

  await host.ensureVerifyWorktree(runId, targetSha);
  const resolvedTarget = (
    await gitExec(verifyPath, ["rev-parse", "HEAD"])
  ).stdout.trim();

  let manifestsChanged = opts?.manifestsChanged === true;
  if (!manifestsChanged && prevHead && prevHead !== resolvedTarget) {
    manifestsChanged = await hasDependencyManifestDivergence(
      host.repoRoot,
      host.caseInsensitive,
      prevHead,
      resolvedTarget,
    );
  }
  if (
    !manifestsChanged &&
    opts?.baseCommit &&
    opts.baseCommit !== resolvedTarget
  ) {
    manifestsChanged = await hasDependencyManifestDivergence(
      host.repoRoot,
      host.caseInsensitive,
      opts.baseCommit,
      resolvedTarget,
    );
  }

  const excludeSet = new Set<string>();
  const nmRelPaths = candidateNodeModulesRelPaths(host.subdirPrefix);

  if (!manifestsChanged) {
    const syntheticSet = new Set(host.getSyntheticPaths(verifyPath));
    for (const relNm of nmRelPaths) {
      if (await pathExists(path.join(verifyPath, relNm))) {
        const tracked = await gitExec(verifyPath, ["ls-files", "--", relNm], {
          allowFailure: true,
        });
        if (tracked.code === 0 && tracked.stdout.trim().length === 0) {
          const isSynthetic = matchesSyntheticPath(
            relNm,
            syntheticSet,
            host.caseInsensitive,
          );
          let isIgnored = false;
          if (!isSynthetic) {
            const ign = await gitExec(
              verifyPath,
              ["check-ignore", "-q", "--", relNm],
              { allowFailure: true },
            );
            isIgnored = ign.code === 0;
          }
          if (isSynthetic || isIgnored) {
            excludeSet.add(relNm);
          }
        }
      }
    }
  } else {
    host.deleteSyntheticPaths(verifyPath, nmRelPaths);
  }

  for (const cachePath of config.preserveVerifyCachePaths ?? []) {
    const check = await isPreservableVerifyCachePath(
      host.caseInsensitive,
      verifyPath,
      cachePath,
      config.protectedPaths,
    );
    if (check.valid) {
      excludeSet.add(normalizePosixRelPath(cachePath));
    }
  }

  const cleanArgs = ["clean", "-fdx"];
  for (const excl of excludeSet) {
    cleanArgs.push("-e", `/${excl}`);
  }
  await gitExec(verifyPath, cleanArgs);

  return verifyPath;
}
