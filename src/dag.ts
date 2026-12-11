import { DEFAULT_PROTECTED_PATHS, assertValidId } from "./config.ts";
import {
  ownedPathSetsOverlap,
  validateOwnedPaths,
  type PathMatchOptions,
} from "./paths.ts";
import type {
  AttemptOutcome,
  NonSpliceableBlockTarget,
  RunConfig,
  TaskNode,
  TaskStatus,
} from "./types.ts";

export interface DagTaskInput {
  id: string;
  dependsOn: readonly string[];
  ownedPaths: readonly string[];
}

export interface DagValidationResult {
  valid: boolean;
  errors: string[];
  depths: Map<string, number>;
  topologicalOrder: string[];
}

export interface TaskStateTransition {
  taskId: string;
  from: TaskStatus;
  to: TaskStatus;
}

export interface DispatchOptions extends PathMatchOptions {
  depths?: ReadonlyMap<string, number>;
  heldTaskIds?: ReadonlySet<string>;
}

export interface BlocksTargetClassification {
  spliceable: string[];
  nonSpliceable: NonSpliceableBlockTarget[];
  missing: string[];
}

const FAILURE_OUTCOMES: ReadonlySet<AttemptOutcome> = new Set([
  "scope_violation",
  "rebase_conflict",
  "verify_cmd_failed",
  "verifier_rejected",
  "worker_error",
]);

const MUTABLE_RECOMPUTE_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "pending",
  "ready",
  "blocked",
]);

export function isFailureOutcome(outcome: AttemptOutcome): boolean {
  return FAILURE_OUTCOMES.has(outcome);
}

export function countFailedAttempts(
  task: Pick<TaskNode, "attempts" | "retryResetAttempt">,
): number {
  const resetAfter = task.retryResetAttempt ?? 0;
  let count = 0;
  for (const a of task.attempts) {
    if (a.attempt > resetAfter && FAILURE_OUTCOMES.has(a.outcome)) {
      count++;
    }
  }
  return count;
}

export function countInterruptedAttempts(
  task: Pick<TaskNode, "attempts" | "retryResetAttempt">,
): number {
  const resetAfter = task.retryResetAttempt ?? 0;
  let count = 0;
  for (const a of task.attempts) {
    if (a.attempt > resetAfter && a.outcome === "interrupted") {
      count++;
    }
  }
  return count;
}

export function isDependencySatisfied(
  dep: Pick<TaskNode, "status" | "unblockDependentsOnSkip">,
): boolean {
  return (
    dep.status === "integrated" ||
    (dep.status === "skipped" && dep.unblockDependentsOnSkip === true)
  );
}

export function isDependencyBlocking(
  dep: Pick<TaskNode, "status" | "unblockDependentsOnSkip">,
): boolean {
  return (
    dep.status === "failed" ||
    dep.status === "blocked" ||
    (dep.status === "skipped" && !dep.unblockDependentsOnSkip)
  );
}

export function computeTopologicalDepths(
  tasks: readonly { id: string; dependsOn: readonly string[] }[],
): { depths: Map<string, number>; topologicalOrder: string[]; cycleNodes: string[] } {
  const taskIds = new Set(tasks.map((t) => t.id));
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const uniqueDeps = new Map<string, string[]>();

  for (const task of tasks) {
    const deps: string[] = [];
    const seen = new Set<string>();
    for (const depId of task.dependsOn) {
      if (taskIds.has(depId) && !seen.has(depId)) {
        seen.add(depId);
        deps.push(depId);
        let list = dependents.get(depId);
        if (!list) {
          list = [];
          dependents.set(depId, list);
        }
        list.push(task.id);
      }
    }
    uniqueDeps.set(task.id, deps);
    inDegree.set(task.id, deps.length);
  }

  const depths = new Map<string, number>();
  const queue: string[] = [];
  for (const task of tasks) {
    if ((inDegree.get(task.id) ?? 0) === 0) {
      depths.set(task.id, 0);
      queue.push(task.id);
    }
  }

  const topologicalOrder: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const id = queue[head++];
    topologicalOrder.push(id);
    const currentDepth = depths.get(id) ?? 0;

    for (const childId of dependents.get(id) ?? []) {
      const prevDepth = depths.get(childId) ?? 0;
      if (currentDepth + 1 > prevDepth) {
        depths.set(childId, currentDepth + 1);
      }
      const remaining = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, remaining);
      if (remaining === 0) {
        queue.push(childId);
      }
    }
  }

  const processed = new Set(topologicalOrder);
  const cycleNodes: string[] = [];
  for (const task of tasks) {
    if (!processed.has(task.id)) {
      cycleNodes.push(task.id);
    }
  }

  return { depths, topologicalOrder, cycleNodes };
}

export function validateDag(
  tasks: readonly DagTaskInput[],
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
  opts?: PathMatchOptions,
): DagValidationResult {
  const errors: string[] = [];
  const seenIds = new Set<string>();

  for (const task of tasks) {
    try {
      assertValidId(task.id, "taskId");
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    if (seenIds.has(task.id)) {
      errors.push(`Duplicate task ID "${task.id}"`);
    } else {
      seenIds.add(task.id);
    }

    const pathRes = validateOwnedPaths(task.ownedPaths, protectedPaths, opts);
    if (!pathRes.valid) {
      for (const e of pathRes.errors) {
        errors.push(`Task "${task.id}": ${e}`);
      }
    }
  }

  for (const task of tasks) {
    for (const depId of task.dependsOn) {
      if (depId === task.id) {
        errors.push(`Task "${task.id}" cannot depend on itself`);
      } else if (!seenIds.has(depId)) {
        errors.push(`Task "${task.id}" depends on unknown task "${depId}"`);
      }
    }
  }

  const { depths, topologicalOrder, cycleNodes } =
    computeTopologicalDepths(tasks);
  if (cycleNodes.length > 0) {
    errors.push(`Dependency cycle detected involving: ${cycleNodes.join(", ")}`);
  }

  return {
    valid: errors.length === 0,
    errors,
    depths,
    topologicalOrder,
  };
}

export function recomputeTaskStates(
  tasks: readonly TaskNode[],
): TaskStateTransition[] {
  const taskMap = new Map<string, TaskNode>();
  const statusMap = new Map<string, TaskStatus>();

  for (const task of tasks) {
    taskMap.set(task.id, task);
    // Start all mutable nodes from "pending" so stale "blocked" states clear
    // cleanly when an upstream task is retried or unblocked.
    statusMap.set(
      task.id,
      MUTABLE_RECOMPUTE_STATUSES.has(task.status) ? "pending" : task.status,
    );
  }

  const maxIterations = tasks.length + 1;
  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;
    for (const task of tasks) {
      if (!MUTABLE_RECOMPUTE_STATUSES.has(task.status)) continue;

      let hasBlocking = false;
      let allSatisfied = true;

      for (const depId of task.dependsOn) {
        const dep = taskMap.get(depId);
        if (!dep) {
          allSatisfied = false;
          continue;
        }
        const depStatus = statusMap.get(depId) ?? dep.status;
        const depView = {
          status: depStatus,
          unblockDependentsOnSkip: dep.unblockDependentsOnSkip,
        };
        if (isDependencyBlocking(depView)) {
          hasBlocking = true;
          allSatisfied = false;
          break;
        }
        if (!isDependencySatisfied(depView)) {
          allSatisfied = false;
        }
      }

      const nextStatus: TaskStatus = hasBlocking
        ? "blocked"
        : allSatisfied
          ? "ready"
          : "pending";

      if (statusMap.get(task.id) !== nextStatus) {
        statusMap.set(task.id, nextStatus);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const transitions: TaskStateTransition[] = [];
  for (const task of tasks) {
    if (!MUTABLE_RECOMPUTE_STATUSES.has(task.status)) continue;
    const nextStatus = statusMap.get(task.id) ?? task.status;
    if (nextStatus !== task.status) {
      transitions.push({
        taskId: task.id,
        from: task.status,
        to: nextStatus,
      });
    }
  }
  return transitions;
}

export function isTaskSpliceable(
  task: Pick<TaskNode, "status" | "leaseHeld">,
): boolean {
  return (
    task.status === "pending" ||
    (task.status === "ready" && !task.leaseHeld)
  );
}

export function classifyBlocksTargets(
  blocks: readonly string[] | undefined,
  taskMap: ReadonlyMap<string, Pick<TaskNode, "id" | "status" | "leaseHeld">>,
): BlocksTargetClassification {
  const spliceable: string[] = [];
  const nonSpliceable: NonSpliceableBlockTarget[] = [];
  const missing: string[] = [];
  if (!blocks || blocks.length === 0) {
    return { spliceable, nonSpliceable, missing };
  }

  const seen = new Set<string>();
  for (const targetId of blocks) {
    if (seen.has(targetId)) continue;
    seen.add(targetId);
    const target = taskMap.get(targetId);
    if (!target) {
      missing.push(targetId);
    } else if (isTaskSpliceable(target)) {
      spliceable.push(targetId);
    } else {
      nonSpliceable.push({
        taskId: target.id,
        status: target.status,
        leaseHeld: target.leaseHeld,
      });
    }
  }
  return { spliceable, nonSpliceable, missing };
}

export function isMergeEligible(
  task: TaskNode,
  taskMap: ReadonlyMap<string, TaskNode>,
): boolean {
  if (task.status !== "queued_for_merge") return false;
  for (const depId of task.dependsOn) {
    const dep = taskMap.get(depId);
    if (!dep || !isDependencySatisfied(dep)) {
      return false;
    }
  }
  return true;
}

export function selectNextDispatchTasks(
  tasks: readonly TaskNode[],
  config: Pick<RunConfig, "maxConcurrency" | "maxQueuedForMerge">,
  opts?: DispatchOptions,
): TaskNode[] {
  const runningCount = tasks.filter((t) => t.status === "running").length;
  const slots = Math.max(0, config.maxConcurrency - runningCount);
  if (slots === 0) return [];

  const taskMap = new Map<string, TaskNode>();
  const orderIndex = new Map<string, number>();
  for (let i = 0; i < tasks.length; i++) {
    taskMap.set(tasks[i].id, tasks[i]);
    orderIndex.set(tasks[i].id, i);
  }

  const maxQueued = config.maxQueuedForMerge ?? config.maxConcurrency;
  let mergeEligibleQueued = 0;
  for (const task of tasks) {
    if (isMergeEligible(task, taskMap)) {
      mergeEligibleQueued++;
    }
  }
  if (mergeEligibleQueued >= maxQueued) {
    return [];
  }

  const depths = opts?.depths ?? computeTopologicalDepths(tasks).depths;
  const activeLeaseHolders = tasks.filter((t) => t.leaseHeld);

  const heldTaskIds = opts?.heldTaskIds;
  const retryingReady = tasks.filter(
    (t) => t.status === "ready" && t.leaseHeld,
  );
  const freshReady = tasks
    .filter(
      (t) =>
        t.status === "ready" &&
        !t.leaseHeld &&
        !(heldTaskIds && heldTaskIds.has(t.id)),
    )
    .sort((a, b) => {
      const da = depths.get(a.id) ?? 0;
      const db = depths.get(b.id) ?? 0;
      if (da !== db) return da - db;
      return (orderIndex.get(a.id) ?? 0) - (orderIndex.get(b.id) ?? 0);
    });

  const selected: TaskNode[] = [];
  const overlapsAny = (candidate: TaskNode, list: readonly TaskNode[]): boolean => {
    for (const other of list) {
      if (other.id === candidate.id) continue;
      if (ownedPathSetsOverlap(candidate.ownedPaths, other.ownedPaths, opts)) {
        return true;
      }
    }
    return false;
  };

  // 1. In-flight retries (leaseHeld === true) always dispatch ahead of fresh ready tasks.
  for (const cand of retryingReady) {
    if (selected.length >= slots) break;
    if (
      overlapsAny(cand, activeLeaseHolders) ||
      overlapsAny(cand, selected)
    ) {
      continue;
    }
    selected.push(cand);
  }

  // 2. Fresh ready tasks in (depth ASC, FIFO order) with anti-starvation reservation:
  //    any younger task overlapping an older blocked waiter yields to it.
  const waitingFresh: TaskNode[] = [];
  for (const cand of freshReady) {
    if (selected.length >= slots) break;
    if (
      overlapsAny(cand, activeLeaseHolders) ||
      overlapsAny(cand, selected) ||
      overlapsAny(cand, waitingFresh)
    ) {
      waitingFresh.push(cand);
      continue;
    }
    selected.push(cand);
  }

  return selected;
}

export function selectNextMergeTask(
  tasks: readonly TaskNode[],
): TaskNode | undefined {
  for (const task of tasks) {
    if (task.status === "verifying") {
      return undefined;
    }
  }
  const taskMap = new Map<string, TaskNode>(tasks.map((t) => [t.id, t]));
  for (const task of tasks) {
    if (isMergeEligible(task, taskMap)) {
      return task;
    }
  }
  return undefined;
}
