import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "kv-snapshot-store",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_STORE_TS = `export class KVStore {
  private readonly data = new Map<string, string>();

  set(key: string, value: string): void {
    if (!key) {
      throw new RangeError("Key must be a non-empty string");
    }
    this.data.set(key, value);
  }

  get(key: string): string | undefined {
    return this.data.get(key);
  }

  delete(key: string): boolean {
    return this.data.delete(key);
  }

  has(key: string): boolean {
    return this.data.has(key);
  }

  get size(): number {
    return this.data.size;
  }

  entries(): Array<[string, string]> {
    return [...this.data.entries()].sort(([a], [b]) => a.localeCompare(b));
  }
}
`;

const BASELINE_STORE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KVStore } from "../src/store.ts";

describe("KVStore baseline", () => {
  it("sets, gets, deletes, and lists sorted entries", () => {
    const store = new KVStore();
    store.set("b", "2");
    store.set("a", "1");
    assert.equal(store.size, 2);
    assert.equal(store.get("a"), "1");
    assert.deepEqual(store.entries(), [
      ["a", "1"],
      ["b", "2"],
    ]);
    assert.equal(store.delete("a"), true);
    assert.equal(store.has("a"), false);
  });
});
`;

const REF_CODEC_TS = `export function computeChecksum(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function encodeSnapshot(
  entries: ReadonlyArray<readonly [string, string]>,
): string {
  const sorted = [...entries].sort(([a], [b]) => a.localeCompare(b));
  const bodyLines = sorted.map(([key, value]) => JSON.stringify([key, value]));
  const body = bodyLines.join("\\n");
  const checksum = computeChecksum(body);
  const header = JSON.stringify({
    version: 1,
    count: sorted.length,
    checksum,
  });
  return bodyLines.length > 0 ? \`\${header}\\n\${body}\\n\` : \`\${header}\\n\`;
}

export function decodeSnapshot(jsonl: string): Array<[string, string]> {
  const trimmed = jsonl.trim();
  if (!trimmed) {
    throw new Error("Snapshot payload cannot be empty");
  }
  const lines = trimmed.split("\\n");
  let header: unknown;
  try {
    header = JSON.parse(lines[0]!);
  } catch {
    throw new Error("Malformed snapshot header JSON");
  }
  if (
    typeof header !== "object" ||
    header === null ||
    (header as Record<string, unknown>).version !== 1 ||
    typeof (header as Record<string, unknown>).checksum !== "string" ||
    typeof (header as Record<string, unknown>).count !== "number"
  ) {
    throw new Error("Invalid snapshot header fields");
  }

  const bodyLines = lines.slice(1);
  const rec = header as { version: 1; count: number; checksum: string };
  if (bodyLines.length !== rec.count) {
    throw new Error(
      \`Snapshot entry count mismatch: header=\${rec.count}, actual=\${bodyLines.length}\`,
    );
  }

  const actualChecksum = computeChecksum(bodyLines.join("\\n"));
  if (actualChecksum !== rec.checksum) {
    throw new Error(
      \`Snapshot checksum mismatch: expected \${rec.checksum}, got \${actualChecksum}\`,
    );
  }

  const out: Array<[string, string]> = [];
  for (const line of bodyLines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error("Malformed snapshot entry JSON");
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== 2 ||
      typeof parsed[0] !== "string" ||
      typeof parsed[1] !== "string"
    ) {
      throw new Error("Snapshot entry must be a [string, string] tuple");
    }
    out.push([parsed[0], parsed[1]]);
  }
  return out;
}
`;

const REF_CODEC_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  computeChecksum,
  decodeSnapshot,
  encodeSnapshot,
} from "../src/codec.ts";

describe("snapshot codec", () => {
  it("round-trips sorted entries and detects checksum tampering", () => {
    const encoded = encodeSnapshot([
      ["z", "last"],
      ["a", "first"],
    ]);
    assert.deepEqual(decodeSnapshot(encoded), [
      ["a", "first"],
      ["z", "last"],
    ]);
    assert.equal(computeChecksum("abc").length, 8);

    const tampered = encoded.replace("first", "tampered");
    assert.throws(() => decodeSnapshot(tampered), /checksum mismatch/i);
  });
});
`;

const REF_COMPACTOR_TS = `export type LogOperation =
  | { op: "put"; key: string; value: string }
  | { op: "del"; key: string };

export interface CompactedPut {
  op: "put";
  key: string;
  value: string;
}

export function compactOperations(
  ops: readonly LogOperation[],
): CompactedPut[] {
  const live = new Map<string, string>();
  for (const entry of ops) {
    if (entry.op === "put") {
      live.set(entry.key, entry.value);
    } else {
      live.delete(entry.key);
    }
  }

  return [...live.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => ({ op: "put", key, value }));
}
`;

const REF_COMPACTOR_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compactOperations } from "../src/compactor.ts";

describe("compactOperations", () => {
  it("deduplicates overwrites, drops tombstones, and sorts keys", () => {
    const compacted = compactOperations([
      { op: "put", key: "b", value: "v1" },
      { op: "put", key: "a", value: "x" },
      { op: "put", key: "b", value: "v2" },
      { op: "del", key: "a" },
      { op: "put", key: "c", value: "ok" },
    ]);

    assert.deepEqual(compacted, [
      { op: "put", key: "b", value: "v2" },
      { op: "put", key: "c", value: "ok" },
    ]);
  });
});
`;

const REF_STORE_TS = `import { decodeSnapshot, encodeSnapshot } from "./codec.ts";
import { compactOperations } from "./compactor.ts";
import type { LogOperation } from "./compactor.ts";

export class KVStore {
  private readonly data = new Map<string, string>();
  private log: LogOperation[] = [];

  set(key: string, value: string): void {
    if (!key) {
      throw new RangeError("Key must be a non-empty string");
    }
    this.data.set(key, value);
    this.log.push({ op: "put", key, value });
  }

  get(key: string): string | undefined {
    return this.data.get(key);
  }

  delete(key: string): boolean {
    const existed = this.data.delete(key);
    if (existed) {
      this.log.push({ op: "del", key });
    }
    return existed;
  }

  has(key: string): boolean {
    return this.data.has(key);
  }

  get size(): number {
    return this.data.size;
  }

  entries(): Array<[string, string]> {
    return [...this.data.entries()].sort(([a], [b]) => a.localeCompare(b));
  }

  getLogLength(): number {
    return this.log.length;
  }

  compactLog(): number {
    const before = this.log.length;
    this.log = compactOperations(this.log);
    return before - this.log.length;
  }

  exportSnapshot(): string {
    return encodeSnapshot(this.entries());
  }

  importSnapshot(jsonl: string): number {
    const decoded = decodeSnapshot(jsonl);
    this.data.clear();
    this.log = [];
    for (const [key, value] of decoded) {
      this.data.set(key, value);
      this.log.push({ op: "put", key, value });
    }
    return decoded.length;
  }
}
`;

const REF_INDEX_TS = `export { computeChecksum, decodeSnapshot, encodeSnapshot } from "./codec.ts";
export { compactOperations } from "./compactor.ts";
export type { CompactedPut, LogOperation } from "./compactor.ts";
export { KVStore } from "./store.ts";
`;

const REF_SNAPSHOT_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KVStore } from "../src/index.ts";

describe("KVStore snapshot & log compaction integration", () => {
  it("compacts operation history and restores state from checksummed snapshots", () => {
    const store = new KVStore();
    store.set("k2", "old");
    store.set("k1", "temp");
    store.set("k2", "new");
    store.delete("k1");

    assert.equal(store.getLogLength(), 4);
    const removed = store.compactLog();
    assert.equal(removed, 3);
    assert.equal(store.getLogLength(), 1);

    const snap = store.exportSnapshot();
    const restored = new KVStore();
    const count = restored.importSnapshot(snap);
    assert.equal(count, 1);
    assert.deepEqual(restored.entries(), [["k2", "new"]]);
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  compactOperations,
  computeChecksum,
  decodeSnapshot,
  encodeSnapshot,
  KVStore,
} from "../src/index.ts";

describe("grade: KV snapshot & compaction engine", () => {
  it("encodes and decodes checksummed deterministic JSONL snapshots", () => {
    const emptySnap = encodeSnapshot([]);
    assert.deepEqual(decodeSnapshot(emptySnap), []);

    const snap = encodeSnapshot([
      ["beta", "2"],
      ["alpha", "1"],
    ]);
    assert.deepEqual(decodeSnapshot(snap), [
      ["alpha", "1"],
      ["beta", "2"],
    ]);
    assert.equal(computeChecksum("test"), computeChecksum("test"));

    const corrupted = snap.replace('"alpha","1"', '"alpha","999"');
    assert.throws(() => decodeSnapshot(corrupted), /checksum/i);
  });

  it("compacts write-ahead operations removing overwrites and tombstones in key order", () => {
    const compacted = compactOperations([
      { op: "put", key: "z", value: "1" },
      { op: "put", key: "m", value: "1" },
      { op: "put", key: "z", value: "2" },
      { op: "del", key: "m" },
      { op: "put", key: "a", value: "hello" },
    ]);

    assert.deepEqual(compacted, [
      { op: "put", key: "a", value: "hello" },
      { op: "put", key: "z", value: "2" },
    ]);
  });

  it("integrates exportSnapshot, importSnapshot, and compactLog into KVStore", () => {
    const store = new KVStore();
    store.set("user:2", "bob");
    store.set("user:1", "alice-v1");
    store.set("user:1", "alice-v2");
    store.set("tmp", "drop");
    store.delete("tmp");

    assert.equal(store.size, 2);
    assert.equal(store.getLogLength(), 5);
    assert.equal(store.compactLog(), 3);
    assert.equal(store.getLogLength(), 2);

    const payload = store.exportSnapshot();
    const replica = new KVStore();
    replica.set("stale", "removed-on-import");
    assert.equal(replica.importSnapshot(payload), 2);
    assert.equal(replica.has("stale"), false);
    assert.deepEqual(replica.entries(), [
      ["user:1", "alice-v2"],
      ["user:2", "bob"],
    ]);
    assert.equal(replica.getLogLength(), 2);
  });
});
`;

export const detachedReloadScenario: DogfoodScenario = {
  id: "detached-reload",
  title: "KV Snapshot & Compaction Engine over Detached UDS Reload",
  description:
    "Runs a multi-task swarm under `workerExecutionMode: \"rpc_detached\"` over real Unix domain socket IPC, exercising `/reload` (`shutdown()` + `openRun()`), post-reload UDS blackboard read/post, and live `steerTask()` before final integration and hidden grading.",
  goal: [
    "Extend the in-memory KVStore in src/store.ts with checksummed JSONL snapshots and write-ahead log compaction.",
    '1. Create src/codec.ts exporting computeChecksum(text: string): string, encodeSnapshot(entries: ReadonlyArray<readonly [string, string]>): string, and decodeSnapshot(jsonl: string): Array<[string, string]>. encodeSnapshot must sort entries deterministically by key (alphabetical), serialize each entry on its own JSONL line as a JSON tuple [key, value] (e.g. ["alpha","1"]), and prepend a JSONL header line containing version: 1, count, and a deterministic checksum over the body lines. decodeSnapshot must validate the header, count, and checksum and throw an Error mentioning "checksum" on checksum mismatches (as well as throwing on malformed or empty payloads).',
    '2. Create src/compactor.ts exporting compactOperations(ops) for LogOperation = { op: "put"; key: string; value: string } | { op: "del"; key: string }, collapsing put/del history into minimal live { op: "put", key, value } entries sorted alphabetically by key (removing overwritten values and deleted tombstones).',
    "3. Update src/store.ts (preserving existing set/get/delete/has/size/entries behavior) to record put/del operations in an internal log and add getLogLength(): number, compactLog(): number (compacts the log and returns the count of removed entries, i.e. before - after), exportSnapshot(): string, and importSnapshot(jsonl: string): number (replaces current state and resets the log to one put per imported entry, returning the imported entry count). Export the full public API (KVStore, computeChecksum, encodeSnapshot, decodeSnapshot, compactOperations) from src/index.ts with integration tests in test/snapshot.test.ts.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/store.ts": BASELINE_STORE_TS,
    "test/store.test.ts": BASELINE_STORE_TEST_TS,
  },
  perMergeVerifyCommands: ["node --test test/*.test.ts"],
  finalVerifyCommands: ["node --test test/*.test.ts"],
  acceptanceTests: {
    "__grade__/snapshot-store.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: [
    "node --test test/*.test.ts",
    "node --test __grade__/*.test.ts",
  ],
  reference: {
    configOverrides: {
      maxConcurrency: 2,
      workerExecutionMode: "rpc_detached",
    },
    detachedReload: {
      survivingTaskId: "t1",
      waitForIntegratedTaskId: "t0",
      steerMessage:
        "Ensure compactOperations preserves deterministic alphabetical key order and strips tombstones.",
      expectedBlackboardSummary:
        "Snapshot codec uses FNV-1a 32-bit hex checksum header",
      postReloadBlackboardPost: {
        kind: "interface_note",
        summary:
          "Compactor verified post-reload over UDS and applied live steering guidance",
        paths: ["src/compactor.ts"],
      },
    },
    draft: {
      swarmRecommendation: {
        recommended: true,
        rationale:
          "Independent snapshot codec and log compactor modules run concurrently in detached workers before final KVStore and barrel wiring.",
      },
      contractsMarkdown: [
        "# KV Snapshot & Compaction Contract",
        "",
        "## Snapshot Codec (`src/codec.ts`)",
        "- `computeChecksum(text): string` (FNV-1a 32-bit hex).",
        "- `encodeSnapshot(entries): string` (JSONL header `{ version: 1, count, checksum }` + sorted `[key, value]` lines).",
        "- `decodeSnapshot(jsonl): Array<[string, string]>` validates header, entry count, and checksum.",
        "",
        "## Log Compactor (`src/compactor.ts`)",
        "- `compactOperations(ops): CompactedPut[]` collapses put/del history into sorted live puts.",
        "",
        "## Store & Barrel (`src/store.ts`, `src/index.ts`)",
        "- `KVStore` adds `getLogLength()`, `compactLog()`, `exportSnapshot()`, `importSnapshot(jsonl)` while preserving baseline methods.",
      ].join("\n"),
      tasks: [
        {
          id: "t0",
          title: "Implement checksummed JSONL snapshot codec",
          description:
            "Create src/codec.ts with computeChecksum, encodeSnapshot, and decodeSnapshot, plus unit tests in test/codec.test.ts.",
          dependsOn: [],
          ownedPaths: ["src/codec.ts", "test/codec.test.ts"],
          acceptanceCriteria: [
            "encodeSnapshot sorts entries deterministically and embeds a checksum header.",
            "decodeSnapshot throws on malformed payloads or checksum mismatches.",
          ],
        },
        {
          id: "t1",
          title: "Implement write-ahead log compactor",
          description:
            "Create src/compactor.ts exporting compactOperations(ops), plus unit tests in test/compactor.test.ts.",
          dependsOn: [],
          ownedPaths: ["src/compactor.ts", "test/compactor.test.ts"],
          acceptanceCriteria: [
            "compactOperations removes overwritten puts and tombstones and returns keys in alphabetical order.",
          ],
        },
        {
          id: "t2",
          title: "Integrate snapshot & compaction into KVStore and barrel",
          description:
            "Update src/store.ts with getLogLength, compactLog, exportSnapshot, and importSnapshot, export public API from src/index.ts, and add test/snapshot.test.ts.",
          dependsOn: ["t0", "t1"],
          ownedPaths: ["src/store.ts", "src/index.ts", "test/snapshot.test.ts"],
          acceptanceCriteria: [
            "KVStore preserves baseline methods and supports snapshot export/import and log compaction.",
            "src/index.ts exports KVStore, codec helpers, and compactOperations.",
          ],
        },
      ],
      suggestedPerMergeVerifyCommands: ["node --test test/*.test.ts"],
      suggestedFinalVerifyCommands: ["node --test test/*.test.ts"],
      assumptions: [
        "Detached workers communicate with the controller over the per-run Unix domain socket bridge.",
      ],
      risks: [
        "Surviving detached workers must reconnect cleanly after /reload and honor live steering guidance.",
      ],
    },
    steps: [
      {
        taskId: "t0",
        blackboardPosts: [
          {
            kind: "interface_note",
            summary: "Snapshot codec uses FNV-1a 32-bit hex checksum header",
            paths: ["src/codec.ts"],
          },
        ],
        files: {
          "src/codec.ts": REF_CODEC_TS,
          "test/codec.test.ts": REF_CODEC_TEST_TS,
        },
      },
      {
        taskId: "t1",
        blackboardPosts: [
          {
            kind: "discovery",
            summary:
              "Detached compactor worker started over UDS before controller reload",
            paths: ["src/compactor.ts"],
          },
        ],
        files: {
          "src/compactor.ts": REF_COMPACTOR_TS,
          "test/compactor.test.ts": REF_COMPACTOR_TEST_TS,
        },
      },
      {
        taskId: "t2",
        readBlackboard: true,
        files: {
          "src/store.ts": REF_STORE_TS,
          "src/index.ts": REF_INDEX_TS,
          "test/snapshot.test.ts": REF_SNAPSHOT_TEST_TS,
        },
      },
    ],
  },
};
