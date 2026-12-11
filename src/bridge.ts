import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  BlackboardEntry,
  BlackboardEntryKind,
  TroopExtensionBinding,
} from "./types.ts";

export const CONTROLLER_BRIDGE_SYMBOL = Symbol.for(
  "pi-troop.controller-bridge.v1",
);

export const WORKER_BINDING_FILENAME = "pi-troop-binding.json";

export interface BridgeBlackboardReadParams {
  sinceId?: string;
  kind?: BlackboardEntryKind;
  includeProvisional?: boolean;
}

export interface BridgeBlackboardReadResult {
  contractVersion: number;
  entries: BlackboardEntry[];
}

export interface BridgeBlackboardPostParams {
  kind: BlackboardEntryKind;
  summary: string;
  paths?: string[];
}

export interface BridgeBlackboardPostResult {
  entry: BlackboardEntry;
}

export interface BridgeHandler {
  readBlackboard(
    token: string,
    params: BridgeBlackboardReadParams,
  ): BridgeBlackboardReadResult | Promise<BridgeBlackboardReadResult>;
  postBlackboard(
    token: string,
    params: BridgeBlackboardPostParams,
  ): BridgeBlackboardPostResult | Promise<BridgeBlackboardPostResult>;
}

function getBridgeRegistry(): Map<string, BridgeHandler> {
  const target = globalThis as Record<PropertyKey, unknown>;
  const existing = target[CONTROLLER_BRIDGE_SYMBOL];
  if (existing instanceof Map) {
    return existing as Map<string, BridgeHandler>;
  }
  const created = new Map<string, BridgeHandler>();
  target[CONTROLLER_BRIDGE_SYMBOL] = created;
  return created;
}

export function registerRunBridge(runId: string, handler: BridgeHandler): void {
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("registerRunBridge requires a non-empty runId");
  }
  getBridgeRegistry().set(runId, handler);
}

export function unregisterRunBridge(runId: string): boolean {
  return getBridgeRegistry().delete(runId);
}

export function getRunBridge(runId: string): BridgeHandler | undefined {
  return getBridgeRegistry().get(runId);
}

export function validateWorkerBinding(value: unknown): TroopExtensionBinding {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid TroopExtensionBinding: expected a JSON object");
  }
  const rec = value as Record<string, unknown>;
  if (typeof rec.runId !== "string" || rec.runId.trim().length === 0) {
    throw new Error("Invalid TroopExtensionBinding: runId must be a non-empty string");
  }
  if (typeof rec.taskId !== "string" || rec.taskId.trim().length === 0) {
    throw new Error("Invalid TroopExtensionBinding: taskId must be a non-empty string");
  }
  if (
    typeof rec.attempt !== "number" ||
    !Number.isInteger(rec.attempt) ||
    rec.attempt < 1
  ) {
    throw new Error("Invalid TroopExtensionBinding: attempt must be a positive integer");
  }
  if (typeof rec.token !== "string" || rec.token.trim().length === 0) {
    throw new Error("Invalid TroopExtensionBinding: token must be a non-empty string");
  }
  if (rec.transport !== "in_process" && rec.transport !== "unix_socket") {
    throw new Error(
      `Invalid TroopExtensionBinding: transport must be "in_process" or "unix_socket"`,
    );
  }
  if (
    rec.socketPath !== undefined &&
    (typeof rec.socketPath !== "string" || rec.socketPath.trim().length === 0)
  ) {
    throw new Error(
      "Invalid TroopExtensionBinding: socketPath must be a non-empty string when provided",
    );
  }

  const binding: TroopExtensionBinding = {
    runId: rec.runId,
    taskId: rec.taskId,
    attempt: rec.attempt,
    token: rec.token,
    transport: rec.transport,
  };
  if (rec.socketPath !== undefined) {
    binding.socketPath = rec.socketPath;
  }
  return binding;
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  return env;
}

/**
 * Resolves `<worktreeGitDir>/pi-troop-binding.json` strictly using `worktreePath`
 * as git's `cwd` (never `process.cwd()` or inherited `GIT_*` env vars).
 */
export function resolveWorkerBindingPath(worktreePath: string): string {
  if (typeof worktreePath !== "string" || worktreePath.trim().length === 0) {
    throw new Error("resolveWorkerBindingPath requires a non-empty worktreePath");
  }
  const rawGitPath = execFileSync(
    "git",
    ["rev-parse", "--git-path", WORKER_BINDING_FILENAME],
    {
      cwd: worktreePath,
      env: cleanGitEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
  if (!rawGitPath) {
    throw new Error(
      `git rev-parse --git-path ${WORKER_BINDING_FILENAME} returned an empty path for ${worktreePath}`,
    );
  }
  return path.resolve(worktreePath, rawGitPath);
}

export function writeWorkerBinding(
  bindingFilePath: string,
  binding: TroopExtensionBinding,
): void {
  const validated = validateWorkerBinding(binding);
  const dir = path.dirname(bindingFilePath);
  mkdirSync(dir, { recursive: true });

  const tmpPath = path.join(
    dir,
    `.${path.basename(bindingFilePath)}.${randomBytes(6).toString("hex")}.tmp`,
  );
  writeFileSync(tmpPath, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(tmpPath, bindingFilePath);
}

export function readWorkerBinding(
  worktreePath: string,
): Readonly<TroopExtensionBinding> {
  const bindingFilePath = resolveWorkerBindingPath(worktreePath);
  let rawText: string;
  try {
    rawText = readFileSync(bindingFilePath, "utf8");
  } catch (err) {
    throw new Error(
      `Failed to read pi-troop worker binding at "${bindingFilePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(
      `Failed to parse pi-troop worker binding JSON at "${bindingFilePath}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return Object.freeze(validateWorkerBinding(parsed));
}
