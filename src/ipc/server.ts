import { chmodSync } from "node:fs";
import net from "node:net";
import {
  validateBridgeProposeTaskParams,
  type BridgeBlackboardPostParams,
  type BridgeBlackboardReadParams,
  type BridgeHandler,
  type BridgeProposeTaskParams,
} from "../bridge.ts";
import { isPlainObject } from "../io.ts";
import {
  DEFAULT_IPC_SERVER_CONNECTION_TIMEOUT_MS,
  IPC_PROTOCOL_VERSION,
  MAX_IPC_FRAME_BYTES,
  SUN_PATH_HARD_LIMIT_BYTES,
  VALID_IPC_METHODS,
  classifyHandlerError,
  createNdjsonLineReader,
  ensureSocketParentDir,
  makeIpcErrorResponse,
  unlinkIfExists,
  type BridgeIpcMethod,
  type BridgeIpcResponse,
  type UnixSocketBridgeServerOptions,
} from "./protocol.ts";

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

    const reader = createNdjsonLineReader({
      maxFrameBytes: this.maxFrameBytes,
      onOversized: () => {
        const errResp = makeIpcErrorResponse(
          "",
          "invalid_request",
          `IPC frame exceeds maximum size of ${this.maxFrameBytes} bytes`,
        );
        if (!socket.destroyed && socket.writable) {
          socket.end(`${JSON.stringify(errResp)}\n`);
        }
        const destroyTimer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 250);
        destroyTimer.unref();
      },
      onLine: (lineBuf) => {
        if (lineBuf.length === 0) return;
        void this.processLine(socket, lineBuf);
      },
    });

    socket.on("data", (rawChunk: Buffer | string) => {
      reader.push(rawChunk);
    });
  }

  private async processLine(
    socket: net.Socket,
    lineBuf: Buffer,
  ): Promise<void> {
    try {
      const response = await this.dispatchRawFrame(lineBuf.toString("utf8"));
      if (!socket.destroyed && socket.writable) {
        let serialized: string;
        try {
          serialized = `${JSON.stringify(response)}\n`;
        } catch (serErr) {
          const fallback = makeIpcErrorResponse(
            response.id,
            "handler_error",
            `Failed to serialize IPC response: ${serErr instanceof Error ? serErr.message : String(serErr)}`,
          );
          serialized = `${JSON.stringify(fallback)}\n`;
        }
        socket.write(serialized);
      }
    } catch {
      if (!socket.destroyed) {
        socket.destroy();
      }
    }
  }

  private async dispatchRawFrame(rawLine: string): Promise<BridgeIpcResponse> {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return makeIpcErrorResponse("", "invalid_request", "Empty IPC frame");
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return makeIpcErrorResponse(
        "",
        "invalid_request",
        `Malformed JSON frame: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (!isPlainObject(parsed)) {
      return makeIpcErrorResponse(
        "",
        "invalid_request",
        "IPC request must be a JSON object",
      );
    }

    const id = typeof parsed.id === "string" ? parsed.id : "";
    if (parsed.version !== IPC_PROTOCOL_VERSION) {
      return makeIpcErrorResponse(
        id,
        "invalid_request",
        `Unsupported IPC protocol version: ${String(parsed.version)}`,
      );
    }
    if (id.trim().length === 0) {
      return makeIpcErrorResponse(
        "",
        "invalid_request",
        "IPC request id must be a non-empty string",
      );
    }
    if (
      typeof parsed.method !== "string" ||
      !VALID_IPC_METHODS.has(parsed.method)
    ) {
      return makeIpcErrorResponse(
        id,
        "invalid_request",
        `Unknown IPC method "${String(parsed.method)}"`,
      );
    }
    if (!isPlainObject(parsed.params)) {
      return makeIpcErrorResponse(
        id,
        "invalid_request",
        "IPC request params must be a JSON object",
      );
    }
    if (typeof parsed.token !== "string" || parsed.token.trim().length === 0) {
      return makeIpcErrorResponse(
        id,
        "unauthorized",
        "Missing or malformed bearer token",
      );
    }

    const method = parsed.method as BridgeIpcMethod;
    const token = parsed.token;
    const params = parsed.params;

    try {
      let result: unknown;
      switch (method) {
        case "readBlackboard":
          result = await this.handler.readBlackboard(
            token,
            params as unknown as BridgeBlackboardReadParams,
          );
          break;
        case "postBlackboard":
          result = await this.handler.postBlackboard(
            token,
            params as unknown as BridgeBlackboardPostParams,
          );
          break;
        case "proposeTask": {
          if (typeof this.handler.proposeTask !== "function") {
            return makeIpcErrorResponse(
              id,
              "handler_error",
              "proposeTask is not supported by this controller bridge",
            );
          }
          let validatedParams: BridgeProposeTaskParams;
          try {
            validatedParams = validateBridgeProposeTaskParams(params);
          } catch (validationErr) {
            return makeIpcErrorResponse(
              id,
              "invalid_request",
              validationErr instanceof Error
                ? validationErr.message
                : String(validationErr),
            );
          }
          result = await this.handler.proposeTask(token, validatedParams);
          break;
        }
      }

      return { version: IPC_PROTOCOL_VERSION, id, ok: true, result };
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
