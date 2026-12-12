import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { PauseReason } from "../types.ts";
import type {
  TroopCompletionSummaryLike,
  TroopLandingState,
} from "./types.ts";

export const TROOP_MILESTONE_ENTRY_TYPE = "pi-troop-milestone";
export const TROOP_WAKEUP_MESSAGE_TYPE = "pi-troop-wakeup";

export type TroopMilestoneKind =
  | "plan_started"
  | "task_integrated"
  | "task_failed"
  | "proposal_pending"
  | "pause_checkpoint"
  | "final_verify_started"
  | "completed_landed"
  | "completed_branch"
  | "completed_not_applied"
  | "run_failed"
  | "run_undone";

export interface TroopMilestoneData {
  runId: string;
  kind: TroopMilestoneKind;
  title: string;
  detail?: string;
  taskId?: string;
  integratedCount?: number;
  totalTasks?: number;
  timestamp: string;
}

export interface TroopWakeupDetails {
  runId: string;
  goal: string;
  status: string;
  pauseReason?: PauseReason;
  landing?: TroopLandingState;
  integratedCount: number;
  totalTasks: number;
  failedCount: number;
  summary?: TroopCompletionSummaryLike;
}

interface StructuralComponent {
  render(width: number): readonly string[];
  invalidate(): void;
}

type ThemeTone = "accent" | "success" | "warning" | "error" | "muted" | "dim";

interface MinimalThemeLike {
  fg?: (token: ThemeTone, text: string) => string;
  bold?: (text: string) => string;
}

function styleFg(
  theme: MinimalThemeLike | undefined,
  token: ThemeTone,
  text: string,
): string {
  if (typeof theme?.fg === "function") {
    try {
      return theme.fg(token, text);
    } catch {
      return text;
    }
  }
  return text;
}

function styleBold(theme: MinimalThemeLike | undefined, text: string): string {
  if (typeof theme?.bold === "function") {
    try {
      return theme.bold(text);
    } catch {
      return text;
    }
  }
  return text;
}

function clipText(raw: string, maxWidth: number): string {
  const single = raw.replace(/\s+/g, " ").trim();
  const limit = Math.max(8, maxWidth);
  if (single.length <= limit) return single;
  return `${single.slice(0, Math.max(1, limit - 1)).trimEnd()}…`;
}

function milestoneGlyphAndTone(kind: TroopMilestoneKind): {
  glyph: string;
  tone: ThemeTone;
} {
  switch (kind) {
    case "plan_started":
    case "final_verify_started":
      return { glyph: "◆", tone: "accent" };
    case "task_integrated":
    case "completed_landed":
    case "completed_not_applied":
      return { glyph: "✓", tone: "success" };
    case "proposal_pending":
    case "pause_checkpoint":
    case "completed_branch":
    case "run_undone":
      return { glyph: "⚠", tone: "warning" };
    case "task_failed":
    case "run_failed":
      return { glyph: "✗", tone: "error" };
  }
}

export function renderMilestoneLines(
  data: TroopMilestoneData,
  width: number,
  expanded: boolean,
  theme?: MinimalThemeLike,
): string[] {
  const { glyph, tone } = milestoneGlyphAndTone(data.kind);
  const badge = styleFg(theme, tone, `${glyph} [troop]`);
  const headlineBudget = Math.max(20, width - 12);
  const titleText = clipText(data.title, headlineBudget);
  const headerLine = `${badge} ${styleBold(theme, titleText)}`;

  const lines: string[] = [headerLine];
  if (data.detail && data.detail.trim().length > 0) {
    const detailWidth = Math.max(20, width - 4);
    const detailText = expanded
      ? data.detail.trim()
      : clipText(data.detail, detailWidth);
    for (const part of detailText.split("\n")) {
      lines.push(`  ${styleFg(theme, "muted", clipText(part, detailWidth))}`);
    }
  }
  return lines;
}

export function renderWakeupLines(
  details: TroopWakeupDetails | undefined,
  width: number,
  expanded: boolean,
  theme?: MinimalThemeLike,
): string[] {
  const status = details?.status ?? "update";
  let glyph = "◆";
  let tone: ThemeTone = "accent";
  let summaryText = "Swarm update — summarizing results...";

  if (status === "completed") {
    glyph = "✓";
    tone =
      details?.landing?.status === "fallback_branch" ||
      details?.landing?.status === "failed"
        ? "warning"
        : "success";
    const progress =
      details && details.totalTasks > 0
        ? ` (${details.integratedCount}/${details.totalTasks})`
        : "";
    const landTag =
      details?.landing?.status === "applied"
        ? ` · landed on ${details.landing.targetBranch ?? "branch"}`
        : details?.landing?.status === "fallback_branch"
          ? ` · saved on ${details.landing.branchName ?? "review branch"}`
          : "";
    summaryText = `Run ${details?.runId ?? ""} completed${progress}${landTag}`;
  } else if (status === "paused") {
    glyph = "⏸";
    tone = "warning";
    summaryText = `Run ${details?.runId ?? ""} paused (${details?.pauseReason ?? "checkpoint"}) — reviewing options`;
  } else if (status === "failed") {
    glyph = "✗";
    tone = "error";
    summaryText = `Run ${details?.runId ?? ""} failed — summarizing diagnostics`;
  }

  const badge = styleFg(theme, tone, `${glyph} [troop]`);
  const headline = clipText(summaryText.trim(), Math.max(20, width - 12));
  const lines: string[] = [`${badge} ${styleBold(theme, headline)}`];

  if (expanded && details) {
    const detailWidth = Math.max(20, width - 4);
    lines.push(
      `  ${styleFg(theme, "muted", clipText(`Goal: ${details.goal}`, detailWidth))}`,
    );
    if (details.landing?.fallbackReason) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(`Landing: ${details.landing.fallbackReason}`, detailWidth))}`,
      );
    } else if (details.landing?.error) {
      lines.push(
        `  ${styleFg(theme, "muted", clipText(`Landing error: ${details.landing.error}`, detailWidth))}`,
      );
    }
  }

  return lines;
}

export function registerTroopScrollbackRenderers(pi: ExtensionAPI): void {
  if (typeof pi.registerEntryRenderer === "function") {
    pi.registerEntryRenderer<TroopMilestoneData>(
      TROOP_MILESTONE_ENTRY_TYPE,
      (entry, options, theme) => {
        const data = entry.data;
        if (!data || typeof data.title !== "string") {
          return undefined;
        }
        const component: StructuralComponent = {
          render(width: number) {
            return renderMilestoneLines(
              data,
              width,
              options.expanded,
              theme as unknown as MinimalThemeLike,
            );
          },
          invalidate() {},
        };
        return component;
      },
    );
  }

  if (typeof pi.registerMessageRenderer === "function") {
    pi.registerMessageRenderer<TroopWakeupDetails>(
      TROOP_WAKEUP_MESSAGE_TYPE,
      (message, options, theme) => {
        // Always return a compact component when display: true so Pi does not
        // fall back to dumping the raw wakeup prompt in a default box.
        const component: StructuralComponent = {
          render(width: number) {
            return renderWakeupLines(
              message.details,
              width,
              options.expanded,
              theme as unknown as MinimalThemeLike,
            );
          },
          invalidate() {},
        };
        return component;
      },
    );
  }
}

export function emitTroopMilestone(
  pi: ExtensionAPI,
  data: Omit<TroopMilestoneData, "timestamp"> & { timestamp?: string },
): boolean {
  if (typeof pi.appendEntry !== "function") {
    return false;
  }
  const payload: TroopMilestoneData = {
    ...data,
    timestamp: data.timestamp ?? new Date().toISOString(),
  };
  try {
    pi.appendEntry(TROOP_MILESTONE_ENTRY_TYPE, payload);
    return true;
  } catch {
    return false;
  }
}

export function emitTroopWakeup(
  pi: ExtensionAPI,
  ctx: ExtensionContext | null,
  content: string,
  details: TroopWakeupDetails,
): boolean {
  // Headless safety: never trigger an LLM turn when there is no interactive UI.
  if (!ctx || !ctx.hasUI) {
    return false;
  }
  if (typeof pi.sendMessage !== "function") {
    return false;
  }
  try {
    pi.sendMessage(
      {
        customType: TROOP_WAKEUP_MESSAGE_TYPE,
        content,
        display: true,
        details,
      },
      {
        triggerTurn: true,
        deliverAs: "followUp",
      },
    );
    return true;
  } catch {
    return false;
  }
}
