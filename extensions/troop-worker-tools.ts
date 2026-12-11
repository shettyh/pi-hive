import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  getRunBridge,
  readWorkerBinding,
  type BridgeHandler,
} from "../src/bridge.ts";
import type { BlackboardEntryKind, TroopExtensionBinding } from "../src/types.ts";

const BLACKBOARD_KINDS = [
  "discovery",
  "decision",
  "warning",
  "interface_note",
  "contract_blocker",
] as const;

export default function troopWorkerTools(pi: ExtensionAPI): void {
  // Strictly per-session closure state (never module-level globals) so
  // concurrent in-process delegation workers never collide.
  let binding: Readonly<TroopExtensionBinding> | undefined;
  let bindingError: string | undefined;

  pi.on("session_start", (_event, ctx: ExtensionContext) => {
    binding = undefined;
    bindingError = undefined;
    try {
      binding = readWorkerBinding(ctx.cwd);
    } catch (err) {
      bindingError = err instanceof Error ? err.message : String(err);
    }
  });

  pi.on("session_shutdown", () => {
    // Release per-session references only; NEVER call process.exit() because
    // foreground delegation shares the parent process and detached runners
    // reuse one process across multiple child sessions.
    binding = undefined;
    bindingError = undefined;
  });

  function requireBridge(): {
    binding: Readonly<TroopExtensionBinding>;
    bridge: BridgeHandler;
  } {
    if (!binding) {
      throw new Error(
        bindingError ??
          "pi-troop worker binding was not initialized during session_start",
      );
    }
    if (binding.transport !== "in_process") {
      throw new Error(
        `Unsupported pi-troop worker bridge transport "${binding.transport}"`,
      );
    }
    const bridge = getRunBridge(binding.runId);
    if (!bridge) {
      throw new Error(
        `pi-troop controller bridge is unavailable for run "${binding.runId}"`,
      );
    }
    return { binding, bridge };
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
    async execute(_toolCallId, params) {
      const { binding: currentBinding, bridge } = requireBridge();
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
    async execute(_toolCallId, params) {
      const { binding: currentBinding, bridge } = requireBridge();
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
}
