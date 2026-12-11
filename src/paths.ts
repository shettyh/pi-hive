import { DEFAULT_PROTECTED_PATHS } from "./config.ts";

export interface PathMatchOptions {
  caseInsensitive?: boolean;
}

export type ParsedOwnedPattern =
  | {
      kind: "exact";
      raw: string;
      segments: string[];
    }
  | {
      kind: "subtree";
      raw: string;
      dirSegments: string[];
    }
  | {
      kind: "single_dir_wildcard";
      raw: string;
      dirSegments: string[];
      prefix: string;
      suffix: string;
    };

export interface OwnedPathsValidationResult {
  valid: boolean;
  errors: string[];
}

export interface PreserveVerifyCachePathResult {
  valid: boolean;
  error?: string;
}

const DISALLOWED_GLOB_CHAR_RE = /[!{}?[\]]/;

function normalize(value: string, caseInsensitive: boolean): string {
  return caseInsensitive ? value.toLowerCase() : value;
}

function normalizeSegments(
  segments: readonly string[],
  caseInsensitive: boolean,
): string[] {
  return caseInsensitive ? segments.map((s) => s.toLowerCase()) : [...segments];
}

function segmentsPrefix(
  shorter: readonly string[],
  longer: readonly string[],
): boolean {
  if (shorter.length > longer.length) return false;
  for (let i = 0; i < shorter.length; i++) {
    if (shorter[i] !== longer[i]) return false;
  }
  return true;
}

function segmentsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function segmentMatchesWildcard(
  segment: string,
  prefix: string,
  suffix: string,
): boolean {
  return (
    segment.length >= prefix.length + suffix.length &&
    segment.startsWith(prefix) &&
    segment.endsWith(suffix)
  );
}

function wildcardsOverlap(
  p1: string,
  s1: string,
  p2: string,
  s2: string,
): boolean {
  const prefixMatch = p1.startsWith(p2) || p2.startsWith(p1);
  const suffixMatch = s1.endsWith(s2) || s2.endsWith(s1);
  return prefixMatch && suffixMatch;
}

function splitCanonicalSegments(raw: string): string[] | null {
  if (typeof raw !== "string" || raw.length === 0) return null;
  if (raw.includes("\0") || raw.includes("\\")) return null;
  if (raw.startsWith("/") || raw.endsWith("/")) return null;

  const segments = raw.split("/");
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === "..") {
      return null;
    }
  }
  return segments;
}

export function parseOwnedPattern(pattern: string): ParsedOwnedPattern {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error("Invalid ownedPaths pattern: pattern must be a non-empty string");
  }
  if (pattern.includes("\0")) {
    throw new Error(`Invalid ownedPaths pattern "${pattern}": NUL bytes are disallowed`);
  }
  if (pattern.includes("\\")) {
    throw new Error(`Invalid ownedPaths pattern "${pattern}": backslashes are disallowed (use POSIX '/')`);
  }
  if (pattern.startsWith("/")) {
    throw new Error(`Invalid ownedPaths pattern "${pattern}": leading '/' is disallowed`);
  }
  if (pattern.endsWith("/")) {
    throw new Error(`Invalid ownedPaths pattern "${pattern}": trailing '/' is disallowed`);
  }

  const badGlobMatch = DISALLOWED_GLOB_CHAR_RE.exec(pattern);
  if (badGlobMatch) {
    throw new Error(
      `Invalid ownedPaths pattern "${pattern}": disallowed glob character "${badGlobMatch[0]}"`,
    );
  }

  const segments = pattern.split("/");
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.length === 0) {
      throw new Error(`Invalid ownedPaths pattern "${pattern}": empty path segment`);
    }
    if (seg === "." || seg === "..") {
      throw new Error(`Invalid ownedPaths pattern "${pattern}": dot segment "${seg}" is disallowed`);
    }
    if (i < segments.length - 1 && seg.includes("*")) {
      throw new Error(
        `Invalid ownedPaths pattern "${pattern}": wildcard '*' is only permitted in the final segment`,
      );
    }
  }

  const basename = segments[segments.length - 1];
  const dirSegments = segments.slice(0, -1);

  if (basename === "**") {
    if (dirSegments.length === 0) {
      throw new Error(`Invalid ownedPaths pattern "${pattern}": root-level '**' is disallowed`);
    }
    return {
      kind: "subtree",
      raw: pattern,
      dirSegments,
    };
  }

  const firstStar = basename.indexOf("*");
  if (firstStar !== -1) {
    if (basename.indexOf("*", firstStar + 1) !== -1) {
      throw new Error(
        `Invalid ownedPaths pattern "${pattern}": at most one '*' is allowed in a basename segment`,
      );
    }
    return {
      kind: "single_dir_wildcard",
      raw: pattern,
      dirSegments,
      prefix: basename.slice(0, firstStar),
      suffix: basename.slice(firstStar + 1),
    };
  }

  return {
    kind: "exact",
    raw: pattern,
    segments,
  };
}

export function isValidOwnedPattern(pattern: string): boolean {
  try {
    parseOwnedPattern(pattern);
    return true;
  } catch {
    return false;
  }
}

function exactOverlapsSubtree(
  exactSegs: readonly string[],
  subtreeDir: readonly string[],
): boolean {
  return (
    segmentsPrefix(exactSegs, subtreeDir) ||
    segmentsPrefix(subtreeDir, exactSegs)
  );
}

function exactOverlapsWildcard(
  exactSegs: readonly string[],
  dir: readonly string[],
  prefix: string,
  suffix: string,
): boolean {
  if (exactSegs.length <= dir.length) {
    return segmentsPrefix(exactSegs, dir);
  }
  return (
    segmentsPrefix(dir, exactSegs) &&
    segmentMatchesWildcard(exactSegs[dir.length], prefix, suffix)
  );
}

function wildcardOverlapsSubtree(
  wildDir: readonly string[],
  prefix: string,
  suffix: string,
  subtreeDir: readonly string[],
): boolean {
  if (wildDir.length < subtreeDir.length) {
    return (
      segmentsPrefix(wildDir, subtreeDir) &&
      segmentMatchesWildcard(subtreeDir[wildDir.length], prefix, suffix)
    );
  }
  return segmentsPrefix(subtreeDir, wildDir);
}

function wildcardOverlapsWildcard(
  dirA: readonly string[],
  pA: string,
  sA: string,
  dirB: readonly string[],
  pB: string,
  sB: string,
): boolean {
  if (dirA.length === dirB.length) {
    return segmentsEqual(dirA, dirB) && wildcardsOverlap(pA, sA, pB, sB);
  }
  if (dirA.length < dirB.length) {
    return (
      segmentsPrefix(dirA, dirB) &&
      segmentMatchesWildcard(dirB[dirA.length], pA, sA)
    );
  }
  return (
    segmentsPrefix(dirB, dirA) &&
    segmentMatchesWildcard(dirA[dirB.length], pB, sB)
  );
}

export function patternsOverlap(
  a: string,
  b: string,
  opts?: PathMatchOptions,
): boolean {
  const caseInsensitive = opts?.caseInsensitive ?? false;
  const pa = parseOwnedPattern(a);
  const pb = parseOwnedPattern(b);

  if (pa.kind === "exact" && pb.kind === "exact") {
    const segA = normalizeSegments(pa.segments, caseInsensitive);
    const segB = normalizeSegments(pb.segments, caseInsensitive);
    return segmentsPrefix(segA, segB) || segmentsPrefix(segB, segA);
  }

  if (pa.kind === "subtree" && pb.kind === "subtree") {
    const dirA = normalizeSegments(pa.dirSegments, caseInsensitive);
    const dirB = normalizeSegments(pb.dirSegments, caseInsensitive);
    return segmentsPrefix(dirA, dirB) || segmentsPrefix(dirB, dirA);
  }

  if (pa.kind === "exact" && pb.kind === "subtree") {
    return exactOverlapsSubtree(
      normalizeSegments(pa.segments, caseInsensitive),
      normalizeSegments(pb.dirSegments, caseInsensitive),
    );
  }

  if (pa.kind === "subtree" && pb.kind === "exact") {
    return exactOverlapsSubtree(
      normalizeSegments(pb.segments, caseInsensitive),
      normalizeSegments(pa.dirSegments, caseInsensitive),
    );
  }

  if (pa.kind === "exact" && pb.kind === "single_dir_wildcard") {
    return exactOverlapsWildcard(
      normalizeSegments(pa.segments, caseInsensitive),
      normalizeSegments(pb.dirSegments, caseInsensitive),
      normalize(pb.prefix, caseInsensitive),
      normalize(pb.suffix, caseInsensitive),
    );
  }

  if (pa.kind === "single_dir_wildcard" && pb.kind === "exact") {
    return exactOverlapsWildcard(
      normalizeSegments(pb.segments, caseInsensitive),
      normalizeSegments(pa.dirSegments, caseInsensitive),
      normalize(pa.prefix, caseInsensitive),
      normalize(pa.suffix, caseInsensitive),
    );
  }

  if (pa.kind === "single_dir_wildcard" && pb.kind === "subtree") {
    return wildcardOverlapsSubtree(
      normalizeSegments(pa.dirSegments, caseInsensitive),
      normalize(pa.prefix, caseInsensitive),
      normalize(pa.suffix, caseInsensitive),
      normalizeSegments(pb.dirSegments, caseInsensitive),
    );
  }

  if (pa.kind === "subtree" && pb.kind === "single_dir_wildcard") {
    return wildcardOverlapsSubtree(
      normalizeSegments(pb.dirSegments, caseInsensitive),
      normalize(pb.prefix, caseInsensitive),
      normalize(pb.suffix, caseInsensitive),
      normalizeSegments(pa.dirSegments, caseInsensitive),
    );
  }

  // Both single_dir_wildcard
  const wa = pa as Extract<ParsedOwnedPattern, { kind: "single_dir_wildcard" }>;
  const wb = pb as Extract<ParsedOwnedPattern, { kind: "single_dir_wildcard" }>;
  return wildcardOverlapsWildcard(
    normalizeSegments(wa.dirSegments, caseInsensitive),
    normalize(wa.prefix, caseInsensitive),
    normalize(wa.suffix, caseInsensitive),
    normalizeSegments(wb.dirSegments, caseInsensitive),
    normalize(wb.prefix, caseInsensitive),
    normalize(wb.suffix, caseInsensitive),
  );
}

export function ownedPathSetsOverlap(
  a: readonly string[],
  b: readonly string[],
  opts?: PathMatchOptions,
): boolean {
  for (const pa of a) {
    for (const pb of b) {
      if (patternsOverlap(pa, pb, opts)) {
        return true;
      }
    }
  }
  return false;
}

export function pathMatchesPattern(
  filePath: string,
  pattern: string,
  opts?: PathMatchOptions,
): boolean {
  const caseInsensitive = opts?.caseInsensitive ?? false;
  const parsed = parseOwnedPattern(pattern);
  const rawSegments = splitCanonicalSegments(filePath);
  if (!rawSegments) return false;

  const fileSegs = normalizeSegments(rawSegments, caseInsensitive);

  if (parsed.kind === "exact") {
    const patSegs = normalizeSegments(parsed.segments, caseInsensitive);
    return segmentsEqual(fileSegs, patSegs);
  }

  if (parsed.kind === "subtree") {
    const dirSegs = normalizeSegments(parsed.dirSegments, caseInsensitive);
    return fileSegs.length > dirSegs.length && segmentsPrefix(dirSegs, fileSegs);
  }

  const dirSegs = normalizeSegments(parsed.dirSegments, caseInsensitive);
  if (fileSegs.length !== dirSegs.length + 1) {
    return false;
  }
  if (!segmentsPrefix(dirSegs, fileSegs)) {
    return false;
  }
  return segmentMatchesWildcard(
    fileSegs[dirSegs.length],
    normalize(parsed.prefix, caseInsensitive),
    normalize(parsed.suffix, caseInsensitive),
  );
}

export function isPathOwned(
  filePath: string,
  ownedPaths: readonly string[],
  opts?: PathMatchOptions,
): boolean {
  for (const pattern of ownedPaths) {
    if (pathMatchesPattern(filePath, pattern, opts)) {
      return true;
    }
  }
  return false;
}

function concretePathCollidesWithPattern(
  fileSegs: readonly string[],
  parsed: ParsedOwnedPattern,
  caseInsensitive: boolean,
): boolean {
  if (parsed.kind === "exact") {
    const patSegs = normalizeSegments(parsed.segments, caseInsensitive);
    return segmentsPrefix(fileSegs, patSegs) || segmentsPrefix(patSegs, fileSegs);
  }
  if (parsed.kind === "subtree") {
    const dirSegs = normalizeSegments(parsed.dirSegments, caseInsensitive);
    return exactOverlapsSubtree(fileSegs, dirSegs);
  }
  return exactOverlapsWildcard(
    fileSegs,
    normalizeSegments(parsed.dirSegments, caseInsensitive),
    normalize(parsed.prefix, caseInsensitive),
    normalize(parsed.suffix, caseInsensitive),
  );
}

export function isPathProtected(
  filePath: string,
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
  opts?: PathMatchOptions,
): boolean {
  const caseInsensitive = opts?.caseInsensitive ?? false;
  const rawSegments = splitCanonicalSegments(filePath);
  if (!rawSegments) return false;
  const fileSegs = normalizeSegments(rawSegments, caseInsensitive);

  for (const pattern of protectedPaths) {
    const parsed = parseOwnedPattern(pattern);
    if (concretePathCollidesWithPattern(fileSegs, parsed, caseInsensitive)) {
      return true;
    }
  }
  return false;
}

export function validateOwnedPaths(
  ownedPaths: readonly string[],
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
  opts?: PathMatchOptions,
): OwnedPathsValidationResult {
  const errors: string[] = [];

  if (!Array.isArray(ownedPaths) || ownedPaths.length === 0) {
    return {
      valid: false,
      errors: ["ownedPaths must contain at least one pattern"],
    };
  }

  for (const prot of protectedPaths) {
    try {
      parseOwnedPattern(prot);
    } catch (err) {
      errors.push(
        `Invalid protectedPaths pattern "${prot}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (errors.length > 0) {
    return { valid: false, errors };
  }

  for (const pattern of ownedPaths) {
    try {
      parseOwnedPattern(pattern);
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
      continue;
    }

    for (const prot of protectedPaths) {
      if (patternsOverlap(pattern, prot, opts)) {
        errors.push(
          `ownedPaths pattern "${pattern}" overlaps protected path "${prot}"`,
        );
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

export function validatePreserveVerifyCachePath(
  p: string,
  protectedPaths: readonly string[] = DEFAULT_PROTECTED_PATHS,
  opts?: PathMatchOptions,
): PreserveVerifyCachePathResult {
  let parsed: ParsedOwnedPattern;
  try {
    parsed = parseOwnedPattern(p);
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (parsed.kind !== "exact") {
    return {
      valid: false,
      error: `Invalid preserveVerifyCachePath "${p}": wildcards are not allowed`,
    };
  }

  for (const prot of protectedPaths) {
    try {
      if (patternsOverlap(p, prot, opts)) {
        return {
          valid: false,
          error: `preserveVerifyCachePath "${p}" overlaps protected path "${prot}"`,
        };
      }
    } catch (err) {
      return {
        valid: false,
        error: `Invalid protectedPaths pattern "${prot}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return { valid: true };
}
