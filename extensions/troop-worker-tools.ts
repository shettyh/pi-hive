import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  MAX_BRIDGE_PROPOSAL_TEXT_LENGTH,
  getRunBridge,
  readWorkerBinding,
  readWorkerBindingFromEnv,
  validateBridgeProposeTaskParams,
  type BridgeHandler,
} from "../src/bridge.ts";
import { UnixSocketBridgeClient } from "../src/ipc-bridge.ts";
import type { BlackboardEntryKind, TroopExtensionBinding } from "../src/types.ts";

const BLACKBOARD_KINDS = [
  "discovery",
  "decision",
  "warning",
  "interface_note",
  "contract_blocker",
] as const;

function combineSignals(
  sessionSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (sessionSignal && callSignal) {
    return AbortSignal.any([sessionSignal, callSignal]);
  }
  return callSignal ?? sessionSignal;
}

export default function troopWorkerTools(pi: ExtensionAPI): void {
  // Strictly per-session closure state (never module-level globals) so
  // concurrent in-process delegation workers never collide.
  let binding: Readonly<TroopExtensionBinding> | undefined;
  let bindingError: string | undefined;
  let sessionAbort: AbortController | undefined;
  const ipcClient = new UnixSocketBridgeClient();

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    sessionAbort?.abort();
    binding = undefined;
    bindingError = undefined;
    sessionAbort = new AbortController();

    let fileError: string | undefined;
    try {
      binding = readWorkerBinding(ctx.cwd);
      return;
    } catch (err) {
      fileError = err instanceof Error ? err.message : String(err);
    }

    try {
      binding = readWorkerBindingFromEnv(process.env);
    } catch (envErr) {
      const envMsg = envErr instanceof Error ? envErr.message : String(envErr);
      bindingError = `${fileError}; env fallback failed: ${envMsg}`;
    }
  });

  pi.on("session_shutdown", () => {
    // Abort any in-flight IPC requests and release per-session references only;
    // NEVER call process.exit() because foreground delegation shares the parent
    // process and detached runners reuse one process across multiple child sessions.
    sessionAbort?.abort();
    sessionAbort = undefined;
    binding = undefined;
    bindingError = undefined;
  });

  function requireBridge(callSignal?: AbortSignal): {
    binding: Readonly<TroopExtensionBinding>;
    bridge: BridgeHandler;
  } {
    if (!binding) {
      throw new Error(
        bindingError ??
          "pi-troop worker binding was not initialized during session_start",
      );
    }
    if (binding.transport === "in_process") {
      const bridge = getRunBridge(binding.runId);
      if (!bridge) {
        throw new Error(
          `pi-troop controller bridge is unavailable for run "${binding.runId}"`,
        );
      }
      return { binding, bridge };
    }
    if (binding.transport === "unix_socket") {
      if (
        typeof binding.socketPath !== "string" ||
        binding.socketPath.trim().length === 0
      ) {
        throw new Error(
          `pi-troop worker binding for run "${binding.runId}" is missing socketPath for unix_socket transport`,
        );
      }
      const signal = combineSignals(sessionAbort?.signal, callSignal);
      const bridge = ipcClient.createBridgeHandler(binding.socketPath, {
        signal,
      });
      return { binding, bridge };
    }
    throw new Error(
      `Unsupported pi-troop worker bridge transport "${String(binding.transport)}"`,
    );
  }

  pi.registerTool({
    name: "troop_blackboard_read",
    label: "Troop Blackboard Read",
    description:
      "Read shared swarm blackboard entries and current contractVersion. Always excludes discarded entries; by default returns committed entries plus this attempt's own provisional entries.",
    promptSnippet:
      "Read committed swarm blackboard notes and contractVersion from the controller.",
    parameters: Type.Object({
      sinceId: Type.Optional(
        Type.String({
          description: "Optional entry ID to read only newer entries.",
        }),
      ),
      kind: Type.Optional(
        Type.Enum([...BLACKBOARD_KINDS], {
          description: "Optional filter by blackboard entry kind.",
        }),
      ),
      includeProvisional: Type.Optional(
        Type.Boolean({
          description:
            "If true, also include active sibling provisional entries (labeled status: provisional).",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const { binding: currentBinding, bridge } = requireBridge(signal);
      const result = await bridge.readBlackboard(currentBinding.token, {
        sinceId: params.sinceId,
        kind: params.kind as BlackboardEntryKind | undefined,
        includeProvisional: params.includeProvisional,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "troop_blackboard_post",
    label: "Troop Blackboard Post",
    description:
      "Post a provisional discovery, decision, warning, interface_note, or contract_blocker to the swarm blackboard. Entries commit automatically when your task integrates.",
    promptSnippet:
      "Post a concise discovery, decision, warning, interface_note, or contract_blocker to the swarm blackboard.",
    parameters: Type.Object({
      kind: Type.Enum([...BLACKBOARD_KINDS], {
        description:
          "Entry kind. Use contract_blocker only if frozen contracts.md prevents valid completion.",
      }),
      summary: Type.String({
        minLength: 1,
        maxLength: 2048,
        description: "Concise summary (<= 2048 chars).",
      }),
      paths: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description:
            "Optional repo-root-relative file paths relevant to this blackboard entry.",
        }),
      ),
    }),
    async execute(_toolCallId, params, signal) {
      const { binding: currentBinding, bridge } = requireBridge(signal);
      const result = await bridge.postBlackboard(currentBinding.token, {
        kind: params.kind as BlackboardEntryKind,
        summary: params.summary,
        paths: params.paths,
      });
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });

  pi.registerTool({
    name: "troop_propose_task",
    label: "Troop Propose Task",
    description:
      "Propose a follow-up or prerequisite task for work discovered outside your ownedPaths (max 4 per attempt). Proposed tasks inherit frozen run-level verification policy and must not specify verifyCommands, skipPerMergeVerify, or skipVerifier.",
    promptSnippet:
      "Propose a follow-up or blocking task for out-of-scope work without modifying files outside your ownedPaths.",
    parameters: Type.Object(
      {
        title: Type.String({
          minLength: 1,
          maxLength: MAX_BRIDGE_PROPOSAL_TEXT_LENGTH,
          description: "Concise title for the proposed task.",
        }),
        description: Type.String({
          minLength: 1,
          maxLength: MAX_BRIDGE_PROPOSAL_TEXT_LENGTH,
          description: "Detailed description of the work required.",
        }),
        ownedPaths: Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          description:
            "Repo-root-relative file paths or globs owned by the proposed task.",
        }),
        dependsOn: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            description:
              "Existing task IDs that must integrate before this proposed task runs.",
          }),
        ),
        blocks: Type.Optional(
          Type.Array(Type.String({ minLength: 1 }), {
            description:
              "Optional existing pending/unleased task IDs that should wait for this proposed task.",
          }),
        ),
        acceptanceCriteria: Type.Array(Type.String({ minLength: 1 }), {
          minItems: 1,
          description:
            "Concrete acceptance criteria the proposed task must satisfy.",
        }),
        rationale: Type.String({
          minLength: 1,
          maxLength: MAX_BRIDGE_PROPOSAL_TEXT_LENGTH,
          description:
            "Why this task is needed and cannot be completed within the current task's ownedPaths.",
        }),
      },
      { additionalProperties: false },
    ),
    async execute(_toolCallId, params, signal) {
      const validated = validateBridgeProposeTaskParams(params);
      const { binding: currentBinding, bridge } = requireBridge(signal);
      if (typeof bridge.proposeTask !== "function") {
        throw new Error(
          `pi-troop controller bridge does not support troop_propose_task for run "${currentBinding.runId}"`,
        );
      }
      const result = await bridge.proposeTask(currentBinding.token, validated);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        details: result,
      };
    },
  });
}
