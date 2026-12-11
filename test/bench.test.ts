import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DOGFOOD_SCENARIOS,
  breakingRefactorScenario,
  getScenarioById,
  gradeScenarioRepo,
  materializeScenarioRepo,
  runCli,
  runReferenceSmoke,
  upstreamTrapScenario,
  waveFanoutScenario,
  type GradeResult,
} from "../bench/index.ts";
import { VALID_ID_REGEX } from "../src/config.ts";
import { isPathOwned } from "../src/paths.ts";
import { validateScoutDraft } from "../src/prompts.ts";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function trackTempDir(dir: string): string {
  tempDirs.push(dir);
  return dir;
}

function makeTempDir(prefix: string): string {
  return trackTempDir(mkdtempSync(path.join(tmpdir(), prefix)));
}

function buildCleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_OBJECT_DIRECTORY;
  delete env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  delete env.GIT_PREFIX;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_TEST_WORKER_ID;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

async function gitOutput(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    encoding: "utf8",
    env: buildCleanEnv(),
  });
  return stdout;
}

async function captureCli(
  argv: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const exitCode = await runCli(argv, {
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { exitCode, stdout, stderr };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("dogfood benchmark scenario registry and schema validation", () => {
  const expectedIds = ["wave-fanout", "breaking-refactor", "upstream-trap"];

  it("exports all 3 scenarios with unique valid IDs and lookup support", () => {
    assert.equal(DOGFOOD_SCENARIOS.length, 3);
    assert.deepEqual(
      DOGFOOD_SCENARIOS.map((s) => s.id),
      expectedIds,
    );

    const seen = new Set<string>();
    for (const scenario of DOGFOOD_SCENARIOS) {
      assert.match(scenario.id, VALID_ID_REGEX);
      assert.equal(seen.has(scenario.id), false, `duplicate scenario id: ${scenario.id}`);
      seen.add(scenario.id);
      assert.ok(scenario.title.trim().length > 0);
      assert.ok(scenario.description.trim().length > 0);
      assert.ok(scenario.goal.trim().length > 0);
      assert.ok(Object.keys(scenario.files).length > 0);
      assert.ok(Object.keys(scenario.acceptanceTests).length > 0);
      assert.ok(scenario.gradeCommands.length > 0);
      assert.strictEqual(getScenarioById(scenario.id), scenario);
    }

    assert.strictEqual(getScenarioById("wave-fanout"), waveFanoutScenario);
    assert.strictEqual(getScenarioById("breaking-refactor"), breakingRefactorScenario);
    assert.strictEqual(getScenarioById("upstream-trap"), upstreamTrapScenario);
    assert.equal(getScenarioById("does-not-exist"), undefined);
  });

  for (const scenario of DOGFOOD_SCENARIOS) {
    it(`validates reference draft and strict step ownedPaths for "${scenario.id}"`, () => {
      const validation = validateScoutDraft(scenario.reference.draft);
      assert.equal(
        validation.ok,
        true,
        `validateScoutDraft failed for ${scenario.id}: ${
          validation.ok ? "" : validation.errors.join("; ")
        }`,
      );

      const tasksById = new Map(
        scenario.reference.draft.tasks.map((task) => [task.id, task]),
      );
      const seenStepTaskIds = new Set<string>();

      for (const step of scenario.reference.steps) {
        assert.equal(
          seenStepTaskIds.has(step.taskId),
          false,
          `duplicate reference step for task "${step.taskId}" in "${scenario.id}"`,
        );
        seenStepTaskIds.add(step.taskId);

        const task = tasksById.get(step.taskId);
        assert.ok(
          task,
          `reference step references unknown task "${step.taskId}" in "${scenario.id}"`,
        );

        const touchedPaths = [
          ...Object.keys(step.files),
          ...(step.deleteFiles ?? []),
        ];
        assert.ok(
          touchedPaths.length > 0,
          `reference step for "${step.taskId}" in "${scenario.id}" touches no files`,
        );

        for (const filePath of touchedPaths) {
          assert.equal(
            isPathOwned(filePath, task.ownedPaths),
            true,
            `file "${filePath}" in step "${step.taskId}" (${scenario.id}) is outside ownedPaths [${task.ownedPaths.join(", ")}]`,
          );
        }
      }

      assert.equal(
        seenStepTaskIds.size,
        tasksById.size,
        `every task in "${scenario.id}" must have a matching reference step`,
      );

      for (const acceptPath of Object.keys(scenario.acceptanceTests)) {
        assert.ok(
          acceptPath.startsWith("__grade__/"),
          `acceptance test "${acceptPath}" in "${scenario.id}" must live under __grade__/`,
        );
        assert.equal(
          acceptPath in scenario.files,
          false,
          `acceptance test "${acceptPath}" must not exist in baseline files for "${scenario.id}"`,
        );
      }
    });
  }
});

describe("baseline repo materialization vs hidden acceptance grading", () => {
  for (const scenario of DOGFOOD_SCENARIOS) {
    it(`materializes clean passing baseline and failing hidden grade without polluting repoRoot for "${scenario.id}"`, async () => {
      const { repoRoot, baseCommit } = await materializeScenarioRepo(scenario);
      trackTempDir(repoRoot);

      assert.match(baseCommit, /^[0-9a-f]{40}$/);
      assert.equal((await gitOutput(repoRoot, ["status", "--porcelain"])).trim(), "");
      assert.equal(existsSync(path.join(repoRoot, "__grade__")), false);

      const baselineExec = await execFileAsync(
        "sh",
        ["-c", "node --test test/*.test.ts"],
        {
          cwd: repoRoot,
          encoding: "utf8",
          env: buildCleanEnv(),
        },
      );
      assert.ok(
        baselineExec.stdout.length > 0 || baselineExec.stderr.length === 0,
        `expected baseline tests to run cleanly for "${scenario.id}"`,
      );

      const grade = await gradeScenarioRepo(scenario, repoRoot, baseCommit);
      assert.equal(grade.scenarioId, scenario.id);
      assert.equal(grade.ref, baseCommit);
      assert.equal(grade.commitSha, baseCommit);
      assert.equal(
        grade.passed,
        false,
        `hidden acceptance grading unexpectedly passed on untouched baseline for "${scenario.id}"`,
      );
      assert.ok(grade.durationMs >= 0);
      assert.equal(grade.commands.length, scenario.gradeCommands.length);
      assert.ok(
        grade.commands.some((cmd) => cmd.exitCode !== 0),
        `expected at least one failing grade command on baseline for "${scenario.id}"`,
      );

      assert.equal(
        (await gitOutput(repoRoot, ["status", "--porcelain"])).trim(),
        "",
        `gradeScenarioRepo dirtied repoRoot for "${scenario.id}"`,
      );
      assert.equal(
        existsSync(path.join(repoRoot, "__grade__")),
        false,
        `gradeScenarioRepo leaked __grade__ into repoRoot for "${scenario.id}"`,
      );
    });
  }

  it("refuses to overwrite a non-empty target directory", async () => {
    const dir = makeTempDir("pi-troop-bench-nonempty-");
    writeFileSync(path.join(dir, "existing.txt"), "keep", "utf8");

    await assert.rejects(
      () => materializeScenarioRepo(waveFanoutScenario, dir),
      /not empty/i,
    );
  });
});

describe("end-to-end deterministic reference smoke", () => {
  for (const scenario of DOGFOOD_SCENARIOS) {
    it(`completes full TroopController swarm run and passes hidden grading for "${scenario.id}"`, async () => {
      const result = await runReferenceSmoke(scenario);
      const expectedTaskCount = scenario.reference.draft.tasks.length;

      assert.equal(result.scenarioId, scenario.id);
      assert.equal(result.baselinePassed, true);
      assert.equal(result.preGradeFailed, true);
      assert.equal(result.runStatus, "completed");

      assert.equal(result.postGrade.scenarioId, scenario.id);
      assert.equal(result.postGrade.ref, `troop/${result.metrics.runId}/integration`);
      assert.match(result.postGrade.commitSha, /^[0-9a-f]{40}$/);
      assert.equal(
        result.postGrade.passed,
        true,
        `post-run grading failed for "${scenario.id}": ${JSON.stringify(result.postGrade.commands)}`,
      );
      assert.ok(result.postGrade.commands.length > 0);
      for (const cmd of result.postGrade.commands) {
        assert.equal(
          cmd.exitCode,
          0,
          `command "${cmd.command}" failed with exit ${cmd.exitCode}: ${cmd.stderr || cmd.stdout}`,
        );
      }

      assert.equal(result.metrics.status, "completed");
      assert.equal(result.metrics.tasksTotal, expectedTaskCount);
      assert.equal(result.metrics.tasksIntegrated, result.metrics.tasksTotal);
      assert.equal(result.metrics.tasksFailed, 0);
      assert.equal(result.metrics.tasksSkipped, 0);
      assert.equal(
        result.metrics.attemptsByOutcome.integrated,
        result.metrics.tasksTotal,
      );
      assert.ok(result.metrics.totalAttempts >= result.metrics.tasksTotal);
      assert.ok(result.metrics.durationMs >= 0);
      assert.ok(result.metrics.budget.spawnsUsed > 0);
    });
  }
});

describe("benchmark CLI smoke (runCli)", () => {
  it("lists all 3 scenario IDs in text and JSON formats", async () => {
    const textRes = await captureCli(["list"]);
    assert.equal(textRes.exitCode, 0);
    assert.equal(textRes.stderr, "");
    for (const scenario of DOGFOOD_SCENARIOS) {
      assert.ok(
        textRes.stdout.includes(scenario.id),
        `expected list output to include "${scenario.id}"`,
      );
    }

    const jsonRes = await captureCli(["list", "--json"]);
    assert.equal(jsonRes.exitCode, 0);
    assert.equal(jsonRes.stderr, "");
    const parsed = JSON.parse(jsonRes.stdout) as Array<{ id: string }>;
    assert.deepEqual(
      parsed.map((item) => item.id),
      DOGFOOD_SCENARIOS.map((s) => s.id),
    );
  });

  it("initializes wave-fanout into --dir and grades baseline with --json exit 1", async () => {
    const parent = makeTempDir("pi-troop-bench-cli-");
    const targetDir = path.join(parent, "wave-fanout-repo");

    const initRes = await captureCli(["init", "wave-fanout", "--dir", targetDir]);
    assert.equal(initRes.exitCode, 0, initRes.stderr);
    assert.equal(initRes.stderr, "");
    assert.ok(initRes.stdout.includes(targetDir));
    assert.ok(initRes.stdout.includes("/troop run"));
    assert.ok(existsSync(path.join(targetDir, ".git")));

    const headSha = (await gitOutput(targetDir, ["rev-parse", "HEAD"])).trim();
    assert.match(headSha, /^[0-9a-f]{40}$/);
    assert.equal((await gitOutput(targetDir, ["status", "--porcelain"])).trim(), "");

    const gradeRes = await captureCli([
      "grade",
      "wave-fanout",
      "--repo",
      targetDir,
      "--json",
    ]);
    assert.equal(gradeRes.exitCode, 1);
    assert.equal(gradeRes.stderr, "");

    const payload = JSON.parse(gradeRes.stdout) as GradeResult;
    assert.equal(payload.scenarioId, "wave-fanout");
    assert.equal(payload.ref, "HEAD");
    assert.equal(payload.commitSha, headSha);
    assert.equal(payload.passed, false);
    assert.ok(Array.isArray(payload.commands));
    assert.ok(payload.commands.some((cmd) => cmd.exitCode !== 0));

    assert.equal((await gitOutput(targetDir, ["status", "--porcelain"])).trim(), "");
    assert.equal(existsSync(path.join(targetDir, "__grade__")), false);
  });

  it("returns non-zero exit code with clear error message for unknown scenario IDs", async () => {
    const dummyDir = makeTempDir("pi-troop-bench-unknown-");

    const cases: Array<{ label: string; argv: string[] }> = [
      { label: "init", argv: ["init", "unknown-scenario"] },
      { label: "grade", argv: ["grade", "unknown-scenario", "--repo", dummyDir] },
      { label: "smoke", argv: ["smoke", "unknown-scenario"] },
    ];

    for (const { label, argv } of cases) {
      const res = await captureCli(argv);
      assert.notEqual(res.exitCode, 0, `${label} should fail for unknown scenario`);
      assert.match(res.stderr, /unknown scenario/i);
      assert.ok(res.stderr.includes("unknown-scenario"));
      assert.ok(res.stderr.includes("wave-fanout"));
    }
  });
});
