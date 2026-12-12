import {
  chmodSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BridgeHandler } from "../bridge.ts";
import { sha256 } from "../config.ts";

export const IPC_PROTOCOL_VERSION = 1 as const;
export const MAX_IPC_FRAME_BYTES = 64 * 1024;
export const MAX_UNIX_SOCKET_PATH_BYTES = 96;
export const SUN_PATH_HARD_LIMIT_BYTES = 104;
export const DEFAULT_IPC_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  100, 200, 400, 800, 1600, 2000,
]);
export const DEFAULT_IPC_REQUEST_TIMEOUT_MS = 10_000;
export const DEFAULT_IPC_SERVER_CONNECTION_TIMEOUT_MS = 30_000;

export type BridgeIpcMethod =
  | "readBlackboard"
  | "postBlackboard"
  | "proposeTask";

export type BridgeIpcErrorCode =
  | "unauthorized"
  | "invalid_request"
  | "handler_error";

export type BridgeIpcClientErrorCode =
  | BridgeIpcErrorCode
  | "transport_error"
  | "aborted"
  | "timeout";

export interface BridgeIpcRequest {
  version: 1;
  id: string;
  token: string;
  method: BridgeIpcMethod;
  params: Record<string, unknown>;
}

export interface BridgeIpcErrorPayload {
  code: BridgeIpcErrorCode;
  message: string;
}

export type BridgeIpcResponse =
  | {
      version: 1;
      id: string;
      ok: true;
      result: unknown;
    }
  | {
      version: 1;
      id: string;
      ok: false;
      error: BridgeIpcErrorPayload;
    };

export interface ResolveBridgeSocketPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homedir?: string;
  tmpdir?: string;
  uid?: number;
}

export interface UnixSocketBridgeServerOptions {
  socketPath: string;
  handler: BridgeHandler;
  maxFrameBytes?: number;
  connectionTimeoutMs?: number;
}

export interface UnixSocketBridgeClientOptions {
  retryDelaysMs?: readonly number[];
  requestTimeoutMs?: number;
  maxFrameBytes?: number;
}

export interface BridgeIpcCallOptions extends UnixSocketBridgeClientOptions {
  signal?: AbortSignal;
}

export class BridgeIpcClientError extends Error {
  readonly code: BridgeIpcClientErrorCode;
  override readonly cause?: unknown;

  constructor(
    code: BridgeIpcClientErrorCode,
    message: string,
    cause?: unknown,
  ) {
    super(message);
    this.name = "BridgeIpcClientError";
    this.code = code;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export const VALID_IPC_METHODS: ReadonlySet<string> = new Set<BridgeIpcMethod>([
  "readBlackboard",
  "postBlackboard",
  "proposeTask",
]);

const UNAUTHORIZED_ERROR_PATTERN =
  /unauthori[sz]ed|invalid or inactive worker token|revoked.*token|token.*revoked|invalid.*token|missing.*token/i;

export function makeIpcErrorResponse(
  id: string,
  code: BridgeIpcErrorCode,
  message: string,
): BridgeIpcResponse {
  return {
    version: IPC_PROTOCOL_VERSION,
    id,
    ok: false,
    error: { code, message },
  };
}

export function classifyHandlerError(err: unknown): BridgeIpcErrorPayload {
  const message = err instanceof Error ? err.message : String(err);
  const explicitCode =
    typeof err === "object" && err !== null && "code" in err
      ? (err as { code?: unknown }).code
      : undefined;

  if (
    explicitCode === "unauthorized" ||
    UNAUTHORIZED_ERROR_PATTERN.test(message)
  ) {
    return { code: "unauthorized", message };
  }
  if (explicitCode === "invalid_request") {
    return { code: "invalid_request", message };
  }
  return { code: "handler_error", message };
}

function canonicalizeRepoRoot(repoRoot: string): string {
  const resolved = path.resolve(repoRoot);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Resolves a deterministic, `sun_path`-safe (<= 96 bytes) Unix domain socket path
 * for `(repoRoot, runId)`. Honors `PI_TROOP_SOCK_DIR`, falling back to
 * OS-appropriate per-user runtime/cache directories and finally `tmpdir/pi-troop`
 * when a candidate exceeds 96 UTF-8 bytes.
 */
export function resolveBridgeSocketPath(
  repoRoot: string,
  runId: string,
  opts?: ResolveBridgeSocketPathOptions,
): string {
  if (typeof repoRoot !== "string" || repoRoot.trim().length === 0) {
    throw new Error("resolveBridgeSocketPath requires a non-empty repoRoot");
  }
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("resolveBridgeSocketPath requires a non-empty runId");
  }

  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const homedir = opts?.homedir ?? os.homedir();
  const tmpdir = opts?.tmpdir ?? os.tmpdir();
  const uid =
    opts?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);

  const repoHash = sha256(canonicalizeRepoRoot(repoRoot)).slice(0, 16);
  const shortHash = sha256(`${repoHash}:${runId}`).slice(0, 16);
  const filename = `${shortHash}.sock`;

  const envSockDir = env.PI_TROOP_SOCK_DIR?.trim();
  let baseDir: string;
  if (envSockDir) {
    baseDir = path.resolve(envSockDir);
  } else if (platform === "linux") {
    const xdgRuntimeDir = env.XDG_RUNTIME_DIR?.trim();
    baseDir = xdgRuntimeDir
      ? path.join(xdgRuntimeDir, "pi-troop")
      : path.join(tmpdir, `pi-troop-${uid}`);
  } else if (platform === "darwin") {
    baseDir = path.join(homedir, "Library", "Caches", "pi-troop", "sock");
  } else {
    baseDir = path.join(tmpdir, "pi-troop");
  }

  let candidate = path.join(baseDir, filename);
  if (Buffer.byteLength(candidate, "utf8") >= MAX_UNIX_SOCKET_PATH_BYTES) {
    candidate = path.join(tmpdir, "pi-troop", filename);
  }
  if (Buffer.byteLength(candidate, "utf8") >= MAX_UNIX_SOCKET_PATH_BYTES) {
    candidate = path.join("/tmp", "pi-troop", filename);
  }
  return candidate;
}

export function unlinkIfExists(filePath: string): void {
  try {
    const st = lstatSync(filePath);
    if (st.isDirectory()) {
      throw new Error(
        `Refusing to unlink directory at socket path "${filePath}"`,
      );
    }
    unlinkSync(filePath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return;
    }
    throw err;
  }
}

export function ensureSocketParentDir(socketPath: string): void {
  const dir = path.dirname(socketPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const normalizedTmp = path.resolve(os.tmpdir());
  const normalizedDir = path.resolve(dir);
  if (
    normalizedDir !== normalizedTmp &&
    normalizedDir !== "/tmp" &&
    normalizedDir !== "/var/tmp"
  ) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort when parent dir is owned by another principal.
    }
  }
}

/**
 * Byte-bounded NDJSON line accumulator shared by UDS server and client.
 * Returns `false` from `onLine` to stop reading further lines from the current chunk.
 */
export function createNdjsonLineReader(opts: {
  maxFrameBytes: number;
  onLine: (line: Buffer) => boolean | void;
  onOversized: () => void;
}): { push: (rawChunk: Buffer | string) => void; reset: () => void } {
  let chunks: Buffer[] = [];
  let pendingBytes = 0;
  let stopped = false;

  const reset = () => {
    chunks = [];
    pendingBytes = 0;
  };

  const push = (rawChunk: Buffer | string) => {
    if (stopped) return;
    const chunk =
      typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;

    let offset = 0;
    while (offset < chunk.length && !stopped) {
      const nlIdx = chunk.indexOf(0x0a, offset);
      if (nlIdx === -1) {
        const remaining = chunk.subarray(offset);
        if (pendingBytes + remaining.length > opts.maxFrameBytes) {
          stopped = true;
          reset();
          opts.onOversized();
          return;
        }
        chunks.push(remaining);
        pendingBytes += remaining.length;
        return;
      }

      const slice = chunk.subarray(offset, nlIdx);
      const lineLength = pendingBytes + slice.length;
      if (lineLength > opts.maxFrameBytes) {
        stopped = true;
        reset();
        opts.onOversized();
        return;
      }

      const lineBuf =
        chunks.length === 0
          ? slice
          : Buffer.concat([...chunks, slice], lineLength);
      reset();
      offset = nlIdx + 1;

      if (opts.onLine(lineBuf) === false) {
        stopped = true;
        return;
      }
    }
  };

  return { push, reset };
}
