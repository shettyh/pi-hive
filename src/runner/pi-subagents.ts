import { fileURLToPath } from "node:url";
import {
  TROOP_SCOUT_SYSTEM_PROMPT,
  TROOP_VERIFIER_SYSTEM_PROMPT,
  TROOP_WORKER_SYSTEM_PROMPT,
} from "../prompts.ts";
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
  PiSubagentsRpcClient,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
} from "./pi-subagents-rpc.ts";

export {
  PiSubagentsRpcClient,
  SUBAGENT_RPC_READY_EVENT,
  SUBAGENT_RPC_REPLY_EVENT_PREFIX,
  SUBAGENT_RPC_REQUEST_EVENT,
};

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
export const RUNTIME_AGENT_REGISTER_EVENT =
  "pi-subagents:runtime-agent-register:v1";

export const EXTERNAL_RUNS_REGISTRY_KEY = "pi-subagents.external-runs.v2";
export const EXTERNAL_RUNS_REGISTRY_SYMBOL = Symbol.for(
  EXTERNAL_RUNS_REGISTRY_KEY,
);
export const EXTERNAL_RUNS_REGISTRY_VERSION = 2;

const MAX_STRUCTURED_SCHEMA_BYTES = 64 * 1024;
const MAX_EXTERNAL_RUNS = 100;
const MAX_EXTERNAL_ID_LEN = 160;
const MAX_EXTERNAL_SESSION_ID_LEN = 4096;
const MAX_EXTERNAL_TEXT_LEN = 160;
const MAX_EXTERNAL_PREVIEW_LEN = 4096;
const MAX_EXTERNAL_PATH_LEN = 4096;

const VALID_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const);

type DelegationThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface PiEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface PiLike {
  events: PiEventBus;
}

export interface SessionManagerLike {
  getSessionId(): string;
  getSessionFile?: () => string | undefined;
}

export interface RuntimeAgentDefinition {
  description: string;
  systemPrompt: string;
  tools: readonly string[];
  subagentOnlyExtensions: readonly string[];
  allowNestedSubagents: boolean;
  acceptanceRole: "read-only" | "writer";
  defaultContext: "fresh" | "fork";
  defaultAcceptance: false;
  systemPromptMode: "replace" | "append";
  inheritProjectContext: boolean;
  inheritGlobalContext: boolean;
  inheritSkills: boolean;
}

export interface RuntimeAgentRegisterPayload {
  version: 1;
  name: TroopRole;
  definition: RuntimeAgentDefinition;
  result?:
    | { ok: true; registration: { dispose(): void } }
    | { ok: false; error: Error };
}

export interface RuntimeRolesRegistrationResult {
  ok: boolean;
  dispose(): void;
  error?: Error;
}

export interface RegisterTroopRuntimeRolesOptions {
  workerToolsExtensionPath?: string;
}

export function resolveTroopWorkerToolsPath(): string {
  return fileURLToPath(
    new URL("../../extensions/troop-worker-tools.ts", import.meta.url),
  );
}

export function buildTroopRuntimeRoleDefinitions(
  options?: RegisterTroopRuntimeRolesOptions,
): Record<TroopRole, RuntimeAgentDefinition> {
  const workerToolsPath =
    options?.workerToolsExtensionPath ?? resolveTroopWorkerToolsPath();

  return {
    "troop-scout": {
      description:
        "Read-only pi-troop codebase scout that drafts frozen contracts and task DAGs",
      systemPrompt: TROOP_SCOUT_SYSTEM_PROMPT,
      tools: ["read", "grep", "find", "ls"],
      subagentOnlyExtensions: [],
      allowNestedSubagents: false,
      acceptanceRole: "read-only",
      defaultContext: "fresh",
      defaultAcceptance: false,
      systemPromptMode: "replace",
      inheritProjectContext: false,
      inheritGlobalContext: false,
      inheritSkills: false,
    },
    "troop-verifier": {
      description:
        "Fresh-context read-only pi-troop adversarial code verifier on the merge lane",
      systemPrompt: TROOP_VERIFIER_SYSTEM_PROMPT,
      tools: ["read", "grep", "find", "ls"],
      subagentOnlyExtensions: [],
      allowNestedSubagents: false,
      acceptanceRole: "read-only",
      defaultContext: "fresh",
      defaultAcceptance: false,
      systemPromptMode: "replace",
      inheritProjectContext: false,
      inheritGlobalContext: false,
      inheritSkills: false,
    },
    "troop-worker": {
      description:
        "Scoped pi-troop implementation worker executing a single DAG task in an isolated worktree",
      systemPrompt: TROOP_WORKER_SYSTEM_PROMPT,
      tools: [
        "read",
        "bash",
        "edit",
        "write",
        "grep",
        "find",
        "ls",
        "troop_blackboard_read",
        "troop_blackboard_post",
        "troop_propose_task",
      ],
      subagentOnlyExtensions: [workerToolsPath],
      allowNestedSubagents: false,
      acceptanceRole: "writer",
      defaultContext: "fresh",
      defaultAcceptance: false,
      systemPromptMode: "replace",
      inheritProjectContext: false,
      inheritGlobalContext: false,
      inheritSkills: false,
    },
  };
}

export function registerTroopRuntimeRoles(
  pi: PiLike,
  options?: RegisterTroopRuntimeRolesOptions,
): RuntimeRolesRegistrationResult {
  const defs = buildTroopRuntimeRoleDefinitions(options);
  const disposers: Array<() => void> = [];
  let disposed = false;

  const disposeAll = (): void => {
    if (disposed) return;
    disposed = true;
    while (disposers.length > 0) {
      const fn = disposers.pop();
      try {
        fn?.();
      } catch {
        // Ignore teardown errors during shutdown.
      }
    }
  };

  const roles: readonly TroopRole[] = [
    "troop-scout",
    "troop-verifier",
    "troop-worker",
  ];

  for (const name of roles) {
    const req: RuntimeAgentRegisterPayload = {
      version: 1,
      name,
      definition: defs[name],
    };

    try {
      pi.events.emit(RUNTIME_AGENT_REGISTER_EVENT, req);
    } catch (err) {
      disposeAll();
      return {
        ok: false,
        dispose: disposeAll,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }

    if (!req.result) {
      disposeAll();
      return {
        ok: false,
        dispose: disposeAll,
        error: new Error(
          `pi-subagents did not handle "${RUNTIME_AGENT_REGISTER_EVENT}" for "${name}" (ensure pi-subagents >= 0.90.0 is installed and loaded)`,
        ),
      };
    }

    if (!req.result.ok) {
      disposeAll();
      return {
        ok: false,
        dispose: disposeAll,
        error: req.result.error,
      };
    }

    disposers.push(req.result.registration.dispose);
  }

  return { ok: true, dispose: disposeAll };
}

export type ExternalRunState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export interface ExternalRunRecord {
  id: string;
  sessionId: string;
  source: string;
  label: string;
  state: ExternalRunState;
  startedAt: number;
  updatedAt?: number;
  endedAt?: number;
  currentAction?: string;
  preview?: string;
  reportPath?: string;
  transcriptPath?: string;
}

interface ExternalRunRegistry {
  version: number;
  runs: Map<string, ExternalRunRecord>;
}

/**
 * Matches `pi-subagents@0.90.0` FleetView lookup key:
 * `ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId()`.
 */
export function resolveFleetSessionId(
  sessionManager: SessionManagerLike,
): string {
  const file = sessionManager.getSessionFile?.();
  if (typeof file === "string" && file.trim().length > 0) {
    return file.trim();
  }
  return sessionManager.getSessionId().trim();
}

function sanitizeSingleLineText(value: string, maxLength: number): string {
  // Strip ASCII control chars, line/paragraph separators, and collapse whitespace
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return cleaned.slice(0, maxLength);
  return `${cleaned.slice(0, maxLength - 1)}…`;
}

function sanitizeIdentity(value: string, maxLength: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "")
    .trim()
    .slice(0, maxLength);
}

function getExternalRunsRegistry(): ExternalRunRegistry | null {
  const target = globalThis as Record<PropertyKey, unknown>;
  const existing = target[EXTERNAL_RUNS_REGISTRY_SYMBOL];
  if (existing === undefined) {
    const created: ExternalRunRegistry = {
      version: EXTERNAL_RUNS_REGISTRY_VERSION,
      runs: new Map<string, ExternalRunRecord>(),
    };
    target[EXTERNAL_RUNS_REGISTRY_SYMBOL] = created;
    return created;
  }
  if (
    typeof existing !== "object" ||
    existing === null ||
    Array.isArray(existing)
  ) {
    return null;
  }
  const candidate = existing as Partial<ExternalRunRegistry>;
  if (
    candidate.version !== EXTERNAL_RUNS_REGISTRY_VERSION ||
    !(candidate.runs instanceof Map)
  ) {
    return null;
  }
  return candidate as ExternalRunRegistry;
}

export class FleetRunsPublisher {
  readonly sessionId: string;
  readonly source: string;
  private readonly ownedIds = new Set<string>();

  constructor(sessionId: string, source = "pi-troop") {
    this.sessionId = sanitizeIdentity(sessionId, MAX_EXTERNAL_SESSION_ID_LEN);
    this.source =
      sanitizeSingleLineText(source, MAX_EXTERNAL_TEXT_LEN) || "pi-troop";
  }

  register(
    id: string,
    input: {
      label: string;
      state?: ExternalRunState;
      startedAt?: number;
      currentAction?: string;
      preview?: string;
      reportPath?: string;
      transcriptPath?: string;
    },
  ): void {
    const reg = getExternalRunsRegistry();
    if (!reg || !this.sessionId) return;

    const safeId = sanitizeIdentity(id, MAX_EXTERNAL_ID_LEN);
    if (!safeId) return;

    const runKey = `${this.sessionId}\0${safeId}`;
    if (!reg.runs.has(runKey) && reg.runs.size >= MAX_EXTERNAL_RUNS) {
      return;
    }

    const startedAt =
      typeof input.startedAt === "number" &&
      Number.isSafeInteger(input.startedAt) &&
      input.startedAt >= 0
        ? input.startedAt
        : Date.now();
    const label =
      sanitizeSingleLineText(input.label, MAX_EXTERNAL_TEXT_LEN) || safeId;

    const record: ExternalRunRecord = {
      id: safeId,
      sessionId: this.sessionId,
      source: this.source,
      label,
      state: input.state ?? "queued",
      startedAt,
    };

    const currentAction = input.currentAction
      ? sanitizeSingleLineText(input.currentAction, MAX_EXTERNAL_TEXT_LEN)
      : "";
    if (currentAction) record.currentAction = currentAction;

    const preview = input.preview
      ? sanitizeSingleLineText(input.preview, MAX_EXTERNAL_PREVIEW_LEN)
      : "";
    if (preview) record.preview = preview;

    const reportPath = input.reportPath
      ? sanitizeSingleLineText(input.reportPath, MAX_EXTERNAL_PATH_LEN)
      : "";
    if (reportPath) record.reportPath = reportPath;

    const transcriptPath = input.transcriptPath
      ? sanitizeSingleLineText(input.transcriptPath, MAX_EXTERNAL_PATH_LEN)
      : "";
    if (transcriptPath) record.transcriptPath = transcriptPath;

    reg.runs.set(runKey, record);
    this.ownedIds.add(safeId);
  }

  update(
    id: string,
    patch: {
      label?: string;
      state?: ExternalRunState;
      updatedAt?: number;
      endedAt?: number;
      currentAction?: string;
      preview?: string;
      reportPath?: string;
      transcriptPath?: string;
    },
  ): void {
    const reg = getExternalRunsRegistry();
    if (!reg || !this.sessionId) return;

    const safeId = sanitizeIdentity(id, MAX_EXTERNAL_ID_LEN);
    if (!safeId) return;

    const runKey = `${this.sessionId}\0${safeId}`;
    const existing = reg.runs.get(runKey);
    if (!existing) return;

    const next: ExternalRunRecord = { ...existing };

    if (patch.label !== undefined) {
      const label = sanitizeSingleLineText(patch.label, MAX_EXTERNAL_TEXT_LEN);
      if (label) next.label = label;
    }
    if (patch.state !== undefined) {
      next.state = patch.state;
    }
    const updatedAt =
      typeof patch.updatedAt === "number" &&
      Number.isSafeInteger(patch.updatedAt) &&
      patch.updatedAt >= 0
        ? patch.updatedAt
        : Date.now();
    next.updatedAt = updatedAt;

    if (
      patch.endedAt !== undefined &&
      Number.isSafeInteger(patch.endedAt) &&
      patch.endedAt >= 0
    ) {
      next.endedAt = patch.endedAt;
    }

    if (patch.currentAction !== undefined) {
      const action = sanitizeSingleLineText(
        patch.currentAction,
        MAX_EXTERNAL_TEXT_LEN,
      );
      if (action) {
        next.currentAction = action;
      } else {
        delete next.currentAction;
      }
    }

    if (patch.preview !== undefined) {
      const preview = sanitizeSingleLineText(
        patch.preview,
        MAX_EXTERNAL_PREVIEW_LEN,
      );
      if (preview) {
        next.preview = preview;
      } else {
        delete next.preview;
      }
    }

    if (patch.reportPath !== undefined) {
      const p = sanitizeSingleLineText(patch.reportPath, MAX_EXTERNAL_PATH_LEN);
      if (p) next.reportPath = p;
    }

    if (patch.transcriptPath !== undefined) {
      const p = sanitizeSingleLineText(
        patch.transcriptPath,
        MAX_EXTERNAL_PATH_LEN,
      );
      if (p) next.transcriptPath = p;
    }

    reg.runs.set(runKey, next);
  }

  unregister(id: string): boolean {
    const reg = getExternalRunsRegistry();
    if (!reg || !this.sessionId) return false;
    const safeId = sanitizeIdentity(id, MAX_EXTERNAL_ID_LEN);
    if (!safeId) return false;
    this.ownedIds.delete(safeId);
    return reg.runs.delete(`${this.sessionId}\0${safeId}`);
  }

  dispose(): void {
    for (const id of [...this.ownedIds]) {
      this.unregister(id);
    }
  }
}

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
  thinking?: DelegationThinkingLevel;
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
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    turns?: number;
  };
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
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: number;
    turns?: number;
    toolCalls?: number;
    durationMs?: number;
  };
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

  if (
    typeof req.thinking === "string" &&
    VALID_THINKING_LEVELS.has(req.thinking as DelegationThinkingLevel)
  ) {
    payload.thinking = req.thinking as DelegationThinkingLevel;
  }

  if (
    opts?.timeoutMs !== undefined &&
    Number.isInteger(opts.timeoutMs) &&
    opts.timeoutMs >= 1 &&
    opts.timeoutMs <= 2_147_483_647
  ) {
    payload.timeoutMs = opts.timeoutMs;
  }

  if (req.toolBudget !== undefined) {
    const hard = Math.max(0, Math.floor(req.toolBudget.hard));
    const budget: NonNullable<SubagentDelegationRequest["toolBudget"]> = {
      hard,
    };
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
    payload.toolBudget = budget;
  }

  return payload;
}

function mapResponseUsage(
  raw: DelegationResponseEvent["usage"],
): RunUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage: RunUsage = {
    inputTokens:
      typeof raw.input === "number" && Number.isFinite(raw.input)
        ? raw.input
        : 0,
    outputTokens:
      typeof raw.output === "number" && Number.isFinite(raw.output)
        ? raw.output
        : 0,
    costUsd:
      typeof raw.cost === "number" && Number.isFinite(raw.cost) ? raw.cost : 0,
  };
  if (typeof raw.cacheRead === "number" && Number.isFinite(raw.cacheRead)) {
    usage.cacheReadTokens = raw.cacheRead;
  }
  if (typeof raw.cacheWrite === "number" && Number.isFinite(raw.cacheWrite)) {
    usage.cacheWriteTokens = raw.cacheWrite;
  }
  if (typeof raw.turns === "number" && Number.isFinite(raw.turns)) {
    usage.turns = raw.turns;
  }
  return usage;
}

function mapUpdateUsage(
  raw: DelegationUpdateEvent["usage"],
): RunUsage | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const usage: RunUsage = {
    inputTokens:
      typeof raw.input === "number" && Number.isFinite(raw.input)
        ? raw.input
        : 0,
    outputTokens:
      typeof raw.output === "number" && Number.isFinite(raw.output)
        ? raw.output
        : 0,
    costUsd: 0,
  };
  if (typeof raw.cacheRead === "number" && Number.isFinite(raw.cacheRead)) {
    usage.cacheReadTokens = raw.cacheRead;
  }
  if (typeof raw.cacheWrite === "number" && Number.isFinite(raw.cacheWrite)) {
    usage.cacheWriteTokens = raw.cacheWrite;
  }
  if (typeof raw.turns === "number" && Number.isFinite(raw.turns)) {
    usage.turns = raw.turns;
  }
  return usage;
}

function formatDelegationFailure(
  status: string,
  error: string | undefined,
): string {
  const trimmed = typeof error === "string" ? error.trim() : "";
  if (!trimmed) return status;
  if (trimmed.toLowerCase().includes(status.toLowerCase())) {
    return trimmed;
  }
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
      this.rpcClient.onEvent((event) => this.dispatch(event)),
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

  async isAvailable(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.availabilityCheck) {
      return Boolean(await this.availabilityCheck());
    }
    return true;
  }

  async spawn(req: SpawnRequest): Promise<{ runId: string }> {
    if (this.disposed) {
      throw new Error("PiSubagentsAdapter has been disposed");
    }

    if (this.shouldUseRpcDetached(req)) {
      // Native pi-subagents async runs already render in FleetView; do not
      // double-register them via FleetRunsPublisher (external-runs).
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

    // Register BEFORE emitting so synchronous error responses (e.g.
    // unavailable_context / invalid_request / duplicate_node) correlate cleanly.
    this.runsByRequestId.set(req.requestId, entry);
    this.fleetPublisher?.register(entry.runId, {
      label: entry.label,
      state: "queued",
      currentAction: `Queued ${req.agent}`,
    });

    this.pi.events.emit(SUBAGENT_DELEGATION_REQUEST_EVENT, payload);

    return { runId: entry.runId };
  }

  async status(runIdOrAlias: string): Promise<RunnerStatusSnapshot> {
    const entry = this.resolveEntry(runIdOrAlias);
    if (entry) {
      const snapshot: RunnerStatusSnapshot = {
        runId: entry.runId,
        state: entry.state,
      };
      if (entry.usage) {
        snapshot.usage = { ...entry.usage };
      }
      return snapshot;
    }

    if (
      this.defaultWorkerExecutionMode === "rpc_detached" ||
      this.rpcClient.isReady() ||
      this.rpcClient.hasRun(runIdOrAlias) ||
      runIdOrAlias.startsWith("rpc-spawn-")
    ) {
      return this.rpcClient.status(runIdOrAlias);
    }

    return { runId: runIdOrAlias, state: "unknown" };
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
    if (
      this.rpcClient.hasRun(runId) ||
      this.rpcClient.isReady() ||
      this.defaultWorkerExecutionMode === "rpc_detached"
    ) {
      await this.rpcClient.steer(runId, message);
      return;
    }
    throw new Error(
      "PiSubagentsAdapter (delegation mode) does not support live steer; use stop() and retry",
    );
  }

  async stop(runId: string): Promise<void> {
    const entry = this.resolveEntry(runId);
    if (entry) {
      if (entry.terminal) {
        return;
      }

      // Strictly emit the exact 3 keys of SubagentDelegationCancel.
      this.pi.events.emit(SUBAGENT_DELEGATION_CANCEL_EVENT, {
        requestId: entry.requestId,
        ownerRunId: entry.ownerRunId,
        nodeId: entry.nodeId,
      });
      return;
    }

    if (
      this.rpcClient.hasRun(runId) ||
      this.rpcClient.isReady() ||
      this.defaultWorkerExecutionMode === "rpc_detached"
    ) {
      await this.rpcClient.stop(runId);
    }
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
    if (req.agent !== "troop-worker") {
      // RFC-0001: troop-scout and troop-verifier always stay on zero-wake delegation.
      return false;
    }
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

    if (runIdOrAlias.startsWith("rpc-spawn-")) {
      const stripped = runIdOrAlias.slice("rpc-spawn-".length);
      return this.runsByRequestId.get(stripped);
    }
    return undefined;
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

    this.dispatch({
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
    const usage = mapUpdateUsage(ev.usage);
    if (usage) {
      entry.usage = usage;
    }

    const actionText = ev.currentTool
      ? ev.currentToolArgs
        ? `${ev.currentTool} ${ev.currentToolArgs}`
        : ev.currentTool
      : undefined;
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
    if (output !== undefined) {
      runnerEvent.output = output;
    }
    if (usage !== undefined) {
      runnerEvent.usage = usage;
    }
    this.dispatch(runnerEvent);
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
    const usage = mapResponseUsage(ev.usage);
    if (usage) {
      entry.usage = usage;
    }

    const status = typeof ev.status === "string" ? ev.status : "failed";
    const now = Date.now();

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
      endedAt: now,
      currentAction: error ? `Ended (${status})` : "Completed",
      preview: output ?? error,
    });

    const runnerEvent: RunnerEvent = {
      type: eventType,
      runId: entry.runId,
      requestId: entry.requestId,
      nodeId: entry.nodeId,
    };
    if (output !== undefined) {
      runnerEvent.output = output;
    }
    if (structuredOutput !== undefined) {
      runnerEvent.structuredOutput = structuredOutput;
    }
    if (error !== undefined) {
      runnerEvent.error = error;
    }
    if (usage !== undefined) {
      runnerEvent.usage = usage;
    }
    this.dispatch(runnerEvent);
  }

  private dispatch(event: RunnerEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}
