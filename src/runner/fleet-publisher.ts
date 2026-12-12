import { isPlainObject } from "../io.ts";

export const EXTERNAL_RUNS_REGISTRY_KEY = "pi-subagents.external-runs.v2";
export const EXTERNAL_RUNS_REGISTRY_SYMBOL = Symbol.for(
  EXTERNAL_RUNS_REGISTRY_KEY,
);
export const EXTERNAL_RUNS_REGISTRY_VERSION = 2;

const MAX_EXTERNAL_RUNS = 100;
const MAX_EXTERNAL_ID_LEN = 160;
const MAX_EXTERNAL_SESSION_ID_LEN = 4096;
const MAX_EXTERNAL_TEXT_LEN = 160;
const MAX_EXTERNAL_PREVIEW_LEN = 4096;
const MAX_EXTERNAL_PATH_LEN = 4096;

export interface SessionManagerLike {
  getSessionId(): string;
  getSessionFile?: () => string | undefined;
}

export type ExternalRunState =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "stopped";

export interface ExternalRunRecord {
  id: string;
  sessionId: string;
  source: string;
  label: string;
  state: ExternalRunState;
  startedAt: number;
  updatedAt?: number;
  endedAt?: number;
  currentAction?: string;
  preview?: string;
  reportPath?: string;
  transcriptPath?: string;
}

interface ExternalRunRegistry {
  version: number;
  runs: Map<string, ExternalRunRecord>;
}

/**
 * Matches `pi-subagents@0.90.0` FleetView lookup key:
 * `ctx.sessionManager.getSessionFile() ?? ctx.sessionManager.getSessionId()`.
 */
export function resolveFleetSessionId(
  sessionManager: SessionManagerLike,
): string {
  const file = sessionManager.getSessionFile?.();
  if (typeof file === "string" && file.trim().length > 0) {
    return file.trim();
  }
  return sessionManager.getSessionId().trim();
}

function sanitizeSingleLineText(value: string, maxLength: number): string {
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  if (maxLength <= 1) return cleaned.slice(0, maxLength);
  return `${cleaned.slice(0, maxLength - 1)}…`;
}

function sanitizeIdentity(value: string, maxLength: number): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, "")
    .trim()
    .slice(0, maxLength);
}

function getExternalRunsRegistry(): ExternalRunRegistry | null {
  const target = globalThis as Record<PropertyKey, unknown>;
  const existing = target[EXTERNAL_RUNS_REGISTRY_SYMBOL];
  if (existing === undefined) {
    const created: ExternalRunRegistry = {
      version: EXTERNAL_RUNS_REGISTRY_VERSION,
      runs: new Map<string, ExternalRunRecord>(),
    };
    target[EXTERNAL_RUNS_REGISTRY_SYMBOL] = created;
    return created;
  }
  if (!isPlainObject(existing)) return null;
  const candidate = existing as Partial<ExternalRunRegistry>;
  if (
    candidate.version !== EXTERNAL_RUNS_REGISTRY_VERSION ||
    !(candidate.runs instanceof Map)
  ) {
    return null;
  }
  return candidate as ExternalRunRegistry;
}

function isNonNegSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export class FleetRunsPublisher {
  readonly sessionId: string;
  readonly source: string;
  private readonly ownedIds = new Set<string>();

  constructor(sessionId: string, source = "pi-troop") {
    this.sessionId = sanitizeIdentity(sessionId, MAX_EXTERNAL_SESSION_ID_LEN);
    this.source =
      sanitizeSingleLineText(source, MAX_EXTERNAL_TEXT_LEN) || "pi-troop";
  }

  register(
    id: string,
    input: {
      label: string;
      state?: ExternalRunState;
      startedAt?: number;
      currentAction?: string;
      preview?: string;
      reportPath?: string;
      transcriptPath?: string;
    },
  ): void {
    const reg = getExternalRunsRegistry();
    if (!reg || !this.sessionId) return;

    const safeId = sanitizeIdentity(id, MAX_EXTERNAL_ID_LEN);
    if (!safeId) return;

    const runKey = `${this.sessionId}\0${safeId}`;
    if (!reg.runs.has(runKey) && reg.runs.size >= MAX_EXTERNAL_RUNS) return;

    const record: ExternalRunRecord = {
      id: safeId,
      sessionId: this.sessionId,
      source: this.source,
      label: sanitizeSingleLineText(input.label, MAX_EXTERNAL_TEXT_LEN) || safeId,
      state: input.state ?? "queued",
      startedAt: isNonNegSafeInt(input.startedAt) ? input.startedAt : Date.now(),
    };

    const setOpt = (
      key: "currentAction" | "preview" | "reportPath" | "transcriptPath",
      val: string | undefined,
      maxLen: number,
    ) => {
      if (!val) return;
      const clean = sanitizeSingleLineText(val, maxLen);
      if (clean) record[key] = clean;
    };

    setOpt("currentAction", input.currentAction, MAX_EXTERNAL_TEXT_LEN);
    setOpt("preview", input.preview, MAX_EXTERNAL_PREVIEW_LEN);
    setOpt("reportPath", input.reportPath, MAX_EXTERNAL_PATH_LEN);
    setOpt("transcriptPath", input.transcriptPath, MAX_EXTERNAL_PATH_LEN);

    reg.runs.set(runKey, record);
    this.ownedIds.add(safeId);
  }

  update(
    id: string,
    patch: {
      label?: string;
      state?: ExternalRunState;
      updatedAt?: number;
      endedAt?: number;
      currentAction?: string;
      preview?: string;
      reportPath?: string;
      transcriptPath?: string;
    },
  ): void {
    const reg = getExternalRunsRegistry();
    if (!reg || !this.sessionId) return;

    const safeId = sanitizeIdentity(id, MAX_EXTERNAL_ID_LEN);
    if (!safeId) return;

    const runKey = `${this.sessionId}\0${safeId}`;
    const existing = reg.runs.get(runKey);
    if (!existing) return;

    const next: ExternalRunRecord = {
      ...existing,
      updatedAt: isNonNegSafeInt(patch.updatedAt) ? patch.updatedAt : Date.now(),
    };

    if (patch.label !== undefined) {
      const label = sanitizeSingleLineText(patch.label, MAX_EXTERNAL_TEXT_LEN);
      if (label) next.label = label;
    }
    if (patch.state !== undefined) next.state = patch.state;
    if (isNonNegSafeInt(patch.endedAt)) next.endedAt = patch.endedAt;

    if (patch.currentAction !== undefined) {
      const action = sanitizeSingleLineText(
        patch.currentAction,
        MAX_EXTERNAL_TEXT_LEN,
      );
      if (action) next.currentAction = action;
      else delete next.currentAction;
    }
    if (patch.preview !== undefined) {
      const preview = sanitizeSingleLineText(
        patch.preview,
        MAX_EXTERNAL_PREVIEW_LEN,
      );
      if (preview) next.preview = preview;
      else delete next.preview;
    }
    if (patch.reportPath !== undefined) {
      const p = sanitizeSingleLineText(patch.reportPath, MAX_EXTERNAL_PATH_LEN);
      if (p) next.reportPath = p;
    }
    if (patch.transcriptPath !== undefined) {
      const p = sanitizeSingleLineText(
        patch.transcriptPath,
        MAX_EXTERNAL_PATH_LEN,
      );
      if (p) next.transcriptPath = p;
    }

    reg.runs.set(runKey, next);
  }

  unregister(id: string): boolean {
    const reg = getExternalRunsRegistry();
    if (!reg || !this.sessionId) return false;
    const safeId = sanitizeIdentity(id, MAX_EXTERNAL_ID_LEN);
    if (!safeId) return false;
    this.ownedIds.delete(safeId);
    return reg.runs.delete(`${this.sessionId}\0${safeId}`);
  }

  dispose(): void {
    for (const id of [...this.ownedIds]) {
      this.unregister(id);
    }
  }
}
