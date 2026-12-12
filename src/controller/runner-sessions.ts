import { isTerminalRunnerState } from "../runner/common.ts";
import type {
  RunnerAdapter,
  RunnerEvent,
  RunnerStatusSnapshot,
  SpawnRequest,
  TroopRole,
} from "../types.ts";
import type { ActiveWorkerMeta } from "./types.ts";

const DEFAULT_REATTACHED_WORKER_POLL_INTERVAL_MS = 2500;

interface PendingDelegationWaiter {
  requestId: string;
  runId?: string;
  role: TroopRole;
  taskId?: string;
  resolve: (event: RunnerEvent) => void;
}

interface ChildWatchdogEntry {
  requestId: string;
  role: TroopRole;
  taskId?: string;
  runnerRunId?: string;
  label: string;
  lastActivityAt: number;
  stallAlerted: boolean;
  timer?: NodeJS.Timeout;
}

interface ReattachedWorkerPollerEntry {
  requestId: string;
  runnerRunId: string;
  timer?: NodeJS.Timeout;
  cancelled: boolean;
}

export interface RunnerSessionTrackerDeps {
  runner: RunnerAdapter;
  pollIntervalMs?: number;
  isClosed: () => boolean;
  getStallConfig: () => { stallTimeoutMs: number; isRpcDetached: boolean };
  onWorkerTerminal: (event: RunnerEvent) => void;
  onStallDetected: (info: {
    role: TroopRole;
    taskId?: string;
    requestId: string;
    runnerRunId?: string;
    label: string;
    idleMs: number;
    isRpcDetached: boolean;
  }) => void;
}

/**
 * Tracks active worker sessions, one-shot scout/verifier delegations,
 * per-child stall watchdogs, and reattached detached-worker status pollers.
 */
export class RunnerSessionTracker {
  private readonly runner: RunnerAdapter;
  private readonly pollIntervalMs: number;
  private readonly isClosed: () => boolean;
  private readonly getStallConfig: () => {
    stallTimeoutMs: number;
    isRpcDetached: boolean;
  };
  private readonly onWorkerTerminal: (event: RunnerEvent) => void;
  private readonly onStallDetected: RunnerSessionTrackerDeps["onStallDetected"];

  private unsubscribeRunner?: () => void;

  private readonly pendingDelegations = new Map<
    string,
    PendingDelegationWaiter
  >();
  private readonly pendingDelegationByRunId = new Map<string, string>();
  private readonly activeWorkersByRequest = new Map<string, ActiveWorkerMeta>();
  private readonly activeWorkersByRunId = new Map<string, ActiveWorkerMeta>();
  private readonly watchdogsByRequest = new Map<string, ChildWatchdogEntry>();
  private readonly watchdogRequestByRunId = new Map<string, string>();
  private readonly reattachedPollersByRunId = new Map<
    string,
    ReattachedWorkerPollerEntry
  >();
  private readonly reattachedPollerRunIdByRequest = new Map<string, string>();

  constructor(deps: RunnerSessionTrackerDeps) {
    this.runner = deps.runner;
    const poll = deps.pollIntervalMs;
    this.pollIntervalMs =
      typeof poll === "number" && Number.isFinite(poll) && poll > 0
        ? poll
        : DEFAULT_REATTACHED_WORKER_POLL_INTERVAL_MS;
    this.isClosed = deps.isClosed;
    this.getStallConfig = deps.getStallConfig;
    this.onWorkerTerminal = deps.onWorkerTerminal;
    this.onStallDetected = deps.onStallDetected;

    this.unsubscribeRunner = this.runner.onEvent((event) => {
      this.handleRunnerEvent(event);
    });
  }

  // -------------------------------------------------------------------------
  // Worker Session Tracking
  // -------------------------------------------------------------------------

  registerWorker(meta: ActiveWorkerMeta, label: string): void {
    this.activeWorkersByRequest.set(meta.requestId, meta);
    if (meta.runnerRunId) {
      this.activeWorkersByRunId.set(meta.runnerRunId, meta);
    }
    this.armStallWatchdog({
      requestId: meta.requestId,
      role: "troop-worker",
      taskId: meta.taskId,
      runnerRunId: meta.runnerRunId,
      label,
    });
  }

  attachWorkerRunId(meta: ActiveWorkerMeta, runnerRunId: string): void {
    meta.runnerRunId = runnerRunId;
    this.activeWorkersByRunId.set(runnerRunId, meta);
    this.attachWatchdogRunId(meta.requestId, runnerRunId);
  }

  reattachWorker(
    meta: ActiveWorkerMeta,
    runnerRunId: string | undefined,
    label: string,
  ): void {
    this.registerWorker(meta, label);
    if (runnerRunId) {
      this.startReattachedWorkerPoller(meta, runnerRunId);
    }
  }

  unregisterWorker(requestId: string, runnerRunId?: string): void {
    this.clearStallWatchdog(requestId, runnerRunId);
    this.clearReattachedWorkerPoller(requestId, runnerRunId);
    const meta = this.activeWorkersByRequest.get(requestId);
    this.activeWorkersByRequest.delete(requestId);
    if (meta?.runnerRunId) {
      this.activeWorkersByRunId.delete(meta.runnerRunId);
    }
    if (runnerRunId) {
      this.activeWorkersByRunId.delete(runnerRunId);
    }
  }

  takeActiveWorkerForEvent(event: RunnerEvent): ActiveWorkerMeta | undefined {
    const meta =
      (event.requestId
        ? this.activeWorkersByRequest.get(event.requestId)
        : undefined) ?? this.activeWorkersByRunId.get(event.runId);
    if (!meta) return undefined;

    this.clearStallWatchdog(meta.requestId, meta.runnerRunId ?? event.runId);
    this.clearReattachedWorkerPoller(
      meta.requestId,
      meta.runnerRunId ?? event.runId,
    );
    this.activeWorkersByRequest.delete(meta.requestId);
    if (meta.runnerRunId) {
      this.activeWorkersByRunId.delete(meta.runnerRunId);
    }
    this.activeWorkersByRunId.delete(event.runId);
    return meta;
  }

  findActiveRunIdForTask(taskId: string): string | undefined {
    for (const meta of this.activeWorkersByRequest.values()) {
      if (meta.taskId === taskId && meta.runnerRunId) {
        return meta.runnerRunId;
      }
    }
    return undefined;
  }

  touchTaskActivity(taskId: string): void {
    for (const record of this.watchdogsByRequest.values()) {
      if (record.role === "troop-worker" && record.taskId === taskId) {
        this.touchStallWatchdog(record.requestId);
      }
    }
  }

  collectActiveRunIds(extraStoreRunIds: Iterable<string> = []): string[] {
    const runIds = new Set<string>();
    for (const meta of this.activeWorkersByRequest.values()) {
      if (meta.runnerRunId) runIds.add(meta.runnerRunId);
    }
    for (const waiter of this.pendingDelegations.values()) {
      if (waiter.runId) runIds.add(waiter.runId);
    }
    for (const id of extraStoreRunIds) {
      if (id) runIds.add(id);
    }
    return [...runIds];
  }

  async stopAll(extraStoreRunIds: Iterable<string> = []): Promise<void> {
    for (const rId of this.collectActiveRunIds(extraStoreRunIds)) {
      try {
        await this.runner.stop(rId);
      } catch {
        // Best-effort stop during abort/fail.
      }
    }
  }

  // -------------------------------------------------------------------------
  // One-Shot Delegations (Scout / Verifier)
  // -------------------------------------------------------------------------

  async runDelegation(req: SpawnRequest): Promise<RunnerEvent> {
    let resolveWaiter!: (event: RunnerEvent) => void;
    let settled = false;
    const waitPromise = new Promise<RunnerEvent>((resolve) => {
      resolveWaiter = (ev) => {
        if (settled) return;
        settled = true;
        resolve(ev);
      };
    });

    const taskIdFromNode =
      req.agent === "troop-verifier" ? req.nodeId.split(":")[0] : undefined;
    const waiter: PendingDelegationWaiter = {
      requestId: req.requestId,
      role: req.agent,
      taskId: taskIdFromNode,
      resolve: resolveWaiter,
    };
    this.pendingDelegations.set(req.requestId, waiter);
    this.armStallWatchdog({
      requestId: req.requestId,
      role: req.agent,
      taskId: taskIdFromNode,
      label: req.label ?? `${req.agent}:${req.nodeId}`,
    });

    try {
      const { runId } = await this.runner.spawn(req);
      waiter.runId = runId;
      if (!settled) {
        this.pendingDelegationByRunId.set(runId, req.requestId);
        this.attachWatchdogRunId(req.requestId, runId);
      }
      return await waitPromise;
    } catch (err) {
      this.clearStallWatchdog(req.requestId);
      this.pendingDelegations.delete(req.requestId);
      if (waiter.runId) {
        this.pendingDelegationByRunId.delete(waiter.runId);
      }
      return {
        type: "failed",
        runId: waiter.runId ?? "",
        requestId: req.requestId,
        nodeId: req.nodeId,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle & Teardown
  // -------------------------------------------------------------------------

  stopAllTimers(): void {
    for (const record of this.watchdogsByRequest.values()) {
      if (record.timer) {
        clearTimeout(record.timer);
        record.timer = undefined;
      }
    }
    this.watchdogsByRequest.clear();
    this.watchdogRequestByRunId.clear();

    for (const entry of this.reattachedPollersByRunId.values()) {
      entry.cancelled = true;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    }
    this.reattachedPollersByRunId.clear();
    this.reattachedPollerRunIdByRequest.clear();
  }

  shutdown(): void {
    this.stopAllTimers();
    this.unsubscribeRunner?.();
    this.unsubscribeRunner = undefined;

    for (const waiter of this.pendingDelegations.values()) {
      waiter.resolve({
        type: "stopped",
        runId: waiter.runId ?? "",
        requestId: waiter.requestId,
        error: "Controller shutdown",
      });
    }
    this.pendingDelegations.clear();
    this.pendingDelegationByRunId.clear();
  }

  // -------------------------------------------------------------------------
  // Runner Event Routing
  // -------------------------------------------------------------------------

  private handleRunnerEvent(event: RunnerEvent): void {
    if (this.isClosed()) return;

    const isTerminal =
      event.type === "completed" ||
      event.type === "failed" ||
      event.type === "stopped";
    if (!isTerminal) {
      this.touchStallWatchdog(event.requestId, event.runId);
      return;
    }

    // 1. Resolve one-shot delegation waiters (scout/verifier) outside any lock.
    const waiterReqId =
      (event.requestId && this.pendingDelegations.has(event.requestId)
        ? event.requestId
        : undefined) ?? this.pendingDelegationByRunId.get(event.runId);
    if (waiterReqId) {
      this.clearStallWatchdog(waiterReqId, event.runId);
      const waiter = this.pendingDelegations.get(waiterReqId);
      if (waiter) {
        this.pendingDelegations.delete(waiterReqId);
        if (waiter.runId) {
          this.pendingDelegationByRunId.delete(waiter.runId);
        }
        this.pendingDelegationByRunId.delete(event.runId);
        waiter.resolve(event);
      }
      return;
    }

    // 2. Clear watchdog & reattached poller immediately before dispatching worker completion.
    this.clearStallWatchdog(event.requestId, event.runId);
    this.clearReattachedWorkerPoller(event.requestId, event.runId);
    this.onWorkerTerminal(event);
  }

  private synthesizeTerminalEventFromStatus(
    record: { requestId: string; runnerRunId?: string },
    snap: RunnerStatusSnapshot,
  ): boolean {
    if (this.isClosed()) return false;
    const runId = record.runnerRunId ?? snap.runId;
    if (!runId || !this.activeWorkersByRunId.has(runId)) {
      return false;
    }

    let type: "completed" | "failed" | "stopped";
    let error: string | undefined;
    if (snap.state === "completed") {
      type = "completed";
    } else if (snap.state === "failed") {
      type = "failed";
      error = `Detached worker "${runId}" reported failed status`;
    } else if (snap.state === "stopped") {
      type = "stopped";
      error = `Detached worker "${runId}" reported stopped status`;
    } else if (snap.state === "unknown") {
      type = "failed";
      error = `Detached worker "${runId}" is no longer known to runner`;
    } else {
      return false;
    }

    this.handleRunnerEvent({
      type,
      runId,
      requestId: record.requestId,
      ...(snap.usage ? { usage: snap.usage } : {}),
      ...(error !== undefined ? { error } : {}),
    });
    return true;
  }

  // -------------------------------------------------------------------------
  // Reattached Detached-Worker Poller
  // -------------------------------------------------------------------------

  private startReattachedWorkerPoller(
    meta: ActiveWorkerMeta,
    runnerRunId: string,
  ): void {
    this.clearReattachedWorkerPoller(meta.requestId, runnerRunId);
    if (this.isClosed()) return;

    const entry: ReattachedWorkerPollerEntry = {
      requestId: meta.requestId,
      runnerRunId,
      cancelled: false,
    };
    this.reattachedPollersByRunId.set(runnerRunId, entry);
    this.reattachedPollerRunIdByRequest.set(meta.requestId, runnerRunId);
    this.scheduleReattachedWorkerPoll(entry);
  }

  private scheduleReattachedWorkerPoll(
    entry: ReattachedWorkerPollerEntry,
  ): void {
    if (this.isClosed() || entry.cancelled) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
    const timer = setTimeout(() => {
      entry.timer = undefined;
      void this.pollReattachedWorker(entry);
    }, this.pollIntervalMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private async pollReattachedWorker(
    entry: ReattachedWorkerPollerEntry,
  ): Promise<void> {
    if (
      this.isClosed() ||
      entry.cancelled ||
      !this.activeWorkersByRunId.has(entry.runnerRunId)
    ) {
      this.clearReattachedWorkerPoller(entry.requestId, entry.runnerRunId);
      return;
    }

    try {
      const snap = await this.runner.status(entry.runnerRunId);
      if (
        this.isClosed() ||
        entry.cancelled ||
        !this.activeWorkersByRunId.has(entry.runnerRunId)
      ) {
        this.clearReattachedWorkerPoller(entry.requestId, entry.runnerRunId);
        return;
      }

      if (isTerminalRunnerState(snap.state) || snap.state === "unknown") {
        this.clearReattachedWorkerPoller(entry.requestId, entry.runnerRunId);
        this.synthesizeTerminalEventFromStatus(
          { requestId: entry.requestId, runnerRunId: entry.runnerRunId },
          snap,
        );
        return;
      }

      if (
        (snap.state === "running" || snap.state === "queued") &&
        snap.lastActivityAt
      ) {
        this.refreshWatchdogActivityFromStatus(
          entry.requestId,
          entry.runnerRunId,
          snap.lastActivityAt,
        );
      }
    } catch {
      // Transient runner status failure; retry on next poll interval.
    }

    if (
      !this.isClosed() &&
      !entry.cancelled &&
      this.activeWorkersByRunId.has(entry.runnerRunId)
    ) {
      this.scheduleReattachedWorkerPoll(entry);
    } else {
      this.clearReattachedWorkerPoller(entry.requestId, entry.runnerRunId);
    }
  }

  private clearReattachedWorkerPoller(
    requestId?: string,
    runnerRunId?: string,
  ): void {
    const resolvedRunId =
      (runnerRunId && this.reattachedPollersByRunId.has(runnerRunId)
        ? runnerRunId
        : undefined) ??
      (requestId
        ? this.reattachedPollerRunIdByRequest.get(requestId)
        : undefined);
    if (!resolvedRunId) return;

    const entry = this.reattachedPollersByRunId.get(resolvedRunId);
    if (entry) {
      entry.cancelled = true;
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
      this.reattachedPollerRunIdByRequest.delete(entry.requestId);
    }
    this.reattachedPollersByRunId.delete(resolvedRunId);
    if (requestId) {
      this.reattachedPollerRunIdByRequest.delete(requestId);
    }
  }

  // -------------------------------------------------------------------------
  // Stall Watchdogs
  // -------------------------------------------------------------------------

  private armStallWatchdog(entry: {
    requestId: string;
    role: TroopRole;
    taskId?: string;
    runnerRunId?: string;
    label: string;
  }): void {
    this.clearStallWatchdog(entry.requestId);
    if (this.isClosed()) return;

    const record: ChildWatchdogEntry = {
      requestId: entry.requestId,
      role: entry.role,
      taskId: entry.taskId,
      runnerRunId: entry.runnerRunId,
      label: entry.label,
      lastActivityAt: Date.now(),
      stallAlerted: false,
    };
    this.watchdogsByRequest.set(entry.requestId, record);
    if (entry.runnerRunId) {
      this.watchdogRequestByRunId.set(entry.runnerRunId, entry.requestId);
    }
    this.scheduleStallTimer(record);
  }

  private scheduleStallTimer(record: ChildWatchdogEntry): void {
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    if (this.isClosed()) return;
    const { stallTimeoutMs } = this.getStallConfig();
    if (!Number.isFinite(stallTimeoutMs) || stallTimeoutMs <= 0) return;

    const timer = setTimeout(() => {
      void this.handleChildStall(record.requestId);
    }, stallTimeoutMs);
    timer.unref();
    record.timer = timer;
  }

  private attachWatchdogRunId(requestId: string, runnerRunId: string): void {
    const record = this.watchdogsByRequest.get(requestId);
    if (!record) return;
    record.runnerRunId = runnerRunId;
    this.watchdogRequestByRunId.set(runnerRunId, requestId);
  }

  private resolveWatchdogRequestId(
    requestId?: string,
    runnerRunId?: string,
  ): string | undefined {
    if (requestId && this.watchdogsByRequest.has(requestId)) return requestId;
    return runnerRunId ? this.watchdogRequestByRunId.get(runnerRunId) : undefined;
  }

  private touchStallWatchdog(requestId?: string, runnerRunId?: string): void {
    if (this.isClosed()) return;
    const reqId = this.resolveWatchdogRequestId(requestId, runnerRunId);
    if (!reqId) return;
    const record = this.watchdogsByRequest.get(reqId);
    if (!record) return;
    record.lastActivityAt = Date.now();
    record.stallAlerted = false;
    this.scheduleStallTimer(record);
  }

  private clearStallWatchdog(requestId?: string, runnerRunId?: string): void {
    const reqId = this.resolveWatchdogRequestId(requestId, runnerRunId);
    if (!reqId) return;
    const record = this.watchdogsByRequest.get(reqId);
    if (!record) return;
    if (record.timer) {
      clearTimeout(record.timer);
      record.timer = undefined;
    }
    if (record.runnerRunId) {
      this.watchdogRequestByRunId.delete(record.runnerRunId);
    }
    this.watchdogsByRequest.delete(reqId);
  }

  private refreshWatchdogActivityFromStatus(
    requestId: string,
    runnerRunId: string,
    lastActivityAtIso: string,
  ): boolean {
    if (this.isClosed()) return false;
    const reqId = this.resolveWatchdogRequestId(requestId, runnerRunId);
    if (!reqId) return false;
    const record = this.watchdogsByRequest.get(reqId);
    if (!record) return false;
    const parsedMs = Date.parse(lastActivityAtIso);
    if (Number.isFinite(parsedMs) && parsedMs > record.lastActivityAt) {
      record.lastActivityAt = parsedMs;
      record.stallAlerted = false;
      this.scheduleStallTimer(record);
      return true;
    }
    return false;
  }

  private async handleChildStall(requestId: string): Promise<void> {
    if (this.isClosed()) return;
    const record = this.watchdogsByRequest.get(requestId);
    if (!record || record.stallAlerted) return;

    const { isRpcDetached } = this.getStallConfig();

    if (record.role === "troop-worker" && record.runnerRunId && isRpcDetached) {
      try {
        const snap = await this.runner.status(record.runnerRunId);
        if (this.isClosed()) return;
        const liveRecord = this.watchdogsByRequest.get(requestId);
        if (!liveRecord || liveRecord.stallAlerted) return;
        if (isTerminalRunnerState(snap.state)) {
          this.synthesizeTerminalEventFromStatus(liveRecord, snap);
          return;
        }
        if (
          (snap.state === "running" || snap.state === "queued") &&
          snap.lastActivityAt &&
          this.refreshWatchdogActivityFromStatus(
            liveRecord.requestId,
            liveRecord.runnerRunId ?? record.runnerRunId,
            snap.lastActivityAt,
          )
        ) {
          return;
        }
      } catch {
        // Fall through to stall alert if status probe fails.
      }
    }

    const currentRecord = this.watchdogsByRequest.get(requestId);
    if (this.isClosed() || !currentRecord || currentRecord.stallAlerted) return;

    currentRecord.stallAlerted = true;
    currentRecord.timer = undefined;
    this.onStallDetected({
      role: currentRecord.role,
      taskId: currentRecord.taskId,
      requestId: currentRecord.requestId,
      runnerRunId: currentRecord.runnerRunId,
      label: currentRecord.label,
      idleMs: Math.max(0, Date.now() - currentRecord.lastActivityAt),
      isRpcDetached,
    });
  }
}
