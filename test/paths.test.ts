import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PROTECTED_PATHS,
  DEFAULT_RUN_CONFIG,
  MAX_SUBAGENT_TIMEOUT_MS,
  VALID_ID_REGEX,
  assertValidId,
  generateRunId,
  resolveRunConfig,
  sha256,
} from "../src/config.ts";
import {
  isPathOwned,
  isPathProtected,
  isValidOwnedPattern,
  ownedPathSetsOverlap,
  parseOwnedPattern,
  pathMatchesPattern,
  patternsOverlap,
  validateOwnedPaths,
  validatePreserveVerifyCachePath,
} from "../src/paths.ts";

describe("parseOwnedPattern grammar", () => {
  it("parses exact file patterns", () => {
    assert.deepEqual(parseOwnedPattern("README.md"), {
      kind: "exact",
      raw: "README.md",
      segments: ["README.md"],
    });
    assert.deepEqual(parseOwnedPattern("src/auth/login.ts"), {
      kind: "exact",
      raw: "src/auth/login.ts",
      segments: ["src", "auth", "login.ts"],
    });
    assert.deepEqual(parseOwnedPattern(".gitignore"), {
      kind: "exact",
      raw: ".gitignore",
      segments: [".gitignore"],
    });
    assert.deepEqual(parseOwnedPattern("src/.env.example"), {
      kind: "exact",
      raw: "src/.env.example",
      segments: ["src", ".env.example"],
    });
    assert.deepEqual(parseOwnedPattern("src/...triple"), {
      kind: "exact",
      raw: "src/...triple",
      segments: ["src", "...triple"],
    });
  });

  it("parses directory subtree patterns", () => {
    assert.deepEqual(parseOwnedPattern("src/**"), {
      kind: "subtree",
      raw: "src/**",
      dirSegments: ["src"],
    });
    assert.deepEqual(parseOwnedPattern("src/auth/**"), {
      kind: "subtree",
      raw: "src/auth/**",
      dirSegments: ["src", "auth"],
    });
    assert.deepEqual(parseOwnedPattern(".pi/**"), {
      kind: "subtree",
      raw: ".pi/**",
      dirSegments: [".pi"],
    });
  });

  it("parses single-directory wildcard patterns", () => {
    assert.deepEqual(parseOwnedPattern("src/auth/*"), {
      kind: "single_dir_wildcard",
      raw: "src/auth/*",
      dirSegments: ["src", "auth"],
      prefix: "",
      suffix: "",
    });
    assert.deepEqual(parseOwnedPattern("src/auth/*.ts"), {
      kind: "single_dir_wildcard",
      raw: "src/auth/*.ts",
      dirSegments: ["src", "auth"],
      prefix: "",
      suffix: ".ts",
    });
    assert.deepEqual(parseOwnedPattern("src/auth/test_*.ts"), {
      kind: "single_dir_wildcard",
      raw: "src/auth/test_*.ts",
      dirSegments: ["src", "auth"],
      prefix: "test_",
      suffix: ".ts",
    });
    assert.deepEqual(parseOwnedPattern("*.ts"), {
      kind: "single_dir_wildcard",
      raw: "*.ts",
      dirSegments: [],
      prefix: "",
      suffix: ".ts",
    });
    assert.deepEqual(parseOwnedPattern(".*"), {
      kind: "single_dir_wildcard",
      raw: ".*",
      dirSegments: [],
      prefix: ".",
      suffix: "",
    });
    assert.deepEqual(parseOwnedPattern("*"), {
      kind: "single_dir_wildcard",
      raw: "*",
      dirSegments: [],
      prefix: "",
      suffix: "",
    });
  });

  it("rejects all disallowed syntax and non-canonical forms", () => {
    const invalidPatterns = [
      "",
      "/",
      "/src/a.ts",
      "/**",
      "src/",
      "src/auth/",
      "src/**/",
      ".",
      "..",
      "./src/a.ts",
      "../src/a.ts",
      "src/./a.ts",
      "src/../a.ts",
      "src/.",
      "src/..",
      "src//a.ts",
      "a///b",
      "**",
      "**/a.ts",
      "src/**/a.ts",
      "src/**/**",
      "src/*/a.ts",
      "*/a.ts",
      "src/*/**",
      "src/a*b*c.ts",
      "src/*a*",
      "src/a**",
      "src/**a",
      "src/a**b",
      "src/***",
      "!src/a.ts",
      "src/!a.ts",
      "src/{a,b}.ts",
      "src/a?.ts",
      "src/[ab].ts",
      "src\\a.ts",
      "src/a\0b.ts",
    ];

    for (const pattern of invalidPatterns) {
      assert.throws(
        () => parseOwnedPattern(pattern),
        `Expected parseOwnedPattern(${JSON.stringify(pattern)}) to throw`,
      );
      assert.equal(isValidOwnedPattern(pattern), false);
    }
  });
});

describe("patternsOverlap algebra", () => {
  function assertOverlap(
    a: string,
    b: string,
    expected: boolean,
    opts?: { caseInsensitive?: boolean },
  ) {
    assert.equal(
      patternsOverlap(a, b, opts),
      expected,
      `patternsOverlap(${JSON.stringify(a)}, ${JSON.stringify(b)}, ${JSON.stringify(opts)})`,
    );
    assert.equal(
      patternsOverlap(b, a, opts),
      expected,
      `symmetric patternsOverlap(${JSON.stringify(b)}, ${JSON.stringify(a)}, ${JSON.stringify(opts)})`,
    );
  }

  it("handles exact vs exact (including file-vs-directory prefix collisions)", () => {
    assertOverlap("src/auth/login.ts", "src/auth/login.ts", true);
    assertOverlap("src/auth/login.ts", "src/auth/logout.ts", false);
    assertOverlap("src/auth", "src/auth/login.ts", true);
    assertOverlap("src", "src/auth/login.ts", true);
    assertOverlap("src/auth", "src/auth2/login.ts", false);
    assertOverlap("README.md", "src/README.md", false);
  });

  it("handles subtree vs subtree", () => {
    assertOverlap("src/auth/**", "src/auth/**", true);
    assertOverlap("src/**", "src/auth/**", true);
    assertOverlap("src/auth/**", "src/billing/**", false);
    assertOverlap("src/auth/**", "src/auth2/**", false);
  });

  it("handles exact vs subtree (including file-vs-directory collisions)", () => {
    assertOverlap("src/auth/login.ts", "src/auth/**", true);
    assertOverlap("src/auth/deep/login.ts", "src/auth/**", true);
    assertOverlap("src/billing/pay.ts", "src/auth/**", false);
    assertOverlap("src/auth", "src/auth/**", true);
    assertOverlap("src", "src/auth/**", true);
    assertOverlap("src/auth2", "src/auth/**", false);
  });

  it("handles exact vs single-directory wildcard (including prefix/suffix & file-vs-dir)", () => {
    assertOverlap("src/auth/login.ts", "src/auth/*.ts", true);
    assertOverlap("src/auth/login.js", "src/auth/*.ts", false);
    assertOverlap("src/auth/test_.ts", "src/auth/test_*.ts", true);
    assertOverlap("src/auth/test_a.ts", "src/auth/test_a*a.ts", false);
    assertOverlap("src/auth/test_aa.ts", "src/auth/test_a*a.ts", true);

    // File-vs-dir collisions
    assertOverlap("src/auth", "src/auth/*.ts", true);
    assertOverlap("src", "src/auth/*.ts", true);
    assertOverlap("src/auth/login.ts", "src/*", true);
    assertOverlap("src/auth/login.ts", "src/*.ts", false);
    assertOverlap("src/auth.ts/login.ts", "src/*.ts", true);

    // Root wildcards
    assertOverlap("index.ts", "*.ts", true);
    assertOverlap("README.md", "*.ts", false);
    assertOverlap("src/index.ts", "*.ts", false);
    assertOverlap("foo.ts/bar.ts", "*.ts", true);
    assertOverlap(".gitignore", ".git*", true);
    assertOverlap(".gitignore", ".*", true);
  });

  it("handles single-directory wildcard vs subtree", () => {
    assertOverlap("src/auth/*.ts", "src/auth/**", true);
    assertOverlap("src/auth/sub/*.ts", "src/auth/**", true);
    assertOverlap("src/other/*.ts", "src/auth/**", false);

    // Wildcard in ancestor dir matching subtree's dir segment
    assertOverlap("src/*", "src/auth/**", true);
    assertOverlap("src/*.ts", "src/auth/**", false);
    assertOverlap("src/*.ts", "src/auth.ts/sub/**", true);
    assertOverlap(".*", ".pi/**", true);
    assertOverlap(".*", ".git/**", true);
    assertOverlap("*", ".pi/**", true);
    assertOverlap(".git*", ".git/**", true);
    assertOverlap("*.ts", ".pi/**", false);
  });

  it("handles single-directory wildcard vs single-directory wildcard", () => {
    // Same directory
    assertOverlap("src/*", "src/*", true);
    assertOverlap("src/*.ts", "src/test_*.ts", true);
    assertOverlap("src/a*.ts", "src/ab*.ts", true);
    assertOverlap("src/a*.ts", "src/b*.ts", false);
    assertOverlap("src/foo*.ts", "src/foo*.js", false);
    assertOverlap("src/foo*.ts", "src/foobar*baz.ts", true);
    assertOverlap("src/a*b", "src/ab*c", false);
    assertOverlap("src/a*bc", "src/ab*c", true);
    assertOverlap("src/a*", "src/*b", true);

    // Different directory depths (file-vs-dir collision)
    assertOverlap("src/*", "src/auth/*.ts", true);
    assertOverlap("src/*.ts", "src/auth/*.ts", false);
    assertOverlap("src/*.ts", "src/auth.ts/*.js", true);
    assertOverlap(".*", ".pi/*.json", true);
    assertOverlap("src/auth/*.ts", "src/billing/*.ts", false);
  });

  it("supports case-insensitive (APFS) overlap semantics", () => {
    assertOverlap("src/Auth/Login.ts", "src/auth/login.ts", false, {
      caseInsensitive: false,
    });
    assertOverlap("src/Auth/Login.ts", "src/auth/login.ts", true, {
      caseInsensitive: true,
    });

    assertOverlap("SRC/AUTH/**", "src/auth/login.ts", false, {
      caseInsensitive: false,
    });
    assertOverlap("SRC/AUTH/**", "src/auth/login.ts", true, {
      caseInsensitive: true,
    });

    assertOverlap("src/Auth/*.TS", "src/auth/test_*.ts", false, {
      caseInsensitive: false,
    });
    assertOverlap("src/Auth/*.TS", "src/auth/test_*.ts", true, {
      caseInsensitive: true,
    });

    assertOverlap("SRC/*", "src/Auth/**", false, { caseInsensitive: false });
    assertOverlap("SRC/*", "src/Auth/**", true, { caseInsensitive: true });
  });

  it("checks ownedPathSetsOverlap across pattern lists", () => {
    assert.equal(
      ownedPathSetsOverlap(
        ["src/a.ts", "src/auth/**"],
        ["src/b.ts", "src/billing/**"],
      ),
      false,
    );
    assert.equal(
      ownedPathSetsOverlap(
        ["src/a.ts", "src/auth/**"],
        ["src/b.ts", "src/auth/login.ts"],
      ),
      true,
    );
  });
});

describe("pathMatchesPattern, isPathOwned, and isPathProtected", () => {
  it("matches concrete repo-root-relative file paths against patterns", () => {
    assert.equal(pathMatchesPattern("src/auth/login.ts", "src/auth/login.ts"), true);
    assert.equal(pathMatchesPattern("src/auth/login.ts", "src/auth"), false);
    assert.equal(pathMatchesPattern("src/auth", "src/auth/**"), false);
    assert.equal(pathMatchesPattern("src/auth/login.ts", "src/auth/**"), true);
    assert.equal(pathMatchesPattern("src/auth/sub/login.ts", "src/auth/**"), true);
    assert.equal(pathMatchesPattern("src/auth/login.ts", "src/auth/*.ts"), true);
    assert.equal(pathMatchesPattern("src/auth/sub/login.ts", "src/auth/*.ts"), false);
    assert.equal(pathMatchesPattern("src/auth/test_.ts", "src/auth/test_*.ts"), true);
    assert.equal(pathMatchesPattern("src/auth/test_a.ts", "src/auth/test_a*a.ts"), false);
    assert.equal(pathMatchesPattern("index.ts", "*.ts"), true);
    assert.equal(pathMatchesPattern("src/index.ts", "*.ts"), false);

    // Real-world concrete paths with framework brackets (e.g., Next.js / SvelteKit)
    assert.equal(
      pathMatchesPattern("app/users/[id]/page.tsx", "app/users/**"),
      true,
    );
    assert.equal(
      isPathProtected("app/users/[id]/page.tsx", DEFAULT_PROTECTED_PATHS),
      false,
    );

    // Malformed concrete paths never match
    assert.equal(pathMatchesPattern("/src/a.ts", "src/**"), false);
    assert.equal(pathMatchesPattern("../src/a.ts", "src/**"), false);
    assert.equal(pathMatchesPattern("src//a.ts", "src/**"), false);
    assert.equal(pathMatchesPattern("src\\a.ts", "src/**"), false);
    assert.equal(pathMatchesPattern("src/a\0b.ts", "src/**"), false);
  });

  it("handles caseInsensitive matching in isPathOwned and isPathProtected", () => {
    assert.equal(isPathOwned("SRC/Auth/Login.ts", ["src/auth/**"]), false);
    assert.equal(
      isPathOwned("SRC/Auth/Login.ts", ["src/auth/**"], {
        caseInsensitive: true,
      }),
      true,
    );

    assert.equal(
      isPathProtected(".GITIGNORE", DEFAULT_PROTECTED_PATHS, {
        caseInsensitive: false,
      }),
      false,
    );
    assert.equal(
      isPathProtected(".GITIGNORE", DEFAULT_PROTECTED_PATHS, {
        caseInsensitive: true,
      }),
      true,
    );
    assert.equal(
      isPathProtected(".PI/troop/state.sqlite", DEFAULT_PROTECTED_PATHS, {
        caseInsensitive: true,
      }),
      true,
    );
  });

  it("enforces all DEFAULT_PROTECTED_PATHS including file-vs-dir collisions", () => {
    assert.deepEqual(
      [...DEFAULT_PROTECTED_PATHS],
      [
        ".pi/**",
        ".git/**",
        ".github/**",
        ".githooks/**",
        ".husky/**",
        ".gitignore",
        ".gitmodules",
        ".gitattributes",
      ],
    );

    const protectedExamples = [
      ".pi/troop/state.sqlite",
      ".pi",
      ".git/config",
      ".git",
      ".github/workflows/ci.yml",
      ".githooks/pre-commit",
      ".husky/pre-push",
      ".gitignore",
      ".gitignore/nested",
      ".gitmodules",
      ".gitattributes",
    ];
    for (const p of protectedExamples) {
      assert.equal(
        isPathProtected(p, DEFAULT_PROTECTED_PATHS),
        true,
        `Expected ${p} to be protected`,
      );
    }

    const unprotectedExamples = [
      "src/index.ts",
      "package.json",
      ".eslintrc.json",
      ".venv/bin/python",
      "docs/.gitignore",
    ];
    for (const p of unprotectedExamples) {
      assert.equal(
        isPathProtected(p, DEFAULT_PROTECTED_PATHS),
        false,
        `Expected ${p} NOT to be protected`,
      );
    }
  });
});

describe("validateOwnedPaths", () => {
  it("accepts valid non-protected ownedPaths", () => {
    const res = validateOwnedPaths([
      "src/auth/**",
      "src/index.ts",
      "*.md",
      "test/auth_*.test.ts",
    ]);
    assert.equal(res.valid, true);
    assert.deepEqual(res.errors, []);
  });

  it("rejects empty ownedPaths and invalid grammar", () => {
    assert.equal(validateOwnedPaths([]).valid, false);
    const bad = validateOwnedPaths(["src/**/a.ts", "/abs.ts"]);
    assert.equal(bad.valid, false);
    assert.equal(bad.errors.length, 2);
  });

  it("rejects overlaps with DEFAULT_PROTECTED_PATHS including broad root wildcards", () => {
    for (const offending of [
      ".pi/settings.json",
      ".pi",
      ".git/hooks/pre-commit",
      ".github/**",
      ".githooks/*",
      ".husky/pre-commit",
      ".gitignore",
      ".gitmodules",
      ".gitattributes",
      ".*",
      ".git*",
      "*",
    ]) {
      const res = validateOwnedPaths([offending]);
      assert.equal(
        res.valid,
        false,
        `Expected validateOwnedPaths([${JSON.stringify(offending)}]) to fail`,
      );
    }

    // Case-insensitive APFS check
    assert.equal(
      validateOwnedPaths([".GITIGNORE"], DEFAULT_PROTECTED_PATHS, {
        caseInsensitive: true,
      }).valid,
      false,
    );
    assert.equal(
      validateOwnedPaths([".PI/foo.ts"], DEFAULT_PROTECTED_PATHS, {
        caseInsensitive: true,
      }).valid,
      false,
    );
  });

  it("respects custom protectedPaths overrides", () => {
    const customProtected = DEFAULT_PROTECTED_PATHS.filter(
      (p) => p !== ".gitignore",
    );
    assert.equal(validateOwnedPaths([".gitignore"], customProtected).valid, true);
    assert.equal(validateOwnedPaths([".git/config"], customProtected).valid, false);
  });
});

describe("validatePreserveVerifyCachePath", () => {
  it("accepts canonical non-wildcard non-protected paths", () => {
    for (const p of ["target", ".venv", ".turbo", "apps/web/.next/cache"]) {
      assert.deepEqual(validatePreserveVerifyCachePath(p), { valid: true });
    }
  });

  it("rejects wildcards, non-canonical paths, and protectedPaths overlaps", () => {
    const invalid = [
      "",
      "/target",
      "target/",
      "../target",
      "a/../target",
      ".",
      "./target",
      "target/*",
      "target/**",
      "*.cache",
      "target\\sub",
      "target\0x",
      ".pi",
      ".pi/cache",
      ".git",
      ".git/cache",
      ".github/cache",
      ".gitignore",
      ".gitignore/sub",
    ];
    for (const p of invalid) {
      const res = validatePreserveVerifyCachePath(p);
      assert.equal(
        res.valid,
        false,
        `Expected validatePreserveVerifyCachePath(${JSON.stringify(p)}) to fail`,
      );
      assert.ok(res.error && res.error.length > 0);
    }

    assert.equal(
      validatePreserveVerifyCachePath(".PI/cache", DEFAULT_PROTECTED_PATHS, {
        caseInsensitive: true,
      }).valid,
      false,
    );
  });
});

describe("config defaults, IDs, and hashing", () => {
  it("resolves Phase 1 defaults without sharing mutable references", () => {
    const cfg1 = resolveRunConfig();
    const cfg2 = resolveRunConfig({
      maxConcurrency: 6,
      perMergeVerifyCommands: ["npm test"],
      roleModels: { "troop-worker": { model: "sonnet" } },
    });

    assert.equal(cfg1.maxConcurrency, DEFAULT_RUN_CONFIG.maxConcurrency);
    assert.equal(cfg1.maxQueuedForMerge, 4);
    assert.equal(cfg1.maxRetriesPerTask, 2);
    assert.equal(cfg1.maxInterruptionsPerTask, 3);
    assert.equal(cfg1.maxVerifierRetries, 1);
    assert.equal(cfg1.scoutToolBudget, undefined);
    assert.equal(cfg1.verifierToolBudget, undefined);
    assert.equal("scoutToolBudget" in cfg1, false);
    assert.equal("verifierToolBudget" in cfg1, false);
    assert.equal("scoutToolBudget" in DEFAULT_RUN_CONFIG, false);
    assert.equal("verifierToolBudget" in DEFAULT_RUN_CONFIG, false);
    assert.equal(cfg1.maxTotalSpawns, undefined);
    assert.equal("maxTotalSpawns" in cfg1, false);
    assert.equal("maxTotalSpawns" in DEFAULT_RUN_CONFIG, false);
    assert.equal(cfg1.maxBudgetUsd, undefined);
    assert.equal("maxBudgetUsd" in cfg1, false);
    assert.equal("maxBudgetUsd" in DEFAULT_RUN_CONFIG, false);
    assert.equal(cfg1.subagentTimeoutMs, undefined);
    assert.equal("subagentTimeoutMs" in cfg1, false);
    assert.equal("subagentTimeoutMs" in DEFAULT_RUN_CONFIG, false);
    assert.equal(cfg1.stallTimeoutMs, 300_000);
    assert.equal(cfg1.worktreeNodeModulesMode, "auto");
    assert.equal(cfg1.requireFreshVerifier, true);
    assert.equal(cfg1.scopePolicy, "strict");
    assert.equal(cfg1.proposalPolicy, "human_gate");
    assert.equal(cfg1.maxProposedTasksPerRun, 8);
    assert.equal(cfg1.maxProposalDepth, 2);
    assert.equal(cfg1.onTaskFailure, "continue_independent");
    assert.equal(cfg1.workerExecutionMode, "delegation");
    assert.deepEqual(cfg1.protectedPaths, [...DEFAULT_PROTECTED_PATHS]);

    assert.equal(cfg2.maxConcurrency, 6);
    assert.equal(cfg2.maxQueuedForMerge, 6);
    assert.deepEqual(cfg2.perMergeVerifyCommands, ["npm test"]);
    assert.deepEqual(cfg2.roleModels, { "troop-worker": { model: "sonnet" } });

    // Mutation isolation
    cfg1.protectedPaths.push("custom/**");
    assert.equal(DEFAULT_PROTECTED_PATHS.includes("custom/**"), false);

    const inputBudget = { soft: 25, hard: 40 };
    const cfgWithBudget = resolveRunConfig({
      scoutToolBudget: inputBudget,
      verifierToolBudget: { hard: 20 },
    });
    assert.deepEqual(cfgWithBudget.scoutToolBudget, { soft: 25, hard: 40 });
    assert.deepEqual(cfgWithBudget.verifierToolBudget, { hard: 20 });
    assert.equal("soft" in cfgWithBudget.verifierToolBudget!, false);
    cfgWithBudget.scoutToolBudget!.soft = 99;
    assert.equal(inputBudget.soft, 25);
  });

  it("validates scoutToolBudget and verifierToolBudget in resolveRunConfig", () => {
    // Null treated as unlimited for backward-compat with persisted JSON
    const nullBudgets = resolveRunConfig({
      scoutToolBudget: null as unknown as undefined,
      verifierToolBudget: null as unknown as undefined,
      maxTotalSpawns: null as unknown as undefined,
      maxBudgetUsd: null as unknown as undefined,
      subagentTimeoutMs: null as unknown as undefined,
    });
    assert.equal(nullBudgets.scoutToolBudget, undefined);
    assert.equal(nullBudgets.verifierToolBudget, undefined);
    assert.equal(nullBudgets.maxTotalSpawns, undefined);
    assert.equal(nullBudgets.maxBudgetUsd, undefined);
    assert.equal(nullBudgets.subagentTimeoutMs, undefined);
    assert.equal("scoutToolBudget" in nullBudgets, false);
    assert.equal("verifierToolBudget" in nullBudgets, false);
    assert.equal("maxTotalSpawns" in nullBudgets, false);
    assert.equal("maxBudgetUsd" in nullBudgets, false);
    assert.equal("subagentTimeoutMs" in nullBudgets, false);

    // Valid maxTotalSpawns, maxBudgetUsd, and subagentTimeoutMs boundaries preserved
    const bounded = resolveRunConfig({
      maxTotalSpawns: 32,
      maxBudgetUsd: 5.5,
      subagentTimeoutMs: MAX_SUBAGENT_TIMEOUT_MS,
    });
    assert.equal(bounded.maxTotalSpawns, 32);
    assert.equal(bounded.maxBudgetUsd, 5.5);
    assert.equal(bounded.subagentTimeoutMs, MAX_SUBAGENT_TIMEOUT_MS);
    assert.equal(resolveRunConfig({ subagentTimeoutMs: 1 }).subagentTimeoutMs, 1);

    // Invalid maxTotalSpawns / maxBudgetUsd / subagentTimeoutMs throw
    for (const badTimeout of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_SUBAGENT_TIMEOUT_MS + 1,
      "60000",
    ]) {
      assert.throws(
        () =>
          resolveRunConfig({
            subagentTimeoutMs: badTimeout as unknown as number,
          }),
        /subagentTimeoutMs/,
      );
    }
    for (const badSpawns of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "32",
    ]) {
      assert.throws(
        () =>
          resolveRunConfig({
            maxTotalSpawns: badSpawns as unknown as number,
          }),
        /maxTotalSpawns/,
      );
    }
    for (const badBudget of [
      0,
      -0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      "5",
    ]) {
      assert.throws(
        () =>
          resolveRunConfig({
            maxBudgetUsd: badBudget as unknown as number,
          }),
        /maxBudgetUsd/,
      );
    }

    // soft == hard and hard == 1 are valid
    const edge = resolveRunConfig({
      scoutToolBudget: { soft: 1, hard: 1 },
      verifierToolBudget: { soft: 20, hard: 20 },
    });
    assert.deepEqual(edge.scoutToolBudget, { soft: 1, hard: 1 });
    assert.deepEqual(edge.verifierToolBudget, { soft: 20, hard: 20 });

    // Invalid inputs throw
    for (const bad of [
      { hard: 0 },
      { hard: -1 },
      { hard: 1.5 },
      { hard: Number.NaN },
      { hard: Number.POSITIVE_INFINITY },
      { soft: 10 },
      { soft: 0, hard: 10 },
      { soft: -1, hard: 10 },
      { soft: 1.5, hard: 10 },
      { soft: 25, hard: 20 },
      { soft: 10, hard: 20, extra: 1 },
      "25/40",
      40,
      [],
    ]) {
      assert.throws(
        () =>
          resolveRunConfig({
            scoutToolBudget: bad as unknown as { soft?: number; hard: number },
          }),
        /scoutToolBudget/,
      );
      assert.throws(
        () =>
          resolveRunConfig({
            verifierToolBudget: bad as unknown as { soft?: number; hard: number },
          }),
        /verifierToolBudget/,
      );
    }
  });

  it("validates IDs, generates valid run IDs, and computes sha256", () => {
    for (const valid of ["t0", "t1", "task_1", "run-2026-abc", "0"]) {
      assert.doesNotThrow(() => assertValidId(valid, "taskId"));
    }
    for (const invalid of ["", "Task1", "-t1", "_t1", "t1/sub", "t1.a", "t 1"]) {
      assert.throws(() => assertValidId(invalid, "taskId"));
    }

    const id1 = generateRunId();
    const id2 = generateRunId();
    assert.match(id1, VALID_ID_REGEX);
    assert.match(id2, VALID_ID_REGEX);
    assert.notEqual(id1, id2);

    assert.equal(
      sha256("hello"),
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("resolves and validates Phase 2 proposal & workerExecutionMode config options", () => {
    const custom = resolveRunConfig({
      proposalPolicy: "auto_admit",
      maxProposedTasksPerRun: 12,
      maxProposalDepth: 0,
      workerExecutionMode: "rpc_detached",
    });
    assert.equal(custom.proposalPolicy, "auto_admit");
    assert.equal(custom.maxProposedTasksPerRun, 12);
    assert.equal(custom.maxProposalDepth, 0);
    assert.equal(custom.workerExecutionMode, "rpc_detached");

    assert.throws(
      () =>
        resolveRunConfig({
          proposalPolicy: "architect_assisted" as unknown as "human_gate",
        }),
      /Invalid proposalPolicy/,
    );
    assert.throws(
      () => resolveRunConfig({ maxProposedTasksPerRun: -1 }),
      /Invalid maxProposedTasksPerRun/,
    );
    assert.throws(
      () => resolveRunConfig({ maxProposedTasksPerRun: 1.5 }),
      /Invalid maxProposedTasksPerRun/,
    );
    assert.throws(
      () => resolveRunConfig({ maxProposalDepth: -2 }),
      /Invalid maxProposalDepth/,
    );
    assert.throws(
      () =>
        resolveRunConfig({
          workerExecutionMode: "subprocess" as unknown as "delegation",
        }),
      /Invalid workerExecutionMode/,
    );
  });
});
