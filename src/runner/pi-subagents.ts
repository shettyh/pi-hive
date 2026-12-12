import {
  resolvePreferredWorkerExecutionMode,
  type ResolveWorkerExecutionModeOptions,
} from "../config.ts";
import type {
  RunUsage,
  RunnerAdapter,
  RunnerEvent,
  RunnerStatusSnapshot,
  SpawnRequest,
  TroopRole,
  WorkerExecutionMode,
} from "../types.ts";
import {
  isValidThinkingLevel,
  type ThinkingLevelValue,
} from "../user-config.ts";
import {
  dispatchRunnerEvent,
  normalizeToolBudget,
  resolveEffectiveSubagentTimeoutMs,
  stripRpcSpawnPrefix,
  type PiLike,
} from "./common.ts";
import {
  FleetRunsPublisher,
  type ExternalRunState,
} from "./fleet-publisher.ts";
import {
  PiSubagentsRpcClient,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
} from "./pi-subagents-rpc.ts";

export {
  resolvePreferredWorkerExecutionMode,
  type ResolveWorkerExecutionModeOptions,
};
export type { PiEventBus, PiLike } from "./common.ts";
export {
  EXTERNAL_RUNS_REGISTRY_KEY,
  EXTERNAL_RUNS_REGISTRY_SYMBOL,
  EXTERNAL_RUNS_REGISTRY_VERSION,
  FleetRunsPublisher,
  resolveFleetSessionId,
  type ExternalRunRecord,
  type ExternalRunState,
  type SessionManagerLike,
} from "./fleet-publisher.ts";
export {
  PiSubagentsRpcClient,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
};
export {
  RUNTIME_AGENT_REGISTER_EVENT,
  buildTroopRuntimeRoleDefinitions,
  registerTroopRuntimeRoles,
  resolveTroopWorkerToolsPath,
  type RegisterTroopRuntimeRolesOptions,
  type RuntimeAgentDefinition,
  type RuntimeAgentRegisterPayload,
  type RuntimeRolesRegistrationResult,
} from "./runtime-roles.ts";

export const SUBAGENT_DELEGATION_REQUEST_EVENT =
  "prompt-template:subagent:request";
export const SUBAGENT_DELEGATION_STARTED_EVENT =
  "prompt-template:subagent:started";
export const SUBAGENT_DELEGATION_UPDATE_EVENT =
  "prompt-template:subagent:update";
export const SUBAGENT_DELEGATION_RESPONSE_EVENT =
  "prompt-template:subagent:response";
export const SUBAGENT_DELEGATION_CANCEL_EVENT =
  "prompt-template:subagent:cancel";

const MAX_STRUCTURED_SCHEMA_BYTES = 64 * 1024;

export interface SubagentDelegationRequest {
  requestId: string;
  ownerRunId: string;
  nodeId: string;
  agent: string;
  task: string;
  context: "fresh" | "fork";
  cwd: string;
  result:
    | { kind: "text" }
    | { kind: "structured"; schema: Record<string, unknown> };
  model?: string;
  thinking?: ThinkingLevelValue;
  timeoutMs?: number;
  toolBudget?: {
    soft?: number;
    hard: number;
    block?: string[] | "*";
  };
  skill?: string | string[] | boolean;
  artifacts?: boolean;
  intercomBridge?: {
    mode?: "off" | "fork-only" | "always";
    instructionFile?: string;
    resultDelivery?: boolean;
  };
}

interface DelegationRawUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  cost?: number;
  turns?: number;
  toolCalls?: number;
  durationMs?: number;
}

interface DelegationStartedEvent {
  requestId?: string;
  ownerRunId?: string;
  nodeId?: string;
}

interface DelegationUpdateEvent {
  requestId?: string;
  ownerRunId?: string;
  nodeId?: string;
  runId?: string;
  currentTool?: string;
  currentToolArgs?: string;
  recentOutput?: string;
  toolCount?: number;
  durationMs?: number;
  usage?: DelegationRawUsage;
}

interface DelegationResponseEvent {
  requestId?: string;
  ownerRunId?: string;
  nodeId?: string;
  status?: string;
  error?: string;
  runId?: string;
  result?:
    | { kind: "text"; text: string }
    | { kind: "structured"; value: unknown };
  usage?: DelegationRawUsage;
}

export function buildDelegationRequest(
  req: SpawnRequest,
  opts?: { timeoutMs?: number },
): SubagentDelegationRequest {
  let resultSpec: SubagentDelegationRequest["result"];
  if (req.outputSchema !== undefined) {
    const schemaBytes = Buffer.byteLength(
      JSON.stringify(req.outputSchema),
      "utf8",
    );
    if (schemaBytes > MAX_STRUCTURED_SCHEMA_BYTES) {
      throw new Error(
        `outputSchema exceeds pi-subagents 64 KiB limit (${schemaBytes} bytes)`,
      );
    }
    resultSpec = { kind: "structured", schema: req.outputSchema };
  } else {
    resultSpec = { kind: "text" };
  }

  // Strictly build ONLY the documented 15 keys of SubagentDelegationRequest.
  const payload: SubagentDelegationRequest = {
    requestId: req.requestId,
    ownerRunId: req.ownerRunId,
    nodeId: req.nodeId,
    agent: req.agent,
    task: req.task,
    context: "fresh",
    cwd: req.cwd,
    result: resultSpec,
    intercomBridge: { mode: "off" },
  };

  if (typeof req.model === "string" && req.model.trim().length > 0) {
    payload.model = req.model.trim();
  }
  if (typeof req.thinking === "string" && isValidThinkingLevel(req.thinking)) {
    payload.thinking = req.thinking.trim().toLowerCase() as ThinkingLevelValue;
  }
  payload.timeoutMs = resolveEffectiveSubagentTimeoutMs(
    req.timeoutMs,
    opts?.timeoutMs,
  );
  if (req.toolBudget !== undefined) {
    payload.toolBudget = normalizeToolBudget(req.toolBudget, 0);
  }

  return payload;
}

function mapDelegationUsage(
  raw: DelegationRawUsage | undefined,
): RunUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const finite = (v: unknown) =>
    typeof v === "number" && Number.isFinite(v) ? v : undefined;
  const usage: RunUsage = {
    inputTokens: finite(raw.input) ?? 0,
    outputTokens: finite(raw.output) ?? 0,
    costUsd: finite(raw.cost) ?? 0,
  };
  const cacheRead = finite(raw.cacheRead);
  const cacheWrite = finite(raw.cacheWrite);
  const turns = finite(raw.turns);
  if (cacheRead !== undefined) usage.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) usage.cacheWriteTokens = cacheWrite;
  if (turns !== undefined) usage.turns = turns;
  return usage;
}

function sanitizeSingleLine(raw: string, maxLen = 120): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function formatToolActionSummary(
  toolName: string | undefined,
  toolArgs: string | undefined,
): string | undefined {
  if (!toolName) return undefined;
  const cleanArgs =
    typeof toolArgs === "string" ? sanitizeSingleLine(toolArgs, 100) : "";
  if (!cleanArgs) return sanitizeSingleLine(toolName, 120);
  const sep = toolName.toLowerCase() === "bash" ? ": " : " ";
  return sanitizeSingleLine(`${toolName}${sep}${cleanArgs}`, 120);
}

function formatDelegationFailure(
  status: string,
  error: string | undefined,
): string {
  const trimmed = typeof error === "string" ? error.trim() : "";
  if (!trimmed) return status;
  if (trimmed.toLowerCase().includes(status.toLowerCase())) return trimmed;
  return `${status}: ${trimmed}`;
}

interface ActiveDelegationEntry {
  runId: string;
  requestId: string;
  ownerRunId: string;
  nodeId: string;
  agent: TroopRole;
  label: string;
  state: RunnerStatusSnapshot["state"];
  usage?: RunUsage;
  terminal: boolean;
}

export interface PiSubagentsAdapterOptions {
  isAvailable?: () => boolean | Promise<boolean>;
  fleetPublisher?: FleetRunsPublisher;
  defaultTimeoutMs?: number;
  workerExecutionMode?: WorkerExecutionMode;
  rpcTimeoutMs?: number;
  rpcPingTimeoutMs?: number;
  processTerminalGraceMs?: number;
  jobsChangedCoalesceMs?: number;
  onJobsChanged?: () => void;
}

export class PiSubagentsAdapter implements RunnerAdapter {
  readonly name = "pi-subagents";

  private readonly pi: PiLike;
  private readonly availabilityCheck?: () => boolean | Promise<boolean>;
  private readonly fleetPublisher?: FleetRunsPublisher;
  private readonly defaultTimeoutMs?: number;
  private readonly defaultWorkerExecutionMode: WorkerExecutionMode;
  private readonly rpcClient: PiSubagentsRpcClient;
  private readonly runsByRequestId = new Map<string, ActiveDelegationEntry>();
  private readonly externalRunIdToRequestId = new Map<string, string>();
  private readonly listeners = new Set<(event: RunnerEvent) => void>();
  private readonly unsubscribers: Array<() => void> = [];
  private disposed = false;

  constructor(pi: PiLike, options?: PiSubagentsAdapterOptions) {
    this.pi = pi;
    this.availabilityCheck = options?.isAvailable;
    this.fleetPublisher = options?.fleetPublisher;
    this.defaultTimeoutMs = options?.defaultTimeoutMs;
    this.defaultWorkerExecutionMode =
      options?.workerExecutionMode ?? "delegation";

    this.rpcClient = new PiSubagentsRpcClient(pi, {
      rpcTimeoutMs: options?.rpcTimeoutMs,
      pingTimeoutMs: options?.rpcPingTimeoutMs,
      defaultTimeoutMs: options?.defaultTimeoutMs,
      processTerminalGraceMs: options?.processTerminalGraceMs,
      jobsChangedCoalesceMs: options?.jobsChangedCoalesceMs,
      onJobsChanged: options?.onJobsChanged,
    });

    // Subscribe BEFORE any spawn/status calls so synchronous or mid-reconcile
    // events are never dropped.
    this.unsubscribers.push(
      this.pi.events.on(SUBAGENT_DELEGATION_STARTED_EVENT, (data) =>
        this.handleStarted(data),
      ),
      this.pi.events.on(SUBAGENT_DELEGATION_UPDATE_EVENT, (data) =>
        this.handleUpdate(data),
      ),
      this.pi.events.on(SUBAGENT_DELEGATION_RESPONSE_EVENT, (data) =>
        this.handleResponse(data),
      ),
      this.rpcClient.onEvent((event) =>
        dispatchRunnerEvent(this.listeners, event),
      ),
    );
  }

  get supportsSteer(): boolean {
    if (this.disposed) return false;
    return (
      this.defaultWorkerExecutionMode === "rpc_detached" ||
      this.rpcClient.isReady() ||
      this.rpcClient.hasTrackedRuns()
    );
  }

  supportsRpcSuppressNotify(): boolean {
    if (this.disposed) return false;
    return this.rpcClient.supportsSuppressNotify();
  }

  resolvePreferredWorkerExecutionMode(
    explicitMode?: WorkerExecutionMode,
  ): WorkerExecutionMode {
    return resolvePreferredWorkerExecutionMode({
      explicitMode,
      supportsSuppressNotify: this.supportsRpcSuppressNotify(),
    });
  }

  async isAvailable(): Promise<boolean> {
    if (this.disposed) return false;
    return this.availabilityCheck ? Boolean(await this.availabilityCheck()) : true;
  }

  async spawn(req: SpawnRequest): Promise<{ runId: string }> {
    if (this.disposed) {
      throw new Error("PiSubagentsAdapter has been disposed");
    }

    if (this.shouldUseRpcDetached(req)) {
      return this.rpcClient.spawn(req);
    }

    const payload = buildDelegationRequest(req, {
      timeoutMs: this.defaultTimeoutMs,
    });

    const entry: ActiveDelegationEntry = {
      runId: req.requestId,
      requestId: req.requestId,
      ownerRunId: req.ownerRunId,
      nodeId: req.nodeId,
      agent: req.agent,
      label: req.label ?? `${req.agent}:${req.nodeId}`,
      state: "queued",
      terminal: false,
    };

    // Register BEFORE emitting so synchronous error responses correlate cleanly.
    this.runsByRequestId.set(req.requestId, entry);
    this.fleetPublisher?.register(entry.runId, {
      label: entry.label,
      state: "queued",
      currentAction: `Queued ${req.agent}`,
    });

    try {
      this.pi.events.emit(SUBAGENT_DELEGATION_REQUEST_EVENT, payload);
    } catch (err) {
      if (!entry.terminal) {
        this.runsByRequestId.delete(req.requestId);
        this.fleetPublisher?.unregister(entry.runId);
      }
      throw err;
    }
    return { runId: entry.runId };
  }

  async status(runIdOrAlias: string): Promise<RunnerStatusSnapshot> {
    const entry = this.resolveEntry(runIdOrAlias);
    if (entry) {
      const snapshot: RunnerStatusSnapshot = {
        runId: entry.runId,
        state: entry.state,
      };
      if (entry.usage) snapshot.usage = { ...entry.usage };
      return snapshot;
    }
    return this.rpcClient.status(runIdOrAlias);
  }

  async steer(runId: string, message: string): Promise<void> {
    if (this.disposed) {
      throw new Error("PiSubagentsAdapter has been disposed");
    }
    if (this.resolveEntry(runId)) {
      throw new Error(
        "PiSubagentsAdapter (delegation mode) does not support live steer; use stop() and retry",
      );
    }
    await this.rpcClient.steer(runId, message);
  }

  async stop(runId: string): Promise<void> {
    const entry = this.resolveEntry(runId);
    if (entry) {
      if (entry.terminal) return;
      this.pi.events.emit(SUBAGENT_DELEGATION_CANCEL_EVENT, {
        requestId: entry.requestId,
        ownerRunId: entry.ownerRunId,
        nodeId: entry.nodeId,
      });
      return;
    }
    await this.rpcClient.stop(runId);
  }

  onEvent(handler: (event: RunnerEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      try {
        unsub?.();
      } catch {
        // Ignore listener cleanup errors.
      }
    }
    this.rpcClient.dispose();
    this.listeners.clear();
  }

  private shouldUseRpcDetached(req: SpawnRequest): boolean {
    if (req.agent !== "troop-worker") return false;
    return (
      req.workerExecutionMode === "rpc_detached" ||
      req.troopBinding?.transport === "unix_socket" ||
      this.defaultWorkerExecutionMode === "rpc_detached"
    );
  }

  private resolveEntry(runIdOrAlias: string): ActiveDelegationEntry | undefined {
    const direct = this.runsByRequestId.get(runIdOrAlias);
    if (direct) return direct;

    const aliased = this.externalRunIdToRequestId.get(runIdOrAlias);
    if (aliased) return this.runsByRequestId.get(aliased);

    const stripped = stripRpcSpawnPrefix(runIdOrAlias);
    return stripped !== undefined
      ? this.runsByRequestId.get(stripped)
      : undefined;
  }

  private handleStarted(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const ev = raw as DelegationStartedEvent;
    if (typeof ev.requestId !== "string") return;

    const entry = this.runsByRequestId.get(ev.requestId);
    if (!entry || entry.terminal) return;

    entry.state = "running";
    this.fleetPublisher?.update(entry.runId, {
      state: "running",
      currentAction: `Running ${entry.agent}`,
    });

    dispatchRunnerEvent(this.listeners, {
      type: "started",
      runId: entry.runId,
      requestId: entry.requestId,
      nodeId: entry.nodeId,
    });
  }

  private handleUpdate(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const ev = raw as DelegationUpdateEvent;
    if (typeof ev.requestId !== "string") return;

    const entry = this.runsByRequestId.get(ev.requestId);
    if (!entry || entry.terminal) return;

    if (typeof ev.runId === "string" && ev.runId.length > 0) {
      this.externalRunIdToRequestId.set(ev.runId, entry.requestId);
    }

    entry.state = "running";
    const usage = mapDelegationUsage(ev.usage);
    if (usage) entry.usage = usage;

    const toolName =
      typeof ev.currentTool === "string" && ev.currentTool.trim().length > 0
        ? sanitizeSingleLine(ev.currentTool, 48)
        : undefined;
    const actionText = formatToolActionSummary(toolName, ev.currentToolArgs);
    const output = ev.recentOutput ?? actionText;

    this.fleetPublisher?.update(entry.runId, {
      state: "running",
      currentAction: actionText,
      preview: ev.recentOutput,
    });

    const runnerEvent: RunnerEvent = {
      type: "progress",
      runId: entry.runId,
      requestId: entry.requestId,
      nodeId: entry.nodeId,
    };
    if (output !== undefined) runnerEvent.output = output;
    if (actionText !== undefined) runnerEvent.currentAction = actionText;
    if (toolName !== undefined) runnerEvent.toolName = toolName;
    if (usage !== undefined) runnerEvent.usage = usage;
    dispatchRunnerEvent(this.listeners, runnerEvent);
  }

  private handleResponse(raw: unknown): void {
    if (typeof raw !== "object" || raw === null) return;
    const ev = raw as DelegationResponseEvent;
    if (typeof ev.requestId !== "string") return;

    const entry = this.runsByRequestId.get(ev.requestId);
    if (!entry || entry.terminal) return;

    if (typeof ev.runId === "string" && ev.runId.length > 0) {
      this.externalRunIdToRequestId.set(ev.runId, entry.requestId);
    }

    entry.terminal = true;
    const usage = mapDelegationUsage(ev.usage);
    if (usage) entry.usage = usage;

    const status = typeof ev.status === "string" ? ev.status : "failed";

    let eventType: RunnerEvent["type"];
    let state: RunnerStatusSnapshot["state"];
    let fleetState: ExternalRunState;
    let error: string | undefined;

    if (status === "completed") {
      eventType = "completed";
      state = "completed";
      fleetState = "completed";
    } else if (status === "cancelled" || status === "interrupted") {
      eventType = "stopped";
      state = "stopped";
      fleetState = "stopped";
      error = formatDelegationFailure(status, ev.error);
    } else {
      eventType = "failed";
      state = "failed";
      fleetState = "failed";
      error = formatDelegationFailure(status, ev.error);
    }

    entry.state = state;

    let output: string | undefined;
    let structuredOutput: unknown;
    if (ev.result && typeof ev.result === "object") {
      if (ev.result.kind === "text" && typeof ev.result.text === "string") {
        output = ev.result.text;
      } else if (ev.result.kind === "structured") {
        structuredOutput = ev.result.value;
      }
    }

    this.fleetPublisher?.update(entry.runId, {
      state: fleetState,
      endedAt: Date.now(),
      currentAction: error ? `Ended (${status})` : "Completed",
      preview: output ?? error,
    });

    const runnerEvent: RunnerEvent = {
      type: eventType,
      runId: entry.runId,
      requestId: entry.requestId,
      nodeId: entry.nodeId,
    };
    if (output !== undefined) runnerEvent.output = output;
    if (structuredOutput !== undefined) {
      runnerEvent.structuredOutput = structuredOutput;
    }
    if (error !== undefined) runnerEvent.error = error;
    if (usage !== undefined) runnerEvent.usage = usage;
    dispatchRunnerEvent(this.listeners, runnerEvent);
  }
}
