import type {
  TroopRole,
  RunUsage,
  RunnerAdapter,
  RunnerEvent,
  RunnerStatusSnapshot,
  SpawnRequest,
} from "../types.ts";
import {
  dispatchRunnerEvent,
  isTerminalRunnerState,
  stripRpcSpawnPrefix,
} from "./common.ts";

export interface FakeRunCompletion {
  output?: string;
  structuredOutput?: unknown;
  usage?: RunUsage;
}

export interface FakeRunProgress {
  output?: string;
  usage?: RunUsage;
  currentAction?: string;
  toolName?: string;
}

export interface FakeRunHandle {
  readonly runId: string;
  readonly request: SpawnRequest;
  emitStarted(): void;
  emitProgress(update: FakeRunProgress): void;
  complete(result?: FakeRunCompletion): void;
  fail(error: string, usage?: RunUsage): void;
  stop(opts?: { error?: string; usage?: RunUsage }): void;
}

export type FakeRunScript =
  | {
      kind: "complete";
      output?: string;
      structuredOutput?: unknown;
      usage?: RunUsage;
      progress?: readonly FakeRunProgress[];
    }
  | {
      kind: "fail";
      error: string;
      usage?: RunUsage;
      progress?: readonly FakeRunProgress[];
    }
  | {
      kind: "stop";
      error?: string;
      usage?: RunUsage;
      progress?: readonly FakeRunProgress[];
    }
  | {
      kind: "custom";
      run: (req: SpawnRequest, handle: FakeRunHandle) => void | Promise<void>;
    };

export interface FakeRunnerAdapterOptions {
  available?: boolean;
  supportsSteer?: boolean;
  autoEmitStarted?: boolean;
  onSpawn?: (req: SpawnRequest, handle: FakeRunHandle) => void | Promise<void>;
}

export interface FakeRunStatePatch {
  state?: RunnerStatusSnapshot["state"];
  usage?: RunUsage;
  lastActivityAt?: string;
  requestId?: string;
  nodeId?: string;
  ownerRunId?: string;
  agent?: TroopRole;
  cwd?: string;
}

export interface FakeDetachedRunSeed extends FakeRunStatePatch {
  runId: string;
}

interface FakeRunRecord {
  runId: string;
  request: SpawnRequest;
  state: RunnerStatusSnapshot["state"];
  usage?: RunUsage;
  lastActivityAt?: string;
  started: boolean;
  terminal: boolean;
}

export class FakeRunnerAdapter implements RunnerAdapter {
  readonly name = "fake";
  readonly supportsSteer: boolean;

  readonly requests: SpawnRequest[] = [];
  readonly steers: Array<{ runId: string; message: string }> = [];
  readonly stops: string[] = [];

  private available: boolean;
  private readonly autoEmitStarted: boolean;
  private onSpawnHandler?: (
    req: SpawnRequest,
    handle: FakeRunHandle,
  ) => void | Promise<void>;
  private spawnError?: Error;
  private nextRunSeq = 1;
  private readonly runs = new Map<string, FakeRunRecord>();
  private readonly requestIdToRunId = new Map<string, string>();
  private readonly listeners = new Set<(event: RunnerEvent) => void>();
  private readonly scriptQueue: FakeRunScript[] = [];
  private readonly agentScripts = new Map<TroopRole, FakeRunScript[]>();

  constructor(options?: FakeRunnerAdapterOptions) {
    this.available = options?.available ?? true;
    this.supportsSteer = options?.supportsSteer ?? false;
    this.autoEmitStarted = options?.autoEmitStarted ?? true;
    this.onSpawnHandler = options?.onSpawn;
  }

  setAvailable(available: boolean): void {
    this.available = available;
  }

  setSpawnError(err: Error | undefined): void {
    this.spawnError = err;
  }

  setOnSpawn(
    handler:
      | ((req: SpawnRequest, handle: FakeRunHandle) => void | Promise<void>)
      | undefined,
  ): void {
    this.onSpawnHandler = handler;
  }

  /**
   * Mutates an existing run's status snapshot or pre-seeds a detached run
   * (simulating surviving/completed detached processes across `/reload`).
   */
  setRunState(runId: string, patch: FakeRunStatePatch): FakeRunHandle {
    let record = this.resolveRecord(runId);
    if (!record) {
      const requestId = patch.requestId ?? `seeded-${runId}`;
      const state = patch.state ?? "running";
      record = {
        runId,
        request: {
          ownerRunId: patch.ownerRunId ?? "seeded-run",
          nodeId: patch.nodeId ?? `seeded:${runId}`,
          requestId,
          agent: patch.agent ?? "troop-worker",
          task: "",
          cwd: patch.cwd ?? "",
          context: "fresh",
        },
        state,
        started: state !== "queued",
        terminal: isTerminalRunnerState(state),
      };
      this.runs.set(runId, record);
      this.requestIdToRunId.set(requestId, runId);
    } else if (patch.requestId) {
      record.request = { ...record.request, requestId: patch.requestId };
      this.requestIdToRunId.set(patch.requestId, record.runId);
    }

    if (patch.state !== undefined) {
      record.state = patch.state;
      record.started = patch.state !== "queued" && patch.state !== "unknown";
      record.terminal = isTerminalRunnerState(patch.state);
    }
    if (patch.usage !== undefined) {
      record.usage = { ...patch.usage };
    }
    if (patch.lastActivityAt !== undefined) {
      record.lastActivityAt = patch.lastActivityAt;
    }

    return this.createHandle(record);
  }

  /**
   * Convenience wrapper around `setRunState` for pre-seeding detached runs
   * (with optional `requestId` so `status("rpc-spawn-<requestId>")` resolves).
   */
  seedDetachedRun(seed: FakeDetachedRunSeed): FakeRunHandle {
    return this.setRunState(seed.runId, seed);
  }

  /**
   * Registers an additional requestId alias for `status("rpc-spawn-<reqId>")` lookups.
   */
  registerRequestAlias(requestId: string, runId: string): void {
    this.requestIdToRunId.set(requestId, runId);
  }

  enqueueScript(script: FakeRunScript, agent?: TroopRole): void {
    if (agent) {
      const list = this.agentScripts.get(agent) ?? [];
      list.push(script);
      this.agentScripts.set(agent, list);
    } else {
      this.scriptQueue.push(script);
    }
  }

  async isAvailable(): Promise<boolean> {
    return this.available;
  }

  async spawn(req: SpawnRequest): Promise<{ runId: string }> {
    if (!this.available) {
      throw new Error("FakeRunnerAdapter is unavailable");
    }
    if (this.spawnError) {
      throw this.spawnError;
    }

    const clonedReq: SpawnRequest = { ...req };
    const runId = `fake-run-${this.nextRunSeq++}`;
    const record: FakeRunRecord = {
      runId,
      request: clonedReq,
      state: "queued",
      started: false,
      terminal: false,
    };

    this.requests.push(clonedReq);
    this.runs.set(runId, record);
    this.requestIdToRunId.set(req.requestId, runId);

    const handle = this.createHandle(record);

    if (this.autoEmitStarted) {
      handle.emitStarted();
    }

    const script = this.dequeueScript(req.agent);
    if (script) {
      this.runScript(script, clonedReq, handle);
    } else if (this.onSpawnHandler) {
      const maybePromise = this.onSpawnHandler(clonedReq, handle);
      if (maybePromise && typeof maybePromise.then === "function") {
        void maybePromise.catch((err) => {
          handle.fail(err instanceof Error ? err.message : String(err));
        });
      }
    }

    return { runId };
  }

  async status(runIdOrAlias: string): Promise<RunnerStatusSnapshot> {
    const record = this.resolveRecord(runIdOrAlias);
    if (!record) {
      return { runId: runIdOrAlias, state: "unknown" };
    }
    const snapshot: RunnerStatusSnapshot = {
      runId: record.runId,
      state: record.state,
    };
    if (record.usage) {
      snapshot.usage = { ...record.usage };
    }
    if (record.lastActivityAt) {
      snapshot.lastActivityAt = record.lastActivityAt;
    }
    return snapshot;
  }

  async steer(runId: string, message: string): Promise<void> {
    if (!this.supportsSteer) {
      throw new Error("FakeRunnerAdapter does not support live steer");
    }
    const record = this.resolveRecord(runId);
    if (!record || record.terminal) {
      throw new Error(`Cannot steer unknown or terminal run "${runId}"`);
    }
    this.steers.push({ runId: record.runId, message });
  }

  async stop(runId: string): Promise<void> {
    this.stops.push(runId);
    const record = this.resolveRecord(runId);
    if (!record || record.terminal) {
      return;
    }
    this.stopRun(record.runId, { error: "cancelled" });
  }

  onEvent(handler: (event: RunnerEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  getHandle(runId: string): FakeRunHandle {
    const record = this.resolveRecord(runId);
    if (!record) {
      throw new Error(`Unknown fake run "${runId}"`);
    }
    return this.createHandle(record);
  }

  getLastRequest(): SpawnRequest | undefined {
    return this.requests[this.requests.length - 1];
  }

  getRequestsForAgent(agent: TroopRole): SpawnRequest[] {
    return this.requests.filter((r) => r.agent === agent);
  }

  getRequestsForNode(nodeId: string): SpawnRequest[] {
    return this.requests.filter((r) => r.nodeId === nodeId);
  }

  emitStarted(runId: string): void {
    const record = this.resolveRecord(runId);
    if (!record || record.terminal || record.started) return;
    record.started = true;
    record.state = "running";
    record.lastActivityAt = new Date().toISOString();
    this.dispatch({
      type: "started",
      runId: record.runId,
      requestId: record.request.requestId,
      nodeId: record.request.nodeId,
    });
  }

  emitProgress(runId: string, update: FakeRunProgress): void {
    const record = this.resolveRecord(runId);
    if (!record || record.terminal) return;
    if (!record.started) {
      this.emitStarted(record.runId);
    }
    if (update.usage) {
      record.usage = { ...update.usage };
    }
    record.lastActivityAt = new Date().toISOString();
    const event: RunnerEvent = {
      type: "progress",
      runId: record.runId,
      requestId: record.request.requestId,
      nodeId: record.request.nodeId,
    };
    if (update.output !== undefined) {
      event.output = update.output;
    }
    if (update.currentAction !== undefined) {
      event.currentAction = update.currentAction;
    }
    if (update.toolName !== undefined) {
      event.toolName = update.toolName;
    }
    if (update.usage) {
      event.usage = { ...update.usage };
    }
    this.dispatch(event);
  }

  complete(runId: string, result?: FakeRunCompletion): void {
    const record = this.resolveRecord(runId);
    if (!record || record.terminal) return;
    record.terminal = true;
    record.state = "completed";
    record.lastActivityAt = new Date().toISOString();
    if (result?.usage) {
      record.usage = { ...result.usage };
    }
    const event: RunnerEvent = {
      type: "completed",
      runId: record.runId,
      requestId: record.request.requestId,
      nodeId: record.request.nodeId,
    };
    if (result?.output !== undefined) {
      event.output = result.output;
    }
    if (result?.structuredOutput !== undefined) {
      event.structuredOutput = result.structuredOutput;
    }
    if (result?.usage) {
      event.usage = { ...result.usage };
    }
    this.dispatch(event);
  }

  fail(runId: string, error: string, usage?: RunUsage): void {
    const record = this.resolveRecord(runId);
    if (!record || record.terminal) return;
    record.terminal = true;
    record.state = "failed";
    record.lastActivityAt = new Date().toISOString();
    if (usage) {
      record.usage = { ...usage };
    }
    const event: RunnerEvent = {
      type: "failed",
      runId: record.runId,
      requestId: record.request.requestId,
      nodeId: record.request.nodeId,
      error,
    };
    if (usage) {
      event.usage = { ...usage };
    }
    this.dispatch(event);
  }

  stopRun(runId: string, opts?: { error?: string; usage?: RunUsage }): void {
    const record = this.resolveRecord(runId);
    if (!record || record.terminal) return;
    record.terminal = true;
    record.state = "stopped";
    record.lastActivityAt = new Date().toISOString();
    if (opts?.usage) {
      record.usage = { ...opts.usage };
    }
    const event: RunnerEvent = {
      type: "stopped",
      runId: record.runId,
      requestId: record.request.requestId,
      nodeId: record.request.nodeId,
    };
    if (opts?.error !== undefined) {
      event.error = opts.error;
    }
    if (opts?.usage) {
      event.usage = { ...opts.usage };
    }
    this.dispatch(event);
  }

  private resolveRecord(runIdOrAlias: string): FakeRunRecord | undefined {
    const direct = this.runs.get(runIdOrAlias);
    if (direct) return direct;

    const byReqId = this.requestIdToRunId.get(runIdOrAlias);
    if (byReqId) return this.runs.get(byReqId);

    const stripped = stripRpcSpawnPrefix(runIdOrAlias);
    if (stripped) {
      const mapped = this.requestIdToRunId.get(stripped);
      if (mapped) return this.runs.get(mapped);
    }
    return undefined;
  }

  private createHandle(record: FakeRunRecord): FakeRunHandle {
    return {
      runId: record.runId,
      request: record.request,
      emitStarted: () => this.emitStarted(record.runId),
      emitProgress: (update) => this.emitProgress(record.runId, update),
      complete: (result) => this.complete(record.runId, result),
      fail: (error, usage) => this.fail(record.runId, error, usage),
      stop: (opts) => this.stopRun(record.runId, opts),
    };
  }

  private dequeueScript(agent: TroopRole): FakeRunScript | undefined {
    const agentQueue = this.agentScripts.get(agent);
    if (agentQueue && agentQueue.length > 0) {
      return agentQueue.shift();
    }
    return this.scriptQueue.shift();
  }

  private runScript(
    script: FakeRunScript,
    req: SpawnRequest,
    handle: FakeRunHandle,
  ): void {
    if (script.kind === "custom") {
      const maybePromise = script.run(req, handle);
      if (maybePromise && typeof maybePromise.then === "function") {
        void maybePromise.catch((err) => {
          handle.fail(err instanceof Error ? err.message : String(err));
        });
      }
      return;
    }

    if (script.progress) {
      for (const p of script.progress) {
        handle.emitProgress(p);
      }
    }

    if (isTerminalRunnerState(this.runs.get(handle.runId)?.state ?? "unknown")) {
      return;
    }

    if (script.kind === "complete") {
      handle.complete({
        output: script.output,
        structuredOutput: script.structuredOutput,
        usage: script.usage,
      });
    } else if (script.kind === "fail") {
      handle.fail(script.error, script.usage);
    } else if (script.kind === "stop") {
      handle.stop({ error: script.error, usage: script.usage });
    }
  }

  private dispatch(event: RunnerEvent): void {
    dispatchRunnerEvent(this.listeners, event);
  }
}
