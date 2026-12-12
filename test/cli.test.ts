import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createPiTroopExtension,
  type TroopControllerLike,
  type PiTroopExtensionDeps,
} from "../extensions/index.ts";
import {
  formatContractReviewSummary,
  formatEffectiveConfig,
  formatHelpText,
  formatStatusReport,
  formatWidgetLines,
  parseContractReviewFromEditor,
  parseTroopCommand,
  serializeAmendmentForEditor,
  serializeContractReviewForEditor,
  tokenizeArgs,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { computeUnifiedDiff } from "../src/diff-util.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import {
  FleetRunsPublisher,
  SUBAGENT_RPC_READY_EVENT,
} from "../src/runner/pi-subagents.ts";
import {
  loadEffectiveConfig,
  loadGlobalConfig,
  loadProjectConfig,
  saveGlobalConfig,
  saveProjectConfig,
} from "../src/user-config.ts";
import type {
  ApplyAmendmentResult,
  BlackboardEntry,
  ContractAmendmentDraft,
  ProposalSpliceDiagnostics,
  ProposedTask,
  RunConfig,
  ScoutDraft,
  SwarmRun,
  TaskInspection,
  TaskNode,
  TroopEvent,
} from "../src/types.ts";

function makeRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261210-150000-abc123",
    goal: "Refactor storage layer",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261210-150000-abc123/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "abc",
    status: "running",
    createdAt: "2026-12-10T15:00:00Z",
    updatedAt: "2026-12-10T15:01:00Z",
    config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
    budget: {
      spawnsUsed: 4,
      inputTokens: 12_000,
      outputTokens: 3_400,
      estimatedCostUsd: 0.42,
    },
    ...overrides,
  };
}

function makeTask(overrides?: Partial<TaskNode>): TaskNode {
  return {
    id: "t1",
    title: "Implement store",
    description: "SQLite store",
    dependsOn: [],
    ownedPaths: ["src/store.ts"],
    acceptanceCriteria: ["Tests pass"],
    leaseHeld: false,
    status: "integrated",
    attempts: [],
    ...overrides,
  };
}

function makeSnapshot(
  overrides?: Partial<TroopStatusSnapshotLike>,
): TroopStatusSnapshotLike {
  return {
    run: makeRun(),
    tasks: [
      makeTask({ id: "t0", title: "Types", status: "integrated" }),
      makeTask({
        id: "t1",
        title: "Worker A",
        status: "running",
        leaseHeld: true,
        ownedPaths: ["src/a.ts"],
      }),
      makeTask({
        id: "t2",
        title: "Worker B",
        status: "queued_for_merge",
        leaseHeld: true,
        ownedPaths: ["src/b.ts"],
      }),
    ],
    blackboardCount: 2,
    contractsMarkdown: "# Contract v1",
    activeWorkers: 1,
    mergeQueueDepth: 1,
    ...overrides,
  };
}

function makeDraft(overrides?: Partial<ScoutDraft>): ScoutDraft {
  return {
    swarmRecommendation: {
      recommended: true,
      rationale: "4 independent modules with clean seams",
    },
    contractsMarkdown: "# Contract\n\n## Types\n```ts\nexport type Id = string;\n```",
    tasks: [
      {
        id: "t0",
        title: "Shared types",
        description: "Define shared types",
        dependsOn: [],
        ownedPaths: ["src/types.ts"],
        acceptanceCriteria: ["Compiles cleanly"],
        skipVerifier: true,
      },
      {
        id: "t1",
        title: "Core impl",
        description: "Implement core",
        dependsOn: ["t0"],
        ownedPaths: ["src/core.ts"],
        acceptanceCriteria: ["Unit tests pass"],
        skipPerMergeVerify: true,
      },
    ],
    suggestedPerMergeVerifyCommands: ["npm test"],
    suggestedFinalVerifyCommands: ["npm run check", "npm test"],
    suggestedWorktreeSetupCommand: "npm ci --offline",
    suggestedPreserveVerifyCachePaths: [".turbo"],
    assumptions: ["Node 24+"],
    risks: ["Migration edge case"],
    ...overrides,
  };
}

describe("tokenizeArgs & parseTroopCommand", () => {
  it("tokenizes quoted strings and escapes cleanly", () => {
    const res = tokenizeArgs(
      'add-task --title "Fix auth \\"bug\\"" --paths \'src/a.ts,src/b.ts\'',
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.deepEqual(res.tokens, [
        "add-task",
        "--title",
        'Fix auth "bug"',
        "--paths",
        "src/a.ts,src/b.ts",
      ]);
    }

    const bad = tokenizeArgs('plan "unterminated');
    assert.equal(bad.ok, false);
  });

  it("parses plan and run commands with flags", () => {
    const plan = parseTroopCommand(
      'plan --concurrency 6 --max-budget 3.5 --max-spawns 16 --no-verifier "Split auth module"',
    );
    assert.deepEqual(plan, {
      kind: "plan",
      goal: "Split auth module",
      configOverrides: {
        maxConcurrency: 6,
        maxBudgetUsd: 3.5,
        maxTotalSpawns: 16,
        requireFreshVerifier: false,
      },
    });

    const run = parseTroopCommand("run --yes Refactor parser and verifier");
    assert.deepEqual(run, {
      kind: "run",
      goal: "Refactor parser and verifier",
      yes: true,
      configOverrides: {},
    });

    assert.equal(parseTroopCommand("plan --concurrency 0 foo").kind, "error");
    assert.equal(parseTroopCommand("plan --unknown foo").kind, "error");
    assert.equal(parseTroopCommand("plan").kind, "error");
    assert.equal(parseTroopCommand("plan --yes foo").kind, "error");
  });

  it("parses all operational subcommands accurately", () => {
    assert.deepEqual(parseTroopCommand(""), { kind: "help" });
    assert.deepEqual(parseTroopCommand("help"), { kind: "help" });
    assert.deepEqual(parseTroopCommand("review"), { kind: "review" });
    assert.equal(parseTroopCommand("review extra").kind, "error");
    assert.deepEqual(parseTroopCommand("approve"), { kind: "approve" });
    assert.equal(parseTroopCommand("approve extra").kind, "error");
    assert.deepEqual(parseTroopCommand("status"), { kind: "status" });
    assert.deepEqual(parseTroopCommand("diff"), { kind: "diff" });
    assert.deepEqual(parseTroopCommand("diff t1"), { kind: "diff", taskId: "t1" });
    assert.deepEqual(parseTroopCommand("apply"), { kind: "apply" });
    assert.deepEqual(parseTroopCommand("apply ff"), { kind: "apply", mode: "ff" });
    assert.deepEqual(parseTroopCommand("apply branch review/troop"), {
      kind: "apply",
      mode: "branch",
      branchName: "review/troop",
    });
    assert.equal(parseTroopCommand("apply bogus").kind, "error");

    assert.deepEqual(parseTroopCommand("pause"), {
      kind: "pause",
      stopActive: false,
    });
    assert.deepEqual(parseTroopCommand("pause --stop-active"), {
      kind: "pause",
      stopActive: true,
    });
    assert.deepEqual(
      parseTroopCommand("resume --max-budget 10 --max-spawns 50"),
      { kind: "resume", maxBudgetUsd: 10, maxTotalSpawns: 50 },
    );
    assert.deepEqual(parseTroopCommand("retry t3"), {
      kind: "retry",
      taskId: "t3",
    });
    assert.equal(parseTroopCommand("retry").kind, "error");

    assert.deepEqual(parseTroopCommand("skip t3 --unblock-dependents"), {
      kind: "skip",
      taskId: "t3",
      unblockDependents: true,
    });
    assert.deepEqual(parseTroopCommand("skip t3"), {
      kind: "skip",
      taskId: "t3",
      unblockDependents: false,
    });

    assert.deepEqual(
      parseTroopCommand(
        'add-task --before t2 --title "Fix types" --paths "src/a.ts, src/b.ts" --deps "t0,t1" --criteria "Compiles;Tests pass" --description "Patch missing export"',
      ),
      {
        kind: "add-task",
        beforeTaskId: "t2",
        title: "Fix types",
        description: "Patch missing export",
        ownedPaths: ["src/a.ts", "src/b.ts"],
        dependsOn: ["t0", "t1"],
        acceptanceCriteria: ["Compiles", "Tests pass"],
      },
    );
    assert.equal(parseTroopCommand('add-task --title "No paths"').kind, "error");

    assert.deepEqual(parseTroopCommand("diagnose"), { kind: "diagnose" });
    assert.deepEqual(parseTroopCommand("fail Out of time"), {
      kind: "fail",
      reason: "Out of time",
    });
    assert.deepEqual(parseTroopCommand("abort"), { kind: "abort" });
    assert.deepEqual(parseTroopCommand("clean --delete-branches"), {
      kind: "clean",
      deleteBranches: true,
    });
    assert.equal(parseTroopCommand("nope").kind, "error");
  });

  it("parses default /troop \"<goal>\" shorthand, flags, and single-word typo guard", () => {
    assert.deepEqual(parseTroopCommand('"Migrate storage layer to async API"'), {
      kind: "run",
      goal: "Migrate storage layer to async API",
      yes: true,
      configOverrides: {},
    });

    // Quoted goals starting with subcommand names never collide with subcommands
    assert.deepEqual(parseTroopCommand('"clean up the auth module"'), {
      kind: "run",
      goal: "clean up the auth module",
      yes: true,
      configOverrides: {},
    });
    assert.deepEqual(parseTroopCommand('"refactor"'), {
      kind: "run",
      goal: "refactor",
      yes: true,
      configOverrides: {},
    });
    assert.deepEqual(parseTroopCommand('"--literal-goal"'), {
      kind: "run",
      goal: "--literal-goal",
      yes: true,
      configOverrides: {},
    });

    // Unquoted multi-word goals work too
    assert.deepEqual(parseTroopCommand("Migrate storage layer to async API"), {
      kind: "run",
      goal: "Migrate storage layer to async API",
      yes: true,
      configOverrides: {},
    });

    // Flags work before or after default goal, including --no-apply / --apply
    assert.deepEqual(
      parseTroopCommand('--concurrency 6 --no-apply "Migrate storage layer"'),
      {
        kind: "run",
        goal: "Migrate storage layer",
        yes: true,
        configOverrides: { maxConcurrency: 6, autoApply: false },
      },
    );
    assert.deepEqual(
      parseTroopCommand('"Migrate storage layer" --apply --max-budget 5'),
      {
        kind: "run",
        goal: "Migrate storage layer",
        yes: true,
        configOverrides: { autoApply: true, maxBudgetUsd: 5 },
      },
    );
    assert.deepEqual(parseTroopCommand('run --no-apply "Refactor"'), {
      kind: "run",
      goal: "Refactor",
      yes: false,
      configOverrides: { autoApply: false },
    });

    // Guardrails: single unquoted unknown word, empty quotes, unknown flag, --no-apply on plan
    const typo = parseTroopCommand("stauts");
    assert.equal(typo.kind, "error");
    assert.match(typo.message, /Unknown \/troop subcommand "stauts"/);
    assert.match(typo.message, /\/troop "stauts"/);
    assert.equal(parseTroopCommand('""').kind, "error");
    assert.equal(parseTroopCommand("--unknown foo").kind, "error");
    assert.equal(parseTroopCommand("--concurrency 4").kind, "error");
    assert.equal(parseTroopCommand('plan --no-apply "Goal"').kind, "error");
  });

  it("parses /troop configure subcommands and role model/thinking CLI flags", () => {
    assert.deepEqual(parseTroopCommand("configure"), {
      kind: "configure",
      action: "wizard",
    });
    assert.deepEqual(parseTroopCommand("configure wizard"), {
      kind: "configure",
      action: "wizard",
    });
    assert.deepEqual(parseTroopCommand("configure show"), {
      kind: "configure",
      action: "show",
    });
    assert.deepEqual(
      parseTroopCommand(
        "configure set worker.model anthropic/claude-sonnet-4:high",
      ),
      {
        kind: "configure",
        action: "set",
        key: "worker.model",
        value: "anthropic/claude-sonnet-4:high",
        scope: "global",
      },
    );
    assert.deepEqual(
      parseTroopCommand(
        'configure set worktreeSetupCommand "npm ci --offline" --project',
      ),
      {
        kind: "configure",
        action: "set",
        key: "worktreeSetupCommand",
        value: "npm ci --offline",
        scope: "project",
      },
    );
    assert.deepEqual(
      parseTroopCommand("configure unset worker.model --project"),
      {
        kind: "configure",
        action: "unset",
        key: "worker.model",
        scope: "project",
      },
    );
    assert.deepEqual(parseTroopCommand("configure reset"), {
      kind: "configure",
      action: "reset",
      scope: "global",
    });
    assert.deepEqual(parseTroopCommand("configure reset --project"), {
      kind: "configure",
      action: "reset",
      scope: "project",
    });
    assert.equal(parseTroopCommand("configure bogus").kind, "error");
    assert.equal(parseTroopCommand("configure set onlykey").kind, "error");
    assert.equal(parseTroopCommand("configure unset").kind, "error");
    assert.equal(parseTroopCommand("configure show extra").kind, "error");

    // Per-run tool budget flags on plan, run, and default
    assert.deepEqual(
      parseTroopCommand(
        'plan --scout-tool-budget 25/40 --verifier-tool-budget=20 "Bounded run"',
      ),
      {
        kind: "plan",
        goal: "Bounded run",
        configOverrides: {
          scoutToolBudget: { soft: 25, hard: 40 },
          verifierToolBudget: { hard: 20 },
        },
      },
    );
    const runWithUnlimited = parseTroopCommand(
      'run --yes --scout-tool-budget=none --verifier-tool-budget unlimited "Unbounded run"',
    );
    assert.equal(runWithUnlimited.kind, "run");
    if (runWithUnlimited.kind === "run") {
      assert.equal("scoutToolBudget" in runWithUnlimited.configOverrides, true);
      assert.equal(runWithUnlimited.configOverrides.scoutToolBudget, undefined);
      assert.equal(
        "verifierToolBudget" in runWithUnlimited.configOverrides,
        true,
      );
      assert.equal(
        runWithUnlimited.configOverrides.verifierToolBudget,
        undefined,
      );
    }
    assert.equal(
      parseTroopCommand('plan --scout-tool-budget 50/40 "Bad"').kind,
      "error",
    );
    assert.equal(
      parseTroopCommand('plan --verifier-tool-budget 0 "Bad"').kind,
      "error",
    );
    assert.equal(
      parseTroopCommand("plan --scout-tool-budget").kind,
      "error",
    );

    // Per-run --max-spawns and --max-budget flags (space, =, none/unlimited, validation)
    assert.deepEqual(
      parseTroopCommand(
        'plan --max-spawns=25 --max-budget 12.5 "Bounded caps"',
      ),
      {
        kind: "plan",
        goal: "Bounded caps",
        configOverrides: {
          maxTotalSpawns: 25,
          maxBudgetUsd: 12.5,
        },
      },
    );
    const runCapsCleared = parseTroopCommand(
      'run --yes --max-spawns=none --max-budget UNLIMITED "Unbounded caps"',
    );
    assert.equal(runCapsCleared.kind, "run");
    if (runCapsCleared.kind === "run") {
      assert.equal("maxTotalSpawns" in runCapsCleared.configOverrides, true);
      assert.equal(runCapsCleared.configOverrides.maxTotalSpawns, undefined);
      assert.equal("maxBudgetUsd" in runCapsCleared.configOverrides, true);
      assert.equal(runCapsCleared.configOverrides.maxBudgetUsd, undefined);
    }
    assert.equal(parseTroopCommand('plan --max-spawns 0 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-spawns=1.5 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-spawns= "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-budget 0 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-budget=-2 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --max-budget= "Bad"').kind, "error");

    // Per-run --subagent-timeout flag (space, =, boundary values, none/unlimited, validation)
    assert.deepEqual(
      parseTroopCommand('plan --subagent-timeout 60000 "Timed run"'),
      {
        kind: "plan",
        goal: "Timed run",
        configOverrides: { subagentTimeoutMs: 60_000 },
      },
    );
    assert.deepEqual(
      parseTroopCommand('run --yes --subagent-timeout=2147483647 "Max timed"'),
      {
        kind: "run",
        goal: "Max timed",
        yes: true,
        configOverrides: { subagentTimeoutMs: 2_147_483_647 },
      },
    );
    const runTimeoutCleared = parseTroopCommand(
      'run --yes --subagent-timeout=none "Unlimited timeout"',
    );
    assert.equal(runTimeoutCleared.kind, "run");
    if (runTimeoutCleared.kind === "run") {
      assert.equal("subagentTimeoutMs" in runTimeoutCleared.configOverrides, true);
      assert.equal(runTimeoutCleared.configOverrides.subagentTimeoutMs, undefined);
    }
    const planTimeoutUnlimited = parseTroopCommand(
      'plan --subagent-timeout UNLIMITED "Unlimited plan"',
    );
    assert.equal(planTimeoutUnlimited.kind, "plan");
    if (planTimeoutUnlimited.kind === "plan") {
      assert.equal("subagentTimeoutMs" in planTimeoutUnlimited.configOverrides, true);
      assert.equal(planTimeoutUnlimited.configOverrides.subagentTimeoutMs, undefined);
    }
    assert.equal(parseTroopCommand('plan --subagent-timeout 0 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --subagent-timeout -5 "Bad"').kind, "error");
    assert.equal(parseTroopCommand('plan --subagent-timeout=1.5 "Bad"').kind, "error");
    assert.equal(
      parseTroopCommand('plan --subagent-timeout 2147483648 "Bad"').kind,
      "error",
    );
    assert.equal(parseTroopCommand('plan --subagent-timeout= "Bad"').kind, "error");

    // Resume --max-budget and --max-spawns (= form, none/unlimited -> null, omitted -> absent)
    assert.deepEqual(
      parseTroopCommand("resume --max-budget=15.5 --max-spawns=50"),
      { kind: "resume", maxBudgetUsd: 15.5, maxTotalSpawns: 50 },
    );
    assert.deepEqual(
      parseTroopCommand("resume --max-budget none --max-spawns=UNLIMITED"),
      { kind: "resume", maxBudgetUsd: null, maxTotalSpawns: null },
    );
    const resumeClearSpawnsOnly = parseTroopCommand("resume --max-spawns none");
    assert.deepEqual(resumeClearSpawnsOnly, {
      kind: "resume",
      maxTotalSpawns: null,
    });
    assert.equal("maxBudgetUsd" in resumeClearSpawnsOnly, false);
    assert.equal(parseTroopCommand("resume --max-spawns 0").kind, "error");
    assert.equal(parseTroopCommand("resume --max-spawns=").kind, "error");
    assert.equal(parseTroopCommand("resume --max-budget=0").kind, "error");
    assert.equal(parseTroopCommand("resume --max-budget=").kind, "error");

    // Per-run role model & thinking flags on plan and run
    const planWithModels = parseTroopCommand(
      'plan --scout-model anthropic/claude-opus-4:high --worker-model=ollama/qwen2.5:32b --worker-thinking medium --verifier-model openai/gpt-5:xhigh "Split modules"',
    );
    assert.deepEqual(planWithModels, {
      kind: "plan",
      goal: "Split modules",
      configOverrides: {
        roleModels: {
          "troop-scout": { model: "anthropic/claude-opus-4", thinking: "high" },
          "troop-worker": { model: "ollama/qwen2.5:32b", thinking: "medium" },
          "troop-verifier": { model: "openai/gpt-5", thinking: "xhigh" },
        },
      },
    });

    const runWithInherit = parseTroopCommand(
      'run --yes --worker-model inherit --scout-thinking=none "Run clean"',
    );
    assert.deepEqual(runWithInherit, {
      kind: "run",
      goal: "Run clean",
      yes: true,
      configOverrides: {
        roleModels: {
          "troop-worker": { model: undefined },
          "troop-scout": { thinking: undefined },
        },
      },
    });

    assert.equal(
      parseTroopCommand('plan --worker-thinking invalid "goal"').kind,
      "error",
    );
    assert.equal(parseTroopCommand("plan --scout-model").kind, "error");
    assert.equal(
      parseTroopCommand('run --verifier-model ":high" "goal"').kind,
      "error",
    );
  });
});

describe("Status, widget, contract review & editor formatters", () => {
  it("formats status report with pause hints, tasks, and budget", () => {
    const runningReport = formatStatusReport(makeSnapshot());
    assert.match(runningReport, /20261210-150000-abc123/);
    assert.match(runningReport, /\$0\.42 \/ \$5\.00/);
    assert.match(runningReport, /t1 \[running\]/);
    assert.match(runningReport, /\/troop pause/);

    const pausedReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          status: "paused",
          pauseReason: "verifier_escalation",
        }),
      }),
    );
    assert.match(pausedReport, /paused \(verifier_escalation\)/);
    assert.match(pausedReport, /\/troop diagnose/);

    const reviewReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "contract_review", contractVersion: 0 }),
        tasks: [],
        draftTaskCount: 4,
      }),
    );
    assert.match(reviewReport, /Draft: 4 task\(s\) awaiting review/);
    assert.doesNotMatch(reviewReport, /Tasks: \(none yet\)/);
    assert.match(reviewReport, /\/troop review/);
    assert.match(reviewReport, /\/troop approve/);
    assert.match(reviewReport, /\/troop abort/);
    assert.doesNotMatch(reviewReport, /\/troop plan/);

    const reviewNoDraftCountReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "contract_review", contractVersion: 0 }),
        tasks: [],
      }),
    );
    assert.match(reviewNoDraftCountReport, /Tasks: \(awaiting contract approval\)/);
    assert.doesNotMatch(reviewNoDraftCountReport, /Tasks: \(none yet\)/);

    const unreportedCostReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 1,
            inputTokens: 70_000,
            outputTokens: 4_500,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxBudgetUsd: 5, maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(unreportedCostReport, /Budget: n\/a \/ \$5\.00/);
    assert.doesNotMatch(unreportedCostReport, /Budget: \$0\.00/);

    const unreportedCostNoCapReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 1,
            inputTokens: 500,
            outputTokens: 0,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(unreportedCostNoCapReport, /Budget: n\/a \| Tokens:/);

    const zeroUsageReport = formatStatusReport(
      makeSnapshot({
        run: makeRun({
          budget: {
            spawnsUsed: 0,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0,
          },
          config: resolveRunConfig({ maxTotalSpawns: 20 }),
        }),
      }),
    );
    assert.match(zeroUsageReport, /Budget: \$0\.00 \| Tokens:/);
    assert.match(zeroUsageReport, /Spawns: 0\/20/);

    // Unlimited maxTotalSpawns omits "/M" in status and widget (no "/undefined" or "/null")
    const unlimitedSpawnsSnap = makeSnapshot({
      run: makeRun({
        budget: {
          spawnsUsed: 7,
          inputTokens: 1200,
          outputTokens: 300,
          estimatedCostUsd: 0.25,
        },
        config: resolveRunConfig({}),
      }),
    });
    const unlimitedSpawnsStatus = formatStatusReport(unlimitedSpawnsSnap);
    assert.match(unlimitedSpawnsStatus, /Spawns: 7$/m);
    assert.equal(unlimitedSpawnsStatus.includes("undefined"), false);
    assert.equal(unlimitedSpawnsStatus.includes("null"), false);

    const unlimitedSpawnsWidget = formatWidgetLines(unlimitedSpawnsSnap);
    assert.match(unlimitedSpawnsWidget[2], /spawns 7 · bb/);
    assert.equal(unlimitedSpawnsWidget[2].includes("undefined"), false);

    const spawnPausedStatus = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "spawn_ceiling" }),
      }),
    );
    assert.match(spawnPausedStatus, /--max-spawns <n\|none>/);
    const budgetPausedStatus = formatStatusReport(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    assert.match(budgetPausedStatus, /--max-budget <usd\|none>/);

    const help = formatHelpText();
    assert.match(help, /\/troop "<goal>"/);
    assert.match(help, /\/troop status/);
    assert.match(help, /\/troop diff/);
    assert.match(help, /\/troop undo/);
    assert.match(help, /\/troop stop/);
    assert.match(help, /\/troop configure/);
    assert.match(help, /\/troop help --all/);

    const fullHelp = formatHelpText({ all: true });
    assert.match(fullHelp, /\/troop plan/);
    assert.match(fullHelp, /\/troop review/);
    assert.match(fullHelp, /\/troop approve/);
    assert.match(fullHelp, /--worker-model/);
    assert.match(fullHelp, /\/troop add-task/);
  });

  it("formats effective config with source badges and untrusted project shell commands notice", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-fmt-"));
    try {
      const homeDir = path.join(tmp, "home");
      const repoRoot = path.join(tmp, "repo");
      fs.mkdirSync(repoRoot, { recursive: true });
      const opts = { homeDir, env: {} };

      saveGlobalConfig(
        {
          maxConcurrency: 6,
          maxBudgetUsd: 10,
          maxTotalSpawns: 40,
          subagentTimeoutMs: 900_000,
          scoutToolBudget: { soft: 25, hard: 40 },
          verifierToolBudget: { hard: 20 },
          roleModels: {
            "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "high" },
          },
        },
        opts,
      );
      saveProjectConfig(repoRoot, {
        proposalPolicy: "auto_admit",
        maxBudgetUsd: null,
        maxTotalSpawns: null,
        subagentTimeoutMs: null,
        verifierToolBudget: null,
        worktreeSetupCommand: "npm ci --offline",
        finalVerifyCommands: ["npm test"],
      });

      const effective = loadEffectiveConfig(repoRoot, opts);
      const formatted = formatEffectiveConfig(effective);
      assert.match(formatted, /worker\.model: anthropic\/claude-sonnet-4 \[global\]/);
      assert.match(formatted, /worker\.thinking: high \[global\]/);
      assert.match(formatted, /maxConcurrency: 6 \[global\]/);
      assert.match(formatted, /maxBudgetUsd: \(unlimited\) \[project\]/);
      assert.match(formatted, /maxTotalSpawns: \(unlimited\) \[project\]/);
      assert.match(formatted, /subagentTimeoutMs: \(unlimited\) \[project\]/);
      assert.match(formatted, /scoutToolBudget: 25\/40 \[global\]/);
      assert.match(formatted, /verifierToolBudget: \(unlimited\) \[project\]/);
      assert.equal(formatted.includes("[object Object]"), false);
      assert.match(formatted, /proposalPolicy: auto_admit \[project\]/);
      assert.match(formatted, /scout\.model: \(inherit\) \[default\]/);
      assert.match(formatted, /Untrusted project shell commands/);
      assert.match(formatted, /npm ci --offline/);
      assert.match(formatted, /npm test/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("formats compact widget lines and returns empty array for null snapshot", () => {
    assert.deepEqual(formatWidgetLines(null), []);

    const runningLines = formatWidgetLines(makeSnapshot());
    assert.equal(runningLines.length, 3);
    assert.match(runningLines[0], /running/);
    assert.match(runningLines[1], /1\/3 done/);
    assert.match(runningLines[2], /spawns 4\/20/);

    const pausedLines = formatWidgetLines(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "budget_exceeded" }),
      }),
    );
    assert.equal(pausedLines.length, 4);
    assert.match(pausedLines[3], /budget_exceeded/);
  });

  it("formats contract review summary with waves, compact paths, bulleted lists, and recommendation warning", () => {
    const recText = formatContractReviewSummary(makeDraft());
    assert.match(recText, /Swarm recommended/);
    assert.match(recText, /Wave 0:/);
    assert.match(recText, /Wave 1:/);
    assert.match(recText, /skipVerifier/);
    assert.match(recText, /skipPerMergeVerify/);
    assert.match(recText, /\.turbo/);
    assert.match(recText, /Assumptions:\n  - Node 24\+/);
    assert.match(recText, /Risks:\n  - Migration edge case/);
    assert.match(recText, /contracts\.md: \d+ bytes/);
    // Wave 0 task should not display a redundant deps label
    const wave0Block = recText.slice(
      recText.indexOf("Wave 0:"),
      recText.indexOf("Wave 1:"),
    );
    assert.doesNotMatch(wave0Block, /deps:/);
    assert.match(recText.slice(recText.indexOf("Wave 1:")), /deps: t0/);

    const warnText = formatContractReviewSummary(
      makeDraft({
        swarmRecommendation: {
          recommended: false,
          rationale: "Only 1 file needs edits",
        },
      }),
    );
    assert.match(warnText, /\[WARNING\] Swarm NOT recommended: Only 1 file needs edits/);

    // Multi-wave DAG + path truncation + capped bullets + unknown/cyclic deps fallback wave
    const complexText = formatContractReviewSummary(
      makeDraft({
        tasks: [
          {
            id: "t0",
            title: "Base schema",
            description: "Base",
            dependsOn: [],
            ownedPaths: [
              "src/schema/a.ts",
              "src/schema/b.ts",
              "src/schema/c.ts",
              "src/schema/d.ts",
              "src/schema/e.ts",
            ],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t1",
            title: "Service A",
            description: "A",
            dependsOn: ["t0"],
            ownedPaths: ["src/a.ts", "src/a-helper.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t2",
            title: "Integration",
            description: "Combines t0 and t1",
            dependsOn: ["t0", "t1"],
            ownedPaths: ["src/index.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t-cyc-a",
            title: "Cyclic A",
            description: "Cycle",
            dependsOn: ["t-cyc-b"],
            ownedPaths: ["src/cyc-a.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t-cyc-b",
            title: "Cyclic B",
            description: "Cycle",
            dependsOn: ["t-cyc-a"],
            ownedPaths: ["src/cyc-b.ts"],
            acceptanceCriteria: ["Ok"],
          },
          {
            id: "t-unknown",
            title: "Missing dep",
            description: "Unknown dep",
            dependsOn: ["does-not-exist"],
            ownedPaths: ["src/missing.ts"],
            acceptanceCriteria: ["Ok"],
          },
        ],
        assumptions: ["A1", "A2", "A3", "A4", "A5", "A6", "A7"],
        risks: ["R1", "R2", "R3", "R4", "R5", "R6"],
      }),
    );
    assert.match(complexText, /Wave 0:/);
    assert.match(complexText, /Wave 1:/);
    assert.match(complexText, /Wave 2:/);
    assert.match(complexText, /Wave 3 \(unresolved deps\):/);
    assert.ok(complexText.indexOf("Wave 0:") < complexText.indexOf("Wave 1:"));
    assert.ok(complexText.indexOf("Wave 1:") < complexText.indexOf("Wave 2:"));
    assert.ok(complexText.indexOf("Wave 2:") < complexText.indexOf("Wave 3 (unresolved deps):"));
    // 5 owned paths -> first 2 + (+3 more), remaining paths omitted
    assert.match(complexText, /paths: src\/schema\/a\.ts, src\/schema\/b\.ts \(\+3 more\)/);
    assert.doesNotMatch(complexText, /src\/schema\/e\.ts/);
    // 2 owned paths -> shown in full without (+N more)
    assert.match(complexText, /paths: src\/a\.ts, src\/a-helper\.ts\n/);
    // Bullet caps: 5 shown + (+N more)
    assert.match(complexText, /  - A5\n  \.\.\. \(\+2 more\)/);
    assert.doesNotMatch(complexText, /  - A6/);
    assert.match(complexText, /  - R5\n  \.\.\. \(\+1 more\)/);
    assert.doesNotMatch(complexText, /  - R6/);
  });

  it("round-trips contract review draft including config block, backwards compat, and validation", () => {
    const base = makeDraft();
    const serialized = serializeContractReviewForEditor(base);
    assert.match(serialized, /<!-- pi-troop:config:json:start -->/);
    assert.match(serialized, /<!-- pi-troop:config:json:end -->/);

    const modified = serialized
      .replace("export type Id = string;", "export type Id = number;")
      .replace("Core impl", "Updated core impl")
      .replace('"npm ci --offline"', '"pnpm install --frozen-lockfile"')
      .replace('".turbo"', '".cache/eslint"');

    const parsed = parseContractReviewFromEditor(modified, base);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.match(parsed.draft.contractsMarkdown, /export type Id = number;/);
      assert.equal(parsed.draft.tasks[1].title, "Updated core impl");
      assert.deepEqual(
        parsed.draft.suggestedFinalVerifyCommands,
        base.suggestedFinalVerifyCommands,
      );
      assert.equal(
        parsed.draft.suggestedWorktreeSetupCommand,
        "pnpm install --frozen-lockfile",
      );
      assert.deepEqual(parsed.draft.suggestedPreserveVerifyCachePaths, [
        ".cache/eslint",
      ]);
    }

    // Clearing optional config fields via null / "" / [] works cleanly
    const clearedConfigText = serialized.replace(
      /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
      [
        "<!-- pi-troop:config:json:start -->",
        JSON.stringify(
          {
            suggestedPerMergeVerifyCommands: [],
            suggestedFinalVerifyCommands: ["npm run check"],
            suggestedWorktreeSetupCommand: null,
            suggestedPreserveVerifyCachePaths: [],
          },
          null,
          2,
        ),
        "<!-- pi-troop:config:json:end -->",
      ].join("\n"),
    );
    const parsedCleared = parseContractReviewFromEditor(clearedConfigText, base);
    assert.equal(parsedCleared.ok, true);
    if (parsedCleared.ok) {
      assert.deepEqual(parsedCleared.draft.suggestedPerMergeVerifyCommands, []);
      assert.deepEqual(parsedCleared.draft.suggestedFinalVerifyCommands, [
        "npm run check",
      ]);
      assert.equal(parsedCleared.draft.suggestedWorktreeSetupCommand, undefined);
      assert.deepEqual(parsedCleared.draft.suggestedPreserveVerifyCachePaths, []);
    }

    // Empty string for suggestedWorktreeSetupCommand and null for cache paths clear them
    const clearedNullsText = serialized.replace(
      /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
      [
        "<!-- pi-troop:config:json:start -->",
        JSON.stringify(
          {
            suggestedWorktreeSetupCommand: "   ",
            suggestedPreserveVerifyCachePaths: null,
          },
          null,
          2,
        ),
        "<!-- pi-troop:config:json:end -->",
      ].join("\n"),
    );
    const parsedNulls = parseContractReviewFromEditor(clearedNullsText, base);
    assert.equal(parsedNulls.ok, true);
    if (parsedNulls.ok) {
      assert.equal(parsedNulls.draft.suggestedWorktreeSetupCommand, undefined);
      assert.equal(parsedNulls.draft.suggestedPreserveVerifyCachePaths, undefined);
      assert.deepEqual(
        parsedNulls.draft.suggestedPerMergeVerifyCommands,
        base.suggestedPerMergeVerifyCommands,
      );
    }

    // Backwards compatibility: config block absent keeps baseDraft config values
    const legacyWithoutConfig = serialized.replace(
      /\n<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->\n/,
      "\n",
    );
    const parsedLegacy = parseContractReviewFromEditor(legacyWithoutConfig, base);
    assert.equal(parsedLegacy.ok, true);
    if (parsedLegacy.ok) {
      assert.deepEqual(
        parsedLegacy.draft.suggestedPerMergeVerifyCommands,
        base.suggestedPerMergeVerifyCommands,
      );
      assert.deepEqual(
        parsedLegacy.draft.suggestedFinalVerifyCommands,
        base.suggestedFinalVerifyCommands,
      );
      assert.equal(
        parsedLegacy.draft.suggestedWorktreeSetupCommand,
        base.suggestedWorktreeSetupCommand,
      );
      assert.deepEqual(
        parsedLegacy.draft.suggestedPreserveVerifyCachePaths,
        base.suggestedPreserveVerifyCachePaths,
      );
    }

    // Raw markdown edit (without markers) updates contractsMarkdown cleanly
    const rawOnly = parseContractReviewFromEditor("# Just Contracts", base);
    assert.equal(rawOnly.ok, true);
    if (rawOnly.ok) {
      assert.equal(rawOnly.draft.contractsMarkdown, "# Just Contracts");
      assert.deepEqual(rawOnly.draft.tasks, base.tasks);
    }

    // Malformed tasks JSON rejected cleanly
    const badJson = parseContractReviewFromEditor(
      serialized.replace('"t0"', "{bad json"),
      base,
    );
    assert.equal(badJson.ok, false);

    // Malformed config markers, JSON, types, and unknown keys rejected with clear errors
    const missingCfgEnd = parseContractReviewFromEditor(
      serialized.replace("<!-- pi-troop:config:json:end -->", ""),
      base,
    );
    assert.equal(missingCfgEnd.ok, false);
    if (!missingCfgEnd.ok) {
      assert.match(missingCfgEnd.error, /pi-troop:config:json:start/);
    }

    const badCfgJson = parseContractReviewFromEditor(
      serialized.replace(
        /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
        "<!-- pi-troop:config:json:start -->\n{not json\n<!-- pi-troop:config:json:end -->",
      ),
      base,
    );
    assert.equal(badCfgJson.ok, false);
    if (!badCfgJson.ok) {
      assert.match(badCfgJson.error, /Invalid config JSON/);
    }

    const arrayCfg = parseContractReviewFromEditor(
      serialized.replace(
        /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
        "<!-- pi-troop:config:json:start -->\n[]\n<!-- pi-troop:config:json:end -->",
      ),
      base,
    );
    assert.equal(arrayCfg.ok, false);
    if (!arrayCfg.ok) {
      assert.match(arrayCfg.error, /must be a JSON object/);
    }

    const unknownCfgKey = parseContractReviewFromEditor(
      serialized.replace(
        /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
        '<!-- pi-troop:config:json:start -->\n{"bogusKey": 1}\n<!-- pi-troop:config:json:end -->',
      ),
      base,
    );
    assert.equal(unknownCfgKey.ok, false);
    if (!unknownCfgKey.ok) {
      assert.match(unknownCfgKey.error, /Unknown config field "bogusKey"/);
    }

    const badCmdElement = parseContractReviewFromEditor(
      serialized.replace(
        /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
        '<!-- pi-troop:config:json:start -->\n{"suggestedFinalVerifyCommands": [""]}\n<!-- pi-troop:config:json:end -->',
      ),
      base,
    );
    assert.equal(badCmdElement.ok, false);
    if (!badCmdElement.ok) {
      assert.match(badCmdElement.error, /suggestedFinalVerifyCommands\[0\]/);
    }

    const badSetupType = parseContractReviewFromEditor(
      serialized.replace(
        /<!-- pi-troop:config:json:start -->[\s\S]*<!-- pi-troop:config:json:end -->/,
        '<!-- pi-troop:config:json:start -->\n{"suggestedWorktreeSetupCommand": 123}\n<!-- pi-troop:config:json:end -->',
      ),
      base,
    );
    assert.equal(badSetupType.ok, false);
    if (!badSetupType.ok) {
      assert.match(badSetupType.error, /suggestedWorktreeSetupCommand/);
    }
  });
});

describe("extensions/index.ts Pi wiring & lifecycle", () => {
  const prevChildEnv = process.env.PI_SUBAGENT_CHILD;
  const prevGlobalCfgEnv = process.env.PI_TROOP_GLOBAL_CONFIG;
  let isolatedTmpDir: string | null = null;

  beforeEach(() => {
    isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-troop-ext-"));
    process.env.PI_TROOP_GLOBAL_CONFIG = path.join(
      isolatedTmpDir,
      "global-troop.json",
    );
  });

  afterEach(() => {
    if (prevChildEnv === undefined) {
      delete process.env.PI_SUBAGENT_CHILD;
    } else {
      process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
    if (prevGlobalCfgEnv === undefined) {
      delete process.env.PI_TROOP_GLOBAL_CONFIG;
    } else {
      process.env.PI_TROOP_GLOBAL_CONFIG = prevGlobalCfgEnv;
    }
    if (isolatedTmpDir) {
      fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
      isolatedTmpDir = null;
    }
  });

  function makeFakePi() {
    const events = new Map<string, (ev: unknown, ctx: ExtensionContext) => unknown>();
    const busListeners = new Map<string, Set<(data: unknown) => void>>();
    const commands = new Map<
      string,
      {
        description?: string;
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
      }
    >();
    const pi = {
      on(name: string, handler: (ev: unknown, ctx: ExtensionContext) => unknown) {
        events.set(name, handler);
        return () => events.delete(name);
      },
      registerCommand(
        name: string,
        opts: {
          description?: string;
          getArgumentCompletions?: (prefix: string) => unknown;
          handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
        },
      ) {
        commands.set(name, opts);
      },
      events: {
        emit(channel: string, data?: unknown) {
          const handlers = busListeners.get(channel);
          if (!handlers) return;
          for (const handler of [...handlers]) {
            handler(data);
          }
        },
        on(channel: string, handler: (data: unknown) => void) {
          let set = busListeners.get(channel);
          if (!set) {
            set = new Set();
            busListeners.set(channel, set);
          }
          set.add(handler);
          return () => {
            set?.delete(handler);
          };
        },
      },
    } as unknown as ExtensionAPI;
    return { pi, events, commands, busListeners };
  }

  function makeFakeCtx(opts?: {
    hasUI?: boolean;
    selects?: Array<string | undefined>;
    inputs?: Array<string | undefined>;
    editors?: Array<string | undefined>;
    confirms?: boolean[];
    availableModels?: Array<{ provider?: string; id: string } | string>;
  }) {
    const notifications: Array<{ message: string; type?: string }> = [];
    const widgets: Array<{ key: string; content: unknown }> = [];
    const statuses: Array<{ key: string; text: string | undefined }> = [];
    const selectCalls: Array<{ title: string; options: string[] }> = [];
    const inputCalls: Array<{ title: string; prefill?: string }> = [];
    const editorCalls: Array<{ title: string; prefill?: string }> = [];
    const confirmCalls: Array<{ title: string; message?: string }> = [];
    const selectQueue = [...(opts?.selects ?? [])];
    const inputQueue = [...(opts?.inputs ?? [])];
    const editorQueue = [...(opts?.editors ?? [])];
    const confirmQueue = [...(opts?.confirms ?? [])];

    const ctx = {
      cwd: "/tmp/fake-repo",
      hasUI: opts?.hasUI ?? true,
      ...(opts?.availableModels !== undefined
        ? {
            modelRegistry: {
              getAvailable: () => opts.availableModels,
            },
          }
        : {}),
      sessionManager: {
        getSessionId: () => "sess-1",
        getSessionFile: () => "/tmp/sess-1.jsonl",
      },
      ui: {
        notify(message: string, type?: string) {
          notifications.push({ message, type });
        },
        setWidget(key: string, content: unknown) {
          widgets.push({ key, content });
        },
        setStatus(key: string, text: string | undefined) {
          statuses.push({ key, text });
        },
        async select(title: string, options: string[]) {
          selectCalls.push({ title, options: [...options] });
          return selectQueue.shift();
        },
        async input(title: string, prefill?: string) {
          inputCalls.push({ title, prefill });
          return inputQueue.shift();
        },
        async editor(title: string, prefill?: string) {
          editorCalls.push({ title, prefill });
          return editorQueue.shift();
        },
        async confirm(title: string, message?: string) {
          confirmCalls.push({ title, message });
          return confirmQueue.shift() ?? true;
        },
      },
    } as unknown as ExtensionCommandContext;

    return {
      ctx,
      notifications,
      widgets,
      statuses,
      selectCalls,
      inputCalls,
      editorCalls,
      confirmCalls,
    };
  }

  function makeProposal(overrides?: Partial<ProposedTask>): ProposedTask {
    return {
      id: "p1",
      proposedByTaskId: "t0",
      proposedByAttempt: 1,
      title: "Add helper module",
      description: "Extract shared helper",
      dependsOn: ["t0"],
      blocks: ["t2"],
      ownedPaths: ["src/helper.ts"],
      acceptanceCriteria: ["Helper tests pass"],
      rationale: "Avoid duplicated logic across workers",
      status: "pending",
      ...overrides,
    };
  }

  function makeAmendmentDraft(
    overrides?: Partial<ContractAmendmentDraft>,
  ): ContractAmendmentDraft {
    const amendedContractsMarkdown =
      "# Contract v2\n\n## Types\nexport type Id = number;\n";
    return {
      summary: "Update Id type to number",
      amendedContractsMarkdown,
      contractsUnifiedDiff: computeUnifiedDiff(
        "# Contract v1",
        amendedContractsMarkdown,
      ),
      reconciliationTasks: [
        {
          id: "t-rec-1",
          title: "Migrate callers to numeric Id",
          description: "Update callers",
          dependsOn: ["t0"],
          ownedPaths: ["src/migrate.ts"],
          acceptanceCriteria: ["Compiles cleanly"],
        },
      ],
      staleTaskDispositions: [
        {
          taskId: "t2",
          action: "whitelist",
          rationale: "Does not touch Id type",
        },
      ],
      ...overrides,
    };
  }

  function makeFakeController(
    initialSnap = makeSnapshot(),
    fakeOpts?: {
      draft?: ScoutDraft;
      proposals?: ProposalSpliceDiagnostics[];
      staleTasks?: TaskNode[];
      amendmentDraft?: ContractAmendmentDraft;
      steerError?: Error;
      blackboard?: BlackboardEntry[];
      auditEvents?: TroopEvent[];
    },
  ) {
    let snap = initialSnap;
    let currentDraft: ScoutDraft | undefined = fakeOpts?.draft;
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const proposals: ProposalSpliceDiagnostics[] = [
      ...(fakeOpts?.proposals ?? []),
    ];
    let nextAdmittedIdx = 1;

    const recomputePendingCount = () => {
      const pendingCount = proposals.filter(
        (d) => d.proposal.status === "pending",
      ).length;
      snap = {
        ...snap,
        pendingProposalsCount: pendingCount,
      };
    };

    const ctrl: TroopControllerLike = {
      getDraft() {
        return currentDraft;
      },
      async rescout(feedback) {
        calls.push({ method: "rescout", args: [feedback] });
        currentDraft = makeDraft({
          contractsMarkdown: `# Revised for: ${feedback}`,
        });
        return currentDraft;
      },
      async approveAndFreeze(draft, overrides) {
        calls.push({ method: "approveAndFreeze", args: [draft, overrides] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "running", contractVersion: 1 },
          contractsMarkdown: draft.contractsMarkdown,
        };
        return snap.run;
      },
      async waitUntilSettled() {
        calls.push({ method: "waitUntilSettled", args: [] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "completed" },
        };
        return snap.run;
      },
      async pause(opts) {
        calls.push({ method: "pause", args: [opts] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "paused", pauseReason: opts?.reason ?? "user" },
        };
      },
      async resume(opts) {
        calls.push({ method: "resume", args: [opts] });
        snap = {
          ...snap,
          run: { ...snap.run, status: "running", pauseReason: undefined },
        };
      },
      async retryTask(taskId) {
        calls.push({ method: "retryTask", args: [taskId] });
      },
      async skipTask(taskId, opts) {
        calls.push({ method: "skipTask", args: [taskId, opts] });
      },
      async addTask(input) {
        calls.push({ method: "addTask", args: [input] });
        return makeTask({ id: input.id ?? "t99", title: input.title, status: "pending" });
      },
      async diagnose() {
        calls.push({ method: "diagnose", args: [] });
        return makeDraft();
      },
      async applyDiagnosis(draft, opts) {
        calls.push({ method: "applyDiagnosis", args: [draft, opts] });
        return [makeTask({ id: "t-fix", title: "Fix" })];
      },
      listProposals(status) {
        calls.push({ method: "listProposals", args: [status] });
        return status
          ? proposals.filter((d) => d.proposal.status === status)
          : [...proposals];
      },
      async approveProposal(proposalId, opts) {
        calls.push({ method: "approveProposal", args: [proposalId, opts] });
        const diag = proposals.find((d) => d.proposal.id === proposalId);
        if (!diag) {
          throw new Error(`Unknown proposal "${proposalId}"`);
        }
        const taskId = `p-task-${nextAdmittedIdx++}`;
        diag.proposal = {
          ...diag.proposal,
          status: "approved",
          admittedTaskId: taskId,
          dependsOn: opts?.dependsOn ?? diag.proposal.dependsOn,
          blocks: opts?.blocks ?? diag.proposal.blocks,
          ownedPaths: opts?.ownedPaths ?? diag.proposal.ownedPaths,
        };
        const task = makeTask({
          id: taskId,
          title: diag.proposal.title,
          status: "ready",
          dependsOn: diag.proposal.dependsOn,
          ownedPaths: diag.proposal.ownedPaths,
        });
        recomputePendingCount();
        return { proposal: diag.proposal, task };
      },
      async rejectProposal(proposalId, reason) {
        calls.push({ method: "rejectProposal", args: [proposalId, reason] });
        const diag = proposals.find((d) => d.proposal.id === proposalId);
        if (!diag) {
          throw new Error(`Unknown proposal "${proposalId}"`);
        }
        diag.proposal = {
          ...diag.proposal,
          status: "rejected",
          rejectionReason: reason ?? "Rejected by operator",
        };
        recomputePendingCount();
        return diag.proposal;
      },
      listStaleTasksForAmendment() {
        calls.push({ method: "listStaleTasksForAmendment", args: [] });
        if (fakeOpts?.staleTasks) {
          return [...fakeOpts.staleTasks];
        }
        return snap.tasks.filter(
          (t) =>
            t.status === "queued_for_merge" ||
            (t.status === "ready" && t.leaseHeld),
        );
      },
      async draftAmendment(feedback) {
        calls.push({ method: "draftAmendment", args: [feedback] });
        const base = fakeOpts?.amendmentDraft ?? makeAmendmentDraft();
        if (feedback) {
          return {
            ...base,
            summary: `${base.summary} (${feedback})`,
          };
        }
        return base;
      },
      async applyAmendment(draft, opts) {
        calls.push({ method: "applyAmendment", args: [draft, opts] });
        const stale = ctrl.listStaleTasksForAmendment().map((t) => t.id);
        const whitelistedTaskIds = [...(opts?.whitelistedTaskIds ?? [])];
        const wlSet = new Set(whitelistedTaskIds);
        const resetTaskIds = stale.filter((id) => !wlSet.has(id));
        const nextVersion = snap.run.contractVersion + 1;
        snap = {
          ...snap,
          run: {
            ...snap.run,
            contractVersion: nextVersion,
            contractSha256: `sha-v${nextVersion}`,
          },
          contractsMarkdown: draft.amendedContractsMarkdown,
          pendingContractBlockersCount: 0,
        };
        const addedTasks = draft.reconciliationTasks.map((t) =>
          makeTask({
            id: t.id,
            title: t.title,
            status: "pending",
            dependsOn: t.dependsOn,
            ownedPaths: t.ownedPaths,
          }),
        );
        const result: ApplyAmendmentResult = {
          run: snap.run,
          addedTasks,
          whitelistedTaskIds,
          resetTaskIds,
          resolvedBlockersCount: 1,
        };
        return result;
      },
      async steerTask(taskId, message) {
        calls.push({ method: "steerTask", args: [taskId, message] });
        if (fakeOpts?.steerError) {
          throw fakeOpts.steerError;
        }
      },
      async diff(taskId) {
        calls.push({ method: "diff", args: [taskId] });
        return {
          stat: "1 file changed",
          patch: "+export const ok = true;",
          truncated: false,
        };
      },
      async apply(mode, branchName) {
        calls.push({ method: "apply", args: [mode, branchName] });
        return { ok: true, mode, headSha: "abcdef1234567890", branchName };
      },
      async failRun(reason) {
        calls.push({ method: "failRun", args: [reason] });
        snap = { ...snap, run: { ...snap.run, status: "failed" } };
      },
      async abort() {
        calls.push({ method: "abort", args: [] });
        snap = { ...snap, run: { ...snap.run, status: "aborted" } };
      },
      async clean(opts) {
        calls.push({ method: "clean", args: [opts] });
      },
      getSnapshot() {
        return snap;
      },
      inspectTask(taskId): TaskInspection {
        calls.push({ method: "inspectTask", args: [taskId] });
        const task = snap.tasks.find((t) => t.id === taskId);
        if (!task) {
          throw new Error(`Unknown task "${taskId}"`);
        }
        const activeActivity = snap.activeWorkerActivities?.[taskId];
        return {
          runId: snap.run.id,
          task,
          blackboard: (fakeOpts?.blackboard ?? []).filter(
            (e) => e.taskId === taskId,
          ),
          proposals: proposals
            .map((d) => d.proposal)
            .filter((p) => p.proposedByTaskId === taskId),
          ...(activeActivity ? { activeActivity } : {}),
        };
      },
      getRecentAuditEvents(limit = 20): TroopEvent[] {
        calls.push({ method: "getRecentAuditEvents", args: [limit] });
        const events = fakeOpts?.auditEvents ?? [];
        const safeLimit = Math.min(200, Math.max(1, Math.floor(limit)));
        return events.slice(-safeLimit);
      },
      getLastDiagnostic() {
        return snap.lastDiagnostic;
      },
      async shutdown() {
        calls.push({ method: "shutdown", args: [] });
      },
    };

    return { ctrl, calls };
  }

  it("exits immediately when PI_SUBAGENT_CHILD=1 without registering commands or hooks", () => {
    process.env.PI_SUBAGENT_CHILD = "1";
    const { pi, events, commands } = makeFakePi();
    createPiTroopExtension()(pi);
    assert.equal(commands.size, 0);
    assert.equal(events.size, 0);
  });

  it("handles session_start reconciliation, widget updates, operational commands, and session_shutdown cleanup", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
    );
    let rolesDisposed = 0;

    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({
        ok: true,
        dispose() {
          rolesDisposed++;
        },
      }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => ctrl,
    };

    createPiTroopExtension(deps)(pi);
    assert.ok(commands.has("troop"));

    // Completions expose slimmed primary subcommands
    const troopCmd = commands.get("troop")!;
    const stComps = troopCmd.getArgumentCompletions?.("st") as Array<{ value: string }>;
    assert.deepEqual(
      stComps.map((c) => c.value).sort(),
      ["status", "stop"],
    );
    const allComps = troopCmd.getArgumentCompletions?.("") as Array<{ value: string }>;
    assert.deepEqual(
      allComps.map((c) => c.value).sort(),
      ["configure", "diff", "help", "status", "stop", "undo"],
    );
    assert.equal(troopCmd.getArgumentCompletions?.("resume --"), null);

    // session_start reconciles active run and sets widget
    const { ctx, notifications, widgets, statuses } = makeFakeCtx({
      confirms: [true, true],
    });
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    assert.ok(widgets.some((w) => w.key === "pi-troop" && Array.isArray(w.content)));
    assert.ok(notifications.some((n) => /Recovered pi-troop run/.test(n.message)));

    // Commands
    await troopCmd.handler("help", ctx);
    assert.ok(notifications.some((n) => /\/troop "<goal>"/.test(n.message)));

    await troopCmd.handler("status", ctx);
    assert.ok(notifications.some((n) => /Refactor storage layer/.test(n.message)));

    await troopCmd.handler("resume --max-budget 10 --max-spawns 40", ctx);
    await troopCmd.handler("resume --max-budget=none --max-spawns unlimited", ctx);
    const resumeCalls = calls.filter((c) => c.method === "resume");
    assert.deepEqual(resumeCalls[0]?.args[0], {
      maxBudgetUsd: 10,
      maxTotalSpawns: 40,
    });
    assert.deepEqual(resumeCalls[1]?.args[0], {
      maxBudgetUsd: null,
      maxTotalSpawns: null,
    });
    await troopCmd.handler("pause --stop-active", ctx);
    await troopCmd.handler("retry t1", ctx);
    await troopCmd.handler("skip t2 --unblock-dependents", ctx);
    await troopCmd.handler(
      'add-task --before t2 --title "Patch" --paths "src/p.ts"',
      ctx,
    );
    await troopCmd.handler("diff", ctx);
    await troopCmd.handler("apply ff", ctx);
    await troopCmd.handler("diagnose", ctx);
    await troopCmd.handler("fail manual stop", ctx);
    await troopCmd.handler("clean --delete-branches", ctx);

    const methods = calls.map((c) => c.method);
    assert.ok(methods.includes("resume"));
    assert.ok(methods.includes("pause"));
    assert.ok(methods.includes("retryTask"));
    assert.ok(methods.includes("skipTask"));
    assert.ok(methods.includes("addTask"));
    assert.ok(methods.includes("diff"));
    assert.ok(methods.includes("apply"));
    assert.ok(methods.includes("diagnose"));
    assert.ok(methods.includes("applyDiagnosis"));
    assert.ok(methods.includes("failRun"));
    assert.ok(methods.includes("clean"));

    // session_shutdown disposes roles and clears widget/status
    await events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
    assert.equal(rolesDisposed, 1);
    assert.equal(widgets[widgets.length - 1].content, undefined);
    assert.equal(statuses[statuses.length - 1].text, undefined);
  });

  it("drives interactive contract_review (edit, re-scout, approve) and single-agent exit", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let nextDraft = makeDraft({
      swarmRecommendation: { recommended: false, rationale: "Too small" },
    });

    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      startScout: async () => ({ controller: ctrl, draft: nextDraft }),
    };

    createPiTroopExtension(deps)(pi);
    const troopCmd = commands.get("troop")!;

    // 1. Single-agent exit when swarm is not recommended
    const ctx1 = makeFakeCtx({
      selects: ["Single-agent exit (abort swarm)"],
    });
    await troopCmd.handler("plan Small tweak", ctx1.ctx);
    assert.equal(calls[calls.length - 1].method, "abort");

    // 2. Interactive edit -> re-scout -> approve on /troop run
    nextDraft = makeDraft();
    const ctx2 = makeFakeCtx({
      selects: [
        "Edit contracts.md",
        "Re-scout with feedback",
        "Approve & start swarm",
      ],
      editors: ["# Edited Contract"],
      inputs: ["Split t1 further"],
    });
    await troopCmd.handler("run Big refactor", ctx2.ctx);
    // Interactive /troop run returns without blocking; let detached settlement complete.
    await new Promise((r) => setImmediate(r));
    assert.ok(calls.some((c) => c.method === "rescout"));
    assert.ok(calls.some((c) => c.method === "approveAndFreeze"));
    assert.ok(calls.some((c) => c.method === "waitUntilSettled"));

    // 3. Headless /troop run --yes cleanly shuts down prior completed controller and auto-approves without UI prompts
    const callsBeforeHeadless = calls.length;
    const ctx3 = makeFakeCtx({ hasUI: false });
    await troopCmd.handler("run --yes Headless refactor", ctx3.ctx);
    const headlessMethods = calls.slice(callsBeforeHeadless).map((c) => c.method);
    assert.deepEqual(headlessMethods, [
      "shutdown",
      "approveAndFreeze",
      "waitUntilSettled",
      "apply",
      "clean",
    ]);
  });

  it("handles /troop status cleanly when no active run exists", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const deps: Partial<PiTroopExtensionDeps> = {
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
    };
    createPiTroopExtension(deps)(pi);

    const { ctx, notifications } = makeFakeCtx();
    await commands.get("troop")!.handler("status", ctx);
    assert.ok(notifications.some((n) => /No pi-troop runs found/.test(n.message)));
  });

  it("supports terminal runs for status/diff/apply/clean, interactive --yes, registerRoles retry, and review-loop validation recovery", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Terminal run fallback via openLatestRun (e.g. after /troop abort or reload on completed run)
    const { pi: pi1, commands: cmds1 } = makeFakePi();
    const { ctrl: completedCtrl, calls: completedCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => completedCtrl,
    })(pi1);

    const c1 = makeFakeCtx({ hasUI: true });
    // resume must NOT open a terminal run
    await cmds1.get("troop")!.handler("resume", c1.ctx);
    assert.ok(c1.notifications.some((n) => /No active pi-troop run/.test(n.message)));
    // status, diff, apply, clean DO open the latest terminal run
    await cmds1.get("troop")!.handler("status", c1.ctx);
    await cmds1.get("troop")!.handler("diff", c1.ctx);
    await cmds1.get("troop")!.handler("apply ff", c1.ctx);
    await cmds1.get("troop")!.handler("clean --delete-branches", c1.ctx);
    assert.deepEqual(
      completedCalls.map((c) => c.method),
      ["diff", "apply", "clean"],
    );

    // 2. Interactive /troop run --yes skips select prompts AND retries registerRoles after initial failure
    const { pi: pi2, events: ev2, commands: cmds2 } = makeFakePi();
    const { ctrl: yesCtrl, calls: yesCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let regAttempts = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => {
        regAttempts++;
        if (regAttempts === 1) {
          return { ok: false, dispose() {}, error: new Error("pi-subagents not ready yet") };
        }
        return { ok: true, dispose() {} };
      },
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: yesCtrl, draft: makeDraft() }),
    })(pi2);

    const c2 = makeFakeCtx({ hasUI: true });
    // Override select to fail if called (proves --yes bypasses prompts even with hasUI: true)
    c2.ctx.ui.select = async () => {
      throw new Error("select should not be called with --yes");
    };
    await ev2.get("session_start")?.({ type: "session_start", reason: "startup" }, c2.ctx);
    assert.equal(regAttempts, 1);
    await cmds2.get("troop")!.handler("run --yes Interactive auto-approve", c2.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(regAttempts, 2);
    assert.deepEqual(
      yesCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled", "apply", "clean"],
    );

    // 3. Validation error in approveAndFreeze keeps user in review loop so they can edit & retry
    const { pi: pi3, commands: cmds3 } = makeFakePi();
    const { ctrl: retryCtrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let freezeAttempts = 0;
    const origFreeze = retryCtrl.approveAndFreeze.bind(retryCtrl);
    retryCtrl.approveAndFreeze = async (draft, overrides) => {
      freezeAttempts++;
      if (freezeAttempts === 1) {
        throw new Error("Task dependency cycle detected");
      }
      return origFreeze(draft, overrides);
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: retryCtrl, draft: makeDraft() }),
    })(pi3);

    const c3 = makeFakeCtx({
      hasUI: true,
      selects: [
        "Approve & start swarm",
        "Edit contracts.md",
        "Approve & start swarm",
      ],
      editors: ["# Fixed Contract"],
    });
    await cmds3.get("troop")!.handler("plan Recover from bad edit", c3.ctx);
    assert.equal(freezeAttempts, 2);
    assert.ok(
      c3.notifications.some((n) => /Contract validation failed: Task dependency cycle/.test(n.message)),
    );
    assert.equal(retryCtrl.getSnapshot().run.status, "running");
  });

  it("runs /troop \"<goal>\" straight through with auto-apply, supports --no-apply, and falls back safely on apply failure", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Default /troop "<goal>" skips contract prompts, auto-applies via ff, and cleans up branches/worktrees
    const { pi: pi1, commands: cmds1 } = makeFakePi();
    const { ctrl: okCtrl, calls: okCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    let capturedGoal = "";
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (goal) => {
        capturedGoal = goal;
        return { controller: okCtrl, draft: makeDraft() };
      },
    })(pi1);

    const c1 = makeFakeCtx({ hasUI: true });
    c1.ctx.ui.select = async () => {
      throw new Error("select should not be called for /troop \"<goal>\"");
    };
    await cmds1.get("troop")!.handler('"Migrate storage layer to async API"', c1.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(capturedGoal, "Migrate storage layer to async API");
    assert.deepEqual(
      okCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled", "apply", "clean"],
    );
    assert.deepEqual(okCalls[2].args, ["auto", undefined]);
    assert.deepEqual(okCalls[3].args, [{ deleteBranches: true }]);
    assert.ok(
      c1.notifications.some(
        (n) =>
          n.type === "info" &&
          /Applied swarm changes to your current branch/.test(n.message) &&
          /git diff /.test(n.message),
      ),
    );

    // 2. Dirty working tree / failed auto-apply keeps integration branch intact (no clean call) and warns clearly
    const { pi: pi2, commands: cmds2 } = makeFakePi();
    const { ctrl: dirtyCtrl, calls: dirtyCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    dirtyCtrl.apply = async (mode, branchName) => {
      dirtyCalls.push({ method: "apply", args: [mode, branchName] });
      return {
        ok: false,
        mode,
        error: "Working tree is dirty; commit or stash changes",
      };
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: dirtyCtrl, draft: makeDraft() }),
    })(pi2);

    const c2 = makeFakeCtx({ hasUI: true });
    await cmds2.get("troop")!.handler('"Refactor cache layer"', c2.ctx);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      dirtyCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled", "apply"],
    );
    assert.ok(
      c2.notifications.some(
        (n) =>
          n.type === "warning" &&
          /could not auto-apply/.test(n.message) &&
          /\/troop diff/.test(n.message) &&
          /\/troop apply/.test(n.message),
      ),
    );

    // 3. --no-apply skips auto-apply and cleanup
    const { pi: pi3, commands: cmds3 } = makeFakePi();
    const { ctrl: noApplyCtrl, calls: noApplyCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: noApplyCtrl, draft: makeDraft() }),
    })(pi3);

    const c3 = makeFakeCtx({ hasUI: true });
    await cmds3.get("troop")!.handler('--no-apply "Keep on integration branch"', c3.ctx);
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(
      noApplyCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled"],
    );

    // 4. Paused/failed run never auto-applies
    const { pi: pi4, commands: cmds4 } = makeFakePi();
    const { ctrl: pausedCtrl, calls: pausedCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    pausedCtrl.waitUntilSettled = async () => {
      pausedCalls.push({ method: "waitUntilSettled", args: [] });
      await pausedCtrl.pause({ reason: "task_failed" });
      return pausedCtrl.getSnapshot().run;
    };
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async () => ({ controller: pausedCtrl, draft: makeDraft() }),
    })(pi4);

    const c4 = makeFakeCtx({ hasUI: true });
    await cmds4.get("troop")!.handler('"Partially failing run"', c4.ctx);
    assert.ok(!pausedCalls.some((c) => c.method === "apply"));
    assert.ok(!pausedCalls.some((c) => c.method === "clean"));
  });

  it("retries registerRoles on subagents:rpc:v1:ready and unsubscribes on session_shutdown", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events, commands, busListeners } = makeFakePi();
    let regAttempts = 0;
    let runnerIsAvailable: (() => boolean) | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => {
        regAttempts++;
        if (regAttempts === 1) {
          return {
            ok: false,
            dispose() {},
            error: new Error("pi-subagents not loaded yet"),
          };
        }
        return { ok: true, dispose() {} };
      },
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: (_pi, opts) => {
        runnerIsAvailable = opts.isAvailable;
        return new FakeRunnerAdapter();
      },
      openActive: async () => null,
      openLatestRun: async () => null,
    })(pi);

    assert.equal(busListeners.get(SUBAGENT_RPC_READY_EVENT)?.size, 1);

    const { ctx } = makeFakeCtx();
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    assert.equal(regAttempts, 1);
    assert.equal(runnerIsAvailable?.(), false);

    // pi-subagents finishes loading and emits subagents:rpc:v1:ready
    pi.events.emit(SUBAGENT_RPC_READY_EVENT, { version: 1 });
    assert.equal(regAttempts, 2);
    assert.equal(runnerIsAvailable?.(), true);

    // Subsequent ready events are a no-op once roles are registered
    pi.events.emit(SUBAGENT_RPC_READY_EVENT, { version: 1 });
    assert.equal(regAttempts, 2);

    // Completions expose slimmed primary commands (st -> status, stop; un -> undo)
    const troopCmd = commands.get("troop")!;
    const stComp = troopCmd.getArgumentCompletions?.("st") as Array<{ value: string }>;
    assert.deepEqual(stComp.map((c) => c.value).sort(), ["status", "stop"]);
    const unComp = troopCmd.getArgumentCompletions?.("un") as Array<{ value: string }>;
    assert.deepEqual(unComp.map((c) => c.value), ["undo"]);

    // session_shutdown unsubscribes ready listener cleanly
    await events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, ctx);
    assert.equal(busListeners.get(SUBAGENT_RPC_READY_EVENT)?.size ?? 0, 0);
  });

  it("forwards --proposal-policy and --worker-mode configOverrides on /troop plan and /troop run", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const capturedConfigs: Array<Partial<RunConfig> | undefined> = [];
    const { ctrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      startScout: async (_goal, opts) => {
        capturedConfigs.push(opts.config);
        return { controller: ctrl, draft: makeDraft() };
      },
    })(pi);

    const troopCmd = commands.get("troop")!;
    const c1 = makeFakeCtx({ selects: ["Approve & start swarm"] });
    await troopCmd.handler(
      'plan --proposal-policy auto_admit --worker-mode rpc_detached "Split service"',
      c1.ctx,
    );

    // Make run terminal so /troop run can start a fresh one
    await ctrl.failRun("reset");
    const c2 = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      'run --yes --proposal-policy=human_gate --worker-mode=rpc_detached "Run detached"',
      c2.ctx,
    );

    assert.deepEqual(capturedConfigs, [
      { proposalPolicy: "auto_admit", workerExecutionMode: "rpc_detached" },
      { proposalPolicy: "human_gate", workerExecutionMode: "rpc_detached" },
    ]);
  });

  it("wires /troop proposals direct approve/reject and interactive review (live running and paused)", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const p1 = makeProposal({ id: "p1", title: "Add helper", blocks: ["t2"] });
    const p2 = makeProposal({ id: "p2", title: "Extra cache", blocks: ["t3"] });
    const p3 = makeProposal({ id: "p3", title: "Split parser", blocks: ["t4"] });
    const p4 = makeProposal({ id: "p4", title: "Docs cleanup", blocks: [] });

    const { pi, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "running" }),
        pendingProposalsCount: 4,
      }),
      {
        proposals: [
          { proposal: p1, spliceableBlocks: ["t2"], nonSpliceableBlocks: [] },
          { proposal: p2, spliceableBlocks: ["t3"], nonSpliceableBlocks: [] },
          {
            proposal: p3,
            spliceableBlocks: [],
            nonSpliceableBlocks: [{ taskId: "t4", status: "running", leaseHeld: true }],
          },
          { proposal: p4, spliceableBlocks: [], nonSpliceableBlocks: [] },
        ],
      },
    );

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => ctrl,
    })(pi);

    const troopCmd = commands.get("troop")!;

    // 1. Direct approve with --deps, --blocks, --paths overrides
    const c1 = makeFakeCtx();
    await troopCmd.handler(
      "proposals approve p1 --deps t0 --blocks t2 --paths src/helper-v2.ts",
      c1.ctx,
    );
    const approveCall = calls.find((c) => c.method === "approveProposal");
    assert.deepEqual(approveCall?.args, [
      "p1",
      { dependsOn: ["t0"], blocks: ["t2"], ownedPaths: ["src/helper-v2.ts"] },
    ]);
    assert.ok(
      c1.notifications.some((n) =>
        /Approved proposal p1 -> admitted task p-task-1.*spliced before: t2/.test(
          n.message,
        ),
      ),
    );
    assert.ok(c1.widgets.length > 0);

    // 2. Direct reject with reason
    const c2 = makeFakeCtx();
    await troopCmd.handler("proposals reject p2 Out of scope", c2.ctx);
    const rejectCall = calls.find((c) => c.method === "rejectProposal");
    assert.deepEqual(rejectCall?.args, ["p2", "Out of scope"]);
    assert.ok(
      c2.notifications.some((n) =>
        /Rejected proposal p2: Out of scope/.test(n.message),
      ),
    );

    // 3. Interactive /troop proposals while running (live): approve p3 with non-spliceable blocks override, then Done
    const c3 = makeFakeCtx({
      selects: ["Approve p3: Split parser", "Done"],
      inputs: [""],
    });
    await troopCmd.handler("proposals", c3.ctx);
    assert.ok(c3.notifications.some((n) => /Task proposals/.test(n.message)));
    const p3Approve = calls.find(
      (c) => c.method === "approveProposal" && c.args[0] === "p3",
    );
    assert.deepEqual(p3Approve?.args, ["p3", { blocks: [] }]);
    assert.ok(
      c3.notifications.some((n) =>
        /Approved proposal p3 -> admitted task p-task-2/.test(n.message),
      ),
    );

    // 4. Interactive /troop proposals while paused (proposal_review): reject last pending p4 -> prompts /troop resume
    await ctrl.pause({ reason: "proposal_review" });
    const c4 = makeFakeCtx({
      selects: ["Reject p4: Docs cleanup"],
      inputs: ["Defer to follow-up PR"],
    });
    await troopCmd.handler("proposals", c4.ctx);
    const p4Reject = calls.find(
      (c) => c.method === "rejectProposal" && c.args[0] === "p4",
    );
    assert.deepEqual(p4Reject?.args, ["p4", "Defer to follow-up PR"]);
    assert.ok(
      c4.notifications.some((n) =>
        /All pending proposals resolved\. Run \/troop resume to continue\./.test(
          n.message,
        ),
      ),
    );
  });

  it("enforces /troop amend active-worker guard and supports scout draft review (edit, re-draft, whitelist, reset-all, cancel) & --manual flow", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Active-worker guard blocks /troop amend and directs user to /troop pause
    {
      const { pi, commands } = makeFakePi();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "running", contractVersion: 1 }),
          activeWorkers: 1,
        }),
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const cGuard = makeFakeCtx();
      await commands.get("troop")!.handler("amend", cGuard.ctx);
      assert.equal(calls.filter((c) => c.method === "draftAmendment").length, 0);
      assert.ok(
        cGuard.notifications.some((n) =>
          /Cannot amend contracts while workers are active.*\/troop pause/.test(
            n.message,
          ),
        ),
      );
    }

    // 2. Scout draft interactive flow: Edit (recomputes unified diff) -> Re-draft -> Approve with scout-recommended whitelist
    {
      const { pi, commands } = makeFakePi();
      const staleTask = makeTask({
        id: "t2",
        title: "Worker B",
        status: "queued_for_merge",
        leaseHeld: true,
        activeContractVersion: 1,
      });
      const initialDraft = makeAmendmentDraft();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({
            status: "paused",
            pauseReason: "contract_amendment",
            contractVersion: 1,
          }),
          tasks: [
            makeTask({ id: "t0", status: "integrated" }),
            staleTask,
          ],
          activeWorkers: 0,
          contractsMarkdown: "# Contract v1\nexport type Id = string;\n",
          pendingContractBlockersCount: 1,
        }),
        { staleTasks: [staleTask], amendmentDraft: initialDraft },
      );

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const editedDoc = serializeAmendmentForEditor(initialDraft).replace(
        "export type Id = number;",
        "export type Id = bigint;",
      );
      const cScout = makeFakeCtx({
        selects: [
          "Edit amendment draft",
          "Re-draft with feedback",
          "Approve & apply amendment",
          "Whitelist scout-recommended (t2)",
        ],
        editors: [editedDoc],
        inputs: ["Include migration notes"],
      });

      await commands.get("troop")!.handler("amend Fix schema drift", cScout.ctx);

      const draftCalls = calls.filter((c) => c.method === "draftAmendment");
      assert.deepEqual(
        draftCalls.map((c) => c.args[0]),
        ["Fix schema drift", "Include migration notes"],
      );
      // Verify recomputed unified diff appeared after editing
      assert.ok(
        cScout.notifications.some((n) =>
          /\+export type Id = bigint;/.test(n.message),
        ),
      );

      const applyCall = calls.find((c) => c.method === "applyAmendment");
      assert.ok(applyCall);
      assert.deepEqual(applyCall.args[1], { whitelistedTaskIds: ["t2"] });
      assert.ok(
        cScout.notifications.some((n) =>
          /Applied contract amendment.*Contract v2/.test(n.message),
        ),
      );
      assert.equal(ctrl.getSnapshot().run.contractVersion, 2);
    }

    // 3. Fail-safe reset-all default + custom whitelist input + cancel
    {
      const { pi, commands } = makeFakePi();
      const staleTask = makeTask({
        id: "t2",
        status: "queued_for_merge",
        leaseHeld: true,
        activeContractVersion: 1,
      });
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "paused", contractVersion: 1 }),
          tasks: [staleTask],
          activeWorkers: 0,
        }),
        { staleTasks: [staleTask] },
      );

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      // Cancel without applying
      const cCancel = makeFakeCtx({ selects: ["Cancel"] });
      await commands.get("troop")!.handler("amend", cCancel.ctx);
      assert.equal(calls.filter((c) => c.method === "applyAmendment").length, 0);
      assert.ok(
        cCancel.notifications.some((n) => /cancelled/i.test(n.message)),
      );

      // Fail-safe reset-all default passes whitelistedTaskIds: []
      const cResetAll = makeFakeCtx({
        selects: [
          "Approve & apply amendment",
          "Reset all stale tasks (fail-safe default)",
        ],
      });
      await commands.get("troop")!.handler("amend", cResetAll.ctx);
      const resetApply = calls.find((c) => c.method === "applyAmendment");
      assert.deepEqual(resetApply?.args[1], { whitelistedTaskIds: [] });

      // Custom whitelist selection
      const cCustom = makeFakeCtx({
        selects: [
          "Approve & apply amendment",
          "Choose stale tasks to whitelist...",
        ],
        inputs: ["t2"],
      });
      await commands.get("troop")!.handler("amend", cCustom.ctx);
      const customApplies = calls.filter((c) => c.method === "applyAmendment");
      assert.deepEqual(customApplies[1]?.args[1], {
        whitelistedTaskIds: ["t2"],
      });
    }

    // 4. --manual flow: edits contracts.md directly, computes unified diff, empty reconciliationTasks & staleTaskDispositions, no re-draft option
    {
      const { pi, commands } = makeFakePi();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "paused", contractVersion: 1 }),
          tasks: [makeTask({ id: "t0", status: "integrated" })],
          activeWorkers: 0,
          contractsMarkdown: "# Contract v1\nexport const v = 1;\n",
        }),
        { staleTasks: [] },
      );

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
      })(pi);

      const cManual = makeFakeCtx({
        editors: ["# Contract v2\nexport const v = 2;\n"],
        selects: ["Approve & apply amendment"],
      });
      await commands
        .get("troop")!
        .handler("amend --manual Bump constant to 2", cManual.ctx);

      assert.equal(calls.filter((c) => c.method === "draftAmendment").length, 0);
      assert.equal(
        cManual.editorCalls[0]?.prefill,
        "# Contract v1\nexport const v = 1;\n",
      );
      assert.ok(
        !cManual.selectCalls[0]?.options.includes("Re-draft with feedback"),
      );

      const manualApply = calls.find((c) => c.method === "applyAmendment");
      assert.ok(manualApply);
      const appliedDraft = manualApply.args[0] as ContractAmendmentDraft;
      assert.equal(appliedDraft.summary, "Bump constant to 2");
      assert.deepEqual(appliedDraft.reconciliationTasks, []);
      assert.deepEqual(appliedDraft.staleTaskDispositions, []);
      assert.match(appliedDraft.contractsUnifiedDiff ?? "", /\+export const v = 2;/);
      assert.deepEqual(manualApply.args[1], { whitelistedTaskIds: [] });
    }
  });

  it("wires /troop steer for live running workers and reports errors cleanly", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Successful steer
    const { pi: pi1, commands: cmds1 } = makeFakePi();
    const { ctrl: ctrl1, calls: calls1 } = makeFakeController(
      makeSnapshot({
        run: makeRun({
          status: "running",
          config: resolveRunConfig({ workerExecutionMode: "rpc_detached" }),
        }),
      }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => ctrl1,
    })(pi1);

    const c1 = makeFakeCtx();
    await cmds1
      .get("troop")!
      .handler("steer t1 Focus on unit tests first", c1.ctx);
    assert.deepEqual(
      calls1.find((c) => c.method === "steerTask")?.args,
      ["t1", "Focus on unit tests first"],
    );
    assert.ok(
      c1.notifications.some((n) =>
        /Sent live steer message to running task t1/.test(n.message),
      ),
    );
    assert.ok(c1.widgets.length > 0);

    // 2. Error reported cleanly (e.g., delegation mode)
    const { pi: pi2, commands: cmds2 } = makeFakePi();
    const { ctrl: ctrl2 } = makeFakeController(makeSnapshot(), {
      steerError: new Error(
        'Active runner does not support live steer (start run with workerExecutionMode: "rpc_detached")',
      ),
    });
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => ctrl2,
    })(pi2);

    const c2 = makeFakeCtx();
    await cmds2.get("troop")!.handler("steer t1 Try again", c2.ctx);
    assert.ok(
      c2.notifications.some(
        (n) => n.type === "error" && /does not support live steer/.test(n.message),
      ),
    );
  });

  it("refreshes widget and notifies on proposal, contract amendment, and alert controller callbacks", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events } = makeFakePi();
    const { ctrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "running", contractVersion: 1 }) }),
    );
    let onStateChangeCb:
      | ((snap: TroopStatusSnapshotLike) => void)
      | undefined;
    let onAlertCb:
      | ((message: string, level: "info" | "warning" | "error") => void)
      | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        onStateChangeCb = opts.onStateChange;
        onAlertCb = opts.onAlert;
        return ctrl;
      },
    })(pi);

    const { ctx, notifications, widgets } = makeFakeCtx();
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, ctx);
    assert.ok(onStateChangeCb);
    assert.ok(onAlertCb);

    // 1. proposal_created -> pendingProposalsCount rises 0 -> 1
    onStateChangeCb(
      makeSnapshot({
        run: makeRun({ status: "running", contractVersion: 1 }),
        pendingProposalsCount: 1,
      }),
    );
    assert.ok(
      notifications.some(
        (n) =>
          n.type === "info" &&
          /1 pending task proposal.*\/troop proposals/.test(n.message),
      ),
    );
    const lastWidgetAfterCreate = widgets[widgets.length - 1].content as string[];
    assert.ok(lastWidgetAfterCreate.some((line) => /1 proposal/.test(line)));

    // 2. Quiescence pause for proposal_review notifies once (deduped on repeat)
    const propPauseSnap = makeSnapshot({
      run: makeRun({ status: "paused", pauseReason: "proposal_review" }),
      pendingProposalsCount: 1,
    });
    onStateChangeCb(propPauseSnap);
    onStateChangeCb(propPauseSnap);
    const propPauseNotifs = notifications.filter((n) =>
      /paused \(proposal_review\)/.test(n.message),
    );
    assert.equal(propPauseNotifs.length, 1);

    // 3. proposal_resolved -> widget updates without proposal badge
    onStateChangeCb(
      makeSnapshot({
        run: makeRun({ status: "running", contractVersion: 1 }),
        pendingProposalsCount: 0,
      }),
    );
    const widgetAfterResolve = widgets[widgets.length - 1].content as string[];
    assert.ok(!widgetAfterResolve.some((line) => /proposal/.test(line)));

    // 4. contract_amendment pause + contract_amended version bump -> widget reflects v2
    onStateChangeCb(
      makeSnapshot({
        run: makeRun({
          status: "paused",
          pauseReason: "contract_amendment",
          contractVersion: 1,
        }),
        pendingContractBlockersCount: 1,
      }),
    );
    assert.ok(
      notifications.some(
        (n) =>
          n.type === "warning" &&
          /paused \(contract_amendment\).*\/troop amend/.test(n.message),
      ),
    );

    onStateChangeCb(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "user", contractVersion: 2 }),
        pendingContractBlockersCount: 0,
      }),
    );
    const widgetAfterAmend = widgets[widgets.length - 1].content as string[];
    assert.ok(widgetAfterAmend.some((line) => /v2/.test(line)));

    // 5. Controller onAlert forwards alerts cleanly
    onAlertCb("Worker stalled on t1 — use /troop steer t1 <message>", "warning");
    assert.ok(
      notifications.some(
        (n) =>
          n.type === "warning" && /\/troop steer t1/.test(n.message),
      ),
    );
  });

  it("merges persistent global/project config with CLI role model flags and enforces two-tier shell command trust", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const repoRoot = path.join(isolatedTmpDir!, "repo");
    fs.mkdirSync(repoRoot, { recursive: true });

    const userConfigOpts = {
      env: {
        PI_TROOP_GLOBAL_CONFIG: path.join(isolatedTmpDir!, "custom-global.json"),
      },
    };

    saveGlobalConfig(
      {
        maxConcurrency: 5,
        roleModels: {
          "troop-scout": { model: "anthropic/claude-opus-4", thinking: "high" },
          "troop-worker": { model: "anthropic/claude-sonnet-4", thinking: "medium" },
        },
      },
      userConfigOpts,
    );
    saveProjectConfig(repoRoot, {
      proposalPolicy: "auto_admit",
      roleModels: {
        "troop-worker": { thinking: "high" },
      },
      worktreeSetupCommand: "npm ci --offline",
      finalVerifyCommands: ["npm test"],
    });

    const { pi, commands } = makeFakePi();
    const capturedConfigs: Array<Partial<RunConfig> | undefined> = [];
    const { ctrl } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );

    createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts,
      startScout: async (_goal, opts) => {
        capturedConfigs.push(opts.config);
        return { controller: ctrl, draft: makeDraft() };
      },
    })(pi);

    const troopCmd = commands.get("troop")!;

    // 1. Headless mode warns & ignores untrusted project shell commands without prompting
    const cHeadless = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      'run --yes --worker-model openai/gpt-5 "Headless goal"',
      cHeadless.ctx,
    );
    assert.equal(cHeadless.confirmCalls.length, 0);
    assert.ok(
      cHeadless.notifications.some(
        (n) =>
          n.type === "warning" &&
          /Ignoring untrusted project shell commands/.test(n.message) &&
          /npm ci --offline/.test(n.message),
      ),
    );
    assert.equal(capturedConfigs[0]?.worktreeSetupCommand, undefined);
    assert.equal(capturedConfigs[0]?.finalVerifyCommands, undefined);
    assert.equal(capturedConfigs[0]?.maxConcurrency, 5);
    assert.equal(capturedConfigs[0]?.proposalPolicy, "auto_admit");
    assert.deepEqual(capturedConfigs[0]?.roleModels, {
      "troop-scout": { model: "anthropic/claude-opus-4", thinking: "high" },
      "troop-worker": { model: "openai/gpt-5", thinking: "high" },
    });

    // 2. Interactive mode: user rejects trust prompt -> shell commands still ignored, not saved
    await ctrl.failRun("reset");
    const cReject = makeFakeCtx({
      hasUI: true,
      confirms: [false],
      selects: ["Approve & start swarm"],
    });
    await troopCmd.handler('plan "Interactive reject trust"', cReject.ctx);
    assert.equal(cReject.confirmCalls.length, 1);
    assert.match(cReject.confirmCalls[0].message ?? "", /npm ci --offline/);
    assert.match(cReject.confirmCalls[0].message ?? "", /npm test/);
    assert.equal(capturedConfigs[1]?.worktreeSetupCommand, undefined);
    assert.equal(loadGlobalConfig(userConfigOpts).trustedProjectCommands, undefined);

    // 3. Interactive mode: user approves trust prompt -> applied AND persisted so next run does NOT re-prompt
    await ctrl.failRun("reset");
    const cApprove = makeFakeCtx({
      hasUI: true,
      confirms: [true],
      selects: ["Approve & start swarm"],
    });
    await troopCmd.handler('plan "Interactive approve trust"', cApprove.ctx);
    assert.equal(cApprove.confirmCalls.length, 1);
    assert.equal(capturedConfigs[2]?.worktreeSetupCommand, "npm ci --offline");
    assert.deepEqual(capturedConfigs[2]?.finalVerifyCommands, ["npm test"]);

    await ctrl.failRun("reset");
    const cSecond = makeFakeCtx({
      hasUI: true,
      selects: ["Approve & start swarm"],
    });
    await troopCmd.handler('plan "Second run trusted"', cSecond.ctx);
    assert.equal(cSecond.confirmCalls.length, 0);
    assert.equal(capturedConfigs[3]?.worktreeSetupCommand, "npm ci --offline");

    // 4. Changing project shell commands changes fingerprint -> re-prompts!
    saveProjectConfig(repoRoot, {
      proposalPolicy: "auto_admit",
      worktreeSetupCommand: "npm ci --offline && npm run build",
      finalVerifyCommands: ["npm test"],
    });
    await ctrl.failRun("reset");
    const cChanged = makeFakeCtx({
      hasUI: true,
      confirms: [true],
      selects: ["Approve & start swarm"],
    });
    await troopCmd.handler('plan "Changed commands re-prompt"', cChanged.ctx);
    assert.equal(cChanged.confirmCalls.length, 1);
    assert.match(
      cChanged.confirmCalls[0].message ?? "",
      /npm ci --offline && npm run build/,
    );
    assert.equal(
      capturedConfigs[4]?.worktreeSetupCommand,
      "npm ci --offline && npm run build",
    );
  });

  it("supports direct /troop configure commands and interactive TUI wizard (modelRegistry, editor validation, reset)", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const repoRoot = path.join(isolatedTmpDir!, "repo-cfg");
    fs.mkdirSync(repoRoot, { recursive: true });
    const userConfigOpts = {
      env: {
        PI_TROOP_GLOBAL_CONFIG: path.join(isolatedTmpDir!, "wiz-global.json"),
      },
    };

    const { pi, commands } = makeFakePi();
    createPiTroopExtension({
      resolveRepoRoot: () => repoRoot,
      registerRoles: () => ({ ok: false, dispose() {}, error: new Error("not needed for configure") }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => null,
      userConfigOpts,
    })(pi);

    const troopCmd = commands.get("troop")!;

    // Tab completion includes configure
    const confComp = troopCmd.getArgumentCompletions?.("co") as Array<{ value: string }>;
    assert.deepEqual(confComp.map((c) => c.value), ["configure"]);

    // 1. Direct set / show / unset / reset
    const cDirect = makeFakeCtx({ hasUI: false });
    await troopCmd.handler(
      "configure set worker.model anthropic/claude-sonnet-4:medium",
      cDirect.ctx,
    );
    await troopCmd.handler("configure set maxConcurrency 3 --project", cDirect.ctx);
    await troopCmd.handler("configure show", cDirect.ctx);
    assert.ok(
      cDirect.notifications.some(
        (n) =>
          /worker\.model: anthropic\/claude-sonnet-4 \[global\]/.test(n.message) &&
          /worker\.thinking: medium \[global\]/.test(n.message) &&
          /maxConcurrency: 3 \[project\]/.test(n.message),
      ),
    );

    await troopCmd.handler("configure unset worker.thinking", cDirect.ctx);
    assert.deepEqual(loadGlobalConfig(userConfigOpts), {
      roleModels: { "troop-worker": { model: "anthropic/claude-sonnet-4" } },
    });

    await troopCmd.handler("configure reset --project", cDirect.ctx);
    assert.deepEqual(loadProjectConfig(repoRoot), {});

    // Headless /troop configure shows effective config + hint
    await troopCmd.handler("configure", cDirect.ctx);
    assert.ok(
      cDirect.notifications.some((n) =>
        /Interactive \/troop configure wizard requires a TUI session/.test(
          n.message,
        ),
      ),
    );

    // 2. Interactive TUI wizard:
    // - Pick Models & Thinking -> Scout -> select available model from ctx.modelRegistry + thinking "high"
    // - Switch scope -> project -> Execution & Guardrails -> proposalPolicy -> auto_admit
    // - Open JSON in editor with invalid JSON (rejected, file preserved), then valid JSON (saved)
    // - Show effective config -> Reset project config -> Done
    const cWiz = makeFakeCtx({
      hasUI: true,
      availableModels: [
        { provider: "anthropic", id: "claude-opus-4" },
        { provider: "openai", id: "gpt-5" },
      ],
      selects: [
        // Main menu (global)
        "Models & Thinking",
        // Models submenu -> Scout
        "Scout: inherit",
        // Model picker -> pick from modelRegistry
        "anthropic/claude-opus-4",
        // Thinking picker -> high
        "high",
        // Back to main menu
        "Back",
        // Switch to project scope
        "Switch scope -> project (.pi/troop.json)",
        // Execution & Guardrails
        "Execution & Guardrails",
        "proposalPolicy (unset)",
        "auto_admit",
        "Back",
        // Open JSON in editor (invalid JSON first)
        "Open JSON in editor",
        // Open JSON in editor (valid JSON second)
        "Open JSON in editor",
        // Show effective config
        "Show effective config",
        // Reset project config
        "Reset project config",
        // Done
        "Done",
      ],
      editors: [
        "{ invalid json",
        JSON.stringify({ proposalPolicy: "auto_admit", maxConcurrency: 2 }, null, 2),
      ],
      confirms: [true],
    });

    await troopCmd.handler("configure", cWiz.ctx);

    // Global config got scout model + thinking from modelRegistry picker
    assert.deepEqual(loadGlobalConfig(userConfigOpts).roleModels?.["troop-scout"], {
      model: "anthropic/claude-opus-4",
      thinking: "high",
    });
    // Invalid editor JSON notified error
    assert.ok(
      cWiz.notifications.some(
        (n) => n.type === "error" && /Invalid project config JSON/.test(n.message),
      ),
    );
    // Valid editor JSON showed up in "Show effective config" before reset
    assert.ok(
      cWiz.notifications.some(
        (n) =>
          /maxConcurrency: 2 \[project\]/.test(n.message) &&
          /scout\.model: anthropic\/claude-opus-4 \[global\]/.test(n.message),
      ),
    );
    // Reset cleared project config
    assert.deepEqual(loadProjectConfig(repoRoot), {});

    // 3. Optional caps (tool budgets, maxTotalSpawns, maxBudgetUsd) in direct /troop configure and TUI wizard
    await troopCmd.handler("configure set scoutToolBudget 25/40", cDirect.ctx);
    await troopCmd.handler("configure set verifierToolBudget 15", cDirect.ctx);
    await troopCmd.handler("configure set maxTotalSpawns 40", cDirect.ctx);
    await troopCmd.handler("configure set maxBudgetUsd 12.5", cDirect.ctx);
    await troopCmd.handler("configure set subagentTimeoutMs 600000", cDirect.ctx);
    await troopCmd.handler("configure set scoutToolBudget none --project", cDirect.ctx);
    await troopCmd.handler("configure set maxTotalSpawns none --project", cDirect.ctx);
    await troopCmd.handler("configure set maxBudgetUsd unlimited --project", cDirect.ctx);
    await troopCmd.handler("configure set subagentTimeoutMs none --project", cDirect.ctx);
    await troopCmd.handler("configure show", cDirect.ctx);
    const lastShow = cDirect.notifications[cDirect.notifications.length - 1]!.message;
    assert.match(lastShow, /scoutToolBudget: \(unlimited\) \[project\]/);
    assert.match(lastShow, /verifierToolBudget: 15 \[global\]/);
    assert.match(lastShow, /maxTotalSpawns: \(unlimited\) \[project\]/);
    assert.match(lastShow, /maxBudgetUsd: \(unlimited\) \[project\]/);
    assert.match(lastShow, /subagentTimeoutMs: \(unlimited\) \[project\]/);
    assert.equal(lastShow.includes("[object Object]"), false);

    // TUI wizard displays "25/40" / "40" / "600000" / "unlimited" cleanly and prefills round-trippable strings
    const cBudgetWiz = makeFakeCtx({
      hasUI: true,
      selects: [
        // Global -> Execution & Guardrails -> edit scoutToolBudget (25/40) -> 30/50, maxTotalSpawns (40) -> 60, subagentTimeoutMs (600000) -> 900000
        "Execution & Guardrails",
        "scoutToolBudget (25/40)",
        "maxTotalSpawns (40)",
        "subagentTimeoutMs (600000)",
        "Back",
        // Switch to project -> Execution & Guardrails -> inspect unlimited overrides -> clear to unset
        "Switch scope -> project (.pi/troop.json)",
        "Execution & Guardrails",
        "scoutToolBudget (unlimited)",
        "maxTotalSpawns (unlimited)",
        "maxBudgetUsd (unlimited)",
        "subagentTimeoutMs (unlimited)",
        "Back",
        "Done",
      ],
      inputs: ["30/50", "60", "900000", "", "", "unlimited", ""],
    });
    await troopCmd.handler("configure", cBudgetWiz.ctx);
    assert.equal(cBudgetWiz.inputCalls[0]?.prefill, "25/40");
    assert.equal(cBudgetWiz.inputCalls[1]?.prefill, "40");
    assert.equal(cBudgetWiz.inputCalls[2]?.prefill, "600000");
    assert.equal(cBudgetWiz.inputCalls[3]?.prefill, "unlimited");
    assert.equal(cBudgetWiz.inputCalls[4]?.prefill, "unlimited");
    assert.equal(cBudgetWiz.inputCalls[5]?.prefill, "unlimited");
    assert.equal(cBudgetWiz.inputCalls[6]?.prefill, "unlimited");
    assert.deepEqual(loadGlobalConfig(userConfigOpts).scoutToolBudget, {
      soft: 30,
      hard: 50,
    });
    assert.equal(loadGlobalConfig(userConfigOpts).maxTotalSpawns, 60);
    assert.equal(loadGlobalConfig(userConfigOpts).subagentTimeoutMs, 900_000);
    assert.equal("scoutToolBudget" in loadProjectConfig(repoRoot), false);
    assert.equal("maxTotalSpawns" in loadProjectConfig(repoRoot), false);
    assert.equal("subagentTimeoutMs" in loadProjectConfig(repoRoot), false);
    assert.equal(loadProjectConfig(repoRoot).maxBudgetUsd, null);
    for (const sc of cBudgetWiz.selectCalls) {
      for (const opt of sc.options) {
        assert.equal(opt.includes("[object Object]"), false);
      }
    }
  });

  it("retries session_start reconciliation cleanly on transient no_active_session RPC errors without emitting an error toast", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. Timer fallback retry succeeds after initial No active extension context for subagent RPC error
    const { pi: pi1, events: ev1 } = makeFakePi();
    const { ctrl: ctrl1 } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
    );
    let openAttempts1 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      sessionStartRetryDelaysMs: [15, 40],
      openActive: async () => {
        openAttempts1++;
        if (openAttempts1 === 1) {
          const err = new Error(
            "No active extension context for subagent RPC.",
          ) as Error & { code?: string };
          err.code = "no_active_session";
          throw err;
        }
        return ctrl1;
      },
    })(pi1);

    const c1 = makeFakeCtx();
    await ev1.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      c1.ctx,
    );
    assert.equal(openAttempts1, 1);
    assert.equal(
      c1.notifications.some((n) => n.type === "error"),
      false,
      "must not emit error toast on transient session_start RPC error",
    );

    // Wait for timer fallback retry to succeed
    const deadline1 = Date.now() + 1000;
    while (openAttempts1 < 2 && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openAttempts1, 2);
    assert.equal(
      c1.notifications.some((n) => n.type === "error"),
      false,
    );
    assert.ok(
      c1.notifications.some((n) => /Recovered pi-troop run/.test(n.message)),
    );
    assert.ok(
      c1.widgets.some((w) => w.key === "pi-troop" && Array.isArray(w.content)),
    );
    await ev1.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      c1.ctx,
    );

    // 2. SUBAGENT_RPC_READY_EVENT immediately triggers retry & clears timer
    const { pi: pi2, events: ev2 } = makeFakePi();
    const { ctrl: ctrl2 } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "recovered" }),
      }),
    );
    let openAttempts2 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      sessionStartRetryDelaysMs: [5_000, 10_000],
      openActive: async () => {
        openAttempts2++;
        if (openAttempts2 === 1) {
          throw new Error("No active extension context for subagent RPC.");
        }
        return ctrl2;
      },
    })(pi2);

    const c2 = makeFakeCtx();
    await ev2.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      c2.ctx,
    );
    assert.equal(openAttempts2, 1);
    assert.equal(
      c2.notifications.some((n) => n.type === "error"),
      false,
    );

    pi2.events.emit(SUBAGENT_RPC_READY_EVENT, { version: 1 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(openAttempts2, 2);
    assert.equal(
      c2.notifications.some((n) => n.type === "error"),
      false,
    );
    assert.ok(
      c2.notifications.some((n) => /Recovered pi-troop run/.test(n.message)),
    );
    await ev2.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      c2.ctx,
    );

    // 3. Exhausted retries surface the error toast; session_shutdown cancels pending retry cleanly
    const { pi: pi3, events: ev3 } = makeFakePi();
    let openAttempts3 = 0;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      sessionStartRetryDelaysMs: [10],
      openActive: async () => {
        openAttempts3++;
        throw new Error("No active extension context for subagent RPC.");
      },
    })(pi3);

    const c3 = makeFakeCtx();
    await ev3.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      c3.ctx,
    );
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(openAttempts3, 2);
    assert.ok(
      c3.notifications.some(
        (n) =>
          n.type === "error" &&
          /pi-troop failed to reconcile active run: No active extension context for subagent RPC/.test(
            n.message,
          ),
      ),
    );
    await ev3.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      c3.ctx,
    );
  });

  it("supports /troop review, /troop approve, and actionable --yes freeze failure recovery", async () => {
    delete process.env.PI_SUBAGENT_CHILD;

    // 1. --yes freeze failure catches error cleanly with recovery guidance, then /troop review edits config & approves
    {
      const { pi, commands } = makeFakePi();
      const badDraft = makeDraft({
        suggestedPreserveVerifyCachePaths: ["android/.gradle"],
      });
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "contract_review", contractVersion: 0 }),
          tasks: [],
          draftTaskCount: badDraft.tasks.length,
        }),
        { draft: badDraft },
      );
      const origFreeze = ctrl.approveAndFreeze.bind(ctrl);
      ctrl.approveAndFreeze = async (draft, overrides) => {
        if (draft.suggestedPreserveVerifyCachePaths?.includes("android/.gradle")) {
          throw new Error(
            'preserveVerifyCachePath "android/.gradle" is not ignored by Git (.gitignore)',
          );
        }
        return origFreeze(draft, overrides);
      };

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
        openLatestRun: async () => ctrl,
        startScout: async () => ({ controller: ctrl, draft: badDraft }),
      })(pi);

      const troopCmd = commands.get("troop")!;

      // Initial /troop run --yes fails during freeze -> actionable recovery error, does NOT call waitUntilSettled
      const cYes = makeFakeCtx({ hasUI: true });
      await troopCmd.handler('run --yes "Add Android app"', cYes.ctx);
      assert.equal(calls.filter((c) => c.method === "waitUntilSettled").length, 0);
      assert.ok(
        cYes.notifications.some(
          (n) =>
            n.type === "error" &&
            /Contract freeze failed:.*android\/\.gradle.*Run \/troop review to inspect\/edit the draft, or \/troop abort\./.test(
              n.message,
            ),
        ),
      );
      assert.equal(ctrl.getSnapshot().run.status, "contract_review");

      // /troop approve also catches freeze failure cleanly and guides user to /troop review or /troop abort
      const cApproveFail = makeFakeCtx({ hasUI: true });
      await troopCmd.handler("approve", cApproveFail.ctx);
      assert.ok(
        cApproveFail.notifications.some(
          (n) =>
            n.type === "error" &&
            /Contract freeze failed:.*android\/\.gradle.*\/troop review.*\/troop abort/.test(
              n.message,
            ),
        ),
      );
      assert.equal(ctrl.getSnapshot().run.status, "contract_review");

      // /troop review opens contract review gate, lets user edit config block to remove bad cache path, and approves
      const fixedEditorText = serializeContractReviewForEditor(badDraft).replace(
        '"android/.gradle"',
        "",
      );
      const fixedEditorClean = fixedEditorText.replace(
        /"suggestedPreserveVerifyCachePaths": \[\s*\]/,
        '"suggestedPreserveVerifyCachePaths": []',
      );
      const cReview = makeFakeCtx({
        hasUI: true,
        selects: ["Edit contracts.md", "Approve & start swarm"],
        editors: [fixedEditorClean],
      });
      await troopCmd.handler("review", cReview.ctx);
      assert.equal(ctrl.getSnapshot().run.status, "running");
      // mode: "plan" should NOT block on waitUntilSettled
      assert.equal(calls.filter((c) => c.method === "waitUntilSettled").length, 0);
      const freezeCall = calls.find((c) => c.method === "approveAndFreeze");
      assert.ok(freezeCall);
      assert.deepEqual(
        (freezeCall.args[0] as ScoutDraft).suggestedPreserveVerifyCachePaths,
        [],
      );
      assert.ok(
        cReview.notifications.some((n) => /approved and running/.test(n.message)),
      );
    }

    // 2. /troop approve succeeds on a valid contract_review run and starts swarm
    {
      const { pi, commands } = makeFakePi();
      const draft = makeDraft();
      const { ctrl, calls } = makeFakeController(
        makeSnapshot({
          run: makeRun({ status: "contract_review", contractVersion: 0 }),
          tasks: [],
          draftTaskCount: draft.tasks.length,
        }),
        { draft },
      );

      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => ctrl,
        openLatestRun: async () => ctrl,
      })(pi);

      const cApprove = makeFakeCtx({ hasUI: false });
      await commands.get("troop")!.handler("approve", cApprove.ctx);
      assert.equal(calls.filter((c) => c.method === "approveAndFreeze").length, 1);
      assert.equal(ctrl.getSnapshot().run.status, "running");
      assert.ok(
        cApprove.notifications.some(
          (n) => n.type === "info" && /approved and running/.test(n.message),
        ),
      );
    }

    // 3. /troop review and /troop approve error cleanly when run is not in contract_review or missing persisted draft
    {
      const { pi: piRunning, commands: cmdsRunning } = makeFakePi();
      const { ctrl: runningCtrl } = makeFakeController(
        makeSnapshot({ run: makeRun({ status: "running" }) }),
        { draft: makeDraft() },
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => runningCtrl,
      })(piRunning);

      const cRunning = makeFakeCtx();
      await cmdsRunning.get("troop")!.handler("review", cRunning.ctx);
      await cmdsRunning.get("troop")!.handler("approve", cRunning.ctx);
      assert.ok(
        cRunning.notifications.some(
          (n) => n.type === "error" && /Cannot review contracts.*running/.test(n.message),
        ),
      );
      assert.ok(
        cRunning.notifications.some(
          (n) => n.type === "error" && /Cannot approve contracts.*running/.test(n.message),
        ),
      );

      const { pi: piNoDraft, commands: cmdsNoDraft } = makeFakePi();
      const { ctrl: noDraftCtrl } = makeFakeController(
        makeSnapshot({ run: makeRun({ status: "contract_review", contractVersion: 0 }) }),
      );
      createPiTroopExtension({
        resolveRepoRoot: () => "/tmp/fake-repo",
        registerRoles: () => ({ ok: true, dispose() {} }),
        createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
        createRunner: () => new FakeRunnerAdapter(),
        openActive: async () => noDraftCtrl,
      })(piNoDraft);

      const cNoDraft = makeFakeCtx();
      await cmdsNoDraft.get("troop")!.handler("review", cNoDraft.ctx);
      await cmdsNoDraft.get("troop")!.handler("approve", cNoDraft.ctx);
      assert.ok(
        cNoDraft.notifications.some(
          (n) => n.type === "error" && /no persisted draft found/i.test(n.message),
        ),
      );
      assert.equal(
        cNoDraft.notifications.filter((n) => n.type === "error").length,
        2,
      );
    }
  });

  it("adversarial regressions: prototype-chain CLI goal words, standalone editor markers, Escape in TUI prompts, and auto-apply widget clear", async () => {
    // 1. Prototype-chain goal words are not hijacked as role model/thinking flags
    const ctorCmd = parseTroopCommand("plan Fix constructor");
    assert.equal(ctorCmd.kind, "plan");
    if (ctorCmd.kind === "plan") {
      assert.equal(ctorCmd.goal, "Fix constructor");
      assert.deepEqual(ctorCmd.configOverrides, {});
    }
    const toStringCmd = parseTroopCommand("plan Add toString method to User");
    assert.equal(toStringCmd.kind, "plan");
    if (toStringCmd.kind === "plan") {
      assert.equal(toStringCmd.goal, "Add toString method to User");
      assert.deepEqual(toStringCmd.configOverrides, {});
    }
    const hasOwnCmd = parseTroopCommand("run hasOwnProperty check");
    assert.equal(hasOwnCmd.kind, "run");
    if (hasOwnCmd.kind === "run") {
      assert.equal(hasOwnCmd.goal, "hasOwnProperty check");
      assert.deepEqual(hasOwnCmd.configOverrides, {});
    }

    // 2. Editor codec: inline marker mention does NOT truncate; duplicate & overlapping markers fail cleanly
    const baseDraft = makeDraft({
      contractsMarkdown:
        "# Contracts\nDo not confuse inline `<!-- pi-troop:contracts:end -->` mentions.\nAfter mention.",
    });
    const serialized = serializeContractReviewForEditor(baseDraft);
    const parsedInline = parseContractReviewFromEditor(serialized, baseDraft);
    assert.equal(parsedInline.ok, true);
    if (parsedInline.ok) {
      assert.equal(parsedInline.draft.contractsMarkdown, baseDraft.contractsMarkdown);
    }
    const dupEnd = serialized.replace(
      "After mention.",
      "After mention.\n<!-- pi-troop:contracts:end -->",
    );
    const parsedDup = parseContractReviewFromEditor(dupEnd, baseDraft);
    assert.equal(parsedDup.ok, false);
    if (!parsedDup.ok) {
      assert.match(parsedDup.error, /Duplicate/);
    }
    const overlapping = [
      "<!-- pi-troop:contracts:start -->",
      "# Contracts",
      "<!-- pi-troop:tasks:json:start -->",
      "<!-- pi-troop:contracts:end -->",
      "[]",
      "<!-- pi-troop:tasks:json:end -->",
    ].join("\n");
    const parsedOverlap = parseContractReviewFromEditor(overlapping, baseDraft);
    assert.equal(parsedOverlap.ok, false);
    if (!parsedOverlap.ok) {
      assert.match(parsedOverlap.error, /Overlapping/);
    }

    // 3. Pressing Escape (undefined) in contract_review does NOT abort the scouted run
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, commands } = makeFakePi();
    const { ctrl, calls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "contract_review" }) }),
    );
    const notRecDraft = makeDraft({
      swarmRecommendation: { recommended: false, rationale: "Small" },
    });
    let currentDraft = notRecDraft;
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      startScout: async () => ({ controller: ctrl, draft: currentDraft }),
    })(pi);
    const troopCmd = commands.get("troop")!;

    // Escape on non-recommended prompt
    const ctxEsc1 = makeFakeCtx({ selects: [undefined] });
    await troopCmd.handler("plan Small task", ctxEsc1.ctx);
    assert.equal(calls.some((c) => c.method === "abort"), false);
    assert.ok(ctxEsc1.notifications.some((n) => /Left run in contract_review/.test(n.message)));

    // Escape on main Contract Review prompt
    currentDraft = makeDraft();
    const ctxEsc2 = makeFakeCtx({ selects: [undefined] });
    await troopCmd.handler("plan Normal task", ctxEsc2.ctx);
    assert.equal(calls.some((c) => c.method === "abort"), false);
    assert.ok(ctxEsc2.notifications.some((n) => /Left run in contract_review/.test(n.message)));

    // 4. Successful auto-apply + clean clears the stale completed widget
    const ctxApply = makeFakeCtx({ selects: ["Approve & start swarm"] });
    await troopCmd.handler("run Auto-apply widget clear", ctxApply.ctx);
    await new Promise((r) => setImmediate(r));
    assert.equal(ctxApply.widgets[ctxApply.widgets.length - 1]?.content, undefined);

    // 5. Pressing Escape (undefined) on proposal rejection reason cancels rejection
    const { pi: piProp, commands: cmdsProp } = makeFakePi();
    const { ctrl: propCtrl, calls: propCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "paused", pauseReason: "proposal_review" }) }),
      {
        proposals: [
          {
            proposal: {
              id: "prop-1",
              proposedByTaskId: "t1",
              proposedByAttempt: 1,
              title: "Follow-up",
              description: "Fix edge case",
              dependsOn: ["t1"],
              blocks: [],
              ownedPaths: ["src/b.ts"],
              acceptanceCriteria: ["works"],
              rationale: "needed",
              status: "pending",
              createdAt: "2026-12-12T00:00:00.000Z",
            },
            spliceableBlocks: [],
            nonSpliceableBlocks: [],
            missingBlocks: [],
          },
        ],
      },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => propCtrl,
    })(piProp);
    const ctxProp = makeFakeCtx({
      selects: ["Reject prop-1: Follow-up", "Done"],
      inputs: [undefined],
    });
    await cmdsProp.get("troop")!.handler("proposals", ctxProp.ctx);
    assert.equal(propCalls.some((c) => c.method === "rejectProposal"), false);
  });

  it("wires footer status pill, milestone notifications, /troop inspect & /troop logs (active & terminal), and resume --worktree-setup", async () => {
    delete process.env.PI_SUBAGENT_CHILD;
    const { pi, events, commands } = makeFakePi();

    const longBlocker = `Missing field in contract. ${"More detail. ".repeat(20)}FULL_BLOCKER_TEXT`;
    const sampleAuditEvents: TroopEvent[] = [
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T10:00:00Z",
        runId: "20261210-150000-abc123",
        type: "run_created",
        goal: "Refactor storage layer",
        baseCommit: "1111111111111111",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T10:01:00Z",
        runId: "20261210-150000-abc123",
        type: "task_status_changed",
        taskId: "t1",
        from: "ready",
        to: "running",
      },
      {
        schemaVersion: 1,
        timestamp: "2026-12-12T10:02:00Z",
        runId: "20261210-150000-abc123",
        type: "error",
        scope: "worktree_setup",
        taskId: "t1",
        message: "Setup required for sync-server",
      },
    ];

    const initialSnap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({ id: "t0", title: "Types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "running", leaseHeld: true }),
        makeTask({ id: "t2", title: "Worker B", status: "queued_for_merge", leaseHeld: true }),
      ],
      activeWorkers: 1,
    });

    const { ctrl, calls } = makeFakeController(initialSnap, {
      blackboard: [
        {
          id: "bb-1",
          taskId: "t1",
          attempt: 1,
          status: "provisional",
          kind: "contract_blocker",
          summary: longBlocker,
          createdAt: "2026-12-12T10:01:30Z",
        },
      ],
      auditEvents: sampleAuditEvents,
    });

    let onStateChangeCb:
      | ((snap: TroopStatusSnapshotLike) => void)
      | undefined;

    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async (opts) => {
        onStateChangeCb = opts.onStateChange;
        return ctrl;
      },
    })(pi);

    const troopCmd = commands.get("troop")!;

    // Tab completions expose primary commands (inspect/logs remain hidden aliases)
    const diffComp = troopCmd.getArgumentCompletions?.("di") as Array<{ value: string }>;
    assert.deepEqual(diffComp.map((c) => c.value), ["diff"]);
    const insComp = troopCmd.getArgumentCompletions?.("in") as Array<{ value: string }>;
    assert.deepEqual(insComp.map((c) => c.value), []);

    // 1. session_start sets footer status pill and does NOT emit spurious milestone toasts
    const c1 = makeFakeCtx();
    await events.get("session_start")?.({ type: "session_start", reason: "startup" }, c1.ctx);
    assert.ok(onStateChangeCb);
    assert.equal(
      c1.statuses[c1.statuses.length - 1]?.text,
      "troop: running 1/3 (1 active)",
    );
    assert.equal(
      c1.notifications.some((n) => /Integrated task|Verifying task/.test(n.message)),
      false,
    );

    // 2. Verifying and integrated transitions update footer status without redundant toast spam
    const verifyingSnap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({ id: "t0", title: "Types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "running", leaseHeld: true }),
        makeTask({ id: "t2", title: "Worker B", status: "verifying", leaseHeld: true }),
      ],
      activeWorkers: 1,
      activeVerifyingTaskId: "t2",
    });
    onStateChangeCb(verifyingSnap);
    onStateChangeCb(verifyingSnap);
    assert.equal(
      c1.notifications.some((n) => /Verifying task "t2"/.test(n.message)),
      false,
    );
    assert.equal(
      c1.statuses[c1.statuses.length - 1]?.text,
      "troop: running 1/3 (1 active, verifying t2)",
    );

    const integratedSnap = makeSnapshot({
      run: makeRun({ status: "running" }),
      tasks: [
        makeTask({ id: "t0", title: "Types", status: "integrated" }),
        makeTask({ id: "t1", title: "Worker A", status: "running", leaseHeld: true }),
        makeTask({ id: "t2", title: "Worker B", status: "integrated", leaseHeld: false }),
      ],
      activeWorkers: 1,
    });
    onStateChangeCb(integratedSnap);
    assert.equal(
      c1.notifications.some((n) => /Integrated task "t2"/.test(n.message)),
      false,
    );
    assert.equal(
      c1.statuses[c1.statuses.length - 1]?.text,
      "troop: running 2/3 (1 active)",
    );

    // 3. /troop inspect & /troop logs commands
    await troopCmd.handler("inspect t1", c1.ctx);
    assert.ok(
      c1.notifications.some(
        (n) =>
          n.type === "info" &&
          /Task t1 \[running\]/.test(n.message) &&
          n.message.includes("FULL_BLOCKER_TEXT"),
      ),
    );

    await troopCmd.handler("logs 2", c1.ctx);
    assert.deepEqual(
      calls.find((c) => c.method === "getRecentAuditEvents")?.args,
      [2],
    );
    assert.ok(
      c1.notifications.some(
        (n) =>
          n.type === "info" &&
          /Recent audit logs.*2 events/.test(n.message) &&
          /worktree_setup/.test(n.message),
      ),
    );

    // 4. /troop resume --worktree-setup forwards worktreeSetupCommand to controller
    await troopCmd.handler(
      'resume --worktree-setup "npm --prefix sync-server ci"',
      c1.ctx,
    );
    const resumeCall = calls.find((c) => c.method === "resume");
    assert.deepEqual(resumeCall?.args, [
      {
        maxBudgetUsd: undefined,
        maxTotalSpawns: undefined,
        worktreeSetupCommand: "npm --prefix sync-server ci",
      },
    ]);

    // 5. Terminal runs support /troop inspect and /troop logs via openLatestRun
    const { pi: piTerm, commands: cmdsTerm } = makeFakePi();
    const { ctrl: termCtrl, calls: termCalls } = makeFakeController(
      makeSnapshot({ run: makeRun({ status: "completed" }) }),
      { auditEvents: sampleAuditEvents },
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => null,
      openLatestRun: async () => termCtrl,
    })(piTerm);
    const cTerm = makeFakeCtx();
    await cmdsTerm.get("troop")!.handler("inspect t0", cTerm.ctx);
    await cmdsTerm.get("troop")!.handler("logs", cTerm.ctx);
    assert.deepEqual(
      termCalls.map((c) => c.method),
      ["inspectTask", "getRecentAuditEvents"],
    );

    // 6. session_start notifies on paused (setup_required)
    const { pi: piSetup, events: evSetup } = makeFakePi();
    const { ctrl: setupCtrl } = makeFakeController(
      makeSnapshot({
        run: makeRun({ status: "paused", pauseReason: "setup_required" }),
      }),
    );
    createPiTroopExtension({
      resolveRepoRoot: () => "/tmp/fake-repo",
      registerRoles: () => ({ ok: true, dispose() {} }),
      createFleetPublisher: (sid) => new FleetRunsPublisher(sid),
      createRunner: () => new FakeRunnerAdapter(),
      openActive: async () => setupCtrl,
    })(piSetup);
    const cSetup = makeFakeCtx();
    await evSetup.get("session_start")?.(
      { type: "session_start", reason: "startup" },
      cSetup.ctx,
    );
    assert.ok(
      cSetup.notifications.some(
        (n) =>
          n.type === "warning" &&
          /paused \(setup_required\).*--worktree-setup/.test(n.message),
      ),
    );
    assert.equal(
      cSetup.statuses[cSetup.statuses.length - 1]?.text,
      "troop: paused (setup_required)",
    );

    await events.get("session_shutdown")?.({ type: "session_shutdown", reason: "quit" }, c1.ctx);
    assert.equal(c1.statuses[c1.statuses.length - 1]?.text, undefined);
  });
});
