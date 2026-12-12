import {
  registerRunBridge,
  unregisterRunBridge,
  validateBridgeProposeTaskParams,
  writeWorkerBinding,
  type BridgeBlackboardPostParams,
  type BridgeBlackboardReadParams,
  type BridgeHandler,
  type BridgeProposeTaskParams,
} from "../bridge.ts";
import {
  UnixSocketBridgeServer,
  resolveBridgeSocketPath,
} from "../ipc-bridge.ts";
import type { TroopStore } from "../store.ts";
import type {
  BlackboardEntry,
  SwarmRun,
  TroopExtensionBinding,
} from "../types.ts";
import type { WorktreeManager } from "../worktree.ts";
import type { AuditEventPayload } from "./types.ts";

const MAX_BLOCKER_ALERT_SUMMARY_CHARS = 240;

export function truncateAtWordBoundary(
  raw: string,
  maxChars: number = MAX_BLOCKER_ALERT_SUMMARY_CHARS,
): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  if (maxChars <= 1) return "…";
  const slice = collapsed.slice(0, maxChars - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cutoff =
    lastSpace >= Math.floor(maxChars * 0.5) ? lastSpace : slice.length;
  return `${slice.slice(0, cutoff).trimEnd()}…`;
}

export interface WorkerBridgeHostDeps {
  runId: string;
  repoRoot: string;
  store: TroopStore;
  worktree: WorktreeManager;
  requireRun: () => SwarmRun;
  touchTaskActivity: (taskId: string) => void;
  appendAudit: (payload: AuditEventPayload) => void;
  emitStateChange: () => void;
  emitAlert: (message: string, level: "info" | "warning" | "error") => void;
  onContractBlockerPosted: () => void;
}

/**
 * Manages the controller's in-process bridge registration, Unix domain socket
 * IPC server (`rpc_detached` mode), and per-attempt worker binding files.
 */
export class WorkerBridgeHost {
  private readonly deps: WorkerBridgeHostDeps;
  private ipcServer: UnixSocketBridgeServer | null = null;
  private socketPath: string | null = null;

  constructor(deps: WorkerBridgeHostDeps) {
    this.deps = deps;
  }

  getSocketPath(): string | undefined {
    return this.socketPath ?? undefined;
  }

  async install(): Promise<void> {
    const { store, runId, repoRoot } = this.deps;

    const requireToken = (token: string, toolName: string) => {
      const validated = store.validateAttemptToken(token);
      if (!validated) {
        throw new Error(`Invalid or inactive worker token for ${toolName}`);
      }
      this.deps.touchTaskActivity(validated.taskId);
      return validated;
    };

    const handler: BridgeHandler = {
      readBlackboard: (token: string, params: BridgeBlackboardReadParams) => {
        const validated = requireToken(token, "troop_blackboard_read");
        const run = this.deps.requireRun();
        const entries = store.readBlackboard({
          sinceId: params.sinceId,
          kind: params.kind,
          includeProvisional: params.includeProvisional,
          callerTaskId: validated.taskId,
          callerAttempt: validated.attempt,
        });
        return { contractVersion: run.contractVersion, entries };
      },
      postBlackboard: (token: string, params: BridgeBlackboardPostParams) => {
        const validated = requireToken(token, "troop_blackboard_post");
        const entry: BlackboardEntry = store.postBlackboardEntry({
          taskId: validated.taskId,
          attempt: validated.attempt,
          kind: params.kind,
          summary: params.summary,
          paths: params.paths,
        });
        this.deps.appendAudit({
          type: "blackboard_posted",
          entryId: entry.id,
          taskId: entry.taskId,
          attempt: entry.attempt,
          kind: entry.kind,
          status: entry.status,
        });
        if (params.kind === "contract_blocker") {
          this.deps.onContractBlockerPosted();
          const summaryPreview = truncateAtWordBoundary(params.summary);
          this.deps.emitAlert(
            `Task "${validated.taskId}" posted contract_blocker: ${summaryPreview} (use /troop inspect ${validated.taskId} for full details)`,
            "warning",
          );
        }
        this.deps.emitStateChange();
        return { entry };
      },
      proposeTask: (token: string, params: BridgeProposeTaskParams) => {
        const validated = requireToken(token, "troop_propose_task");
        const clean = validateBridgeProposeTaskParams(params);
        const proposal = store.createProposal({
          proposedByTaskId: validated.taskId,
          proposedByAttempt: validated.attempt,
          title: clean.title,
          description: clean.description,
          dependsOn: clean.dependsOn,
          blocks: clean.blocks,
          ownedPaths: clean.ownedPaths,
          acceptanceCriteria: clean.acceptanceCriteria,
          rationale: clean.rationale,
        });
        this.deps.appendAudit({
          type: "proposal_created",
          proposalId: proposal.id,
          proposedByTaskId: proposal.proposedByTaskId,
          proposedByAttempt: proposal.proposedByAttempt,
          title: proposal.title,
          blocks: proposal.blocks,
        });
        this.deps.emitStateChange();
        return { proposal };
      },
    };

    registerRunBridge(runId, handler);

    const run = this.deps.requireRun();
    if (run.config.workerExecutionMode === "rpc_detached") {
      if (!this.ipcServer || !this.ipcServer.listening) {
        const socketPath = resolveBridgeSocketPath(repoRoot, runId);
        const server = new UnixSocketBridgeServer({ socketPath, handler });
        await server.start();
        this.ipcServer = server;
        this.socketPath = socketPath;
      }
    }
  }

  async uninstall(): Promise<void> {
    unregisterRunBridge(this.deps.runId);
    const server = this.ipcServer;
    this.ipcServer = null;
    this.socketPath = null;
    if (server) {
      try {
        await server.close();
      } catch {
        // Ignore cleanup errors on shutdown/terminal transitions.
      }
    }
  }

  async issueWorkerBinding(
    taskId: string,
    attemptNum: number,
    wtPath: string,
    isRpcDetached: boolean,
  ): Promise<TroopExtensionBinding> {
    if (isRpcDetached && !this.socketPath) {
      await this.install();
    }
    const token = this.deps.store.issueAttemptToken(taskId, attemptNum);
    const bindingPath = await this.deps.worktree.getWorktreeBindingPath(wtPath);
    const binding: TroopExtensionBinding = isRpcDetached
      ? {
          runId: this.deps.runId,
          taskId,
          attempt: attemptNum,
          token,
          transport: "unix_socket",
          socketPath: this.socketPath!,
        }
      : {
          runId: this.deps.runId,
          taskId,
          attempt: attemptNum,
          token,
          transport: "in_process",
        };
    writeWorkerBinding(bindingPath, binding);
    return binding;
  }
}
