import { MAX_SUBAGENT_TIMEOUT_MS } from "../config.ts";
import type {
  RunnerEvent,
  RunnerStatusSnapshot,
  SpawnRequest,
} from "../types.ts";

export const RPC_SPAWN_TOOL_CALL_PREFIX = "rpc-spawn-";

export interface PiEventBus {
  emit(channel: string, data: unknown): void;
  on(channel: string, handler: (data: unknown) => void): () => void;
}

export interface PiLike {
  events: PiEventBus;
}

export function stripRpcSpawnPrefix(id: string): string | undefined {
  return id.startsWith(RPC_SPAWN_TOOL_CALL_PREFIX)
    ? id.slice(RPC_SPAWN_TOOL_CALL_PREFIX.length)
    : undefined;
}

export function isTerminalRunnerState(
  state: RunnerStatusSnapshot["state"],
): state is "completed" | "failed" | "stopped" {
  return state === "completed" || state === "failed" || state === "stopped";
}

export function isValidTimeoutMs(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_SUBAGENT_TIMEOUT_MS
  );
}

export function resolveEffectiveSubagentTimeoutMs(
  reqTimeoutMs?: number,
  defaultTimeoutMs?: number,
): number {
  if (isValidTimeoutMs(reqTimeoutMs)) {
    return reqTimeoutMs;
  }
  if (isValidTimeoutMs(defaultTimeoutMs)) {
    return defaultTimeoutMs;
  }
  return MAX_SUBAGENT_TIMEOUT_MS;
}

export function normalizeToolBudget(
  toolBudget: NonNullable<SpawnRequest["toolBudget"]>,
  minHard: 0 | 1,
): { hard: number; soft?: number; block?: string[] | "*" } {
  const rawHard = Number.isFinite(toolBudget.hard) ? toolBudget.hard : minHard;
  const hard = Math.max(minHard, Math.floor(rawHard));
  const budget: { hard: number; soft?: number; block?: string[] | "*" } = {
    hard,
  };
  if (toolBudget.soft !== undefined && Number.isFinite(toolBudget.soft)) {
    const soft = Math.floor(toolBudget.soft);
    if (soft >= 1 && soft <= hard) {
      budget.soft = soft;
    }
  }
  if (toolBudget.block !== undefined) {
    budget.block = Array.isArray(toolBudget.block)
      ? [...toolBudget.block]
      : toolBudget.block;
  }
  return budget;
}

export function dispatchRunnerEvent(
  listeners: ReadonlySet<(event: RunnerEvent) => void>,
  event: RunnerEvent,
): void {
  for (const listener of [...listeners]) {
    listener(event);
  }
}
