import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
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
  formatHelpText,
  formatStatusReport,
  formatWidgetLines,
  parseContractReviewFromEditor,
  parseTroopCommand,
  serializeContractReviewForEditor,
  tokenizeArgs,
  type TroopStatusSnapshotLike,
} from "../src/cli-format.ts";
import { resolveRunConfig } from "../src/config.ts";
import { FakeRunnerAdapter } from "../src/runner/fake.ts";
import { FleetRunsPublisher } from "../src/runner/pi-subagents.ts";
import type { ScoutDraft, SwarmRun, TaskNode } from "../src/types.ts";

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
      }),
    );
    assert.match(reviewReport, /\/troop abort/);
    assert.doesNotMatch(reviewReport, /\/troop plan/);

    const help = formatHelpText();
    assert.match(help, /\/troop plan/);
    assert.match(help, /\/troop add-task/);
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

  it("formats contract review summary prominently flagging swarmRecommendation=false", () => {
    const recText = formatContractReviewSummary(makeDraft());
    assert.match(recText, /Swarm recommended/);
    assert.match(recText, /skipVerifier/);
    assert.match(recText, /skipPerMergeVerify/);
    assert.match(recText, /\.turbo/);

    const warnText = formatContractReviewSummary(
      makeDraft({
        swarmRecommendation: {
          recommended: false,
          rationale: "Only 1 file needs edits",
        },
      }),
    );
    assert.match(warnText, /\[WARNING\] Swarm NOT recommended: Only 1 file needs edits/);
  });

  it("round-trips contract review draft through editor serializer/parser", () => {
    const base = makeDraft();
    const serialized = serializeContractReviewForEditor(base);
    const modified = serialized
      .replace("export type Id = string;", "export type Id = number;")
      .replace("Core impl", "Updated core impl");

    const parsed = parseContractReviewFromEditor(modified, base);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.match(parsed.draft.contractsMarkdown, /export type Id = number;/);
      assert.equal(parsed.draft.tasks[1].title, "Updated core impl");
      assert.deepEqual(
        parsed.draft.suggestedFinalVerifyCommands,
        base.suggestedFinalVerifyCommands,
      );
    }

    // Raw markdown edit (without markers) updates contractsMarkdown cleanly
    const rawOnly = parseContractReviewFromEditor("# Just Contracts", base);
    assert.equal(rawOnly.ok, true);
    if (rawOnly.ok) {
      assert.equal(rawOnly.draft.contractsMarkdown, "# Just Contracts");
      assert.deepEqual(rawOnly.draft.tasks, base.tasks);
    }

    // Malformed JSON rejected cleanly
    const badJson = parseContractReviewFromEditor(
      serialized.replace('"t0"', "{bad json"),
      base,
    );
    assert.equal(badJson.ok, false);
  });
});

describe("extensions/index.ts Pi wiring & lifecycle", () => {
  const prevChildEnv = process.env.PI_SUBAGENT_CHILD;

  afterEach(() => {
    if (prevChildEnv === undefined) {
      delete process.env.PI_SUBAGENT_CHILD;
    } else {
      process.env.PI_SUBAGENT_CHILD = prevChildEnv;
    }
  });

  function makeFakePi() {
    const events = new Map<string, (ev: unknown, ctx: ExtensionContext) => unknown>();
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
        emit() {},
        on() {
          return () => {};
        },
      },
    } as unknown as ExtensionAPI;
    return { pi, events, commands };
  }

  function makeFakeCtx(opts?: {
    hasUI?: boolean;
    selects?: Array<string | undefined>;
    inputs?: Array<string | undefined>;
    editors?: Array<string | undefined>;
    confirms?: boolean[];
  }) {
    const notifications: Array<{ message: string; type?: string }> = [];
    const widgets: Array<{ key: string; content: unknown }> = [];
    const statuses: Array<{ key: string; text: string | undefined }> = [];
    const selectQueue = [...(opts?.selects ?? [])];
    const inputQueue = [...(opts?.inputs ?? [])];
    const editorQueue = [...(opts?.editors ?? [])];
    const confirmQueue = [...(opts?.confirms ?? [])];

    const ctx = {
      cwd: "/tmp/fake-repo",
      hasUI: opts?.hasUI ?? true,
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
        async select() {
          return selectQueue.shift();
        },
        async input() {
          return inputQueue.shift();
        },
        async editor() {
          return editorQueue.shift();
        },
        async confirm() {
          return confirmQueue.shift() ?? true;
        },
      },
    } as unknown as ExtensionCommandContext;

    return { ctx, notifications, widgets, statuses };
  }

  function makeFakeController(initialSnap = makeSnapshot()) {
    let snap = initialSnap;
    const calls: Array<{ method: string; args: unknown[] }> = [];

    const ctrl: TroopControllerLike = {
      async rescout(feedback) {
        calls.push({ method: "rescout", args: [feedback] });
        return makeDraft({
          contractsMarkdown: `# Revised for: ${feedback}`,
        });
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
      getLastDiagnostic() {
        return undefined;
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

    // Completions
    const troopCmd = commands.get("troop")!;
    const comps = troopCmd.getArgumentCompletions?.("re") as Array<{ value: string }>;
    assert.deepEqual(
      comps.map((c) => c.value).sort(),
      ["resume", "retry"],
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
    assert.ok(notifications.some((n) => /pi-troop commands:/.test(n.message)));

    await troopCmd.handler("status", ctx);
    assert.ok(notifications.some((n) => /Refactor storage layer/.test(n.message)));

    await troopCmd.handler("resume --max-budget 10 --max-spawns 40", ctx);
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
    assert.equal(regAttempts, 2);
    assert.deepEqual(
      yesCalls.map((c) => c.method),
      ["approveAndFreeze", "waitUntilSettled"],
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
});
