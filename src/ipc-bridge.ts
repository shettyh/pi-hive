import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  assertNoForbiddenProposalFields,
  validateBridgeProposeTaskParams,
  type BridgeBlackboardPostParams,
  type BridgeBlackboardPostResult,
  type BridgeBlackboardReadParams,
  type BridgeBlackboardReadResult,
  type BridgeHandler,
  type BridgeProposeTaskParams,
  type BridgeProposeTaskResult,
} from "./bridge.ts";
import { sha256 } from "./config.ts";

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

const VALID_METHODS: ReadonlySet<string> = new Set<BridgeIpcMethod>([
  "readBlackboard",
  "postBlackboard",
  "proposeTask",
]);

const UNAUTHORIZED_ERROR_PATTERN =
  /unauthori[sz]ed|invalid or inactive worker token|revoked.*token|token.*revoked|invalid.*token|missing.*token/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyHandlerError(err: unknown): BridgeIpcErrorPayload {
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
    opts?.uid ??
    (typeof process.getuid === "function" ? process.getuid() : 0);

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

function unlinkIfExists(filePath: string): void {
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

function ensureSocketParentDir(socketPath: string): void {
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

export class UnixSocketBridgeServer {
  readonly socketPath: string;
  private readonly handler: BridgeHandler;
  private readonly maxFrameBytes: number;
  private readonly connectionTimeoutMs: number;
  private server: net.Server | undefined;
  private readonly sockets = new Set<net.Socket>();
  private bound = false;

  constructor(options: UnixSocketBridgeServerOptions) {
    if (
      typeof options.socketPath !== "string" ||
      options.socketPath.trim().length === 0
    ) {
      throw new Error(
        "UnixSocketBridgeServer requires a non-empty socketPath",
      );
    }
    this.socketPath = options.socketPath;
    this.handler = options.handler;
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_IPC_FRAME_BYTES;
    this.connectionTimeoutMs =
      options.connectionTimeoutMs ?? DEFAULT_IPC_SERVER_CONNECTION_TIMEOUT_MS;
  }

  get listening(): boolean {
    return this.server !== undefined && this.server.listening;
  }

  async start(): Promise<void> {
    if (this.server?.listening) {
      return;
    }

    const byteLen = Buffer.byteLength(this.socketPath, "utf8");
    if (byteLen >= SUN_PATH_HARD_LIMIT_BYTES) {
      throw new Error(
        `Unix socket path "${this.socketPath}" is ${byteLen} bytes (must be < ${SUN_PATH_HARD_LIMIT_BYTES} bytes)`,
      );
    }

    ensureSocketParentDir(this.socketPath);
    unlinkIfExists(this.socketPath);

    const server = net.createServer((socket) => this.handleConnection(socket));

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    try {
      chmodSync(this.socketPath, 0o600);
    } catch (err) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      unlinkIfExists(this.socketPath);
      throw err;
    }

    server.on("error", () => {
      // Suppress uncaught post-bind server errors; close() cleans up.
    });

    this.server = server;
    this.bound = true;
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();

    const server = this.server;
    this.server = undefined;

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    if (this.bound) {
      this.bound = false;
      try {
        unlinkIfExists(this.socketPath);
      } catch {
        // Ignore cleanup errors if already removed externally.
      }
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => {
      this.sockets.delete(socket);
    });
    socket.on("error", () => {
      // Per-connection transport errors are handled via close.
    });
    if (this.connectionTimeoutMs > 0) {
      socket.setTimeout(this.connectionTimeoutMs, () => {
        socket.destroy();
      });
    }

    let chunks: Buffer[] = [];
    let pendingBytes = 0;
    let terminated = false;

    const failOversized = () => {
      terminated = true;
      chunks = [];
      pendingBytes = 0;
      const errResp: BridgeIpcResponse = {
        version: IPC_PROTOCOL_VERSION,
        id: "",
        ok: false,
        error: {
          code: "invalid_request",
          message: `IPC frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
        },
      };
      if (!socket.destroyed && socket.writable) {
        socket.end(`${JSON.stringify(errResp)}\n`);
      }
      const destroyTimer = setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 250);
      destroyTimer.unref();
    };

    socket.on("data", (rawChunk: Buffer | string) => {
      if (terminated) return;
      const chunk =
        typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;

      let offset = 0;
      while (offset < chunk.length) {
        const nlIdx = chunk.indexOf(0x0a, offset);
        if (nlIdx === -1) {
          const remaining = chunk.subarray(offset);
          if (pendingBytes + remaining.length > this.maxFrameBytes) {
            failOversized();
            return;
          }
          chunks.push(remaining);
          pendingBytes += remaining.length;
          return;
        }

        const slice = chunk.subarray(offset, nlIdx);
        const lineLength = pendingBytes + slice.length;
        if (lineLength > this.maxFrameBytes) {
          failOversized();
          return;
        }

        let lineBuf: Buffer;
        if (chunks.length === 0) {
          lineBuf = slice;
        } else {
          chunks.push(slice);
          lineBuf = Buffer.concat(chunks, lineLength);
          chunks = [];
          pendingBytes = 0;
        }

        offset = nlIdx + 1;
        if (lineBuf.length === 0) continue;
        void this.processLine(socket, lineBuf);
      }
    });
  }

  private async processLine(
    socket: net.Socket,
    lineBuf: Buffer,
  ): Promise<void> {
    const response = await this.dispatchRawFrame(lineBuf.toString("utf8"));
    if (!socket.destroyed && socket.writable) {
      socket.write(`${JSON.stringify(response)}\n`);
    }
  }

  private async dispatchRawFrame(rawLine: string): Promise<BridgeIpcResponse> {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id: "",
        ok: false,
        error: {
          code: "invalid_request",
          message: "Empty IPC frame",
        },
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id: "",
        ok: false,
        error: {
          code: "invalid_request",
          message: `Malformed JSON frame: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }

    if (!isPlainObject(parsed)) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id: "",
        ok: false,
        error: {
          code: "invalid_request",
          message: "IPC request must be a JSON object",
        },
      };
    }

    const id = typeof parsed.id === "string" ? parsed.id : "";
    if (parsed.version !== IPC_PROTOCOL_VERSION) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code: "invalid_request",
          message: `Unsupported IPC protocol version: ${String(parsed.version)}`,
        },
      };
    }
    if (id.trim().length === 0) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id: "",
        ok: false,
        error: {
          code: "invalid_request",
          message: "IPC request id must be a non-empty string",
        },
      };
    }
    if (typeof parsed.method !== "string" || !VALID_METHODS.has(parsed.method)) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code: "invalid_request",
          message: `Unknown IPC method "${String(parsed.method)}"`,
        },
      };
    }
    if (!isPlainObject(parsed.params)) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code: "invalid_request",
          message: "IPC request params must be a JSON object",
        },
      };
    }
    if (typeof parsed.token !== "string" || parsed.token.trim().length === 0) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id,
        ok: false,
        error: {
          code: "unauthorized",
          message: "Missing or malformed bearer token",
        },
      };
    }

    const method = parsed.method as BridgeIpcMethod;
    const token = parsed.token;
    const params = parsed.params;

    try {
      let result: unknown;
      switch (method) {
        case "readBlackboard": {
          result = await this.handler.readBlackboard(
            token,
            params as unknown as BridgeBlackboardReadParams,
          );
          break;
        }
        case "postBlackboard": {
          result = await this.handler.postBlackboard(
            token,
            params as unknown as BridgeBlackboardPostParams,
          );
          break;
        }
        case "proposeTask": {
          if (typeof this.handler.proposeTask !== "function") {
            return {
              version: IPC_PROTOCOL_VERSION,
              id,
              ok: false,
              error: {
                code: "handler_error",
                message:
                  "proposeTask is not supported by this controller bridge",
              },
            };
          }
          let validatedParams: BridgeProposeTaskParams;
          try {
            assertNoForbiddenProposalFields(params);
            validatedParams = validateBridgeProposeTaskParams(params);
          } catch (validationErr) {
            return {
              version: IPC_PROTOCOL_VERSION,
              id,
              ok: false,
              error: {
                code: "invalid_request",
                message:
                  validationErr instanceof Error
                    ? validationErr.message
                    : String(validationErr),
              },
            };
          }
          result = await this.handler.proposeTask(token, validatedParams);
          break;
        }
      }

      return {
        version: IPC_PROTOCOL_VERSION,
        id,
        ok: true,
        result,
      };
    } catch (err) {
      return {
        version: IPC_PROTOCOL_VERSION,
        id,
        ok: false,
        error: classifyHandlerError(err),
      };
    }
  }
}

interface TransportAttemptFailure {
  error: Error;
  code?: string;
  requestWritten: boolean;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(
      new BridgeIpcClientError(
        "aborted",
        "IPC request aborted during reconnect backoff",
        signal.reason,
      ),
    );
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new BridgeIpcClientError(
          "aborted",
          "IPC request aborted during reconnect backoff",
          signal?.reason,
        ),
      );
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isRetryableFailure(
  method: BridgeIpcMethod,
  failure: TransportAttemptFailure,
): boolean {
  const code = failure.code;
  if (
    !failure.requestWritten &&
    (code === "ENOENT" || code === "ECONNREFUSED")
  ) {
    return true;
  }
  if (
    method === "readBlackboard" &&
    (code === "ECONNRESET" || code === "EPIPE")
  ) {
    return true;
  }
  return false;
}

export class UnixSocketBridgeClient {
  private readonly defaultRetryDelaysMs: readonly number[];
  private readonly defaultRequestTimeoutMs: number;
  private readonly defaultMaxFrameBytes: number;

  private static readonly sharedDefault = new UnixSocketBridgeClient();

  constructor(options?: UnixSocketBridgeClientOptions) {
    this.defaultRetryDelaysMs =
      options?.retryDelaysMs ?? DEFAULT_IPC_RETRY_DELAYS_MS;
    this.defaultRequestTimeoutMs =
      options?.requestTimeoutMs ?? DEFAULT_IPC_REQUEST_TIMEOUT_MS;
    this.defaultMaxFrameBytes = options?.maxFrameBytes ?? MAX_IPC_FRAME_BYTES;
  }

  static call<T = unknown>(
    socketPath: string,
    token: string,
    method: BridgeIpcMethod,
    params: Record<string, unknown>,
    opts?: BridgeIpcCallOptions,
  ): Promise<T> {
    return UnixSocketBridgeClient.sharedDefault.call<T>(
      socketPath,
      token,
      method,
      params,
      opts,
    );
  }

  async call<T = unknown>(
    socketPath: string,
    token: string,
    method: BridgeIpcMethod,
    params: Record<string, unknown>,
    opts?: BridgeIpcCallOptions,
  ): Promise<T> {
    if (typeof socketPath !== "string" || socketPath.trim().length === 0) {
      throw new BridgeIpcClientError(
        "invalid_request",
        "UnixSocketBridgeClient requires a non-empty socketPath",
      );
    }

    const signal = opts?.signal;
    if (signal?.aborted) {
      throw new BridgeIpcClientError(
        "aborted",
        "IPC request aborted before connect",
        signal.reason,
      );
    }

    const retryDelaysMs = opts?.retryDelaysMs ?? this.defaultRetryDelaysMs;
    const requestTimeoutMs =
      opts?.requestTimeoutMs ?? this.defaultRequestTimeoutMs;
    const maxFrameBytes = opts?.maxFrameBytes ?? this.defaultMaxFrameBytes;

    const reqId = randomUUID();
    const request: BridgeIpcRequest = {
      version: IPC_PROTOCOL_VERSION,
      id: reqId,
      token,
      method,
      params,
    };

    const frame = `${JSON.stringify(request)}\n`;
    const frameBytes = Buffer.byteLength(frame, "utf8");
    if (frameBytes > maxFrameBytes) {
      throw new BridgeIpcClientError(
        "invalid_request",
        `IPC request frame (${frameBytes} bytes) exceeds maximum size of ${maxFrameBytes} bytes`,
      );
    }

    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await this.sendOnce(
          socketPath,
          frame,
          reqId,
          maxFrameBytes,
          requestTimeoutMs,
          signal,
        );
        if (!response.ok) {
          throw new BridgeIpcClientError(
            response.error.code,
            response.error.message,
          );
        }
        return response.result as T;
      } catch (err) {
        if (err instanceof BridgeIpcClientError) {
          throw err;
        }
        const failure = err as TransportAttemptFailure;
        if (
          attempt < retryDelaysMs.length &&
          !signal?.aborted &&
          isRetryableFailure(method, failure)
        ) {
          await sleepWithSignal(retryDelaysMs[attempt]!, signal);
          continue;
        }
        throw new BridgeIpcClientError(
          "transport_error",
          `IPC ${method} failed on "${socketPath}": ${failure.error.message}`,
          failure.error,
        );
      }
    }
  }

  readBlackboard(
    socketPath: string,
    token: string,
    params: BridgeBlackboardReadParams,
    opts?: BridgeIpcCallOptions,
  ): Promise<BridgeBlackboardReadResult> {
    return this.call<BridgeBlackboardReadResult>(
      socketPath,
      token,
      "readBlackboard",
      params as unknown as Record<string, unknown>,
      opts,
    );
  }

  postBlackboard(
    socketPath: string,
    token: string,
    params: BridgeBlackboardPostParams,
    opts?: BridgeIpcCallOptions,
  ): Promise<BridgeBlackboardPostResult> {
    return this.call<BridgeBlackboardPostResult>(
      socketPath,
      token,
      "postBlackboard",
      params as unknown as Record<string, unknown>,
      opts,
    );
  }

  proposeTask(
    socketPath: string,
    token: string,
    params: BridgeProposeTaskParams,
    opts?: BridgeIpcCallOptions,
  ): Promise<BridgeProposeTaskResult> {
    return this.call<BridgeProposeTaskResult>(
      socketPath,
      token,
      "proposeTask",
      params as unknown as Record<string, unknown>,
      opts,
    );
  }

  createBridgeHandler(
    socketPath: string,
    opts?: BridgeIpcCallOptions,
  ): BridgeHandler {
    return {
      readBlackboard: (token, params) =>
        this.readBlackboard(socketPath, token, params, opts),
      postBlackboard: (token, params) =>
        this.postBlackboard(socketPath, token, params, opts),
      proposeTask: (token, params) =>
        this.proposeTask(socketPath, token, params, opts),
    };
  }

  private sendOnce(
    socketPath: string,
    frame: string,
    reqId: string,
    maxFrameBytes: number,
    requestTimeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BridgeIpcResponse> {
    return new Promise<BridgeIpcResponse>((resolve, reject) => {
      if (signal?.aborted) {
        reject(
          new BridgeIpcClientError(
            "aborted",
            "IPC request aborted before connect",
            signal.reason,
          ),
        );
        return;
      }

      const socket = net.createConnection(socketPath);
      let requestWritten = false;
      let settled = false;
      let chunks: Buffer[] = [];
      let pendingBytes = 0;

      const cleanup = () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        signal?.removeEventListener("abort", onAbort);
        socket.removeAllListeners();
        if (!socket.destroyed) {
          socket.destroy();
        }
      };

      const settleResolve = (resp: BridgeIpcResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(resp);
      };

      const settleReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onAbort = () => {
        settleReject(
          new BridgeIpcClientError(
            "aborted",
            "IPC request aborted",
            signal?.reason,
          ),
        );
      };

      signal?.addEventListener("abort", onAbort, { once: true });

      const timeoutTimer =
        requestTimeoutMs > 0
          ? setTimeout(() => {
              settleReject(
                new BridgeIpcClientError(
                  "timeout",
                  `IPC request timed out after ${requestTimeoutMs}ms`,
                ),
              );
            }, requestTimeoutMs)
          : undefined;

      socket.once("connect", () => {
        if (settled) return;
        requestWritten = true;
        socket.write(frame);
      });

      socket.on("data", (rawChunk: Buffer | string) => {
        if (settled) return;
        const chunk =
          typeof rawChunk === "string"
            ? Buffer.from(rawChunk, "utf8")
            : rawChunk;

        const nlIdx = chunk.indexOf(0x0a);
        if (nlIdx === -1) {
          if (pendingBytes + chunk.length > maxFrameBytes) {
            settleReject(
              new BridgeIpcClientError(
                "invalid_request",
                `IPC response frame exceeds maximum size of ${maxFrameBytes} bytes`,
              ),
            );
            return;
          }
          chunks.push(chunk);
          pendingBytes += chunk.length;
          return;
        }

        const slice = chunk.subarray(0, nlIdx);
        const totalLen = pendingBytes + slice.length;
        if (totalLen > maxFrameBytes) {
          settleReject(
            new BridgeIpcClientError(
              "invalid_request",
              `IPC response frame exceeds maximum size of ${maxFrameBytes} bytes`,
            ),
          );
          return;
        }

        const lineBuf =
          chunks.length === 0
            ? slice
            : Buffer.concat([...chunks, slice], totalLen);
        chunks = [];
        pendingBytes = 0;

        let parsed: unknown;
        try {
          parsed = JSON.parse(lineBuf.toString("utf8"));
        } catch (err) {
          settleReject(
            new BridgeIpcClientError(
              "invalid_request",
              `Malformed JSON response from bridge server: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
          return;
        }

        if (
          !isPlainObject(parsed) ||
          parsed.version !== IPC_PROTOCOL_VERSION ||
          typeof parsed.ok !== "boolean"
        ) {
          settleReject(
            new BridgeIpcClientError(
              "invalid_request",
              "Invalid IPC response envelope from bridge server",
            ),
          );
          return;
        }

        // Allow empty id only on server-level frame parse/size error responses
        if (
          parsed.ok === true &&
          parsed.id !== reqId
        ) {
          settleReject(
            new BridgeIpcClientError(
              "invalid_request",
              `Mismatched IPC response id: expected "${reqId}", got "${String(parsed.id)}"`,
            ),
          );
          return;
        }

        if (parsed.ok === false) {
          const errObj = parsed.error;
          if (
            !isPlainObject(errObj) ||
            typeof errObj.code !== "string" ||
            typeof errObj.message !== "string"
          ) {
            settleReject(
              new BridgeIpcClientError(
                "invalid_request",
                "Invalid IPC error payload from bridge server",
              ),
            );
            return;
          }
          if (parsed.id !== "" && parsed.id !== reqId) {
            settleReject(
              new BridgeIpcClientError(
                "invalid_request",
                `Mismatched IPC error response id: expected "${reqId}", got "${String(parsed.id)}"`,
              ),
            );
            return;
          }
        }

        settleResolve(parsed as unknown as BridgeIpcResponse);
      });

      socket.on("error", (err: NodeJS.ErrnoException) => {
        const failure: TransportAttemptFailure = {
          error: err,
          code: err.code,
          requestWritten,
        };
        settleReject(failure);
      });

      socket.on("close", () => {
        if (!settled) {
          const failure: TransportAttemptFailure = {
            error: new Error("IPC socket closed before response was received"),
            code: "ECONNRESET",
            requestWritten,
          };
          settleReject(failure);
        }
      });
    });
  }
}
