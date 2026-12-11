import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "plugin-metrics-pipeline",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_REGISTRY_TS = `export interface RegisteredMetricInfo {
  name: string;
  kind: string;
}

export class MetricsRegistry {
  private readonly entries = new Map<string, RegisteredMetricInfo>();

  register(name: string, kind: string): void {
    if (!name || typeof name !== "string") {
      throw new RangeError("Metric name must be a non-empty string");
    }
    if (this.entries.has(name)) {
      throw new Error(\`Metric "\${name}" is already registered\`);
    }
    this.entries.set(name, { name, kind });
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  listNames(): string[] {
    return [...this.entries.keys()].sort();
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MetricsRegistry } from "../src/registry.ts";

describe("MetricsRegistry baseline", () => {
  it("registers, lists, and clears metric names", () => {
    const registry = new MetricsRegistry();
    assert.equal(registry.size, 0);

    registry.register("http_requests_total", "counter");
    registry.register("http_duration_seconds", "histogram");

    assert.equal(registry.size, 2);
    assert.equal(registry.has("http_requests_total"), true);
    assert.deepEqual(registry.listNames(), [
      "http_duration_seconds",
      "http_requests_total",
    ]);

    assert.throws(() => registry.register("http_requests_total", "counter"));

    registry.clear();
    assert.equal(registry.size, 0);
  });
});
`;

const REF_TYPES_TS = `export type MetricLabels = Record<string, string>;

export type MetricKind = "counter" | "histogram";

export interface CounterOptions {
  name: string;
  help: string;
  labels?: MetricLabels;
}

export interface HistogramOptions {
  name: string;
  help: string;
  buckets?: readonly number[];
  labels?: MetricLabels;
}

export interface CounterSnapshot {
  kind: "counter";
  name: string;
  help: string;
  labels: MetricLabels;
  value: number;
}

export interface HistogramBucket {
  le: number;
  count: number;
}

export interface HistogramSnapshot {
  kind: "histogram";
  name: string;
  help: string;
  labels: MetricLabels;
  buckets: HistogramBucket[];
  sum: number;
  count: number;
}

export type MetricSnapshot = CounterSnapshot | HistogramSnapshot;

export interface MetricCollector {
  readonly name: string;
  readonly kind: MetricKind;
  snapshot(): MetricSnapshot;
  reset(): void;
}
`;

const REF_COUNTER_TS = `import type {
  CounterOptions,
  CounterSnapshot,
  MetricCollector,
  MetricLabels,
} from "../types.ts";

export interface CounterMetric extends MetricCollector {
  readonly kind: "counter";
  inc(delta?: number): number;
  value(): number;
  snapshot(): CounterSnapshot;
}

function validateName(name: string): void {
  if (!name || !/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(name)) {
    throw new RangeError(\`Invalid metric name "\${name}"\`);
  }
}

export function createCounter(options: CounterOptions): CounterMetric {
  validateName(options.name);
  const labels: MetricLabels = { ...(options.labels ?? {}) };
  let total = 0;

  return {
    name: options.name,
    kind: "counter",
    inc(delta = 1): number {
      if (!Number.isFinite(delta) || delta < 0) {
        throw new RangeError(
          \`Counter delta must be a finite non-negative number, got \${String(delta)}\`,
        );
      }
      total += delta;
      return total;
    },
    value(): number {
      return total;
    },
    snapshot(): CounterSnapshot {
      return {
        kind: "counter",
        name: options.name,
        help: options.help,
        labels: { ...labels },
        value: total,
      };
    },
    reset(): void {
      total = 0;
    },
  };
}
`;

const REF_COUNTER_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createCounter } from "../src/collectors/counter.ts";

describe("createCounter", () => {
  it("increments, snapshots, and resets", () => {
    const counter = createCounter({
      name: "jobs_processed_total",
      help: "Total processed jobs",
      labels: { worker: "alpha" },
    });

    assert.equal(counter.value(), 0);
    assert.equal(counter.inc(), 1);
    assert.equal(counter.inc(4), 5);
    assert.deepEqual(counter.snapshot(), {
      kind: "counter",
      name: "jobs_processed_total",
      help: "Total processed jobs",
      labels: { worker: "alpha" },
      value: 5,
    });

    counter.reset();
    assert.equal(counter.value(), 0);
  });

  it("rejects negative or non-finite increments", () => {
    const counter = createCounter({ name: "errors_total", help: "Errors" });
    assert.throws(() => counter.inc(-1), RangeError);
    assert.throws(() => counter.inc(Number.NaN), RangeError);
    assert.throws(() => counter.inc(Number.POSITIVE_INFINITY), RangeError);
  });
});
`;

const REF_HISTOGRAM_TS = `import type {
  HistogramBucket,
  HistogramOptions,
  HistogramSnapshot,
  MetricCollector,
  MetricLabels,
} from "../types.ts";

export const DEFAULT_HISTOGRAM_BUCKETS: readonly number[] = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
]);

export interface HistogramMetric extends MetricCollector {
  readonly kind: "histogram";
  observe(value: number): void;
  snapshot(): HistogramSnapshot;
}

function normalizeBuckets(raw?: readonly number[]): number[] {
  const source = raw && raw.length > 0 ? raw : DEFAULT_HISTOGRAM_BUCKETS;
  const unique = new Set<number>();
  for (const bound of source) {
    if (!Number.isFinite(bound)) {
      throw new RangeError(\`Histogram bucket bound must be finite, got \${String(bound)}\`);
    }
    unique.add(bound);
  }
  return [...unique].sort((a, b) => a - b);
}

export function createHistogram(options: HistogramOptions): HistogramMetric {
  if (!options.name || !/^[a-zA-Z_:][a-zA-Z0-9_:]*$/.test(options.name)) {
    throw new RangeError(\`Invalid metric name "\${options.name}"\`);
  }
  const labels: MetricLabels = { ...(options.labels ?? {}) };
  const bounds = normalizeBuckets(options.buckets);
  let bucketCounts = new Array<number>(bounds.length).fill(0);
  let sum = 0;
  let count = 0;

  return {
    name: options.name,
    kind: "histogram",
    observe(value: number): void {
      if (!Number.isFinite(value)) {
        throw new RangeError(
          \`Histogram observation must be a finite number, got \${String(value)}\`,
        );
      }
      sum += value;
      count += 1;
      for (let i = 0; i < bounds.length; i++) {
        if (value <= bounds[i]) {
          bucketCounts[i] += 1;
        }
      }
    },
    snapshot(): HistogramSnapshot {
      const buckets: HistogramBucket[] = bounds.map((le, idx) => ({
        le,
        count: bucketCounts[idx],
      }));
      return {
        kind: "histogram",
        name: options.name,
        help: options.help,
        labels: { ...labels },
        buckets,
        sum,
        count,
      };
    },
    reset(): void {
      bucketCounts = new Array<number>(bounds.length).fill(0);
      sum = 0;
      count = 0;
    },
  };
}
`;

const REF_HISTOGRAM_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createHistogram } from "../src/collectors/histogram.ts";

describe("createHistogram", () => {
  it("tracks cumulative buckets, sum, and count", () => {
    const hist = createHistogram({
      name: "request_latency_seconds",
      help: "Request latency",
      buckets: [0.5, 0.1, 0.5, 1.0],
      labels: { route: "/api" },
    });

    hist.observe(0.05);
    hist.observe(0.25);
    hist.observe(2.0);

    assert.deepEqual(hist.snapshot(), {
      kind: "histogram",
      name: "request_latency_seconds",
      help: "Request latency",
      labels: { route: "/api" },
      buckets: [
        { le: 0.1, count: 1 },
        { le: 0.5, count: 2 },
        { le: 1.0, count: 2 },
      ],
      sum: 2.3,
      count: 3,
    });

    hist.reset();
    assert.equal(hist.snapshot().count, 0);
    assert.equal(hist.snapshot().sum, 0);
  });

  it("rejects non-finite observations", () => {
    const hist = createHistogram({ name: "lat", help: "Latency" });
    assert.throws(() => hist.observe(Number.NaN), RangeError);
  });
});
`;

const REF_PROM_TS = `import type { MetricLabels, MetricSnapshot } from "../types.ts";

function escapeHelp(text: string): string {
  return text.replace(/\\\\/g, "\\\\\\\\").replace(/\\n/g, "\\\\n");
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\\\/g, "\\\\\\\\")
    .replace(/"/g, '\\\\"')
    .replace(/\\n/g, "\\\\n");
}

function formatLabels(
  labels: MetricLabels,
  extra?: readonly [string, string][],
): string {
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (extra) {
    for (const pair of extra) {
      entries.push(pair);
    }
  }
  if (entries.length === 0) return "";
  const formatted = entries.map(
    ([key, val]) => \`\${key}="\${escapeLabelValue(val)}"\`,
  );
  return \`{\${formatted.join(",")}}\`;
}

export function formatPrometheus(snapshots: readonly MetricSnapshot[]): string {
  if (snapshots.length === 0) return "";

  const blocks: string[] = [];
  for (const snap of snapshots) {
    const lines: string[] = [
      \`# HELP \${snap.name} \${escapeHelp(snap.help)}\`,
      \`# TYPE \${snap.name} \${snap.kind}\`,
    ];

    if (snap.kind === "counter") {
      lines.push(\`\${snap.name}\${formatLabels(snap.labels)} \${snap.value}\`);
    } else {
      for (const bucket of snap.buckets) {
        const labelStr = formatLabels(snap.labels, [["le", String(bucket.le)]]);
        lines.push(\`\${snap.name}_bucket\${labelStr} \${bucket.count}\`);
      }
      const infLabels = formatLabels(snap.labels, [["le", "+Inf"]]);
      lines.push(\`\${snap.name}_bucket\${infLabels} \${snap.count}\`);
      const baseLabels = formatLabels(snap.labels);
      lines.push(\`\${snap.name}_sum\${baseLabels} \${snap.sum}\`);
      lines.push(\`\${snap.name}_count\${baseLabels} \${snap.count}\`);
    }

    blocks.push(lines.join("\\n"));
  }

  return \`\${blocks.join("\\n\\n")}\\n\`;
}
`;

const REF_PROM_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatPrometheus } from "../src/formatters/prom.ts";

describe("formatPrometheus", () => {
  it("formats counter and histogram snapshots with sorted escaped labels", () => {
    const text = formatPrometheus([
      {
        kind: "counter",
        name: "http_requests_total",
        help: "Total HTTP requests",
        labels: { status: "200", method: "GET" },
        value: 42,
      },
    ]);

    assert.equal(
      text,
      [
        "# HELP http_requests_total Total HTTP requests",
        "# TYPE http_requests_total counter",
        'http_requests_total{method="GET",status="200"} 42',
        "",
      ].join("\\n"),
    );
  });

  it("returns empty string for empty snapshot list", () => {
    assert.equal(formatPrometheus([]), "");
  });
});
`;

const REF_REGISTRY_TS = `import type { MetricCollector, MetricSnapshot } from "./types.ts";
import { formatPrometheus } from "./formatters/prom.ts";

export interface RegisteredMetricInfo {
  name: string;
  kind: string;
}

export class MetricsRegistry {
  private readonly entries = new Map<string, RegisteredMetricInfo>();
  private readonly collectors = new Map<string, MetricCollector>();

  register(name: string, kind: string): void {
    if (!name || typeof name !== "string") {
      throw new RangeError("Metric name must be a non-empty string");
    }
    if (this.entries.has(name)) {
      throw new Error(\`Metric "\${name}" is already registered\`);
    }
    this.entries.set(name, { name, kind });
  }

  registerCollector<T extends MetricCollector>(collector: T): T {
    this.register(collector.name, collector.kind);
    this.collectors.set(collector.name, collector);
    return collector;
  }

  getCollector(name: string): MetricCollector | undefined {
    return this.collectors.get(name);
  }

  collectAll(): MetricSnapshot[] {
    return [...this.collectors.keys()]
      .sort()
      .map((name) => this.collectors.get(name)!.snapshot());
  }

  toPrometheus(): string {
    return formatPrometheus(this.collectAll());
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  listNames(): string[] {
    return [...this.entries.keys()].sort();
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
    this.collectors.clear();
  }
}
`;

const REF_INDEX_TS = `export type {
  CounterOptions,
  CounterSnapshot,
  HistogramBucket,
  HistogramOptions,
  HistogramSnapshot,
  MetricCollector,
  MetricKind,
  MetricLabels,
  MetricSnapshot,
} from "./types.ts";

export { createCounter } from "./collectors/counter.ts";
export type { CounterMetric } from "./collectors/counter.ts";

export {
  createHistogram,
  DEFAULT_HISTOGRAM_BUCKETS,
} from "./collectors/histogram.ts";
export type { HistogramMetric } from "./collectors/histogram.ts";

export { formatPrometheus } from "./formatters/prom.ts";

export { MetricsRegistry } from "./registry.ts";
export type { RegisteredMetricInfo } from "./registry.ts";
`;

const REF_PIPELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createCounter,
  createHistogram,
  formatPrometheus,
  MetricsRegistry,
} from "../src/index.ts";

describe("metrics pipeline integration", () => {
  it("collects and formats registered collectors via MetricsRegistry", () => {
    const registry = new MetricsRegistry();
    const requests = registry.registerCollector(
      createCounter({
        name: "api_requests_total",
        help: "API request count",
        labels: { service: "billing" },
      }),
    );
    const latency = registry.registerCollector(
      createHistogram({
        name: "api_latency_seconds",
        help: "API latency",
        buckets: [0.1, 0.5],
      }),
    );

    requests.inc(3);
    latency.observe(0.08);
    latency.observe(0.4);

    const output = registry.toPrometheus();
    assert.equal(output, formatPrometheus(registry.collectAll()));
    assert.match(output, /api_requests_total\\{service="billing"\\} 3/);
    assert.match(output, /api_latency_seconds_bucket\\{le="\\+Inf"\\} 2/);
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createCounter,
  createHistogram,
  formatPrometheus,
  MetricsRegistry,
} from "../src/index.ts";

describe("grade: plugin metrics pipeline", () => {
  it("exports createCounter with validation, snapshot, and reset", () => {
    const c = createCounter({
      name: "events_total",
      help: "Total events",
      labels: { z: "last", a: 'quoted "val"' },
    });
    assert.equal(c.kind, "counter");
    assert.equal(c.inc(), 1);
    assert.equal(c.inc(2.5), 3.5);
    assert.equal(c.value(), 3.5);
    assert.throws(() => c.inc(-0.1), RangeError);
    assert.throws(() => c.inc(Number.NaN), RangeError);

    const snap = c.snapshot();
    assert.equal(snap.kind, "counter");
    assert.equal(snap.value, 3.5);
    assert.deepEqual(snap.labels, { z: "last", a: 'quoted "val"' });

    c.reset();
    assert.equal(c.value(), 0);
  });

  it("exports createHistogram with sorted deduplicated cumulative buckets", () => {
    const h = createHistogram({
      name: "db_query_seconds",
      help: "Database query duration",
      buckets: [1.0, 0.2, 0.2, 0.5],
      labels: { db: "primary" },
    });
    h.observe(0.15);
    h.observe(0.5);
    h.observe(1.5);

    const snap = h.snapshot();
    assert.equal(snap.kind, "histogram");
    assert.deepEqual(snap.buckets, [
      { le: 0.2, count: 1 },
      { le: 0.5, count: 2 },
      { le: 1.0, count: 2 },
    ]);
    assert.equal(snap.count, 3);
    assert.ok(Math.abs(snap.sum - 2.15) < 1e-12);

    assert.throws(() => h.observe(Number.POSITIVE_INFINITY), RangeError);

    h.reset();
    assert.equal(h.snapshot().count, 0);
    assert.equal(h.snapshot().sum, 0);
  });

  it("formats Prometheus exposition text with sorted labels and histogram suffixes", () => {
    const c = createCounter({
      name: "jobs_total",
      help: "Total jobs",
      labels: { region: "us-east", env: "prod" },
    });
    c.inc(7);

    const h = createHistogram({
      name: "job_seconds",
      help: "Job runtime",
      buckets: [0.5, 2],
      labels: { queue: "mail" },
    });
    h.observe(0.25);
    h.observe(3);

    const text = formatPrometheus([c.snapshot(), h.snapshot()]);
    assert.ok(text.includes("# HELP jobs_total Total jobs"));
    assert.ok(text.includes("# TYPE jobs_total counter"));
    assert.ok(text.includes('jobs_total{env="prod",region="us-east"} 7'));
    assert.ok(text.includes("# TYPE job_seconds histogram"));
    assert.ok(text.includes('job_seconds_bucket{queue="mail",le="0.5"} 1'));
    assert.ok(text.includes('job_seconds_bucket{queue="mail",le="2"} 1'));
    assert.ok(text.includes('job_seconds_bucket{queue="mail",le="+Inf"} 2'));
    assert.ok(text.includes('job_seconds_sum{queue="mail"} 3.25'));
    assert.ok(text.includes('job_seconds_count{queue="mail"} 2'));
    assert.equal(formatPrometheus([]), "");
  });

  it("integrates collectors into MetricsRegistry while preserving baseline API", () => {
    const registry = new MetricsRegistry();
    registry.register("legacy_gauge", "gauge");
    assert.equal(registry.has("legacy_gauge"), true);

    const counter = registry.registerCollector(
      createCounter({ name: "alpha_total", help: "Alpha count" }),
    );
    const hist = registry.registerCollector(
      createHistogram({ name: "beta_seconds", help: "Beta duration", buckets: [1] }),
    );
    counter.inc(2);
    hist.observe(0.5);

    assert.equal(registry.size, 3);
    assert.equal(registry.getCollector("alpha_total"), counter);
    assert.equal(registry.collectAll().length, 2);

    const prom = registry.toPrometheus();
    assert.ok(prom.includes("alpha_total 2"));
    assert.ok(prom.includes('beta_seconds_bucket{le="+Inf"} 1'));
  });
});
`;

export const waveFanoutScenario: DogfoodScenario = {
  id: "wave-fanout",
  title: "Plugin Metrics Pipeline",
  description:
    "Wave-0 shared types followed by a 3-way parallel fan-out (counter collector, histogram collector, Prometheus formatter) and final registry/barrel wiring.",
  goal: [
    "Build a zero-dependency TypeScript metrics pipeline on top of the existing MetricsRegistry.",
    "1. Define shared types in src/types.ts: MetricLabels, MetricKind, CounterOptions, HistogramOptions, CounterSnapshot, HistogramBucket, HistogramSnapshot, MetricSnapshot, and MetricCollector.",
    "2. Implement src/collectors/counter.ts exporting createCounter(options) with inc(delta?), value(), snapshot(), reset(), rejecting negative or non-finite deltas with RangeError.",
    "3. Implement src/collectors/histogram.ts exporting createHistogram(options) with observe(value), snapshot(), reset(), sorted deduplicated cumulative buckets, sum, and count, rejecting non-finite observations with RangeError.",
    "4. Implement src/formatters/prom.ts exporting formatPrometheus(snapshots) rendering standard Prometheus text exposition format with sorted escaped labels, histogram _bucket (including +Inf), _sum, and _count lines.",
    "5. Update src/registry.ts (preserving existing register/has/listNames/size/clear behavior while adding registerCollector, getCollector, collectAll, and toPrometheus) and export createCounter, createHistogram, formatPrometheus, MetricsRegistry, and shared types from src/index.ts.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/registry.ts": BASELINE_REGISTRY_TS,
    "test/baseline.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["node --test test/*.test.ts"],
  finalVerifyCommands: ["node --test test/*.test.ts"],
  acceptanceTests: {
    "__grade__/metrics-pipeline.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: [
    "node --test test/*.test.ts",
    "node --test __grade__/*.test.ts",
  ],
  reference: {
    draft: {
      swarmRecommendation: {
        recommended: true,
        rationale:
          "Shared metric types unlock 3 independent parallel modules (counter, histogram, Prometheus formatter) before final registry and barrel wiring.",
      },
      contractsMarkdown: [
        "# Plugin Metrics Pipeline Contract",
        "",
        "## Shared Types (`src/types.ts`)",
        "- `MetricLabels = Record<string, string>`",
        "- `MetricKind = \"counter\" | \"histogram\"`",
        "- `CounterSnapshot`, `HistogramBucket`, `HistogramSnapshot`, `MetricSnapshot`, `MetricCollector`",
        "",
        "## Parallel Modules (Wave 1)",
        "- `src/collectors/counter.ts`: `createCounter(options)` -> `CounterMetric` (`inc`, `value`, `snapshot`, `reset`).",
        "- `src/collectors/histogram.ts`: `createHistogram(options)` -> `HistogramMetric` (`observe`, `snapshot`, `reset`).",
        "- `src/formatters/prom.ts`: `formatPrometheus(snapshots)` -> Prometheus text format.",
        "",
        "## Wiring (Wave 2)",
        "- `src/registry.ts`: backwards-compatible `MetricsRegistry` + `registerCollector`, `getCollector`, `collectAll`, `toPrometheus`.",
        "- `src/index.ts`: exports `createCounter`, `createHistogram`, `formatPrometheus`, `MetricsRegistry`, and shared types.",
      ].join("\n"),
      tasks: [
        {
          id: "t0",
          title: "Define shared metric types",
          description:
            "Create src/types.ts with shared snapshot, label, options, and MetricCollector interfaces.",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: [
            "src/types.ts exports MetricLabels, MetricKind, CounterOptions, HistogramOptions, CounterSnapshot, HistogramBucket, HistogramSnapshot, MetricSnapshot, and MetricCollector.",
            "All existing baseline tests continue to pass.",
          ],
        },
        {
          id: "t1",
          title: "Implement counter collector",
          description:
            "Implement createCounter in src/collectors/counter.ts and unit tests in test/counter.test.ts.",
          dependsOn: ["t0"],
          ownedPaths: ["src/collectors/counter.ts", "test/counter.test.ts"],
          acceptanceCriteria: [
            "createCounter supports inc(delta?), value(), snapshot(), and reset().",
            "Negative or non-finite deltas throw RangeError.",
          ],
        },
        {
          id: "t2",
          title: "Implement histogram collector",
          description:
            "Implement createHistogram in src/collectors/histogram.ts and unit tests in test/histogram.test.ts.",
          dependsOn: ["t0"],
          ownedPaths: ["src/collectors/histogram.ts", "test/histogram.test.ts"],
          acceptanceCriteria: [
            "createHistogram normalizes buckets (deduplicated ascending), tracks cumulative bucket counts, sum, and count.",
            "Non-finite observations throw RangeError.",
          ],
        },
        {
          id: "t3",
          title: "Implement Prometheus text formatter",
          description:
            "Implement formatPrometheus in src/formatters/prom.ts and unit tests in test/prom.test.ts.",
          dependsOn: ["t0"],
          ownedPaths: ["src/formatters/prom.ts", "test/prom.test.ts"],
          acceptanceCriteria: [
            "formatPrometheus outputs HELP/TYPE headers, sorted escaped labels, counter values, and histogram _bucket (+Inf), _sum, _count lines.",
            "Empty snapshot array formats to empty string.",
          ],
        },
        {
          id: "t4",
          title: "Wire registry collector methods and public barrel",
          description:
            "Extend src/registry.ts with collector registration/formatting while preserving baseline methods, and export the full public API from src/index.ts with integration tests.",
          dependsOn: ["t1", "t2", "t3"],
          ownedPaths: ["src/registry.ts", "src/index.ts", "test/pipeline.test.ts"],
          acceptanceCriteria: [
            "src/index.ts exports createCounter, createHistogram, formatPrometheus, and MetricsRegistry.",
            "MetricsRegistry keeps register/has/listNames/size/clear backwards-compatible and adds registerCollector, getCollector, collectAll, and toPrometheus.",
          ],
        },
      ],
      suggestedPerMergeVerifyCommands: ["node --test test/*.test.ts"],
      suggestedFinalVerifyCommands: ["node --test test/*.test.ts"],
      assumptions: [
        "Node >= 24 native TypeScript execution with explicit .ts import extensions.",
      ],
      risks: [
        "Label sorting and escaping in Prometheus output must be deterministic across snapshots.",
      ],
    },
    steps: [
      {
        taskId: "t0",
        files: {
          "src/types.ts": REF_TYPES_TS,
        },
      },
      {
        taskId: "t1",
        files: {
          "src/collectors/counter.ts": REF_COUNTER_TS,
          "test/counter.test.ts": REF_COUNTER_TEST_TS,
        },
      },
      {
        taskId: "t2",
        files: {
          "src/collectors/histogram.ts": REF_HISTOGRAM_TS,
          "test/histogram.test.ts": REF_HISTOGRAM_TEST_TS,
        },
      },
      {
        taskId: "t3",
        files: {
          "src/formatters/prom.ts": REF_PROM_TS,
          "test/prom.test.ts": REF_PROM_TEST_TS,
        },
      },
      {
        taskId: "t4",
        files: {
          "src/registry.ts": REF_REGISTRY_TS,
          "src/index.ts": REF_INDEX_TS,
          "test/pipeline.test.ts": REF_PIPELINE_TEST_TS,
        },
      },
    ],
  },
};
