import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CONTROLLER_BRIDGE_SYMBOL,
  getRunBridge,
  readWorkerBinding,
  registerRunBridge,
  resolveWorkerBindingPath,
  unregisterRunBridge,
  writeWorkerBinding,
  type BridgeHandler,
} from "../src/bridge.ts";
import {
  DEFAULT_PROTECTED_PATHS,
  MAX_SUBAGENT_TIMEOUT_MS,
  resolveRunConfig,
} from "../src/config.ts";
import {
  TROOP_SCOUT_SYSTEM_PROMPT,
  TROOP_VERIFIER_SYSTEM_PROMPT,
  TROOP_WORKER_SYSTEM_PROMPT,
  SCOUT_DRAFT_JSON_SCHEMA,
  VERIFIER_VERDICT_JSON_SCHEMA,
  buildScoutPrompt,
  buildVerifierPrompt,
  buildWorkerPrompt,
  selectRetryFailureContext,
  validateScoutDraft,
  validateVerifierVerdict,
} from "../src/prompts.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  EXTERNAL_RUNS_REGISTRY_SYMBOL,
  FleetRunsPublisher,
  PiSubagentsAdapter,
  RUNTIME_AGENT_REGISTER_EVENT,
  SUBAGENT_DELEGATION_CANCEL_EVENT,
  SUBAGENT_DELEGATION_REQUEST_EVENT,
  SUBAGENT_DELEGATION_RESPONSE_EVENT,
  SUBAGENT_DELEGATION_STARTED_EVENT,
  SUBAGENT_DELEGATION_UPDATE_EVENT,
  buildDelegationRequest,
  registerTroopRuntimeRoles,
  resolveFleetSessionId,
  resolveTroopWorkerToolsPath,
  type PiEventBus,
  type RuntimeAgentRegisterPayload,
} from "../src/runner/pi-subagents.ts";
import type {
  BlackboardEntry,
  TroopExtensionBinding,
  RunnerEvent,
  ScoutDraft,
  SpawnRequest,
  SwarmRun,
  TaskAttempt,
  TaskNode,
  VerifierVerdict,
} from "../src/types.ts";

const ALLOWED_DELEGATION_KEYS = new Set([
  "requestId",
  "ownerRunId",
  "nodeId",
  "agent",
  "task",
  "context",
  "cwd",
  "result",
  "model",
  "thinking",
  "timeoutMs",
  "toolBudget",
  "skill",
  "artifacts",
  "intercomBridge",
]);

function makeMockEventBus(): {
  bus: PiEventBus;
  emitted: Array<{ channel: string; data: unknown }>;
} {
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const emitted: Array<{ channel: string; data: unknown }> = [];
  const bus: PiEventBus = {
    emit(channel: string, data: unknown) {
      emitted.push({ channel, data });
      const set = handlers.get(channel);
      if (set) {
        for (const fn of [...set]) {
          fn(data);
        }
      }
    },
    on(channel: string, handler: (data: unknown) => void) {
      let set = handlers.get(channel);
      if (!set) {
        set = new Set();
        handlers.set(channel, set);
      }
      set.add(handler);
      return () => {
        set?.delete(handler);
      };
    },
  };
  return { bus, emitted };
}

function makeSampleRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261210-120000-abc123",
    goal: "Split auth module into parser and token validator",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261210-120000-abc123/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "deadbeef",
    status: "running",
    createdAt: "2026-12-10T12:00:00Z",
    updatedAt: "2026-12-10T12:00:00Z",
    config: resolveRunConfig({
      perMergeVerifyCommands: ["npm test"],
      finalVerifyCommands: ["npm run lint", "npm test"],
    }),
    budget: {
      spawnsUsed: 1,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    },
    ...overrides,
  };
}

function makeSampleTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement auth parser",
    description: "Parse JWT headers and claims cleanly.",
    dependsOn: ["t0"],
    ownedPaths: ["src/auth/parser.ts", "test/auth/parser.test.ts"],
    acceptanceCriteria: [
      "Exports parseJwtHeader(raw: string)",
      "Rejects malformed base64 segments",
    ],
    leaseHeld: true,
    status: "ready",
    attempts: [],
    ...overrides,
  };
}

function makeValidScoutDraft(overrides?: Partial<ScoutDraft>): ScoutDraft {
  return {
    swarmRecommendation: {
      recommended: true,
      rationale: "3 independent modules plus a Wave-0 shared types foundation.",
    },
    contractsMarkdown:
      "# Contracts\n## Shared Types\n```ts\nexport interface Token { sub: string; }\n```",
    tasks: [
      {
        id: "t0",
        title: "Shared auth types",
        description: "Define Token and AuthError interfaces.",
        dependsOn: [],
        ownedPaths: ["src/auth/types.ts"],
        acceptanceCriteria: ["Compiles cleanly with strict mode"],
        skipVerifier: true,
      },
      {
        id: "t1",
        title: "JWT parser",
        description: "Implement token parsing.",
        dependsOn: ["t0"],
        ownedPaths: ["src/auth/parser.ts", "test/auth/parser.test.ts"],
        acceptanceCriteria: ["Passes parser unit tests"],
        verifyCommands: ["node --test test/auth/parser.test.ts"],
      },
    ],
    suggestedPerMergeVerifyCommands: ["npm test"],
    suggestedFinalVerifyCommands: ["npm test"],
    suggestedPreserveVerifyCachePaths: [".turbo"],
    assumptions: ["Node >= 24"],
    risks: ["Malformed inputs"],
    ...overrides,
  };
}

describe("JSON schemas & system prompts", () => {
  it("exports plain JSON schemas well under pi-subagents 64 KiB cap", () => {
    const scoutBytes = Buffer.byteLength(
      JSON.stringify(SCOUT_DRAFT_JSON_SCHEMA),
      "utf8",
    );
    const verifierBytes = Buffer.byteLength(
      JSON.stringify(VERIFIER_VERDICT_JSON_SCHEMA),
      "utf8",
    );
    assert.ok(scoutBytes > 100 && scoutBytes <= 64 * 1024);
    assert.ok(verifierBytes > 100 && verifierBytes <= 64 * 1024);
    assert.equal(SCOUT_DRAFT_JSON_SCHEMA.type, "object");
    assert.equal(VERIFIER_VERDICT_JSON_SCHEMA.type, "object");
  });

  it("includes key RFC-0001 guardrails in role system prompts", () => {
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /Wave-0/i);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /swarmRecommendation/);
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /suggestedWorktreeSetupCommand/);
    assert.match(
      TROOP_SCOUT_SYSTEM_PROMPT,
      /suggestedWorktreeSetupCommand[\s\S]*npm --prefix[\s\S]*package-lock\.json[\s\S]*pnpm-workspace\.yaml/,
    );
    assert.match(TROOP_SCOUT_SYSTEM_PROMPT, /suggestedPreserveVerifyCachePaths/);
    assert.match(
      TROOP_SCOUT_SYSTEM_PROMPT,
      /suggestedPreserveVerifyCachePaths[\s\S]*\.gitignore/,
    );
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /ownedPaths/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /contract_blocker/);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /escalation/);
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /nonBlockingNotes/);
  });
});

describe("validateScoutDraft", () => {
  it("accepts a valid ScoutDraft with Wave-0 task and cache paths", () => {
    const draft = makeValidScoutDraft();
    const res = validateScoutDraft(draft, DEFAULT_PROTECTED_PATHS);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.tasks.length, 2);
      assert.deepEqual(res.value.suggestedPreserveVerifyCachePaths, [".turbo"]);
      assert.equal(res.value.tasks[0].skipVerifier, true);
    }
  });

  it("allows empty tasks when swarmRecommendation.recommended is false", () => {
    const draft = makeValidScoutDraft({
      swarmRecommendation: {
        recommended: false,
        rationale: "Single small file edit; single agent is faster.",
      },
      tasks: [],
    });
    const res = validateScoutDraft(draft, DEFAULT_PROTECTED_PATHS);
    assert.equal(res.ok, true);
  });

  it("rejects empty tasks when swarmRecommendation.recommended is true", () => {
    const draft = makeValidScoutDraft({ tasks: [] });
    const res = validateScoutDraft(draft, DEFAULT_PROTECTED_PATHS);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("at least one task")));
    }
  });

  it("rejects empty contractsMarkdown, invalid IDs, duplicate IDs, and missing deps", () => {
    const draft = makeValidScoutDraft({
      contractsMarkdown: "   ",
      tasks: [
        {
          id: "BadID!",
          title: "Invalid",
          description: "desc",
          dependsOn: [],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
        },
        {
          id: "t1",
          title: "First",
          description: "desc",
          dependsOn: ["missing-dep"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["ok"],
        },
        {
          id: "t1",
          title: "Dup",
          description: "desc",
          dependsOn: ["t1"],
          ownedPaths: ["src/c.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
    });
    const res = validateScoutDraft(draft, DEFAULT_PROTECTED_PATHS);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("contractsMarkdown")));
      assert.ok(res.errors.some((e) => e.includes("BadID!")));
      assert.ok(res.errors.some((e) => e.includes("Duplicate task id")));
      assert.ok(res.errors.some((e) => e.includes("unknown task")));
    }
  });

  it("rejects dependency cycles", () => {
    const draft = makeValidScoutDraft({
      tasks: [
        {
          id: "t1",
          title: "One",
          description: "desc",
          dependsOn: ["t2"],
          ownedPaths: ["src/a.ts"],
          acceptanceCriteria: ["ok"],
        },
        {
          id: "t2",
          title: "Two",
          description: "desc",
          dependsOn: ["t1"],
          ownedPaths: ["src/b.ts"],
          acceptanceCriteria: ["ok"],
        },
      ],
    });
    const res = validateScoutDraft(draft, DEFAULT_PROTECTED_PATHS);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("cycle")));
    }
  });

  it("rejects protectedPaths overlap, invalid ownedPaths, empty acceptanceCriteria, and wildcard cache paths", () => {
    const draft = makeValidScoutDraft({
      tasks: [
        {
          id: "t1",
          title: "Bad paths",
          description: "desc",
          dependsOn: [],
          ownedPaths: [".pi/troop/state.sqlite", "**"],
          acceptanceCriteria: [],
        },
      ],
      suggestedPreserveVerifyCachePaths: ["target/**"],
    });
    const res = validateScoutDraft(draft, DEFAULT_PROTECTED_PATHS);
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("protected path")));
      assert.ok(res.errors.some((e) => e.includes("root-level '**'")));
      assert.ok(res.errors.some((e) => e.includes("acceptanceCriteria")));
      assert.ok(
        res.errors.some((e) => e.includes("suggestedPreserveVerifyCachePaths")),
      );
    }
  });

  it("supports existingTaskIds in diagnose mode (allowing deps on existing IDs, rejecting ID collisions)", () => {
    const okDraft = makeValidScoutDraft({
      tasks: [
        {
          id: "t3",
          title: "Fix",
          description: "Remediation",
          dependsOn: ["t1"],
          ownedPaths: ["src/auth/parser.ts"],
          acceptanceCriteria: ["Tests pass"],
        },
      ],
    });
    assert.equal(
      validateScoutDraft(okDraft, DEFAULT_PROTECTED_PATHS, {
        existingTaskIds: ["t0", "t1", "t2"],
      }).ok,
      true,
    );

    const collideDraft = makeValidScoutDraft({
      tasks: [
        {
          id: "t1",
          title: "Collides",
          description: "Remediation",
          dependsOn: [],
          ownedPaths: ["src/auth/parser.ts"],
          acceptanceCriteria: ["Tests pass"],
        },
      ],
    });
    const res = validateScoutDraft(collideDraft, DEFAULT_PROTECTED_PATHS, {
      existingTaskIds: ["t0", "t1"],
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("collides")));
    }
  });
});

describe("validateVerifierVerdict", () => {
  const owned = ["src/auth/**", "test/auth/*.test.ts"];

  it("accepts pass: true with empty blockers and no escalation", () => {
    const res = validateVerifierVerdict(
      {
        pass: true,
        blockers: [],
        nonBlockingNotes: ["Consider extracting helper"],
      },
      owned,
    );
    assert.equal(res.ok, true);
  });

  it("rejects pass: true with blockers or escalation", () => {
    const withBlocker = validateVerifierVerdict(
      {
        pass: true,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/auth/login.ts",
            description: "Bug",
            requiredFix: "Fix it",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(withBlocker.ok, false);
    if (!withBlocker.ok) {
      assert.ok(withBlocker.errors.some((e) => e.includes("blockers must be empty")));
    }

    const withEscalation = validateVerifierVerdict(
      {
        pass: true,
        blockers: [],
        escalation: {
          kind: "contract_gap",
          summary: "Ambiguous error code",
        },
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(withEscalation.ok, false);
    if (!withEscalation.ok) {
      assert.ok(
        withEscalation.errors.some((e) => e.includes("escalation must be absent")),
      );
    }
  });

  it("rejects pass: false when both blockers are empty and escalation is absent", () => {
    const res = validateVerifierVerdict(
      {
        pass: false,
        blockers: [],
        nonBlockingNotes: ["Looks sketchy"],
      },
      owned,
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(
        res.errors.some((e) =>
          e.includes("either escalation must be set or blockers must be non-empty"),
        ),
      );
    }
  });

  it("accepts pass: false with in-scope blockers (including caseInsensitive option)", () => {
    const res = validateVerifierVerdict(
      {
        pass: false,
        blockers: [
          {
            category: "contract_violation",
            path: "src/auth/login.ts",
            line: 42,
            description: "Returns null instead of throwing AuthError",
            requiredFix: "Throw AuthError per contracts.md section 3",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(res.ok, true);

    const apfs = validateVerifierVerdict(
      {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "SRC/AUTH/Login.ts",
            description: "Case mismatch",
            requiredFix: "Fix",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
      { caseInsensitive: true },
    );
    assert.equal(apfs.ok, true);
  });

  it("rejects pass: false with out-of-scope blocker path", () => {
    const res = validateVerifierVerdict(
      {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/billing/invoice.ts",
            description: "Broken caller",
            requiredFix: "Update billing",
          },
        ],
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("outside task.ownedPaths")));
    }
  });

  it("accepts pass: false with escalation and empty blockers", () => {
    const contractGap = validateVerifierVerdict(
      {
        pass: false,
        blockers: [],
        escalation: {
          kind: "contract_gap",
          summary: "contracts.md omits timeout unit",
          affectedPaths: ["src/auth/login.ts"],
        },
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(contractGap.ok, true);

    const upstreamBug = validateVerifierVerdict(
      {
        pass: false,
        blockers: [],
        escalation: {
          kind: "upstream_bug",
          summary: "t0 exported wrong Token shape",
          upstreamTaskId: "t0",
        },
        nonBlockingNotes: [],
      },
      owned,
    );
    assert.equal(upstreamBug.ok, true);
  });
});

describe("Prompt builders & retry packet preservation", () => {
  it("builds scout prompts for initial, revision, and diagnose modes", () => {
    const initial = buildScoutPrompt({
      goal: "Add caching layer",
      subdirPrefix: "packages/core/",
    });
    assert.match(initial, /Add caching layer/);
    assert.match(initial, /packages\/core\//);
    assert.match(initial, /Wave-0/);

    const revised = buildScoutPrompt({
      goal: "Add caching layer",
      priorDraft: makeValidScoutDraft({
        suggestedWorktreeSetupCommand: "npm --prefix sync-server ci",
      }),
      feedback: "Split t1 into read and write tasks",
    });
    assert.match(revised, /Prior Draft Summary/);
    assert.match(revised, /Worktree setup: "npm --prefix sync-server ci"/);
    assert.match(revised, /Split t1 into read and write tasks/);

    const revisedWithoutSetup = buildScoutPrompt({
      goal: "Add caching layer",
      priorDraft: makeValidScoutDraft({
        suggestedWorktreeSetupCommand: undefined,
      }),
    });
    assert.doesNotMatch(revisedWithoutSetup, /Worktree setup:/);

    const diagnosed = buildScoutPrompt({
      goal: "Add caching layer",
      mode: "diagnose",
      diagnosticOutput: "FAIL test/cache.test.ts: expected 2 got 3",
      existingTasks: [makeSampleTask()],
    });
    assert.match(diagnosed, /Diagnose & Draft Remediation/);
    assert.match(diagnosed, /expected 2 got 3/);
    assert.match(diagnosed, /t1 \[ready\]/);
  });

  it("builds initial worker prompt with frozen contract, siblings, local verify commands, and committed-only blackboard", () => {
    const run = makeSampleRun();
    const t0 = makeSampleTask({
      id: "t0",
      title: "Types",
      status: "integrated",
      dependsOn: [],
      ownedPaths: ["src/auth/types.ts"],
    });
    const t1 = makeSampleTask({
      verifyCommands: ["node --test test/auth/parser.test.ts"],
    });
    const blackboard: BlackboardEntry[] = [
      {
        id: "bb-1",
        taskId: "t0",
        status: "committed",
        kind: "interface_note",
        summary: "Token.exp is epoch seconds",
        createdAt: "2026-12-10T12:01:00Z",
      },
      {
        id: "bb-2",
        taskId: "t2",
        attempt: 1,
        status: "provisional",
        kind: "discovery",
        summary: "SHOULD NOT APPEAR IN INITIAL PROMPT",
        createdAt: "2026-12-10T12:02:00Z",
      },
      {
        id: "bb-3",
        taskId: "t1",
        attempt: 1,
        status: "discarded",
        kind: "warning",
        summary: "DISCARDED NOTE",
        createdAt: "2026-12-10T12:03:00Z",
      },
    ];

    const prompt = buildWorkerPrompt({
      run,
      task: t1,
      contractsMarkdown: "# Contract v1\nUse strict types.",
      allTasks: [t0, t1],
      blackboardEntries: blackboard,
      subdirPrefix: "packages/auth/",
    });

    assert.match(prompt, /Frozen Contract \(v1\)/);
    assert.match(prompt, /packages\/auth\//);
    assert.match(prompt, /Sibling Task Ownership Map/);
    assert.match(prompt, /t0 \[integrated\]/);
    assert.match(prompt, /node --test test\/auth\/parser\.test\.ts/);
    assert.match(prompt, /npm test/);
    assert.match(prompt, /Token\.exp is epoch seconds/);
    assert.doesNotMatch(prompt, /SHOULD NOT APPEAR/);
    assert.doesNotMatch(prompt, /DISCARDED NOTE/);
  });

  it("preserves underlying retry failure packet across intervening interrupted attempts", () => {
    const run = makeSampleRun();
    const scopeFail: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "scope_violation",
      summary: "Modified unowned file src/index.ts",
      startedAt: "2026-12-10T12:00:00Z",
      endedAt: "2026-12-10T12:01:00Z",
    };
    const interrupted1: TaskAttempt = {
      attempt: 2,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "interrupted",
      summary: "Parent reloaded",
      startedAt: "2026-12-10T12:02:00Z",
      endedAt: "2026-12-10T12:02:30Z",
    };
    const interrupted2: TaskAttempt = {
      attempt: 3,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "interrupted",
      summary: "Crash recovery",
      startedAt: "2026-12-10T12:03:00Z",
      endedAt: "2026-12-10T12:03:10Z",
    };

    const task = makeSampleTask({
      attempts: [scopeFail, interrupted1, interrupted2],
    });

    const resolved = selectRetryFailureContext(task, run.contractVersion);
    assert.equal(resolved.kind, "failed_attempt");
    if (resolved.kind === "failed_attempt") {
      assert.equal(resolved.attempt.attempt, 1);
      assert.equal(resolved.attempt.outcome, "scope_violation");
      assert.equal(resolved.interruptedCount, 2);
    }

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract",
      allTasks: [task],
      blackboardEntries: [],
      retryContext: {
        inScopeRestored: true,
        violatingPaths: ["src/index.ts"],
      },
    });
    assert.match(prompt, /Prior Attempt #1: scope_violation/);
    assert.match(prompt, /2 intervening attempt\(s\) were interrupted/);
    assert.match(prompt, /pre-restored into this worktree/);
    assert.match(prompt, /refs\/troop\/20261210-120000-abc123\/attempts\/t1\/1/);
    assert.match(prompt, /src\/index\.ts/);
  });

  it("clears stale failure packets after contract_blocked or bumped contractVersion", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const oldFail: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verify_cmd_failed",
      summary: "Old v1 compile failure",
      startedAt: "2026-12-10T12:00:00Z",
      endedAt: "2026-12-10T12:01:00Z",
    };
    const task = makeSampleTask({ attempts: [oldFail] });

    const resolved = selectRetryFailureContext(task, 2);
    assert.equal(resolved.kind, "contract_amended");

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v2",
      allTasks: [task],
      blackboardEntries: [],
    });
    assert.match(prompt, /Contract Amendment Update \(v1 -> v2\)/);
    assert.doesNotMatch(prompt, /Old v1 compile failure/);
  });

  it("renders outcome-specific retry packets for rebase_conflict, verify_cmd_failed, verifier_rejected, and worker_error", () => {
    const run = makeSampleRun();
    const verdict: VerifierVerdict = {
      pass: false,
      blockers: [
        {
          category: "acceptance_criteria_unmet",
          path: "src/auth/parser.ts",
          line: 19,
          description: "Does not reject empty signature",
          requiredFix: "Throw when signature part is empty",
        },
      ],
      nonBlockingNotes: ["Rename variable x"],
    };

    const cases: Array<{
      attempt: TaskAttempt;
      retryContext?: Parameters<typeof buildWorkerPrompt>[0]["retryContext"];
      expected: RegExp[];
    }> = [
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "rebase_conflict",
          summary: "<<<<<<< HEAD\nfoo\n=======\nbar\n>>>>>>>",
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        retryContext: { conflictingPaths: ["src/auth/parser.ts"] },
        expected: [/rebase_conflict/, /<<<<<<< HEAD/, /attempts\/t1\/1/],
      },
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "verify_cmd_failed",
          summary: "TypeError: boom",
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        retryContext: {
          failedCommand: "npm test",
          exitCode: 1,
          dirtyPaths: ["coverage/out.json"],
        },
        expected: [/verify_cmd_failed/, /npm test/, /exit code 1/, /coverage\/out\.json/],
      },
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "verifier_rejected",
          summary: "Rejected by verifier",
          verdict,
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        expected: [
          /verifier_rejected/,
          /src\/auth\/parser\.ts:19/,
          /Throw when signature part is empty/,
          /Rename variable x/,
        ],
      },
      {
        attempt: {
          attempt: 1,
          contractVersion: 1,
          baseIntegrationSha: run.baseCommit,
          attemptBaseSha: run.baseCommit,
          outcome: "worker_error",
          summary: "HEAD is detached; expected refs/heads/troop/.../tasks/t1",
          startedAt: "2026-12-10T12:00:00Z",
          endedAt: "2026-12-10T12:01:00Z",
        },
        expected: [/worker_error/, /HEAD is detached/],
      },
    ];

    for (const c of cases) {
      const prompt = buildWorkerPrompt({
        run,
        task: makeSampleTask({ attempts: [c.attempt] }),
        contractsMarkdown: "# Contract",
        allTasks: [makeSampleTask()],
        blackboardEntries: [],
        retryContext: c.retryContext,
      });
      for (const re of c.expected) {
        assert.match(prompt, re);
      }
    }
  });

  it("builds verifier prompt with priorVerdict, schemaFeedback, diff, and non-discarded blackboard", () => {
    const run = makeSampleRun();
    const task = makeSampleTask({ skipPerMergeVerify: true });
    const prompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contract v1",
      allTasks: [task],
      blackboardEntries: [
        {
          id: "bb-1",
          taskId: "t1",
          attempt: 1,
          status: "provisional",
          kind: "decision",
          summary: "Used URL-safe base64 decoder",
          createdAt: "2026-12-10T12:01:00Z",
        },
        {
          id: "bb-2",
          taskId: "t1",
          attempt: 1,
          status: "discarded",
          kind: "warning",
          summary: "HIDDEN DISCARDED",
          createdAt: "2026-12-10T12:02:00Z",
        },
      ],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const x = 1;",
      priorVerdict: {
        pass: false,
        blockers: [
          {
            category: "correctness_bug",
            path: "src/auth/parser.ts",
            description: "Old blocker",
            requiredFix: "Fix old blocker",
          },
        ],
        nonBlockingNotes: [],
      },
      schemaFeedback: "blockers[0].path was outside task.ownedPaths",
    });

    assert.match(prompt, /Schema \/ Scope Validation Retry/);
    assert.match(prompt, /blockers\[0\]\.path was outside task\.ownedPaths/);
    assert.match(prompt, /skipPerMergeVerify: true/);
    assert.match(prompt, /Used URL-safe base64 decoder/);
    assert.doesNotMatch(prompt, /HIDDEN DISCARDED/);
    assert.match(prompt, /Prior VerifierVerdict/);
    assert.match(prompt, /\+export const x = 1;/);
  });
});

describe("bridge.ts global registry & git worktree binding", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    unregisterRunBridge("bridge-test-run");
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers and retrieves handlers via globalThis Symbol.for registry with token auth", async () => {
    const validToken = "tok-secret-123";
    const entries: BlackboardEntry[] = [];
    const handler: BridgeHandler = {
      readBlackboard(token, params) {
        if (token !== validToken) {
          throw new Error("Unauthorized bridge token");
        }
        return {
          contractVersion: 1,
          entries: params.kind
            ? entries.filter((e) => e.kind === params.kind)
            : [...entries],
        };
      },
      postBlackboard(token, params) {
        if (token !== validToken) {
          throw new Error("Unauthorized bridge token");
        }
        const entry: BlackboardEntry = {
          id: `bb-${entries.length + 1}`,
          taskId: "t1",
          attempt: 1,
          status: "provisional",
          kind: params.kind,
          summary: params.summary,
          paths: params.paths,
          createdAt: "2026-12-10T12:00:00Z",
        };
        entries.push(entry);
        return { entry };
      },
    };

    registerRunBridge("bridge-test-run", handler);

    // Verify stored on globalThis[Symbol.for("pi-troop.controller-bridge.v1")]
    const globalReg = (globalThis as Record<PropertyKey, unknown>)[
      CONTROLLER_BRIDGE_SYMBOL
    ] as Map<string, BridgeHandler>;
    assert.ok(globalReg instanceof Map);
    assert.equal(globalReg.get("bridge-test-run"), handler);
    assert.equal(getRunBridge("bridge-test-run"), handler);

    const posted = await handler.postBlackboard(validToken, {
      kind: "discovery",
      summary: "Found edge case",
      paths: ["src/a.ts"],
    });
    assert.equal(posted.entry.status, "provisional");

    const readRes = await handler.readBlackboard(validToken, {});
    assert.equal(readRes.contractVersion, 1);
    assert.equal(readRes.entries.length, 1);

    assert.throws(
      () => handler.readBlackboard("wrong-token", {}),
      /Unauthorized/,
    );

    assert.equal(unregisterRunBridge("bridge-test-run"), true);
    assert.equal(getRunBridge("bridge-test-run"), undefined);
  });

  it("writes and reads pi-troop-binding.json inside linked git worktree gitdir without dirtying working tree", () => {
    const tmpBase = mkdtempSync(path.join(os.tmpdir(), "pi-troop-bridge-"));
    tempDirs.push(tmpBase);

    const repoDir = path.join(tmpBase, "repo");
    const wtDir = path.join(tmpBase, "worker-wt");

    execFileSync("git", ["init", repoDir], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        repoDir,
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@local",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "init",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", repoDir, "worktree", "add", "-b", "troop/r1/tasks/t1", wtDir],
      { stdio: "ignore" },
    );

    const bindingPath = resolveWorkerBindingPath(wtDir);
    assert.ok(
      bindingPath.includes(path.join(".git", "worktrees")),
      `Expected binding inside .git/worktrees, got ${bindingPath}`,
    );
    assert.ok(!bindingPath.startsWith(wtDir + path.sep));

    const binding: TroopExtensionBinding = {
      runId: "r1",
      taskId: "t1",
      attempt: 2,
      token: "bearer-abc",
      transport: "in_process",
    };
    writeWorkerBinding(bindingPath, binding);

    // Ensure git status in the worktree stays completely clean
    const status = execFileSync("git", ["-C", wtDir, "status", "--porcelain"], {
      encoding: "utf8",
    });
    assert.equal(status.trim(), "");

    // Read strictly via worktreePath (independent of process.cwd() and inherited GIT_* env vars)
    const prevEnv = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
      GIT_COMMON_DIR: process.env.GIT_COMMON_DIR,
    };
    process.env.GIT_DIR = path.join(repoDir, ".git");
    process.env.GIT_WORK_TREE = repoDir;
    process.env.GIT_INDEX_FILE = path.join(repoDir, ".git", "index");
    process.env.GIT_COMMON_DIR = path.join(repoDir, ".git");
    try {
      assert.equal(resolveWorkerBindingPath(wtDir), bindingPath);
      const loaded = readWorkerBinding(wtDir);
      assert.deepEqual(loaded, binding);
      assert.equal(Object.isFrozen(loaded), true);
    } finally {
      for (const [key, val] of Object.entries(prevEnv)) {
        if (val === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = val;
        }
      }
    }
  });
});

describe("FakeRunnerAdapter", () => {
  it("records spawns, emits lifecycle events, supports scripts, usage, cancellation, and no duplicate terminals", async () => {
    const adapter = new FakeRunnerAdapter({ autoEmitStarted: false });
    assert.equal(await adapter.isAvailable(), true);
    assert.equal(adapter.supportsSteer, false);

    const events: RunnerEvent[] = [];
    const unsub = adapter.onEvent((e) => events.push(e));

    const req1: SpawnRequest = {
      ownerRunId: "run-1",
      nodeId: "t1:work:1",
      requestId: "req-1",
      agent: "troop-worker",
      task: "Implement t1",
      cwd: "/tmp/wt1",
      context: "fresh",
    };
    const { runId: r1 } = await adapter.spawn(req1);
    assert.equal((await adapter.status(r1)).state, "queued");
    assert.equal((await adapter.status("rpc-spawn-req-1")).runId, r1);

    const handle1 = adapter.getHandle(r1);
    handle1.emitStarted();
    handle1.emitProgress({
      output: "Running tests",
      usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
    });
    handle1.complete({
      output: "Done",
      usage: { inputTokens: 250, outputTokens: 80, costUsd: 0.03, turns: 2 },
    });
    // Duplicate terminal call must be ignored
    handle1.fail("late error");

    assert.deepEqual(
      events.map((e) => e.type),
      ["started", "progress", "completed"],
    );
    assert.equal((await adapter.status(r1)).state, "completed");
    assert.equal((await adapter.status(r1)).usage?.costUsd, 0.03);

    // Scripted structured verifier run
    const verdict: VerifierVerdict = {
      pass: true,
      blockers: [],
      nonBlockingNotes: [],
    };
    adapter.enqueueScript(
      {
        kind: "complete",
        structuredOutput: verdict,
        usage: { inputTokens: 50, outputTokens: 10, costUsd: 0.005 },
      },
      "troop-verifier",
    );
    const { runId: r2 } = await adapter.spawn({
      ownerRunId: "run-1",
      nodeId: "t1:verify:1",
      requestId: "req-2",
      agent: "troop-verifier",
      task: "Review t1",
      cwd: "/tmp/verify",
      context: "fresh",
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
    });
    assert.equal((await adapter.status(r2)).state, "completed");
    assert.deepEqual(events[events.length - 1].structuredOutput, verdict);

    // Cancellation
    const { runId: r3 } = await adapter.spawn({
      ownerRunId: "run-1",
      nodeId: "t2:work:1",
      requestId: "req-3",
      agent: "troop-worker",
      task: "Implement t2",
      cwd: "/tmp/wt2",
      context: "fresh",
    });
    await adapter.stop(r3);
    assert.equal((await adapter.status(r3)).state, "stopped");
    assert.equal(events[events.length - 1].type, "stopped");

    await assert.rejects(() => adapter.steer(r1, "hi"), /does not support/);
    assert.equal(adapter.requests.length, 3);
    assert.equal((await adapter.status("nonexistent")).state, "unknown");
    unsub();
  });
});

describe("PiSubagentsAdapter, registerTroopRuntimeRoles & FleetRunsPublisher", () => {
  afterEach(() => {
    const reg = (globalThis as Record<PropertyKey, unknown>)[
      EXTERNAL_RUNS_REGISTRY_SYMBOL
    ] as { runs?: Map<string, unknown> } | undefined;
    reg?.runs?.clear();
  });

  it("registers all 3 Phase-1 roles with absolute worker tools path and Phase-1 tool allowlists", () => {
    const { bus } = makeMockEventBus();
    const registered: RuntimeAgentRegisterPayload[] = [];
    const disposed: string[] = [];

    bus.on(RUNTIME_AGENT_REGISTER_EVENT, (raw) => {
      const req = raw as RuntimeAgentRegisterPayload;
      registered.push(req);
      req.result = {
        ok: true,
        registration: {
          dispose() {
            disposed.push(req.name);
          },
        },
      };
    });

    const res = registerTroopRuntimeRoles({ events: bus });
    assert.equal(res.ok, true);
    assert.deepEqual(
      registered.map((r) => r.name),
      ["troop-scout", "troop-verifier", "troop-worker"],
    );

    const worker = registered.find((r) => r.name === "troop-worker")!;
    assert.ok(worker.definition.tools.includes("troop_blackboard_read"));
    assert.ok(worker.definition.tools.includes("troop_blackboard_post"));
    assert.ok(
      worker.definition.tools.includes("troop_propose_task"),
      "Phase 2 must include troop_propose_task in troop-worker allowlist",
    );
    assert.equal(worker.definition.subagentOnlyExtensions.length, 1);
    const workerExtPath = worker.definition.subagentOnlyExtensions[0];
    assert.equal(path.isAbsolute(workerExtPath), true);
    assert.equal(workerExtPath, resolveTroopWorkerToolsPath());
    assert.equal(existsSync(workerExtPath), true);

    for (const r of registered) {
      assert.equal(r.version, 1);
      assert.equal(r.definition.allowNestedSubagents, false);
      assert.equal(r.definition.defaultContext, "fresh");
      assert.equal(r.definition.defaultAcceptance, false);
      assert.equal(r.definition.defaultTimeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    }

    res.dispose();
    res.dispose(); // idempotent
    assert.deepEqual(disposed.sort(), [
      "troop-scout",
      "troop-verifier",
      "troop-worker",
    ]);
  });

  it("rolls back partial registrations if pi-subagents is absent or rejects a role", () => {
    const { bus: emptyBus } = makeMockEventBus();
    const missingRes = registerTroopRuntimeRoles({ events: emptyBus });
    assert.equal(missingRes.ok, false);
    assert.match(missingRes.error?.message ?? "", /pi-subagents/);

    const { bus: failingBus } = makeMockEventBus();
    const disposed: string[] = [];
    failingBus.on(RUNTIME_AGENT_REGISTER_EVENT, (raw) => {
      const req = raw as RuntimeAgentRegisterPayload;
      if (req.name === "troop-worker") {
        req.result = { ok: false, error: new Error("collision") };
      } else {
        req.result = {
          ok: true,
          registration: {
            dispose() {
              disposed.push(req.name);
            },
          },
        };
      }
    });
    const failRes = registerTroopRuntimeRoles({ events: failingBus });
    assert.equal(failRes.ok, false);
    assert.match(failRes.error?.message ?? "", /collision/);
    assert.deepEqual(disposed.sort(), ["troop-scout", "troop-verifier"]);
  });

  it("emits strict 15-key SubagentDelegationRequest, maps lifecycle/usage/statuses, cancels cleanly, and updates FleetRunsPublisher", async () => {
    const { bus, emitted } = makeMockEventBus();
    const sessionId = resolveFleetSessionId({
      getSessionFile: () => "/tmp/sessions/sess-1.jsonl",
      getSessionId: () => "fallback-id",
    });
    assert.equal(sessionId, "/tmp/sessions/sess-1.jsonl");
    assert.equal(
      resolveFleetSessionId({ getSessionId: () => "only-id" }),
      "only-id",
    );

    const fleet = new FleetRunsPublisher(sessionId);
    const adapter = new PiSubagentsAdapter(
      { events: bus },
      { fleetPublisher: fleet, defaultTimeoutMs: 60_000 },
    );
    const events: RunnerEvent[] = [];
    adapter.onEvent((e) => events.push(e));

    const req: SpawnRequest = {
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
      requestId: "req-verify-1",
      agent: "troop-verifier",
      task: "Review diff",
      cwd: "/tmp/verify-wt",
      context: "fresh",
      label: "Verify t1",
      model: "claude-sonnet-4-5",
      thinking: "high",
      outputSchema: VERIFIER_VERDICT_JSON_SCHEMA,
      toolBudget: { soft: 12, hard: 20, block: ["read", "grep", "find", "ls"] },
      troopBinding: {
        runId: "run-42",
        taskId: "t1",
        attempt: 1,
        token: "tok",
        transport: "in_process",
      },
    };

    const { runId } = await adapter.spawn(req);
    assert.equal(runId, "req-verify-1");

    const reqEvent = emitted.find(
      (e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT,
    );
    assert.ok(reqEvent);
    const payload = reqEvent.data as Record<string, unknown>;
    for (const key of Object.keys(payload)) {
      assert.ok(
        ALLOWED_DELEGATION_KEYS.has(key),
        `Disallowed extra key "${key}" in SubagentDelegationRequest`,
      );
    }
    assert.equal("label" in payload, false);
    assert.equal("troopBinding" in payload, false);
    assert.equal("extensionBindings" in payload, false);
    assert.equal(payload.context, "fresh");
    assert.deepEqual(payload.intercomBridge, { mode: "off" });
    assert.deepEqual(payload.result, {
      kind: "structured",
      schema: VERIFIER_VERDICT_JSON_SCHEMA,
    });
    assert.deepEqual(payload.toolBudget, {
      soft: 12,
      hard: 20,
      block: ["read", "grep", "find", "ls"],
    });

    // Check FleetRunsPublisher queued entry
    const globalFleet = (globalThis as Record<PropertyKey, unknown>)[
      EXTERNAL_RUNS_REGISTRY_SYMBOL
    ] as { version: number; runs: Map<string, Record<string, unknown>> };
    assert.equal(globalFleet.version, 2);
    const fleetKey = `${sessionId}\0${runId}`;
    assert.equal(globalFleet.runs.get(fleetKey)?.state, "queued");

    // Emit started -> update -> response
    bus.emit(SUBAGENT_DELEGATION_STARTED_EVENT, {
      requestId: "req-verify-1",
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
    });
    assert.equal((await adapter.status(runId)).state, "running");
    assert.equal(globalFleet.runs.get(fleetKey)?.state, "running");

    bus.emit(SUBAGENT_DELEGATION_UPDATE_EVENT, {
      requestId: "req-verify-1",
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
      runId: "child-internal-99",
      currentTool: "read",
      currentToolArgs: "src/auth/parser.ts",
      usage: { input: 500, output: 40, cacheRead: 100, turns: 1 },
    });
    // Alias lookup works via internal child runId too
    assert.equal((await adapter.status("child-internal-99")).runId, runId);

    const verdict: VerifierVerdict = {
      pass: true,
      blockers: [],
      nonBlockingNotes: [],
    };
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      requestId: "req-verify-1",
      ownerRunId: "run-42",
      nodeId: "t1:verify:1",
      runId: "child-internal-99",
      status: "completed",
      result: { kind: "structured", value: verdict },
      usage: {
        input: 1200,
        output: 300,
        cacheRead: 200,
        cacheWrite: 50,
        cost: 0.045,
        turns: 3,
      },
    });

    assert.equal((await adapter.status(runId)).state, "completed");
    assert.equal(globalFleet.runs.get(fleetKey)?.state, "completed");
    assert.deepEqual(
      events.map((e) => e.type),
      ["started", "progress", "completed"],
    );
    assert.deepEqual(events[2].structuredOutput, verdict);
    assert.deepEqual(events[2].usage, {
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadTokens: 200,
      cacheWriteTokens: 50,
      costUsd: 0.045,
      turns: 3,
    });

    // Test failure & stop status mappings + exact 3-key cancel
    const { runId: rBudget } = await adapter.spawn({
      ownerRunId: "run-42",
      nodeId: "scout:1",
      requestId: "req-budget",
      agent: "troop-scout",
      task: "Scout",
      cwd: "/tmp/scout",
      context: "fresh",
    });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      requestId: "req-budget",
      ownerRunId: "run-42",
      nodeId: "scout:1",
      status: "tool_budget_exhausted",
      error: "Hard cap reached",
    });
    assert.equal((await adapter.status(rBudget)).state, "failed");
    const budgetEv = events[events.length - 1];
    assert.equal(budgetEv.type, "failed");
    assert.match(budgetEv.error ?? "", /tool_budget_exhausted/);

    const { runId: rCancel } = await adapter.spawn({
      ownerRunId: "run-42",
      nodeId: "t2:work:1",
      requestId: "req-cancel",
      agent: "troop-worker",
      task: "Work",
      cwd: "/tmp/wt2",
      context: "fresh",
    });
    await adapter.stop(rCancel);
    const cancelEv = emitted.find(
      (e) => e.channel === SUBAGENT_DELEGATION_CANCEL_EVENT,
    );
    assert.ok(cancelEv);
    assert.deepEqual(cancelEv.data, {
      requestId: "req-cancel",
      ownerRunId: "run-42",
      nodeId: "t2:work:1",
    });
    bus.emit(SUBAGENT_DELEGATION_RESPONSE_EVENT, {
      requestId: "req-cancel",
      ownerRunId: "run-42",
      nodeId: "t2:work:1",
      status: "cancelled",
    });
    assert.equal((await adapter.status(rCancel)).state, "stopped");
    assert.equal(events[events.length - 1].type, "stopped");

    // Oversized schema throws before emit
    assert.throws(
      () =>
        buildDelegationRequest({
          ownerRunId: "run-42",
          nodeId: "big",
          requestId: "req-big",
          agent: "troop-scout",
          task: "Scout",
          cwd: "/tmp",
          context: "fresh",
          outputSchema: { type: "string", description: "x".repeat(70_000) },
        }),
      /64 KiB/,
    );

    fleet.dispose();
    assert.equal(globalFleet.runs.size, 0);
    adapter.dispose();
    assert.equal(await adapter.isAvailable(), false);
  });

  it("omits toolBudget from SubagentDelegationRequest when undefined and preserves hard-only or soft+hard budgets", () => {
    const unlimitedPayload = buildDelegationRequest({
      ownerRunId: "run-99",
      nodeId: "initial:scout:1",
      requestId: "req-unlim",
      agent: "troop-scout",
      task: "Scout repo",
      cwd: "/tmp/scout-wt",
      context: "fresh",
      outputSchema: SCOUT_DRAFT_JSON_SCHEMA,
    });
    assert.equal("toolBudget" in unlimitedPayload, false);

    const hardOnlyPayload = buildDelegationRequest({
      ownerRunId: "run-99",
      nodeId: "initial:scout:2",
      requestId: "req-hard",
      agent: "troop-scout",
      task: "Scout repo",
      cwd: "/tmp/scout-wt",
      context: "fresh",
      outputSchema: SCOUT_DRAFT_JSON_SCHEMA,
      toolBudget: { hard: 30, block: ["read", "grep", "find", "ls"] },
    });
    assert.deepEqual(hardOnlyPayload.toolBudget, {
      hard: 30,
      block: ["read", "grep", "find", "ls"],
    });
    assert.equal("soft" in hardOnlyPayload.toolBudget!, false);
  });

  it("explicitly sends MAX_SUBAGENT_TIMEOUT_MS by default on delegation spawns and honors req.timeoutMs overrides", async () => {
    const baseReq: SpawnRequest = {
      ownerRunId: "run-timeout",
      nodeId: "t1:work:1",
      requestId: "req-timeout-1",
      agent: "troop-worker",
      task: "Long running task",
      cwd: "/tmp/wt-timeout",
      context: "fresh",
    };

    // Pure builder: defaults to MAX_SUBAGENT_TIMEOUT_MS (never omitted -> never hits 30m default)
    const defaultPayload = buildDelegationRequest(baseReq);
    assert.equal(defaultPayload.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    assert.equal(defaultPayload.timeoutMs, 2_147_483_647);

    // req.timeoutMs takes precedence over opts.timeoutMs
    const overridePayload = buildDelegationRequest(
      { ...baseReq, timeoutMs: 45_000 },
      { timeoutMs: 60_000 },
    );
    assert.equal(overridePayload.timeoutMs, 45_000);

    // Boundary values 1 and MAX_SUBAGENT_TIMEOUT_MS accepted
    assert.equal(buildDelegationRequest({ ...baseReq, timeoutMs: 1 }).timeoutMs, 1);
    assert.equal(
      buildDelegationRequest({ ...baseReq, timeoutMs: MAX_SUBAGENT_TIMEOUT_MS })
        .timeoutMs,
      MAX_SUBAGENT_TIMEOUT_MS,
    );

    // Invalid req.timeoutMs falls back safely to valid opts.timeoutMs or MAX_SUBAGENT_TIMEOUT_MS
    for (const bad of [0, -1, 1.5, Number.NaN, MAX_SUBAGENT_TIMEOUT_MS + 1]) {
      assert.equal(
        buildDelegationRequest({ ...baseReq, timeoutMs: bad }, { timeoutMs: 90_000 })
          .timeoutMs,
        90_000,
      );
      assert.equal(
        buildDelegationRequest({ ...baseReq, timeoutMs: bad }).timeoutMs,
        MAX_SUBAGENT_TIMEOUT_MS,
      );
    }
    assert.equal(
      buildDelegationRequest(baseReq, { timeoutMs: MAX_SUBAGENT_TIMEOUT_MS + 1 })
        .timeoutMs,
      MAX_SUBAGENT_TIMEOUT_MS,
    );

    // Adapter instantiated without defaultTimeoutMs emits MAX_SUBAGENT_TIMEOUT_MS for all 3 roles
    const { bus, emitted } = makeMockEventBus();
    const adapter = new PiSubagentsAdapter({ events: bus });
    try {
      await adapter.spawn({ ...baseReq, requestId: "r-scout", agent: "troop-scout" });
      await adapter.spawn({ ...baseReq, requestId: "r-worker", agent: "troop-worker" });
      await adapter.spawn({
        ...baseReq,
        requestId: "r-verifier",
        agent: "troop-verifier",
      });
      await adapter.spawn({
        ...baseReq,
        requestId: "r-custom",
        agent: "troop-worker",
        timeoutMs: 180_000,
      });

      const payloads = emitted
        .filter((e) => e.channel === SUBAGENT_DELEGATION_REQUEST_EVENT)
        .map((e) => e.data as Record<string, unknown>);
      assert.equal(payloads.length, 4);
      assert.equal(payloads[0]!.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(payloads[1]!.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(payloads[2]!.timeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
      assert.equal(payloads[3]!.timeoutMs, 180_000);
    } finally {
      adapter.dispose();
    }
  });
});
