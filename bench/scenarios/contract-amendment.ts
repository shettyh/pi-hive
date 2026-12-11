import type { DogfoodScenario } from "../types.ts";

const PACKAGE_JSON = `{
  "name": "tenant-session-auth",
  "version": "0.1.0",
  "type": "module",
  "scripts": {
    "test": "node --test test/*.test.ts"
  }
}
`;

const BASELINE_TYPES_TS = `export type SessionRole = "admin" | "member" | "viewer";

export interface SessionToken {
  userId: string;
  role: SessionRole;
  issuedAt: number;
  expiresAt: number;
}

export interface CreateSessionInput {
  userId: string;
  role: SessionRole;
  ttlSeconds?: number;
  nowMs?: number;
}

export function createSessionToken(input: CreateSessionInput): SessionToken {
  if (!input.userId || !input.userId.trim()) {
    throw new RangeError("userId must be a non-empty string");
  }
  const now = input.nowMs ?? Date.now();
  const ttlMs = (input.ttlSeconds ?? 3600) * 1000;
  return {
    userId: input.userId.trim(),
    role: input.role,
    issuedAt: now,
    expiresAt: now + ttlMs,
  };
}
`;

const BASELINE_TYPES_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSessionToken } from "../src/types.ts";

describe("session token baseline", () => {
  it("creates a token with issuedAt and expiresAt", () => {
    const token = createSessionToken({
      userId: "u-1",
      role: "member",
      ttlSeconds: 60,
      nowMs: 1000,
    });
    assert.equal(token.userId, "u-1");
    assert.equal(token.role, "member");
    assert.equal(token.issuedAt, 1000);
    assert.equal(token.expiresAt, 61000);
  });
});
`;

const REF_V1_TYPES_TS = `export type SessionRole = "admin" | "member" | "viewer";

export interface SessionToken {
  userId: string;
  role: SessionRole;
  issuedAt: number;
  expiresAt: number;
}

export interface CreateSessionInput {
  userId: string;
  role: SessionRole;
  ttlSeconds?: number;
  nowMs?: number;
}

export function createSessionToken(input: CreateSessionInput): SessionToken {
  if (!input.userId || !input.userId.trim()) {
    throw new RangeError("userId must be a non-empty string");
  }
  const ttlSeconds = input.ttlSeconds ?? 3600;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError("ttlSeconds must be a positive finite number");
  }
  const now = input.nowMs ?? Date.now();
  return {
    userId: input.userId.trim(),
    role: input.role,
    issuedAt: now,
    expiresAt: now + ttlSeconds * 1000,
  };
}

export function isTokenExpired(token: SessionToken, nowMs = Date.now()): boolean {
  return nowMs >= token.expiresAt;
}
`;

const REF_STALE_V1_AUDIT_TS = `import type { SessionToken } from "./types.ts";

export interface AuditRecord {
  userId: string;
  action: string;
  allowed: boolean;
}

export class AuditLog {
  private readonly records: AuditRecord[] = [];

  record(token: SessionToken, action: string, allowed: boolean): AuditRecord {
    const entry: AuditRecord = {
      userId: token.userId,
      action,
      allowed,
    };
    this.records.push(entry);
    return entry;
  }

  listAll(): AuditRecord[] {
    return [...this.records];
  }
}
`;

const REF_V2_TYPES_TS = `export type SessionRole = "admin" | "member" | "viewer";

export interface SessionToken {
  userId: string;
  tenantId: string;
  role: SessionRole;
  issuedAt: number;
  expiresAt: number;
}

export interface CreateSessionInput {
  userId: string;
  tenantId: string;
  role: SessionRole;
  ttlSeconds?: number;
  nowMs?: number;
}

export function createSessionToken(input: CreateSessionInput): SessionToken {
  if (!input.userId || !input.userId.trim()) {
    throw new RangeError("userId must be a non-empty string");
  }
  if (!input.tenantId || !input.tenantId.trim()) {
    throw new RangeError("tenantId must be a non-empty string");
  }
  const ttlSeconds = input.ttlSeconds ?? 3600;
  if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
    throw new RangeError("ttlSeconds must be a positive finite number");
  }
  const now = input.nowMs ?? Date.now();
  return {
    userId: input.userId.trim(),
    tenantId: input.tenantId.trim(),
    role: input.role,
    issuedAt: now,
    expiresAt: now + ttlSeconds * 1000,
  };
}

export function isTokenExpired(token: SessionToken, nowMs = Date.now()): boolean {
  return nowMs >= token.expiresAt;
}
`;

const REF_V2_TYPES_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSessionToken, isTokenExpired } from "../src/types.ts";

describe("multi-tenant session token (v2)", () => {
  it("creates and validates tenant-scoped tokens", () => {
    const token = createSessionToken({
      userId: "u-1",
      tenantId: "acme",
      role: "admin",
      ttlSeconds: 60,
      nowMs: 1000,
    });
    assert.equal(token.tenantId, "acme");
    assert.equal(isTokenExpired(token, 50000), false);
    assert.equal(isTokenExpired(token, 61000), true);

    assert.throws(
      () =>
        createSessionToken({
          userId: "u-1",
          tenantId: "   ",
          role: "member",
        }),
      RangeError,
    );
  });
});
`;

const REF_V2_GUARD_TS = `import type { SessionRole, SessionToken } from "./types.ts";

export interface AuthorizeOptions {
  requiredTenantId: string;
  allowedRoles?: readonly SessionRole[];
  nowMs?: number;
}

export interface AuthorizationDecision {
  allowed: boolean;
  reason?: string;
}

export function authorizeSession(
  token: SessionToken,
  options: AuthorizeOptions,
): AuthorizationDecision {
  const now = options.nowMs ?? Date.now();
  if (now >= token.expiresAt) {
    return { allowed: false, reason: "token_expired" };
  }
  if (!token.tenantId || token.tenantId !== options.requiredTenantId) {
    return { allowed: false, reason: "tenant_mismatch" };
  }
  if (
    options.allowedRoles &&
    options.allowedRoles.length > 0 &&
    !options.allowedRoles.includes(token.role)
  ) {
    return { allowed: false, reason: "insufficient_role" };
  }
  return { allowed: true };
}
`;

const REF_V2_GUARD_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { authorizeSession } from "../src/guard.ts";

describe("authorizeSession", () => {
  it("enforces tenant isolation, expiration, and role checks", () => {
    const token = {
      userId: "u-1",
      tenantId: "tenant-a",
      role: "member" as const,
      issuedAt: 1000,
      expiresAt: 10_000,
    };

    assert.deepEqual(
      authorizeSession(token, { requiredTenantId: "tenant-a", nowMs: 2000 }),
      { allowed: true },
    );
    assert.deepEqual(
      authorizeSession(token, { requiredTenantId: "tenant-b", nowMs: 2000 }),
      { allowed: false, reason: "tenant_mismatch" },
    );
    assert.deepEqual(
      authorizeSession(token, {
        requiredTenantId: "tenant-a",
        allowedRoles: ["admin"],
        nowMs: 2000,
      }),
      { allowed: false, reason: "insufficient_role" },
    );
    assert.deepEqual(
      authorizeSession(token, { requiredTenantId: "tenant-a", nowMs: 10_000 }),
      { allowed: false, reason: "token_expired" },
    );
  });
});
`;

const REF_V2_AUDIT_TS = `import type { SessionToken } from "./types.ts";

export interface AuditRecord {
  tenantId: string;
  userId: string;
  action: string;
  allowed: boolean;
  reason?: string;
}

export interface AuditSummary {
  total: number;
  allowedCount: number;
  deniedCount: number;
  byTenant: Record<string, number>;
}

export class AuditLog {
  private readonly records: AuditRecord[] = [];

  record(
    token: SessionToken,
    action: string,
    allowed: boolean,
    reason?: string,
  ): AuditRecord {
    const entry: AuditRecord = {
      tenantId: token.tenantId,
      userId: token.userId,
      action,
      allowed,
      ...(reason !== undefined ? { reason } : {}),
    };
    this.records.push(entry);
    return entry;
  }

  listByTenant(tenantId: string): AuditRecord[] {
    return this.records.filter((r) => r.tenantId === tenantId);
  }

  summary(): AuditSummary {
    let allowedCount = 0;
    let deniedCount = 0;
    const byTenant: Record<string, number> = {};

    for (const r of this.records) {
      if (r.allowed) allowedCount++;
      else deniedCount++;
      byTenant[r.tenantId] = (byTenant[r.tenantId] ?? 0) + 1;
    }

    return {
      total: this.records.length,
      allowedCount,
      deniedCount,
      byTenant,
    };
  }
}
`;

const REF_V2_AUDIT_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { AuditLog } from "../src/audit.ts";

describe("AuditLog (v2 tenant-scoped)", () => {
  it("records and summarizes audit events per tenantId", () => {
    const log = new AuditLog();
    const tokenA = {
      userId: "alice",
      tenantId: "acme",
      role: "admin" as const,
      issuedAt: 0,
      expiresAt: 10_000,
    };
    const tokenB = {
      userId: "bob",
      tenantId: "globex",
      role: "viewer" as const,
      issuedAt: 0,
      expiresAt: 10_000,
    };

    log.record(tokenA, "billing.export", true);
    log.record(tokenB, "billing.export", false, "tenant_mismatch");

    assert.equal(log.listByTenant("acme").length, 1);
    assert.equal(log.listByTenant("globex").length, 1);
    assert.deepEqual(log.summary(), {
      total: 2,
      allowedCount: 1,
      deniedCount: 1,
      byTenant: { acme: 1, globex: 1 },
    });
  });
});
`;

const REF_INDEX_TS = `import { AuditLog } from "./audit.ts";
import { authorizeSession } from "./guard.ts";
import type { AuthorizationDecision, AuthorizeOptions } from "./guard.ts";
import type { SessionToken } from "./types.ts";

export { createSessionToken, isTokenExpired } from "./types.ts";
export type {
  CreateSessionInput,
  SessionRole,
  SessionToken,
} from "./types.ts";
export { authorizeSession } from "./guard.ts";
export type { AuthorizationDecision, AuthorizeOptions } from "./guard.ts";
export { AuditLog } from "./audit.ts";
export type { AuditRecord, AuditSummary } from "./audit.ts";

export interface ActionRequest extends AuthorizeOptions {
  action: string;
}

export function runAuthorizedAction(
  token: SessionToken,
  request: ActionRequest,
  auditLog: AuditLog,
): AuthorizationDecision {
  const decision = authorizeSession(token, request);
  auditLog.record(token, request.action, decision.allowed, decision.reason);
  return decision;
}
`;

const REF_INTEGRATION_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AuditLog,
  createSessionToken,
  runAuthorizedAction,
} from "../src/index.ts";

describe("multi-tenant session auth integration", () => {
  it("authorizes and logs allowed vs cross-tenant denied requests", () => {
    const audit = new AuditLog();
    const token = createSessionToken({
      userId: "alice",
      tenantId: "acme",
      role: "admin",
      ttlSeconds: 300,
      nowMs: 1000,
    });

    const ok = runAuthorizedAction(
      token,
      { action: "project.delete", requiredTenantId: "acme", allowedRoles: ["admin"], nowMs: 2000 },
      audit,
    );
    assert.equal(ok.allowed, true);

    const denied = runAuthorizedAction(
      token,
      { action: "project.delete", requiredTenantId: "other-co", nowMs: 2000 },
      audit,
    );
    assert.equal(denied.allowed, false);
    assert.equal(denied.reason, "tenant_mismatch");

    assert.equal(audit.listByTenant("acme").length, 2);
    assert.deepEqual(audit.summary(), {
      total: 2,
      allowedCount: 1,
      deniedCount: 1,
      byTenant: { acme: 2 },
    });
  });
});
`;

const ACCEPTANCE_TEST_TS = `import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AuditLog,
  authorizeSession,
  createSessionToken,
  runAuthorizedAction,
} from "../src/index.ts";

describe("grade: multi-tenant session auth (amended contract v2)", () => {
  it("requires non-empty tenantId on SessionToken and createSessionToken", () => {
    const token = createSessionToken({
      userId: "u-42",
      tenantId: "northwind",
      role: "member",
      ttlSeconds: 120,
      nowMs: 5000,
    });

    assert.equal(token.userId, "u-42");
    assert.equal(token.tenantId, "northwind");
    assert.equal(token.role, "member");
    assert.equal(token.expiresAt, 125_000);

    assert.throws(
      () =>
        createSessionToken({
          userId: "u-42",
          tenantId: "",
          role: "member",
        }),
      RangeError,
    );
  });

  it("enforces tenant isolation, role restrictions, and expiration in authorizeSession", () => {
    const token = createSessionToken({
      userId: "u-7",
      tenantId: "alpha",
      role: "viewer",
      ttlSeconds: 10,
      nowMs: 1000,
    });

    assert.deepEqual(
      authorizeSession(token, { requiredTenantId: "alpha", nowMs: 5000 }),
      { allowed: true },
    );
    assert.deepEqual(
      authorizeSession(token, { requiredTenantId: "beta", nowMs: 5000 }),
      { allowed: false, reason: "tenant_mismatch" },
    );
    assert.deepEqual(
      authorizeSession(token, {
        requiredTenantId: "alpha",
        allowedRoles: ["admin", "member"],
        nowMs: 5000,
      }),
      { allowed: false, reason: "insufficient_role" },
    );
    assert.deepEqual(
      authorizeSession(token, { requiredTenantId: "alpha", nowMs: 11_000 }),
      { allowed: false, reason: "token_expired" },
    );
  });

  it("isolates audit records per tenant and integrates through runAuthorizedAction", () => {
    const audit = new AuditLog();
    const acmeAdmin = createSessionToken({
      userId: "a1",
      tenantId: "acme",
      role: "admin",
      ttlSeconds: 60,
      nowMs: 0,
    });
    const betaMember = createSessionToken({
      userId: "b1",
      tenantId: "beta",
      role: "member",
      ttlSeconds: 60,
      nowMs: 0,
    });

    assert.equal(
      runAuthorizedAction(
        acmeAdmin,
        { action: "billing.read", requiredTenantId: "acme", nowMs: 100 },
        audit,
      ).allowed,
      true,
    );
    assert.equal(
      runAuthorizedAction(
        betaMember,
        { action: "billing.read", requiredTenantId: "acme", nowMs: 100 },
        audit,
      ).allowed,
      false,
    );

    assert.equal(audit.listByTenant("acme").length, 1);
    assert.equal(audit.listByTenant("beta").length, 1);
    assert.equal(audit.listByTenant("beta")[0]?.reason, "tenant_mismatch");
    assert.deepEqual(audit.summary(), {
      total: 2,
      allowedCount: 1,
      deniedCount: 1,
      byTenant: { acme: 1, beta: 1 },
    });
  });
});
`;

export const contractAmendmentScenario: DogfoodScenario = {
  id: "contract-amendment",
  title: "Multi-Tenant Session Auth with Mid-Run Contract Amendment",
  description:
    "Exercises mid-run `contract_blocker` escalation, `draftAmendment` + `applyAmendment` (bumping contract v1 -> v2, resetting stale downstream work in `queued_for_merge`, and adding reconciliation task `t_rec_1`), followed by resume and hidden acceptance grading.",
  goal: [
    "Build a zero-dependency multi-tenant session authorization and audit subsystem on top of src/types.ts.",
    "1. Update SessionToken and createSessionToken in src/types.ts to require and validate a non-empty tenantId: string alongside userId, role (\"admin\" | \"member\" | \"viewer\"), issuedAt, and expiresAt, plus isTokenExpired(token, nowMs?).",
    "2. Implement src/guard.ts exporting authorizeSession(token, { requiredTenantId, allowedRoles?, nowMs? }) returning { allowed: boolean; reason?: string } with reasons \"token_expired\", \"tenant_mismatch\", and \"insufficient_role\".",
    "3. Implement src/audit.ts exporting AuditLog with record(token, action, allowed, reason?), listByTenant(tenantId), and summary() returning { total, allowedCount, deniedCount, byTenant }.",
    "4. Implement src/index.ts exporting createSessionToken, isTokenExpired, authorizeSession, AuditLog, and runAuthorizedAction(token, request, auditLog), plus full tests.",
  ].join("\n"),
  files: {
    "package.json": PACKAGE_JSON,
    "src/types.ts": BASELINE_TYPES_TS,
    "test/types.test.ts": BASELINE_TYPES_TEST_TS,
  },
  perMergeVerifyCommands: ["node --test test/*.test.ts"],
  finalVerifyCommands: ["node --test test/*.test.ts"],
  acceptanceTests: {
    "__grade__/tenant-auth.test.ts": ACCEPTANCE_TEST_TS,
  },
  gradeCommands: [
    "node --test test/*.test.ts",
    "node --test __grade__/*.test.ts",
  ],
  reference: {
    configOverrides: {
      maxConcurrency: 3,
    },
    draft: {
      swarmRecommendation: {
        recommended: true,
        rationale:
          "Shared session token contract unlocks parallel guard and audit modules before final barrel integration.",
      },
      contractsMarkdown: [
        "# Session Auth Contract (v1)",
        "",
        "## Types (`src/types.ts`)",
        "- `SessionToken = { userId: string; role: SessionRole; issuedAt: number; expiresAt: number }`",
        "- `createSessionToken({ userId, role, ttlSeconds?, nowMs? })`",
        "",
        "## Guard (`src/guard.ts`)",
        "- `authorizeSession(token, options)` checks expiration and role.",
        "",
        "## Audit (`src/audit.ts`)",
        "- `AuditLog` records authorization decisions.",
      ].join("\n"),
      tasks: [
        {
          id: "t0",
          title: "Refine session token helpers (v1)",
          description:
            "Add ttl validation and isTokenExpired to src/types.ts under Contract v1.",
          dependsOn: [],
          ownedPaths: ["src/types.ts"],
          acceptanceCriteria: [
            "src/types.ts exports createSessionToken and isTokenExpired.",
          ],
        },
        {
          id: "t1",
          title: "Implement multi-tenant authorization guard",
          description:
            "Implement authorizeSession in src/guard.ts enforcing expiration, requiredTenantId, and allowedRoles, plus unit tests in test/guard.test.ts.",
          dependsOn: ["t0"],
          ownedPaths: ["src/guard.ts", "test/guard.test.ts"],
          acceptanceCriteria: [
            "authorizeSession enforces tenantId match, expiration, and allowedRoles.",
          ],
        },
        {
          id: "t2",
          title: "Implement tenant-scoped AuditLog",
          description:
            "Implement AuditLog in src/audit.ts with record, listByTenant, and summary, plus unit tests in test/audit.test.ts.",
          dependsOn: ["t0"],
          ownedPaths: ["src/audit.ts", "test/audit.test.ts"],
          acceptanceCriteria: [
            "AuditLog keys records by tenantId and exposes listByTenant and summary.",
          ],
        },
        {
          id: "t3",
          title: "Wire public barrel and runAuthorizedAction",
          description:
            "Implement src/index.ts exporting createSessionToken, authorizeSession, AuditLog, and runAuthorizedAction, plus integration tests in test/integration.test.ts.",
          dependsOn: ["t1", "t2"],
          ownedPaths: ["src/index.ts", "test/integration.test.ts"],
          acceptanceCriteria: [
            "runAuthorizedAction invokes authorizeSession and records every decision in AuditLog.",
          ],
        },
      ],
      suggestedPerMergeVerifyCommands: ["node --test test/*.test.ts"],
      suggestedFinalVerifyCommands: ["node --test test/*.test.ts"],
      assumptions: [
        "Contract v1 intentionally omits tenantId so mid-run contract amendment is exercised deterministically.",
      ],
      risks: [
        "Downstream tasks built against Contract v1 lack tenantId and must be reset when amending to Contract v2.",
      ],
    },
    amendments: [
      {
        guidance:
          "Add required non-empty tenantId: string to SessionToken and CreateSessionInput in src/types.ts, add reconciliation task t_rec_1 to update src/types.ts and test/types.test.ts, and reset stale v1 downstream task t2.",
        draft: {
          summary: "Add required tenantId: string to SessionToken and CreateSessionInput",
          amendedContractsMarkdown: [
            "# Session Auth Contract (v2)",
            "",
            "## Types (`src/types.ts`)",
            "- `SessionToken = { userId: string; tenantId: string; role: SessionRole; issuedAt: number; expiresAt: number }`",
            "- `createSessionToken({ userId, tenantId, role, ttlSeconds?, nowMs? })` validates non-empty `tenantId`.",
            "",
            "## Guard (`src/guard.ts`)",
            "- `authorizeSession(token, { requiredTenantId, allowedRoles?, nowMs? })` enforces expiration, exact `tenantId` isolation, and role checks.",
            "",
            "## Audit (`src/audit.ts`)",
            "- `AuditLog` keys records by `token.tenantId` and exposes `listByTenant(tenantId)` and `summary()`.",
          ].join("\n"),
          reconciliationTasks: [
            {
              id: "t_rec_1",
              title: "Reconcile src/types.ts with Contract v2 tenantId",
              description:
                "Add required tenantId: string to SessionToken and CreateSessionInput in src/types.ts and update test/types.test.ts.",
              dependsOn: ["t0"],
              ownedPaths: ["src/types.ts", "test/types.test.ts"],
              acceptanceCriteria: [
                "SessionToken includes tenantId: string.",
                "createSessionToken rejects empty or whitespace tenantId with RangeError.",
              ],
            },
          ],
          staleTaskDispositions: [
            {
              taskId: "t2",
              action: "reset",
              rationale:
                "t2 built AuditLog against Contract v1 without tenantId and must re-run under Contract v2.",
            },
          ],
        },
      },
    ],
    steps: [
      {
        taskId: "t0",
        files: {
          "src/types.ts": REF_V1_TYPES_TS,
        },
      },
      {
        taskId: "t1",
        contractVersion: 1,
        awaitTaskRunning: "t2",
        files: {},
        blackboardPosts: [
          {
            kind: "contract_blocker",
            summary:
              "Frozen Contract v1 SessionToken and createSessionToken omit required tenantId: string needed for tenant_mismatch enforcement in src/guard.ts and tenant-scoped AuditLog in src/audit.ts.",
            paths: ["src/types.ts", "src/guard.ts", "src/audit.ts"],
          },
        ],
      },
      {
        taskId: "t2",
        contractVersion: 1,
        awaitContractBlockerFromTask: "t1",
        files: {
          "src/audit.ts": REF_STALE_V1_AUDIT_TS,
        },
      },
      {
        taskId: "t_rec_1",
        contractVersion: 2,
        files: {
          "src/types.ts": REF_V2_TYPES_TS,
          "test/types.test.ts": REF_V2_TYPES_TEST_TS,
        },
      },
      {
        taskId: "t1",
        contractVersion: 2,
        files: {
          "src/guard.ts": REF_V2_GUARD_TS,
          "test/guard.test.ts": REF_V2_GUARD_TEST_TS,
        },
      },
      {
        taskId: "t2",
        contractVersion: 2,
        files: {
          "src/audit.ts": REF_V2_AUDIT_TS,
          "test/audit.test.ts": REF_V2_AUDIT_TEST_TS,
        },
      },
      {
        taskId: "t3",
        files: {
          "src/index.ts": REF_INDEX_TS,
          "test/integration.test.ts": REF_INTEGRATION_TEST_TS,
        },
      },
    ],
  },
};
