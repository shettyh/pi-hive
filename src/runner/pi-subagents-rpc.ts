import { randomUUID } from "node:crypto";
import { isPlainObject } from "../io.ts";
import type {
  RunUsage,
  RunnerEvent,
  RunnerStatusSnapshot,
  SpawnRequest,
  TroopRole,
} from "../types.ts";
import {
  RPC_SPAWN_TOOL_CALL_PREFIX,
  dispatchRunnerEvent,
  isTerminalRunnerState,
  stripRpcSpawnPrefix,
} from "./common.ts";
import {
  DEFAULT_PROCESS_TERMINAL_GRACE_MS,
  DEFAULT_SUBAGENT_RPC_EVENTS,
  SUBAGENT_RPC_PROTOCOL_VERSION,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
  SubagentRpcCallError,
  buildRpcSpawnParams,
  classifyAsyncCompleteOutcome,
  extractAsyncCompleteError,
  extractAsyncCompleteOutput,
  extractAsyncCompleteUsage,
  mapRpcUsage,
  normalizeTimestampIso,
  parseRpcStatusReply,
  type PiSubagentsRpcClientOptions,
  type RpcPiLike,
  type SubagentRpcEventNames,
  type SubagentRpcMethod,
  type SubagentRpcPingData,
  type SubagentRpcReplyEnvelope,
  type SubagentRpcRequestEnvelope,
} from "./pi-subagents-rpc-protocol.ts";

export {
  DEFAULT_PROCESS_TERMINAL_GRACE_MS,
  DEFAULT_SUBAGENT_RPC_EVENTS,
  SUBAGENT_RPC_PROTOCOL_VERSION,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
  SubagentRpcCallError,
  buildRpcSpawnParams,
  formatRpcModelWithThinking,
  mapRpcStatusState,
  mapRpcUsage,
  parseRpcStatusReply,
  type PiSubagentsRpcClientOptions,
  type RpcEventBusLike,
  type RpcPiLike,
  type SubagentRpcEventNames,
  type SubagentRpcMethod,
  type SubagentRpcPingData,
  type SubagentRpcReplyEnvelope,
  type SubagentRpcRequestEnvelope,
} from "./pi-subagents-rpc-protocol.ts";

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_PING_TIMEOUT_MS = 1_000;
const MAX_PROCESS_TERMINAL_REPOLLS = 2;
const MAX_PROCESS_TERMINAL_REPOLL_DELAY_MS = 1_000;
const DEFAULT_JOBS_CHANGED_COALESCE_MS = 250;
const MAX_RECENT_UNTRACKED_COMPLETIONS = 64;

function sanitizeSingleLine(raw: string, maxLen = 120): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) {
      return v;
    }
  }
  return undefined;
}

interface TrackedRpcRun {
  runId?: string;
  requestId?: string;
  toolCallId?: string;
  nodeId?: string;
  agent?: TroopRole;
  state: RunnerStatusSnapshot["state"];
  usage?: RunUsage;
  lastActivityAt?: string;
  startedEmitted: boolean;
  terminal: boolean;
  stopRequested: boolean;
  reconcilingProcessTerminal: boolean;
  processTerminalTimer?: ReturnType<typeof setTimeout>;
  cancelProcessTerminalWait?: () => void;
}

interface RecentUntrackedCompletion {
  runId: string;
  toolCallId?: string;
  state: RunnerStatusSnapshot["state"];
  usage?: RunUsage;
  output?: string;
  error?: string;
}

export class PiSubagentsRpcClient {
  private readonly pi: RpcPiLike;
  private readonly rpcTimeoutMs: number;
  private readonly pingTimeoutMs: number;
  private readonly defaultTimeoutMs?: number;
  private readonly processTerminalGraceMs: number;
  private readonly jobsChangedCoalesceMs: number;
  private readonly onJobsChanged?: () => void;

  private eventNames: SubagentRpcEventNames = { ...DEFAULT_SUBAGENT_RPC_EVENTS };
  private pingData?: SubagentRpcPingData;
  private ready = false;
  private disposed = false;

  private readonly runsByRunId = new Map<string, TrackedRpcRun>();
  private readonly pendingByRequestId = new Map<string, TrackedRpcRun>();
  private readonly requestIdToRunId = new Map<string, string>();
  private readonly toolCallIdToRunId = new Map<string, string>();
  private readonly recentUntrackedCompletions = new Map<
    string,
    RecentUntrackedCompletion
  >();

  private readonly listeners = new Set<(event: RunnerEvent) => void>();
  private readonly activeCallCancels = new Set<() => void>();
  private readyUnsub?: () => void;
  private eventUnsubs: Array<() => void> = [];
  private jobsChangedTimer?: ReturnType<typeof setTimeout>;

  constructor(pi: RpcPiLike, options?: PiSubagentsRpcClientOptions) {
    this.pi = pi;
    this.rpcTimeoutMs = options?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.pingTimeoutMs = options?.pingTimeoutMs ?? DEFAULT_RPC_PING_TIMEOUT_MS;
    this.defaultTimeoutMs = options?.defaultTimeoutMs;
    this.processTerminalGraceMs =
      options?.processTerminalGraceMs ?? DEFAULT_PROCESS_TERMINAL_GRACE_MS;
    this.jobsChangedCoalesceMs =
      options?.jobsChangedCoalesceMs ?? DEFAULT_JOBS_CHANGED_COALESCE_MS;
    this.onJobsChanged = options?.onJobsChanged;

    // Subscribe BEFORE any spawn/status calls so synchronous or mid-reconcile
    // events are never dropped.
    this.readyUnsub = this.pi.events.on(SUBAGENT_RPC_READY_EVENT, (data) => {
      this.handleReady(data);
    });
    this.bindEventListeners();
  }

  isReady(): boolean {
    if (this.disposed) return false;
    return this.ready && this.pingData?.capabilities?.asyncSpawn !== false;
  }

  getPingData(): SubagentRpcPingData | undefined {
    return this.pingData;
  }

  supportsSuppressNotify(): boolean {
    if (this.disposed) return false;
    return (
      this.isReady() && this.pingData?.capabilities?.suppressNotify === true
    );
  }

  hasTrackedRuns(): boolean {
    return this.runsByRunId.size > 0 || this.pendingByRequestId.size > 0;
  }

  hasRun(runIdOrAlias: string): boolean {
    return this.resolveTrackedRun(runIdOrAlias) !== undefined;
  }

  onEvent(handler: (event: RunnerEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async ping(timeoutMs = this.pingTimeoutMs): Promise<SubagentRpcPingData> {
    if (this.disposed) {
      throw new Error("PiSubagentsRpcClient has been disposed");
    }
    const data = await this.call<SubagentRpcPingData>("ping", undefined, {
      timeoutMs,
    });
    if (this.disposed) {
      return data;
    }
    this.applyPingData(data);
    return data;
  }

  async ensureReady(): Promise<SubagentRpcPingData> {
    if (this.disposed) {
      throw new Error("PiSubagentsRpcClient has been disposed");
    }
    const data = this.pingData ?? (await this.ping(this.rpcTimeoutMs));
    if (data.capabilities?.asyncSpawn === false) {
      throw new Error(
        "pi-subagents RPC bridge does not support asyncSpawn (required for rpc_detached mode)",
      );
    }
    return data;
  }

  async call<T = unknown>(
    method: SubagentRpcMethod,
    params?: Record<string, unknown>,
    opts?: { requestId?: string; timeoutMs?: number },
  ): Promise<T> {
    if (this.disposed) {
      throw new Error("PiSubagentsRpcClient has been disposed");
    }

    const requestId = opts?.requestId ?? randomUUID();
    const timeoutMs = opts?.timeoutMs ?? this.rpcTimeoutMs;
    const replyChannel = `${SUBAGENT_RPC_REPLY_EVENT_PREFIX}${requestId}`;

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let unsub: (() => void) | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (): void => {
        this.activeCallCancels.delete(cancelOnDispose);
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (unsub) {
          try {
            unsub();
          } catch {
            // Ignore listener cleanup errors.
          }
          unsub = undefined;
        }
      };

      const cancelOnDispose = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new SubagentRpcCallError(
            method,
            "disposed",
            `PiSubagentsRpcClient disposed while "${method}" was in flight`,
          ),
        );
      };
      this.activeCallCancels.add(cancelOnDispose);

      unsub = this.pi.events.on(replyChannel, (raw) => {
        if (settled) return;
        settled = true;
        cleanup();

        if (!isPlainObject(raw)) {
          reject(
            new SubagentRpcCallError(
              method,
              "invalid_reply",
              `Malformed pi-subagents RPC reply for "${method}"`,
            ),
          );
          return;
        }

        const reply = raw as unknown as SubagentRpcReplyEnvelope<T>;
        if (reply.success === true) {
          resolve(reply.data);
          return;
        }

        const errCode =
          isPlainObject(reply.error) && typeof reply.error.code === "string"
            ? reply.error.code
            : "execution_failed";
        const errMsg =
          isPlainObject(reply.error) && typeof reply.error.message === "string"
            ? reply.error.message
            : `pi-subagents RPC "${method}" failed`;
        reject(new SubagentRpcCallError(method, errCode, errMsg));
      });

      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(
          new SubagentRpcCallError(
            method,
            "timeout",
            `pi-subagents RPC "${method}" timed out after ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      timer.unref();

      const envelope: SubagentRpcRequestEnvelope = {
        version: SUBAGENT_RPC_PROTOCOL_VERSION,
        requestId,
        method,
        source: { extension: "pi-troop" },
      };
      if (params !== undefined) envelope.params = params;

      try {
        this.pi.events.emit(SUBAGENT_RPC_REQUEST_EVENT, envelope);
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      }
    });
  }

  async spawn(req: SpawnRequest): Promise<{ runId: string }> {
    await this.ensureReady();

    const toolCallId = `${RPC_SPAWN_TOOL_CALL_PREFIX}${req.requestId}`;
    const entry: TrackedRpcRun = {
      requestId: req.requestId,
      toolCallId,
      nodeId: req.nodeId,
      agent: req.agent,
      state: "queued",
      startedEmitted: false,
      terminal: false,
      stopRequested: false,
      reconcilingProcessTerminal: false,
    };

    // Pre-register BEFORE emitting so synchronous asyncStarted events correlate.
    this.pendingByRequestId.set(req.requestId, entry);

    const params = buildRpcSpawnParams(req, {
      timeoutMs: this.defaultTimeoutMs,
      suppressNotify: this.supportsSuppressNotify(),
    });

    let data: unknown;
    try {
      // Pass req.requestId as RPC requestId so pi-subagents tags toolCallId = "rpc-spawn-" + req.requestId.
      data = await this.call("spawn", params, {
        requestId: req.requestId,
        timeoutMs: this.rpcTimeoutMs,
      });
    } catch (err) {
      this.pendingByRequestId.delete(req.requestId);
      throw err;
    }

    const details =
      isPlainObject(data) && isPlainObject(data.details)
        ? data.details
        : undefined;
    const rawRunId =
      (typeof details?.runId === "string" && details.runId.trim()) ||
      (typeof details?.asyncId === "string" && details.asyncId.trim()) ||
      entry.runId;

    if (!rawRunId) {
      this.pendingByRequestId.delete(req.requestId);
      throw new Error(
        "pi-subagents RPC spawn reply did not include details.runId or details.asyncId",
      );
    }

    entry.runId = rawRunId;
    this.runsByRunId.set(rawRunId, entry);
    this.requestIdToRunId.set(req.requestId, rawRunId);
    this.toolCallIdToRunId.set(toolCallId, rawRunId);
    this.pendingByRequestId.delete(req.requestId);

    return { runId: rawRunId };
  }

  async status(runIdOrAlias: string): Promise<RunnerStatusSnapshot> {
    if (this.disposed) {
      return { runId: runIdOrAlias, state: "unknown" };
    }

    if (!this.ready) {
      try {
        await this.ping(this.pingTimeoutMs);
      } catch {
        const local = this.resolveTrackedRun(runIdOrAlias);
        return local
          ? this.snapshotFromTracked(local, runIdOrAlias)
          : { runId: runIdOrAlias, state: "unknown" };
      }
    }

    const trackedBefore = this.resolveTrackedRun(runIdOrAlias);
    const lookupId = trackedBefore?.runId ?? runIdOrAlias;

    let data: unknown;
    try {
      data = await this.call(
        "status",
        { id: lookupId },
        { timeoutMs: this.rpcTimeoutMs },
      );
    } catch (err) {
      if (
        err instanceof SubagentRpcCallError &&
        (err.code === "not_found" || err.code === "timeout")
      ) {
        const recent = this.recentUntrackedCompletions.get(runIdOrAlias);
        if (recent) {
          const snap: RunnerStatusSnapshot = {
            runId: recent.runId,
            state: recent.state,
          };
          if (recent.usage) snap.usage = { ...recent.usage };
          return snap;
        }
        if (trackedBefore && isTerminalRunnerState(trackedBefore.state)) {
          return this.snapshotFromTracked(trackedBefore, runIdOrAlias);
        }
        return { runId: runIdOrAlias, state: "unknown" };
      }
      throw err;
    }

    const parsed = parseRpcStatusReply(lookupId, data);
    if (parsed.state === "unknown") {
      const recent = this.recentUntrackedCompletions.get(runIdOrAlias);
      if (recent) {
        parsed.runId = recent.runId;
        parsed.state = recent.state;
        if (recent.usage) parsed.usage = { ...recent.usage };
      }
    }

    if (isTerminalRunnerState(parsed.state) && !parsed.usage && parsed.runId) {
      const recent = this.recentUntrackedCompletions.get(parsed.runId);
      if (recent?.usage) {
        parsed.usage = { ...recent.usage };
      } else {
        const usage = await this.lookupChildUsage(parsed.runId);
        if (usage) parsed.usage = usage;
      }
    }

    if (parsed.state !== "unknown" && parsed.runId) {
      const entry = this.adoptOrUpdateRun(parsed, runIdOrAlias, data);
      if (parsed.usage) entry.usage = { ...parsed.usage };
      if (parsed.lastActivityAt) entry.lastActivityAt = parsed.lastActivityAt;
    }

    return parsed;
  }

  async steer(runId: string, message: string): Promise<void> {
    if (this.disposed) {
      throw new Error("PiSubagentsRpcClient has been disposed");
    }
    const trimmed = message.trim();
    if (!trimmed) {
      throw new Error("Steer message must be a non-empty string");
    }
    await this.ensureReady();
    if (this.pingData?.capabilities?.steer === false) {
      throw new Error("pi-subagents RPC bridge does not support steer");
    }

    const tracked = this.resolveTrackedRun(runId);
    const targetId = tracked?.runId ?? runId;
    await this.call("steer", { id: targetId, message: trimmed, mode: "steer" });
  }

  async stop(runId: string): Promise<void> {
    if (this.disposed) return;

    const tracked = this.resolveTrackedRun(runId);
    if (tracked?.terminal) return;

    if (!this.ready) {
      try {
        await this.ping(this.pingTimeoutMs);
      } catch {
        return;
      }
    }

    if (tracked) tracked.stopRequested = true;

    const targetId = tracked?.runId ?? runId;
    try {
      // Reply { state: "stopping" } is an acceptance receipt, NOT terminal proof.
      await this.call("stop", { id: targetId });
    } catch (err) {
      if (
        err instanceof SubagentRpcCallError &&
        (err.code === "not_found" || err.code === "invalid_state")
      ) {
        return;
      }
      throw err;
    }
  }

  async lookupChildUsage(runId: string): Promise<RunUsage | undefined> {
    if (this.disposed || !this.ready || !runId) return undefined;
    if (this.pingData?.capabilities?.cost === false) return undefined;

    try {
      const data = await this.call<unknown>(
        "cost",
        {},
        { timeoutMs: this.rpcTimeoutMs },
      );
      if (!isPlainObject(data) || !Array.isArray(data.children)) {
        return undefined;
      }
      for (const child of data.children) {
        if (!isPlainObject(child)) continue;
        if (child.runId === runId || child.id === runId) {
          return mapRpcUsage(child.usage);
        }
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const cancel of [...this.activeCallCancels]) {
      cancel();
    }
    this.activeCallCancels.clear();

    if (this.jobsChangedTimer !== undefined) {
      clearTimeout(this.jobsChangedTimer);
      this.jobsChangedTimer = undefined;
    }

    for (const entry of this.runsByRunId.values()) {
      this.clearProcessTerminalWait(entry);
    }
    for (const entry of this.pendingByRequestId.values()) {
      this.clearProcessTerminalWait(entry);
    }

    try {
      this.readyUnsub?.();
    } catch {
      // Ignore cleanup errors.
    }
    this.readyUnsub = undefined;

    this.unbindEventListeners();
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Internal Event Binding & Handling
  // -------------------------------------------------------------------------

  private handleReady(raw: unknown): void {
    if (this.disposed || !isPlainObject(raw)) return;
    this.applyPingData(raw as unknown as SubagentRpcPingData);
  }

  private applyPingData(data: SubagentRpcPingData): void {
    this.pingData = data;
    this.ready = true;

    const ev = data.events;
    if (!ev || !isPlainObject(ev)) return;

    const pick = (key: keyof SubagentRpcEventNames): string =>
      typeof ev[key] === "string" && ev[key].trim()
        ? ev[key].trim()
        : this.eventNames[key];

    const nextNames: SubagentRpcEventNames = {
      asyncStarted: pick("asyncStarted"),
      childStatus: pick("childStatus"),
      asyncComplete: pick("asyncComplete"),
      processTerminal: pick("processTerminal"),
      jobsChanged: pick("jobsChanged"),
    };

    const changed = (
      Object.keys(nextNames) as Array<keyof SubagentRpcEventNames>
    ).some((k) => nextNames[k] !== this.eventNames[k]);

    if (changed) {
      this.eventNames = nextNames;
      this.bindEventListeners();
    }
  }

  private unbindEventListeners(): void {
    while (this.eventUnsubs.length > 0) {
      const unsub = this.eventUnsubs.pop();
      try {
        unsub?.();
      } catch {
        // Ignore listener cleanup errors.
      }
    }
  }

  private bindEventListeners(): void {
    this.unbindEventListeners();
    if (this.disposed) return;

    this.eventUnsubs.push(
      this.pi.events.on(this.eventNames.asyncStarted, (data) =>
        this.handleAsyncStarted(data),
      ),
      this.pi.events.on(this.eventNames.childStatus, (data) =>
        this.handleChildStatus(data),
      ),
      this.pi.events.on(this.eventNames.asyncComplete, (data) =>
        this.handleAsyncComplete(data),
      ),
      this.pi.events.on(this.eventNames.processTerminal, (data) =>
        this.handleProcessTerminal(data),
      ),
      this.pi.events.on(this.eventNames.jobsChanged, () =>
        this.handleJobsChanged(),
      ),
    );
  }

  private resolveTrackedRun(runIdOrAlias: string): TrackedRpcRun | undefined {
    const direct = this.runsByRunId.get(runIdOrAlias);
    if (direct) return direct;

    const byReq = this.requestIdToRunId.get(runIdOrAlias);
    if (byReq) return this.runsByRunId.get(byReq);

    const pendingDirect = this.pendingByRequestId.get(runIdOrAlias);
    if (pendingDirect) return pendingDirect;

    const byToolCall = this.toolCallIdToRunId.get(runIdOrAlias);
    if (byToolCall) return this.runsByRunId.get(byToolCall);

    const stripped = stripRpcSpawnPrefix(runIdOrAlias);
    if (stripped !== undefined) {
      const mapped = this.requestIdToRunId.get(stripped);
      if (mapped) return this.runsByRunId.get(mapped);
      const pending = this.pendingByRequestId.get(stripped);
      if (pending) return pending;
    }

    return undefined;
  }

  private adoptOrUpdateRun(
    snapshot: RunnerStatusSnapshot,
    runIdOrAlias: string,
    rawData: unknown,
  ): TrackedRpcRun {
    let entry =
      this.resolveTrackedRun(snapshot.runId) ??
      this.resolveTrackedRun(runIdOrAlias);

    const details =
      isPlainObject(rawData) && isPlainObject(rawData.details)
        ? rawData.details
        : undefined;
    const toolCallId =
      typeof details?.toolCallId === "string" && details.toolCallId.trim()
        ? details.toolCallId.trim()
        : runIdOrAlias.startsWith(RPC_SPAWN_TOOL_CALL_PREFIX)
          ? runIdOrAlias
          : undefined;
    const derivedReqId = toolCallId ? stripRpcSpawnPrefix(toolCallId) : undefined;

    if (!entry) {
      entry = {
        runId: snapshot.runId,
        requestId: derivedReqId,
        toolCallId,
        state: snapshot.state,
        startedEmitted: snapshot.state !== "queued",
        terminal: isTerminalRunnerState(snapshot.state),
        stopRequested: false,
        reconcilingProcessTerminal: false,
      };
      this.runsByRunId.set(snapshot.runId, entry);
    } else {
      entry.runId = snapshot.runId;
      if (!entry.toolCallId && toolCallId) entry.toolCallId = toolCallId;
      if (!entry.requestId && derivedReqId) entry.requestId = derivedReqId;
      if (!entry.terminal) entry.state = snapshot.state;
      this.runsByRunId.set(snapshot.runId, entry);
    }

    if (entry.requestId) {
      this.requestIdToRunId.set(entry.requestId, snapshot.runId);
    }
    if (entry.toolCallId) {
      this.toolCallIdToRunId.set(entry.toolCallId, snapshot.runId);
    }
    return entry;
  }

  private snapshotFromTracked(
    entry: TrackedRpcRun,
    fallbackId: string,
  ): RunnerStatusSnapshot {
    const snap: RunnerStatusSnapshot = {
      runId: entry.runId ?? fallbackId,
      state: entry.state,
    };
    if (entry.usage) snap.usage = { ...entry.usage };
    if (entry.lastActivityAt) snap.lastActivityAt = entry.lastActivityAt;
    return snap;
  }

  private rememberUntrackedCompletion(rec: RecentUntrackedCompletion): void {
    this.recentUntrackedCompletions.set(rec.runId, rec);
    if (rec.toolCallId) {
      this.recentUntrackedCompletions.set(rec.toolCallId, rec);
    }
    while (
      this.recentUntrackedCompletions.size > MAX_RECENT_UNTRACKED_COMPLETIONS * 2
    ) {
      const oldestKey = this.recentUntrackedCompletions.keys().next().value;
      if (oldestKey === undefined) break;
      this.recentUntrackedCompletions.delete(oldestKey);
    }
  }

  private handleAsyncStarted(raw: unknown): void {
    if (this.disposed || !isPlainObject(raw)) return;

    const runId =
      typeof raw.id === "string" && raw.id.trim()
        ? raw.id.trim()
        : typeof raw.runId === "string" && raw.runId.trim()
          ? raw.runId.trim()
          : undefined;
    const toolCallId =
      typeof raw.toolCallId === "string" && raw.toolCallId.trim()
        ? raw.toolCallId.trim()
        : undefined;

    const entry =
      (runId ? this.resolveTrackedRun(runId) : undefined) ??
      (toolCallId ? this.resolveTrackedRun(toolCallId) : undefined);

    if (!entry || entry.terminal) return;

    if (runId) {
      entry.runId = runId;
      this.runsByRunId.set(runId, entry);
      if (entry.requestId) this.requestIdToRunId.set(entry.requestId, runId);
      if (entry.toolCallId) this.toolCallIdToRunId.set(entry.toolCallId, runId);
    }

    entry.state = "running";
    entry.lastActivityAt = new Date().toISOString();

    if (!entry.startedEmitted && entry.runId) {
      entry.startedEmitted = true;
      const ev: RunnerEvent = { type: "started", runId: entry.runId };
      if (entry.requestId) ev.requestId = entry.requestId;
      if (entry.nodeId) ev.nodeId = entry.nodeId;
      dispatchRunnerEvent(this.listeners, ev);
    }
  }

  private handleChildStatus(raw: unknown): void {
    if (this.disposed || !isPlainObject(raw)) return;
    const runId =
      typeof raw.runId === "string" && raw.runId.trim()
        ? raw.runId.trim()
        : undefined;
    if (!runId) return;

    const entry = this.resolveTrackedRun(runId);
    if (!entry || entry.terminal) return;

    entry.lastActivityAt =
      normalizeTimestampIso(raw.ts) ?? new Date().toISOString();
    if (entry.state === "queued") entry.state = "running";

    const statusLabel =
      typeof raw.status === "string" && raw.status.trim()
        ? raw.status.trim()
        : "progress";
    const reason =
      typeof raw.reason === "string" && raw.reason.trim()
        ? ` (${raw.reason.trim()})`
        : "";

    const rawTool = firstNonEmptyString(
      raw.currentTool,
      raw.toolName,
      raw.tool,
    );
    const toolName = rawTool ? sanitizeSingleLine(rawTool, 48) : undefined;
    const rawToolArgs = firstNonEmptyString(
      raw.currentToolArgs,
      raw.toolArgs,
      raw.args,
    );
    const explicitAction = firstNonEmptyString(raw.currentAction, raw.action);
    let currentAction: string | undefined;
    if (explicitAction) {
      currentAction = sanitizeSingleLine(explicitAction, 120);
    } else if (toolName) {
      const cleanArgs = rawToolArgs ? sanitizeSingleLine(rawToolArgs, 100) : "";
      if (cleanArgs) {
        const sep = toolName.toLowerCase() === "bash" ? ": " : " ";
        currentAction = sanitizeSingleLine(`${toolName}${sep}${cleanArgs}`, 120);
      } else {
        currentAction = toolName;
      }
    }

    const recentOutput = firstNonEmptyString(raw.recentOutput, raw.output);
    const ev: RunnerEvent = {
      type: "progress",
      runId: entry.runId ?? runId,
      output: recentOutput ?? `child:${statusLabel}${reason}`,
    };
    if (currentAction !== undefined) ev.currentAction = currentAction;
    if (toolName) ev.toolName = toolName;
    if (entry.requestId) ev.requestId = entry.requestId;
    if (entry.nodeId) ev.nodeId = entry.nodeId;
    dispatchRunnerEvent(this.listeners, ev);
  }

  private handleJobsChanged(): void {
    if (this.disposed || !this.onJobsChanged) return;
    if (this.jobsChangedTimer !== undefined) return;

    this.jobsChangedTimer = setTimeout(() => {
      this.jobsChangedTimer = undefined;
      if (!this.disposed) {
        try {
          this.onJobsChanged?.();
        } catch {
          // UI refresh listeners must never break RPC client state.
        }
      }
    }, this.jobsChangedCoalesceMs);
    this.jobsChangedTimer.unref();
  }

  private handleAsyncComplete(raw: unknown): void {
    if (this.disposed || !isPlainObject(raw)) return;

    const runId =
      typeof raw.runId === "string" && raw.runId.trim()
        ? raw.runId.trim()
        : typeof raw.id === "string" && raw.id.trim()
          ? raw.id.trim()
          : undefined;
    const toolCallId =
      typeof raw.toolCallId === "string" && raw.toolCallId.trim()
        ? raw.toolCallId.trim()
        : undefined;

    const entry =
      (runId ? this.resolveTrackedRun(runId) : undefined) ??
      (toolCallId ? this.resolveTrackedRun(toolCallId) : undefined);

    const outcome = classifyAsyncCompleteOutcome(raw);
    const output = extractAsyncCompleteOutput(raw);
    const error =
      outcome === "completed"
        ? undefined
        : (extractAsyncCompleteError(raw) ??
          (outcome === "stopped" ? "stopped" : "failed"));
    const directUsage = extractAsyncCompleteUsage(raw);

    if (!entry) {
      if (runId) {
        this.rememberUntrackedCompletion({
          runId,
          toolCallId,
          state: outcome,
          usage: directUsage,
          output,
          error,
        });
      }
      return;
    }

    if (entry.terminal) return;

    const effectiveRunId = entry.runId ?? runId ?? "";
    entry.runId = effectiveRunId;
    entry.terminal = true;
    entry.state = outcome;
    entry.lastActivityAt = new Date().toISOString();
    if (directUsage) entry.usage = { ...directUsage };

    this.clearProcessTerminalWait(entry);

    const emitTerminal = (usage?: RunUsage): void => {
      if (this.disposed) return;
      if (usage) entry.usage = { ...usage };
      const ev: RunnerEvent = { type: outcome, runId: effectiveRunId };
      if (entry.requestId) ev.requestId = entry.requestId;
      if (entry.nodeId) ev.nodeId = entry.nodeId;
      if (output !== undefined) ev.output = output;
      if (error !== undefined) ev.error = error;
      if (usage !== undefined) ev.usage = usage;
      dispatchRunnerEvent(this.listeners, ev);
    };

    if (directUsage || !effectiveRunId || !this.ready) {
      emitTerminal(directUsage);
      return;
    }

    void this.lookupChildUsage(effectiveRunId).then(
      (usage) => emitTerminal(usage),
      () => emitTerminal(undefined),
    );
  }

  private clearProcessTerminalWait(entry: TrackedRpcRun): void {
    if (entry.processTerminalTimer !== undefined) {
      clearTimeout(entry.processTerminalTimer);
      entry.processTerminalTimer = undefined;
    }
    const cancel = entry.cancelProcessTerminalWait;
    entry.cancelProcessTerminalWait = undefined;
    cancel?.();
  }

  private waitForProcessTerminalDelay(
    entry: TrackedRpcRun,
    delayMs: number,
  ): Promise<void> {
    if (this.disposed || entry.terminal) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (entry.processTerminalTimer !== undefined) {
          clearTimeout(entry.processTerminalTimer);
          entry.processTerminalTimer = undefined;
        }
        if (entry.cancelProcessTerminalWait === finish) {
          entry.cancelProcessTerminalWait = undefined;
        }
        resolve();
      };
      entry.cancelProcessTerminalWait = finish;
      const timer = setTimeout(finish, delayMs);
      timer.unref();
      entry.processTerminalTimer = timer;
    });
  }

  private handleProcessTerminal(raw: unknown): void {
    if (this.disposed || !isPlainObject(raw)) return;
    const runId =
      typeof raw.runId === "string" && raw.runId.trim()
        ? raw.runId.trim()
        : undefined;
    const state = typeof raw.state === "string" ? raw.state : undefined;
    if (!runId || (state !== "observed" && state !== "unknown")) return;

    const entry = this.resolveTrackedRun(runId);
    if (!entry || entry.terminal) return;
    if (
      entry.processTerminalTimer !== undefined ||
      entry.reconcilingProcessTerminal
    ) {
      return;
    }

    const diagnostic =
      (typeof raw.diagnostic === "string" && raw.diagnostic.trim()) ||
      (typeof raw.reason === "string" && raw.reason.trim()) ||
      `process_terminal:${state}`;

    entry.processTerminalTimer = setTimeout(() => {
      entry.processTerminalTimer = undefined;
      if (this.disposed || entry.terminal) return;
      void this.reconcileProcessTerminalCrash(entry, runId, diagnostic);
    }, this.processTerminalGraceMs);
    entry.processTerminalTimer.unref();
  }

  private async reconcileProcessTerminalCrash(
    entry: TrackedRpcRun,
    runId: string,
    diagnostic: string,
  ): Promise<void> {
    if (this.disposed || entry.terminal || entry.reconcilingProcessTerminal) {
      return;
    }

    entry.reconcilingProcessTerminal = true;
    try {
      let finalState: "completed" | "stopped" | "failed" = entry.stopRequested
        ? "stopped"
        : "failed";
      let usage: RunUsage | undefined = entry.usage;

      const repollDelayMs =
        this.processTerminalGraceMs <= 0
          ? 0
          : Math.max(
              1,
              Math.min(
                Math.floor(this.processTerminalGraceMs / 2),
                MAX_PROCESS_TERMINAL_REPOLL_DELAY_MS,
              ),
            );

      for (let attempt = 0; attempt <= MAX_PROCESS_TERMINAL_REPOLLS; attempt++) {
        if (this.disposed || entry.terminal) return;

        let nonTerminal = false;
        try {
          const data = await this.call(
            "status",
            { id: runId },
            { timeoutMs: this.rpcTimeoutMs },
          );
          if (this.disposed || entry.terminal) return;
          const snap = parseRpcStatusReply(runId, data);
          if (snap.usage) usage = snap.usage;
          if (isTerminalRunnerState(snap.state)) {
            finalState = snap.state;
            break;
          }
          if (snap.state === "queued" || snap.state === "running") {
            nonTerminal = true;
          } else {
            break;
          }
        } catch {
          break;
        }

        if (!nonTerminal || attempt >= MAX_PROCESS_TERMINAL_REPOLLS) break;
        await this.waitForProcessTerminalDelay(entry, repollDelayMs);
        if (this.disposed || entry.terminal) return;
      }

      if (this.disposed || entry.terminal) return;
      if (!usage) usage = await this.lookupChildUsage(runId);
      if (this.disposed || entry.terminal) return;

      entry.terminal = true;
      entry.state = finalState;
      entry.lastActivityAt = new Date().toISOString();
      if (usage) entry.usage = { ...usage };

      const ev: RunnerEvent = {
        type: finalState,
        runId: entry.runId ?? runId,
      };
      if (entry.requestId) ev.requestId = entry.requestId;
      if (entry.nodeId) ev.nodeId = entry.nodeId;
      if (finalState !== "completed") {
        ev.error = entry.stopRequested
          ? `stopped (${diagnostic})`
          : `Detached worker terminated without completion payload (${diagnostic})`;
      }
      if (usage) ev.usage = usage;
      dispatchRunnerEvent(this.listeners, ev);
    } finally {
      entry.reconcilingProcessTerminal = false;
    }
  }
}
