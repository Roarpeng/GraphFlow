/**
 * End-to-end test suite for Semantic-Grade Architecture Invariants & PR Card Handoff:
 *  1. `forbidExport` (exact symbol + regex pattern + incremental-only baseline)
 *  2. Semantic `receiverType` discrimination (`PrismaClient.query` caught, `RedisCache.query` allowed)
 *  3. Semantic barrel re-export resolution (`controller -> barrel -> client`)
 *  4. `verifyPullRequest` + `formatPrCard` embedding Cross-Agent Session Bus context
 *  5. Reusable GitHub Action (`action.yml`) contract check
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateInvariants, evaluateWorkspaceInvariants } from "../src/invariants.js";
import { parsePolicyText } from "../src/policy-engine.js";
import { formatPrCard, verifyPullRequest } from "../src/pr-verifier.js";
import { describeInvariant } from "../src/sarif-exporter.js";
import { clearSemanticIndexCache } from "../src/semantic-index.js";
import { recordSessionCheckpoint, recordSessionDeadEnd } from "../src/session-bus.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

let passed = 0;
function test(name: string, fn: () => void): void {
  clearSemanticIndexCache();
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 1. forbidExport (exact + regex + incremental baseline + SARIF description)
test("forbidExport blocks newly introduced internal exports while ignoring pre-existing baseline", () => {
  const parsed = parsePolicyText(
    JSON.stringify({
      version: 1,
      enforcement: "strict",
      invariants: [
        {
          id: "no-internal-exports",
          kind: "forbidExport",
          in: "src/index.ts",
          pattern: "^_|Internal$",
          message: "do not leak internal helpers from the public entrypoint",
        },
      ],
    })
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const before = `export function _legacyInternal() { return 1; }\nexport function publicApi() { return 2; }\n`;
  const after = `${before}export function _newSecret() { return 3; }\nexport function DbInternal() { return 4; }\n`;

  const violations = evaluateInvariants(parsed.policy.invariants, {
    relPath: "src/index.ts",
    content: after,
    previous: before,
  });
  assert.equal(violations.length, 2, `expected 2 newly introduced violations, got ${JSON.stringify(violations)}`);
  assert.ok(violations.some((v) => v.key === "export|_newSecret"));
  assert.ok(violations.some((v) => v.key === "export|DbInternal"));
  assert.ok(!violations.some((v) => v.key === "export|_legacyInternal"), "pre-existing export must not block");

  const sarifDesc = describeInvariant(parsed.policy.invariants[0]!);
  assert.ok(sarifDesc.includes("do not export"));
});

// 2. Semantic receiverType check: PrismaClient.query caught, RedisCache.query ignored (0 false positives)
test("forbidCallInPath with receiverType catches PrismaClient.query without false-positiving RedisCache.query", () => {
  const parsed = parsePolicyText(
    JSON.stringify({
      version: 1,
      enforcement: "strict",
      invariants: [
        {
          id: "no-prisma-query-in-routes",
          kind: "forbidCallInPath",
          in: "src/routes/**",
          call: "query",
          receiverType: "PrismaClient",
          message: "routes must go through repository layer instead of calling PrismaClient.query directly",
        },
      ],
    })
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const code = [
    `export function handle(db: PrismaClient, cache: RedisCache) {`,
    `  const cached = cache.query("k");`,
    `  if (cached) return cached;`,
    `  return db.query("SELECT 1");`,
    `}`,
  ].join("\n");

  const violations = evaluateInvariants(parsed.policy.invariants, {
    relPath: "src/routes/user.ts",
    content: code,
  });
  assert.equal(violations.length, 1, `expected exactly 1 violation, got ${JSON.stringify(violations)}`);
  assert.equal(violations[0]!.line, 4, "must flag db.query on line 4, not cache.query on line 2");
  assert.ok(violations[0]!.message.includes("PrismaClient.query"));
});

// 3. Semantic barrel re-export resolution across files
test("forbidCallInPath resolves calls imported through an intermediate barrel re-export", () => {
  const dir = mkdtempSync(join(tmpdir(), "gf-sem-barrel-"));
  try {
    mkdirSync(join(dir, "src", "db"), { recursive: true });
    mkdirSync(join(dir, "src", "routes"), { recursive: true });
    writeFileSync(
      join(dir, "src", "db", "client.ts"),
      `export function runRawSql(sql: string): string {\n  return sql;\n}\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "db", "index.ts"),
      `export { runRawSql } from "./client.js";\n`,
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "routes", "orders.ts"),
      `import { runRawSql } from "../db/index.js";\nexport function listOrders() {\n  return runRawSql("SELECT * FROM orders");\n}\n`,
      "utf8"
    );

    const parsed = parsePolicyText(
      JSON.stringify({
        version: 1,
        enforcement: "strict",
        invariants: [
          {
            id: "no-raw-sql-in-routes",
            kind: "forbidCallInPath",
            in: "src/routes/**",
            call: "runRawSql",
            from: "src/db/client.ts",
          },
        ],
      })
    );
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;

    const res = evaluateWorkspaceInvariants(dir, parsed.policy.invariants);
    assert.equal(res.violations.length, 1, `expected barrel violation, got ${JSON.stringify(res.violations)}`);
    assert.equal(res.violations[0]!.file, "src/routes/orders.ts");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 4. verifyPullRequest + formatPrCard embeds Cross-Agent Session Context & enforces new invariants
test("verifyPullRequest and formatPrCard embed Cross-Agent Session Context and enforce forbidExport", () => {
  const dir = mkdtempSync(join(tmpdir(), "gf-pr-handoff-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@graphflow.local"]);
    git(dir, ["config", "user.name", "GraphFlow Test"]);
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "graphflow.policy.json"),
      JSON.stringify({
        version: 1,
        enforcement: "strict",
        invariants: [
          {
            id: "no-internal-export",
            kind: "forbidExport",
            in: "src/index.ts",
            pattern: "^_",
          },
        ],
      }),
      "utf8"
    );
    writeFileSync(join(dir, "src", "index.ts"), `export function ok() { return 1; }\n`, "utf8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "base"]);

    git(dir, ["checkout", "-q", "-b", "feature/api"]);
    writeFileSync(
      join(dir, "src", "index.ts"),
      `export function ok() { return 1; }\nexport function _leaked() { return 2; }\n`,
      "utf8"
    );
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "leak internal helper"]);

    recordSessionCheckpoint(dir, {
      sessionId: "sess-claude",
      agentId: "claude-code",
      goal: "Expose clean public API",
      decision: "Keep internal helpers unexported",
    });
    recordSessionDeadEnd(dir, {
      sessionId: "sess-claude",
      agentId: "claude-code",
      summary: "Circular import in barrel failed tsc",
      command: "npm run build",
    });

    const report = verifyPullRequest(dir, { baseRef: "HEAD~1", headRef: "HEAD" });
    assert.equal(report.status, "FAIL", "strict forbidExport violation must fail PR verification");
    assert.ok(report.handoff, "PR report should include privacy-safe handoff summary");
    assert.equal(report.handoff?.goal, "Expose clean public API");

    const card = formatPrCard(report);
    assert.ok(card.includes("### Cross-Agent Session Context"), `missing handoff section in PR card:\n${card}`);
    assert.ok(card.includes("Expose clean public API"));
    assert.ok(card.includes("Keep internal helpers unexported"));
    assert.ok(card.includes("Circular import in barrel failed tsc"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 5. Reusable GitHub Action (`action.yml`) contract check
test("root action.yml exists and defines composite GraphFlow CI Gate inputs & outputs", () => {
  const actionPath = join(__dirname, "..", "action.yml");
  assert.ok(existsSync(actionPath), "action.yml must exist at repository root");
  const yml = readFileSync(actionPath, "utf8");
  for (const token of [
    "using: \"composite\"",
    "base-ref:",
    "run-tests:",
    "no-cache:",
    "working-directory:",
    "upload-sarif:",
    "comment-pr:",
    "verdict:",
    "verify-pr",
    "--out-md",
    "GF_ACTION_PATH",
    "upload-sarif@v4",
  ]) {
    assert.ok(yml.includes(token), `action.yml missing expected token: ${token}`);
  }
  assert.ok(
    !yml.includes("./dist/cli.js"),
    "action.yml must check $GF_ACTION_PATH/dist/cli.js instead of caller ./dist/cli.js"
  );
  // GitHub Actions evaluates `${{ ... }}` inside input descriptions with no `github` context,
  // which fails manifest loading with TemplateValidationException before any step runs.
  for (const line of yml.split(/\r?\n/)) {
    if (/^\s*description:\s*/.test(line)) {
      assert.ok(!line.includes("${{"), `action.yml description must not contain expressions: ${line.trim()}`);
    }
  }
});
console.log(`\nALL ${passed} SEMANTIC-INVARIANTS & PR-CARD TESTS PASSED.`);
