import { execFile, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertValidId, sha256 } from "./config.ts";
import {
  isPathOwned,
  isPathProtected,
  parseOwnedPattern,
  pathMatchesPattern,
  validatePreserveVerifyCachePath,
  type ParsedOwnedPattern,
} from "./paths.ts";
import type { RunConfig } from "./types.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_GIT_MAX_BUFFER = 32 * 1024 * 1024;
const DEFAULT_VERIFY_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_DIFF_MAX_BYTES = 64 * 1024;
const DEFAULT_CONFLICT_SUMMARY_MAX_BYTES = 16 * 1024;

const DEPENDENCY_MANIFEST_NAMES: ReadonlySet<string> = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
]);

export interface GitExecOptions {
  allowFailure?: boolean;
  maxBuffer?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

export interface GitExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface WorktreeManagerOptions {
  cacheRoot?: string;
}

export interface RepoContext {
  repoRoot: string;
  gitCommonDir: string;
  subdirPrefix: string;
  headCommit: string;
  caseInsensitive: boolean;
  cacheRoot: string;
  repoHash: string;
}

export interface DependencyTrapReport {
  hasWorkspaceTrap: boolean;
  hasManifestTrap: boolean;
  reasons: string[];
}

export interface ProvisionDepsOptions {
  baseCommit?: string;
  targetSha?: string;
  taskOwnedPaths?: readonly string[];
  signal?: AbortSignal;
  forceSetup?: boolean;
}

export interface ProvisionDepsResult {
  strategy: "setup_command" | "cow_clone" | "symlink" | "none" | "blocked";
  syntheticPaths: string[];
  traps: DependencyTrapReport;
  warning?: string;
  error?: string;
}

export interface ResetVerifyWorktreeOptions {
  baseCommit?: string;
  manifestsChanged?: boolean;
}

export interface SnapshotWorkerOptions {
  runId: string;
  taskId: string;
  attemptBaseSha: string;
  expectedIntegrationSha: string;
  contractVersion?: number;
  lastFailedAttempt?: {
    attemptBaseSha?: string;
    verifiedIntegrationSha?: string;
    contractVersion?: number;
  };
}

export type SnapshotWorkerResult =
  | {
      ok: true;
      workerHeadSha: string;
      mergeBaseSha: string;
      hasDiff: boolean;
      autoCommitted: boolean;
    }
  | {
      ok: false;
      outcome: "worker_error";
      reason: "wrong_branch" | "history_rewritten" | "noop_retry";
      summary: string;
      workerHeadSha?: string;
      mergeBaseSha?: string;
    };

export interface RawDiffEntry {
  oldMode: string;
  newMode: string;
  oldSha: string;
  newSha: string;
  status: string;
  path: string;
}

export type ScopeViolationReason =
  | "submodule"
  | "symlink_escape"
  | "symlink_protected"
  | "protected_path"
  | "out_of_scope";

export interface ScopeViolation {
  path: string;
  reason: ScopeViolationReason;
  detail: string;
}

export interface InScopeEntry {
  path: string;
  status: "A" | "M" | "D";
}

export interface ScopeCheckResult {
  ok: boolean;
  entries: RawDiffEntry[];
  violations: ScopeViolation[];
  inScopeEntries: InScopeEntry[];
}

export interface RestoreInScopeResult {
  restored: boolean;
  restoredPaths: string[];
  error?: string;
}

export interface CreateCandidateCommitOptions {
  runId: string;
  taskId: string;
  workerHeadSha: string;
  expectedIntegrationSha: string;
  ownedPaths: readonly string[];
  protectedPaths: readonly string[];
  config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">;
  baseCommit?: string;
}

export type CreateCandidateCommitResult =
  | {
      status: "ok";
      candidateCommitSha: string;
      diffText: string;
    }
  | {
      status: "conflict";
      summary: string;
      conflictingPaths: string[];
    }
  | {
      status: "empty";
      summary: string;
    }
  | {
      status: "scope_violation";
      violations: ScopeViolation[];
      summary: string;
    };

export interface VerifyCommandResult {
  command: string;
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  aborted: boolean;
}

export interface RunVerifyCommandsOptions {
  signal?: AbortSignal;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
}

export interface RunVerifyCommandsResult {
  ok: boolean;
  results: VerifyCommandResult[];
  failedCommand?: VerifyCommandResult;
  dirtyPaths: string[];
}

export interface AdvanceCasResult {
  ok: boolean;
  error?: string;
}

export interface AdvanceCleanWorktreeResult {
  advanced: boolean;
  headSha: string;
}

export interface DiffStatAndPatchResult {
  stat: string;
  patch: string;
  truncated: boolean;
}

export type ApplyIntegrationMode = "merge" | "ff" | "cherry-pick" | "branch";

export interface ApplyIntegrationResult {
  ok: boolean;
  mode: ApplyIntegrationMode;
  headSha?: string;
  branchName?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Ref & Cache Root Helpers
// ---------------------------------------------------------------------------

export function integrationBranch(runId: string): string {
  assertValidId(runId, "runId");
  return `troop/${runId}/integration`;
}

export function integrationRef(runId: string): string {
  assertValidId(runId, "runId");
  return `refs/heads/troop/${runId}/integration`;
}

export function taskBranch(runId: string, taskId: string): string {
  assertValidId(runId, "runId");
  assertValidId(taskId, "taskId");
  return `troop/${runId}/tasks/${taskId}`;
}

export function taskRef(runId: string, taskId: string): string {
  assertValidId(runId, "runId");
  assertValidId(taskId, "taskId");
  return `refs/heads/troop/${runId}/tasks/${taskId}`;
}

export function attemptRef(
  runId: string,
  taskId: string,
  attempt: number,
): string {
  assertValidId(runId, "runId");
  assertValidId(taskId, "taskId");
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new Error(`Invalid attempt "${String(attempt)}": must be an integer >= 1`);
  }
  return `refs/troop/${runId}/attempts/${taskId}/${attempt}`;
}

export function resolveWorktreeCacheRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const override = env.PI_TROOP_WORKTREE_ROOT?.trim();
  if (override) {
    return path.resolve(override);
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Caches", "pi-troop", "worktrees");
  }
  const xdg = env.XDG_CACHE_HOME?.trim();
  const cacheBase = xdg ? path.resolve(xdg) : path.join(homeDir, ".cache");
  return path.join(cacheBase, "pi-troop", "worktrees");
}

// ---------------------------------------------------------------------------
// Low-level Git & Path Utilities
// ---------------------------------------------------------------------------

function buildCleanGitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

async function gitExec(
  cwd: string,
  args: readonly string[],
  opts?: GitExecOptions,
): Promise<GitExecResult> {
  try {
    const { stdout, stderr } = await execFileAsync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: opts?.maxBuffer ?? DEFAULT_GIT_MAX_BUFFER,
      signal: opts?.signal,
      env: buildCleanGitEnv(opts?.env),
    });
    return { code: 0, stdout, stderr };
  } catch (err: unknown) {
    const execErr = err as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string | Buffer;
      stderr?: string | Buffer;
    };
    const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
    const stdout =
      typeof execErr.stdout === "string"
        ? execErr.stdout
        : execErr.stdout
          ? execErr.stdout.toString("utf8")
          : "";
    const stderr =
      typeof execErr.stderr === "string"
        ? execErr.stderr
        : execErr.stderr
          ? execErr.stderr.toString("utf8")
          : execErr.message ?? "";
    if (opts?.allowFailure) {
      return { code: exitCode, stdout, stderr };
    }
    throw new Error(
      `git ${args.join(" ")} failed (code ${exitCode}): ${stderr.trim() || stdout.trim() || execErr.message}`,
    );
  }
}

function canonicalKey(p: string): string {
  try {
    return fsSync.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function normalizePosixRelPath(p: string): string {
  const unified = p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
  return unified;
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

function truncateUtf8(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) {
    return { text, truncated: false };
  }
  let end = maxBytes;
  // Back off from any UTF-8 continuation bytes (0b10xxxxxx)
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return { text: buf.subarray(0, end).toString("utf8"), truncated: true };
}

interface PorcelainEntry {
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  origPath?: string;
}

function parseStatusPorcelainZ(output: string): PorcelainEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: PorcelainEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i];
    i++;
    if (!token) continue;
    if (token.length < 4 || token[2] !== " ") continue;
    const indexStatus = token[0];
    const worktreeStatus = token[1];
    const filePath = token.slice(3);
    let origPath: string | undefined;
    if (indexStatus === "R" || indexStatus === "C") {
      origPath = tokens[i];
      i++;
    }
    entries.push({
      indexStatus,
      worktreeStatus,
      path: normalizePosixRelPath(filePath),
      origPath: origPath !== undefined ? normalizePosixRelPath(origPath) : undefined,
    });
  }
  return entries;
}

export function parseRawDiffZ(output: string): RawDiffEntry[] {
  if (!output) return [];
  const tokens = output.split("\0");
  const entries: RawDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const meta = tokens[i];
    i++;
    if (!meta) continue;
    if (!meta.startsWith(":")) {
      throw new Error(`Unexpected git diff --raw -z record header: "${meta}"`);
    }
    const parts = meta.slice(1).split(" ");
    if (parts.length < 5) {
      throw new Error(`Malformed git diff --raw -z metadata: "${meta}"`);
    }
    const [oldMode, newMode, oldSha, newSha, status] = parts;
    const filePath = tokens[i];
    i++;
    if (filePath === undefined) {
      throw new Error(`Missing path for git diff --raw -z record: "${meta}"`);
    }
    // If rename/copy ever appeared despite --no-renames, consume second path defensively.
    if (status.startsWith("R") || status.startsWith("C")) {
      const destPath = tokens[i];
      i++;
      if (destPath === undefined) {
        throw new Error(`Missing destination path for git diff --raw -z rename: "${meta}"`);
      }
      entries.push({
        oldMode,
        newMode,
        oldSha,
        newSha,
        status: "D",
        path: filePath,
      });
      entries.push({
        oldMode: "000000",
        newMode,
        oldSha: "0".repeat(oldSha.length),
        newSha,
        status: "A",
        path: destPath,
      });
      continue;
    }
    entries.push({
      oldMode,
      newMode,
      oldSha,
      newSha,
      status,
      path: filePath,
    });
  }
  return entries;
}

export function isDependencyManifestPath(
  repoRelPath: string,
  caseInsensitive = false,
): boolean {
  const normalized = normalizePosixRelPath(repoRelPath);
  if (!normalized) return false;
  const base = path.posix.basename(normalized);
  return DEPENDENCY_MANIFEST_NAMES.has(caseInsensitive ? base.toLowerCase() : base);
}

function isWithinDirectory(candidatePath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function matchesSyntheticPath(
  filePath: string,
  syntheticPaths: ReadonlySet<string>,
  caseInsensitive: boolean,
): boolean {
  const normFile = caseInsensitive
    ? normalizePosixRelPath(filePath).toLowerCase()
    : normalizePosixRelPath(filePath);
  for (const sp of syntheticPaths) {
    const normSp = caseInsensitive
      ? normalizePosixRelPath(sp).toLowerCase()
      : normalizePosixRelPath(sp);
    if (!normSp) continue;
    if (normFile === normSp || normFile.startsWith(`${normSp}/`)) {
      return true;
    }
  }
  return false;
}

async function runShellCommand(
  command: string,
  cwd: string,
  opts?: RunVerifyCommandsOptions,
): Promise<VerifyCommandResult> {
  const maxOutputBytes = opts?.maxOutputBytes ?? DEFAULT_VERIFY_MAX_OUTPUT_BYTES;
  const startMs = Date.now();

  if (opts?.signal?.aborted) {
    return {
      command,
      exitCode: -1,
      durationMs: 0,
      stdout: "",
      stderr: "Aborted before execution",
      truncated: false,
      aborted: true,
    };
  }

  return await new Promise<VerifyCommandResult>((resolve) => {
    const child = spawn("sh", ["-c", command], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildCleanGitEnv(opts?.env),
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let aborted = false;
    let killTimer: NodeJS.Timeout | undefined;

    const onAbort = () => {
      aborted = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 500);
      killTimer.unref();
    };

    if (opts?.signal) {
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const collect = (chunk: Buffer, chunks: Buffer[], current: number): number => {
      if (current >= maxOutputBytes) {
        truncated = true;
        return current;
      }
      const remaining = maxOutputBytes - current;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        truncated = true;
        return maxOutputBytes;
      }
      chunks.push(chunk);
      return current + chunk.length;
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes = collect(chunk, stdoutChunks, stdoutBytes);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBytes = collect(chunk, stderrChunks, stderrBytes);
    });

    const finish = (exitCode: number) => {
      if (killTimer) clearTimeout(killTimer);
      if (opts?.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
      resolve({
        command,
        exitCode,
        durationMs: Date.now() - startMs,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        truncated,
        aborted,
      });
    };

    child.on("error", (err) => {
      stderrChunks.push(Buffer.from(err.message, "utf8"));
      finish(1);
    });
    child.on("close", (code, signal) => {
      if (code !== null) {
        finish(code);
      } else {
        finish(signal ? 128 : 1);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Operator Integration Landing Helper (Standalone & Method)
// ---------------------------------------------------------------------------

export async function applyIntegration(
  repoRoot: string,
  integrationRefName: string,
  mode: ApplyIntegrationMode,
  branchName?: string,
): Promise<ApplyIntegrationResult> {
  const targetRes = await gitExec(
    repoRoot,
    ["rev-parse", "--verify", `${integrationRefName}^{commit}`],
    { allowFailure: true },
  );
  if (targetRes.code !== 0) {
    return {
      ok: false,
      mode,
      error: `Integration ref "${integrationRefName}" could not be resolved: ${targetRes.stderr.trim()}`,
    };
  }
  const targetSha = targetRes.stdout.trim();

  if (mode === "branch") {
    if (!branchName || !branchName.trim()) {
      return {
        ok: false,
        mode,
        error: "branchName is required for mode 'branch'",
      };
    }
    const cleanName = branchName.trim();
    const fmtCheck = await gitExec(
      repoRoot,
      ["check-ref-format", "--branch", cleanName],
      { allowFailure: true },
    );
    if (fmtCheck.code !== 0) {
      return {
        ok: false,
        mode,
        error: `Invalid branch name "${cleanName}"`,
      };
    }
    const fullRef = `refs/heads/${cleanName}`;
    const existsRes = await gitExec(
      repoRoot,
      ["rev-parse", "--verify", "--quiet", fullRef],
      { allowFailure: true },
    );
    if (existsRes.code === 0) {
      return {
        ok: false,
        mode,
        error: `Branch "${cleanName}" already exists`,
      };
    }
    const createRes = await gitExec(
      repoRoot,
      ["update-ref", fullRef, targetSha, ""],
      { allowFailure: true },
    );
    if (createRes.code !== 0) {
      return {
        ok: false,
        mode,
        error: createRes.stderr.trim() || `Failed to create branch "${cleanName}"`,
      };
    }
    return {
      ok: true,
      mode,
      branchName: cleanName,
      headSha: targetSha,
    };
  }

  // Working-tree-mutating modes refuse a dirty working tree.
  const statusRes = await gitExec(repoRoot, ["status", "--porcelain=v1"]);
  if (statusRes.stdout.trim().length > 0) {
    return {
      ok: false,
      mode,
      error:
        "Working tree is dirty; commit or stash changes before applying integration, or use mode 'branch' to create an unchecked-out review branch.",
    };
  }

  if (mode === "ff") {
    const identityArgs = await resolveFallbackIdentityArgs(repoRoot);
    const res = await gitExec(
      repoRoot,
      [...identityArgs, "merge", "--ff-only", targetSha],
      { allowFailure: true },
    );
    if (res.code !== 0) {
      return {
        ok: false,
        mode,
        error: res.stderr.trim() || res.stdout.trim() || "Fast-forward merge failed",
      };
    }
    const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    return { ok: true, mode, headSha };
  }

  if (mode === "merge") {
    const identityArgs = await resolveFallbackIdentityArgs(repoRoot);
    const res = await gitExec(
      repoRoot,
      [...identityArgs, "-c", "commit.gpgsign=false", "merge", "--no-edit", targetSha],
      { allowFailure: true },
    );
    if (res.code !== 0) {
      await gitExec(repoRoot, ["merge", "--abort"], { allowFailure: true });
      return {
        ok: false,
        mode,
        error: res.stderr.trim() || res.stdout.trim() || "Merge failed",
      };
    }
    const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    return { ok: true, mode, headSha };
  }

  // mode === "cherry-pick"
  const revList = await gitExec(repoRoot, ["rev-list", "--reverse", `HEAD..${targetSha}`]);
  const commits = revList.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  if (commits.length === 0) {
    const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
    return { ok: true, mode, headSha };
  }
  const identityArgs = await resolveFallbackIdentityArgs(repoRoot);
  const cpRes = await gitExec(
    repoRoot,
    [...identityArgs, "-c", "commit.gpgsign=false", "cherry-pick", ...commits],
    { allowFailure: true },
  );
  if (cpRes.code !== 0) {
    await gitExec(repoRoot, ["cherry-pick", "--abort"], { allowFailure: true });
    return {
      ok: false,
      mode,
      error: cpRes.stderr.trim() || cpRes.stdout.trim() || "Cherry-pick failed",
    };
  }
  const headSha = (await gitExec(repoRoot, ["rev-parse", "HEAD"])).stdout.trim();
  return { ok: true, mode, headSha };
}

async function resolveFallbackIdentityArgs(cwd: string): Promise<string[]> {
  const args: string[] = [];
  const hasNameEnv = Boolean(
    process.env.GIT_AUTHOR_NAME?.trim() && process.env.GIT_COMMITTER_NAME?.trim(),
  );
  const hasEmailEnv = Boolean(
    process.env.GIT_AUTHOR_EMAIL?.trim() && process.env.GIT_COMMITTER_EMAIL?.trim(),
  );

  if (!hasNameEnv) {
    const nameRes = await gitExec(cwd, ["config", "--get", "user.name"], {
      allowFailure: true,
    });
    if (nameRes.code !== 0 || !nameRes.stdout.trim()) {
      args.push("-c", "user.name=pi-troop");
    }
  }
  if (!hasEmailEnv) {
    const emailRes = await gitExec(cwd, ["config", "--get", "user.email"], {
      allowFailure: true,
    });
    if (emailRes.code !== 0 || !emailRes.stdout.trim()) {
      args.push("-c", "user.email=pi-troop@local");
    }
  }
  return args;
}

// ---------------------------------------------------------------------------
// WorktreeManager
// ---------------------------------------------------------------------------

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
    const gitCommonDir = await fs.realpath(path.resolve(resolvedCwd, commonRaw));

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

  clearSyntheticPaths(worktreePath: string): void {
    this.syntheticPathsByWorktree.delete(canonicalKey(worktreePath));
  }

  private async stripSyntheticPaths(worktreePath: string): Promise<void> {
    const key = canonicalKey(worktreePath);
    const set = this.syntheticPathsByWorktree.get(key);
    if (!set || set.size === 0) return;
    const wtReal = canonicalKey(worktreePath);
    for (const rel of set) {
      const target = path.resolve(wtReal, rel);
      if (target !== wtReal && isWithinDirectory(target, wtReal)) {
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

  private async isValidWorktree(wtPath: string): Promise<boolean> {
    try {
      const stat = await fs.stat(wtPath);
      if (!stat.isDirectory()) return false;
    } catch {
      return false;
    }
    const res = await gitExec(
      wtPath,
      ["rev-parse", "--show-toplevel"],
      { allowFailure: true },
    );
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
    await gitExec(
      this.repoRoot,
      ["worktree", "remove", "--force", wtPath],
      { allowFailure: true },
    );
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
    // Left behind by interrupted `git merge --squash --no-commit`.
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

    if (!resolvedBase || !resolvedIntegration) {
      return { advanced: false, headSha };
    }
    if (headSha !== resolvedBase) {
      return { advanced: false, headSha };
    }
    if (resolvedBase === resolvedIntegration) {
      return { advanced: false, headSha: resolvedIntegration };
    }
    if (!(await this.isAncestor(resolvedBase, resolvedIntegration))) {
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

  async pruneTaskAttemptRefs(runId: string, taskId: string): Promise<number> {
    assertValidId(runId, "runId");
    assertValidId(taskId, "taskId");
    const prefix = `refs/troop/${runId}/attempts/${taskId}`;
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

  async cleanupRunWorktrees(
    runId: string,
    deleteBranches = false,
  ): Promise<void> {
    assertValidId(runId, "runId");
    const runRoot = this.runWorktreeRoot(runId);
    const runRootCanonical = canonicalKey(runRoot);

    // Find all git-registered worktrees under runRoot.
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

    // Prune all attempt refs for this run.
    const attemptRefsRes = await gitExec(this.repoRoot, [
      "for-each-ref",
      "--format=%(refname)",
      `refs/troop/${runId}/attempts`,
    ]);
    for (const ref of attemptRefsRes.stdout
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)) {
      await gitExec(this.repoRoot, ["update-ref", "-d", ref]);
    }

    if (deleteBranches) {
      const taskBranchesRes = await gitExec(this.repoRoot, [
        "for-each-ref",
        "--format=%(refname)",
        `refs/heads/troop/${runId}/tasks`,
      ]);
      for (const ref of taskBranchesRes.stdout
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean)) {
        await gitExec(this.repoRoot, ["update-ref", "-d", ref]);
      }
      const intRef = integrationRef(runId);
      if ((await this.resolveRef(intRef)) !== null) {
        await gitExec(this.repoRoot, ["update-ref", "-d", intRef]);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Dependency Traps, Provisioning & Verify Reset
  // -------------------------------------------------------------------------

  async hasDependencyManifestDivergence(
    baseSha: string,
    targetSha: string,
  ): Promise<boolean> {
    const res = await gitExec(
      this.repoRoot,
      ["diff", "--name-only", "-z", `${baseSha}..${targetSha}`],
      { allowFailure: true },
    );
    if (res.code !== 0) return false;
    for (const file of res.stdout.split("\0")) {
      if (file && isDependencyManifestPath(file, this.caseInsensitive)) {
        return true;
      }
    }
    return false;
  }

  private async hasWorkspaceSymlinksInNodeModules(
    nodeModulesDir: string,
  ): Promise<string | null> {
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(nodeModulesDir, { withFileTypes: true });
    } catch {
      return null;
    }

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
      const nmReal = canonicalKey(nodeModulesDir);
      if (
        isWithinDirectory(resolvedTarget, this.repoRoot) &&
        !isWithinDirectory(resolvedTarget, nmReal)
      ) {
        return `${path.relative(this.repoRoot, entryPath)} -> ${path.relative(this.repoRoot, resolvedTarget)}`;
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

  async detectDependencyTraps(
    opts?: Pick<ProvisionDepsOptions, "baseCommit" | "targetSha" | "taskOwnedPaths">,
  ): Promise<DependencyTrapReport> {
    const reasons: string[] = [];
    let hasWorkspaceTrap = false;
    let hasManifestTrap = false;

    // 1. pnpm-workspace.yaml
    if (await pathExists(path.join(this.repoRoot, "pnpm-workspace.yaml"))) {
      hasWorkspaceTrap = true;
      reasons.push("pnpm-workspace.yaml detected");
    }

    // 2. package.json#workspaces
    const rootPkgPath = path.join(this.repoRoot, "package.json");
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
            ((ws as { packages: unknown[] }).packages.length > 0));
        if (hasWorkspaces) {
          hasWorkspaceTrap = true;
          reasons.push("package.json#workspaces detected");
        }
      } catch {
        // Ignore malformed JSON here; manifest checks handle edits separately.
      }
    }

    // 3. node_modules workspace symlinks pointing inside repoRoot outside node_modules
    const nmDirs = [path.join(this.repoRoot, "node_modules")];
    if (this.subdirPrefix) {
      nmDirs.push(path.join(this.repoRoot, this.subdirPrefix, "node_modules"));
    }
    for (const nmDir of nmDirs) {
      const symlinkHit = await this.hasWorkspaceSymlinksInNodeModules(nmDir);
      if (symlinkHit) {
        hasWorkspaceTrap = true;
        reasons.push(`workspace symlink in node_modules (${symlinkHit})`);
      }
    }

    // 4. Dependency-manifest ownership by any task
    if (opts?.taskOwnedPaths && opts.taskOwnedPaths.length > 0) {
      const matchOpts = { caseInsensitive: this.caseInsensitive };
      // Check tracked manifest files against ownedPaths
      const trackedRes = await gitExec(this.repoRoot, ["ls-files", "-z"], {
        allowFailure: true,
      });
      if (trackedRes.code === 0) {
        for (const file of trackedRes.stdout.split("\0")) {
          if (
            file &&
            isDependencyManifestPath(file, this.caseInsensitive) &&
            isPathOwned(file, opts.taskOwnedPaths, matchOpts)
          ) {
            hasManifestTrap = true;
            reasons.push(`task owns tracked dependency manifest "${file}"`);
            break;
          }
        }
      }
      // Also check explicit/wildcard patterns targeting a manifest basename even if newly created
      if (!hasManifestTrap) {
        for (const pattern of opts.taskOwnedPaths) {
          let parsed: ParsedOwnedPattern;
          try {
            parsed = parseOwnedPattern(pattern);
          } catch {
            continue;
          }
          if (parsed.kind === "exact") {
            if (isDependencyManifestPath(pattern, this.caseInsensitive)) {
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
    if (opts?.baseCommit && opts?.targetSha && opts.baseCommit !== opts.targetSha) {
      if (
        await this.hasDependencyManifestDivergence(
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

  private async tryCowClone(src: string, dst: string): Promise<boolean> {
    await fs.mkdir(path.dirname(dst), { recursive: true });
    let args: string[] | null = null;
    if (process.platform === "darwin") {
      args = ["-c", "-R", src, dst];
    } else if (process.platform === "linux") {
      args = ["--reflink=always", "-a", src, dst];
    }
    if (!args) return false;
    try {
      await execFileAsync("cp", args, {
        maxBuffer: DEFAULT_GIT_MAX_BUFFER,
      });
      return true;
    } catch {
      await fs.rm(dst, { recursive: true, force: true });
      return false;
    }
  }

  async provisionWorktreeDeps(
    wtPath: string,
    config: Pick<RunConfig, "worktreeSetupCommand" | "worktreeNodeModulesMode">,
    opts?: ProvisionDepsOptions,
  ): Promise<ProvisionDepsResult> {
    const traps = await this.detectDependencyTraps({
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

      const cmdRes = await runShellCommand(
        setupCmd,
        this.commandCwd(wtPath),
        { signal: opts?.signal },
      );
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
      // Also track standard node_modules locations if created by setup command.
      for (const relNm of this.candidateNodeModulesRelPaths()) {
        if (await pathExists(path.join(wtPath, relNm))) {
          addedSynthetic.push(relNm);
        }
      }
      this.recordSyntheticPaths(wtPath, addedSynthetic);
      return {
        strategy: "setup_command",
        syntheticPaths: this.getSyntheticPaths(wtPath),
        traps,
      };
    }

    const candidates = await this.existingRepoNodeModulesRelPaths();
    if (candidates.length === 0) {
      return {
        strategy: "none",
        syntheticPaths: this.getSyntheticPaths(wtPath),
        traps,
      };
    }

    if (config.worktreeNodeModulesMode === "setup_command") {
      return {
        strategy: "blocked",
        syntheticPaths: this.getSyntheticPaths(wtPath),
        traps,
        error:
          "worktreeNodeModulesMode is 'setup_command' but worktreeSetupCommand is not configured",
      };
    }

    if (traps.hasWorkspaceTrap || traps.hasManifestTrap) {
      return {
        strategy: "blocked",
        syntheticPaths: this.getSyntheticPaths(wtPath),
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
        const src = path.join(this.repoRoot, relNm);
        const dst = path.join(wtPath, relNm);
        if ((await pathExists(dst)) && !opts?.forceSetup) {
          cloned.push(relNm);
          continue;
        }
        if (opts?.forceSetup) {
          await fs.rm(dst, { recursive: true, force: true });
        }
        const ok = await this.tryCowClone(src, dst);
        if (!ok) {
          for (const prev of cloned) {
            await fs.rm(path.join(wtPath, prev), {
              recursive: true,
              force: true,
            });
          }
          return {
            strategy: "blocked",
            syntheticPaths: this.getSyntheticPaths(wtPath),
            traps,
            error:
              "Copy-on-Write clone unavailable; configure worktreeSetupCommand or opt into worktreeNodeModulesMode='symlink'",
          };
        }
        cloned.push(relNm);
      }
      this.recordSyntheticPaths(wtPath, cloned);
      return {
        strategy: "cow_clone",
        syntheticPaths: this.getSyntheticPaths(wtPath),
        traps,
      };
    }

    // Explicit opt-in "symlink" mode
    const linked: string[] = [];
    for (const relNm of candidates) {
      const src = path.join(this.repoRoot, relNm);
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
    this.recordSyntheticPaths(wtPath, linked);
    return {
      strategy: "symlink",
      syntheticPaths: this.getSyntheticPaths(wtPath),
      traps,
      warning:
        "Symlinking node_modules shares .cache across concurrent worktrees and risks mutating repoRoot/node_modules.",
    };
  }

  private candidateNodeModulesRelPaths(): string[] {
    const rels = ["node_modules"];
    if (this.subdirPrefix) {
      rels.push(`${this.subdirPrefix}/node_modules`);
    }
    return rels;
  }

  private async existingRepoNodeModulesRelPaths(): Promise<string[]> {
    const out: string[] = [];
    for (const rel of this.candidateNodeModulesRelPaths()) {
      if (await pathExists(path.join(this.repoRoot, rel))) {
        out.push(rel);
      }
    }
    return out;
  }

  async isPreservableVerifyCachePath(
    wtPath: string,
    candidatePath: string,
    protectedPaths: readonly string[],
  ): Promise<{ valid: boolean; error?: string }> {
    const grammar = validatePreserveVerifyCachePath(
      candidatePath,
      protectedPaths,
      { caseInsensitive: this.caseInsensitive },
    );
    if (!grammar.valid) {
      return grammar;
    }

    // Must be untracked (no tracked files at or under candidatePath).
    const trackedRes = await gitExec(
      wtPath,
      ["ls-files", "--", candidatePath],
      { allowFailure: true },
    );
    if (trackedRes.code !== 0 || trackedRes.stdout.trim().length > 0) {
      return {
        valid: false,
        error: `preserveVerifyCachePath "${candidatePath}" is tracked by Git`,
      };
    }

    // Must be Git-ignored (check both path and directory form for directory-only .gitignore rules).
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

  async resetVerifyWorktree(
    runId: string,
    targetSha: string,
    config: Pick<RunConfig, "preserveVerifyCachePaths" | "protectedPaths">,
    opts?: ResetVerifyWorktreeOptions,
  ): Promise<string> {
    assertValidId(runId, "runId");
    const verifyPath = this.verifyWorktreePath(runId);

    let prevHead: string | null = null;
    if (await this.isValidWorktree(verifyPath)) {
      const headRes = await gitExec(verifyPath, ["rev-parse", "HEAD"], {
        allowFailure: true,
      });
      if (headRes.code === 0) {
        prevHead = headRes.stdout.trim();
      }
    }

    await this.ensureVerifyWorktree(runId, targetSha);
    const resolvedTarget = (
      await gitExec(verifyPath, ["rev-parse", "HEAD"])
    ).stdout.trim();

    let manifestsChanged = opts?.manifestsChanged === true;
    if (!manifestsChanged && prevHead && prevHead !== resolvedTarget) {
      manifestsChanged = await this.hasDependencyManifestDivergence(
        prevHead,
        resolvedTarget,
      );
    }
    if (
      !manifestsChanged &&
      opts?.baseCommit &&
      opts.baseCommit !== resolvedTarget
    ) {
      manifestsChanged = await this.hasDependencyManifestDivergence(
        opts.baseCommit,
        resolvedTarget,
      );
    }

    const excludeSet = new Set<string>();

    // Preserve clean node_modules unless dependency manifests changed.
    if (!manifestsChanged) {
      const syntheticSet = new Set(this.getSyntheticPaths(verifyPath));
      for (const relNm of this.candidateNodeModulesRelPaths()) {
        if (await pathExists(path.join(verifyPath, relNm))) {
          const tracked = await gitExec(
            verifyPath,
            ["ls-files", "--", relNm],
            { allowFailure: true },
          );
          if (tracked.code === 0 && tracked.stdout.trim().length === 0) {
            const isSynthetic = matchesSyntheticPath(
              relNm,
              syntheticSet,
              this.caseInsensitive,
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
      // Drop node_modules from syntheticPaths tracking so next provision recreates them.
      const key = canonicalKey(verifyPath);
      const set = this.syntheticPathsByWorktree.get(key);
      if (set) {
        for (const relNm of this.candidateNodeModulesRelPaths()) {
          set.delete(relNm);
        }
      }
    }

    // Preserve validated, untracked, Git-ignored preserveVerifyCachePaths (root-anchored).
    for (const cachePath of config.preserveVerifyCachePaths ?? []) {
      const check = await this.isPreservableVerifyCachePath(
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

  // -------------------------------------------------------------------------
  // Step 0: Worker Snapshot & Commit Hygiene
  // -------------------------------------------------------------------------

  private async commitWithHygiene(
    wtPath: string,
    message: string,
  ): Promise<void> {
    const identityArgs = await resolveFallbackIdentityArgs(wtPath);
    await gitExec(wtPath, [
      ...identityArgs,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--no-verify",
      "-m",
      message,
    ]);
  }

  private async getDirtyPathsExcludingSynthetic(
    wtPath: string,
  ): Promise<{ dirtyPaths: string[]; untrackedSyntheticPaths: string[] }> {
    const syntheticSet = new Set(this.getSyntheticPaths(wtPath));
    const statusOut = (
      await gitExec(wtPath, ["status", "--porcelain=v1", "-z", "-uall"])
    ).stdout;
    const entries = parseStatusPorcelainZ(statusOut);

    const dirtyPaths: string[] = [];
    const untrackedSyntheticSet = new Set<string>();

    for (const entry of entries) {
      const isUntracked =
        entry.indexStatus === "?" && entry.worktreeStatus === "?";
      if (
        isUntracked &&
        matchesSyntheticPath(entry.path, syntheticSet, this.caseInsensitive)
      ) {
        for (const sp of syntheticSet) {
          const normSp = normalizePosixRelPath(sp);
          if (
            matchesSyntheticPath(entry.path, new Set([normSp]), this.caseInsensitive)
          ) {
            untrackedSyntheticSet.add(normSp);
          }
        }
        continue;
      }
      dirtyPaths.push(entry.path);
    }

    return {
      dirtyPaths,
      untrackedSyntheticPaths: [...untrackedSyntheticSet],
    };
  }

  async snapshotWorkerWorktree(
    opts: SnapshotWorkerOptions,
  ): Promise<SnapshotWorkerResult> {
    assertValidId(opts.runId, "runId");
    assertValidId(opts.taskId, "taskId");

    const wtPath = this.workerWorktreePath(opts.runId, opts.taskId);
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
      await gitExec(this.repoRoot, [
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
      await this.getDirtyPathsExcludingSynthetic(wtPath);
    let autoCommitted = false;

    if (dirtyPaths.length > 0) {
      const addArgs = ["add", "-A", "--", "."];
      for (const sp of untrackedSyntheticPaths) {
        addArgs.push(`:(exclude,top)${sp}`);
      }
      await gitExec(wtPath, addArgs);

      // Defensively unstage any untracked synthetic path that might have been staged by the worker.
      for (const sp of this.getSyntheticPaths(wtPath)) {
        const inHead = await gitExec(
          wtPath,
          ["ls-tree", "HEAD", "--", sp],
          { allowFailure: true },
        );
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
        await this.commitWithHygiene(
          wtPath,
          `pi-troop: snapshot ${opts.taskId}`,
        );
        autoCommitted = true;
      }
    }

    const workerHeadSha = (
      await gitExec(wtPath, ["rev-parse", "HEAD"])
    ).stdout.trim();
    const resolvedExpectedInt = (
      await gitExec(this.repoRoot, [
        "rev-parse",
        "--verify",
        `${opts.expectedIntegrationSha}^{commit}`,
      ])
    ).stdout.trim();
    const mergeBaseSha = (
      await gitExec(this.repoRoot, [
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
      this.repoRoot,
      ["diff", "--quiet", `${mergeBaseSha}..${workerHeadSha}`],
      { allowFailure: true },
    );
    if (diffQuiet.code > 1) {
      throw new Error(
        `git diff --quiet failed: ${diffQuiet.stderr.trim()}`,
      );
    }
    const hasDiff = diffQuiet.code === 1;

    return {
      ok: true,
      workerHeadSha,
      mergeBaseSha,
      hasDiff,
      autoCommitted,
    };
  }

  // -------------------------------------------------------------------------
  // Step 1: Strict Scope Check, Attempt Pinning & In-Scope Pre-Restoration
  // -------------------------------------------------------------------------

  async checkScope(
    mergeBaseSha: string,
    headSha: string,
    ownedPaths: readonly string[],
    protectedPaths: readonly string[],
  ): Promise<ScopeCheckResult> {
    const rawOut = (
      await gitExec(this.repoRoot, [
        "diff",
        "--raw",
        "-z",
        "--no-renames",
        `${mergeBaseSha}..${headSha}`,
      ])
    ).stdout;
    const entries = parseRawDiffZ(rawOut);
    const matchOpts = { caseInsensitive: this.caseInsensitive };

    const violations: ScopeViolation[] = [];
    const inScopeEntries: InScopeEntry[] = [];

    for (const entry of entries) {
      // Reject any submodule / gitlink (mode 160000).
      if (entry.newMode === "160000" || entry.oldMode === "160000") {
        violations.push({
          path: entry.path,
          reason: "submodule",
          detail: `Submodule/gitlink modification (mode 160000) is forbidden at "${entry.path}"`,
        });
        continue;
      }

      // Reject any protected path.
      if (isPathProtected(entry.path, protectedPaths, matchOpts)) {
        violations.push({
          path: entry.path,
          reason: "protected_path",
          detail: `Path "${entry.path}" matches protectedPaths`,
        });
        continue;
      }

      // Reject any path outside task.ownedPaths.
      if (!isPathOwned(entry.path, ownedPaths, matchOpts)) {
        violations.push({
          path: entry.path,
          reason: "out_of_scope",
          detail: `Path "${entry.path}" is not covered by task.ownedPaths`,
        });
        continue;
      }

      // Validate symlinks (mode 120000) when present in the new tree.
      if (entry.newMode === "120000" && entry.status !== "D") {
        const targetRaw = (
          await gitExec(this.repoRoot, ["cat-file", "blob", entry.newSha])
        ).stdout;
        const symlinkViolation = this.validateSymlinkTarget(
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

  private validateSymlinkTarget(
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
      isPathProtected(normalized, protectedPaths, {
        caseInsensitive: this.caseInsensitive,
      })
    ) {
      return {
        path: linkPath,
        reason: "symlink_protected",
        detail: `Symlink "${linkPath}" -> "${target}" resolves to protected path "${normalized}"`,
      };
    }

    return null;
  }

  async pinAttemptRef(
    runId: string,
    taskId: string,
    attempt: number,
    sha: string,
  ): Promise<string> {
    const ref = attemptRef(runId, taskId, attempt);
    const resolvedSha = (
      await gitExec(this.repoRoot, ["rev-parse", "--verify", `${sha}^{commit}`])
    ).stdout.trim();
    await gitExec(this.repoRoot, ["update-ref", ref, resolvedSha]);
    return ref;
  }

  async restoreInScopeEdits(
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
      if (entry.status === "D") {
        dPaths.push(entry.path);
      } else {
        amPaths.push(entry.path);
      }
    }

    try {
      const headSha = (
        await gitExec(wtPath, ["rev-parse", "HEAD"])
      ).stdout.trim();
      const resolvedBase = (
        await gitExec(this.repoRoot, [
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
      // Clean fallback: restore working tree to HEAD without touching HEAD/index or synthetic/ignored caches.
      await gitExec(wtPath, ["checkout", "--force", "HEAD", "--", "."], {
        allowFailure: true,
      });
      const cleanArgs = ["clean", "-fd"];
      for (const sp of this.getSyntheticPaths(wtPath)) {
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

  // -------------------------------------------------------------------------
  // Step 2: Candidate Squash Merge in <verifyWt>
  // -------------------------------------------------------------------------

  async createCandidateCommit(
    opts: CreateCandidateCommitOptions,
  ): Promise<CreateCandidateCommitResult> {
    assertValidId(opts.runId, "runId");
    assertValidId(opts.taskId, "taskId");

    const verifyPath = await this.resetVerifyWorktree(
      opts.runId,
      opts.expectedIntegrationSha,
      opts.config,
      { baseCommit: opts.baseCommit },
    );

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

    if (mergeRes.code !== 0 && mergeRes.code !== 1 && conflictingPaths.length === 0) {
      await this.resetVerifyWorktree(
        opts.runId,
        opts.expectedIntegrationSha,
        opts.config,
        { baseCommit: opts.baseCommit },
      );
      throw new Error(
        `git merge --squash --no-commit failed (code ${mergeRes.code}): ${mergeRes.stderr.trim() || mergeRes.stdout.trim() || "unknown error"}`,
      );
    }

    if (mergeRes.code !== 0 || conflictingPaths.length > 0) {
      const summary = await this.buildConflictSummary(
        verifyPath,
        opts.expectedIntegrationSha,
        opts.workerHeadSha,
        conflictingPaths,
        mergeRes.stdout,
        mergeRes.stderr,
      );
      await this.resetVerifyWorktree(
        opts.runId,
        opts.expectedIntegrationSha,
        opts.config,
        { baseCommit: opts.baseCommit },
      );
      return {
        status: "conflict",
        summary,
        conflictingPaths,
      };
    }

    const cachedQuiet = await gitExec(verifyPath, ["diff", "--cached", "--quiet"], {
      allowFailure: true,
    });
    if (cachedQuiet.code === 0) {
      await this.resetVerifyWorktree(
        opts.runId,
        opts.expectedIntegrationSha,
        opts.config,
        { baseCommit: opts.baseCommit },
      );
      return {
        status: "empty",
        summary: "Squash merge produced no changes relative to integration tip",
      };
    }

    await this.commitWithHygiene(
      verifyPath,
      `pi-troop: integrate ${opts.taskId}`,
    );
    const candidateCommitSha = (
      await gitExec(verifyPath, ["rev-parse", "HEAD"])
    ).stdout.trim();

    // Re-run Step 1 scope verification on expectedIntegrationSha..candidateCommitSha.
    const scope = await this.checkScope(
      opts.expectedIntegrationSha,
      candidateCommitSha,
      opts.ownedPaths,
      opts.protectedPaths,
    );
    if (!scope.ok) {
      await this.resetVerifyWorktree(
        opts.runId,
        opts.expectedIntegrationSha,
        opts.config,
        { baseCommit: opts.baseCommit },
      );
      return {
        status: "scope_violation",
        violations: scope.violations,
        summary: scope.violations.map((v) => v.detail).join("; "),
      };
    }

    const diffRes = await gitExec(this.repoRoot, [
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

  private async buildConflictSummary(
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
      sections.push(`Conflicting paths:\n${conflictingPaths.map((p) => `- ${p}`).join("\n")}`);
      // Capture bounded conflict markers/hunks from working tree files.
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
      // Capture incoming diff for conflicting paths.
      const mbRes = await gitExec(
        this.repoRoot,
        ["merge-base", expectedIntegrationSha, workerHeadSha],
        { allowFailure: true },
      );
      if (mbRes.code === 0) {
        const mb = mbRes.stdout.trim();
        const incomingRes = await gitExec(
          this.repoRoot,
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

  // -------------------------------------------------------------------------
  // Step 3: Verification Commands & Dirty-Tree Check
  // -------------------------------------------------------------------------

  async runVerifyCommands(
    worktreePath: string,
    commands: readonly string[],
    opts?: RunVerifyCommandsOptions,
  ): Promise<RunVerifyCommandsResult> {
    const cwd = this.commandCwd(worktreePath);
    const results: VerifyCommandResult[] = [];

    for (const command of commands) {
      const res = await runShellCommand(command, cwd, opts);
      results.push(res);
      if (res.exitCode !== 0 || res.aborted) {
        const { dirtyPaths } =
          await this.getDirtyPathsExcludingSynthetic(worktreePath);
        return {
          ok: false,
          results,
          failedCommand: res,
          dirtyPaths,
        };
      }
    }

    const { dirtyPaths } =
      await this.getDirtyPathsExcludingSynthetic(worktreePath);
    return {
      ok: dirtyPaths.length === 0,
      results,
      dirtyPaths,
    };
  }

  // -------------------------------------------------------------------------
  // Step 5: Atomic CAS Ref Advancement
  // -------------------------------------------------------------------------

  async advanceIntegrationRefCas(
    runId: string,
    candidateCommitSha: string,
    expectedIntegrationSha: string,
  ): Promise<AdvanceCasResult> {
    assertValidId(runId, "runId");
    const ref = integrationRef(runId);
    const res = await gitExec(
      this.repoRoot,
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
    return {
      stat,
      patch: bounded.text,
      truncated: bounded.truncated,
    };
  }

  async applyIntegration(
    integrationRefName: string,
    mode: ApplyIntegrationMode,
    branchName?: string,
  ): Promise<ApplyIntegrationResult> {
    return applyIntegration(this.repoRoot, integrationRefName, mode, branchName);
  }
}
