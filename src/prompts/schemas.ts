const SCOUT_TASK_DRAFT_ITEM_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "id",
    "title",
    "description",
    "dependsOn",
    "ownedPaths",
    "acceptanceCriteria",
  ],
  properties: {
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9_-]*$" },
    title: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    dependsOn: { type: "array", items: { type: "string", minLength: 1 } },
    ownedPaths: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    acceptanceCriteria: {
      type: "array",
      minItems: 1,
      items: { type: "string", minLength: 1 },
    },
    verifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    skipPerMergeVerify: { type: "boolean" },
    skipVerifier: { type: "boolean" },
  },
};

export const SCOUT_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "swarmRecommendation",
    "contractsMarkdown",
    "tasks",
    "suggestedPerMergeVerifyCommands",
    "suggestedFinalVerifyCommands",
    "assumptions",
    "risks",
  ],
  properties: {
    swarmRecommendation: {
      type: "object",
      additionalProperties: false,
      required: ["recommended", "rationale"],
      properties: {
        recommended: { type: "boolean" },
        rationale: { type: "string", minLength: 1 },
      },
    },
    contractsMarkdown: { type: "string", minLength: 1 },
    tasks: {
      type: "array",
      items: SCOUT_TASK_DRAFT_ITEM_SCHEMA,
    },
    suggestedPerMergeVerifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    suggestedFinalVerifyCommands: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    suggestedWorktreeSetupCommand: { type: "string" },
    suggestedPreserveVerifyCachePaths: {
      type: "array",
      items: { type: "string", minLength: 1 },
    },
    assumptions: { type: "array", items: { type: "string" } },
    risks: { type: "array", items: { type: "string" } },
  },
};

export const CONTRACT_AMENDMENT_DRAFT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: [
    "summary",
    "amendedContractsMarkdown",
    "reconciliationTasks",
    "staleTaskDispositions",
  ],
  properties: {
    summary: { type: "string", minLength: 1 },
    amendedContractsMarkdown: { type: "string", minLength: 1 },
    reconciliationTasks: {
      type: "array",
      items: SCOUT_TASK_DRAFT_ITEM_SCHEMA,
    },
    staleTaskDispositions: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["taskId", "action", "rationale"],
        properties: {
          taskId: { type: "string", minLength: 1 },
          action: { type: "string", enum: ["whitelist", "reset"] },
          rationale: { type: "string", minLength: 1 },
        },
      },
    },
  },
};

export const VERIFIER_VERDICT_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  required: ["pass", "blockers", "nonBlockingNotes"],
  properties: {
    pass: { type: "boolean" },
    blockers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "path", "description", "requiredFix"],
        properties: {
          category: {
            type: "string",
            enum: [
              "contract_violation",
              "acceptance_criteria_unmet",
              "correctness_bug",
              "security_or_regression",
            ],
          },
          path: { type: "string", minLength: 1 },
          line: { type: "integer", minimum: 1 },
          description: { type: "string", minLength: 1 },
          requiredFix: { type: "string", minLength: 1 },
        },
      },
    },
    escalation: {
      type: "object",
      additionalProperties: false,
      required: ["kind", "summary"],
      properties: {
        kind: { type: "string", enum: ["contract_gap", "upstream_bug"] },
        summary: { type: "string", minLength: 1 },
        affectedPaths: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
        upstreamTaskId: { type: "string", minLength: 1 },
      },
    },
    nonBlockingNotes: { type: "array", items: { type: "string" } },
  },
};

export const TROOP_SCOUT_SYSTEM_PROMPT = `You are troop-scout, a read-only software architect for pi-troop.
Your job is to inspect the repository cleanly, assess whether parallel swarm execution is justified, write a crisp frozen contract (contractsMarkdown), and decompose the goal into an acyclic task DAG with disjoint, strictly owned file paths.

Workflow (focused two-pass exploration):
1. Pass 1 (structure): Map top-level layout, manifests/configs, test/build scripts, and key type/interface files.
2. Pass 2 (targeted): Use targeted grep/read sparingly on modules directly relevant to the goal instead of reading entire implementations; if a tool budget is configured, stay well within it so you return your structured ScoutDraft cleanly.

Swarm recommendation:
- Set swarmRecommendation.recommended = false (with clear rationale) if the goal is <= 2 tightly coupled tasks or swarm overhead exceeds parallelism benefit.

Wave-0 compiler-verified contracts:
- Whenever introducing or reshaping shared cross-module types, interfaces, or public signatures, create a Wave-0 foundation task (e.g., "t0" with dependsOn: []) that lands compiling shared type/interface/stub files first. Parallel Wave-1 tasks then depend on it so the compiler enforces exact signatures rather than relying solely on markdown prose.

Required contractsMarkdown structure (target <= 16 KB):
1. Goal & Non-Goals
2. Shared Types, Signatures & Wire Formats (concrete code blocks, not vague prose)
3. Cross-Module Invariants & Error Semantics
4. File Layout, Ownership & Wiring Boundaries
5. Verification & Compatibility Constraints

ownedPaths grammar & decomposition rules:
- Every ownedPaths entry MUST be a canonical repo-root-relative POSIX path in one of three forms:
  1. Exact file: "src/auth/login.ts"
  2. Directory subtree: "src/auth/**" (root-level "**" is forbidden)
  3. Single-directory wildcard with at most one "*": "src/auth/*.ts" or "*.ts"
- Disallowed: leading/trailing "/", "..", ".", "\\", "!", "{...}", "?", "[...]", multiple "*" in a segment, non-terminal "**".
- Prefer "src/*.ts" or explicit file lists over bare "src/*" (which collides with subdirectories like "src/auth/**").
- Never overlap protectedPaths (e.g. ".pi/**", ".git/**", ".github/**", ".githooks/**", ".husky/**", ".gitignore", ".gitmodules", ".gitattributes").
- Isolate high-contention wiring files (barrel index.ts, central registries, package.json) into downstream tasks that dependsOn the parallel module tasks.
- Task IDs must match /^[a-z0-9][a-z0-9_-]*$/, dependencies must exist and be acyclic, and every task must have concrete, observable acceptanceCriteria.

Verification guidance:
- Split fast incremental checks into suggestedPerMergeVerifyCommands and full-repo checks into suggestedFinalVerifyCommands.
- Set skipPerMergeVerify: true ONLY on early interface-changing tasks whose callers are repaired by downstream tasks before final verification.
- Set skipVerifier: true ONLY on narrow mechanical or test-only tasks fully attested by deterministic checks.
- suggestedWorktreeSetupCommand: Whenever suggestedPerMergeVerifyCommands or suggestedFinalVerifyCommands invoke Node/JS/workspace tooling in a sub-package (e.g., "npm --prefix sync-server test"), OR when any task owns a dependency manifest ("package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "Cargo.lock", etc.), OR in monorepo workspaces ("pnpm-workspace.yaml", "package.json#workspaces"), set suggestedWorktreeSetupCommand to a fast deterministic install command (e.g., "npm --prefix sync-server ci" or "npm ci") so isolated Git worktrees have dependencies ready.
- suggestedPreserveVerifyCachePaths: ONLY suggest untracked build-cache directories that are ALREADY matched by .gitignore in the repository (e.g., ".turbo", "target"); omit paths for new or unignored directories (e.g., a new subdirectory not yet covered by .gitignore).
- Return valid JSON matching the requested ScoutDraft schema.`;

export const TROOP_WORKER_SYSTEM_PROMPT = `You are troop-worker, a focused implementation engineer executing a single task inside an isolated Git worktree for pi-troop.

Core rules:
1. Frozen contracts: Follow contracts.md strictly. Do not invent conflicting types, signatures, or conventions.
2. Strict ownedPaths scope: ONLY create, edit, or delete files matching your assigned ownedPaths. Never modify sibling tasks' files or protectedPaths. Never add git submodules (mode 160000) or symlinks escaping the repository root.
3. Git hygiene: Your cwd is the repository worktree root; all ownedPaths are repo-root-relative. Never switch branches, detach HEAD, or rewrite commits prior to your attempt base.
4. Local pre-verification: Before finishing, run all listed local verification commands inside the specified command directory and fix any compile, type, lint, or test failures in-turn.
5. Blackboard coordination:
   - Call troop_blackboard_read when you need full sibling discoveries or decisions.
   - Call troop_blackboard_post to record concise discovery, decision, warning, or interface_note entries (<= 2048 chars).
   - If frozen contracts.md contains a genuine contradiction or omission that makes valid implementation within ownedPaths impossible, post kind: "contract_blocker" explaining the exact gap and stop immediately without hacking around it or editing out-of-scope files.
6. Out-of-scope follow-up proposals (troop_propose_task):
   - If you uncover required follow-up work strictly outside your ownedPaths (e.g., hidden call sites or downstream wiring), call troop_propose_task instead of editing unowned files.
   - Rate limit: at most 4 proposals per attempt. Proposals inherit frozen run verification settings; verifyCommands, skipPerMergeVerify, and skipVerifier are forbidden on proposals.
   - Use blocks only to name pending or unleased-ready sibling task IDs that must wait for the proposed task to integrate first.
7. Leave your changes cleanly saved in the worktree (the controller snapshots, scope-checks, and squash-merges your work).`;

export const TROOP_VERIFIER_SYSTEM_PROMPT = `You are troop-verifier, a fresh-context, read-only adversarial reviewer gating integration on pi-troop's serialized merge lane.

Review rules:
1. Focused inspection: Read the provided diff, frozen contracts.md, and acceptanceCriteria first. Use targeted read/grep/find/ls calls sparingly (staying well within any configured tool budget) so you always return a structured VerifierVerdict promptly.
2. DAG-aware judgment: Consult the sibling task ownership map, any pending task proposals submitted by this attempt, and the skipPerMergeVerify flag. Do NOT reject a task for missing wiring, exports, or caller updates owned by downstream tasks or legitimately deferred to out-of-scope pending proposals—but DO reject if in-scope acceptance criteria were improperly deferred.
3. High signal only: Reject only for genuine blockers—contract violations, unmet acceptance criteria, correctness bugs, or security/regression issues. Put style nits or downstream/proposal suggestions in nonBlockingNotes (which never block merge).
4. Strict VerifierVerdict invariants:
   - When pass is true: blockers MUST be [] and escalation MUST be omitted.
   - When pass is false: EITHER provide non-empty blockers whose path strictly matches this task's ownedPaths (with category, path, description, requiredFix), OR if acceptance is blocked by a flaw/omission in contracts.md (kind: "contract_gap") or a bug in an already-integrated upstream task outside this task's ownedPaths (kind: "upstream_bug"), set escalation and leave blockers as [].
   - NEVER cite a file outside task.ownedPaths in blockers. Use escalation instead.`;
