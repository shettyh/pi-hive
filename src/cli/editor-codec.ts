import { isPlainObject } from "../io.ts";
import type {
  ContractAmendmentDraft,
  ScoutDraft,
  ScoutTaskDraft,
} from "../types.ts";

interface MarkedSectionSpec<K extends string> {
  key: K;
  startMarker: string;
  endMarker: string;
  optional?: boolean;
}

function serializeMarkedSections(
  sections: ReadonlyArray<{
    startMarker: string;
    endMarker: string;
    body: string;
  }>,
): string {
  const lines: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    if (i > 0) lines.push("");
    const sec = sections[i];
    lines.push(sec.startMarker, sec.body.trimEnd(), sec.endMarker);
  }
  lines.push("");
  return lines.join("\n");
}

function extractMarkedSections<K extends string>(
  text: string,
  specs: readonly MarkedSectionSpec<K>[],
):
  | { kind: "none" }
  | { kind: "ok"; sections: Partial<Record<K, string>> }
  | { kind: "error"; error: string } {
  const rawLines = text.split("\n");
  const normalizedLines = rawLines.map((line) =>
    line.endsWith("\r") ? line.slice(0, -1) : line,
  );

  const located = specs.map((spec) => {
    const starts: number[] = [];
    const ends: number[] = [];
    for (let i = 0; i < normalizedLines.length; i++) {
      const line = normalizedLines[i];
      if (line === spec.startMarker) starts.push(i);
      if (line === spec.endMarker) ends.push(i);
    }
    return { spec, starts, ends };
  });

  if (located.every((l) => l.starts.length === 0 && l.ends.length === 0)) {
    return { kind: "none" };
  }

  const spans: Array<{
    spec: MarkedSectionSpec<K>;
    startLine: number;
    endLine: number;
  }> = [];

  for (const { spec, starts, ends } of located) {
    if (spec.optional && starts.length === 0 && ends.length === 0) {
      continue;
    }
    if (starts.length > 1 || ends.length > 1) {
      return {
        kind: "error",
        error: `Duplicate ${spec.startMarker} / ${spec.endMarker} markers`,
      };
    }
    if (starts.length !== 1 || ends.length !== 1 || ends[0]! <= starts[0]!) {
      return {
        kind: "error",
        error: `Missing or malformed ${spec.startMarker} / ${spec.endMarker} markers`,
      };
    }
    spans.push({ spec, startLine: starts[0]!, endLine: ends[0]! });
  }

  const orderedSpans = [...spans].sort((a, b) => a.startLine - b.startLine);
  for (let i = 1; i < orderedSpans.length; i++) {
    const prev = orderedSpans[i - 1]!;
    const curr = orderedSpans[i]!;
    if (curr.startLine <= prev.endLine) {
      return {
        kind: "error",
        error: `Overlapping ${prev.spec.startMarker} and ${curr.spec.startMarker} sections`,
      };
    }
  }

  const sections: Partial<Record<K, string>> = {};
  for (const { spec, startLine, endLine } of spans) {
    sections[spec.key] = rawLines
      .slice(startLine + 1, endLine)
      .join("\n")
      .trim();
  }
  return { kind: "ok", sections };
}

function parseJsonSection(
  raw: string,
  label: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return {
      ok: false,
      error: `Invalid ${label} JSON: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const REVIEW_SECTIONS: readonly MarkedSectionSpec<
  "contracts" | "tasks" | "config"
>[] = [
  {
    key: "contracts",
    startMarker: "<!-- pi-troop:contracts:start -->",
    endMarker: "<!-- pi-troop:contracts:end -->",
  },
  {
    key: "tasks",
    startMarker: "<!-- pi-troop:tasks:json:start -->",
    endMarker: "<!-- pi-troop:tasks:json:end -->",
  },
  {
    key: "config",
    startMarker: "<!-- pi-troop:config:json:start -->",
    endMarker: "<!-- pi-troop:config:json:end -->",
    optional: true,
  },
];

const ALLOWED_EDITOR_CONFIG_KEYS = new Set([
  "suggestedPerMergeVerifyCommands",
  "suggestedFinalVerifyCommands",
  "suggestedWorktreeSetupCommand",
  "suggestedPreserveVerifyCachePaths",
]);

function parseStringArrayConfigField(
  raw: unknown,
  fieldName: string,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error: `Config field "${fieldName}" must be an array of non-empty strings`,
    };
  }
  const out: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      return {
        ok: false,
        error: `Config field "${fieldName}[${i}]" must be a non-empty string`,
      };
    }
    out.push(item.trim());
  }
  return { ok: true, value: out };
}

export function serializeContractReviewForEditor(draft: ScoutDraft): string {
  const editableConfig = {
    suggestedPerMergeVerifyCommands: draft.suggestedPerMergeVerifyCommands,
    suggestedFinalVerifyCommands: draft.suggestedFinalVerifyCommands,
    suggestedWorktreeSetupCommand: draft.suggestedWorktreeSetupCommand ?? null,
    suggestedPreserveVerifyCachePaths:
      draft.suggestedPreserveVerifyCachePaths ?? [],
  };
  return serializeMarkedSections([
    {
      startMarker: REVIEW_SECTIONS[0].startMarker,
      endMarker: REVIEW_SECTIONS[0].endMarker,
      body: draft.contractsMarkdown,
    },
    {
      startMarker: REVIEW_SECTIONS[1].startMarker,
      endMarker: REVIEW_SECTIONS[1].endMarker,
      body: JSON.stringify(draft.tasks, null, 2),
    },
    {
      startMarker: REVIEW_SECTIONS[2].startMarker,
      endMarker: REVIEW_SECTIONS[2].endMarker,
      body: JSON.stringify(editableConfig, null, 2),
    },
  ]);
}

export function parseContractReviewFromEditor(
  text: string,
  baseDraft: ScoutDraft,
): { ok: true; draft: ScoutDraft } | { ok: false; error: string } {
  const extracted = extractMarkedSections(text, REVIEW_SECTIONS);
  if (extracted.kind === "none") {
    // If markers were removed or user edited raw contracts.md, update contractsMarkdown only
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: "Edited contracts.md cannot be empty" };
    }
    return {
      ok: true,
      draft: {
        ...baseDraft,
        contractsMarkdown: trimmed,
      },
    };
  }
  if (extracted.kind === "error") {
    return { ok: false, error: extracted.error };
  }

  const contractsMarkdown = extracted.sections.contracts ?? "";
  if (!contractsMarkdown) {
    return { ok: false, error: "contractsMarkdown section cannot be empty" };
  }

  const tasksParsed = parseJsonSection(extracted.sections.tasks ?? "", "tasks");
  if (!tasksParsed.ok) return tasksParsed;
  if (!Array.isArray(tasksParsed.value)) {
    return { ok: false, error: "Tasks section must be a JSON array" };
  }

  let suggestedPerMergeVerifyCommands =
    baseDraft.suggestedPerMergeVerifyCommands;
  let suggestedFinalVerifyCommands = baseDraft.suggestedFinalVerifyCommands;
  let suggestedWorktreeSetupCommand = baseDraft.suggestedWorktreeSetupCommand;
  let suggestedPreserveVerifyCachePaths =
    baseDraft.suggestedPreserveVerifyCachePaths;

  if (extracted.sections.config !== undefined) {
    const configParsed = parseJsonSection(extracted.sections.config, "config");
    if (!configParsed.ok) return configParsed;
    if (!isPlainObject(configParsed.value)) {
      return { ok: false, error: "Config section must be a JSON object" };
    }

    const cfgObj = configParsed.value;
    for (const key of Object.keys(cfgObj)) {
      if (!ALLOWED_EDITOR_CONFIG_KEYS.has(key)) {
        return {
          ok: false,
          error: `Unknown config field "${key}". Allowed fields: ${[...ALLOWED_EDITOR_CONFIG_KEYS].join(", ")}`,
        };
      }
    }

    if (
      "suggestedPerMergeVerifyCommands" in cfgObj &&
      cfgObj.suggestedPerMergeVerifyCommands !== undefined
    ) {
      const res = parseStringArrayConfigField(
        cfgObj.suggestedPerMergeVerifyCommands,
        "suggestedPerMergeVerifyCommands",
      );
      if (!res.ok) return res;
      suggestedPerMergeVerifyCommands = res.value;
    }

    if (
      "suggestedFinalVerifyCommands" in cfgObj &&
      cfgObj.suggestedFinalVerifyCommands !== undefined
    ) {
      const res = parseStringArrayConfigField(
        cfgObj.suggestedFinalVerifyCommands,
        "suggestedFinalVerifyCommands",
      );
      if (!res.ok) return res;
      suggestedFinalVerifyCommands = res.value;
    }

    if ("suggestedWorktreeSetupCommand" in cfgObj) {
      const raw = cfgObj.suggestedWorktreeSetupCommand;
      if (raw === null || raw === undefined) {
        suggestedWorktreeSetupCommand = undefined;
      } else if (typeof raw === "string") {
        const trimmed = raw.trim();
        suggestedWorktreeSetupCommand = trimmed.length > 0 ? trimmed : undefined;
      } else {
        return {
          ok: false,
          error:
            'Config field "suggestedWorktreeSetupCommand" must be a string or null',
        };
      }
    }

    if ("suggestedPreserveVerifyCachePaths" in cfgObj) {
      const raw = cfgObj.suggestedPreserveVerifyCachePaths;
      if (raw === null || raw === undefined) {
        suggestedPreserveVerifyCachePaths = undefined;
      } else {
        const res = parseStringArrayConfigField(
          raw,
          "suggestedPreserveVerifyCachePaths",
        );
        if (!res.ok) return res;
        suggestedPreserveVerifyCachePaths = res.value;
      }
    }
  }

  return {
    ok: true,
    draft: {
      ...baseDraft,
      contractsMarkdown,
      tasks: tasksParsed.value as ScoutTaskDraft[],
      suggestedPerMergeVerifyCommands,
      suggestedFinalVerifyCommands,
      suggestedWorktreeSetupCommand,
      suggestedPreserveVerifyCachePaths,
    },
  };
}

const AMENDMENT_SECTIONS: readonly MarkedSectionSpec<
  "summary" | "contracts" | "tasks"
>[] = [
  {
    key: "summary",
    startMarker: "<!-- pi-troop:amendment:summary:start -->",
    endMarker: "<!-- pi-troop:amendment:summary:end -->",
  },
  {
    key: "contracts",
    startMarker: "<!-- pi-troop:amendment:contracts:start -->",
    endMarker: "<!-- pi-troop:amendment:contracts:end -->",
  },
  {
    key: "tasks",
    startMarker: "<!-- pi-troop:amendment:tasks:json:start -->",
    endMarker: "<!-- pi-troop:amendment:tasks:json:end -->",
  },
];

export function serializeAmendmentForEditor(
  draft: ContractAmendmentDraft,
): string {
  return serializeMarkedSections([
    {
      startMarker: AMENDMENT_SECTIONS[0].startMarker,
      endMarker: AMENDMENT_SECTIONS[0].endMarker,
      body: draft.summary,
    },
    {
      startMarker: AMENDMENT_SECTIONS[1].startMarker,
      endMarker: AMENDMENT_SECTIONS[1].endMarker,
      body: draft.amendedContractsMarkdown,
    },
    {
      startMarker: AMENDMENT_SECTIONS[2].startMarker,
      endMarker: AMENDMENT_SECTIONS[2].endMarker,
      body: JSON.stringify(draft.reconciliationTasks, null, 2),
    },
  ]);
}

export function parseAmendmentFromEditor(
  text: string,
  baseDraft: ContractAmendmentDraft,
): { ok: true; draft: ContractAmendmentDraft } | { ok: false; error: string } {
  const extracted = extractMarkedSections(text, AMENDMENT_SECTIONS);
  if (extracted.kind === "none") {
    // If all markers are absent (e.g. --manual raw contracts.md edit), update contracts markdown only
    const trimmed = text.trim();
    if (!trimmed) {
      return { ok: false, error: "Edited contracts.md cannot be empty" };
    }
    const nextDraft: ContractAmendmentDraft = {
      ...baseDraft,
      amendedContractsMarkdown: trimmed,
    };
    if (trimmed !== baseDraft.amendedContractsMarkdown.trim()) {
      delete nextDraft.contractsUnifiedDiff;
    }
    return { ok: true, draft: nextDraft };
  }
  if (extracted.kind === "error") {
    return { ok: false, error: extracted.error };
  }

  const summary = extracted.sections.summary || baseDraft.summary;
  const amendedContractsMarkdown = extracted.sections.contracts ?? "";
  if (!amendedContractsMarkdown) {
    return {
      ok: false,
      error: "amendedContractsMarkdown section cannot be empty",
    };
  }

  const tasksParsed = parseJsonSection(
    extracted.sections.tasks ?? "",
    "reconciliation tasks",
  );
  if (!tasksParsed.ok) return tasksParsed;
  if (!Array.isArray(tasksParsed.value)) {
    return {
      ok: false,
      error: "Reconciliation tasks section must be a JSON array",
    };
  }

  const nextDraft: ContractAmendmentDraft = {
    ...baseDraft,
    summary,
    amendedContractsMarkdown,
    reconciliationTasks: tasksParsed.value as ScoutTaskDraft[],
  };
  if (amendedContractsMarkdown !== baseDraft.amendedContractsMarkdown.trim()) {
    delete nextDraft.contractsUnifiedDiff;
  }

  return { ok: true, draft: nextDraft };
}
