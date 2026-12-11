import { randomUUID } from "node:crypto";
import type {
  RunUsage,
  RunnerEvent,
  RunnerStatusSnapshot,
  SpawnRequest,
  TroopRole,
} from "../types.ts";

export const SUBAGENT_RPC_PROTOCOL_VERSION = 1;
export const SUBAGENT_RPC_REQUEST_EVENT = "subagents:rpc:v1:request";
export const SUBAGENT_RPC_READY_EVENT = "subagents:rpc:v1:ready";
export const SUBAGENT_RPC_REPLY_EVENT_PREFIX = "subagents:rpc:v1:reply:";

export const DEFAULT_SUBAGENT_RPC_EVENTS = Object.freeze({
  asyncStarted: "subagent:async-started",
  childStatus: "subagent:child-status",
  asyncComplete: "subagent:async-complete",
  processTerminal: "subagent:process-terminal",
  jobsChanged: "subagent:jobs-changed",
});

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const DEFAULT_RPC_PING_TIMEOUT_MS = 1_000;
export const DEFAULT_PROCESS_TERMINAL_GRACE_MS = 4_000;
const MAX_PROCESS_TERMINAL_REPOLLS = 2;
const MAX_PROCESS_TERMINAL_REPOLL_DELAY_MS = 1_000;
const DEFAULT_JOBS_CHANGED_COALESCE_MS = 250;
const MAX_RPC_LABEL_LEN = 80;
const MAX_RECENT_UNTRACKED_COMPLETIONS = 64;

const VALID_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);

const MODEL_THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/;

export interface RpcEventBusLike {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface RpcPiLike {
  events: RpcEventBusLike;
}

export type SubagentRpcMethod =
  | "ping"
  | "status"
  | "spawn"
  | "steer"
  | "stop"
  | "cost";

export interface SubagentRpcEventNames {
  asyncStarted: string;
  childStatus: string;
  asyncComplete: string;
  processTerminal: string;
  jobsChanged: string;
}

export interface SubagentRpcPingData {
  version: number;
  methods?: readonly string[];
  capabilities?: {
    asyncSpawn?: boolean;
    steer?: boolean;
    nonRecoveringSteer?: boolean;
    stop?: boolean;
    status?: boolean;
    cost?: { version: number } | boolean;
    [key: string]: unknown;
  };
  events?: Partial<SubagentRpcEventNames> & Record<string, unknown>;
}

export interface SubagentRpcRequestEnvelope {
  version: typeof SUBAGENT_RPC_PROTOCOL_VERSION;
  requestId: string;
  method: SubagentRpcMethod;
  params?: Record<string, unknown>;
  source: { extension: "pi-troop" };
}

export type SubagentRpcReplyEnvelope<T = unknown> =
  | {
      version: number;
      requestId: string;
      method?: string;
      success: true;
      data: T;
    }
  | {
      version: number;
      requestId: string;
      method?: string;
      success: false;
      error: {
        code: string;
        message: string;
      };
    };

export class SubagentRpcCallError extends Error {
  readonly code: string;
  readonly method: SubagentRpcMethod;

  constructor(method: SubagentRpcMethod, code: string, message: string) {
    super(message);
    this.name = "SubagentRpcCallError";
    this.method = method;
    this.code = code;
  }
}

export interface PiSubagentsRpcClientOptions {
  rpcTimeoutMs?: number;
  pingTimeoutMs?: number;
  defaultTimeoutMs?: number;
  processTerminalGraceMs?: number;
  jobsChangedCoalesceMs?: number;
  onJobsChanged?: () => void;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeTimestampIso(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return undefined;
}

/**
 * In pi-subagents@0.90.0, top-level `thinking` is watchdog-only and ignored by
 * dispatch; child thinking overrides are passed as a `:<level>` suffix on `model`.
 */
export function formatRpcModelWithThinking(
  model?: string,
  thinking?: string,
): string | undefined {
  const trimmedModel = typeof model === "string" ? model.trim() : "";
  if (!trimmedModel) return undefined;

  const trimmedThinking = typeof thinking === "string" ? thinking.trim() : "";
  if (
    trimmedThinking &&
    VALID_THINKING_LEVELS.has(
      trimmedThinking as
        | "off"
        | "minimal"
        | "low"
        | "medium"
        | "high"
        | "xhigh"
        | "max",
    ) &&
    !MODEL_THINKING_SUFFIX_RE.test(trimmedModel)
  ) {
    return `${trimmedModel}:${trimmedThinking}`;
  }

  return trimmedModel;
}

/**
 * Builds a strictly valid `SubagentFlatParams` payload for `subagents:rpc:v1:request`
 * `spawn` (omitting delegation-only fields like `intercomBridge` and watchdog-only `thinking`).
 */
export function buildRpcSpawnParams(
  req: SpawnRequest,
  opts?: { timeoutMs?: number },
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    agent: req.agent,
    task: req.task,
    cwd: req.cwd,
    context: "fresh",
    async: true,
    acceptance: false,
  };

  if (typeof req.label === "string") {
    const label = req.label.trim().slice(0, MAX_RPC_LABEL_LEN);
    if (label.length > 0) {
      params.label = label;
    }
  }

  const formattedModel = formatRpcModelWithThinking(req.model, req.thinking);
  if (formattedModel !== undefined) {
    params.model = formattedModel;
  }

  if (
    opts?.timeoutMs !== undefined &&
    Number.isInteger(opts.timeoutMs) &&
    opts.timeoutMs >= 1 &&
    opts.timeoutMs <= 2_147_483_647
  ) {
    params.timeoutMs = opts.timeoutMs;
  }

  if (req.toolBudget !== undefined) {
    const hard = Math.max(1, Math.floor(req.toolBudget.hard));
    const budget: Record<string, unknown> = { hard };
    if (req.toolBudget.soft !== undefined) {
      const soft = Math.floor(req.toolBudget.soft);
      if (soft >= 1 && soft <= hard) {
        budget.soft = soft;
      }
    }
    if (req.toolBudget.block !== undefined) {
      budget.block = Array.isArray(req.toolBudget.block)
        ? [...req.toolBudget.block]
        : req.toolBudget.block;
    }
    params.toolBudget = budget;
  }

  if (req.troopBinding !== undefined) {
    const bindingPayload: Record<string, unknown> = {
      runId: req.troopBinding.runId,
      taskId: req.troopBinding.taskId,
      attempt: req.troopBinding.attempt,
      token: req.troopBinding.token,
      transport: req.troopBinding.transport,
    };
    if (req.troopBinding.socketPath !== undefined) {
      bindingPayload.socketPath = req.troopBinding.socketPath;
    }
    params.extensionBindings = {
      "pi-troop/1": bindingPayload,
    };
  }

  return params;
}

export function mapRpcStatusState(
  raw: string | undefined,
): RunnerStatusSnapshot["state"] {
  if (!raw || typeof raw !== "string") return "unknown";
  switch (raw.trim().toLowerCase()) {
    case "queued":
    case "pending":
      return "queued";
    case "running":
    case "stopping":
      return "running";
    case "complete":
    case "completed":
      return "completed";
    case "stopped":
    case "paused":
    case "cancelled":
    case "canceled":
    case "interrupted":
      return "stopped";
    case "failed":
    case "rejected":
    case "partial":
    case "error":
      return "failed";
    default:
      return "unknown";
  }
}

function isTerminalState(state: RunnerStatusSnapshot["state"]): boolean {
  return state === "completed" || state === "failed" || state === "stopped";
}

export function mapRpcUsage(raw: unknown): RunUsage | undefined {
  if (!isRecord(raw)) return undefined;

  const inputTokens =
    finiteNonNeg(raw.inputTokens) ?? finiteNonNeg(raw.input);
  const outputTokens =
    finiteNonNeg(raw.outputTokens) ?? finiteNonNeg(raw.output);
  const costUsd =
    finiteNonNeg(raw.costUsd) ??
    finiteNonNeg(raw.cost) ??
    finiteNonNeg(raw.totalCostUsd);
  const cacheReadTokens =
    finiteNonNeg(raw.cacheReadTokens) ?? finiteNonNeg(raw.cacheRead);
  const cacheWriteTokens =
    finiteNonNeg(raw.cacheWriteTokens) ?? finiteNonNeg(raw.cacheWrite);
  const turns = finiteNonNeg(raw.turns);

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    costUsd === undefined &&
    cacheReadTokens === undefined &&
    cacheWriteTokens === undefined &&
    turns === undefined
  ) {
    return undefined;
  }

  const usage: RunUsage = {
    inputTokens: inputTokens ?? 0,
    outputTokens: outputTokens ?? 0,
    costUsd: costUsd ?? 0,
  };
  if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens;
  if (turns !== undefined) usage.turns = turns;
  return usage;
}

function findSnapshotRun(
  data: Record<string, unknown>,
  resolvedRunId: string,
  alias: string,
): Record<string, unknown> | undefined {
  const asyncSnapshot = isRecord(data.asyncSnapshot)
    ? data.asyncSnapshot
    : undefined;
  const runs = Array.isArray(asyncSnapshot?.runs)
    ? asyncSnapshot.runs
    : undefined;
  if (!runs) return undefined;

  for (const item of runs) {
    if (!isRecord(item)) continue;
    if (
      item.id === resolvedRunId ||
      item.runId === resolvedRunId ||
      item.id === alias ||
      item.toolCallId === alias
    ) {
      return item;
    }
  }
  return undefined;
}

/**
 * Parses a `subagents:rpc:v1:request` `status` reply.
 *
 * State resolution:
 * - In `pi-subagents@0.90.0`, targeted `status` reconciles `data.text`
 *   (`/^State:\s*(\S+)/m`) from disk `status.json`, while
 *   `data.asyncSnapshot.runs[]` can still hold a stale in-memory
 *   `"queued"` / `"running"` state until async delivery catches up.
 * - Any terminal state (`completed` / `failed` / `stopped`) from
 *   `data.details.state` or `data.text` ALWAYS wins over a non-terminal
 *   `data.asyncSnapshot` state.
 * - When all present states are non-terminal, precedence falls back to
 *   `data.asyncSnapshot.runs[]` > `data.details.state` > `data.text`.
 */
export function parseRpcStatusReply(
  runIdOrAlias: string,
  data: unknown,
): RunnerStatusSnapshot {
  if (!isRecord(data)) {
    return { runId: runIdOrAlias, state: "unknown" };
  }

  const details = isRecord(data.details) ? data.details : undefined;
  const detailsRunId =
    typeof details?.runId === "string" && details.runId.trim().length > 0
      ? details.runId.trim()
      : typeof details?.asyncId === "string" && details.asyncId.trim().length > 0
        ? details.asyncId.trim()
        : undefined;

  let resolvedRunId = detailsRunId ?? runIdOrAlias;
  const snapshotRun = findSnapshotRun(data, resolvedRunId, runIdOrAlias);
  if (!detailsRunId && typeof snapshotRun?.id === "string" && snapshotRun.id) {
    resolvedRunId = snapshotRun.id;
  }

  const rawSnapshotState =
    typeof snapshotRun?.state === "string"
      ? snapshotRun.state
      : typeof snapshotRun?.status === "string"
        ? snapshotRun.status
        : undefined;
  const rawDetailsState =
    typeof details?.state === "string"
      ? details.state
      : typeof details?.status === "string"
        ? details.status
        : undefined;
  let rawTextState: string | undefined;
  if (typeof data.text === "string") {
    const match = /^State:\s*(\S+)/m.exec(data.text);
    if (match?.[1]) {
      rawTextState = match[1];
    }
  }

  const snapshotState = mapRpcStatusState(rawSnapshotState);
  const detailsState = mapRpcStatusState(rawDetailsState);
  const textState = mapRpcStatusState(rawTextState);

  let state: RunnerStatusSnapshot["state"] = "unknown";
  if (isTerminalState(detailsState)) {
    state = detailsState;
  } else if (isTerminalState(textState)) {
    state = textState;
  } else if (isTerminalState(snapshotState)) {
    state = snapshotState;
  } else if (snapshotState !== "unknown") {
    state = snapshotState;
  } else if (detailsState !== "unknown") {
    state = detailsState;
  } else {
    state = textState;
  }

  // Fallback: extract `Run: <id>` from text if details omitted runId.
  if (resolvedRunId === runIdOrAlias && typeof data.text === "string") {
    const runMatch = /^Run:\s*(\S+)/m.exec(data.text);
    if (runMatch?.[1]) {
      resolvedRunId = runMatch[1];
    }
  }

  const lastActivityAt =
    normalizeTimestampIso(snapshotRun?.lastActivityAt) ??
    normalizeTimestampIso(snapshotRun?.updatedAt) ??
    normalizeTimestampIso(snapshotRun?.lastUpdate) ??
    normalizeTimestampIso(details?.lastActivityAt) ??
    normalizeTimestampIso(details?.updatedAt);

  const usage =
    mapRpcUsage(details?.usage) ??
    mapRpcUsage(snapshotRun?.usage) ??
    mapRpcUsage(snapshotRun?.tokens);

  const snapshot: RunnerStatusSnapshot = {
    runId: resolvedRunId,
    state,
  };
  if (usage) snapshot.usage = usage;
  if (lastActivityAt) snapshot.lastActivityAt = lastActivityAt;
  return snapshot;
}

function extractAsyncCompleteOutput(
  payload: Record<string, unknown>,
): string | undefined {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const first = isRecord(results[0]) ? results[0] : undefined;
  const candidates = [
    first?.output,
    first?.summary,
    payload.output,
    payload.summary,
  ];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      return c;
    }
  }
  return undefined;
}

function extractAsyncCompleteError(
  payload: Record<string, unknown>,
): string | undefined {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const first = isRecord(results[0]) ? results[0] : undefined;
  const candidates = [payload.error, first?.error];
  for (const c of candidates) {
    if (typeof c === "string" && c.trim().length > 0) {
      return c.trim();
    }
  }
  return undefined;
}

function extractAsyncCompleteUsage(
  payload: Record<string, unknown>,
): RunUsage | undefined {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const first = isRecord(results[0]) ? results[0] : undefined;
  return mapRpcUsage(first?.usage) ?? mapRpcUsage(payload.usage);
}

function classifyAsyncCompleteOutcome(
  payload: Record<string, unknown>,
): "completed" | "stopped" | "failed" {
  const results = Array.isArray(payload.results) ? payload.results : [];
  const first = isRecord(results[0]) ? results[0] : undefined;

  const stoppedFlags =
    payload.stopped === true ||
    payload.interrupted === true ||
    first?.stopped === true ||
    first?.interrupted === true;
  if (stoppedFlags) return "stopped";

  const rawStatus =
    (typeof payload.status === "string" ? payload.status : undefined) ??
    (typeof payload.state === "string" ? payload.state : undefined) ??
    (typeof first?.status === "string" ? first.status : undefined) ??
    (typeof first?.state === "string" ? first.state : undefined);

  if (rawStatus) {
    const mapped = mapRpcStatusState(rawStatus);
    if (mapped === "stopped") return "stopped";
    if (mapped === "completed") return "completed";
    if (mapped === "failed") return "failed";
  }

  if (payload.success === true || first?.success === true) {
    return "completed";
  }
  return "failed";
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

    // Subscribe BEFORE any spawn/status calls so events arriving mid-reconcile
    // or synchronously during spawn are never dropped.
    this.readyUnsub = this.pi.events.on(SUBAGENT_RPC_READY_EVENT, (data) => {
      this.handleReady(data);
    });
    this.bindEventListeners();
  }

  isReady(): boolean {
    if (this.disposed) return false;
    return this.ready && this.pingData?.capabilities?.asyncSpawn !== false;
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

      unsub = this.pi.events.on(replyChannel, (raw) => {
        if (settled) return;
        settled = true;
        cleanup();

        if (!isRecord(raw)) {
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
          isRecord(reply.error) && typeof reply.error.code === "string"
            ? reply.error.code
            : "execution_failed";
        const errMsg =
          isRecord(reply.error) && typeof reply.error.message === "string"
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
      if (params !== undefined) {
        envelope.params = params;
      }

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

    const toolCallId = `rpc-spawn-${req.requestId}`;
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
    });

    let data: unknown;
    try {
      // Pass req.requestId as the RPC requestId so pi-subagents tags the run
      // with toolCallId = "rpc-spawn-" + req.requestId for crash recovery.
      data = await this.call("spawn", params, {
        requestId: req.requestId,
        timeoutMs: this.rpcTimeoutMs,
      });
    } catch (err) {
      this.pendingByRequestId.delete(req.requestId);
      throw err;
    }

    const details = isRecord(data) && isRecord(data.details) ? data.details : undefined;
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
        if (local) {
          return this.snapshotFromTracked(local, runIdOrAlias);
        }
        return { runId: runIdOrAlias, state: "unknown" };
      }
    }

    const trackedBefore = this.resolveTrackedRun(runIdOrAlias);
    const lookupId = trackedBefore?.runId ?? runIdOrAlias;

    let data: unknown;
    try {
      data = await this.call("status", { id: lookupId }, {
        timeoutMs: this.rpcTimeoutMs,
      });
    } catch (err) {
      if (
        err instanceof SubagentRpcCallError &&
        (err.code === "not_found" || err.code === "timeout")
      ) {
        const recent = this.findRecentUntrackedCompletion(runIdOrAlias);
        if (recent) {
          const snap: RunnerStatusSnapshot = {
            runId: recent.runId,
            state: recent.state,
          };
          if (recent.usage) snap.usage = { ...recent.usage };
          return snap;
        }
        if (trackedBefore && isTerminalState(trackedBefore.state)) {
          return this.snapshotFromTracked(trackedBefore, runIdOrAlias);
        }
        return { runId: runIdOrAlias, state: "unknown" };
      }
      throw err;
    }

    const parsed = parseRpcStatusReply(lookupId, data);
    if (parsed.state === "unknown") {
      const recent = this.findRecentUntrackedCompletion(runIdOrAlias);
      if (recent) {
        parsed.runId = recent.runId;
        parsed.state = recent.state;
        if (recent.usage) parsed.usage = { ...recent.usage };
      }
    }

    // Populate child-scoped usage on terminal status if status reply omitted it.
    if (isTerminalState(parsed.state) && !parsed.usage && parsed.runId) {
      const recent = this.findRecentUntrackedCompletion(parsed.runId);
      if (recent?.usage) {
        parsed.usage = { ...recent.usage };
      } else {
        const usage = await this.lookupChildUsage(parsed.runId);
        if (usage) parsed.usage = usage;
      }
    }

    // Adopt live or recovered runs (e.g. after /reload) so subsequent async
    // events, steer(), and stop() correlate cleanly.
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
    await this.call("steer", {
      id: targetId,
      message: trimmed,
      mode: "steer",
    });
  }

  async stop(runId: string): Promise<void> {
    if (this.disposed) return;

    const tracked = this.resolveTrackedRun(runId);
    if (tracked?.terminal) {
      return;
    }

    if (!this.ready) {
      try {
        await this.ping(this.pingTimeoutMs);
      } catch {
        return;
      }
    }

    if (tracked) {
      tracked.stopRequested = true;
    }

    const targetId = tracked?.runId ?? runId;
    try {
      // Reply { state: "stopping" } is an acceptance receipt, NOT terminal proof.
      // Actual terminal transition arrives via asyncComplete or processTerminal.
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
      const data = await this.call<unknown>("cost", {}, {
        timeoutMs: this.rpcTimeoutMs,
      });
      if (!isRecord(data) || !Array.isArray(data.children)) {
        return undefined;
      }
      for (const child of data.children) {
        if (!isRecord(child)) continue;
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
    if (this.disposed || !isRecord(raw)) return;
    this.applyPingData(raw as unknown as SubagentRpcPingData);
  }

  private applyPingData(data: SubagentRpcPingData): void {
    this.pingData = data;
    this.ready = true;

    const ev = data.events;
    if (!ev || !isRecord(ev)) return;

    const nextNames: SubagentRpcEventNames = {
      asyncStarted:
        typeof ev.asyncStarted === "string" && ev.asyncStarted.trim()
          ? ev.asyncStarted.trim()
          : this.eventNames.asyncStarted,
      childStatus:
        typeof ev.childStatus === "string" && ev.childStatus.trim()
          ? ev.childStatus.trim()
          : this.eventNames.childStatus,
      asyncComplete:
        typeof ev.asyncComplete === "string" && ev.asyncComplete.trim()
          ? ev.asyncComplete.trim()
          : this.eventNames.asyncComplete,
      processTerminal:
        typeof ev.processTerminal === "string" && ev.processTerminal.trim()
          ? ev.processTerminal.trim()
          : this.eventNames.processTerminal,
      jobsChanged:
        typeof ev.jobsChanged === "string" && ev.jobsChanged.trim()
          ? ev.jobsChanged.trim()
          : this.eventNames.jobsChanged,
    };

    const changed =
      nextNames.asyncStarted !== this.eventNames.asyncStarted ||
      nextNames.childStatus !== this.eventNames.childStatus ||
      nextNames.asyncComplete !== this.eventNames.asyncComplete ||
      nextNames.processTerminal !== this.eventNames.processTerminal ||
      nextNames.jobsChanged !== this.eventNames.jobsChanged;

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

    if (runIdOrAlias.startsWith("rpc-spawn-")) {
      const stripped = runIdOrAlias.slice("rpc-spawn-".length);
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
      isRecord(rawData) && isRecord(rawData.details)
        ? rawData.details
        : undefined;
    const toolCallId =
      typeof details?.toolCallId === "string" && details.toolCallId.trim()
        ? details.toolCallId.trim()
        : runIdOrAlias.startsWith("rpc-spawn-")
          ? runIdOrAlias
          : undefined;
    const derivedReqId =
      toolCallId && toolCallId.startsWith("rpc-spawn-")
        ? toolCallId.slice("rpc-spawn-".length)
        : undefined;

    if (!entry) {
      entry = {
        runId: snapshot.runId,
        requestId: derivedReqId,
        toolCallId,
        state: snapshot.state,
        startedEmitted: snapshot.state !== "queued",
        terminal: isTerminalState(snapshot.state),
        stopRequested: false,
        reconcilingProcessTerminal: false,
      };
      this.runsByRunId.set(snapshot.runId, entry);
    } else {
      entry.runId = snapshot.runId;
      if (!entry.toolCallId && toolCallId) entry.toolCallId = toolCallId;
      if (!entry.requestId && derivedReqId) entry.requestId = derivedReqId;
      if (!entry.terminal) {
        entry.state = snapshot.state;
      }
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

  private findRecentUntrackedCompletion(
    runIdOrAlias: string,
  ): RecentUntrackedCompletion | undefined {
    return this.recentUntrackedCompletions.get(runIdOrAlias);
  }

  private handleAsyncStarted(raw: unknown): void {
    if (this.disposed || !isRecord(raw)) return;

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
      if (entry.requestId) {
        this.requestIdToRunId.set(entry.requestId, runId);
      }
      if (entry.toolCallId) {
        this.toolCallIdToRunId.set(entry.toolCallId, runId);
      }
    }

    entry.state = "running";
    entry.lastActivityAt = new Date().toISOString();

    if (!entry.startedEmitted && entry.runId) {
      entry.startedEmitted = true;
      const ev: RunnerEvent = {
        type: "started",
        runId: entry.runId,
      };
      if (entry.requestId) ev.requestId = entry.requestId;
      if (entry.nodeId) ev.nodeId = entry.nodeId;
      this.dispatch(ev);
    }
  }

  private handleChildStatus(raw: unknown): void {
    if (this.disposed || !isRecord(raw)) return;
    const runId =
      typeof raw.runId === "string" && raw.runId.trim()
        ? raw.runId.trim()
        : undefined;
    if (!runId) return;

    const entry = this.resolveTrackedRun(runId);
    if (!entry || entry.terminal) return;

    entry.lastActivityAt =
      normalizeTimestampIso(raw.ts) ?? new Date().toISOString();
    if (entry.state === "queued") {
      entry.state = "running";
    }

    const statusLabel =
      typeof raw.status === "string" && raw.status.trim()
        ? raw.status.trim()
        : "progress";
    const reason =
      typeof raw.reason === "string" && raw.reason.trim()
        ? ` (${raw.reason.trim()})`
        : "";

    const ev: RunnerEvent = {
      type: "progress",
      runId: entry.runId ?? runId,
      output: `child:${statusLabel}${reason}`,
    };
    if (entry.requestId) ev.requestId = entry.requestId;
    if (entry.nodeId) ev.nodeId = entry.nodeId;
    this.dispatch(ev);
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
    if (this.disposed || !isRecord(raw)) return;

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
        : extractAsyncCompleteError(raw) ??
          (outcome === "stopped" ? "stopped" : "failed");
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
    if (directUsage) {
      entry.usage = { ...directUsage };
    }

    // Cancel any pending processTerminal grace or re-poll wait immediately
    // after marking entry.terminal so any in-flight reconcile aborts cleanly.
    this.clearProcessTerminalWait(entry);

    const emitTerminal = (usage?: RunUsage): void => {
      if (this.disposed) return;
      if (usage) {
        entry.usage = { ...usage };
      }
      const ev: RunnerEvent = {
        type: outcome,
        runId: effectiveRunId,
      };
      if (entry.requestId) ev.requestId = entry.requestId;
      if (entry.nodeId) ev.nodeId = entry.nodeId;
      if (output !== undefined) ev.output = output;
      if (error !== undefined) ev.error = error;
      if (usage !== undefined) ev.usage = usage;
      this.dispatch(ev);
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
    if (this.disposed || entry.terminal) {
      return Promise.resolve();
    }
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
    if (this.disposed || !isRecord(raw)) return;
    const runId =
      typeof raw.runId === "string" && raw.runId.trim()
        ? raw.runId.trim()
        : undefined;
    const state = typeof raw.state === "string" ? raw.state : undefined;
    if (!runId || (state !== "observed" && state !== "unknown")) {
      return;
    }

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
          const data = await this.call("status", { id: runId }, {
            timeoutMs: this.rpcTimeoutMs,
          });
          if (this.disposed || entry.terminal) return;
          const snap = parseRpcStatusReply(runId, data);
          if (snap.usage) usage = snap.usage;
          if (
            snap.state === "completed" ||
            snap.state === "stopped" ||
            snap.state === "failed"
          ) {
            finalState = snap.state;
            break;
          }
          if (snap.state === "queued" || snap.state === "running") {
            nonTerminal = true;
          } else {
            break;
          }
        } catch {
          // Fall back to stopRequested / failed classification below.
          break;
        }

        if (!nonTerminal || attempt >= MAX_PROCESS_TERMINAL_REPOLLS) {
          break;
        }

        await this.waitForProcessTerminalDelay(entry, repollDelayMs);
        if (this.disposed || entry.terminal) return;
      }

      if (this.disposed || entry.terminal) return;

      if (!usage) {
        usage = await this.lookupChildUsage(runId);
      }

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
      this.dispatch(ev);
    } finally {
      entry.reconcilingProcessTerminal = false;
    }
  }

  private dispatch(event: RunnerEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}
