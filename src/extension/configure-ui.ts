import type {
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  formatEffectiveConfig,
  formatUntrustedProjectCommandsDetails,
  type TroopCommand,
} from "../cli-format.ts";
import { formatToolBudget } from "../config.ts";
import type { RunConfig, ToolBudget } from "../types.ts";
import {
  CONFIG_FIELD_SPECS,
  VALID_THINKING_LEVELS,
  getPersistedConfigValue,
  loadEffectiveConfig,
  loadGlobalConfig,
  loadProjectConfig,
  mergeConfigOverrides,
  resolveGlobalConfigPath,
  resolveProjectConfigPath,
  saveGlobalConfig,
  saveProjectConfig,
  setPersistedConfigKey,
  trustProjectCommands,
  unsetPersistedConfigKey,
  validatePersistedConfig,
  type ConfigFieldSpec,
  type ConfigSection,
  type ConfigurableKey,
  type PersistedFieldKey,
  type PersistedTroopConfig,
  type UserConfigOptions,
} from "../user-config.ts";
import { formatError } from "./types.ts";

type ConfigScope = "global" | "project";

interface ScopedConfigAccess {
  load(scope: ConfigScope): PersistedTroopConfig;
  save(scope: ConfigScope, cfg: PersistedTroopConfig): string;
  path(scope: ConfigScope): string;
}

function createScopedConfigAccess(
  repoRoot: string | null,
  userConfigOpts?: UserConfigOptions,
): ScopedConfigAccess {
  const requireRepo = (): string => {
    if (!repoRoot) {
      throw new Error("Project config requires a Git repository");
    }
    return repoRoot;
  };
  return {
    load: (scope) =>
      scope === "project"
        ? loadProjectConfig(requireRepo())
        : loadGlobalConfig(userConfigOpts),
    save: (scope, cfg) =>
      scope === "project"
        ? saveProjectConfig(requireRepo(), cfg)
        : saveGlobalConfig(cfg, userConfigOpts),
    path: (scope) =>
      scope === "project" && repoRoot
        ? resolveProjectConfigPath(repoRoot)
        : resolveGlobalConfigPath(userConfigOpts),
  };
}

function getAvailableModelIds(ctx: ExtensionCommandContext): string[] {
  try {
    const registry = (
      ctx as unknown as {
        modelRegistry?: { getAvailable?: () => unknown };
      }
    ).modelRegistry;
    const avail = registry?.getAvailable?.();
    if (!Array.isArray(avail)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of avail) {
      let id: string | undefined;
      if (typeof item === "string") {
        id = item.trim();
      } else if (item && typeof item === "object") {
        const rec = item as { provider?: unknown; id?: unknown };
        if (typeof rec.id === "string" && rec.id.trim().length > 0) {
          id =
            typeof rec.provider === "string" && rec.provider.trim().length > 0
              ? `${rec.provider.trim()}/${rec.id.trim()}`
              : rec.id.trim();
        }
      }
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function formatScopeValueSummary(
  cfg: PersistedTroopConfig,
  key: ConfigurableKey,
): string {
  const val = getPersistedConfigValue(cfg, key);
  if (val === undefined) return "unset";
  if (val === null) return "unlimited";
  if (Array.isArray(val)) {
    return val.length > 0 ? val.join(", ") : "(empty)";
  }
  if (
    (key === "scoutToolBudget" || key === "verifierToolBudget") &&
    typeof val === "object" &&
    "hard" in val
  ) {
    return formatToolBudget(val as ToolBudget);
  }
  return String(val);
}

const FIELD_HINTS: Record<PersistedFieldKey, string> = {
  workerExecutionMode: "worker execution backend",
  proposalPolicy: "worker task proposal admission policy",
  maxConcurrency: "positive integer max parallel workers",
  maxBudgetUsd: "positive USD cap, or none/unlimited",
  scoutToolBudget:
    "scout read/search tool call cap: <soft>/<hard>, <hard>, or none/unlimited",
  verifierToolBudget:
    "verifier read/search tool call cap: <soft>/<hard>, <hard>, or none/unlimited",
  maxTotalSpawns: "positive integer max total spawns per run, or none/unlimited",
  requireFreshVerifier: "require fresh-context verifier before merge",
  autoApply: "auto-apply completed swarm changes to current branch",
  subagentTimeoutMs:
    "hard per-subagent timeout in ms (1..2147483647), or none/unlimited",
  stallTimeoutMs:
    "positive integer milliseconds before advisory stall alert (never kills)",
  maxProposedTasksPerRun: "non-negative integer max worker proposals per run",
  maxProposalDepth: "non-negative integer max proposal nesting depth",
  worktreeNodeModulesMode: "how worktrees provision node_modules",
  worktreeSetupCommand: "shell command to run when initializing a worktree",
  perMergeVerifyCommands: "semicolon-separated commands or JSON array",
  finalVerifyCommands: "semicolon-separated commands or JSON array",
  protectedPaths:
    "comma-separated globs or JSON array (merged additively with defaults)",
  preserveVerifyCachePaths: "comma-separated cache paths or JSON array",
};

function choicesForSpec(spec: ConfigFieldSpec): readonly string[] | undefined {
  if (spec.kind === "enum") return spec.choices;
  if (spec.kind === "boolean") return ["true", "false"];
  return undefined;
}

export async function resolveRunEffectiveOverrides(
  ctx: ExtensionContext,
  repoRoot: string,
  cliOverrides: Partial<RunConfig>,
  userConfigOpts?: UserConfigOptions,
): Promise<Partial<RunConfig>> {
  let effective = loadEffectiveConfig(repoRoot, userConfigOpts);
  if (effective.untrustedProjectShellCommands) {
    const untrusted = effective.untrustedProjectShellCommands;
    const details = formatUntrustedProjectCommandsDetails(untrusted);
    if (ctx.hasUI) {
      const ok = await ctx.ui.confirm(
        "Trust project shell commands?",
        `Allow pi-troop to run project-configured shell commands from .pi/troop.json?\n\n${details}`,
      );
      if (ok) {
        trustProjectCommands(repoRoot, untrusted.fingerprint, userConfigOpts);
        effective = loadEffectiveConfig(repoRoot, userConfigOpts);
        ctx.ui.notify(
          `Trusted project shell commands for ${repoRoot} (${untrusted.fingerprint.slice(0, 12)}).`,
          "info",
        );
      } else {
        ctx.ui.notify(
          "Ignored untrusted project shell commands in .pi/troop.json for this run.",
          "warning",
        );
      }
    } else {
      ctx.ui.notify(
        `Ignoring untrusted project shell commands in non-interactive mode:\n${details}`,
        "warning",
      );
    }
  }
  return mergeConfigOverrides(effective.overrides, cliOverrides);
}

async function runConfigureWizard(
  ctx: ExtensionCommandContext,
  repoRoot: string | null,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  const access = createScopedConfigAccess(repoRoot, userConfigOpts);
  let scope: ConfigScope = "global";

  const editModelsSubmenu = async (): Promise<void> => {
    const roles: ReadonlyArray<{
      prefix: "scout" | "worker" | "verifier";
      label: string;
    }> = [
      { prefix: "scout", label: "Scout" },
      { prefix: "worker", label: "Worker" },
      { prefix: "verifier", label: "Verifier" },
    ];

    while (true) {
      const cfg = access.load(scope);
      const optionToPrefix = new Map<
        string,
        "scout" | "worker" | "verifier"
      >();
      const options: string[] = [];
      for (const r of roles) {
        const m = getPersistedConfigValue(
          cfg,
          `${r.prefix}.model` as ConfigurableKey,
        );
        const t = getPersistedConfigValue(
          cfg,
          `${r.prefix}.thinking` as ConfigurableKey,
        );
        const summary = `${typeof m === "string" ? m : "inherit"}${typeof t === "string" ? ` (thinking: ${t})` : ""}`;
        const label = `${r.label}: ${summary}`;
        optionToPrefix.set(label, r.prefix);
        options.push(label);
      }
      options.push("Back");

      const picked = await ctx.ui.select(
        `Models & Thinking (${scope})`,
        options,
      );
      if (!picked || picked === "Back") return;
      const prefix = optionToPrefix.get(picked);
      if (!prefix) return;

      const modelKey = `${prefix}.model` as ConfigurableKey;
      const thinkingKey = `${prefix}.thinking` as ConfigurableKey;
      let updated = access.load(scope);
      const curModel = getPersistedConfigValue(updated, modelKey) as
        | string
        | undefined;
      const curThinking = getPersistedConfigValue(updated, thinkingKey) as
        | string
        | undefined;

      const available = getAvailableModelIds(ctx);
      const keepModelOpt = `Keep current (${curModel ?? "inherit"})`;
      const inheritModelOpt = "Inherit (clear override)";
      const customModelOpt = "Custom model string...";
      const modelChoice = await ctx.ui.select(
        `Select ${prefix} model (${scope})`,
        [
          keepModelOpt,
          inheritModelOpt,
          customModelOpt,
          ...available,
          "Cancel",
        ],
      );
      if (!modelChoice || modelChoice === "Cancel") continue;

      let modelChanged = false;
      if (modelChoice === inheritModelOpt) {
        updated = unsetPersistedConfigKey(updated, modelKey);
        modelChanged = curModel !== undefined;
      } else if (modelChoice === customModelOpt) {
        const rawModel = await ctx.ui.input(
          `Enter ${prefix} model (e.g. provider/model or provider/model:high; blank keeps ${curModel ?? "inherit"})`,
          curModel ?? "",
        );
        if (rawModel === undefined) continue;
        if (rawModel.trim().length > 0) {
          try {
            updated = setPersistedConfigKey(updated, modelKey, rawModel);
            modelChanged = true;
          } catch (err) {
            ctx.ui.notify(formatError(err), "error");
            continue;
          }
        }
      } else if (modelChoice !== keepModelOpt) {
        updated = setPersistedConfigKey(updated, modelKey, modelChoice);
        modelChanged = true;
      }

      const nextThinking = getPersistedConfigValue(updated, thinkingKey) as
        | string
        | undefined;
      const keepThinkingOpt = `Keep current (${nextThinking ?? curThinking ?? "inherit"})`;
      const inheritThinkingOpt = "Inherit (clear override)";
      const thinkingChoice = await ctx.ui.select(
        `Select ${prefix} thinking level (${scope})`,
        [
          keepThinkingOpt,
          inheritThinkingOpt,
          ...VALID_THINKING_LEVELS,
          "Cancel",
        ],
      );
      if (!thinkingChoice || thinkingChoice === "Cancel") {
        if (modelChanged) {
          const saved = access.save(scope, updated);
          ctx.ui.notify(
            `Saved ${prefix} model settings to ${saved} (thinking level unchanged).`,
            "info",
          );
        }
        continue;
      }

      if (thinkingChoice === inheritThinkingOpt) {
        updated = unsetPersistedConfigKey(updated, thinkingKey);
      } else if (thinkingChoice !== keepThinkingOpt) {
        updated = setPersistedConfigKey(updated, thinkingKey, thinkingChoice);
      }

      const saved = access.save(scope, updated);
      ctx.ui.notify(`Saved ${prefix} model settings to ${saved}.`, "info");
    }
  };

  const editSectionMenu = async (
    title: string,
    section: ConfigSection,
  ): Promise<void> => {
    const specs = CONFIG_FIELD_SPECS.filter((s) => s.section === section);
    while (true) {
      const cfg = access.load(scope);
      const optionMap = new Map<string, ConfigFieldSpec>();
      const options: string[] = [];
      for (const spec of specs) {
        const label = `${spec.key} (${formatScopeValueSummary(cfg, spec.key)})`;
        optionMap.set(label, spec);
        options.push(label);
      }
      options.push("Back");

      const picked = await ctx.ui.select(`${title} (${scope})`, options);
      if (!picked || picked === "Back") return;
      const spec = optionMap.get(picked);
      if (!spec) return;

      const hint = FIELD_HINTS[spec.key];
      const choices = choicesForSpec(spec);
      if (choices) {
        const unsetOpt = "Unset (inherit default)";
        const val = await ctx.ui.select(`${spec.key}: ${hint}`, [
          ...choices,
          unsetOpt,
          "Cancel",
        ]);
        if (!val || val === "Cancel") continue;
        const updated =
          val === unsetOpt
            ? unsetPersistedConfigKey(cfg, spec.key)
            : setPersistedConfigKey(cfg, spec.key, val);
        const saved = access.save(scope, updated);
        ctx.ui.notify(`Updated ${spec.key} in ${saved}.`, "info");
        continue;
      }

      const curVal = getPersistedConfigValue(cfg, spec.key);
      const prefill = Array.isArray(curVal)
        ? curVal.join(spec.kind === "stringList" ? `${spec.delimiter} ` : ", ")
        : curVal === null
          ? "unlimited"
          : spec.kind === "toolBudget" &&
              curVal &&
              typeof curVal === "object" &&
              "hard" in curVal
            ? formatToolBudget(curVal as ToolBudget)
            : curVal !== undefined
              ? String(curVal)
              : "";
      const raw = await ctx.ui.input(
        `${spec.key} (${hint}; leave blank to unset)`,
        prefill,
      );
      if (raw === undefined) continue;
      try {
        const updated =
          raw.trim().length === 0
            ? unsetPersistedConfigKey(cfg, spec.key)
            : setPersistedConfigKey(cfg, spec.key, raw);
        const saved = access.save(scope, updated);
        ctx.ui.notify(`Updated ${spec.key} in ${saved}.`, "info");
      } catch (err) {
        ctx.ui.notify(formatError(err), "error");
      }
    }
  };

  while (true) {
    const targetPath = access.path(scope);
    const switchLabel = repoRoot
      ? `Switch scope -> ${scope === "global" ? "project (.pi/troop.json)" : "global (~/.pi/agent/troop.json)"}`
      : null;
    const resetLabel = `Reset ${scope} config`;
    const options = [
      ...(switchLabel ? [switchLabel] : []),
      "Models & Thinking",
      "Execution & Guardrails",
      "Project Worktree & Verify",
      "Show effective config",
      "Open JSON in editor",
      resetLabel,
      "Done",
    ];

    const choice = await ctx.ui.select(
      `pi-troop configure [${scope}: ${targetPath}]`,
      options,
    );
    if (!choice || choice === "Done") {
      return;
    }

    if (switchLabel && choice === switchLabel) {
      scope = scope === "global" ? "project" : "global";
      continue;
    }

    if (choice === "Models & Thinking") {
      await editModelsSubmenu();
      continue;
    }

    if (choice === "Execution & Guardrails") {
      await editSectionMenu("Execution & Guardrails", "execution");
      continue;
    }

    if (choice === "Project Worktree & Verify") {
      await editSectionMenu("Worktree & Verify", "worktree");
      continue;
    }

    if (choice === "Show effective config") {
      const effective = loadEffectiveConfig(repoRoot, userConfigOpts);
      ctx.ui.notify(formatEffectiveConfig(effective), "info");
      continue;
    }

    if (choice === "Open JSON in editor") {
      const curCfg = access.load(scope);
      const edited = await ctx.ui.editor(
        `Edit ${scope} config (${targetPath})`,
        `${JSON.stringify(curCfg, null, 2)}\n`,
      );
      if (edited === undefined) continue;
      try {
        const parsed = JSON.parse(edited);
        const validated = validatePersistedConfig(parsed, {
          scope,
          sourceLabel: `${scope} config`,
        });
        const saved = access.save(scope, validated);
        ctx.ui.notify(`Saved validated ${scope} config to ${saved}.`, "info");
      } catch (err) {
        ctx.ui.notify(
          `Invalid ${scope} config JSON (not saved): ${formatError(err)}`,
          "error",
        );
      }
      continue;
    }

    if (choice === resetLabel) {
      const confirmed = await ctx.ui.confirm(
        `Reset ${scope} config?`,
        `Clear all saved settings in ${targetPath}?`,
      );
      if (confirmed) {
        const saved = access.save(scope, {});
        ctx.ui.notify(`Reset ${scope} config (${saved}).`, "info");
      }
    }
  }
}

export async function handleConfigureCommand(
  ctx: ExtensionCommandContext,
  cmd: Extract<TroopCommand, { kind: "configure" }>,
  repoRoot: string | null,
  userConfigOpts?: UserConfigOptions,
): Promise<void> {
  if (cmd.action === "show") {
    const effective = loadEffectiveConfig(repoRoot, userConfigOpts);
    ctx.ui.notify(formatEffectiveConfig(effective), "info");
    return;
  }

  if (cmd.action === "wizard") {
    if (!ctx.hasUI) {
      const effective = loadEffectiveConfig(repoRoot, userConfigOpts);
      ctx.ui.notify(
        `${formatEffectiveConfig(effective)}\n\nInteractive /troop configure wizard requires a TUI session. Use /troop configure show|set|unset|reset in non-interactive mode.`,
        "info",
      );
      return;
    }
    await runConfigureWizard(ctx, repoRoot, userConfigOpts);
    return;
  }

  if (cmd.scope === "project" && !repoRoot) {
    ctx.ui.notify(
      "Project config (.pi/troop.json) requires a Git repository (could not resolve repo root from cwd).",
      "error",
    );
    return;
  }

  const access = createScopedConfigAccess(repoRoot, userConfigOpts);

  if (cmd.action === "set") {
    const updated = setPersistedConfigKey(
      access.load(cmd.scope),
      cmd.key,
      cmd.value,
    );
    const savedPath = access.save(cmd.scope, updated);
    ctx.ui.notify(
      `Updated ${cmd.scope} config (${savedPath}): ${cmd.key} = ${cmd.value}`,
      "info",
    );
    return;
  }

  if (cmd.action === "unset") {
    const updated = unsetPersistedConfigKey(access.load(cmd.scope), cmd.key);
    const savedPath = access.save(cmd.scope, updated);
    ctx.ui.notify(
      `Unset ${cmd.key} in ${cmd.scope} config (${savedPath}).`,
      "info",
    );
    return;
  }

  // action === "reset"
  const targetPath = access.path(cmd.scope);
  if (ctx.hasUI) {
    const ok = await ctx.ui.confirm(
      `Reset ${cmd.scope} config?`,
      `Clear all saved settings in ${targetPath}?`,
    );
    if (!ok) {
      ctx.ui.notify("Config reset cancelled.", "info");
      return;
    }
  }
  const savedPath = access.save(cmd.scope, {});
  ctx.ui.notify(`Reset ${cmd.scope} config (${savedPath}).`, "info");
}
