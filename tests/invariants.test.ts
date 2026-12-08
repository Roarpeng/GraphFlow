/**
 * v5 M6: architecture invariants — the rule engine, the policy syntax, and the places the
 * rules run: `gf_edit` before it writes, and `verify-pr` against the base branch.
 *
 * Every rule kind has a fixture that violates it and one that does not. The engine is pure
 * (`evaluateInvariants` judges a file's content against the rules), so most of what is
 * asserted here needs no workspace at all.
 *
 * Standalone: `npx tsx tests/invariants.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { analyzeSourceFile, parseGo } from "../src/ast-engine.js";
import { mineRuleCandidates } from "../src/audit-repo.js";
import { runGateCli } from "../src/gate-cli.js";
import { registerGateExtension, registeredGateExtensions } from "../src/gate-extension.js";
import { isFixSubject, parseFixPatches } from "../src/git-miner.js";
import { checkProposedWrites, evaluateInvariants, evaluateWorkspaceInvariants, paramNames, type InvariantViolation } from "../src/invariants.js";
import { DEFAULT_POLICY, loadPolicy, parsePolicyText, type InvariantRule, type PolicyFile } from "../src/policy-engine.js";
import { formatPrCard, formatPrSummary, prReportDigest, verifyPullRequest, type PrVerificationReport } from "../src/pr-verifier.js";
import { toSarif } from "../src/sarif-exporter.js";
import { executeSurgicalEdit } from "../src/surgical-edit.js";
import { getWorkspaceAstIndex } from "../src/slicer.js";

const repoRoot = resolve(__dirname, "..");
/** Measured, and printed with the PASS line: the number is the point of the check. */
let workspaceRun = "";

const git = (cwd: string, args: string[]): void => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
};
const gitOut = (cwd: string, args: string[]): string => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
};
const write = (root: string, relPath: string, content: string): void => {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content, "utf8");
};
const commitAll = (root: string, message: string): string => {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
  return gitOut(root, ["rev-parse", "HEAD"]);
};
/** A repository with identity configured and `main` checked out; nothing committed yet. */
const initRepo = (root: string): void => {
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "gate@example.com"]);
  git(root, ["config", "user.name", "GraphFlow gate test"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["checkout", "-q", "-b", "main"]);
};

async function gateCli(cmd: string, rest: string[], rootDir: string): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const original = { log: console.log, error: console.error };
  console.log = (...parts: unknown[]) => { out.push(parts.map(String).join(" ")); };
  console.error = (...parts: unknown[]) => { err.push(parts.map(String).join(" ")); };
  try {
    return { code: await runGateCli(cmd, rest, rootDir), out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
}

const text = (...rows: string[]): string => `${rows.join("\n")}\n`;
const KNOWN_FILES: ReadonlySet<string> = new Set([
  "src/db/pool.ts", "src/lib/http.ts", "src/worker.ts", "src/ledger.ts", "src/api/a.ts", "src/controllers/order.ts",
]);
const knownFiles = (): ReadonlySet<string> => KNOWN_FILES;
/** Violations as `line:ruleId`, in report order. */
const described = (violations: InvariantViolation[]): string[] => violations.map((item) => `${item.line ?? "-"}:${item.ruleId}`);
const judge = (rules: readonly InvariantRule[], relPath: string, content: string, previous?: string, all = false): InvariantViolation[] =>
  evaluateInvariants(rules, { relPath, content, ...(previous !== undefined ? { previous } : {}) }, { knownFiles, ...(all ? { all: true } : {}) });

const NO_PRISMA: InvariantRule = { id: "no-prisma-in-controllers", kind: "forbidImport", in: "src/controllers/**", from: "@prisma/client" };
const NO_RAW_DB: InvariantRule = { id: "no-raw-db", kind: "forbidImport", in: "src/controllers/**", from: "src/db/**" };
const NO_SPAWN_FROM_NODE: InvariantRule = { id: "no-process-spawn", kind: "forbidCallInPath", in: "src/**", call: "spawn", from: "node:child_process" };
const NO_SPAWN_AT_ALL: InvariantRule = { id: "no-spawn", kind: "forbidCallInPath", in: "src/**", call: "spawn" };
const NO_CONSOLE_LOG: InvariantRule = { id: "no-console-log", kind: "forbidCallInPath", in: "src/**", call: "console.log" };
const FETCH_VIA_HTTP: InvariantRule = { id: "fetch-via-http", kind: "requireWrapper", in: "src/api/**", call: "rawFetch", wrapper: "src/lib/http.ts" };
const LEDGER_SIGNATURE: InvariantRule = { id: "ledger-signature", kind: "signatureFreeze", in: "src/ledger.ts", symbol: "append", params: ["rootDir", "entries"] };
const LEDGER_BASELINE: InvariantRule = { id: "ledger-baseline", kind: "signatureFreeze", in: "src/ledger.ts", symbol: "append" };

const controller = text(
  'import { PrismaClient } from "@prisma/client";',
  'import { pool } from "../db/pool";',
  'import { helper } from "@prisma/client/edge";',
  'import { repo } from "../repositories/order";',
  "export const load = (id: string) => pool.query(id);",
);

// ── forbidImport ──────────────────────────────────────────────────────────────────
{
  assert.deepEqual(described(judge([NO_PRISMA], "src/controllers/order.ts", controller)), ["1:no-prisma-in-controllers", "3:no-prisma-in-controllers"],
    "a bare module name also covers its subpaths; other imports are not touched");
  assert.match(judge([NO_PRISMA], "src/controllers/order.ts", controller)[0]!.message, /imports "@prisma\/client" — .*"src\/controllers\/\*\*" do not import "@prisma\/client"/);
  assert.deepEqual(described(judge([NO_RAW_DB], "src/controllers/order.ts", controller)), ["2:no-raw-db"],
    "a relative import is matched by the file it resolves to, wherever the importer lives");
  assert.deepEqual(judge([NO_PRISMA, NO_RAW_DB], "src/controllers.ts", controller), [], "`in` is a path glob: a sibling file is not inside the directory");
  assert.deepEqual(judge([NO_PRISMA], "src/services/order.ts", controller), [], "the rule applies only to files under `in`");

  const commonjs = text(
    '// const legacy = require("@prisma/client");',
    '/* import("@prisma/client") */',
    'const { PrismaClient } = require("@prisma/client");',
    'export async function load() { return import("@prisma/client/edge"); }',
  );
  assert.deepEqual(described(judge([NO_PRISMA], "src/controllers/order.ts", commonjs)), ["3:no-prisma-in-controllers", "4:no-prisma-in-controllers"],
    "require() and dynamic import() are imports; commented-out ones are not");

  assert.deepEqual(described(judge([NO_PRISMA], "src/controllers/notes.md", controller)), [],
    "a document is not code: rules apply to the files the index parses");
  const stillThere = text('import { pool } from "../db/pool";', 'import { PrismaClient } from "@prisma/client";');
  assert.deepEqual(described(judge([NO_PRISMA], "src/controllers/order.ts", stillThere, controller)), [],
    "with a baseline, an import the file already had is not new, wherever it moved to");
  assert.deepEqual(described(judge([NO_PRISMA], "src/controllers/order.ts", text(stillThere.trimEnd(), 'import { PrismaClient as PC } from "@prisma/client";'), controller)),
    ["3:no-prisma-in-controllers"], "a second one is new: the count is what changed");
}

// ── forbidCallInPath ──────────────────────────────────────────────────────────────
{
  const calls = text(
    'import { spawn as launch } from "node:child_process";',
    'import * as cp from "child_process";',
    'import { spawn } from "./worker";',
    "export const go = (cmd: string) => [",
    "  launch(cmd),",
    "  cp.spawn(cmd),",
    "  spawn(cmd),",
    "  worker.spawn(cmd),",
    "  spawnSync(cmd),",
    "];",
  );
  assert.deepEqual(described(judge([NO_SPAWN_FROM_NODE], "src/job.ts", calls)), ["5:no-process-spawn", "6:no-process-spawn"],
    "the binding is followed through its alias, `node:` is optional, and another module's `spawn` is not the one meant");
  assert.deepEqual(described(judge([NO_SPAWN_AT_ALL], "src/job.ts", calls)), ["6:no-spawn", "7:no-spawn", "8:no-spawn"],
    "without `from`, a call name matches member calls too, and an alias is not guessed: the module is what says which `spawn` is meant");

  const logs = text('console.log("a");', 'logger.log("b");', 'log("c");', 'console.warn("d");');
  assert.deepEqual(described(judge([NO_CONSOLE_LOG], "src/job.ts", logs)), ["1:no-console-log"],
    "`receiver.name` requires that receiver: another object's `log` is not `console.log`");
}

// ── requireWrapper ────────────────────────────────────────────────────────────────
{
  const cases: Array<[string, string[], string]> = [
    ["src/api/a.ts", ['import { rawFetch } from "../lib/http";', "export const get = (url: string) => rawFetch(url);"], "through the wrapper"],
    ["src/api/a.ts", ["rawFetch(url);"], "1:fetch-via-http"],
    ["src/api/a.ts", ['import rawFetch from "node-fetch";', "rawFetch(url);"], "2:fetch-via-http"],
    ["src/api/a.ts", ['import * as http from "../lib/http";', "http.rawFetch(url);"], "through the wrapper"],
    ["src/api/a.ts", ['import * as other from "./other";', "other.rawFetch(url);"], "2:fetch-via-http"],
    ["src/api/a.ts", ["service.rawFetch(url);"], "through the wrapper"],
    ["src/api/a.ts", ['import { request as rawFetch } from "./other";', "rawFetch(url);"], "through the wrapper"],
    ["src/api/a.ts", ['import { rawFetch as get } from "../lib/http";', "get(url); rawFetch(url);"], "2:fetch-via-http"],
    ["src/domain/a.ts", ["rawFetch(url);"], "through the wrapper"],
  ];
  for (const [file, rows, expected] of cases) {
    assert.equal(described(judge([FETCH_VIA_HTTP], file, text(...rows))).join(",") || "through the wrapper", expected, rows.join(" / "));
  }
  assert.equal(cases.filter(([, , expected]) => expected === "through the wrapper").length, 5,
    "half of the fixtures are the negative ones: the wrapper, its namespace, an alias of it, a same-named method and a borrowed name");
}

// ── signatureFreeze ───────────────────────────────────────────────────────────────
{
  const before = text("export function append(rootDir: string, entries: Entry[]): number {", "  return entries.length;", "}");
  const same = [
    before,
    text("export function append(rootDir: string, entries: Entry[] = []): number {", "  return 0;", "}"),
    text("export function append(", "  rootDir: string,", "  entries: Entry[],", "): number {", "  return 0;", "}"),
  ];
  for (const content of same) {
    assert.deepEqual(judge([LEDGER_SIGNATURE], "src/ledger.ts", content), [], "same parameters in another layout or with a default");
    assert.deepEqual(judge([LEDGER_BASELINE], "src/ledger.ts", content, before), [], "same as the base-branch declaration");
  }
  const renamed = text("export function append(root: string, items: Entry[]): number {", "  return 0;", "}");
  const widened = text("export function append(rootDir: string, entries: Entry[], flush = true): number {", "  return 0;", "}");
  const removed = text("export function close(): void {}");
  for (const [content, fact] of [[renamed, "(root, items)"], [widened, "(rootDir, entries, flush)"]] as const) {
    const violation = judge([LEDGER_SIGNATURE], "src/ledger.ts", content)[0];
    assert.equal(violation?.line, 1);
    assert.ok(violation?.message.includes(`now takes ${fact} instead of (rootDir, entries)`), violation?.message);
    assert.equal(judge([LEDGER_BASELINE], "src/ledger.ts", content, before).length, 1, "a changed parameter list is new against the base branch");
  }
  const gone = judge([LEDGER_SIGNATURE], "src/ledger.ts", removed)[0]!;
  assert.equal(gone.line, undefined, "a removed symbol has no location");
  assert.match(gone.message, /"append" is no longer declared/);

  const legacy = text("export function append(root: string, items: Entry[]): number {", "  return 0;", "}");
  assert.deepEqual(described(judge([LEDGER_SIGNATURE], "src/ledger.ts", legacy, legacy)), [],
    "a violation the base branch already had is not introduced by this change");
  const both = judge([LEDGER_SIGNATURE], "src/ledger.ts", legacy, legacy, true);
  assert.deepEqual(both.map((item) => item.introduced), [false], "`all` reports it, flagged as not introduced");

  assert.deepEqual(paramNames("export function q({ a, b: c, ...rest }, [x, , y] = [], this: C, public o?: T, ...more) {}", "js"),
    ["a", "c", "rest", "x", "y", "o", "more"], "destructuring, defaults, `this` and modifiers in TypeScript");
  assert.deepEqual(paramNames("def find(self, repo_id, include=None, *, **kw):", "python"), ["self", "repo_id", "include", "*", "kw"]);
  assert.deepEqual(paramNames("func Work(a, b int, legacy string) error {", "go"), ["a", "b", "legacy"]);
  assert.deepEqual(paramNames("pub fn run(mut self, count: u32) -> u32", "rust"), ["self", "count"]);
  assert.deepEqual(paramNames("bool Engine::cancel(const int id, char *argv[]);", "c"), ["id", "argv"]);
  assert.equal(paramNames("export const total = 1;", "js"), undefined, "a variable has no parameter list");
}

// ── Policy syntax ─────────────────────────────────────────────────────────────────
{
  const parsed = parsePolicyText(JSON.stringify({
    enforcement: "strict",
    invariants: [
      { id: "no-prisma", kind: "forbidImport", in: "src/controllers/**", from: "@prisma/client", message: "use the repository layer" },
      { id: "no-spawn", kind: "forbidCallInPath", in: "src/**", call: "spawn", from: "node:child_process" },
      { id: "log", kind: "forbidCallInPath", in: "src/**", call: "console.log" },
      { id: "fetch", kind: "requireWrapper", in: "src/api/**", call: "rawFetch", wrapper: "src/lib/http" },
      { id: "ledger", kind: "signatureFreeze", in: "src/ledger.ts", symbol: "append", params: [" rootDir ", "entries"] },
    ],
  }));
  assert.equal(parsed.ok, true, parsed.ok ? "" : parsed.error);
  const rules = parsed.ok ? parsed.policy.invariants : [];
  assert.equal(rules.length, 5);
  assert.deepEqual(rules[4]?.params, ["rootDir", "entries"], "parameter names are trimmed");
  assert.deepEqual(rules[2], { id: "log", kind: "forbidCallInPath", in: "src/**", call: "console.log" }, "absent optional fields stay absent");
  assert.deepEqual(parsePolicyText("{}").policy?.invariants, [], "a policy without the section has no rules");

  const invalid: Array<[string, string]> = [
    ['{ "invariants": {} }', "policy.invariants must be an array"],
    ['{ "invariants": ["x"] }', "policy.invariants[0] must be an object"],
    ['{ "invariants": [{ "id": "a", "kind": "smell", "in": "src/**" }] }', "policy.invariants[0].kind must be one of"],
    ['{ "invariants": [{ "id": "a.b", "kind": "forbidImport", "in": "src/**", "from": "x" }] }', `policy.invariants[0].id must start with a letter and use only letters, digits, "_" and "-"`],
    ['{ "invariants": [{ "id": "1st", "kind": "forbidImport", "in": "src/**", "from": "x" }] }', "policy.invariants[0].id must start with a letter"],
    ['{ "invariants": [{ "id": "a", "kind": "forbidImport", "in": "src/**", "from": "x" }, { "id": "a", "kind": "forbidCallInPath", "in": "src/**", "call": "x" }] }', 'policy.invariants[1].id "a" is used by another invariant'],
    ['{ "invariants": [{ "id": "a", "kind": "forbidImport", "in": "src/**" }] }', "policy.invariants[0].from must be a non-empty string"],
    ['{ "invariants": [{ "id": "a", "kind": "forbidCallInPath", "in": "src/**" }] }', "policy.invariants[0].call must be a non-empty string"],
    ['{ "invariants": [{ "id": "a", "kind": "forbidCallInPath", "in": "src/**", "call": "a.b.c" }] }', "policy.invariants[0].call must be a call name such as"],
    ['{ "invariants": [{ "id": "a", "kind": "requireWrapper", "in": "src/**", "call": "x" }] }', "policy.invariants[0].wrapper must be a non-empty string"],
    ['{ "invariants": [{ "id": "a", "kind": "signatureFreeze", "in": "src/a.ts", "params": [1] }] }', "policy.invariants[0].symbol must be a non-empty string"],
    ['{ "invariants": [{ "id": "a", "kind": "signatureFreeze", "in": "src/a.ts", "symbol": "f", "params": ["a", ""] }] }', "policy.invariants[0].params must be an array of non-empty parameter names"],
    ['{ "invariants": [{ "id": "a", "kind": "forbidImport", "in": "src/**", "from": "x", "call": "y" }] }', 'policy.invariants[0]: unknown key "call"'],
    ['{ "invariants": [{ "id": "a", "kind": "forbidImport", "in": " ", "from": "x" }] }', "policy.invariants[0].in must be a non-empty string"],
  ];
  for (const [policy, expected] of invalid) {
    const result = parsePolicyText(policy);
    assert.equal(result.ok, false, policy);
    assert.ok(!result.ok && result.error.includes(expected), `${policy} → ${result.ok ? "" : result.error}`);
  }
  // A wrong field does not hide a second one: every problem is named at once.
  const two = parsePolicyText('{ "invariants": [{ "id": "a", "kind": "forbidImport", "in": "src/**" }, { "id": "b" }] }');
  assert.equal(!two.ok && two.error.split("; ").length, 2, two.ok ? "" : two.error);
  assert.deepEqual(DEFAULT_POLICY.invariants, [], "the default policy has no rules: nothing changes for repositories without a policy");
}

// ── Proposed writes: what `gf_edit` is about to write ─────────────────────────────
{
  const root = mkdtempSync(join(tmpdir(), "gf-invariants-writes-"));
  try {
    mkdirSync(join(root, "src", "controllers"), { recursive: true });
    mkdirSync(join(root, "src", "db"), { recursive: true });
    writeFileSync(join(root, "src", "db", "pool.ts"), "export const pool = { query: (q: string) => q };\n");
    const clean = text('import { pool } from "../db/pool";', "export const load = (id: string) => pool.query(id);");
    writeFileSync(join(root, "src", "controllers", "order.ts"), clean);
    getWorkspaceAstIndex(root).getFileAnalysis("src/controllers/order.ts");

    const advisory: PolicyFile = { ...DEFAULT_POLICY, invariants: [NO_PRISMA] };
    const strict: PolicyFile = { ...DEFAULT_POLICY, enforcement: "strict", invariants: [NO_PRISMA] };
    const offending = text('import { PrismaClient } from "@prisma/client";', clean.trimEnd());
    const keep = { file: "src/controllers/order.ts", before: clean, after: offending };
    const untouched = { file: "src/controllers/order.ts", before: clean, after: text('import { pool } from "../db/pool";', "export const load = (id: string) => pool.query(id); export const n = 1;") };

    const warn = checkProposedWrites(root, [untouched, keep], advisory);
    assert.equal(warn.blocked, false, "advisory never blocks");
    assert.equal(warn.violations.length, 1);
    assert.deepEqual(warn.notes, [`INVARIANT-WARN [no-prisma-in-controllers] src/controllers/order.ts:1 imports "@prisma/client" — files matching "src/controllers/**" do not import "@prisma/client"`]);

    const block = checkProposedWrites(root, [keep], strict);
    assert.equal(block.blocked, true, "strict blocks before anything is written");
    assert.equal(block.notes[0], "REJECTED [invariant:no-prisma-in-controllers] nothing was written:");
    assert.match(block.notes[1]!, /^ {2}- src\/controllers\/order\.ts:1 imports "@prisma\/client"/);

    assert.deepEqual(checkProposedWrites(root, [keep], { ...DEFAULT_POLICY, invariants: [] }), { violations: [], blocked: false, notes: [] },
      "without rules there is nothing to check");
    const legacy = text('import { PrismaClient } from "@prisma/client";', "export const load = (id: string) => id;");
    assert.deepEqual(checkProposedWrites(root, [{ file: "src/controllers/order.ts", before: legacy, after: text(legacy.trimEnd(), "export const n = 1;") }], strict).blocked, false,
      "an edit that leaves an old violation in place is not blocked by it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── Whole workspace: the repository's own rules ───────────────────────────────────
{
  const state = loadPolicy(repoRoot);
  assert.equal(state.status, "loaded", "the repository declares its policy");
  const rules = state.policy.invariants;
  assert.deepEqual(new Set(rules.map((rule) => rule.kind)), new Set(["forbidImport", "forbidCallInPath", "requireWrapper", "signatureFreeze"]),
    "the sample library has a rule of every kind");

  // A warm index is the state `gf_edit` and a second `verify-pr` run work from. The best of
  // three runs is judged: a slower machine costs every run alike, a busy one costs one.
  const index = getWorkspaceAstIndex(repoRoot);
  for (const file of index.getFiles()) index.getFileAnalysis(file);
  const own = [1, 2, 3]
    .map(() => evaluateWorkspaceInvariants(repoRoot, rules))
    .sort((a, b) => a.durationMs - b.durationMs)[0]!;
  assert.deepEqual(own.violations, [], "every rule of this repository runs clean on it");
  assert.ok(own.filesChecked > 20, `${own.filesChecked} files checked`);
  assert.ok(own.durationMs < 300, `all rules over the repository took ${own.durationMs} ms (best of three)`);
  workspaceRun = `${own.rules} rules over ${own.filesChecked} files in ${own.durationMs} ms (index ${own.indexMs} ms)`;

  // The control: a rule that must fire here does, so "clean" above is not an engine that sees nothing.
  const probe = evaluateWorkspaceInvariants(repoRoot, [{ id: "probe-child-process", kind: "forbidImport", in: "src/**", from: "child_process" }]);
  assert.ok(probe.violations.length >= 3, `the engine finds what is there (${probe.violations.length} imports of child_process)`);
  assert.ok(probe.violations.every((item) => item.file.startsWith("src/") && item.line !== undefined));
  assert.deepEqual(evaluateWorkspaceInvariants(repoRoot, []), { violations: [], rules: 0, filesChecked: 0, durationMs: 0, indexMs: 0 });
}

// ── Go imports are recorded under both backends ───────────────────────────────────
{
  const go = ["package x", "", "import (", '\t"fmt"', '\talias "os/exec"', ")", "", 'import solo "strings"', "", "func Work() { _ = alias.Command }"].join("\n");
  const modulesOf = (analysis: { imports: Array<{ module: string; importedNames: string[] }> }): string[] =>
    analysis.imports.map((imp) => `${imp.module} as ${imp.importedNames[0]}`);
  const expected = ["fmt as fmt", "os/exec as alias", "strings as solo"];
  assert.deepEqual(modulesOf(parseGo("pkg/x.go", go)), expected, "the structural analyzer");
  assert.deepEqual(modulesOf(analyzeSourceFile("pkg/x.go", go)), expected, "the default backend (tree-sitter when its grammars are installed)");
  assert.deepEqual(described(judge([{ id: "no-exec", kind: "forbidImport", in: "**/*.go", from: "os/exec" }], "pkg/x.go", go)), ["5:no-exec"],
    "and the rule sees the import");
}

// ── `gf_edit`: a warning by default, a rejection under strict, at prepare and at commit ──
async function editGate(): Promise<void> {
  const offending = 'import { PrismaClient } from "@prisma/client";';
  for (const enforcement of ["advisory", "strict"] as const) {
    const root = mkdtempSync(join(tmpdir(), `gf-invariants-edit-${enforcement}-`));
    try {
      mkdirSync(join(root, "src", "controllers"), { recursive: true });
      const relPath = "src/controllers/order.ts";
      const target = join(root, relPath);
      const clean = text('import { pool } from "../db/pool";', "export const load = (id: string) => pool.query(id);");
      writeFileSync(target, clean);
      writeFileSync(join(root, "graphflow.policy.json"), JSON.stringify({ enforcement, invariants: [NO_PRISMA] }));
      getWorkspaceAstIndex(root).getFileAnalysis(relPath);
      const importing = { rootDir: root, file: relPath, startLine: 1, endLine: 1, oldCode: 'import { pool } from "../db/pool";', newCode: offending };
      const onDisk = (): string => readFileSync(target, "utf8");
      const warning = `INVARIANT-WARN [no-prisma-in-controllers] src/controllers/order.ts:1 imports "@prisma/client" — files matching "src/controllers/**" do not import "@prisma/client"`;

      const prepared = executeSurgicalEdit({ ...importing, mode: "prepare" });
      if (enforcement === "strict") {
        assert.equal(prepared.status, "REJECTED", "strict refuses before anything is written, even a preview");
        assert.equal(prepared.ok, false);
        assert.ok(prepared.text.startsWith("REJECTED [invariant:no-prisma-in-controllers] nothing was written:"), prepared.text);
        assert.equal(onDisk(), clean);
        const direct = executeSurgicalEdit(importing);
        assert.equal(direct.status, "REJECTED");
        assert.equal(onDisk(), clean, "a direct edit is refused the same way");
      } else {
        assert.equal(prepared.status, "PREPARED", prepared.text);
        assert.ok(prepared.text.includes(warning), prepared.text);
        assert.equal(onDisk(), clean, "a preview writes nothing");
        assert.ok(prepared.proposalId);
        const committed = executeSurgicalEdit({ rootDir: root, file: relPath, mode: "commit", proposalId: prepared.proposalId });
        assert.equal(committed.status, "COMMITTED", committed.text);
        assert.ok(committed.text.includes(warning), "the warning is repeated with the commit's answer");
        assert.ok(onDisk().includes(offending));
      }

      // What the file already had is not held against the next edit of it.
      writeFileSync(target, text(offending, "export const load = (id: string) => id;"));
      getWorkspaceAstIndex(root).invalidateFile(relPath);
      const later = executeSurgicalEdit({ rootDir: root, file: relPath, startLine: 2, endLine: 2,
        oldCode: "export const load = (id: string) => id;", newCode: "export const load = (id: string) => id.toUpperCase();" });
      assert.equal(later.status, "COMMITTED", later.text);
      assert.ok(!later.text.includes("INVARIANT-WARN"), later.text);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}

// ── verify-pr: the base branch is the baseline, one SARIF rule per invariant ─────────
async function verifyPr(): Promise<void> {
  /** A committed `main` with both invariants in its policy, on a fresh `pr` branch. */
  const makeRepo = (prefix: string, enforcement: "advisory" | "strict", controller: string): string => {
    const root = mkdtempSync(join(tmpdir(), prefix));
    initRepo(root);
    write(root, ".gitignore", ".graphflow/\n");
    write(root, "graphflow.policy.json", JSON.stringify({ version: 1, enforcement, invariants: [NO_PRISMA, LEDGER_BASELINE] }));
    write(root, "src/db/pool.ts", "export const pool = { query: (q: string) => q };\n");
    write(root, "src/controllers/order.ts", controller);
    write(root, "src/ledger.ts", LEDGER);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "base"]);
    git(root, ["checkout", "-q", "-b", "pr"]);
    return root;
  };
  const commit = (root: string): void => { commitAll(root, "pr"); };
  const verify = (root: string): PrVerificationReport => {
    const index = getWorkspaceAstIndex(root);
    for (const file of index.getFiles(true)) index.invalidateFile(file);
    return verifyPullRequest(root, { baseRef: "main" });
  };
  const invariantFindings = (report: PrVerificationReport): PrVerificationReport["findings"] =>
    report.findings.filter((finding) => finding.kind === "invariant-violation");

  const cleanController = text('import { pool } from "../db/pool";', "export const load = (id: string) => pool.query(id);");
  const offending = text('import { PrismaClient } from "@prisma/client";', 'import { pool } from "../db/pool";', "export const load = (id: string) => pool.query(id);");
  const LEDGER = text("export function append(rootDir: string, entries: string[]): number {", "  return entries.length;", "}");
  /** Breaks both rules: a forbidden import, and a frozen parameter that is renamed. */
  const breakBoth = (root: string): void => {
    write(root, "src/controllers/order.ts", offending);
    write(root, "src/ledger.ts", LEDGER.replace("entries", "items"));
    commit(root);
  };

  // Strict: both violations are introduced here, both block, each is its own SARIF rule.
  {
    const root = makeRepo("gf-inv-pr-strict-", "strict", cleanController);
    try {
      breakBoth(root);
      const report = verify(root);
      assert.equal(report.status, "FAIL");
      assert.equal(report.exitCode, 1);
      assert.deepEqual(invariantFindings(report).map((finding) => [finding.rule, finding.file, finding.line, finding.severity, finding.blocks]), [
        ["no-prisma-in-controllers", "src/controllers/order.ts", 1, "error", true],
        ["ledger-baseline", "src/ledger.ts", 1, "error", true],
      ], "the rule's own id names the finding; the base-branch declaration was the reference");
      assert.match(invariantFindings(report)[1]!.message, /src\/ledger\.ts:1 "append" now takes \(rootDir, items\) instead of \(rootDir, entries\) — .* \[ledger-baseline\]/);
      assert.deepEqual([report.invariants.rules.length, report.invariants.filesChecked, report.invariants.introduced, report.invariants.preExisting], [2, 2, 2, 0]);
      assert.equal(report.policyChange.changed, false, "a rule that fires is not a change of the policy");
      assert.deepEqual(report.extensions, []);

      const sarif = toSarif(report) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string; properties: Record<string, unknown> }> } }; results: Array<{ ruleId: string; ruleIndex: number; kind: string; level: string }> }> };
      const run = sarif.runs[0]!;
      assert.deepEqual(run.tool.driver.rules.map((rule) => rule.id), [
        "GF1000", "GF1001", "GF1002", "GF1003", "GF1004", "GF1005", "GF1006", "GF1007", "GF1008", "GF1009", "GF1010",
        "no-prisma-in-controllers", "ledger-baseline",
      ], "the fixed gate rules, then one rule per policy invariant");
      assert.deepEqual(run.tool.driver.rules[11]?.properties, { gateKind: "invariant-violation", kind: "forbidImport", in: "src/controllers/**" });
      for (const result of run.results) assert.equal(run.tool.driver.rules[result.ruleIndex]?.id, result.ruleId, "every result points at its own rule");
      const own = run.results.filter((result) => !/^GF\d+$/.test(result.ruleId));
      assert.deepEqual(own.map((result) => [result.ruleId, result.kind, result.level]), [
        ["no-prisma-in-controllers", "fail", "error"], ["ledger-baseline", "fail", "error"],
      ]);

      assert.match(formatPrCard(report), /\| Invariants \| 2 rule\(s\) over 2 file\(s\) in \d+ ms: 2 violated by this pull request, 0 already on the base \|/);
      assert.match(formatPrCard(report), /\| ❌ error \*\*blocking\*\* \| no-prisma-in-controllers \|/);
      assert.match(formatPrSummary(report), /^no-prisma-in-controllers error \[blocking\] src\/controllers\/order\.ts:1 /m);
      const cli = await gateCli("verify-pr", ["--base", "main"], root);
      assert.equal(cli.code, 1, cli.out + cli.err);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Advisory: the same pull request, reported and not blocking.
  {
    const root = makeRepo("gf-inv-pr-advisory-", "advisory", cleanController);
    try {
      breakBoth(root);
      const report = verify(root);
      assert.equal(report.status, "PASS");
      assert.equal(report.exitCode, 0);
      assert.equal(invariantFindings(report).length, 2);
      assert.ok(invariantFindings(report).every((finding) => finding.severity === "error" && !finding.blocks));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // What the base branch already had never blocks: a rule may be added while old code violates it.
  {
    const root = makeRepo("gf-inv-pr-legacy-", "strict", offending);
    try {
      write(root, "src/controllers/order.ts", text(offending.trimEnd(), "export const n = 1;"));
      commit(root);
      const untouched = verify(root);
      assert.equal(untouched.status, "PASS", "touching a file does not make its old violation this pull request's");
      assert.deepEqual(invariantFindings(untouched).map((finding) => [finding.severity, finding.blocks]), [["note", false]]);
      assert.match(invariantFindings(untouched)[0]!.message, /already on [0-9a-f]{12}\)/);
      assert.deepEqual([untouched.invariants.introduced, untouched.invariants.preExisting], [0, 1]);

      write(root, "src/controllers/order.ts", text(offending.trimEnd(), 'import { PrismaClient as PC } from "@prisma/client";', "export const n = 1;"));
      commit(root);
      const worse = verify(root);
      assert.equal(worse.status, "FAIL", "a second forbidden import is new");
      assert.deepEqual([worse.invariants.introduced, worse.invariants.preExisting], [1, 1]);
      assert.deepEqual(invariantFindings(worse).map((finding) => finding.blocks), [true, false]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // A file the pull request adds has no baseline: what it holds is all new.
  {
    const root = makeRepo("gf-inv-pr-added-", "strict", cleanController);
    try {
      write(root, "src/controllers/billing.ts", text('import { PrismaClient } from "@prisma/client";', "export const bill = () => new PrismaClient();"));
      commit(root);
      const report = verify(root);
      assert.equal(report.status, "FAIL");
      assert.deepEqual(invariantFindings(report).map((finding) => [finding.rule, finding.file]), [["no-prisma-in-controllers", "src/controllers/billing.ts"]]);
      assert.equal(report.invariants.filesChecked, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // A pull request without source changes has nothing for a rule to look at; the policy itself is reported.
  {
    const root = makeRepo("gf-inv-pr-docs-", "strict", cleanController);
    try {
      write(root, "README.md", "# docs\n");
      commit(root);
      const docsOnly = verify(root);
      assert.equal(docsOnly.status, "PASS");
      assert.deepEqual(docsOnly.invariants, { rules: [NO_PRISMA, LEDGER_BASELINE], filesChecked: 0, introduced: 0, preExisting: 0, durationMs: docsOnly.invariants.durationMs });

      write(root, "graphflow.policy.json", JSON.stringify({ version: 1, enforcement: "strict", invariants: [NO_PRISMA, { ...NO_SPAWN_AT_ALL, in: "src/**" }] }));
      commit(root);
      const changed = verify(root);
      assert.equal(changed.policyChange.changed, true);
      assert.equal(changed.policyChange.direction, "loosened", "a rule removed loosens, even when another is added");
      assert.ok(changed.policyChange.details.includes("invariant ledger-baseline removed (loosened)"));
      assert.ok(changed.policyChange.details.includes("invariant no-spawn added (tightened)"));
      assert.deepEqual(changed.invariants.rules, [NO_PRISMA, LEDGER_BASELINE], "the base policy's rules ran, not the pull request's");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  // Extensions: registered in code, part of the verdict, and the first to see the attestation.
  const seen: Array<{ digest: string; changed: string[]; rules: number }> = [];
  const unregisterA = registerGateExtension({
    name: "license-check",
    evaluateInvariants: (context) => context.changedFiles.some((file) => file.startsWith("src/"))
      ? [{ severity: "error", message: "no license header", file: "src/ledger.ts", line: 1 }] : [],
    onAttestation: (attestation) => { seen.push({ digest: attestation.contentDigest, changed: attestation.report.changedFiles, rules: attestation.report.invariants.rules.length }); },
  });
  const unregisterB = registerGateExtension({ name: "quiet-one", evaluateInvariants: () => [] });
  try {
    {
      const root = makeRepo("gf-inv-pr-ext-", "advisory", cleanController);
      try {
        breakBoth(root);
        const report = verify(root);
        assert.deepEqual(report.extensions, ["license-check", "quiet-one"], "in registration order");
        const own = report.findings.filter((finding) => finding.kind === "extension-finding");
        assert.deepEqual(own.map((finding) => [finding.rule, finding.severity, finding.blocks, finding.message]), [
          ["ext:license-check", "error", false, "src/ledger.ts:1 no license header [ext:license-check]"],
        ]);
        assert.deepEqual(seen, [{ digest: report.contentDigest, changed: ["src/controllers/order.ts", "src/ledger.ts"], rules: 2 }]);
        assert.equal(prReportDigest(report), seen[0]!.digest, "the hook saw the attestation as written");
        const run = (toSarif(report) as { runs: Array<{ tool: { driver: { rules: Array<{ id: string }> } }; results: Array<{ ruleId: string; ruleIndex: number }> }> }).runs[0]!;
        assert.deepEqual(run.tool.driver.rules.map((rule) => rule.id).slice(-3), ["no-prisma-in-controllers", "ledger-baseline", "ext:license-check"], "one SARIF rule per extension that reported");
        assert.equal(run.tool.driver.rules[run.results.find((result) => result.ruleId === "ext:license-check")!.ruleIndex]?.id, "ext:license-check");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }

    // A hook that fails leaves the gate unable to vouch for the pull request: a configuration error.
    {
      const root = makeRepo("gf-inv-pr-ext-fail-", "advisory", cleanController);
      try {
        write(root, "README.md", "# docs\n");
        commit(root);
        const failing = registerGateExtension({ name: "broken", evaluateInvariants: () => { throw new Error("registry unreachable"); } });
        const report = verify(root);
        failing();
        assert.equal(report.status, "CONFIG_ERROR");
        assert.equal(report.exitCode, 2);
        assert.match(report.findings[0]!.message, /gate extension "broken" failed, so this pull request cannot be verified: registry unreachable/);
        const late = registerGateExtension({ name: "late", onAttestation: () => { throw new Error("sink closed"); } });
        assert.match(verify(root).findings[0]!.message ?? "", /gate extension "late" failed on the attestation: sink closed/);
        late();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    assert.throws(() => registerGateExtension({ name: "not allowed", evaluateInvariants: () => [] }), /needs a name of letters/);
    const replace = registerGateExtension({ name: "quiet-one", evaluateInvariants: () => [] });
    assert.equal(registeredGateExtensions().filter((extension) => extension.name === "quiet-one").length, 1, "a name is registered once");
    replace();
  } finally {
    unregisterA();
    unregisterB();
    assert.deepEqual(registeredGateExtensions(), [], "unregistered leaves nothing behind");
  }
}

// ── Candidate rules: distilled from the history, advice only ──────────────────────
async function mineRules(): Promise<void> {
  // The parser, on git's own `git show --patch -U0` format.
  const raw = [
    "COMMIT:1111111111111111111111111111111111111111\tfeat: not a fix",
    "diff --git a/src/a.ts b/src/a.ts",
    "-import { X } from \"x\";",
    "COMMIT:2222222222222222222222222222222222222222\tfix: one thing",
    "diff --git a/src/b.ts b/src/b.ts",
    "index 0..1 100644",
    "--- a/src/b.ts",
    "+++ b/src/b.ts",
    "@@ -1,0 +1,1 @@",
    "+import { Y } from \"./y.js\";",
    "-import { X } from \"x\";",
    "diff --git a/docs/readme.md b/docs/readme.md",
    "-old text",
    "+new text",
    "COMMIT:3333333333333333333333333333333333333333\tfix: too many files to be one repair",
    ...Array.from({ length: 11 }, (_, i) => [`diff --git a/src/f${i}.ts b/src/f${i}.ts`, `+import { F${i} } from "f${i}";`]).flat(),
  ].join("\n");
  const patches = parseFixPatches(raw);
  assert.deepEqual(patches.map((patch) => [patch.hash.slice(0, 3), patch.file, patch.removed, patch.added]), [
    ["222", "src/b.ts", ['import { X } from "x";'], ['import { Y } from "./y.js";']],
    ...Array.from({ length: 10 }, (_, i) => ["333", `src/f${i}.ts`, [], [`import { F${i} } from "f${i}";`]]),
  ], "only fix commits, only source files, at most ten files per commit");
  assert.equal(isFixSubject("fix: crash on empty input"), true);
  assert.equal(isFixSubject("fix(api): crash"), true);
  assert.equal(isFixSubject("Fixed the leak"), true);
  assert.equal(isFixSubject("[HOTFIX] revert"), true);
  assert.equal(isFixSubject("修复登录失败"), true);
  for (const subject of ["feat: a fixer tool", "fixture: crash sample", "chore: update", "merge fix branch into main", "docs: how to fix"]) {
    assert.equal(isFixSubject(subject), false, subject);
  }

  const root = mkdtempSync(join(tmpdir(), "gf-mine-rules-"));
  try {
    initRepo(root);
    write(root, ".gitignore", ".graphflow/\n");
    write(root, "src/lib/http.ts", text("export function apiFetch(url: string): string {", "  return rawFetch(url);", "}"));
    write(root, "src/api/a.ts", text("export const get = (url: string) => rawFetch(url);"));
    write(root, "src/controllers/order.ts", text('import { PrismaClient } from "@prisma/client";', "export const n = new PrismaClient();"));
    write(root, "src/controllers/cart.ts", text('import { PrismaClient } from "@prisma/client";', "export const m = new PrismaClient();"));
    write(root, "src/hub.ts", "export const hub = 0;\n");
    write(root, "src/leaf.ts", text('import { hub } from "./hub.js";', "export const leaf = hub;"));
    commitAll(root, "base");

    // The same two changes in feature commits: not evidence, the history says they were not repairs.
    write(root, "src/api/b.ts", text("export const get = (url: string) => rawFetch(url);"));
    commitAll(root, "feat: add b");
    write(root, "src/api/b.ts", text('import { apiFetch } from "../lib/http";', "export const get = (url: string) => apiFetch(url);"));
    commitAll(root, "feat: route b through http");
    // A fix that only moves an import keeps it: nothing is suggested.
    write(root, "src/controllers/order.ts", text("export const n = new PrismaClient();", 'import { PrismaClient } from "@prisma/client";'));
    commitAll(root, "fix: tidy order controller");

    write(root, "src/api/a.ts", text('import { apiFetch } from "../lib/http";', "export const get = (url: string) => apiFetch(url);"));
    const fixWrapper = commitAll(root, "fix: route a through the http wrapper");
    write(root, "src/controllers/order.ts", "export const n = 1;\n");
    const fixOrder = commitAll(root, "fix(db): drop the client from the order controller");
    write(root, "src/controllers/cart.ts", "export const m = 1;\n");
    const fixCart = commitAll(root, "修复: 购物车控制器不再直接使用 Prisma");
    for (let round = 1; round <= 5; round++) {
      write(root, "src/hub.ts", `export const hub = ${round};\n`);
      write(root, "src/leaf.ts", text('import { hub } from "./hub.js";', `export const leaf = hub + ${round};`));
      commitAll(root, `chore: together ${round}`);
    }
    const index = getWorkspaceAstIndex(root);
    for (const file of index.getFiles(true)) index.invalidateFile(file);

    const mined = mineRuleCandidates(root, { days: 365 });
    assert.equal(mined.fixCommits, 4, "the three fixes that dropped something, and the one that only moved an import");
    assert.equal(mined.coChangePairs, 1);
    const bySource = new Map(mined.candidates.map((candidate) => [candidate.source, candidate]));
    assert.deepEqual([...bySource.keys()].sort(), ["co-change-import", "fix-adopted-wrapper", "fix-removed-import"]);
    assert.deepEqual(bySource.get("fix-removed-import")?.rule, { kind: "forbidImport", in: "src/controllers/**", from: "@prisma/client" });
    assert.deepEqual(bySource.get("fix-removed-import")?.commits, [fixOrder.slice(0, 7), fixCart.slice(0, 7)].sort());
    assert.deepEqual(bySource.get("fix-adopted-wrapper")?.rule, { kind: "requireWrapper", in: "src/api/**", call: "rawFetch", wrapper: "src/lib/http.ts" });
    assert.deepEqual(bySource.get("fix-adopted-wrapper")?.commits, [fixWrapper.slice(0, 7)], "the feature commit that made the same change is not cited");
    assert.match(bySource.get("co-change-import")?.reason ?? "", /^src\/leaf\.ts imports src\/hub\.ts, and the two changed together in 6 commit\(s\) \(100%/);
    assert.ok(mined.candidates.every((candidate) => !("id" in candidate.rule)), "a person gives a rule its id");
    assert.deepEqual(mineRuleCandidates(root, { days: 365, minEvidence: 3 }).candidates.map((candidate) => candidate.source), ["co-change-import", "fix-adopted-wrapper"],
      "one repair alone is not enough to suggest a forbidden import");

    const cli = await gateCli("audit-repo", ["--mine-rules", "--days", "365"], root);
    assert.equal(cli.code, 0, cli.err);
    assert.match(cli.err, /^MINE-RULES 3 candidate\(s\): 4 fix commit\(s\), 1 co-change pair\(s\) over 365 day\(s\) in [\d.]+ s\. Advice only/);
    assert.equal(cli.out.split("\n").filter((line) => line.startsWith("CANDIDATE")).length, 3);
    assert.ok(cli.out.includes('  rule: {"id":"<choose-an-id>","kind":"requireWrapper","in":"src/api/**","call":"rawFetch","wrapper":"src/lib/http.ts"}'), cli.out);
    const json = JSON.parse((await gateCli("audit-repo", ["--mine-rules", "--json", "--days", "365"], root)).out);
    assert.equal(json.length, 3);
    assert.ok(json.every((candidate: { rule: { id: string } }) => candidate.rule.id === "<choose-an-id>"));
    assert.equal(existsSync(join(root, "graphflow.policy.json")), false, "advice only: the mining writes nothing, not even a policy");

    // `policy invariants` is how a person confirms a candidate before it becomes a rule.
    write(root, "graphflow.policy.json", JSON.stringify({ version: 1, enforcement: "advisory", invariants: [NO_PRISMA] }));
    const clean = await gateCli("policy", ["invariants"], root);
    assert.equal(clean.code, 0, clean.err + clean.out);
    assert.match(clean.out, /INVARIANTS 1 rule\(s\) over 2 file\(s\): 0 violation\(s\)/);
    assert.match(clean.out, /  OK    no-prisma-in-controllers  Files matching "src\/controllers\/\*\*" do not import "@prisma\/client"\./);
    write(root, "src/controllers/pay.ts", text('import { PrismaClient } from "@prisma/client";', "export const pay = new PrismaClient();"));
    // The index tolerates 5 s of stat staleness; the command itself always starts from a fresh process.
    for (const file of index.getFiles(true)) index.invalidateFile(file);
    const dirty = await gateCli("policy", ["invariants"], root);
    assert.equal(dirty.code, 1, "a working tree that violates a rule is not ready to have that rule block");
    assert.match(dirty.out, /  FAIL  no-prisma-in-controllers  1 violation\(s\)\n +src\/controllers\/pay\.ts:1 imports "@prisma\/client"/);
    assert.match((await gateCli("policy", ["check"], root)).out, /invariants \(1\):[\s\S]*- no-prisma-in-controllers Files matching/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // Nothing to mine is not an error, and prints no candidate.
  const empty = mkdtempSync(join(tmpdir(), "gf-mine-empty-"));
  const merged = mkdtempSync(join(tmpdir(), "gf-mine-merged-"));
  const bare = mkdtempSync(join(tmpdir(), "gf-mine-bare-"));
  try {
    initRepo(empty);
    // A history whose only fix-looking subject is a merge: its diff is a whole branch, not one repair.
    initRepo(merged);
    write(merged, "src/controllers/order.ts", text('import { PrismaClient } from "@prisma/client";', "export const n = new PrismaClient();"));
    commitAll(merged, "base");
    git(merged, ["checkout", "-q", "-b", "topic"]);
    write(merged, "src/controllers/order.ts", "export const n = 1;\n");
    commitAll(merged, "work");
    git(merged, ["checkout", "-q", "main"]);
    git(merged, ["merge", "--no-ff", "-q", "-m", "Merge pull request #12 from team/fix-prisma-in-controllers", "topic"]);
    for (const [name, dir] of [["empty", empty], ["merged", merged], ["without git", bare]] as const) {
      const result = await gateCli("audit-repo", ["--mine-rules"], dir);
      assert.equal(result.code, 0, `${name}: ${result.err}`);
      assert.equal(result.out, "", `${name}: no candidate, no output`);
      assert.match(result.err, /MINE-RULES 0 candidate\(s\)/);
      assert.deepEqual(mineRuleCandidates(dir).candidates, [], name);
    }
  } finally {
    for (const dir of [empty, merged, bare]) rmSync(dir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await editGate();
  await verifyPr();
  await mineRules();
  console.log(`PASS v5 architecture invariants: four rule kinds, policy syntax, proposed writes, gf_edit gate, verify-pr + SARIF + extensions, candidate mining; ${workspaceRun}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
