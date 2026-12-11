import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  extractRunMetrics,
  findLatestRunId,
  gradeScenarioRepo,
  materializeScenarioRepo,
  runReferenceSmoke,
} from "./runner.ts";
import { DOGFOOD_SCENARIOS, getScenarioById } from "./scenarios/index.ts";
import type {
  GradeResult,
  ReferenceSmokeResult,
  SwarmRunMetrics,
} from "./types.ts";

export interface CliIO {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

function getRepoPackageRoot(): string {
  const thisFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(thisFile), "..");
}

function shellQuote(value: string): string {
  if (/^[A-Za-z0-9_./:-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function formatHelpText(): string {
  return [
    "pi-troop synthetic dogfood benchmark CLI",
    "",
    "Usage:",
    "  node bench/cli.ts list [--json]",
    "  node bench/cli.ts init <scenarioId> [--dir <path>] [--json]",
    "  node bench/cli.ts grade <scenarioId> --repo <path> [--ref <ref>] [--run-id <runId>] [--json]",
    "  node bench/cli.ts smoke [scenarioId] [--json]",
    "  node bench/cli.ts help",
    "",
  ].join("\n");
}

function formatAvailableScenarioIds(): string {
  return DOGFOOD_SCENARIOS.map((s) => s.id).join(", ");
}

function formatMetricsLines(metrics: SwarmRunMetrics): string[] {
  const outcomes = Object.entries(metrics.attemptsByOutcome)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");

  return [
    `Run Metrics (${metrics.runId}):`,
    `  Status:    ${metrics.status}`,
    `  Tasks:     ${metrics.tasksIntegrated}/${metrics.tasksTotal} integrated (failed=${metrics.tasksFailed}, skipped=${metrics.tasksSkipped})`,
    `  Attempts:  ${metrics.totalAttempts}${outcomes ? ` (${outcomes})` : ""}`,
    `  Stalls:    ${metrics.stallDetections}`,
    `  Budget:    spawns=${metrics.budget.spawnsUsed}, tokens=${metrics.budget.inputTokens}in/${metrics.budget.outputTokens}out, cost=$${metrics.budget.estimatedCostUsd.toFixed(4)}`,
    `  Duration:  ${formatDuration(metrics.durationMs)}`,
  ];
}

function formatGradeReport(
  title: string,
  repoRoot: string,
  grade: GradeResult,
  metrics?: SwarmRunMetrics,
): string {
  const lines: string[] = [
    `Grade: ${grade.passed ? "PASS" : "FAIL"} — ${grade.scenarioId} (${title})`,
    `  Repo:      ${repoRoot}`,
    `  Ref:       ${grade.ref} (${grade.commitSha.slice(0, 12)})`,
    `  Duration:  ${formatDuration(grade.durationMs)}`,
    "",
    "Commands:",
  ];

  for (const cmd of grade.commands) {
    const tag = cmd.exitCode === 0 ? "PASS" : "FAIL";
    lines.push(
      `  [${tag}] ${cmd.command} (exit ${cmd.exitCode}, ${formatDuration(cmd.durationMs)})`,
    );
    if (cmd.exitCode !== 0) {
      const stderrTrim = cmd.stderr.trim();
      const stdoutTrim = cmd.stdout.trim();
      if (stderrTrim) {
        lines.push("    stderr:");
        for (const l of stderrTrim.split("\n").slice(0, 20)) {
          lines.push(`      ${l}`);
        }
      }
      if (stdoutTrim) {
        lines.push("    stdout:");
        for (const l of stdoutTrim.split("\n").slice(0, 20)) {
          lines.push(`      ${l}`);
        }
      }
    }
  }

  if (metrics) {
    lines.push("");
    lines.push(...formatMetricsLines(metrics));
  }

  lines.push("");
  return lines.join("\n");
}

function isSmokeResultPassing(res: ReferenceSmokeResult): boolean {
  return (
    res.baselinePassed &&
    res.preGradeFailed &&
    res.runStatus === "completed" &&
    res.postGrade.passed
  );
}

function formatSmokeTable(results: readonly ReferenceSmokeResult[]): string {
  const headers = [
    "Scenario",
    "Baseline",
    "Pre-Grade",
    "Run",
    "Post-Grade",
    "Tasks",
    "Duration",
  ];
  const rows = results.map((r) => [
    r.scenarioId,
    r.baselinePassed ? "PASS" : "FAIL",
    r.preGradeFailed ? "FAIL (ok)" : "PASS (bad)",
    r.runStatus,
    r.postGrade.passed ? "PASS" : "FAIL",
    `${r.metrics.tasksIntegrated}/${r.metrics.tasksTotal}`,
    formatDuration(r.metrics.durationMs + r.postGrade.durationMs),
  ]);

  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((row) => row[i]!.length)),
  );
  const formatRow = (cols: readonly string[]) =>
    cols.map((c, i) => c.padEnd(widths[i]!)).join("  ");

  const lines: string[] = [
    formatRow(headers),
    widths.map((w) => "-".repeat(w)).join("  "),
    ...rows.map(formatRow),
  ];

  const failures = results.filter((r) => !isSmokeResultPassing(r));
  if (failures.length > 0) {
    lines.push("");
    lines.push("Failures:");
    for (const f of failures) {
      lines.push(
        `  - ${f.scenarioId}: baselinePassed=${f.baselinePassed}, preGradeFailed=${f.preGradeFailed}, runStatus=${f.runStatus}, postGradePassed=${f.postGrade.passed}`,
      );
      for (const cmd of f.postGrade.commands) {
        if (cmd.exitCode !== 0) {
          lines.push(`      [${cmd.exitCode}] ${cmd.command}`);
          const detail = (cmd.stderr.trim() || cmd.stdout.trim())
            .split("\n")
            .slice(0, 12)
            .join("\n      ");
          if (detail) lines.push(`      ${detail}`);
        }
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

function parseFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): {
  positionals: string[];
  values: Map<string, string>;
  booleans: Set<string>;
} {
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < args.length; i++) {
    const token = args[i]!;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
      if (boolFlags.has(flagName)) {
        if (eqIdx >= 0) {
          throw new Error(`Flag ${flagName} does not take a value`);
        }
        booleans.add(flagName);
        continue;
      }
      if (valueFlags.has(flagName)) {
        let value: string;
        if (eqIdx >= 0) {
          value = token.slice(eqIdx + 1);
        } else {
          if (i + 1 >= args.length) {
            throw new Error(`Missing value for flag ${flagName}`);
          }
          value = args[++i]!;
        }
        values.set(flagName, value);
        continue;
      }
      throw new Error(`Unknown flag "${flagName}"`);
    }
    positionals.push(token);
  }

  return { positionals, values, booleans };
}

export async function runCli(
  argv: readonly string[],
  io?: CliIO,
): Promise<number> {
  const writeOut = io?.stdout ?? ((text: string) => process.stdout.write(text));
  const writeErr = io?.stderr ?? ((text: string) => process.stderr.write(text));

  const [subcommand, ...rest] = argv;
  if (!subcommand) {
    writeErr(formatHelpText());
    return 1;
  }

  if (subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    writeOut(formatHelpText());
    return 0;
  }

  try {
    switch (subcommand) {
      case "list": {
        const parsed = parseFlags(rest, new Set(), new Set(["--json"]));
        if (parsed.positionals.length > 0) {
          writeErr(`Unexpected arguments for list: ${parsed.positionals.join(" ")}\n`);
          return 1;
        }
        if (parsed.booleans.has("--json")) {
          const payload = DOGFOOD_SCENARIOS.map((s) => ({
            id: s.id,
            title: s.title,
            description: s.description,
            goal: s.goal,
          }));
          writeOut(`${JSON.stringify(payload, null, 2)}\n`);
          return 0;
        }
        const lines: string[] = [];
        for (const s of DOGFOOD_SCENARIOS) {
          lines.push(`${s.id} — ${s.title}`);
          lines.push(`  ${s.description}`);
        }
        writeOut(`${lines.join("\n")}\n`);
        return 0;
      }

      case "init": {
        const parsed = parseFlags(
          rest,
          new Set(["--dir"]),
          new Set(["--json"]),
        );
        const scenarioId = parsed.positionals[0];
        if (!scenarioId || parsed.positionals.length > 1) {
          writeErr(
            "Usage: node bench/cli.ts init <scenarioId> [--dir <path>] [--json]\n",
          );
          return 1;
        }
        const scenario = getScenarioById(scenarioId);
        if (!scenario) {
          writeErr(
            `Unknown scenario "${scenarioId}". Available scenarios: ${formatAvailableScenarioIds()}\n`,
          );
          return 1;
        }

        const dirArg = parsed.values.get("--dir");
        const { repoRoot, baseCommit } = await materializeScenarioRepo(
          scenario,
          dirArg,
        );

        const piTroopRoot = getRepoPackageRoot();
        const cliPath = path.join(piTroopRoot, "bench", "cli.ts");
        const singleLineGoal = scenario.goal.replace(/\s*\n\s*/g, " ").trim();
        const escapedGoal = singleLineGoal
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"');
        const troopCommand = `/troop run "${escapedGoal}"`;
        const gradeCommand = `node ${shellQuote(cliPath)} grade ${scenario.id} --repo ${shellQuote(repoRoot)} --ref troop/<runId>/integration`;

        if (parsed.booleans.has("--json")) {
          writeOut(
            `${JSON.stringify(
              {
                scenarioId: scenario.id,
                title: scenario.title,
                repoRoot,
                baseCommit,
                goal: scenario.goal,
                troopCommand,
                gradeCommand,
              },
              null,
              2,
            )}\n`,
          );
          return 0;
        }

        const lines = [
          `Initialized scenario "${scenario.id}" (${scenario.title})`,
          `  Repo:        ${repoRoot}`,
          `  Base commit: ${baseCommit}`,
          "",
          "Live Pi dogfooding instructions:",
          `  1. cd ${shellQuote(repoRoot)}`,
          `  2. pi -e ${shellQuote(piTroopRoot)}`,
          `  3. ${troopCommand}`,
          "  4. Grade the integration branch (or omit --ref after /troop apply):",
          `     ${gradeCommand}`,
          "",
        ];
        writeOut(lines.join("\n"));
        return 0;
      }

      case "grade": {
        const parsed = parseFlags(
          rest,
          new Set(["--repo", "--ref", "--run-id"]),
          new Set(["--json"]),
        );
        const scenarioId = parsed.positionals[0];
        if (!scenarioId || parsed.positionals.length > 1) {
          writeErr(
            "Usage: node bench/cli.ts grade <scenarioId> --repo <path> [--ref <ref>] [--run-id <runId>] [--json]\n",
          );
          return 1;
        }
        const scenario = getScenarioById(scenarioId);
        if (!scenario) {
          writeErr(
            `Unknown scenario "${scenarioId}". Available scenarios: ${formatAvailableScenarioIds()}\n`,
          );
          return 1;
        }

        const repoArg = parsed.values.get("--repo");
        if (!repoArg) {
          writeErr("Missing required --repo <path> option\n");
          return 1;
        }
        const repoRoot = path.resolve(repoArg);
        if (!existsSync(repoRoot)) {
          writeErr(`Repository path does not exist: ${repoRoot}\n`);
          return 1;
        }

        const explicitRunId = parsed.values.get("--run-id");
        const detectedRunId = explicitRunId ?? findLatestRunId(repoRoot);
        let metrics: SwarmRunMetrics | undefined;
        if (explicitRunId !== undefined) {
          metrics = extractRunMetrics(repoRoot, explicitRunId);
        } else if (detectedRunId !== undefined) {
          try {
            metrics = extractRunMetrics(repoRoot, detectedRunId);
          } catch {
            metrics = undefined;
          }
        }

        const ref = parsed.values.get("--ref") ?? "HEAD";
        const grade = await gradeScenarioRepo(scenario, repoRoot, ref);

        if (parsed.booleans.has("--json")) {
          const payload = metrics ? { ...grade, metrics } : { ...grade };
          writeOut(`${JSON.stringify(payload, null, 2)}\n`);
        } else {
          writeOut(formatGradeReport(scenario.title, repoRoot, grade, metrics));
        }

        return grade.passed ? 0 : 1;
      }

      case "smoke": {
        const parsed = parseFlags(rest, new Set(), new Set(["--json"]));
        if (parsed.positionals.length > 1) {
          writeErr("Usage: node bench/cli.ts smoke [scenarioId] [--json]\n");
          return 1;
        }

        let scenarios = [...DOGFOOD_SCENARIOS];
        const scenarioId = parsed.positionals[0];
        if (scenarioId !== undefined) {
          const found = getScenarioById(scenarioId);
          if (!found) {
            writeErr(
              `Unknown scenario "${scenarioId}". Available scenarios: ${formatAvailableScenarioIds()}\n`,
            );
            return 1;
          }
          scenarios = [found];
        }

        const results: ReferenceSmokeResult[] = [];
        for (const scenario of scenarios) {
          results.push(await runReferenceSmoke(scenario));
        }

        const allPassed = results.every(isSmokeResultPassing);
        if (parsed.booleans.has("--json")) {
          writeOut(
            `${JSON.stringify({ passed: allPassed, results }, null, 2)}\n`,
          );
        } else {
          writeOut(formatSmokeTable(results));
        }

        return allPassed ? 0 : 1;
      }

      default:
        writeErr(
          `Unknown subcommand "${subcommand}".\n\n${formatHelpText()}`,
        );
        return 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(`Error: ${msg}\n`);
    return 1;
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return (
      realpathSync(path.resolve(entry)) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return pathToFileURL(path.resolve(entry)).href === import.meta.url;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 1;
    },
  );
}
