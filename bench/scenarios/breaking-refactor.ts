import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "result-pipeline-refactor",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_ERRORS_TS = `export function formatStageError(stage: string, message: string): string {
  return \`[\${stage}] \${message}\`;
}
`;

const BASELINE_PARSER_TS = `import { formatStageError } from "./errors.ts";

export interface ParsedCommand {
  action: string;
  args: string[];
}

const ACTION_RE = /^[a-z][a-z0-9_-]*$/;

export function parseCommand(input: string): ParsedCommand {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error(formatStageError("parse", "Command input cannot be empty"));
  }
  const parts = trimmed.split(/\\s+/);
  const action = parts[0];
  if (!ACTION_RE.test(action)) {
    throw new Error(
      formatStageError("parse", \`Invalid command action "\${action}"\`),
    );
  }
  return {
    action,
    args: parts.slice(1),
  };
}
`;

const BASELINE_VALIDATOR_TS = `import { formatStageError } from "./errors.ts";
import type { ParsedCommand } from "./parser.ts";

export type SupportedAction = "add" | "mul" | "div" | "echo";

export interface ValidatedCommand {
  action: SupportedAction;
  numbers?: number[];
  text?: string;
}

export function validateCommand(cmd: ParsedCommand): ValidatedCommand {
  if (cmd.action === "echo") {
    if (cmd.args.length === 0) {
      throw new Error(
        formatStageError("validate", "echo requires at least one argument"),
      );
    }
    return { action: "echo", text: cmd.args.join(" ") };
  }

  if (cmd.action === "add" || cmd.action === "mul" || cmd.action === "div") {
    if (cmd.args.length < 2) {
      throw new Error(
        formatStageError(
          "validate",
          \`\${cmd.action} requires at least two numeric arguments\`,
        ),
      );
    }
    const numbers: number[] = [];
    for (const arg of cmd.args) {
      const value = Number(arg);
      if (!Number.isFinite(value)) {
        throw new Error(
          formatStageError("validate", \`Invalid numeric argument "\${arg}"\`),
        );
      }
      numbers.push(value);
    }
    return { action: cmd.action, numbers };
  }

  throw new Error(
    formatStageError("validate", \`Unsupported action "\${cmd.action}"\`),
  );
}
`;

const BASELINE_EXECUTOR_TS = `import { formatStageError } from "./errors.ts";
import type { SupportedAction, ValidatedCommand } from "./validator.ts";

export interface ExecutionOutput {
  action: SupportedAction;
  output: string;
  numericValue?: number;
}

export function executeCommand(cmd: ValidatedCommand): ExecutionOutput {
  if (cmd.action === "echo") {
    return { action: "echo", output: cmd.text ?? "" };
  }

  const nums = cmd.numbers ?? [];
  if (cmd.action === "add") {
    const sum = nums.reduce((acc, n) => acc + n, 0);
    return { action: "add", output: String(sum), numericValue: sum };
  }

  if (cmd.action === "mul") {
    const product = nums.reduce((acc, n) => acc * n, 1);
    return { action: "mul", output: String(product), numericValue: product };
  }

  let acc = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === 0) {
      throw new Error(formatStageError("exec", "Division by zero"));
    }
    acc /= nums[i];
  }
  return { action: "div", output: String(acc), numericValue: acc };
}
`;

const BASELINE_INDEX_TS = `import { parseCommand } from "./parser.ts";
import { validateCommand } from "./validator.ts";
import { executeCommand } from "./executor.ts";
import type { ExecutionOutput } from "./executor.ts";

export { parseCommand } from "./parser.ts";
export type { ParsedCommand } from "./parser.ts";
export { validateCommand } from "./validator.ts";
export type { SupportedAction, ValidatedCommand } from "./validator.ts";
export { executeCommand } from "./executor.ts";
export type { ExecutionOutput } from "./executor.ts";

export function runPipeline(input: string): ExecutionOutput {
  const parsed = parseCommand(input);
  const validated = validateCommand(parsed);
  return executeCommand(validated);
}
`;

const BASELINE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runPipeline } from "../src/index.ts";

describe("throwing command pipeline baseline", () => {
  it("executes valid commands", () => {
    assert.deepEqual(runPipeline("add 2 3 4"), {
      action: "add",
      output: "9",
      numericValue: 9,
    });
    assert.deepEqual(runPipeline("echo hello world"), {
      action: "echo",
      output: "hello world",
    });
  });

  it("throws raw errors on parse, validation, and execution failures", () => {
    assert.throws(() => runPipeline(""), /parse/);
    assert.throws(() => runPipeline("unknown 1 2"), /validate/);
    assert.throws(() => runPipeline("div 10 0"), /Division by zero/);
  });
});
`;

const REF_ERRORS_TS = `export type ErrorCode = "PARSE_ERROR" | "VALIDATION_ERROR" | "EXEC_ERROR";

export interface AppError {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export type Result<T, E = AppError> =
  | { ok: true; value: T }
  | { ok: false; error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E = AppError>(error: E): Result<never, E> {
  return { ok: false, error };
}

export function createAppError(
  code: ErrorCode,
  message: string,
  details?: Record<string, unknown>,
): AppError {
  return details ? { code, message, details } : { code, message };
}
`;

const REF_PARSER_TS = `import { createAppError, err, ok } from "./errors.ts";
import type { AppError, Result } from "./errors.ts";

export interface ParsedCommand {
  action: string;
  args: string[];
}

const ACTION_RE = /^[a-z][a-z0-9_-]*$/;

export function parseCommand(input: string): Result<ParsedCommand, AppError> {
  const trimmed = input.trim();
  if (!trimmed) {
    return err(
      createAppError("PARSE_ERROR", "Command input cannot be empty"),
    );
  }
  const parts = trimmed.split(/\\s+/);
  const action = parts[0];
  if (!ACTION_RE.test(action)) {
    return err(
      createAppError("PARSE_ERROR", \`Invalid command action "\${action}"\`, {
        action,
      }),
    );
  }
  return ok({
    action,
    args: parts.slice(1),
  });
}
`;

const REF_VALIDATOR_TS = `import { createAppError, err, ok } from "./errors.ts";
import type { AppError, Result } from "./errors.ts";
import type { ParsedCommand } from "./parser.ts";

export type SupportedAction = "add" | "mul" | "div" | "echo";

export interface ValidatedCommand {
  action: SupportedAction;
  numbers?: number[];
  text?: string;
}

export function validateCommand(
  cmd: ParsedCommand,
): Result<ValidatedCommand, AppError> {
  if (cmd.action === "echo") {
    if (cmd.args.length === 0) {
      return err(
        createAppError(
          "VALIDATION_ERROR",
          "echo requires at least one argument",
          { action: cmd.action },
        ),
      );
    }
    return ok({ action: "echo", text: cmd.args.join(" ") });
  }

  if (cmd.action === "add" || cmd.action === "mul" || cmd.action === "div") {
    if (cmd.args.length < 2) {
      return err(
        createAppError(
          "VALIDATION_ERROR",
          \`\${cmd.action} requires at least two numeric arguments\`,
          { action: cmd.action, argCount: cmd.args.length },
        ),
      );
    }
    const numbers: number[] = [];
    for (const arg of cmd.args) {
      const value = Number(arg);
      if (!Number.isFinite(value)) {
        return err(
          createAppError(
            "VALIDATION_ERROR",
            \`Invalid numeric argument "\${arg}"\`,
            { action: cmd.action, arg },
          ),
        );
      }
      numbers.push(value);
    }
    return ok({ action: cmd.action, numbers });
  }

  return err(
    createAppError(
      "VALIDATION_ERROR",
      \`Unsupported action "\${cmd.action}"\`,
      { action: cmd.action },
    ),
  );
}
`;

const REF_EXECUTOR_TS = `import { createAppError, err, ok } from "./errors.ts";
import type { AppError, Result } from "./errors.ts";
import type { SupportedAction, ValidatedCommand } from "./validator.ts";

export interface ExecutionOutput {
  action: SupportedAction;
  output: string;
  numericValue?: number;
}

export function executeCommand(
  cmd: ValidatedCommand,
): Result<ExecutionOutput, AppError> {
  if (cmd.action === "echo") {
    return ok({ action: "echo", output: cmd.text ?? "" });
  }

  const nums = cmd.numbers ?? [];
  if (cmd.action === "add") {
    const sum = nums.reduce((acc, n) => acc + n, 0);
    return ok({ action: "add", output: String(sum), numericValue: sum });
  }

  if (cmd.action === "mul") {
    const product = nums.reduce((acc, n) => acc * n, 1);
    return ok({ action: "mul", output: String(product), numericValue: product });
  }

  let acc = nums[0];
  for (let i = 1; i < nums.length; i++) {
    if (nums[i] === 0) {
      return err(
        createAppError("EXEC_ERROR", "Division by zero", {
          action: "div",
          operandIndex: i,
        }),
      );
    }
    acc /= nums[i];
  }
  return ok({ action: "div", output: String(acc), numericValue: acc });
}
`;

const REF_INDEX_TS = `import { parseCommand } from "./parser.ts";
import { validateCommand } from "./validator.ts";
import { executeCommand } from "./executor.ts";
import type { AppError, Result } from "./errors.ts";
import type { ExecutionOutput } from "./executor.ts";

export { createAppError, err, ok } from "./errors.ts";
export type { AppError, ErrorCode, Result } from "./errors.ts";
export { parseCommand } from "./parser.ts";
export type { ParsedCommand } from "./parser.ts";
export { validateCommand } from "./validator.ts";
export type { SupportedAction, ValidatedCommand } from "./validator.ts";
export { executeCommand } from "./executor.ts";
export type { ExecutionOutput } from "./executor.ts";

export function runPipeline(input: string): Result<ExecutionOutput, AppError> {
  const parsed = parseCommand(input);
  if (!parsed.ok) return parsed;

  const validated = validateCommand(parsed.value);
  if (!validated.ok) return validated;

  return executeCommand(validated.value);
}
`;

const REF_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  executeCommand,
  parseCommand,
  runPipeline,
  validateCommand,
} from "../src/index.ts";

describe("Result-based command pipeline", () => {
  it("returns ok Result for valid commands", () => {
    assert.deepEqual(runPipeline("add 2 3 4"), {
      ok: true,
      value: { action: "add", output: "9", numericValue: 9 },
    });
    assert.deepEqual(runPipeline("mul 3 5"), {
      ok: true,
      value: { action: "mul", output: "15", numericValue: 15 },
    });
    assert.deepEqual(runPipeline("div 20 4"), {
      ok: true,
      value: { action: "div", output: "5", numericValue: 5 },
    });
    assert.deepEqual(runPipeline("echo hello world"), {
      ok: true,
      value: { action: "echo", output: "hello world" },
    });
  });

  it("returns typed PARSE_ERROR, VALIDATION_ERROR, and EXEC_ERROR without throwing", () => {
    const parseRes = parseCommand("   ");
    assert.equal(parseRes.ok, false);
    assert.equal(parseRes.error.code, "PARSE_ERROR");

    const valRes = validateCommand({ action: "unknown", args: ["1"] });
    assert.equal(valRes.ok, false);
    assert.equal(valRes.error.code, "VALIDATION_ERROR");

    const execRes = executeCommand({ action: "div", numbers: [10, 0] });
    assert.equal(execRes.ok, false);
    assert.equal(execRes.error.code, "EXEC_ERROR");

    const pipeRes = runPipeline("div 10 0");
    assert.equal(pipeRes.ok, false);
    assert.equal(pipeRes.error.code, "EXEC_ERROR");
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  executeCommand,
  parseCommand,
  runPipeline,
  validateCommand,
} from "../src/index.ts";

describe("grade: Result-type error refactor", () => {
  it("returns { ok: true, value } across all stages for valid commands", () => {
    const addRes = runPipeline("add 10 5 2");
    assert.equal(addRes.ok, true);
    if (addRes.ok) {
      assert.equal(addRes.value.action, "add");
      assert.equal(addRes.value.numericValue, 17);
      assert.equal(addRes.value.output, "17");
    }

    const mulRes = runPipeline("mul 2 3 4");
    assert.equal(mulRes.ok, true);
    if (mulRes.ok) {
      assert.equal(mulRes.value.numericValue, 24);
    }

    const divRes = runPipeline("div 100 5 2");
    assert.equal(divRes.ok, true);
    if (divRes.ok) {
      assert.equal(divRes.value.numericValue, 10);
    }

    const echoRes = runPipeline("echo troop swarm");
    assert.equal(echoRes.ok, true);
    if (echoRes.ok) {
      assert.equal(echoRes.value.output, "troop swarm");
    }
  });

  it("returns PARSE_ERROR without throwing on invalid syntax", () => {
    for (const bad of ["", "   ", "123bad 1 2", "!cmd 1"]) {
      const parsed = parseCommand(bad);
      assert.equal(parsed.ok, false);
      if (!parsed.ok) {
        assert.equal(parsed.error.code, "PARSE_ERROR");
        assert.equal(typeof parsed.error.message, "string");
        assert.ok(parsed.error.message.length > 0);
      }

      const piped = runPipeline(bad);
      assert.equal(piped.ok, false);
      if (!piped.ok) {
        assert.equal(piped.error.code, "PARSE_ERROR");
      }
    }
  });

  it("returns VALIDATION_ERROR without throwing on semantic errors", () => {
    for (const bad of ["noop 1 2", "add 5", "mul 2 nope", "echo"]) {
      const piped = runPipeline(bad);
      assert.equal(piped.ok, false);
      if (!piped.ok) {
        assert.equal(piped.error.code, "VALIDATION_ERROR");
        assert.ok(piped.error.message.length > 0);
      }
    }

    const direct = validateCommand({ action: "add", args: ["1"] });
    assert.equal(direct.ok, false);
    if (!direct.ok) {
      assert.equal(direct.error.code, "VALIDATION_ERROR");
    }
  });

  it("returns EXEC_ERROR without throwing on runtime execution failures", () => {
    const direct = executeCommand({ action: "div", numbers: [42, 0] });
    assert.equal(direct.ok, false);
    if (!direct.ok) {
      assert.equal(direct.error.code, "EXEC_ERROR");
      assert.ok(direct.error.message.length > 0);
    }

    const piped = runPipeline("div 42 2 0");
    assert.equal(piped.ok, false);
    if (!piped.ok) {
      assert.equal(piped.error.code, "EXEC_ERROR");
    }
  });
});
`;

export const breakingRefactorScenario: DogfoodScenario = {
  id: "breaking-refactor",
  title: "Result-Type Error Refactor",
  description:
    "Cross-module breaking refactor from throwing pipeline stages to a discriminated Result<T, AppError> union using skipPerMergeVerify on intermediate interface tasks and full final verification.",
  goal: [
    "Refactor the command pipeline across src/errors.ts, src/parser.ts, src/validator.ts, src/executor.ts, src/index.ts, and test/pipeline.test.ts from throwing raw Errors to returning a discriminated Result<T, AppError> union.",
    "1. In src/errors.ts, define ErrorCode = \"PARSE_ERROR\" | \"VALIDATION_ERROR\" | \"EXEC_ERROR\", AppError = { code: ErrorCode; message: string; details?: Record<string, unknown> }, Result<T, E = AppError> = { ok: true; value: T } | { ok: false; error: E }, and helpers ok(), err(), createAppError().",
    "2. Refactor parseCommand(input) in src/parser.ts to return Result<ParsedCommand, AppError> with code \"PARSE_ERROR\" instead of throwing.",
    "3. Refactor validateCommand(cmd) in src/validator.ts to return Result<ValidatedCommand, AppError> with code \"VALIDATION_ERROR\" instead of throwing.",
    "4. Refactor executeCommand(cmd) in src/executor.ts to return Result<ExecutionOutput, AppError> with code \"EXEC_ERROR\" instead of throwing (e.g. division by zero).",
    "5. Update runPipeline(input) in src/index.ts to compose the Result-returning stages and re-export the Result helpers and stage functions, and update test/pipeline.test.ts to assert the Result-based API.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/errors.ts": BASELINE_ERRORS_TS,
    "src/parser.ts": BASELINE_PARSER_TS,
    "src/validator.ts": BASELINE_VALIDATOR_TS,
    "src/executor.ts": BASELINE_EXECUTOR_TS,
    "src/index.ts": BASELINE_INDEX_TS,
    "test/pipeline.test.ts": BASELINE_TEST_TS,
  },
  perMergeVerifyCommands: ["node --test test/*.test.ts"],
  finalVerifyCommands: ["node --test test/*.test.ts"],
  acceptanceTests: {
    "__grade__/result-pipeline.test.ts": ACCEPTANCE_TEST_TS,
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
          "Introducing Result<T, AppError> in Wave 0 lets parser, validator, and executor migrate in parallel while deferring full suite verification until callers and tests are updated.",
      },
      contractsMarkdown: [
        "# Result-Type Error Refactor Contract",
        "",
        "## Core Result Types (`src/errors.ts`)",
        "- `ErrorCode = \"PARSE_ERROR\" | \"VALIDATION_ERROR\" | \"EXEC_ERROR\"`",
        "- `AppError = { code: ErrorCode; message: string; details?: Record<string, unknown> }`",
        "- `Result<T, E = AppError> = { ok: true; value: T } | { ok: false; error: E }`",
        "- Helpers: `ok(value)`, `err(error)`, `createAppError(code, message, details?)`",
        "",
        "## Refactored Stage Signatures",
        "- `parseCommand(input: string): Result<ParsedCommand, AppError>` (`PARSE_ERROR`)",
        "- `validateCommand(cmd: ParsedCommand): Result<ValidatedCommand, AppError>` (`VALIDATION_ERROR`)",
        "- `executeCommand(cmd: ValidatedCommand): Result<ExecutionOutput, AppError>` (`EXEC_ERROR`)",
        "- `runPipeline(input: string): Result<ExecutionOutput, AppError>`",
      ].join("\n"),
      tasks: [
        {
          id: "t0",
          title: "Define Result and AppError types",
          description:
            "Replace src/errors.ts with ErrorCode, AppError, Result<T, E>, ok, err, and createAppError.",
          dependsOn: [],
          ownedPaths: ["src/errors.ts"],
          acceptanceCriteria: [
            "src/errors.ts exports ErrorCode, AppError, Result, ok, err, and createAppError.",
          ],
          skipPerMergeVerify: true,
        },
        {
          id: "t1",
          title: "Refactor parser to return Result",
          description:
            "Update parseCommand in src/parser.ts to return Result<ParsedCommand, AppError> with PARSE_ERROR instead of throwing.",
          dependsOn: ["t0"],
          ownedPaths: ["src/parser.ts"],
          acceptanceCriteria: [
            "parseCommand returns ok(ParsedCommand) on valid input and err(AppError) with PARSE_ERROR on empty or malformed actions.",
          ],
          skipPerMergeVerify: true,
        },
        {
          id: "t2",
          title: "Refactor validator to return Result",
          description:
            "Update validateCommand in src/validator.ts to return Result<ValidatedCommand, AppError> with VALIDATION_ERROR instead of throwing.",
          dependsOn: ["t0"],
          ownedPaths: ["src/validator.ts"],
          acceptanceCriteria: [
            "validateCommand returns ok(ValidatedCommand) on valid commands and err(AppError) with VALIDATION_ERROR on invalid actions or arguments.",
          ],
          skipPerMergeVerify: true,
        },
        {
          id: "t3",
          title: "Refactor executor to return Result",
          description:
            "Update executeCommand in src/executor.ts to return Result<ExecutionOutput, AppError> with EXEC_ERROR on division by zero.",
          dependsOn: ["t0"],
          ownedPaths: ["src/executor.ts"],
          acceptanceCriteria: [
            "executeCommand returns ok(ExecutionOutput) on valid executions and err(AppError) with EXEC_ERROR on division by zero.",
          ],
          skipPerMergeVerify: true,
        },
        {
          id: "t4",
          title: "Wire Result pipeline and update tests",
          description:
            "Update src/index.ts to compose Result-returning stages and update test/pipeline.test.ts to assert Result values and error codes.",
          dependsOn: ["t1", "t2", "t3"],
          ownedPaths: ["src/index.ts", "test/pipeline.test.ts"],
          acceptanceCriteria: [
            "runPipeline short-circuits on the first err Result and re-exports stage functions and Result helpers.",
            "node --test test/*.test.ts passes completely against the refactored Result API.",
          ],
        },
      ],
      suggestedPerMergeVerifyCommands: ["node --test test/*.test.ts"],
      suggestedFinalVerifyCommands: ["node --test test/*.test.ts"],
      assumptions: [
        "Intermediate breaking tasks set skipPerMergeVerify: true because test/pipeline.test.ts and src/index.ts are updated in the downstream wiring task.",
      ],
      risks: [
        "Missing a throw path in any stage would violate the no-throw Result contract.",
      ],
    },
    steps: [
      {
        taskId: "t0",
        files: {
          "src/errors.ts": REF_ERRORS_TS,
        },
      },
      {
        taskId: "t1",
        files: {
          "src/parser.ts": REF_PARSER_TS,
        },
      },
      {
        taskId: "t2",
        files: {
          "src/validator.ts": REF_VALIDATOR_TS,
        },
      },
      {
        taskId: "t3",
        files: {
          "src/executor.ts": REF_EXECUTOR_TS,
        },
      },
      {
        taskId: "t4",
        files: {
          "src/index.ts": REF_INDEX_TS,
          "test/pipeline.test.ts": REF_TEST_TS,
        },
      },
    ],
  },
};
