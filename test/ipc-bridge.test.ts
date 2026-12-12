import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import troopWorkerTools from "../extensions/troop-worker-tools.ts";
import {
  FORBIDDEN_PROPOSAL_FIELDS,
  WORKER_BINDING_ENV_KEY,
  WORKER_BINDING_ENV_VAR,
  assertNoForbiddenProposalFields,
  readWorkerBindingFromEnv,
  registerRunBridge,
  resolveWorkerBindingPath,
  unregisterRunBridge,
  validateBridgeProposeTaskParams,
  validateWorkerBinding,
  writeWorkerBinding,
  type BridgeHandler,
  type BridgeProposeTaskParams,
} from "../src/bridge.ts";
import {
  BridgeIpcClientError,
  MAX_IPC_FRAME_BYTES,
  MAX_UNIX_SOCKET_PATH_BYTES,
  SUN_PATH_HARD_LIMIT_BYTES,
  UnixSocketBridgeClient,
  UnixSocketBridgeServer,
  resolveBridgeSocketPath,
} from "../src/ipc-bridge.ts";
import type {
  BlackboardEntry,
  ProposedTask,
  TroopExtensionBinding,
} from "../src/types.ts";

interface MockToolDef {
  name: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
}

function createMockWorkerExtensionHost(): {
  pi: ExtensionAPI;
  tools: Map<string, MockToolDef>;
  fire: (event: string, payload: unknown, ctx?: Partial<ExtensionContext>) => void;
} {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => void>>();
  const tools = new Map<string, MockToolDef>();

  const pi = {
    on(event: string, handler: (event: unknown, ctx: unknown) => void) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool: MockToolDef) {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;

  return {
    pi,
    tools,
    fire(event, payload, ctx = {}) {
      for (const h of handlers.get(event) ?? []) {
        h(payload, ctx);
      }
    },
  };
}

function createShortTmpDir(prefix = "pt-"): string {
  // Keep temp socket dirs short even on macOS where os.tmpdir() is ~50 chars.
  const base =
    Buffer.byteLength(os.tmpdir(), "utf8") <= 55 ? os.tmpdir() : "/tmp";
  return mkdtempSync(path.join(base, prefix));
}

function createInMemoryBridgeHandler(opts?: {
  validTokens?: Set<string>;
  includeProposeTask?: boolean;
  delayMs?: number;
  onCall?: (method: string) => void;
}): {
  handler: BridgeHandler;
  entries: BlackboardEntry[];
  proposals: ProposedTask[];
  validTokens: Set<string>;
} {
  const validTokens = opts?.validTokens ?? new Set(["tok-valid-1"]);
  const entries: BlackboardEntry[] = [];
  const proposals: ProposedTask[] = [];

  const maybeDelay = async () => {
    if (opts?.delayMs && opts.delayMs > 0) {
      await new Promise((r) => setTimeout(r, opts.delayMs));
    }
  };

  const checkToken = (token: string, toolName: string) => {
    if (!validTokens.has(token)) {
      throw new Error(`Invalid or inactive worker token for ${toolName}`);
    }
  };

  const handler: BridgeHandler = {
    async readBlackboard(token, params) {
      opts?.onCall?.("readBlackboard");
      checkToken(token, "troop_blackboard_read");
      await maybeDelay();
      const filtered = params.kind
        ? entries.filter((e) => e.kind === params.kind)
        : [...entries];
      return {
        contractVersion: 1,
        entries: filtered,
      };
    },
    async postBlackboard(token, params) {
      opts?.onCall?.("postBlackboard");
      checkToken(token, "troop_blackboard_post");
      await maybeDelay();
      const entry: BlackboardEntry = {
        id: `bb-${entries.length + 1}`,
        taskId: "t1",
        attempt: 1,
        status: "provisional",
        kind: params.kind,
        summary: params.summary,
        paths: params.paths,
        createdAt: "2026-12-11T12:00:00Z",
      };
      entries.push(entry);
      return { entry };
    },
  };

  if (opts?.includeProposeTask !== false) {
    handler.proposeTask = async (token, params) => {
      opts?.onCall?.("proposeTask");
      checkToken(token, "troop_propose_task");
      await maybeDelay();
      const proposal: ProposedTask = {
        id: `prop-${proposals.length + 1}`,
        proposedByTaskId: "t1",
        proposedByAttempt: 1,
        title: params.title,
        description: params.description,
        dependsOn: [...params.dependsOn],
        blocks: params.blocks ? [...params.blocks] : undefined,
        ownedPaths: [...params.ownedPaths],
        acceptanceCriteria: [...params.acceptanceCriteria],
        rationale: params.rationale,
        status: "pending",
        createdAt: "2026-12-11T12:00:00Z",
        updatedAt: "2026-12-11T12:00:00Z",
      };
      proposals.push(proposal);
      return { proposal };
    };
  }

  return { handler, entries, proposals, validTokens };
}

function makeSampleProposalParams(
  overrides?: Partial<BridgeProposeTaskParams>,
): BridgeProposeTaskParams {
  return {
    title: "Add schema validation helper",
    description: "Extract shared schema validation helper for parser module.",
    dependsOn: ["t1"],
    blocks: ["t3"],
    ownedPaths: ["src/schema-helper.ts"],
    acceptanceCriteria: ["Validates all payload fields", "Unit tests pass"],
    rationale: "src/schema-helper.ts is outside t1 ownedPaths.",
    ...overrides,
  };
}

function sendRawSocketPayload(
  socketPath: string,
  payload: string | Buffer,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("Timed out waiting for raw socket response"));
    }, 3000);

    socket.once("connect", () => {
      socket.write(payload);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (chunk.includes(0x0a)) {
        clearTimeout(timer);
        socket.end();
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe("resolveBridgeSocketPath & Unix socket permissions", () => {
  const tempDirs: string[] = [];
  const servers: UnixSocketBridgeServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("computes deterministic sun_path-safe (< 96 bytes) paths honoring PI_TROOP_SOCK_DIR and OS defaults", () => {
    const sockDir = createShortTmpDir("pt-sock-");
    tempDirs.push(sockDir);

    const p1 = resolveBridgeSocketPath("/tmp/example-repo", "run-123", {
      env: { PI_TROOP_SOCK_DIR: sockDir },
    });
    const p2 = resolveBridgeSocketPath("/tmp/example-repo", "run-123", {
      env: { PI_TROOP_SOCK_DIR: sockDir },
    });
    const pOther = resolveBridgeSocketPath("/tmp/example-repo", "run-456", {
      env: { PI_TROOP_SOCK_DIR: sockDir },
    });

    assert.equal(p1, p2);
    assert.notEqual(p1, pOther);
    assert.equal(path.dirname(p1), path.resolve(sockDir));
    assert.match(path.basename(p1), /^[0-9a-f]{16}\.sock$/);
    assert.ok(
      Buffer.byteLength(p1, "utf8") < MAX_UNIX_SOCKET_PATH_BYTES,
      `Expected < ${MAX_UNIX_SOCKET_PATH_BYTES} bytes, got ${Buffer.byteLength(p1, "utf8")}: ${p1}`,
    );
    assert.ok(Buffer.byteLength(p1, "utf8") < SUN_PATH_HARD_LIMIT_BYTES);

    // Linux with XDG_RUNTIME_DIR
    const linuxXdg = resolveBridgeSocketPath("/repo/a", "r1", {
      env: { XDG_RUNTIME_DIR: "/run/user/1000" },
      platform: "linux",
      tmpdir: "/tmp",
    });
    assert.ok(linuxXdg.startsWith("/run/user/1000/pi-troop/"));
    assert.ok(Buffer.byteLength(linuxXdg, "utf8") < MAX_UNIX_SOCKET_PATH_BYTES);

    // Linux without XDG_RUNTIME_DIR
    const linuxFallback = resolveBridgeSocketPath("/repo/a", "r1", {
      env: {},
      platform: "linux",
      tmpdir: "/tmp",
      uid: 501,
    });
    assert.ok(linuxFallback.startsWith("/tmp/pi-troop-501/"));

    // macOS default
    const darwinPath = resolveBridgeSocketPath("/repo/a", "r1", {
      env: {},
      platform: "darwin",
      homedir: "/Users/dev",
      tmpdir: "/tmp",
    });
    assert.ok(darwinPath.startsWith("/Users/dev/Library/Caches/pi-troop/sock/"));
    assert.ok(Buffer.byteLength(darwinPath, "utf8") < MAX_UNIX_SOCKET_PATH_BYTES);

    // Very long PI_TROOP_SOCK_DIR or homedir falls back to short tmpdir/pi-troop
    const longFallback = resolveBridgeSocketPath("/repo/a", "r1", {
      env: { PI_TROOP_SOCK_DIR: `/very/${"long-segment/".repeat(10)}sock` },
      tmpdir: "/tmp",
    });
    assert.ok(
      longFallback.startsWith("/tmp/pi-troop/"),
      `Expected fallback under /tmp/pi-troop/, got ${longFallback}`,
    );
    assert.ok(
      Buffer.byteLength(longFallback, "utf8") < MAX_UNIX_SOCKET_PATH_BYTES,
    );
  });

  it("binds socket with 0600 permissions, creates 0700 parent dir, unlinks stale socket, and cleans up on close()", async () => {
    const tmpBase = createShortTmpDir("pt-perm-");
    tempDirs.push(tmpBase);
    const nestedSockDir = path.join(tmpBase, "s");
    const socketPath = resolveBridgeSocketPath("/repo/perm-test", "run-perm", {
      env: { PI_TROOP_SOCK_DIR: nestedSockDir },
    });
    assert.ok(Buffer.byteLength(socketPath, "utf8") < SUN_PATH_HARD_LIMIT_BYTES);

    // Create a genuine stale Unix socket inode (S_IFSOCK) left behind by a SIGKILLed process
    const killer = spawn(
      process.execPath,
      [
        "-e",
        `const net = require("node:net"); const fs = require("node:fs"); const path = require("node:path");
         fs.mkdirSync(path.dirname(${JSON.stringify(socketPath)}), { recursive: true });
         const s = net.createServer();
         s.listen(${JSON.stringify(socketPath)}, () => { process.stdout.write("BOUND\\n"); });`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      let out = "";
      killer.stdout.on("data", (d: Buffer) => {
        out += d.toString("utf8");
        if (out.includes("BOUND")) {
          killer.kill("SIGKILL");
        }
      });
      killer.once("exit", () => resolve());
      killer.once("error", reject);
    });
    assert.equal(existsSync(socketPath), true);
    assert.equal(statSync(socketPath).isSocket(), true);

    const { handler } = createInMemoryBridgeHandler();
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);
    await server.start();

    assert.equal(server.listening, true);
    assert.equal(existsSync(socketPath), true);

    const sockMode = statSync(socketPath).mode & 0o777;
    assert.equal(
      sockMode,
      0o600,
      `Expected socket mode 0600, got 0${sockMode.toString(8)}`,
    );

    const dirMode = statSync(path.dirname(socketPath)).mode & 0o777;
    assert.equal(
      dirMode,
      0o700,
      `Expected parent dir mode 0700, got 0${dirMode.toString(8)}`,
    );

    await server.close();
    assert.equal(server.listening, false);
    assert.equal(existsSync(socketPath), false);

    // Idempotent second close
    await server.close();
  });
});

describe("UnixSocketBridgeServer & UnixSocketBridgeClient protocol", () => {
  const tempDirs: string[] = [];
  const servers: UnixSocketBridgeServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("enforces valid/revoked/malformed tokens without retrying auth errors", async () => {
    const tmpDir = createShortTmpDir("pt-auth-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/auth", "run-auth", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    let callCount = 0;
    const { handler, validTokens } = createInMemoryBridgeHandler({
      validTokens: new Set(["tok-active"]),
      onCall: () => {
        callCount += 1;
      },
    });
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);
    await server.start();

    const client = new UnixSocketBridgeClient({
      retryDelaysMs: [10, 10, 10],
    });

    // Valid token succeeds
    const readRes = await client.readBlackboard(socketPath, "tok-active", {});
    assert.equal(readRes.contractVersion, 1);
    assert.equal(callCount, 1);

    // Malformed / empty token rejected with unauthorized BEFORE hitting handler, never retried
    await assert.rejects(
      () => client.readBlackboard(socketPath, "   ", {}),
      (err: unknown) =>
        err instanceof BridgeIpcClientError && err.code === "unauthorized",
    );
    assert.equal(callCount, 1);

    // Revoke token -> handler rejects -> unauthorized, NEVER retried (strictly 1 call)
    validTokens.delete("tok-active");
    await assert.rejects(
      () =>
        client.postBlackboard(socketPath, "tok-active", {
          kind: "discovery",
          summary: "Should fail",
        }),
      (err: unknown) =>
        err instanceof BridgeIpcClientError && err.code === "unauthorized",
    );
    assert.equal(callCount, 2);
  });

  it("returns structured handler_error when proposeTask is unimplemented on BridgeHandler", async () => {
    const tmpDir = createShortTmpDir("pt-noprop-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/noprop", "run-noprop", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    const { handler } = createInMemoryBridgeHandler({
      includeProposeTask: false,
    });
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);
    await server.start();

    const client = new UnixSocketBridgeClient({ retryDelaysMs: [10] });
    await assert.rejects(
      () =>
        client.proposeTask(
          socketPath,
          "tok-valid-1",
          makeSampleProposalParams(),
        ),
      (err: unknown) =>
        err instanceof BridgeIpcClientError &&
        err.code === "handler_error" &&
        /not supported/i.test(err.message),
    );
  });

  it("rejects frames exceeding 64 KiB on both server and client while keeping server healthy", async () => {
    const tmpDir = createShortTmpDir("pt-frame-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/frame", "run-frame", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    const { handler } = createInMemoryBridgeHandler();
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);
    await server.start();

    // 1. Direct raw >64 KiB NDJSON line sent to server
    const oversizedRaw = `${JSON.stringify({
      version: 1,
      id: "big-1",
      token: "tok-valid-1",
      method: "postBlackboard",
      params: { kind: "discovery", summary: "x".repeat(MAX_IPC_FRAME_BYTES + 100) },
    })}\n`;
    assert.ok(Buffer.byteLength(oversizedRaw, "utf8") > MAX_IPC_FRAME_BYTES);
    const rawRespText = await sendRawSocketPayload(socketPath, oversizedRaw);
    const rawResp = JSON.parse(rawRespText.trim()) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    assert.equal(rawResp.ok, false);
    assert.equal(rawResp.error.code, "invalid_request");
    assert.match(rawResp.error.message, /65536/);

    // 2. Direct raw >64 KiB stream WITHOUT trailing newline is immediately rejected
    const oversizedNoNewline = Buffer.alloc(MAX_IPC_FRAME_BYTES + 64, 0x61);
    const noNlRespText = await sendRawSocketPayload(
      socketPath,
      oversizedNoNewline,
    );
    const noNlResp = JSON.parse(noNlRespText.trim()) as {
      ok: boolean;
      error: { code: string };
    };
    assert.equal(noNlResp.ok, false);
    assert.equal(noNlResp.error.code, "invalid_request");

    // 3. Client also rejects >64 KiB outgoing requests cleanly
    const client = new UnixSocketBridgeClient();
    await assert.rejects(
      () =>
        client.postBlackboard(socketPath, "tok-valid-1", {
          kind: "discovery",
          summary: "y".repeat(MAX_IPC_FRAME_BYTES + 10),
        }),
      (err: unknown) =>
        err instanceof BridgeIpcClientError && err.code === "invalid_request",
    );

    // 4. Server remains healthy for subsequent normal calls
    const okRes = await client.readBlackboard(socketPath, "tok-valid-1", {});
    assert.equal(okRes.contractVersion, 1);
  });

  it("handles concurrent requests across readBlackboard, postBlackboard, and proposeTask", async () => {
    const tmpDir = createShortTmpDir("pt-conc-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/conc", "run-conc", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    const { handler, entries, proposals } = createInMemoryBridgeHandler({
      delayMs: 15,
    });
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);
    await server.start();

    const client = new UnixSocketBridgeClient();
    const tasks: Array<Promise<unknown>> = [];

    for (let i = 0; i < 5; i += 1) {
      tasks.push(
        client.postBlackboard(socketPath, "tok-valid-1", {
          kind: "discovery",
          summary: `note-${i}`,
          paths: [`src/file-${i}.ts`],
        }),
      );
      tasks.push(
        client.proposeTask(
          socketPath,
          "tok-valid-1",
          makeSampleProposalParams({
            title: `Proposal ${i}`,
            ownedPaths: [`src/prop-${i}.ts`],
          }),
        ),
      );
      tasks.push(client.readBlackboard(socketPath, "tok-valid-1", {}));
    }

    const results = await Promise.all(tasks);
    assert.equal(results.length, 15);
    assert.equal(entries.length, 5);
    assert.equal(proposals.length, 5);

    const finalRead = await client.readBlackboard(
      socketPath,
      "tok-valid-1",
      {},
    );
    assert.equal(finalRead.entries.length, 5);
  });

  it("retries pre-write ENOENT for all methods, retries post-write ECONNRESET ONLY for readBlackboard, and respects AbortSignal", async () => {
    const tmpDir = createShortTmpDir("pt-retry-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/retry", "run-retry", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    const { handler } = createInMemoryBridgeHandler();
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);

    const client = new UnixSocketBridgeClient({
      retryDelaysMs: [25, 40, 60, 100],
    });

    // 1. Pre-write ENOENT: start server 50ms after mutating postBlackboard call begins
    const startTimer = setTimeout(() => {
      void server.start();
    }, 50);
    try {
      const posted = await client.postBlackboard(socketPath, "tok-valid-1", {
        kind: "decision",
        summary: "Succeeded after ENOENT backoff",
      });
      assert.equal(posted.entry.summary, "Succeeded after ENOENT backoff");
    } finally {
      clearTimeout(startTimer);
    }
    await server.close();

    // 2. Post-write ECONNRESET: flaky raw server drops first connection after receiving bytes
    const flakyPath = path.join(tmpDir, "flaky.sock");
    let dropCount = 0;
    let receivedCount = 0;
    const flakyServer = net.createServer((socket) => {
      socket.on("data", (buf) => {
        receivedCount += 1;
        const req = JSON.parse(buf.toString("utf8").trim()) as {
          id: string;
          method: string;
        };
        if (dropCount === 0) {
          dropCount += 1;
          socket.destroy();
          return;
        }
        socket.write(
          `${JSON.stringify({
            version: 1,
            id: req.id,
            ok: true,
            result: { contractVersion: 1, entries: [] },
          })}\n`,
        );
      });
    });
    await new Promise<void>((resolve) => flakyServer.listen(flakyPath, resolve));
    try {
      // Idempotent readBlackboard retries ECONNRESET and succeeds on attempt 2
      const readRes = await client.readBlackboard(flakyPath, "tok-valid-1", {});
      assert.equal(readRes.contractVersion, 1);
      assert.equal(receivedCount, 2);

      // Mutating postBlackboard MUST NOT retry post-write ECONNRESET (prevents duplicates)
      dropCount = 0;
      receivedCount = 0;
      await assert.rejects(
        () =>
          client.postBlackboard(flakyPath, "tok-valid-1", {
            kind: "warning",
            summary: "Must not duplicate",
          }),
        (err: unknown) =>
          err instanceof BridgeIpcClientError && err.code === "transport_error",
      );
      assert.equal(
        receivedCount,
        1,
        "Mutating call must not retry after request write",
      );
    } finally {
      await new Promise<void>((resolve) => flakyServer.close(() => resolve()));
    }

    // 3. AbortSignal cancels immediately during reconnect backoff
    const missingSock = path.join(tmpDir, "never-exists.sock");
    const abortCtrl = new AbortController();
    const slowClient = new UnixSocketBridgeClient({
      retryDelaysMs: [5_000, 5_000],
    });
    setTimeout(() => abortCtrl.abort(new Error("shutdown")), 40);
    const t0 = Date.now();
    await assert.rejects(
      () =>
        slowClient.readBlackboard(
          missingSock,
          "tok-valid-1",
          {},
          { signal: abortCtrl.signal },
        ),
      (err: unknown) =>
        err instanceof BridgeIpcClientError && err.code === "aborted",
    );
    assert.ok(Date.now() - t0 < 1_000, "AbortSignal should interrupt backoff promptly");
  });
});

describe("troop_propose_task validation & extensions/troop-worker-tools.ts", () => {
  const tempDirs: string[] = [];
  const servers: UnixSocketBridgeServer[] = [];
  const savedEnv = process.env[WORKER_BINDING_ENV_VAR];

  afterEach(async () => {
    unregisterRunBridge("worker-tools-inproc-run");
    if (savedEnv === undefined) {
      delete process.env[WORKER_BINDING_ENV_VAR];
    } else {
      process.env[WORKER_BINDING_ENV_VAR] = savedEnv;
    }
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("forbids verifyCommands, skipPerMergeVerify, and skipVerifier in helpers, schema, tool execute, and UDS server", async () => {
    // 1. Direct helper checks
    for (const field of FORBIDDEN_PROPOSAL_FIELDS) {
      assert.throws(
        () =>
          assertNoForbiddenProposalFields({
            ...makeSampleProposalParams(),
            [field]: field === "verifyCommands" ? ["echo pwn"] : false,
          }),
        new RegExp(field),
      );
      assert.throws(
        () =>
          validateBridgeProposeTaskParams({
            ...makeSampleProposalParams(),
            [field]: field === "verifyCommands" ? [] : true,
          }),
        new RegExp(field),
      );
    }

    // 2. Extension tool schema checks
    const host = createMockWorkerExtensionHost();
    troopWorkerTools(host.pi);

    assert.equal(host.tools.has("troop_blackboard_read"), true);
    assert.equal(host.tools.has("troop_blackboard_post"), true);
    assert.equal(host.tools.has("troop_propose_task"), true);

    const proposeTool = host.tools.get("troop_propose_task")!;
    const schema = proposeTool.parameters as {
      additionalProperties?: boolean;
      properties?: Record<string, unknown>;
    };
    assert.equal(schema.additionalProperties, false);
    for (const field of FORBIDDEN_PROPOSAL_FIELDS) {
      assert.equal(
        field in (schema.properties ?? {}),
        false,
        `Schema must not expose forbidden field "${field}"`,
      );
    }

    // 3. UDS server also enforces forbidden fields even if called directly over socket
    const tmpDir = createShortTmpDir("pt-forbid-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/forbid", "run-forbid", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });
    const { handler } = createInMemoryBridgeHandler();
    const server = new UnixSocketBridgeServer({ socketPath, handler });
    servers.push(server);
    await server.start();

    const client = new UnixSocketBridgeClient();
    for (const field of FORBIDDEN_PROPOSAL_FIELDS) {
      await assert.rejects(
        () =>
          client.call(socketPath, "tok-valid-1", "proposeTask", {
            ...makeSampleProposalParams(),
            [field]: field === "verifyCommands" ? ["rm -rf /"] : true,
          }),
        (err: unknown) =>
          err instanceof BridgeIpcClientError &&
          err.code === "invalid_request" &&
          err.message.includes(field),
      );
    }
  });

  it("supports in_process transport via worktree binding file and unix_socket transport via PI_SUBAGENT_EXTENSION_BINDINGS fallback", async () => {
    const tmpBase = createShortTmpDir("pt-ext-");
    tempDirs.push(tmpBase);

    // --- Case A: in_process transport via <worktreeGitDir>/pi-troop-binding.json ---
    const repoDir = path.join(tmpBase, "repo");
    const wtDir = path.join(tmpBase, "wt");
    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        repoDir,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", repoDir, "worktree", "add", "-b", "troop/r1/tasks/t1", wtDir],
      { stdio: "ignore" },
    );

    const { handler: inProcHandler, proposals: inProcProposals } =
      createInMemoryBridgeHandler({ validTokens: new Set(["tok-inproc"]) });
    registerRunBridge("worker-tools-inproc-run", inProcHandler);

    const bindingPath = resolveWorkerBindingPath(wtDir);
    writeWorkerBinding(bindingPath, {
      runId: "worker-tools-inproc-run",
      taskId: "t1",
      attempt: 1,
      token: "tok-inproc",
      transport: "in_process",
    });

    const hostA = createMockWorkerExtensionHost();
    troopWorkerTools(hostA.pi);
    hostA.fire("session_start", {}, { cwd: wtDir });

    const propResA = await hostA.tools.get("troop_propose_task")!.execute(
      "call-1",
      makeSampleProposalParams() as unknown as Record<string, unknown>,
    );
    assert.equal(inProcProposals.length, 1);
    assert.equal(
      (propResA.details as { proposal: ProposedTask }).proposal.title,
      "Add schema validation helper",
    );

    // Forbidden field rejected at runtime in execute()
    await assert.rejects(
      () =>
        hostA.tools.get("troop_propose_task")!.execute("call-2", {
          ...makeSampleProposalParams(),
          skipVerifier: true,
        }),
      /skipVerifier/,
    );

    hostA.fire("session_shutdown", {});
    // After session_shutdown, calling a tool errors cleanly (state cleared)
    await assert.rejects(
      () => hostA.tools.get("troop_blackboard_read")!.execute("call-3", {}),
      /not initialized/,
    );

    // --- Case B: unix_socket transport via PI_SUBAGENT_EXTENSION_BINDINGS fallback ---
    const socketPath = resolveBridgeSocketPath(repoDir, "run-uds-fallback", {
      env: { PI_TROOP_SOCK_DIR: tmpBase },
    });
    const { handler: udsHandler, entries: udsEntries, proposals: udsProposals } =
      createInMemoryBridgeHandler({ validTokens: new Set(["tok-uds-1"]) });
    const server = new UnixSocketBridgeServer({
      socketPath,
      handler: udsHandler,
    });
    servers.push(server);
    await server.start();

    const udsBinding: TroopExtensionBinding = {
      runId: "run-uds-fallback",
      taskId: "t2",
      attempt: 1,
      token: "tok-uds-1",
      transport: "unix_socket",
      socketPath,
    };
    assert.throws(
      () =>
        validateWorkerBinding({
          ...udsBinding,
          socketPath: undefined,
        }),
      /socketPath is required/,
    );

    process.env[WORKER_BINDING_ENV_VAR] = JSON.stringify({
      [WORKER_BINDING_ENV_KEY]: udsBinding,
    });
    assert.deepEqual(readWorkerBindingFromEnv(process.env), udsBinding);

    // Use a non-git directory as ctx.cwd so file lookup fails and env fallback kicks in
    const nonGitDir = path.join(tmpBase, "not-a-git-repo");
    const hostB = createMockWorkerExtensionHost();
    troopWorkerTools(hostB.pi);
    hostB.fire("session_start", {}, { cwd: nonGitDir });

    await hostB.tools.get("troop_blackboard_post")!.execute("call-b1", {
      kind: "interface_note",
      summary: "Posted over unix_socket via env fallback",
    });
    await hostB.tools.get("troop_propose_task")!.execute(
      "call-b2",
      makeSampleProposalParams({ title: "UDS follow-up" }) as unknown as Record<
        string,
        unknown
      >,
    );
    const readB = await hostB.tools
      .get("troop_blackboard_read")!
      .execute("call-b3", {});
    assert.equal(udsEntries.length, 1);
    assert.equal(udsProposals.length, 1);
    assert.equal(
      (readB.details as { entries: BlackboardEntry[] }).entries.length,
      1,
    );

    // Firing session_shutdown aborts an in-flight UDS call promptly without calling process.exit()
    await server.close();
    const pendingCall = hostB.tools
      .get("troop_blackboard_read")!
      .execute("call-b4-abort", {});
    setTimeout(() => hostB.fire("session_shutdown", {}), 35);
    await assert.rejects(
      () => pendingCall,
      (err: unknown) =>
        err instanceof BridgeIpcClientError && err.code === "aborted",
    );
  });
});

describe("Cross-process /reload reconnect via child_process.spawn", () => {
  const tempDirs: string[] = [];
  const servers: UnixSocketBridgeServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it("reconnects cleanly across parent UnixSocketBridgeServer stop/rebind (/reload) without calling process.exit()", async () => {
    const tmpDir = createShortTmpDir("pt-reload-");
    tempDirs.push(tmpDir);
    const repoRoot = path.join(tmpDir, "repo");
    const socketPath = resolveBridgeSocketPath(repoRoot, "run-reload-e2e", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    const sharedState = createInMemoryBridgeHandler({
      validTokens: new Set(["tok-reload-secret"]),
    });

    const server1 = new UnixSocketBridgeServer({
      socketPath,
      handler: sharedState.handler,
    });
    servers.push(server1);
    await server1.start();

    const workerToolsUrl = new URL(
      "../extensions/troop-worker-tools.ts",
      import.meta.url,
    ).href;
    const childScriptPath = path.join(tmpDir, "child-worker.mjs");
    writeFileSync(
      childScriptPath,
      `
import readline from "node:readline";
import troopWorkerTools from ${JSON.stringify(workerToolsUrl)};

const handlers = new Map();
const tools = new Map();
const pi = {
  on(ev, fn) {
    const arr = handlers.get(ev) ?? [];
    arr.push(fn);
    handlers.set(ev, arr);
  },
  registerTool(t) {
    tools.set(t.name, t);
  },
};

troopWorkerTools(pi);
for (const fn of handlers.get("session_start") ?? []) {
  fn({}, { cwd: ${JSON.stringify(path.join(tmpDir, "no-git-dir"))} });
}

// 1. Initial call before parent /reload
const before = await tools.get("troop_blackboard_read").execute("c0", {});
if (before.details.contractVersion !== 1) {
  throw new Error("Unexpected initial contractVersion");
}
process.stdout.write("READY_FOR_RELOAD\\n");

// Wait for parent to stop server1 and signal us
const rl = readline.createInterface({ input: process.stdin });
for await (const line of rl) {
  if (line.trim() === "CALL_DURING_RELOAD") {
    rl.close();
    break;
  }
}

// 2. Call while parent server is down (must reconnect via backoff once server2 binds)
const posted = await tools.get("troop_blackboard_post").execute("c1", {
  kind: "discovery",
  summary: "Survived parent reload",
});
const proposed = await tools.get("troop_propose_task").execute("c2", {
  title: "Post-reload task",
  description: "Verify cross-process proposal after reload",
  dependsOn: ["t1"],
  ownedPaths: ["src/after-reload.ts"],
  acceptanceCriteria: ["Passes after reload"],
  rationale: "Discovered after reload",
});
const after = await tools.get("troop_blackboard_read").execute("c3", {});

// 3. Fire session_shutdown and prove process is still alive (did NOT call process.exit)
for (const fn of handlers.get("session_shutdown") ?? []) {
  fn({}, {});
}
process.stdout.write(
  "RESULT:" +
    JSON.stringify({
      entryId: posted.details.entry.id,
      proposalId: proposed.details.proposal.id,
      entriesCount: after.details.entries.length,
    }) +
    "\\n",
);
process.stdout.write("SHUTDOWN_ALIVE\\n");
`,
      "utf8",
    );

    const binding: TroopExtensionBinding = {
      runId: "run-reload-e2e",
      taskId: "t1",
      attempt: 1,
      token: "tok-reload-secret",
      transport: "unix_socket",
      socketPath,
    };

    const child = spawn(process.execPath, [childScriptPath], {
      cwd: path.dirname(fileURLToPath(import.meta.url)),
      env: {
        ...process.env,
        [WORKER_BINDING_ENV_VAR]: JSON.stringify({
          [WORKER_BINDING_ENV_KEY]: binding,
        }),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let reloadStarted = false;

    const exitResult = await new Promise<{
      code: number | null;
      signal: NodeJS.Signals | null;
    }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        child.kill("SIGKILL");
        reject(
          new Error(
            `Cross-process reload test timed out. stdout=${stdoutBuf} stderr=${stderrBuf}`,
          ),
        );
      }, 15_000);

      child.stderr.on("data", (d: Buffer) => {
        stderrBuf += d.toString("utf8");
      });

      child.stdout.on("data", (d: Buffer) => {
        stdoutBuf += d.toString("utf8");
        if (!reloadStarted && stdoutBuf.includes("READY_FOR_RELOAD")) {
          reloadStarted = true;
          void (async () => {
            // Simulate parent /reload: close server1 (unlinking socket),
            // let child begin tool call during outage, then rebind server2 at same path after 150ms.
            await server1.close();
            assert.equal(existsSync(socketPath), false);
            child.stdin.write("CALL_DURING_RELOAD\n");
            child.stdin.end();

            await new Promise((r) => setTimeout(r, 150));
            const server2 = new UnixSocketBridgeServer({
              socketPath,
              handler: sharedState.handler,
            });
            servers.push(server2);
            await server2.start();
          })().catch((err) => {
            clearTimeout(timeout);
            child.kill("SIGKILL");
            reject(err);
          });
        }
      });

      child.once("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });

      child.once("exit", (code, signal) => {
        clearTimeout(timeout);
        resolve({ code, signal });
      });
    });

    assert.equal(
      exitResult.code,
      0,
      `Child exited with code ${String(exitResult.code)}, stderr: ${stderrBuf}`,
    );
    assert.equal(exitResult.signal, null);
    assert.match(stdoutBuf, /SHUTDOWN_ALIVE/);

    const resultLine = stdoutBuf
      .split("\n")
      .find((line) => line.startsWith("RESULT:"));
    assert.ok(resultLine, `Missing RESULT line in stdout: ${stdoutBuf}`);
    const parsed = JSON.parse(resultLine.slice("RESULT:".length)) as {
      entryId: string;
      proposalId: string;
      entriesCount: number;
    };
    assert.equal(parsed.entryId, "bb-1");
    assert.equal(parsed.proposalId, "prop-1");
    assert.equal(parsed.entriesCount, 1);
    assert.equal(sharedState.entries.length, 1);
    assert.equal(sharedState.proposals.length, 1);
  });

  it("supports static UnixSocketBridgeClient.call and safely handles non-serializable handler results", async () => {
    const tmpDir = createShortTmpDir("pt-static-");
    tempDirs.push(tmpDir);
    const socketPath = resolveBridgeSocketPath("/repo/static", "run-static", {
      env: { PI_TROOP_SOCK_DIR: tmpDir },
    });

    const { handler } = createInMemoryBridgeHandler();
    let returnCircular = false;
    const wrappedHandler: BridgeHandler = {
      ...handler,
      async readBlackboard(token, params) {
        if (returnCircular) {
          const circular: Record<string, unknown> = { ok: true };
          circular.self = circular;
          return circular as unknown as Awaited<
            ReturnType<BridgeHandler["readBlackboard"]>
          >;
        }
        return handler.readBlackboard(token, params);
      },
    };
    const server = new UnixSocketBridgeServer({
      socketPath,
      handler: wrappedHandler,
    });
    servers.push(server);
    await server.start();

    assert.equal(Object.hasOwn(UnixSocketBridgeClient, "call"), true);
    const res = await UnixSocketBridgeClient.call<{
      contractVersion: number;
      entries: unknown[];
    }>(socketPath, "tok-valid-1", "readBlackboard", {});
    assert.equal(res.contractVersion, 1);
    assert.deepEqual(res.entries, []);

    returnCircular = true;
    await assert.rejects(
      () => UnixSocketBridgeClient.call(socketPath, "tok-valid-1", "readBlackboard", {}),
      (err: unknown) =>
        err instanceof BridgeIpcClientError &&
        err.code === "handler_error" &&
        /serialize/i.test(err.message),
    );
  });
});
