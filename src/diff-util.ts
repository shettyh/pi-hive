export interface UnifiedDiffOptions {
  oldLabel?: string;
  newLabel?: string;
  contextLines?: number;
}

type DiffOpKind = "equal" | "delete" | "insert";

interface DiffOp {
  kind: DiffOpKind;
  token: string;
}

const MAX_MYERS_EDIT_DISTANCE = 4096;
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/**
 * Splits text into line tokens while preserving each line's trailing "\n"
 * (if present). Keeping the terminator attached ensures lines differing only
 * by trailing newline are naturally treated as distinct edits, matching
 * GNU diff / git diff semantics.
 */
function splitLinesWithTerminator(text: string): string[] {
  if (text.length === 0) return [];
  const tokens: string[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    if (nl === -1) {
      tokens.push(text.slice(start));
      break;
    }
    tokens.push(text.slice(start, nl + 1));
    start = nl + 1;
  }
  return tokens;
}

/**
 * Computes a shortest edit script between `a` and `b` using Myers O((N+M)D)
 * algorithm, falling back safely to a block replacement if edit distance
 * exceeds `MAX_MYERS_EDIT_DISTANCE`.
 */
function myersDiffMiddle(a: readonly string[], b: readonly string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;

  if (n === 0 && m === 0) return [];
  if (n === 0) {
    return b.map((token) => ({ kind: "insert", token }));
  }
  if (m === 0) {
    return a.map((token) => ({ kind: "delete", token }));
  }

  const max = n + m;
  const limit = Math.min(max, MAX_MYERS_EDIT_DISTANCE);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  // trace[d] stores the relevant slice of v from step (d - 1): indices [-(d-1)..(d-1)].
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= limit; d++) {
    if (d > 0) {
      trace.push(v.slice(offset - (d - 1), offset + (d - 1) + 1));
    } else {
      trace.push(new Int32Array(0));
    }

    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (d === 0) {
        x = 0;
      } else if (
        k === -d ||
        (k !== d && v[offset + k - 1] < v[offset + k + 1])
      ) {
        // Move down (insert from b)
        x = v[offset + k + 1];
      } else {
        // Move right (delete from a)
        x = v[offset + k - 1] + 1;
      }

      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }

      v[offset + k] = x;

      if (x === n && y === m) {
        foundD = d;
        break;
      }
    }

    if (foundD !== -1) {
      break;
    }
  }

  if (foundD === -1) {
    // Fallback for extremely large edit distances: replace middle block cleanly.
    const fallback: DiffOp[] = [];
    for (const token of a) {
      fallback.push({ kind: "delete", token });
    }
    for (const token of b) {
      fallback.push({ kind: "insert", token });
    }
    return fallback;
  }

  // Backtrack from (n, m) down to (0, 0).
  const reversed: DiffOp[] = [];
  let x = n;
  let y = m;

  for (let d = foundD; d > 0; d--) {
    const prev = trace[d];
    const base = d - 1;
    const k = x - y;

    let prevK: number;
    if (
      k === -d ||
      (k !== d && prev[k - 1 + base] < prev[k + 1 + base])
    ) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }

    const prevX = prev[prevK + base];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      reversed.push({ kind: "equal", token: a[x - 1] });
      x--;
      y--;
    }

    if (prevK === k + 1) {
      reversed.push({ kind: "insert", token: b[prevY] });
    } else {
      reversed.push({ kind: "delete", token: a[prevX] });
    }

    x = prevX;
    y = prevY;
  }

  while (x > 0 && y > 0) {
    reversed.push({ kind: "equal", token: a[x - 1] });
    x--;
    y--;
  }

  reversed.reverse();
  return reversed;
}

/**
 * Canonicalizes each contiguous non-equal run so deletions precede insertions,
 * matching standard unified diff presentation.
 */
function canonicalizeChangeBlocks(ops: DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].kind === "equal") {
      out.push(ops[i]);
      i++;
      continue;
    }
    const deletes: DiffOp[] = [];
    const inserts: DiffOp[] = [];
    while (i < ops.length && ops[i].kind !== "equal") {
      if (ops[i].kind === "delete") {
        deletes.push(ops[i]);
      } else {
        inserts.push(ops[i]);
      }
      i++;
    }
    out.push(...deletes, ...inserts);
  }
  return out;
}

function diffLineTokens(a: readonly string[], b: readonly string[]): DiffOp[] {
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  const maxSuffix = minLen - prefixLen;
  while (
    suffixLen < maxSuffix &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const ops: DiffOp[] = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({ kind: "equal", token: a[i] });
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);
  ops.push(...myersDiffMiddle(midA, midB));

  for (let i = a.length - suffixLen; i < a.length; i++) {
    ops.push({ kind: "equal", token: a[i] });
  }

  return canonicalizeChangeBlocks(ops);
}

function renderOpLines(op: DiffOp, out: string[]): void {
  const prefix = op.kind === "equal" ? " " : op.kind === "delete" ? "-" : "+";
  if (op.token.endsWith("\n")) {
    out.push(`${prefix}${op.token.slice(0, -1)}`);
  } else {
    out.push(`${prefix}${op.token}`);
    out.push(NO_NEWLINE_MARKER);
  }
}

/**
 * Computes an exact, zero-dependency unified diff between `oldText` and `newText`.
 * Returns `""` when the texts are identical.
 */
export function computeUnifiedDiff(
  oldText: string,
  newText: string,
  opts?: UnifiedDiffOptions,
): string {
  if (oldText === newText) {
    return "";
  }

  const oldLabel = opts?.oldLabel ?? "a/contracts.md";
  const newLabel = opts?.newLabel ?? "b/contracts.md";
  const rawContext = opts?.contextLines;
  const contextLines =
    typeof rawContext === "number" && Number.isFinite(rawContext)
      ? Math.max(0, Math.floor(rawContext))
      : 3;

  const oldTokens = splitLinesWithTerminator(oldText);
  const newTokens = splitLinesWithTerminator(newText);
  const ops = diffLineTokens(oldTokens, newTokens);

  // Locate change op indices and precompute cumulative old/new line positions before each op.
  const changeIndices: number[] = [];
  const oldPosBefore = new Int32Array(ops.length + 1);
  const newPosBefore = new Int32Array(ops.length + 1);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    if (op.kind !== "equal") {
      changeIndices.push(i);
    }
    oldPosBefore[i + 1] = oldPosBefore[i] + (op.kind !== "insert" ? 1 : 0);
    newPosBefore[i + 1] = newPosBefore[i] + (op.kind !== "delete" ? 1 : 0);
  }

  if (changeIndices.length === 0) {
    return "";
  }

  // Group change indices into hunks separated by > 2 * contextLines equal lines.
  const hunks: Array<{ start: number; end: number }> = [];
  let groupFirst = changeIndices[0];
  let groupLast = changeIndices[0];

  for (let idx = 1; idx < changeIndices.length; idx++) {
    const nextChange = changeIndices[idx];
    const gapBetween = nextChange - groupLast - 1;
    if (gapBetween <= contextLines * 2) {
      groupLast = nextChange;
    } else {
      hunks.push({
        start: Math.max(0, groupFirst - contextLines),
        end: Math.min(ops.length - 1, groupLast + contextLines),
      });
      groupFirst = nextChange;
      groupLast = nextChange;
    }
  }
  hunks.push({
    start: Math.max(0, groupFirst - contextLines),
    end: Math.min(ops.length - 1, groupLast + contextLines),
  });

  const lines: string[] = [`--- ${oldLabel}`, `+++ ${newLabel}`];

  for (const hunk of hunks) {
    const o0 = oldPosBefore[hunk.start];
    const n0 = newPosBefore[hunk.start];
    const oldCount = oldPosBefore[hunk.end + 1] - o0;
    const newCount = newPosBefore[hunk.end + 1] - n0;

    const oldStart = oldCount === 0 ? o0 : o0 + 1;
    const newStart = newCount === 0 ? n0 : n0 + 1;

    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (let i = hunk.start; i <= hunk.end; i++) {
      renderOpLines(ops[i], lines);
    }
  }

  return `${lines.join("\n")}\n`;
}
