import { randomUUID } from "node:crypto";
import net from "node:net";
import type {
  BridgeBlackboardPostParams,
  BridgeBlackboardPostResult,
  BridgeBlackboardReadParams,
  BridgeBlackboardReadResult,
  BridgeHandler,
  BridgeProposeTaskParams,
  BridgeProposeTaskResult,
} from "../bridge.ts";
import { isPlainObject } from "../io.ts";
import {
  BridgeIpcClientError,
  DEFAULT_IPC_REQUEST_TIMEOUT_MS,
  DEFAULT_IPC_RETRY_DELAYS_MS,
  IPC_PROTOCOL_VERSION,
  MAX_IPC_FRAME_BYTES,
  createNdjsonLineReader,
  type BridgeIpcCallOptions,
  type BridgeIpcMethod,
  type BridgeIpcRequest,
  type BridgeIpcResponse,
  type UnixSocketBridgeClientOptions,
} from "./protocol.ts";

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
  if (ms <= 0) return Promise.resolve();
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

function validateResponseFrame(
  lineBuf: Buffer,
  reqId: string,
): BridgeIpcResponse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(lineBuf.toString("utf8"));
  } catch (err) {
    throw new BridgeIpcClientError(
      "invalid_request",
      `Malformed JSON response from bridge server: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (
    !isPlainObject(parsed) ||
    parsed.version !== IPC_PROTOCOL_VERSION ||
    typeof parsed.ok !== "boolean"
  ) {
    throw new BridgeIpcClientError(
      "invalid_request",
      "Invalid IPC response envelope from bridge server",
    );
  }

  if (parsed.ok === true && parsed.id !== reqId) {
    throw new BridgeIpcClientError(
      "invalid_request",
      `Mismatched IPC response id: expected "${reqId}", got "${String(parsed.id)}"`,
    );
  }

  if (parsed.ok === false) {
    const errObj = parsed.error;
    if (
      !isPlainObject(errObj) ||
      typeof errObj.code !== "string" ||
      typeof errObj.message !== "string"
    ) {
      throw new BridgeIpcClientError(
        "invalid_request",
        "Invalid IPC error payload from bridge server",
      );
    }
    if (parsed.id !== "" && parsed.id !== reqId) {
      throw new BridgeIpcClientError(
        "invalid_request",
        `Mismatched IPC error response id: expected "${reqId}", got "${String(parsed.id)}"`,
      );
    }
  }

  return parsed as unknown as BridgeIpcResponse;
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

      const cleanup = () => {
        if (timeoutTimer) clearTimeout(timeoutTimer);
        signal?.removeEventListener("abort", onAbort);
        socket.removeAllListeners();
        socket.on("error", () => {});
        if (!socket.destroyed) socket.destroy();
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

      const reader = createNdjsonLineReader({
        maxFrameBytes,
        onOversized: () => {
          settleReject(
            new BridgeIpcClientError(
              "invalid_request",
              `IPC response frame exceeds maximum size of ${maxFrameBytes} bytes`,
            ),
          );
        },
        onLine: (lineBuf) => {
          if (settled) return false;
          try {
            settleResolve(validateResponseFrame(lineBuf, reqId));
          } catch (err) {
            settleReject(err);
          }
          return false;
        },
      });

      socket.on("data", (rawChunk: Buffer | string) => {
        if (!settled) reader.push(rawChunk);
      });

      socket.on("error", (err: NodeJS.ErrnoException) => {
        settleReject({
          error: err,
          code: err.code,
          requestWritten,
        } satisfies TransportAttemptFailure);
      });

      socket.on("close", () => {
        if (!settled) {
          settleReject({
            error: new Error("IPC socket closed before response was received"),
            code: "ECONNRESET",
            requestWritten,
          } satisfies TransportAttemptFailure);
        }
      });
    });
  }
}
