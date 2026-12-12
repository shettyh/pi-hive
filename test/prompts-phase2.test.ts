import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveRunConfig } from "../src/config.ts";
import { truncateAtWordBoundary } from "../src/controller/bridge-host.ts";
import { computeUnifiedDiff } from "../src/diff-util.ts";
import {
  CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA,
  TROOP_VERIFIER_SYSTEM_PROMPT,
  TROOP_WORKER_SYSTEM_PROMPT,
  buildAmendScoutPrompt,
  buildVerifierPrompt,
  buildWorkerPrompt,
  parseAndValidateContractAmendmentDraft,
  validateContractAmendmentDraft,
} from "../src/prompts.ts";
import type {
  BlackboardEntry,
  ProposedTask,
  SwarmRun,
  TaskAttempt,
  TaskNode,
} from "../src/types.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "pi-troop-diff-test-"));
  tempDirs.push(dir);
  return dir;
}

function makeSampleRun(overrides?: Partial<SwarmRun>): SwarmRun {
  return {
    schemaVersion: 1,
    id: "20261211-140000-def456",
    goal: "Refactor session auth pipeline with token refresh",
    baseCommit: "1111111111111111111111111111111111111111",
    integrationBranch: "troop/20261211-140000-def456/integration",
    expectedIntegrationSha: "2222222222222222222222222222222222222222",
    contractVersion: 1,
    contractSha256: "cafebabe",
    status: "running",
    createdAt: "2026-12-11T14:00:00Z",
    updatedAt: "2026-12-11T14:00:00Z",
    config: resolveRunConfig({
      perMergeVerifyCommands: ["npm test"],
      finalVerifyCommands: ["npm run typecheck", "npm test"],
      proposalPolicy: "human_gate",
      maxProposedTasksPerRun: 8,
      maxProposalDepth: 2,
    }),
    budget: {
      spawnsUsed: 2,
      inputTokens: 1000,
      outputTokens: 500,
      estimatedCostUsd: 0.02,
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
    activeContractVersion: 1,
    attempts: [],
    ...overrides,
  };
}

function makeSampleProposal(overrides?: Partial<ProposedTask>): ProposedTask {
  return {
    id: "prop-1",
    proposedByTaskId: "t1",
    proposedByAttempt: 1,
    title: "Update billing caller to pass token leeway",
    description: "Pass explicit clockSkewSec to parseJwtHeader in billing.",
    dependsOn: ["t1"],
    blocks: ["t3"],
    ownedPaths: ["src/billing/auth-adapter.ts"],
    acceptanceCriteria: [
      "Billing adapter passes clockSkewSec",
      "Existing billing unit tests pass",
    ],
    rationale: "Discovered hidden call site outside t1 ownedPaths.",
    status: "pending",
    ...overrides,
  };
}

describe("computeUnifiedDiff", () => {
  it("returns empty string for identical texts (empty, single-line, multi-line, no trailing newline)", () => {
    assert.equal(computeUnifiedDiff("", ""), "");
    assert.equal(computeUnifiedDiff("hello", "hello"), "");
    assert.equal(computeUnifiedDiff("a\nb\nc\n", "a\nb\nc\n"), "");
    assert.equal(computeUnifiedDiff("a\nb\nc", "a\nb\nc"), "");
  });

  it("handles pure insertions from empty text (with and without trailing newline)", () => {
    const diffWithNl = computeUnifiedDiff("", "line 1\nline 2\n");
    assert.equal(
      diffWithNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -0,0 +1,2 @@",
        "+line 1",
        "+line 2",
        "",
      ].join("\n"),
    );

    const diffNoNl = computeUnifiedDiff("", "only line");
    assert.equal(
      diffNoNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -0,0 +1,1 @@",
        "+only line",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("handles pure deletions to empty text (with and without trailing newline)", () => {
    const diffWithNl = computeUnifiedDiff("alpha\nbeta\n", "");
    assert.equal(
      diffWithNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +0,0 @@",
        "-alpha",
        "-beta",
        "",
      ].join("\n"),
    );

    const diffNoNl = computeUnifiedDiff("alpha", "");
    assert.equal(
      diffNoNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,1 +0,0 @@",
        "-alpha",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("supports custom labels and contextLines", () => {
    const oldText = "1\n2\n3\n4\n5\n";
    const newText = "1\n2\nTHREE\n4\n5\n";
    const diff = computeUnifiedDiff(oldText, newText, {
      oldLabel: "contracts.md (v1)",
      newLabel: "contracts.md (v2)",
      contextLines: 1,
    });
    assert.equal(
      diff,
      [
        "--- contracts.md (v1)",
        "+++ contracts.md (v2)",
        "@@ -2,3 +2,3 @@",
        " 2",
        "-3",
        "+THREE",
        " 4",
        "",
      ].join("\n"),
    );

    const zeroContext = computeUnifiedDiff(oldText, newText, {
      contextLines: 0,
    });
    assert.equal(
      zeroContext,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -3,1 +3,1 @@",
        "-3",
        "+THREE",
        "",
      ].join("\n"),
    );
  });

  it("splits distant edits into multiple hunks and merges nearby edits", () => {
    const baseLines = Array.from({ length: 16 }, (_, i) => `line-${i + 1}`);
    const farLines = [...baseLines];
    farLines[1] = "line-2-edited";
    farLines[14] = "line-15-edited";

    const farDiff = computeUnifiedDiff(
      `${baseLines.join("\n")}\n`,
      `${farLines.join("\n")}\n`,
    );
    const farHunks = farDiff
      .split("\n")
      .filter((line) => line.startsWith("@@ "));
    assert.equal(farHunks.length, 2);
    assert.equal(farHunks[0], "@@ -1,5 +1,5 @@");
    assert.equal(farHunks[1], "@@ -12,5 +12,5 @@");

    // 6 equal lines between index 1 and index 8 => 6 <= 2 * 3 => merged into 1 hunk
    const nearLines = [...baseLines];
    nearLines[1] = "line-2-edited";
    nearLines[8] = "line-9-edited";
    const nearDiff = computeUnifiedDiff(
      `${baseLines.join("\n")}\n`,
      `${nearLines.join("\n")}\n`,
    );
    const nearHunks = nearDiff
      .split("\n")
      .filter((line) => line.startsWith("@@ "));
    assert.equal(nearHunks.length, 1);
    assert.equal(nearHunks[0], "@@ -1,12 +1,12 @@");
  });

  it("handles missing trailing newline additions, removals, and unchanged context", () => {
    const dropNl = computeUnifiedDiff("a\nb\n", "a\nb");
    assert.equal(
      dropNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "+b",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );

    const addNl = computeUnifiedDiff("a\nb", "a\nb\n");
    assert.equal(
      addNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +1,2 @@",
        " a",
        "-b",
        "\\ No newline at end of file",
        "+b",
        "",
      ].join("\n"),
    );

    const unchangedNoNl = computeUnifiedDiff("old\ntail", "new\ntail");
    assert.equal(
      unchangedNoNl,
      [
        "--- a/contracts.md",
        "+++ b/contracts.md",
        "@@ -1,2 +1,2 @@",
        "-old",
        "+new",
        " tail",
        "\\ No newline at end of file",
        "",
      ].join("\n"),
    );
  });

  it("produces git-apply-valid patches across diverse edge cases", () => {
    const cases: Array<{ name: string; oldText: string; newText: string }> = [
      {
        name: "pure insert into empty file",
        oldText: "",
        newText: "# Contract\n\nexport type ID = string;\n",
      },
      {
        name: "pure delete to empty file",
        oldText: "line A\nline B\n",
        newText: "",
      },
      {
        name: "multi-hunk contract amendment with insertions and deletions",
        oldText: [
          "# Contracts",
          "## Section 1",
          "alpha",
          "beta",
          "gamma",
          "delta",
          "epsilon",
          "zeta",
          "eta",
          "theta",
          "## Section 2",
          "oldType = number;",
          "keepMe = true;",
          "",
        ].join("\n"),
        newText: [
          "# Contracts (v2)",
          "## Section 1",
          "alpha",
          "beta-updated",
          "beta-extra",
          "delta",
          "epsilon",
          "zeta",
          "eta",
          "theta",
          "## Section 2",
          "newType = string;",
          "keepMe = true;",
          "addedFooter = 1;",
          "",
        ].join("\n"),
      },
      {
        name: "trailing newline removed",
        oldText: "first\nsecond\n",
        newText: "first\nsecond",
      },
      {
        name: "trailing newline added",
        oldText: "first\nsecond",
        newText: "first\nsecond\n",
      },
      {
        name: "no trailing newline on both with middle edit",
        oldText: "header\nold-body\nfooter-no-nl",
        newText: "header\nnew-body-1\nnew-body-2\nfooter-no-nl",
      },
      {
        name: "repeated lines reordering",
        oldText: "x\ny\nx\ny\nz\n",
        newText: "y\nx\nz\nx\n",
      },
    ];

    for (const tc of cases) {
      const dir = makeTempDir();
      const targetFile = path.join(dir, "contracts.md");
      const patchFile = path.join(dir, "amend.patch");
      writeFileSync(targetFile, tc.oldText, "utf8");

      const diff = computeUnifiedDiff(tc.oldText, tc.newText, {
        oldLabel: "a/contracts.md",
        newLabel: "b/contracts.md",
      });
      writeFileSync(patchFile, diff, "utf8");

      execFileSync("git", ["apply", "--unidiff-zero", patchFile], {
        cwd: dir,
        stdio: "pipe",
      });

      const applied = readFileSync(targetFile, "utf8");
      assert.equal(
        applied,
        tc.newText,
        `git apply round-trip mismatch for case: ${tc.name}`,
      );
    }
  });
});

describe("Phase 2 worker prompt proposals & contractAmendedNote", () => {
  it("documents troop_propose_task constraints in worker system prompt and buildWorkerPrompt", () => {
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /troop_propose_task/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /4 proposals per attempt/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /verifyCommands/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /skipPerMergeVerify/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /skipVerifier/);
    assert.match(TROOP_WORKER_SYSTEM_PROMPT, /blocks/);

    const run = makeSampleRun();
    const task = makeSampleTask();
    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v1",
      allTasks: [task],
      blackboardEntries: [],
    });

    assert.match(prompt, /## Task Proposals \(`troop_propose_task`\)/);
    assert.match(prompt, /<= 4 proposals per attempt/);
    assert.match(prompt, /run cap: 8/);
    assert.match(prompt, /max depth: 2/);
    assert.match(prompt, /policy: `human_gate`/);
    assert.match(prompt, /`verifyCommands`/);
    assert.match(prompt, /`skipPerMergeVerify`/);
    assert.match(prompt, /`skipVerifier`/);
    assert.match(prompt, /`blocks` semantics/);
    assert.match(prompt, /pending.*unleased-`ready`/i);
  });

  it("renders top-level contractAmendedNote and strips stale pre-amendment failure packets", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const oldFailedAttempt: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verify_cmd_failed",
      summary: "STALE_V1_TYPE_ERROR: Token.leeway missing",
      startedAt: "2026-12-11T14:01:00Z",
      endedAt: "2026-12-11T14:02:00Z",
    };
    const contractBlockedAttempt: TaskAttempt = {
      attempt: 2,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "contract_blocked",
      summary: "Reset by /troop amend to v2",
      startedAt: "2026-12-11T14:03:00Z",
      endedAt: "2026-12-11T14:03:05Z",
    };
    const interruptedAttempt: TaskAttempt = {
      attempt: 3,
      contractVersion: 2,
      baseIntegrationSha: run.expectedIntegrationSha,
      attemptBaseSha: run.expectedIntegrationSha,
      outcome: "interrupted",
      summary: "Parent reload",
      startedAt: "2026-12-11T14:04:00Z",
      endedAt: "2026-12-11T14:04:10Z",
    };

    const task = makeSampleTask({
      attempts: [oldFailedAttempt, contractBlockedAttempt, interruptedAttempt],
    });

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v2\nAdded optional clockSkewSec.",
      allTasks: [task],
      blackboardEntries: [],
      contractAmendedNote:
        "Contract v2 adds TokenOptions.clockSkewSec (default 30s). Re-implement cleanly from integration tip.",
    });

    assert.match(prompt, /Contract Amendment Update \(v1 -> v2\)/);
    assert.match(prompt, /TokenOptions\.clockSkewSec \(default 30s\)/);
    assert.match(prompt, /1 intervening attempt\(s\) were interrupted/);
    assert.doesNotMatch(prompt, /STALE_V1_TYPE_ERROR/);
  });

  it("clears stale pre-amendment retryContext.lastFailedAttempt when contractVersion bumped", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const oldFailedAttempt: TaskAttempt = {
      attempt: 1,
      contractVersion: 1,
      baseIntegrationSha: run.baseCommit,
      attemptBaseSha: run.baseCommit,
      outcome: "verifier_rejected",
      summary: "STALE_V1_VERIFIER_BLOCKER",
      startedAt: "2026-12-11T14:01:00Z",
      endedAt: "2026-12-11T14:02:00Z",
    };
    const task = makeSampleTask({ attempts: [oldFailedAttempt] });

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v2",
      allTasks: [task],
      blackboardEntries: [],
      contractAmendedNote: "Contract v2 changed AuthError code format.",
      retryContext: {
        lastFailedAttempt: oldFailedAttempt,
      },
    });

    assert.match(prompt, /Contract Amendment Update \(v1 -> v2\)/);
    assert.match(prompt, /Contract v2 changed AuthError code format\./);
    assert.doesNotMatch(prompt, /STALE_V1_VERIFIER_BLOCKER/);
  });

  it("renders top-level contractAmendedNote on initial attempts with no prior attempts", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const task = makeSampleTask({ attempts: [] });

    const prompt = buildWorkerPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v2",
      allTasks: [task],
      blackboardEntries: [],
      contractAmendedNote: "Contracts amended before first dispatch.",
    });

    assert.match(prompt, /Contract Amendment Update \(v2\)/);
    assert.match(prompt, /Contracts amended before first dispatch\./);
  });
});

describe("Phase 2 verifier prompt pendingProposals rendering", () => {
  it("mentions pending proposals in TROOP_VERIFIER_SYSTEM_PROMPT and renders pendingProposals in buildVerifierPrompt", () => {
    assert.match(TROOP_VERIFIER_SYSTEM_PROMPT, /pending task proposals/i);

    const run = makeSampleRun();
    const task = makeSampleTask();
    const pending = makeSampleProposal();
    const discarded = makeSampleProposal({
      id: "prop-old",
      title: "DISCARDED_PROPOSAL_SHOULD_NOT_APPEAR",
      status: "discarded",
    });

    const prompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "diff --git a/src/auth/parser.ts b/src/auth/parser.ts\n+export const ok = true;\n",
      pendingProposals: [pending, discarded],
    });

    assert.match(
      prompt,
      /## Pending Task Proposals \(Submitted by This Attempt\)/,
    );
    assert.match(prompt, /\*\*prop-1\*\*: "Update billing caller to pass token leeway"/);
    assert.match(prompt, /ownedPaths: src\/billing\/auth-adapter\.ts/);
    assert.match(prompt, /dependsOn: t1/);
    assert.match(prompt, /blocks: t3/);
    assert.match(prompt, /Discovered hidden call site outside t1 ownedPaths\./);
    assert.match(prompt, /Billing adapter passes clockSkewSec/);
    assert.doesNotMatch(prompt, /DISCARDED_PROPOSAL_SHOULD_NOT_APPEAR/);
  });

  it("omits pending proposals section when none are pending or omitted", () => {
    const run = makeSampleRun();
    const task = makeSampleTask();
    const prompt = buildVerifierPrompt({
      run,
      task,
      contractsMarkdown: "# Contracts v1",
      allTasks: [task],
      blackboardEntries: [],
      diffText: "+ok\n",
      pendingProposals: [],
    });

    assert.doesNotMatch(prompt, /Pending Task Proposals/);
  });
});

describe("Phase 2 amendment scout schema, prompt builder, and draft validation", () => {
  it("exports CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA under 64 KiB without LLM diff field", () => {
    const bytes = Buffer.byteLength(
      JSON.stringify(CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA),
      "utf8",
    );
    assert.ok(bytes > 100 && bytes <= 64 * 1024);
    assert.equal(CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA.type, "object");
    assert.equal(
      CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA.additionalProperties,
      false,
    );
    const props = CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA.properties as Record<
      string,
      unknown
    >;
    assert.ok("summary" in props);
    assert.ok("amendedContractsMarkdown" in props);
    assert.ok("reconciliationTasks" in props);
    assert.ok("staleTaskDispositions" in props);
    assert.equal("contractsUnifiedDiff" in props, false);
  });

  it("builds amendment scout prompt with contracts.md, unresolved blockers, task DAG, stale tasks, and feedback", () => {
    const run = makeSampleRun({ contractVersion: 1 });
    const t0 = makeSampleTask({
      id: "t0",
      title: "Shared types",
      status: "integrated",
      dependsOn: [],
      ownedPaths: ["src/auth/types.ts"],
      leaseHeld: false,
      integratedContractVersion: 1,
      activeContractVersion: undefined,
    });
    const t1 = makeSampleTask({
      id: "t1",
      title: "JWT parser",
      status: "queued_for_merge",
      leaseHeld: true,
      activeContractVersion: 1,
    });
    const t2 = makeSampleTask({
      id: "t2",
      title: "Session store",
      status: "ready",
      ownedPaths: ["src/session/store.ts"],
      leaseHeld: true,
      activeContractVersion: 1,
    });
    const blockers: BlackboardEntry[] = [
      {
        id: "bb-blk-1",
        taskId: "t2",
        attempt: 1,
        status: "provisional",
        kind: "contract_blocker",
        summary: "SessionRecord lacks refreshTokenHash field required for rotation",
        paths: ["src/auth/types.ts"],
        createdAt: "2026-12-11T14:05:00Z",
      },
      {
        id: "bb-blk-old",
        taskId: "t0",
        attempt: 1,
        status: "discarded",
        kind: "contract_blocker",
        summary: "OLD_DISCARDED_BLOCKER",
        createdAt: "2026-12-11T14:00:00Z",
      },
    ];
    const extraBlackboard: BlackboardEntry[] = [
      ...blockers,
      {
        id: "bb-note-1",
        taskId: "t0",
        status: "committed",
        kind: "interface_note",
        summary: "All timestamps use epoch milliseconds",
        createdAt: "2026-12-11T14:02:00Z",
      },
    ];

    const prompt = buildAmendScoutPrompt({
      run,
      contractsMarkdown: "# Contracts v1\nexport interface SessionRecord { id: string; }",
      contractBlockers: blockers,
      tasks: [t0, t1, t2],
      staleTaskIds: ["t1", "t2"],
      blackboardEntries: extraBlackboard,
      subdirPrefix: "packages/auth/",
      feedback: "Keep SessionRecord backwards-compatible by making refreshTokenHash optional",
    });

    assert.match(prompt, /Mid-Run Contract Amendment \(v1 -> v2\)/);
    assert.match(prompt, /troop\/20261211-140000-def456\/integration/);
    assert.match(prompt, /2222222222222222222222222222222222222222/);
    assert.match(prompt, /packages\/auth\//);
    assert.match(prompt, /Current Frozen Contract \(v1\)/);
    assert.match(prompt, /SessionRecord lacks refreshTokenHash/);
    assert.doesNotMatch(prompt, /OLD_DISCARDED_BLOCKER/);
    assert.match(prompt, /All timestamps use epoch milliseconds/);
    assert.match(prompt, /t0 \[integrated\].*integratedContract=v1/);
    assert.match(prompt, /Stale In-Progress Tasks Requiring Dispositions/);
    assert.match(prompt, /t1 \[queued_for_merge\].*leaseHeld.*activeContract=v1/);
    assert.match(prompt, /t2 \[ready\].*leaseHeld.*activeContract=v1/);
    assert.match(prompt, /"whitelist"/);
    assert.match(prompt, /"reset"/);
    assert.match(prompt, /making refreshTokenHash optional/);
    assert.match(prompt, /Do NOT return diff hunks/);
  });

  it("handles empty contractBlockers and empty staleTaskIds cleanly in buildAmendScoutPrompt", () => {
    const run = makeSampleRun({ contractVersion: 2 });
    const prompt = buildAmendScoutPrompt({
      run,
      contractsMarkdown: "# Contracts v2",
      contractBlockers: [],
      tasks: [],
      staleTaskIds: [],
    });

    assert.match(prompt, /Mid-Run Contract Amendment \(v2 -> v3\)/);
    assert.match(prompt, /operator-initiated amendment/i);
    assert.match(prompt, /Set `staleTaskDispositions` to `\[\]`/);
  });

  it("validates a valid ContractAmendmentDraft and computes exact contractsUnifiedDiff (ignoring LLM diff)", () => {
    const currentContracts = [
      "# Contracts",
      "export interface SessionRecord {",
      "  id: string;",
      "}",
      "",
    ].join("\n");
    const amendedContracts = [
      "# Contracts",
      "export interface SessionRecord {",
      "  id: string;",
      "  refreshTokenHash?: string;",
      "}",
      "",
    ].join("\n");

    const raw = {
      summary: "Add optional refreshTokenHash to SessionRecord",
      amendedContractsMarkdown: amendedContracts,
      contractsUnifiedDiff: "@@ -999,99 +999,99 @@ BOGUS_LLM_DIFF",
      reconciliationTasks: [
        {
          id: "t-recon-1",
          title: "Add refreshTokenHash to SessionRecord type",
          description: "Update shared auth types to include refreshTokenHash?: string.",
          dependsOn: ["t0"],
          ownedPaths: ["src/auth/types.ts"],
          acceptanceCriteria: ["SessionRecord includes refreshTokenHash?: string"],
        },
        {
          id: "t-recon-2",
          title: "Update serializer tests",
          description: "Add test coverage for refreshTokenHash serialization.",
          dependsOn: ["t-recon-1"],
          ownedPaths: ["test/auth/types.test.ts"],
          acceptanceCriteria: ["New serializer test passes"],
          skipVerifier: true,
        },
      ],
      staleTaskDispositions: [
        {
          taskId: "t1",
          action: "whitelist",
          rationale: "JWT parser does not touch SessionRecord",
        },
        {
          taskId: "t2",
          action: "reset",
          rationale: "Session store writes SessionRecord and must adopt v2",
        },
      ],
    };

    const res = parseAndValidateContractAmendmentDraft(
      raw,
      currentContracts,
      new Set(["t0", "t1", "t2"]),
      ["t1", "t2"],
    );

    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.summary, raw.summary);
      assert.equal(res.value.amendedContractsMarkdown, amendedContracts);
      assert.equal(res.value.reconciliationTasks.length, 2);
      assert.equal(res.value.staleTaskDispositions.length, 2);
      assert.equal(
        res.value.contractsUnifiedDiff,
        computeUnifiedDiff(currentContracts, amendedContracts),
      );
      assert.doesNotMatch(res.value.contractsUnifiedDiff ?? "", /BOGUS_LLM_DIFF/);
      assert.match(
        res.value.contractsUnifiedDiff ?? "",
        /\+  refreshTokenHash\?: string;/,
      );
    }

    // Alias check
    assert.equal(
      validateContractAmendmentDraft,
      parseAndValidateContractAmendmentDraft,
    );
  });

  it("parses JSON strings (plain and markdown-fenced) and rejects malformed JSON", () => {
    const payload = {
      summary: "Minor clarification",
      amendedContractsMarkdown: "# Contracts\nClarified error codes.\n",
      reconciliationTasks: [],
      staleTaskDispositions: [],
    };

    const fromPlain = parseAndValidateContractAmendmentDraft(
      JSON.stringify(payload),
      "# Contracts\n",
      ["t0"],
      [],
    );
    assert.equal(fromPlain.ok, true);

    const fromFenced = parseAndValidateContractAmendmentDraft(
      `\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``,
      "# Contracts\n",
      ["t0"],
      [],
    );
    assert.equal(fromFenced.ok, true);

    const badJson = parseAndValidateContractAmendmentDraft(
      "{not valid json",
      "# Contracts\n",
      ["t0"],
      [],
    );
    assert.equal(badJson.ok, false);
    if (!badJson.ok) {
      assert.ok(badJson.errors.some((e) => e.includes("valid JSON")));
    }
  });

  it("sets empty contractsUnifiedDiff when amendedContractsMarkdown is identical to current", () => {
    const md = "# Contracts\nUnchanged.\n";
    const res = parseAndValidateContractAmendmentDraft(
      {
        summary: "No textual contract change",
        amendedContractsMarkdown: md,
        reconciliationTasks: [],
        staleTaskDispositions: [],
      },
      md,
      ["t0"],
      [],
    );
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.value.contractsUnifiedDiff, "");
    }
  });

  it("rejects missing required top-level fields", () => {
    const res = parseAndValidateContractAmendmentDraft(
      {
        summary: "   ",
        amendedContractsMarkdown: "",
        reconciliationTasks: "not-an-array",
        staleTaskDispositions: null,
      },
      "# Old",
      ["t0"],
      ["t1"],
    );
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("summary")));
      assert.ok(res.errors.some((e) => e.includes("amendedContractsMarkdown")));
      assert.ok(res.errors.some((e) => e.includes("reconciliationTasks")));
      assert.ok(res.errors.some((e) => e.includes("staleTaskDispositions")));
    }
  });

  it("rejects invalid, colliding, duplicate, cyclic, and protected-path reconciliationTasks", () => {
    const res = parseAndValidateContractAmendmentDraft(
      {
        summary: "Amend",
        amendedContractsMarkdown: "# Contracts v2\n",
        reconciliationTasks: [
          {
            id: "t0",
            title: "Collides with existing",
            description: "desc",
            dependsOn: [],
            ownedPaths: ["src/a.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "r1",
            title: "Cycle A",
            description: "desc",
            dependsOn: ["r2", "nonexistent"],
            ownedPaths: [".git/config"],
            acceptanceCriteria: [],
          },
          {
            id: "r1",
            title: "Duplicate",
            description: "desc",
            dependsOn: ["r1"],
            ownedPaths: ["src/b.ts"],
            acceptanceCriteria: ["ok"],
          },
          {
            id: "r2",
            title: "Cycle B",
            description: "desc",
            dependsOn: ["r1"],
            ownedPaths: ["src/c.ts"],
            acceptanceCriteria: ["ok"],
            skipVerifier: "yes",
          },
        ],
        staleTaskDispositions: [],
      },
      "# Contracts v1\n",
      ["t0", "t1"],
      [],
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(res.errors.some((e) => e.includes("collides")));
      assert.ok(res.errors.some((e) => e.includes("Duplicate task id")));
      assert.ok(res.errors.some((e) => e.includes("unknown task")));
      assert.ok(res.errors.some((e) => e.includes("cannot depend on itself")));
      assert.ok(res.errors.some((e) => e.includes("cycle")));
      assert.ok(res.errors.some((e) => e.includes("protected path")));
      assert.ok(res.errors.some((e) => e.includes("acceptanceCriteria")));
      assert.ok(res.errors.some((e) => e.includes("skipVerifier")));
    }
  });

  it("rejects unknown, duplicate, invalid-action, and empty-rationale staleTaskDispositions", () => {
    const res = parseAndValidateContractAmendmentDraft(
      {
        summary: "Amend",
        amendedContractsMarkdown: "# Contracts v2\n",
        reconciliationTasks: [],
        staleTaskDispositions: [
          {
            taskId: "t999",
            action: "reset",
            rationale: "Unknown task",
          },
          {
            taskId: "t1",
            action: "keep",
            rationale: "   ",
          },
          {
            taskId: "t1",
            action: "whitelist",
            rationale: "Duplicate entry for t1",
          },
        ],
      },
      "# Contracts v1\n",
      ["t0", "t1", "t2"],
      ["t1", "t2"],
    );

    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.ok(
        res.errors.some((e) => e.includes('"t999"') && e.includes("not in the stale task list")),
      );
      assert.ok(
        res.errors.some((e) => e.includes('must be "whitelist" or "reset"')),
      );
      assert.ok(
        res.errors.some((e) => e.includes("rationale must be a non-empty string")),
      );
      assert.ok(
        res.errors.some((e) => e.includes('Duplicate staleTaskDispositions entry for taskId "t1"')),
      );
    }
  });
});

describe("truncateAtWordBoundary (contract_blocker alert formatting)", () => {
  it("collapses whitespace/newlines and leaves short text untouched", () => {
    assert.equal(truncateAtWordBoundary("  hello\n\n  world\t! "), "hello world !");
    assert.equal(truncateAtWordBoundary("exact", 5), "exact");
  });

  it("truncates long summaries at a word boundary with ellipsis and falls back cleanly on unbroken tokens", () => {
    const text =
      "Contract section 2 omits the authentication header format required by sync-server endpoints";
    const truncated = truncateAtWordBoundary(text, 45);
    assert.ok(truncated.length <= 45);
    assert.equal(truncated, "Contract section 2 omits the authentication…");

    const unbroken = "a".repeat(300);
    const hardTrunc = truncateAtWordBoundary(unbroken, 40);
    assert.equal(hardTrunc.length, 40);
    assert.ok(hardTrunc.endsWith("…"));
  });
});
