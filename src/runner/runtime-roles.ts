import { fileURLToPath } from "node:url";
import { MAX_SUBAGENT_TIMEOUT_MS } from "../config.ts";
import {
  TROOP_SCOUT_SYSTEM_PROMPT,
  TROOP_VERIFIER_SYSTEM_PROMPT,
  TROOP_WORKER_SYSTEM_PROMPT,
} from "../prompts/schemas.ts";
import type { TroopRole } from "../types.ts";
import type { PiLike } from "./common.ts";

export const RUNTIME_AGENT_REGISTER_EVENT =
  "pi-subagents:runtime-agent-register:v1";

export interface RuntimeAgentDefinition {
  description: string;
  systemPrompt: string;
  tools: readonly string[];
  subagentOnlyExtensions: readonly string[];
  allowNestedSubagents: boolean;
  acceptanceRole: "read-only" | "writer";
  defaultContext: "fresh" | "fork";
  defaultAcceptance: false;
  defaultTimeoutMs: number;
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

const BASE_ROLE_DEFAULTS = {
  allowNestedSubagents: false,
  defaultContext: "fresh" as const,
  defaultAcceptance: false as const,
  defaultTimeoutMs: MAX_SUBAGENT_TIMEOUT_MS,
  systemPromptMode: "replace" as const,
  inheritProjectContext: false,
  inheritGlobalContext: false,
  inheritSkills: false,
};

export function buildTroopRuntimeRoleDefinitions(
  options?: RegisterTroopRuntimeRolesOptions,
): Record<TroopRole, RuntimeAgentDefinition> {
  const workerToolsPath =
    options?.workerToolsExtensionPath ?? resolveTroopWorkerToolsPath();

  return {
    "troop-scout": {
      ...BASE_ROLE_DEFAULTS,
      description:
        "Read-only pi-troop codebase scout that drafts frozen contracts and task DAGs",
      systemPrompt: TROOP_SCOUT_SYSTEM_PROMPT,
      tools: ["read", "grep", "find", "ls"],
      subagentOnlyExtensions: [],
      acceptanceRole: "read-only",
    },
    "troop-verifier": {
      ...BASE_ROLE_DEFAULTS,
      description:
        "Fresh-context read-only pi-troop adversarial code verifier on the merge lane",
      systemPrompt: TROOP_VERIFIER_SYSTEM_PROMPT,
      tools: ["read", "grep", "find", "ls"],
      subagentOnlyExtensions: [],
      acceptanceRole: "read-only",
    },
    "troop-worker": {
      ...BASE_ROLE_DEFAULTS,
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
      acceptanceRole: "writer",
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
      return { ok: false, dispose: disposeAll, error: req.result.error };
    }

    disposers.push(req.result.registration.dispose);
  }

  return { ok: true, dispose: disposeAll };
}
