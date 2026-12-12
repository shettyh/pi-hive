import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Type guard for non-null, non-array plain objects.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns a copy of `baseEnv` with parent Git repository/worktree override
 * variables stripped and interactive prompts disabled.
 */
export function buildCleanGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_PREFIX;
  delete env.GIT_SUPER_PREFIX;
  delete env.GIT_NAMESPACE;
  delete env.GIT_QUARANTINE_PATH;
  return env;
}

/**
 * Atomically writes UTF-8 text to `filePath` via a sibling temp file + rename,
 * creating parent directories as needed and cleaning up the temp file on failure.
 */
export function writeFileAtomic(
  filePath: string,
  content: string,
  opts?: { mode?: number },
): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore temp file cleanup failure.
    }
    throw err;
  }
}
