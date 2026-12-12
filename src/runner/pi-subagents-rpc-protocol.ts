import { isPlainObject } from "../io.ts";
import type {
  RunUsage,
  RunnerStatusSnapshot,
  SpawnRequest,
} from "../types.ts";
import { isValidThinkingLevel } from "../user-config.ts";
import {
  isTerminalRunnerState,
  normalizeToolBudget,
  resolveEffectiveSubagentTimeoutMs,
  type PiEventBus,
  type PiLike,
} from "./common.ts";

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

export const DEFAULT_PROCESS_TERMINAL_GRACE_MS = 4_000;

const MAX_RPC_LABEL_LEN = 80;
const MODEL_THINKING_SUFFIX_RE = /:(off|minimal|low|medium|high|xhigh|max)$/;

export type RpcEventBusLike = PiEventBus;
export type RpcPiLike = PiLike;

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
    suppressNotify?: boolean;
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
      error: { code: string; message: string };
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

function finiteNonNeg(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

export function normalizeTimestampIso(value: unknown): string | undefined {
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

  const normalizedThinking =
    typeof thinking === "string" ? thinking.trim().toLowerCase() : "";
  if (
    normalizedThinking &&
    isValidThinkingLevel(normalizedThinking) &&
    !MODEL_THINKING_SUFFIX_RE.test(trimmedModel)
  ) {
    return `${trimmedModel}:${normalizedThinking}`;
  }

  return trimmedModel;
}

/**
 * Builds a strictly valid `SubagentFlatParams` payload for `subagents:rpc:v1:request`
 * `spawn` (omitting delegation-only fields like `intercomBridge` and watchdog-only `thinking`).
 */
export function buildRpcSpawnParams(
  req: SpawnRequest,
  opts?: { timeoutMs?: number; suppressNotify?: boolean },
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    agent: req.agent,
    task: req.task,
    cwd: req.cwd,
    context: "fresh",
    async: true,
    acceptance: false,
  };
  if (opts?.suppressNotify === true) {
    params.suppressNotify = true;
  }

  if (typeof req.label === "string") {
    const label = req.label.trim().slice(0, MAX_RPC_LABEL_LEN);
    if (label.length > 0) params.label = label;
  }

  const formattedModel = formatRpcModelWithThinking(req.model, req.thinking);
  if (formattedModel !== undefined) params.model = formattedModel;
  params.timeoutMs = resolveEffectiveSubagentTimeoutMs(
    req.timeoutMs,
    opts?.timeoutMs,
  );
  if (req.toolBudget !== undefined) {
    params.toolBudget = normalizeToolBudget(req.toolBudget, 1);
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
    params.extensionBindings = { "pi-troop/1": bindingPayload };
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

export function mapRpcUsage(raw: unknown): RunUsage | undefined {
  if (!isPlainObject(raw)) return undefined;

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
  const asyncSnapshot = isPlainObject(data.asyncSnapshot)
    ? data.asyncSnapshot
    : undefined;
  const runs = Array.isArray(asyncSnapshot?.runs)
    ? asyncSnapshot.runs
    : undefined;
  if (!runs) return undefined;

  for (const item of runs) {
    if (!isPlainObject(item)) continue;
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
 * Any terminal state from `details` or `text` ALWAYS wins over a stale
 * non-terminal `asyncSnapshot` state.
 */
export function parseRpcStatusReply(
  runIdOrAlias: string,
  data: unknown,
): RunnerStatusSnapshot {
  if (!isPlainObject(data)) {
    return { runId: runIdOrAlias, state: "unknown" };
  }

  const details = isPlainObject(data.details) ? data.details : undefined;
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
  const rawTextState =
    typeof data.text === "string"
      ? /^State:\s*(\S+)/m.exec(data.text)?.[1]
      : undefined;

  const snapshotState = mapRpcStatusState(rawSnapshotState);
  const detailsState = mapRpcStatusState(rawDetailsState);
  const textState = mapRpcStatusState(rawTextState);

  let state: RunnerStatusSnapshot["state"] = "unknown";
  if (isTerminalRunnerState(detailsState)) {
    state = detailsState;
  } else if (isTerminalRunnerState(textState)) {
    state = textState;
  } else if (isTerminalRunnerState(snapshotState)) {
    state = snapshotState;
  } else if (snapshotState !== "unknown") {
    state = snapshotState;
  } else if (detailsState !== "unknown") {
    state = detailsState;
  } else {
    state = textState;
  }

  if (resolvedRunId === runIdOrAlias && typeof data.text === "string") {
    const runMatch = /^Run:\s*(\S+)/m.exec(data.text);
    if (runMatch?.[1]) resolvedRunId = runMatch[1];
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

  const snapshot: RunnerStatusSnapshot = { runId: resolvedRunId, state };
  if (usage) snapshot.usage = usage;
  if (lastActivityAt) snapshot.lastActivityAt = lastActivityAt;
  return snapshot;
}

function firstResultRecord(
  payload: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const results = Array.isArray(payload.results) ? payload.results : [];
  return isPlainObject(results[0]) ? results[0] : undefined;
}

export function extractAsyncCompleteOutput(
  payload: Record<string, unknown>,
): string | undefined {
  const first = firstResultRecord(payload);
  for (const c of [first?.output, first?.summary, payload.output, payload.summary]) {
    if (typeof c === "string" && c.trim().length > 0) return c;
  }
  return undefined;
}

export function extractAsyncCompleteError(
  payload: Record<string, unknown>,
): string | undefined {
  const first = firstResultRecord(payload);
  for (const c of [payload.error, first?.error]) {
    if (typeof c === "string" && c.trim().length > 0) return c.trim();
  }
  return undefined;
}

export function extractAsyncCompleteUsage(
  payload: Record<string, unknown>,
): RunUsage | undefined {
  const first = firstResultRecord(payload);
  return mapRpcUsage(first?.usage) ?? mapRpcUsage(payload.usage);
}

export function classifyAsyncCompleteOutcome(
  payload: Record<string, unknown>,
): "completed" | "stopped" | "failed" {
  const first = firstResultRecord(payload);

  if (
    payload.stopped === true ||
    payload.interrupted === true ||
    first?.stopped === true ||
    first?.interrupted === true
  ) {
    return "stopped";
  }

  const rawStatus =
    (typeof payload.status === "string" ? payload.status : undefined) ??
    (typeof payload.state === "string" ? payload.state : undefined) ??
    (typeof first?.status === "string" ? first.status : undefined) ??
    (typeof first?.state === "string" ? first.state : undefined);

  if (rawStatus) {
    const mapped = mapRpcStatusState(rawStatus);
    if (isTerminalRunnerState(mapped)) return mapped;
  }

  if (payload.success === true || first?.success === true) {
    return "completed";
  }
  return "failed";
}
