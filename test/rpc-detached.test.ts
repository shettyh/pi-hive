import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { MAX_SUBAGENT_TIMEOUT_MS } from "../src/config.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  DEFAULT_PROCESS_TERMINAL_GRACE_MS,
  DEFAULT_SUBAGENT_RPC_EVENTS,
  PiSubagentsRpcClient,
  SUBAGENT_RPC_PROTOCOL_VERSION,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
  buildRpcSpawnParams,
  formatRpcModelWithThinking,
  mapRpcStatusState,
  parseRpcStatusReply,
  type SubagentRpcEventNames,
  type SubagentRpcPingData,
  type SubagentRpcRequestEnvelope,
} from "../src/runner/pi-subagents-rpc.ts";
import {
  EXTERNAL_RUNS_REGISTRY_SYMBOL,
  FleetRunsPublisher,
  PiSubagentsAdapter,
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_UPDATE_EVENT,
  type PiEventBus,
} from "../src/runner/pi-subagents.ts";
import type { RunnerEvent, SpawnRequest } from "../src/types.ts";

function makeMockEventBus(): {
  bus: PiEventBus;
  emitted: Array<{ channel: string; data: unknown }>;
} {
  const listeners = new Map<string, Set<(data: unknown) => void>>();
  const emitted: Array<{ channel: string; data: unknown }> = [];

  const bus: PiEventBus = {
    emit(channel, data) {
      emitted.push({ channel, data });
      const set = listeners.get(channel);
      if (!set) return;
      for (const fn of [...set]) {
        fn(data);
      }
    },
    on(channel, handler) {
      let set = listeners.get(channel);
      if (!set) {
        set = new Set();
        listeners.set(channel, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  };

  return { bus, emitted };
}

interface MockAsyncRunRecord {
  runId: string;
  toolCallId: string;
  agent: string;
  state: string;
  /** Optional stale in-memory state reported in asyncSnapshot.runs[] (pi-subagents@0.90.0 race). */
  snapshotState?: string;
  lastActivityAt?: number;
  inSnapshot: boolean;
  usage?: {
    input: number;
    output: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost: number;
    turns?: number;
  };
  spawnParams?: Record<string, unknown>;
}

class MockPiSubagentsRpcServer {
  readonly requests: SubagentRpcRequestEnvelope[] = [];
  readonly runs = new Map<string, MockAsyncRunRecord>();
  readonly toolCallIdToRunId = new Map<string, string>();
  readonly steers: Array<{ id: string; message: string; mode?: string }> = [];
  readonly stops: string[] = [];

  private nextRunSeq = 1;
  private readonly bus: PiEventBus;
  private readonly events: SubagentRpcEventNames;
  private readonly emitStartedOnSpawn: boolean;
  private readonly unsub: () => void;

  costChildren: Array<{
    runId: string;
    agent: string;
    usage: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
      cost: number;
      turns?: number;
    };
  }> = [];

  constructor(
    bus: PiEventBus,
    opts?: {
      events?: Partial<SubagentRpcEventNames>;
      emitStartedOnSpawn?: boolean;
    },
  ) {
    this.bus = bus;
    this.events = {
      ...DEFAULT_SUBAGENT_RPC_EVENTS,
      ...opts?.events,
    };
    this.emitStartedOnSpawn = opts?.emitStartedOnSpawn ?? false;

    this.unsub = this.bus.on(SUBAGENT_RPC_REQUEST_EVENT, (raw) => {
      this.handleRequest(raw as SubagentRpcRequestEnvelope);
    });
  }

  getPingData(): SubagentRpcPingData {
    return {
      version: SUBAGENT_RPC_PROTOCOL_VERSION,
      methods: ["ping", "status", "spawn", "steer", "stop", "cost"],
      capabilities: {
        status: true,
        asyncSpawn: true,
        steer: true,
        nonRecoveringSteer: true,
        stop: true,
        cost: { version: 1 },
      },
      events: { ...this.events },
    };
  }

  emitReady(): void {
    this.bus.emit(SUBAGENT_RPC_READY_EVENT, this.getPingData());
  }

  seedRun(rec: MockAsyncRunRecord): void {
    this.runs.set(rec.runId, rec);
    this.toolCallIdToRunId.set(rec.toolCallId, rec.runId);
  }

  emitAsyncStarted(runId: string): void {
    const rec = this.runs.get(runId);
    if (!rec) return;
    this.bus.emit(this.events.asyncStarted, {
      id: rec.runId,
      toolCallId: rec.toolCallId,
      agent: rec.agent,
      mode: "single",
    });
  }

  emitChildStatus(
    runId: string,
    status: "started" | "stopping" | "stopped",
    ts = Date.now(),
  ): void {
    this.bus.emit(this.events.childStatus, {
      type: "subagent.child-status",
      version: 1,
      runId,
      childId: "child-0",
      status,
      ts,
    });
  }

  emitAsyncComplete(
    runId: string,
    payload: Record<string, unknown>,
  ): void {
    const rec = this.runs.get(runId);
    this.bus.emit(this.events.asyncComplete, {
      runId,
      id: runId,
      ...(rec ? { toolCallId: rec.toolCallId } : {}),
      ...payload,
    });
  }

  emitProcessTerminal(
    runId: string,
    state: "observed" | "unknown" | "pending",
    extra?: Record<string, unknown>,
  ): void {
    this.bus.emit(this.events.processTerminal, {
      version: 1,
      runId,
      state,
      ...extra,
    });
  }

  emitJobsChanged(): void {
    this.bus.emit(this.events.jobsChanged, { version: 1 });
  }

  dispose(): void {
    this.unsub();
  }

  private reply(
    requestId: string,
    method: string,
    payload:
      | { success: true; data: unknown }
      | { success: false; error: { code: string; message: string } },
  ): void {
    queueMicrotask(() => {
      this.bus.emit(`${SUBAGENT_RPC_REPLY_EVENT_PREFIX}${requestId}`, {
        version: SUBAGENT_RPC_PROTOCOL_VERSION,
        requestId,
        method,
        ...payload,
      });
    });
  }

  private resolveRun(idOrAlias: string): MockAsyncRunRecord | undefined {
    const direct = this.runs.get(idOrAlias);
    if (direct) return direct;
    const mapped = this.toolCallIdToRunId.get(idOrAlias);
    if (mapped) return this.runs.get(mapped);
    return undefined;
  }

  private handleRequest(req: SubagentRpcRequestEnvelope): void {
    this.requests.push(req);

    if (req.method === "ping") {
      this.reply(req.requestId, "ping", {
        success: true,
        data: this.getPingData(),
      });
      return;
    }

    if (req.method === "spawn") {
      const params = req.params ?? {};
      const runId = `async-run-${this.nextRunSeq++}`;
      const toolCallId = `rpc-spawn-${req.requestId}`;
      const rec: MockAsyncRunRecord = {
        runId,
        toolCallId,
        agent: String(params.agent ?? "troop-worker"),
        state: "running",
        lastActivityAt: Date.now(),
        inSnapshot: true,
        spawnParams: { ...params },
      };
      this.runs.set(runId, rec);
      this.toolCallIdToRunId.set(toolCallId, runId);

      if (this.emitStartedOnSpawn) {
        // Emit synchronously BEFORE the async reply resolves to test correlation!
        this.emitAsyncStarted(runId);
      }

      this.reply(req.requestId, "spawn", {
        success: true,
        data: {
          text: `Async: ${rec.agent} [${runId}]`,
          details: {
            mode: "single",
            runId,
            asyncId: runId,
            toolCallId,
            results: [],
          },
        },
      });
      return;
    }

    if (req.method === "status") {
      const id = String(req.params?.id ?? "");
      const rec = this.resolveRun(id);
      if (!rec) {
        this.reply(req.requestId, "status", {
          success: false,
          error: {
            code: "not_found",
            message: `Async run "${id}" not found.`,
          },
        });
        return;
      }

      const snapshotRuns = [...this.runs.values()]
        .filter((r) => r.inSnapshot)
        .map((r) => ({
          id: r.runId,
          toolCallId: r.toolCallId,
          state: r.snapshotState ?? r.state,
          ...(r.lastActivityAt !== undefined
            ? { lastActivityAt: r.lastActivityAt }
            : {}),
        }));

      this.reply(req.requestId, "status", {
        success: true,
        data: {
          // Matches real pi-subagents@0.90.0 run-status.js: State is in text,
          // NOT in details.state!
          text: [
            `Run: ${rec.runId}`,
            `Tool call: ${rec.toolCallId}`,
            `State: ${rec.state}`,
          ].join("\n"),
          details: {
            mode: "single",
            runId: rec.runId,
            toolCallId: rec.toolCallId,
            results: [],
          },
          asyncSnapshot: {
            kind: "subagent-async-status",
            version: 1,
            runs: snapshotRuns,
          },
        },
      });
      return;
    }

    if (req.method === "steer") {
      const id = String(req.params?.id ?? "");
      const message = String(req.params?.message ?? "");
      const mode =
        typeof req.params?.mode === "string" ? req.params.mode : undefined;
      const rec = this.resolveRun(id);
      if (!rec || rec.state !== "running") {
        this.reply(req.requestId, "steer", {
          success: false,
          error: {
            code: rec ? "invalid_state" : "not_found",
            message: `Cannot steer run "${id}"`,
          },
        });
        return;
      }
      this.steers.push({ id: rec.runId, message, mode });
      this.reply(req.requestId, "steer", {
        success: true,
        data: {
          text: `Delivered steer to ${rec.runId}`,
          details: { deliveryStatus: "delivered" },
        },
      });
      return;
    }

    if (req.method === "stop") {
      const id = String(req.params?.id ?? "");
      const rec = this.resolveRun(id);
      if (!rec) {
        this.reply(req.requestId, "stop", {
          success: false,
          error: {
            code: "not_found",
            message: `Async run "${id}" not found.`,
          },
        });
        return;
      }
      if (rec.state !== "running" && rec.state !== "queued") {
        this.reply(req.requestId, "stop", {
          success: false,
          error: {
            code: "invalid_state",
            message: `Async run ${rec.runId} is ${rec.state}.`,
          },
        });
        return;
      }
      this.stops.push(rec.runId);
      // Matches real pi-subagents rpc.js:582: acceptance receipt, NOT terminal proof.
      this.reply(req.requestId, "stop", {
        success: true,
        data: {
          runId: rec.runId,
          previousState: rec.state,
          state: "stopping",
          message: `Stop requested for async run ${rec.runId}.`,
        },
      });
      return;
    }

    if (req.method === "cost") {
      this.reply(req.requestId, "cost", {
        success: true,
        data: {
          version: 1,
          parent: { input: 99999, output: 9999, cost: 9.99, turns: 50 },
          children: this.costChildren,
          childTotal: { input: 50000, output: 5000, cost: 5.0, turns: 20 },
          total: { input: 149999, output: 14999, cost: 14.99, turns: 70 },
          unresolvedAsyncChildren: 0,
        },
      });
      return;
    }

    this.reply(req.requestId, req.method, {
      success: false,
      error: {
        code: "unsupported_method",
        message: `Unsupported method ${req.method}`,
      },
    });
  }
}

function makeWorkerSpawnReq(
  overrides?: Partial<SpawnRequest>,
): SpawnRequest {
  return {
    ownerRunId: "run-phase2",
    nodeId: "t1:work:1",
    requestId: "req-worker-1",
    agent: "troop-worker",
    task: "Implement feature t1",
    cwd: "/tmp/wt-t1",
    context: "fresh",
    label: "troop t1 #1",
    workerExecutionMode: "rpc_detached",
    troopBinding: {
      runId: "run-phase2",
      taskId: "t1",
      attempt: 1,
      token: "secret-tok-1",
      transport: "unix_socket",
      socketPath: "/tmp/pt/abc123.sock",
    },
    ...overrides,
  };
}

describe("pi-subagents RPC pure helpers", () => {
  it("normalizes model:thinking suffixes and ignores thinking without model", () => {
    assert.equal(
      formatRpcModelWithThinking("anthropic/claude-sonnet-4-5", "high"),
      "anthropic/claude-sonnet-4-5:high",
    );
    assert.equal(
      formatRpcModelWithThinking("anthropic/claude-sonnet-4-5:medium", "high"),
      "anthropic/claude-sonnet-4-5:medium",
    );
    assert.equal(
      formatRpcModelWithThinking("claude-sonnet-4-5", "invalid-level"),
      "claude-sonnet-4-5",
    );
    assert.equal(formatRpcModelWithThinking(undefined, "high"), undefined);
    assert.equal(formatRpcModelWithThinking("   ", "low"), undefined);
  });

  it("builds strict SubagentFlatParams for RPC spawn with label clamp and extensionBindings", () => {
    const longLabel = "x".repeat(120);
    const params = buildRpcSpawnParams(
      makeWorkerSpawnReq({
        label: longLabel,
        model: "openai/gpt-5",
        thinking: "medium",
      }),
      { timeoutMs: 120_000 },
    );

    assert.equal(params.agent, "troop-worker");
    assert.equal(params.context, "fresh");
    assert.equal(params.async, true);
    assert.equal(params.acceptance, false);
    assert.equal(params.label, "x".repeat(80));
    assert.equal(params.model, "openai/gpt-5:medium");
    assert.equal(params.timeoutMs, 120_000);
    assert.equal("thinking" in params, false);
    assert.equal("intercomBridge" in params, false);
    assert.deepEqual(params.extensionBindings, {
      "pi-troop/1": {
        runId: "run-phase2",
        taskId: "t1",
        attempt: 1,
        token: "secret-tok-1",
        transport: "unix_socket",
        socketPath: "/tmp/pt/abc123.sock",
      },
    });
  });

  it("explicitly sets MAX_SUBAGENT_TIMEOUT_MS by default in buildRpcSpawnParams and honors req.timeoutMs overrides", () => {
    const defaultParams = buildRpcSpawnParams(makeWorkerSpawnReq());
    assert.equal(defaultParams.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    assert.equal(defaultParams.timeoutMs, 2_147_483_647);

    const reqOverride = buildRpcSpawnParams(
      makeWorkerSpawnReq({ timeoutMs: 300_000 }),
      { timeoutMs: 120_000 },
    );
    assert.equal(reqOverride.timeoutMs, 300_000);

    for (const bad of [0, -5, 2.5, Number.NaN, MAX_SUBAGENT_TIMEOUT_MS + 1]) {
      assert.equal(
        buildRpcSpawnParams(makeWorkerSpawnReq({ timeoutMs: bad }), {
          timeoutMs: 90_000,
        }).timeoutMs,
        90_000,
      );
      assert.equal(
        buildRpcSpawnParams(makeWorkerSpawnReq({ timeoutMs: bad })).timeoutMs,
        MAX_SUBAGENT_TIMEOUT_MS,
      );
    }
  });

  it("uses 4000ms default processTerminalGraceMs and prefers terminal details/text state over stale non-terminal asyncSnapshot", () => {
    assert.equal(DEFAULT_PROCESS_TERMINAL_GRACE_MS, 4_000);
    assert.equal(mapRpcStatusState("complete"), "completed");
    assert.equal(mapRpcStatusState("paused"), "stopped");
    assert.equal(mapRpcStatusState("rejected"), "failed");
    assert.equal(mapRpcStatusState("partial"), "failed");

    const ts = 1_765_000_000_000;

    // Non-terminal states: asyncSnapshot > details.state > text State line
    const nonTerminalFromSnapshot = parseRpcStatusReply("rpc-spawn-req-1", {
      text: "Run: async-9\nState: queued",
      details: { runId: "async-9", state: "queued" },
      asyncSnapshot: {
        runs: [{ id: "async-9", state: "running", lastActivityAt: ts }],
      },
    });
    assert.equal(nonTerminalFromSnapshot.runId, "async-9");
    assert.equal(nonTerminalFromSnapshot.state, "running");
    assert.equal(
      nonTerminalFromSnapshot.lastActivityAt,
      new Date(ts).toISOString(),
    );

    // Regression: terminal data.text ("State: complete") MUST beat stale
    // in-memory asyncSnapshot ("running") as observed in pi-subagents@0.90.0.
    const terminalTextBeatsStaleSnapshot = parseRpcStatusReply("async-9b", {
      text: "Run: async-9b\nTool call: rpc-spawn-req-9b\nState: complete\nResult: /tmp/r.json",
      details: { mode: "single", runId: "async-9b", results: [] },
      asyncSnapshot: {
        runs: [{ id: "async-9b", state: "running", lastActivityAt: ts }],
      },
    });
    assert.equal(terminalTextBeatsStaleSnapshot.runId, "async-9b");
    assert.equal(terminalTextBeatsStaleSnapshot.state, "completed");
    assert.equal(
      terminalTextBeatsStaleSnapshot.lastActivityAt,
      new Date(ts).toISOString(),
    );

    // Terminal data.text ("State: failed") also beats stale "queued" asyncSnapshot
    const terminalFailedBeatsQueued = parseRpcStatusReply("async-9c", {
      text: "Run: async-9c\nState: failed",
      details: { mode: "single", runId: "async-9c", results: [] },
      asyncSnapshot: {
        runs: [{ id: "async-9c", state: "queued" }],
      },
    });
    assert.equal(terminalFailedBeatsQueued.state, "failed");

    // Terminal details.state beats stale non-terminal asyncSnapshot and text
    const terminalDetailsBeatsStaleSnapshot = parseRpcStatusReply("async-9d", {
      text: "Run: async-9d\nState: failed",
      details: { runId: "async-9d", state: "stopped" },
      asyncSnapshot: {
        runs: [{ id: "async-9d", state: "running", lastActivityAt: ts }],
      },
    });
    assert.equal(terminalDetailsBeatsStaleSnapshot.state, "stopped");

    const fromDetails = parseRpcStatusReply("async-10", {
      text: "Run: async-10\nState: failed",
      details: { runId: "async-10", state: "complete" },
    });
    assert.equal(fromDetails.state, "completed");

    const fromText = parseRpcStatusReply("rpc-spawn-req-11", {
      text: "Run: async-11\nTool call: rpc-spawn-req-11\nState: complete\nResult: /tmp/r.json",
      details: { mode: "single", runId: "async-11", results: [] },
    });
    assert.equal(fromText.runId, "async-11");
    assert.equal(fromText.state, "completed");
  });
});

describe("PiSubagentsAdapter hybrid delegation + rpc_detached execution", () => {
  afterEach(() => {
    const reg = (globalThis as Record<PropertyKey, unknown>)[
      EXTERNAL_RUNS_REGISTRY_SYMBOL
    ] as { runs?: Map<string, unknown> } | undefined;
    reg?.runs?.clear();
  });

  it("routes scout/verifier to delegation (with FleetRunsPublisher) and rpc_detached worker to RPC (without duplicate Fleet card)", async () => {
    const { bus, emitted } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus, {
      emitStartedOnSpawn: true,
    });
    const fleet = new FleetRunsPublisher("sess-rpc-1");

    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { fleetPublisher: fleet, defaultTimeoutMs: 90_000 },
    );

    // Bare adapter before RPC ready has supportsSteer === false
    assert.equal(adapter.supportsSteer, false);
    server.emitReady();
    assert.equal(adapter.supportsSteer, true);

    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    // 1. Scout stays on delegation even if workerExecutionMode were set
    const { runId: scoutRunId } = await adapter.spawn({
      ownerRunId: "run-phase2",
      nodeId: "scout:1",
      requestId: "req-scout-1",
      agent: "troop-scout",
      task: "Scout repo",
      cwd: "/tmp/scout",
      context: "fresh",
      workerExecutionMode: "rpc_detached",
    });
    assert.equal(scoutRunId, "req-scout-1");
    assert.equal(
      emitted.filter((e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT)
        .length,
      1,
    );

    // 2. Verifier stays on delegation too
    const { runId: verifierRunId } = await adapter.spawn({
      ownerRunId: "run-phase2",
      nodeId: "t1:verify:1",
      requestId: "req-verify-1",
      agent: "troop-verifier",
      task: "Verify t1",
      cwd: "/tmp/verify",
      context: "fresh",
      workerExecutionMode: "rpc_detached",
    });
    assert.equal(verifierRunId, "req-verify-1");
    assert.equal(
      emitted.filter((e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT)
        .length,
      2,
    );

    // 3. Worker in rpc_detached routes to subagents:rpc:v1:request spawn
    const { runId: workerRunId } = await adapter.spawn(
      makeWorkerSpawnReq({
        model: "anthropic/claude-sonnet-4-5",
        thinking: "high",
      }),
    );
    assert.equal(workerRunId, "async-run-1");
    assert.equal(
      emitted.filter((e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT)
        .length,
      2,
    );

    // Verify RPC spawn envelope used req.requestId (so toolCallId = rpc-spawn-<reqId>)
    const spawnReq = server.requests.find((r) => r.method === "spawn");
    assert.ok(spawnReq);
    assert.equal(spawnReq.requestId, "req-worker-1");
    assert.equal(spawnReq.params?.model, "anthropic/claude-sonnet-4-5:high");
    assert.equal(spawnReq.params?.acceptance, false);
    assert.equal(spawnReq.params?.async, true);
    assert.deepEqual(spawnReq.params?.extensionBindings, {
      "pi-troop/1": {
        runId: "run-phase2",
        taskId: "t1",
        attempt: 1,
        token: "secret-tok-1",
        transport: "unix_socket",
        socketPath: "/tmp/pt/abc123.sock",
      },
    });

    // FleetRunsPublisher should ONLY have scout + verifier, NOT detached worker
    const globalFleet = (globalThis as Record<PropertyKey, unknown>)[
      EXTERNAL_RUNS_REGISTRY_SYMBOL
    ] as { runs: Map<string, Record<string, unknown>> };
    assert.equal(globalFleet.runs.size, 2);
    assert.equal(globalFleet.runs.has(`sess-rpc-1\0${scoutRunId}`), true);
    assert.equal(globalFleet.runs.has(`sess-rpc-1\0${verifierRunId}`), true);
    assert.equal(globalFleet.runs.has(`sess-rpc-1\0${workerRunId}`), false);

    // Synchronous asyncStarted emitted inside spawn was correlated once!
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
      type: "started",
      runId: workerRunId,
      requestId: "req-worker-1",
      nodeId: "t1:work:1",
    });

    // childStatus resets watchdog via progress event
    server.emitChildStatus(workerRunId, "started");
    assert.equal(events[1]?.type, "progress");
    assert.equal(events[1]?.runId, workerRunId);

    // asyncComplete delivers terminal event + usage; duplicate is ignored
    server.emitAsyncComplete(workerRunId, {
      success: true,
      status: "completed",
      summary: "Implemented t1",
      results: [
        {
          agent: "troop-worker",
          status: "completed",
          output: "All checks green",
          usage: {
            input: 1500,
            output: 400,
            cacheRead: 250,
            cacheWrite: 100,
            cost: 0.06,
            turns: 4,
          },
        },
      ],
    });
    server.emitAsyncComplete(workerRunId, {
      success: false,
      error: "late duplicate",
    });

    assert.equal(events.length, 3);
    assert.equal(events[2]?.type, "completed");
    assert.equal(events[2]?.output, "All checks green");
    assert.deepEqual(events[2]?.usage, {
      inputTokens: 1500,
      outputTokens: 400,
      cacheReadTokens: 250,
      cacheWriteTokens: 100,
      costUsd: 0.06,
      turns: 4,
    });

    fleet.dispose();
    adapter.dispose();
    server.dispose();
  });

  it("emits MAX_SUBAGENT_TIMEOUT_MS by default on rpc_detached spawns and forwards req.timeoutMs when configured", async () => {
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);
    server.emitReady();

    // Production instantiation: no defaultTimeoutMs provided
    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { workerExecutionMode: "rpc_detached" },
    );
    try {
      await adapter.spawn(makeWorkerSpawnReq({ requestId: "req-rpc-default" }));
      await adapter.spawn(
        makeWorkerSpawnReq({
          requestId: "req-rpc-custom",
          timeoutMs: 600_000,
        }),
      );

      const spawns = server.requests.filter((r) => r.method === "spawn");
      assert.equal(spawns.length, 2);
      assert.equal(spawns[0]!.params?.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(spawns[1]!.params?.timeoutMs, 600_000);
    } finally {
      adapter.dispose();
      server.dispose();
    }
  });

  it("supports live steer on detached workers, rejects steer on delegation runs, and separates stop receipt from terminal event", async () => {
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);
    server.emitReady();

    let jobsChangedCallbacks = 0;
    const adapter = new PiSubagentsAdapter(
      { events: bus },
      {
        workerExecutionMode: "rpc_detached",
        jobsChangedCoalesceMs: 20,
        onJobsChanged: () => {
          jobsChangedCallbacks++;
        },
      },
    );
    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    // Delegation run cannot be steered
    const { runId: scoutId } = await adapter.spawn({
      ownerRunId: "run-2",
      nodeId: "scout:1",
      requestId: "req-s1",
      agent: "troop-scout",
      task: "Scout",
      cwd: "/tmp/s",
      context: "fresh",
    });
    await assert.rejects(
      () => adapter.steer(scoutId, "focus on src/"),
      /does not support live steer/,
    );

    // Detached worker can be steered
    const { runId: workerId } = await adapter.spawn(
      makeWorkerSpawnReq({ requestId: "req-w-steer" }),
    );
    await adapter.steer(workerId, "Fix edge case in parser");
    assert.deepEqual(server.steers, [
      { id: workerId, message: "Fix edge case in parser", mode: "steer" },
    ]);

    // Coalesced jobsChanged fires once for a burst and produces no RunnerEvents
    server.emitJobsChanged();
    server.emitJobsChanged();
    server.emitJobsChanged();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(jobsChangedCallbacks, 1);
    assert.equal(events.length, 0);

    // stop() returns receipt without emitting premature stopped event
    await adapter.stop(workerId);
    assert.deepEqual(server.stops, [workerId]);
    assert.equal(events.length, 0);

    // Actual terminal stopped arrives via asyncComplete (omitting usage -> triggers child-scoped cost lookup)
    server.runs.get(workerId)!.state = "stopped";
    server.costChildren = [
      {
        runId: workerId,
        agent: "troop-worker",
        usage: { input: 220, output: 45, cost: 0.008, turns: 1 },
      },
    ];
    server.emitAsyncComplete(workerId, {
      success: false,
      stopped: true,
      status: "stopped",
      error: "Stopped by operator",
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "stopped");
    assert.equal(events[0]?.runId, workerId);
    assert.deepEqual(events[0]?.usage, {
      inputTokens: 220,
      outputTokens: 45,
      costUsd: 0.008,
      turns: 1,
    });

    // Calling stop() again on an already-terminal run is an idempotent no-op
    await adapter.stop(workerId);
    await adapter.stop("nonexistent-run-id");
    assert.deepEqual(server.stops, [workerId]);

    adapter.dispose();
    server.dispose();
  });

  it("uses processTerminal as crash safety net when asyncComplete never arrives, without duplicating normal completions", async () => {
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);
    server.emitReady();

    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { processTerminalGraceMs: 25 },
    );
    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    // Case 1: SIGKILL / OOM crash (processTerminal observed, no asyncComplete)
    const { runId: crashedId } = await adapter.spawn(
      makeWorkerSpawnReq({ requestId: "req-crash" }),
    );
    server.costChildren = [
      {
        runId: crashedId,
        agent: "troop-worker",
        usage: { input: 300, output: 50, cost: 0.01, turns: 1 },
      },
      {
        runId: "unrelated-child",
        agent: "other",
        usage: { input: 9000, output: 900, cost: 0.9, turns: 9 },
      },
    ];
    server.emitProcessTerminal(crashedId, "observed", {
      diagnostic: "SIGKILL",
    });

    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events.length, 1);
    assert.equal(events[0]?.type, "failed");
    assert.equal(events[0]?.runId, crashedId);
    assert.match(events[0]?.error ?? "", /SIGKILL/);
    assert.deepEqual(events[0]?.usage, {
      inputTokens: 300,
      outputTokens: 50,
      costUsd: 0.01,
      turns: 1,
    });
    // True crash performed initial status check + 2 extra re-polls (3 total)
    const crashStatusPolls = server.requests.filter(
      (r) => r.method === "status" && r.params?.id === crashedId,
    );
    assert.equal(crashStatusPolls.length, 3);

    // Case 2: processTerminal followed quickly by asyncComplete -> single completed event
    const { runId: normalId } = await adapter.spawn(
      makeWorkerSpawnReq({ requestId: "req-normal" }),
    );
    server.emitProcessTerminal(normalId, "observed");
    server.emitAsyncComplete(normalId, {
      success: true,
      status: "completed",
      results: [{ output: "Clean finish", usage: { input: 100, output: 20, cost: 0.005 } }],
    });

    await new Promise((r) => setTimeout(r, 60));
    const normalEvents = events.filter((e) => e.runId === normalId);
    assert.equal(normalEvents.length, 1);
    assert.equal(normalEvents[0]?.type, "completed");

    // Case 3: stop() requested + processTerminal without asyncComplete -> stopped
    const { runId: stoppedId } = await adapter.spawn(
      makeWorkerSpawnReq({ requestId: "req-stop-crash" }),
    );
    await adapter.stop(stoppedId);
    server.emitProcessTerminal(stoppedId, "observed", { reason: "sigterm" });

    await new Promise((r) => setTimeout(r, 120));
    const stoppedEvents = events.filter((e) => e.runId === stoppedId);
    assert.equal(stoppedEvents.length, 1);
    assert.equal(stoppedEvents[0]?.type, "stopped");

    adapter.dispose();
    server.dispose();
  });

  it("resolves delayed async-complete after process-terminal without false failures even with stale asyncSnapshot", async () => {
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);
    server.emitReady();

    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { processTerminalGraceMs: 25 },
    );
    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    // Scenario A: Worker wrote disk status.json ("complete") and exited (process-terminal),
    // grace expires before async-complete arrives, and targeted status() returns
    // disk-reconciled `State: complete` alongside a STALE `asyncSnapshot` ("running").
    const { runId: staleSnapId } = await adapter.spawn(
      makeWorkerSpawnReq({ requestId: "req-stale-snap" }),
    );
    const recA = server.runs.get(staleSnapId)!;
    recA.state = "complete"; // disk status.json -> data.text `State: complete`
    recA.snapshotState = "running"; // stale in-memory asyncSnapshot.runs[]
    server.costChildren = [
      {
        runId: staleSnapId,
        agent: "troop-worker",
        usage: { input: 420, output: 85, cost: 0.012, turns: 2 },
      },
    ];

    server.emitProcessTerminal(staleSnapId, "observed");

    // Wait past grace window so reconcileProcessTerminalCrash runs BEFORE async-complete.
    await new Promise((r) => setTimeout(r, 60));

    // Delayed async-complete arrives afterwards (must not duplicate or emit failed).
    server.emitAsyncComplete(staleSnapId, {
      success: true,
      status: "completed",
      results: [
        {
          output: "Finished cleanly",
          usage: { input: 420, output: 85, cost: 0.012, turns: 2 },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 20));

    const eventsA = events.filter((e) => e.runId === staleSnapId);
    assert.equal(eventsA.length, 1);
    assert.equal(eventsA[0]?.type, "completed");
    assert.equal(eventsA[0]?.error, undefined);
    assert.equal(
      eventsA.filter((e) => e.type === "failed").length,
      0,
    );
    assert.deepEqual(eventsA[0]?.usage, {
      inputTokens: 420,
      outputTokens: 85,
      costUsd: 0.012,
      turns: 2,
    });

    // Scenario B: Both data.text AND asyncSnapshot are still "running" when grace expires,
    // then delayed async-complete arrives during the re-poll window.
    const adapter2 = new PiSubagentsAdapter(
      { events: bus },
      { processTerminalGraceMs: 60 }, // repollDelayMs = 30ms -> window 60..120ms
    );
    const events2: RunnerEvent[] = [];
    adapter2.onEvent((e) => events2.push(e));
    const { runId: repollId } = await adapter2.spawn(
      makeWorkerSpawnReq({ requestId: "req-repoll-race" }),
    );
    server.emitProcessTerminal(repollId, "observed");

    // At 75ms: grace (60ms) has elapsed and poll #1 returned "running"; now in repoll #1 sleep.
    await new Promise((r) => setTimeout(r, 75));
    assert.equal(events2.length, 0);

    server.emitAsyncComplete(repollId, {
      success: true,
      status: "completed",
      results: [
        {
          output: "Delivered during repoll window",
          usage: { input: 510, output: 90, cost: 0.015, turns: 3 },
        },
      ],
    });

    // Wait well past full repoll window to confirm reconcile aborted cleanly without false failure.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(events2.length, 1);
    assert.equal(events2[0]?.type, "completed");
    assert.equal(events2[0]?.output, "Delivered during repoll window");
    assert.equal(events2.filter((e) => e.type === "failed").length, 0);

    // Scenario C: Delayed disk reconciliation — status() returns "running" on poll #1,
    // then transitions to disk `State: complete` (with stale asyncSnapshot "running") on poll #2.
    const { runId: diskCatchupId } = await adapter2.spawn(
      makeWorkerSpawnReq({ requestId: "req-disk-catchup" }),
    );
    const recC = server.runs.get(diskCatchupId)!;
    server.emitProcessTerminal(diskCatchupId, "observed");

    // Let grace (60ms) + poll #1 ("running") happen, then update disk state before poll #2.
    await new Promise((r) => setTimeout(r, 75));
    recC.state = "complete";
    recC.snapshotState = "running";

    await new Promise((r) => setTimeout(r, 80));
    const eventsC = events2.filter((e) => e.runId === diskCatchupId);
    assert.equal(eventsC.length, 1);
    assert.equal(eventsC[0]?.type, "completed");
    assert.equal(eventsC[0]?.error, undefined);

    adapter.dispose();
    adapter2.dispose();
    server.dispose();
  });

  it("reconciles surviving, completed, and unknown detached runs after /reload (including rpc-spawn-<reqId> & child-scoped cost)", async () => {
    const { bus } = makeMockEventBus();
    const customEvents: Partial<SubagentRpcEventNames> = {
      asyncComplete: "custom:async-complete",
      childStatus: "custom:child-status",
    };
    const server = new MockPiSubagentsRpcServer(bus, { events: customEvents });

    const activeTs = 1_765_100_000_000;
    server.seedRun({
      runId: "detached-live-1",
      toolCallId: "rpc-spawn-req-live-1",
      agent: "troop-worker",
      state: "running",
      lastActivityAt: activeTs,
      inSnapshot: true,
    });
    server.seedRun({
      runId: "detached-done-2",
      toolCallId: "rpc-spawn-req-done-2",
      agent: "troop-worker",
      state: "complete",
      inSnapshot: false,
    });
    server.costChildren = [
      {
        runId: "detached-done-2",
        agent: "troop-worker",
        usage: {
          input: 800,
          output: 200,
          cacheRead: 50,
          cost: 0.025,
          turns: 3,
        },
      },
      {
        runId: "other-session-child",
        agent: "reviewer",
        usage: { input: 50000, output: 10000, cost: 2.5, turns: 10 },
      },
    ];

    // Brand-new adapter after /reload (did NOT spawn either run, no ready emitted yet)
    const reloaded = new PiSubagentsAdapter(
      { events: bus },
      { workerExecutionMode: "rpc_detached" },
    );
    const events: RunnerEvent[] = [];
    reloaded.onEvent((e) => events.push(e));

    // 1. Recover lost spawn reply via rpc-spawn-<pendingSpawnRequestId>
    const liveSnap = await reloaded.status("rpc-spawn-req-live-1");
    assert.equal(liveSnap.runId, "detached-live-1");
    assert.equal(liveSnap.state, "running");
    assert.equal(liveSnap.lastActivityAt, new Date(activeTs).toISOString());

    // Adopted live run receives custom childStatus, steer(), and asyncComplete!
    server.emitChildStatus("detached-live-1", "started");
    await reloaded.steer("detached-live-1", "keep going");
    assert.deepEqual(server.steers, [
      { id: "detached-live-1", message: "keep going", mode: "steer" },
    ]);

    server.emitAsyncComplete("detached-live-1", {
      success: true,
      status: "completed",
      results: [{ output: "Finished after reload", usage: { input: 400, output: 100, cost: 0.015 } }],
    });
    assert.deepEqual(
      events.map((e) => e.type),
      ["progress", "completed"],
    );
    assert.equal(events[1]?.requestId, "req-live-1");
    assert.equal(events[1]?.output, "Finished after reload");

    // 2. Recover already-completed detached run + child-scoped cost (not parent/total!)
    const doneSnap = await reloaded.status("detached-done-2");
    assert.equal(doneSnap.runId, "detached-done-2");
    assert.equal(doneSnap.state, "completed");
    assert.deepEqual(doneSnap.usage, {
      inputTokens: 800,
      outputTokens: 200,
      cacheReadTokens: 50,
      costUsd: 0.025,
      turns: 3,
    });

    // 3. Unknown detached run returns state: "unknown"
    const missingSnap = await reloaded.status("detached-nonexistent");
    assert.equal(missingSnap.state, "unknown");

    reloaded.dispose();
    server.dispose();
  });

  it("adopts, steers, and stops surviving detached runs on /reload even with default delegation adapter options (no ready event)", async () => {
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);

    const activeTs = Date.parse("2026-12-11T16:00:00.000Z");
    server.seedRun({
      runId: "detached-live-default-1",
      toolCallId: "rpc-spawn-req-default-1",
      agent: "troop-worker",
      state: "running",
      lastActivityAt: activeTs,
      inSnapshot: true,
    });

    // Production wiring in extensions/index.ts constructs PiSubagentsAdapter with
    // default workerExecutionMode ("delegation") and no prior ready event.
    const reloaded = new PiSubagentsAdapter({ events: bus });
    assert.equal(reloaded.supportsSteer, false);

    // Non-prefixed activeRunId probe must lazily ping() and adopt the detached run.
    const snap = await reloaded.status("detached-live-default-1");
    assert.equal(snap.runId, "detached-live-default-1");
    assert.equal(snap.state, "running");
    assert.equal(snap.lastActivityAt, new Date(activeTs).toISOString());
    assert.equal(reloaded.supportsSteer, true);

    await reloaded.steer("detached-live-default-1", "focus on tests");
    assert.deepEqual(server.steers, [
      { id: "detached-live-default-1", message: "focus on tests", mode: "steer" },
    ]);

    // Also verify stop() works on an unadopted detached run from a fresh default adapter
    const reloaded2 = new PiSubagentsAdapter({ events: bus });
    await reloaded2.stop("detached-live-default-1");
    assert.deepEqual(server.stops, ["detached-live-default-1"]);

    reloaded.dispose();
    reloaded2.dispose();
    server.dispose();
  });

  it("handles missing RPC bridge gracefully on status probe without hanging", async () => {
    const { bus } = makeMockEventBus();
    const client = new PiSubagentsRpcClient(
      { events: bus },
      { pingTimeoutMs: 25, rpcTimeoutMs: 50 },
    );

    const snap = await client.status("rpc-spawn-missing");
    assert.equal(snap.state, "unknown");
    assert.equal(client.isReady(), false);

    client.dispose();
  });
});

describe("FakeRunnerAdapter detached reload helpers", () => {
  it("supports setRunState, seedDetachedRun, rpc-spawn alias lookup, lastActivityAt, and post-reload events", async () => {
    const fake = new FakeRunnerAdapter({ supportsSteer: true });
    const events: RunnerEvent[] = [];
    fake.onEvent((e) => events.push(e));

    const ts = "2026-12-11T12:00:00.000Z";
    const liveHandle = fake.seedDetachedRun({
      runId: "detached-1",
      requestId: "req-det-1",
      nodeId: "t1:work:1",
      state: "running",
      lastActivityAt: ts,
    });

    const byAlias = await fake.status("rpc-spawn-req-det-1");
    assert.equal(byAlias.runId, "detached-1");
    assert.equal(byAlias.state, "running");
    assert.equal(byAlias.lastActivityAt, ts);

    await fake.steer("detached-1", "check tests");
    assert.deepEqual(fake.steers, [
      { runId: "detached-1", message: "check tests" },
    ]);

    liveHandle.complete({
      output: "Done",
      usage: { inputTokens: 120, outputTokens: 30, costUsd: 0.004 },
    });
    assert.equal(events[0]?.type, "completed");
    assert.equal(events[0]?.requestId, "req-det-1");
    assert.equal((await fake.status("detached-1")).state, "completed");

    // Pre-seeded completed run with usage
    fake.setRunState("detached-2", {
      requestId: "req-det-2",
      state: "completed",
      usage: { inputTokens: 500, outputTokens: 100, costUsd: 0.02 },
      lastActivityAt: ts,
    });
    const doneSnap = await fake.status("rpc-spawn-req-det-2");
    assert.equal(doneSnap.runId, "detached-2");
    assert.equal(doneSnap.state, "completed");
    assert.equal(doneSnap.usage?.costUsd, 0.02);
    assert.equal(doneSnap.lastActivityAt, ts);
  });

  it("normalizes uppercase thinking in formatRpcModelWithThinking, exposes hasRun, cancels in-flight calls on dispose, and rolls back sync emit throws", async () => {
    // 1. Case normalization in formatRpcModelWithThinking
    assert.equal(
      formatRpcModelWithThinking("claude-sonnet", "HIGH"),
      "claude-sonnet:high",
    );
    assert.equal(
      formatRpcModelWithThinking("claude-sonnet:high", "LOW"),
      "claude-sonnet:high",
    );

    // 2. PiSubagentsRpcClient.hasRun parity & dispose() cancelling in-flight ping/call
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);
    const client = new PiSubagentsRpcClient({ events: bus });
    await client.ping();
    const { runId } = await client.spawn(
      makeWorkerSpawnReq({ requestId: "req-hasrun-1" }),
    );
    assert.equal(client.hasRun(runId), true);
    assert.equal(client.hasRun("rpc-spawn-req-hasrun-1"), true);
    assert.equal(client.hasRun("nonexistent-run"), false);
    client.dispose();
    server.dispose();

    // In-flight call/ping rejected cleanly on dispose() without flipping ready=true
    const { bus: silentBus } = makeMockEventBus();
    const silentClient = new PiSubagentsRpcClient(
      { events: silentBus },
      { pingTimeoutMs: 5_000, rpcTimeoutMs: 5_000 },
    );
    const inFlightPing = silentClient.ping();
    silentClient.dispose();
    await assert.rejects(
      () => inFlightPing,
      /disposed/i,
    );
    assert.equal(silentClient.isReady(), false);

    // 3. PiSubagentsAdapter.spawn rolls back tracking/fleetPublisher on synchronous emit throw
    const throwingBus: PiEventBus = {
      emit(channel) {
        if (channel === SUBAGENT_DELEGATION_REQUEST_EVENT) {
          throw new Error("sync delegation listener boom");
        }
      },
      on() {
        return () => {};
      },
    };
    const fleet = new FleetRunsPublisher("sess-rollback");
    const adapter = new PiSubagentsAdapter(
      { events: throwingBus },
      { fleetPublisher: fleet },
    );
    await assert.rejects(
      () =>
        adapter.spawn(
          makeWorkerSpawnReq({
            requestId: "req-sync-throw",
            agent: "troop-scout",
            workerExecutionMode: "delegation",
            troopBinding: undefined,
          }),
        ),
      /sync delegation listener boom/,
    );
    assert.equal((await adapter.status("req-sync-throw")).state, "unknown");
    assert.equal(fleet.unregister("req-sync-throw"), false);
    adapter.dispose();
    fleet.dispose();
  });

  it("emits sanitized currentAction and toolName on delegation updates, RPC childStatus events, and FakeRunnerAdapter progress", async () => {
    const { bus } = makeMockEventBus();
    const server = new MockPiSubagentsRpcServer(bus);
    server.emitReady();

    const adapter = new PiSubagentsAdapter({ events: bus });
    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    // 1. Delegation mode handleUpdate sanitizes multiline bash & edit tool summaries
    await adapter.spawn({
      ownerRunId: "run-obs",
      nodeId: "t1:work:1",
      requestId: "req-del-1",
      agent: "troop-worker",
      task: "Run tests",
      cwd: "/tmp/wt",
      context: "fresh",
      workerExecutionMode: "delegation",
    });

    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
      requestId: "req-del-1",
      currentTool: "bash",
      currentToolArgs: "cargo check\n  --workspace   --all-targets",
      recentOutput: "Checking core v0.1.0",
    });
    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
      requestId: "req-del-1",
      currentTool: "edit",
      currentToolArgs: "src/foo.ts",
    });
    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
      requestId: "req-del-1",
      recentOutput: "plain streaming output",
    });

    assert.equal(events[0]?.type, "progress");
    assert.equal(events[0]?.toolName, "bash");
    assert.equal(
      events[0]?.currentAction,
      "bash: cargo check --workspace --all-targets",
    );
    assert.equal(events[0]?.output, "Checking core v0.1.0");

    assert.equal(events[1]?.type, "progress");
    assert.equal(events[1]?.toolName, "edit");
    assert.equal(events[1]?.currentAction, "edit src/foo.ts");

    assert.equal(events[2]?.type, "progress");
    assert.equal(events[2]?.toolName, undefined);
    assert.equal(events[2]?.currentAction, undefined);
    assert.equal(events[2]?.output, "plain streaming output");

    // 2. RPC childStatus includes sanitized currentAction and optional toolName
    const { runId: rpcRunId } = await adapter.spawn(
      makeWorkerSpawnReq({ requestId: "req-rpc-obs" }),
    );
    server.emitChildStatus(rpcRunId, "started");
    bus.emit(DEFAULT_SUBAGENT_RPC_EVENTS.childStatus, {
      type: "subagent.child-status",
      version: 1,
      runId: rpcRunId,
      status: "running",
      currentTool: "bash",
      currentToolArgs: "npm --prefix sync-server\n  test",
      recentOutput: "ok 12 tests",
      ts: Date.now(),
    });
    bus.emit(DEFAULT_SUBAGENT_RPC_EVENTS.childStatus, {
      type: "subagent.child-status",
      version: 1,
      runId: rpcRunId,
      status: "running",
      currentAction: "inspecting\n  diff   output",
      ts: Date.now(),
    });

    const rpcProgress = events.filter(
      (e) => e.runId === rpcRunId && e.type === "progress",
    );
    assert.equal(rpcProgress.length, 3);
    assert.equal(rpcProgress[0]?.currentAction, undefined);
    assert.equal(rpcProgress[0]?.toolName, undefined);
    assert.equal(rpcProgress[0]?.output, "child:started");

    assert.equal(rpcProgress[1]?.toolName, "bash");
    assert.equal(
      rpcProgress[1]?.currentAction,
      "bash: npm --prefix sync-server test",
    );
    assert.equal(rpcProgress[1]?.output, "ok 12 tests");

    assert.equal(rpcProgress[2]?.currentAction, "inspecting diff output");
    assert.equal(rpcProgress[2]?.toolName, undefined);

    // 3. FakeRunnerAdapter forwards currentAction and toolName
    const fake = new FakeRunnerAdapter();
    const fakeEvents: RunnerEvent[] = [];
    fake.onEvent((e) => fakeEvents.push(e));
    const { runId: fakeRunId } = await fake.spawn(
      makeWorkerSpawnReq({ requestId: "req-fake-obs" }),
    );
    fake.emitProgress(fakeRunId, {
      output: "Building crate",
      currentAction: "bash: cargo build --release",
      toolName: "bash",
    });
    const fakeProg = fakeEvents.find((e) => e.type === "progress");
    assert.ok(fakeProg);
    assert.equal(fakeProg.toolName, "bash");
    assert.equal(fakeProg.currentAction, "bash: cargo build --release");
    assert.equal(fakeProg.output, "Building crate");

    adapter.dispose();
    server.dispose();
  });
});
