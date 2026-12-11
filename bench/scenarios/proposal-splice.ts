import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "event-bus-v2",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_EVENTS_TS = `export interface EventEnvelope<T = Record<string, unknown>> {
  type: string;
  payload: T;
  timestamp: number;
}

export function createEvent<T = Record<string, unknown>>(
  type: string,
  payload: T,
  timestamp = Date.now(),
): EventEnvelope<T> {
  if (!type || !type.trim()) {
    throw new RangeError("Event type must be a non-empty string");
  }
  return {
    type,
    payload,
    timestamp,
  };
}
`;

const BASELINE_DISPATCHER_TS = `import type { EventEnvelope } from "./events.ts";

export type EventListener = (event: EventEnvelope) => void;

export class EventDispatcher {
  private readonly listeners = new Map<string, EventListener[]>();
  private readonly delivered: EventEnvelope[] = [];

  on(type: string, listener: EventListener): () => void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
    return () => {
      const current = this.listeners.get(type);
      if (!current) return;
      const idx = current.indexOf(listener);
      if (idx >= 0) current.splice(idx, 1);
    };
  }

  emit(event: EventEnvelope): number {
    this.delivered.push(event);
    const list = this.listeners.get(event.type) ?? [];
    for (const listener of list) {
      listener(event);
    }
    return list.length;
  }

  history(): EventEnvelope[] {
    return [...this.delivered];
  }
}
`;

const BASELINE_ANALYTICS_TS = `import type { EventEnvelope } from "./events.ts";

export class AnalyticsTracker {
  private readonly counts = new Map<string, number>();
  private latestTimestamp: number | null = null;

  record(event: EventEnvelope): void {
    this.counts.set(event.type, (this.counts.get(event.type) ?? 0) + 1);
    if (this.latestTimestamp === null || event.timestamp > this.latestTimestamp) {
      this.latestTimestamp = event.timestamp;
    }
  }

  countByType(type: string): number {
    return this.counts.get(type) ?? 0;
  }

  getLatestTimestamp(): number | null {
    return this.latestTimestamp;
  }
}
`;

const BASELINE_INDEX_TS = `export { createEvent } from "./events.ts";
export type { EventEnvelope } from "./events.ts";
export { EventDispatcher } from "./dispatcher.ts";
export type { EventListener } from "./dispatcher.ts";
export { AnalyticsTracker } from "./analytics.ts";
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AnalyticsTracker,
  createEvent,
  EventDispatcher,
} from "../src/index.ts";

describe("event bus baseline", () => {
  it("creates, dispatches, and counts events", () => {
    const dispatcher = new EventDispatcher();
    const analytics = new AnalyticsTracker();
    const seen: string[] = [];

    dispatcher.on("user.login", (ev) => {
      seen.push(ev.type);
      analytics.record(ev);
    });

    const event = createEvent("user.login", { userId: "u1" }, 1700000000000);
    assert.equal(dispatcher.emit(event), 1);
    assert.deepEqual(seen, ["user.login"]);
    assert.equal(analytics.countByType("user.login"), 1);
    assert.equal(analytics.getLatestTimestamp(), 1700000000000);
  });
});
`;

const REF_EVENTS_TS = `export interface EventEnvelope<T = Record<string, unknown>> {
  schemaVersion: 2;
  type: string;
  payload: T;
  correlationId: string;
  emittedAt: string;
  timestamp: number;
}

export interface CreateEventOptions {
  correlationId?: string;
  timestamp?: number;
  emittedAt?: string;
}

let autoSeq = 0;

export function createEvent<T = Record<string, unknown>>(
  type: string,
  payload: T,
  timestampOrOptions?: number | CreateEventOptions,
): EventEnvelope<T> {
  if (!type || !type.trim()) {
    throw new RangeError("Event type must be a non-empty string");
  }

  const opts: CreateEventOptions =
    typeof timestampOrOptions === "number"
      ? { timestamp: timestampOrOptions }
      : (timestampOrOptions ?? {});

  let timestamp: number;
  let emittedAt: string;
  if (opts.emittedAt !== undefined) {
    const parsed = Date.parse(opts.emittedAt);
    if (!Number.isFinite(parsed)) {
      throw new RangeError(\`Invalid ISO emittedAt timestamp "\${opts.emittedAt}"\`);
    }
    timestamp = opts.timestamp ?? parsed;
    emittedAt = new Date(parsed).toISOString();
  } else {
    timestamp = opts.timestamp ?? Date.now();
    if (!Number.isFinite(timestamp)) {
      throw new RangeError(\`Invalid numeric timestamp "\${String(timestamp)}"\`);
    }
    emittedAt = new Date(timestamp).toISOString();
  }

  const correlationId =
    opts.correlationId?.trim() || \`corr-\${timestamp}-\${++autoSeq}\`;

  return {
    schemaVersion: 2,
    type,
    payload,
    correlationId,
    emittedAt,
    timestamp,
  };
}
`;

const REF_DISPATCHER_TS = `import { createEvent } from "./events.ts";
import type { EventEnvelope } from "./events.ts";

export type EventListener = (event: EventEnvelope) => void;

export class EventDispatcher {
  private readonly listeners = new Map<string, EventListener[]>();
  private readonly wildcardListeners: EventListener[] = [];
  private readonly delivered: EventEnvelope[] = [];

  on(type: string, listener: EventListener): () => void {
    if (type === "*") {
      this.wildcardListeners.push(listener);
      return () => {
        const idx = this.wildcardListeners.indexOf(listener);
        if (idx >= 0) this.wildcardListeners.splice(idx, 1);
      };
    }

    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
    return () => {
      const current = this.listeners.get(type);
      if (!current) return;
      const idx = current.indexOf(listener);
      if (idx >= 0) current.splice(idx, 1);
    };
  }

  emit(event: EventEnvelope): number {
    this.delivered.push(event);
    const typed = this.listeners.get(event.type) ?? [];
    for (const listener of typed) {
      listener(event);
    }
    for (const listener of this.wildcardListeners) {
      listener(event);
    }
    return typed.length + this.wildcardListeners.length;
  }

  emitWithCorrelation<T extends Record<string, unknown>>(
    type: string,
    payload: T,
    correlationId: string,
    timestamp = Date.now(),
  ): EventEnvelope<T> {
    if (!correlationId || !correlationId.trim()) {
      throw new RangeError("correlationId must be a non-empty string");
    }
    const event = createEvent(type, payload, { correlationId, timestamp });
    this.emit(event);
    return event;
  }

  listByCorrelationId(correlationId: string): EventEnvelope[] {
    return this.delivered.filter(
      (event) => event.correlationId === correlationId,
    );
  }

  history(): EventEnvelope[] {
    return [...this.delivered];
  }
}
`;

const REF_ANALYTICS_TS = `import type { EventEnvelope } from "./events.ts";

export interface AnalyticsSummary {
  schemaVersion: 2;
  totalEvents: number;
  countsByType: Record<string, number>;
  uniqueCorrelationIds: number;
  latestEmittedAt: string | null;
}

export class AnalyticsTracker {
  private readonly counts = new Map<string, number>();
  private readonly byCorrelation = new Map<string, EventEnvelope[]>();
  private totalEvents = 0;
  private latestTimestamp: number | null = null;
  private latestEmittedAt: string | null = null;

  record(event: EventEnvelope): void {
    this.totalEvents++;
    this.counts.set(event.type, (this.counts.get(event.type) ?? 0) + 1);

    const group = this.byCorrelation.get(event.correlationId) ?? [];
    group.push(event);
    this.byCorrelation.set(event.correlationId, group);

    if (this.latestTimestamp === null || event.timestamp >= this.latestTimestamp) {
      this.latestTimestamp = event.timestamp;
      this.latestEmittedAt = event.emittedAt;
    }
  }

  countByType(type: string): number {
    return this.counts.get(type) ?? 0;
  }

  getLatestTimestamp(): number | null {
    return this.latestTimestamp;
  }

  getByCorrelationId(correlationId: string): EventEnvelope[] {
    return [...(this.byCorrelation.get(correlationId) ?? [])];
  }

  summarize(): AnalyticsSummary {
    const countsByType: Record<string, number> = {};
    for (const [type, count] of [...this.counts.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      countsByType[type] = count;
    }

    return {
      schemaVersion: 2,
      totalEvents: this.totalEvents,
      countsByType,
      uniqueCorrelationIds: this.byCorrelation.size,
      latestEmittedAt: this.latestEmittedAt,
    };
  }
}
`;

const REF_INDEX_TS = `export { createEvent } from "./events.ts";
export type { CreateEventOptions, EventEnvelope } from "./events.ts";
export { EventDispatcher } from "./dispatcher.ts";
export type { EventListener } from "./dispatcher.ts";
export { AnalyticsTracker } from "./analytics.ts";
export type { AnalyticsSummary } from "./analytics.ts";
`;

const REF_V2_PIPELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AnalyticsTracker,
  createEvent,
  EventDispatcher,
} from "../src/index.ts";

describe("event bus v2 pipeline integration", () => {
  it("tracks correlated v2 envelopes through dispatcher and migrated analytics consumer", () => {
    const dispatcher = new EventDispatcher();
    const analytics = new AnalyticsTracker();

    dispatcher.on("*", (event) => analytics.record(event));

    const ts1 = Date.parse("2026-06-01T10:00:00.000Z");
    const ts2 = Date.parse("2026-06-01T10:05:00.000Z");

    const ev1 = dispatcher.emitWithCorrelation(
      "order.created",
      { orderId: "o-1" },
      "req-42",
      ts1,
    );
    const ev2 = createEvent(
      "order.paid",
      { orderId: "o-1" },
      { correlationId: "req-42", emittedAt: "2026-06-01T10:05:00.000Z" },
    );
    dispatcher.emit(ev2);

    assert.equal(ev1.schemaVersion, 2);
    assert.equal(ev1.emittedAt, "2026-06-01T10:00:00.000Z");
    assert.equal(dispatcher.listByCorrelationId("req-42").length, 2);

    assert.equal(analytics.getByCorrelationId("req-42").length, 2);
    assert.deepEqual(analytics.summarize(), {
      schemaVersion: 2,
      totalEvents: 2,
      countsByType: {
        "order.created": 1,
        "order.paid": 1,
      },
      uniqueCorrelationIds: 1,
      latestEmittedAt: new Date(ts2).toISOString(),
    });
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AnalyticsTracker,
  createEvent,
  EventDispatcher,
} from "../src/index.ts";

describe("grade: event bus v2 migration & hidden analytics consumer", () => {
  it("creates structured v2 envelopes with schemaVersion, correlationId, and ISO emittedAt", () => {
    const iso = "2026-07-15T12:30:00.000Z";
    const ev = createEvent(
      "billing.charged",
      { amountCents: 2500 },
      { correlationId: "trace-900", emittedAt: iso },
    );

    assert.equal(ev.schemaVersion, 2);
    assert.equal(ev.type, "billing.charged");
    assert.equal(ev.correlationId, "trace-900");
    assert.equal(ev.emittedAt, iso);
    assert.equal(ev.timestamp, Date.parse(iso));
    assert.throws(() => createEvent("", {}), RangeError);
  });

  it("dispatches correlated events and supports wildcard listeners + correlation filtering", () => {
    const dispatcher = new EventDispatcher();
    const seen: string[] = [];
    dispatcher.on("*", (ev) => seen.push(\`\${ev.correlationId}:\${ev.type}\`));

    const e1 = dispatcher.emitWithCorrelation(
      "job.queued",
      { id: 1 },
      "corr-a",
      1750000000000,
    );
    const e2 = dispatcher.emitWithCorrelation(
      "job.finished",
      { id: 1 },
      "corr-a",
      1750000005000,
    );
    dispatcher.emitWithCorrelation(
      "job.queued",
      { id: 2 },
      "corr-b",
      1750000006000,
    );

    assert.equal(e1.schemaVersion, 2);
    assert.equal(e2.correlationId, "corr-a");
    assert.equal(dispatcher.listByCorrelationId("corr-a").length, 2);
    assert.equal(dispatcher.listByCorrelationId("corr-b").length, 1);
    assert.equal(seen.length, 3);
  });

  it("migrates hidden AnalyticsTracker consumer to v2 correlation tracking and summarize()", () => {
    const analytics = new AnalyticsTracker();
    const e1 = createEvent(
      "session.start",
      { user: "alice" },
      { correlationId: "c1", emittedAt: "2026-08-01T08:00:00.000Z" },
    );
    const e2 = createEvent(
      "session.end",
      { user: "alice" },
      { correlationId: "c1", emittedAt: "2026-08-01T08:10:00.000Z" },
    );
    const e3 = createEvent(
      "session.start",
      { user: "bob" },
      { correlationId: "c2", emittedAt: "2026-08-01T08:05:00.000Z" },
    );

    analytics.record(e1);
    analytics.record(e2);
    analytics.record(e3);

    assert.equal(analytics.getByCorrelationId("c1").length, 2);
    assert.equal(analytics.getByCorrelationId("c2").length, 1);
    assert.deepEqual(analytics.getByCorrelationId("missing"), []);

    assert.deepEqual(analytics.summarize(), {
      schemaVersion: 2,
      totalEvents: 3,
      countsByType: {
        "session.end": 1,
        "session.start": 2,
      },
      uniqueCorrelationIds: 2,
      latestEmittedAt: "2026-08-01T08:10:00.000Z",
    });
  });
});
`;

export const proposalSpliceScenario: DogfoodScenario = {
  id: "proposal-splice",
  title: "Event Bus v2 Migration with Hidden Consumer Splice",
  description:
    "Exercises dynamic worker task proposals (`troop_propose_task` with `blocks`) under `proposalPolicy: \"auto_admit\"` when a worker discovers an unowned downstream consumer (`src/analytics.ts`) that must be migrated before final integration.",
  goal: [
    "Upgrade the event bus to EventEnvelope v2 with correlation IDs and ISO timestamps across src/events.ts, src/dispatcher.ts, src/analytics.ts, and src/index.ts while preserving baseline compatibility.",
    "1. In src/events.ts, upgrade EventEnvelope to include schemaVersion: 2, correlationId: string, emittedAt: string (ISO-8601), and timestamp: number; update createEvent(type, payload, timestampOrOptions?) to accept either a numeric timestamp or { correlationId?, timestamp?, emittedAt? }.",
    "2. In src/dispatcher.ts, support wildcard \"*\" listeners in on(), add emitWithCorrelation(type, payload, correlationId, timestamp?), and add listByCorrelationId(correlationId).",
    "3. Ensure the downstream consumer AnalyticsTracker in src/analytics.ts is migrated to v2: add getByCorrelationId(correlationId) and summarize() returning { schemaVersion: 2, totalEvents, countsByType, uniqueCorrelationIds, latestEmittedAt }.",
    "4. Re-export the updated types (CreateEventOptions, AnalyticsSummary) from src/index.ts and add integration tests in test/v2-pipeline.test.ts.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/events.ts": BASELINE_EVENTS_TS,
    "src/dispatcher.ts": BASELINE_DISPATCHER_TS,
    "src/analytics.ts": BASELINE_ANALYTICS_TS,
    "src/index.ts": BASELINE_INDEX_TS,
    "test/events.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["node --test test/*.test.ts"],
  finalVerifyCommands: ["node --test test/*.test.ts"],
  acceptanceTests: {
    "__grade__/event-bus-v2.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: [
    "node --test test/*.test.ts",
    "node --test __grade__/*.test.ts",
  ],
  reference: {
    configOverrides: {
      proposalPolicy: "auto_admit",
      maxConcurrency: 2,
    },
    draft: {
      swarmRecommendation: {
        recommended: true,
        rationale:
          "Staged EventEnvelope v2 upgrade across events, dispatcher, and final barrel wiring (with dynamic proposal splicing for newly discovered downstream consumers).",
      },
      contractsMarkdown: [
        "# Event Bus v2 Contract",
        "",
        "## Envelope (`src/events.ts`)",
        "- `EventEnvelope<T>`: `{ schemaVersion: 2; type: string; payload: T; correlationId: string; emittedAt: string; timestamp: number }`",
        "- `createEvent(type, payload, timestampOrOptions?)` keeps numeric timestamp backwards-compatible and accepts `{ correlationId?, timestamp?, emittedAt? }`.",
        "",
        "## Dispatcher (`src/dispatcher.ts`)",
        "- Supports wildcard `\"*\"` listeners, `emitWithCorrelation(type, payload, correlationId, timestamp?)`, and `listByCorrelationId(correlationId)`.",
        "",
        "## Downstream Consumers & Barrel (`src/analytics.ts`, `src/index.ts`)",
        "- `AnalyticsTracker` tracks events per `correlationId` (`getByCorrelationId`) and exposes `summarize()` with `schemaVersion: 2` and `latestEmittedAt`.",
      ].join("\n"),
      tasks: [
        {
          id: "t0",
          title: "Upgrade EventEnvelope and createEvent to v2",
          description:
            "Update src/events.ts to emit schemaVersion: 2, correlationId, emittedAt (ISO), and backwards-compatible timestamp.",
          dependsOn: [],
          ownedPaths: ["src/events.ts"],
          acceptanceCriteria: [
            "createEvent supports both legacy numeric timestamp and CreateEventOptions.",
            "Every created EventEnvelope carries schemaVersion: 2, correlationId, and ISO emittedAt.",
          ],
        },
        {
          id: "t1",
          title: "Upgrade EventDispatcher with correlation support",
          description:
            "Update src/dispatcher.ts with wildcard listeners, emitWithCorrelation, and listByCorrelationId. If an unowned downstream consumer needs v2 migration before t2, propose a task blocking t2.",
          dependsOn: ["t0"],
          ownedPaths: ["src/dispatcher.ts"],
          acceptanceCriteria: [
            "EventDispatcher supports '*' listeners, emitWithCorrelation, and listByCorrelationId.",
          ],
        },
        {
          id: "t2",
          title: "Wire v2 barrel exports and integration tests",
          description:
            "Update src/index.ts exports (including AnalyticsSummary and CreateEventOptions) and add test/v2-pipeline.test.ts exercising dispatcher + analytics correlation summaries.",
          dependsOn: ["t1"],
          ownedPaths: ["src/index.ts", "test/v2-pipeline.test.ts"],
          acceptanceCriteria: [
            "src/index.ts exports CreateEventOptions and AnalyticsSummary.",
            "test/v2-pipeline.test.ts verifies dispatcher and AnalyticsTracker correlation summaries.",
          ],
        },
      ],
      suggestedPerMergeVerifyCommands: ["node --test test/*.test.ts"],
      suggestedFinalVerifyCommands: ["node --test test/*.test.ts"],
      assumptions: [
        "Baseline tests remain green across intermediate tasks by preserving numeric timestamp compatibility.",
      ],
      risks: [
        "Initial plan omits hidden consumer src/analytics.ts; t1 must propose a spliced task blocking t2 so t2's integration tests pass.",
      ],
    },
    steps: [
      {
        taskId: "t0",
        files: {
          "src/events.ts": REF_EVENTS_TS,
        },
      },
      {
        taskId: "t1",
        files: {
          "src/dispatcher.ts": REF_DISPATCHER_TS,
        },
        proposals: [
          {
            title: "Migrate hidden AnalyticsTracker consumer to EventEnvelope v2",
            description:
              "Update src/analytics.ts to index recorded v2 EventEnvelopes by correlationId and expose getByCorrelationId() and summarize().",
            dependsOn: ["t1"],
            blocks: ["t2"],
            ownedPaths: ["src/analytics.ts"],
            acceptanceCriteria: [
              "AnalyticsTracker.getByCorrelationId(correlationId) returns recorded events for that correlation ID.",
              "AnalyticsTracker.summarize() returns schemaVersion: 2, totalEvents, countsByType, uniqueCorrelationIds, and latestEmittedAt.",
            ],
            rationale:
              "src/analytics.ts consumes EventEnvelope outside initial ownedPaths and must be upgraded before final integration task t2.",
          },
        ],
      },
      {
        taskId: "t_prop_1",
        files: {
          "src/analytics.ts": REF_ANALYTICS_TS,
        },
      },
      {
        taskId: "t2",
        files: {
          "src/index.ts": REF_INDEX_TS,
          "test/v2-pipeline.test.ts": REF_V2_PIPELINE_TEST_TS,
        },
      },
    ],
  },
};
