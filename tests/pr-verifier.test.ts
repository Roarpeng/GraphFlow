/**
 * v5 M3: independent PR verification — the CI trust anchor.
 *
 * Builds real git repositories and verifies the three pull requests the dev guide asks for
 * (a broken exported signature, a policy loosened in the PR, a docs-only change), plus
 * protected paths, a real test run driven by the base policy, configuration errors, the
 * SARIF log, the attestation digest and the `verify-pr` command.
 *
 * Standalone: `npx tsx tests/pr-verifier.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGateCli } from "../src/gate-cli.js";
import {
  formatPrCard,
  formatPrSummary,
  parseArity,
  readAttestation,
  verifyPullRequest,
  type PrVerificationReport,
} from "../src/pr-verifier.js";
import { GATE_RULES, toSarif } from "../src/sarif-exporter.js";
import { getWorkspaceAstIndex } from "../src/slicer.js";

const git = (cwd: string, args: string[]): void => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
};

const write = (root: string, relPath: string, content: string): void => {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content, "utf8");
};

/** A committed `main` holding `files` and `policy`, with a fresh `pr` branch checked out. */
function makeRepo(prefix: string, files: Record<string, string>, policy?: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "gate@example.com"]);
  git(root, ["config", "user.name", "GraphFlow gate test"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["checkout", "-q", "-b", "main"]);
  write(root, ".gitignore", ".graphflow/\n");
  for (const [relPath, content] of Object.entries(files)) write(root, relPath, content);
  if (policy !== undefined) write(root, "graphflow.policy.json", policy);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "base"]);
  git(root, ["checkout", "-q", "-b", "pr"]);
  return root;
}

const commit = (root: string, message: string): void => {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", message]);
};

/** A second spelling of `target`: a junction on Windows, a symbolic link elsewhere. */
const aliasOf = (target: string): string => {
  const link = `${target}-alias`;
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  return link;
};

/** Remove a link without following it to its target. */
const removeAlias = (link: string): void => {
  try {
    unlinkSync(link);
  } catch {
    try {
      rmSync(link, { force: true });
    } catch {
      // already gone
    }
  }
};

/** The index tolerates 5 s of stat staleness; a test switches branches inside that window. */
function refreshIndex(root: string): void {
  const index = getWorkspaceAstIndex(root);
  for (const file of index.getFiles(true)) index.invalidateFile(file);
}

const verify = (root: string, options: Parameters<typeof verifyPullRequest>[1] = {}): PrVerificationReport => {
  refreshIndex(root);
  return verifyPullRequest(root, { baseRef: "main", ...options });
};

type RuleKind = keyof typeof GATE_RULES;
const findingsOf = (report: PrVerificationReport, kind: RuleKind): PrVerificationReport["findings"] =>
  report.findings.filter((finding) => finding.kind === kind);
const locationsOf = (report: PrVerificationReport, kind: RuleKind): string[] =>
  findingsOf(report, kind).map((finding) => `${finding.file ?? ""}:${finding.line ?? 0}`);

/** A report as Code Scanning reads it: one run, its results and where each of them stands. */
const sarifOf = (report: PrVerificationReport) => toSarif(report) as {
  runs: Array<{
    results: Array<{ ruleId: string; locations?: Array<{ physicalLocation: { artifactLocation: { uri: string }; region: Record<string, number> } }> }>;
    properties: Record<string, unknown>;
  }>;
};

const HUB = "export function greet(name: string): string {\n  return `hello ${name}`;\n}\n";
const caller = (name: string): string => `import { greet } from './hub.js';\n\nexport const ${name} = greet('${name}');\n`;
const TS_TEST = "import assert from 'node:assert/strict';\nimport { greet } from '../src/hub.js';\n\nassert.equal(greet('x'), 'hello x');\n";
const TS_FILES = { "src/hub.ts": HUB, "src/a.ts": caller("a"), "src/b.ts": caller("b"), "tests/hub.test.ts": TS_TEST };
const STRICT_POLICY = JSON.stringify({
  version: 1, enforcement: "strict",
  blastRadius: { warnCallSites: 5, elicitCallSites: 10, blockCallSites: 20 },
  tests: { requireAffectedTestsOnPr: true },
});

let broken: PrVerificationReport | undefined;

// ── 1. A PR that breaks an exported signature and tries to loosen the policy ───────
{
  const root = makeRepo("gf-pr-break-", TS_FILES, STRICT_POLICY);
  try {
    write(root, "src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    // The pull request switches the gate off. It must not help: the base policy judges it.
    write(root, "graphflow.policy.json", JSON.stringify({ version: 1, enforcement: "advisory" }));
    commit(root, "pr");

    const report = verify(root);
    broken = report;
    assert.equal(report.status, "FAIL");
    assert.equal(report.exitCode, 1);
    assert.equal(report.enforcement, "strict", "judged by the base-branch policy");
    assert.equal(report.policySource, "base-branch");
    assert.deepEqual(report.changedFiles.sort(), ["graphflow.policy.json", "src/hub.ts"]);

    // The exact call sites that no longer match the signature: both callers and the test.
    assert.deepEqual(locationsOf(report, "call-site-arity-mismatch"), ["src/a.ts:3", "src/b.ts:3", "tests/hub.test.ts:4"]);
    assert.ok(findingsOf(report, "call-site-arity-mismatch").every((finding) => finding.blocks));
    assert.match(findingsOf(report, "call-site-arity-mismatch")[0]?.message ?? "", /calls greet with 1 argument\(s\); src\/hub\.ts declares 2 \(2 required\)/);
    assert.equal(report.blastRadius.maxCallSites, 3);
    assert.equal(report.blastRadius.symbols[0]?.symbol, "greet");
    assert.equal(report.blastRadius.totalCallSites, 3);

    // Tests: routed from the diff, required by the policy, not run here.
    assert.deepEqual(report.tests.affectedTests, ["tests/hub.test.ts"]);
    assert.equal(report.tests.run, false);
    assert.ok(findingsOf(report, "affected-tests-not-run").some((finding) => finding.blocks), "strict requires a recorded run");

    // The policy change is reported, never applied.
    assert.equal(report.policyChange.changed, true);
    assert.equal(report.policyChange.direction, "loosened");
    assert.ok(report.policyChange.details.some((detail) => detail.startsWith("enforcement strict → advisory")), report.policyChange.details.join("; "));
    assert.ok(findingsOf(report, "policy-changed-in-pr").length === 1);

    // Attestation facts.
    assert.equal(report.mergeBase, report.baseCommit);
    assert.match(report.headCommit, /^[0-9a-f]{40}$/);
    assert.match(report.headTree, /^[0-9a-f]{40}$/);
    assert.equal(report.dirtyWorktree, false);
    assert.match(report.contentDigest, /^sha256:[0-9a-f]{64}$/);
    assert.ok(report.index.files >= 4, `${report.index.files} files indexed`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 1b. The same pull request, from a checkout reached through an alias ─────────────
// macOS reaches its temporary directory through `/var`, GitHub's Windows runners spell it
// `RUNNER~1`, and `git rev-parse --show-toplevel` prints the physical path in both. The
// policy path once came out of comparing it with the caller's spelling: it left the
// repository, no base policy was found, and a strict policy that had to fail the pull
// request passed it.
{
  const root = makeRepo("gf-pr-alias-", TS_FILES, STRICT_POLICY);
  const alias = aliasOf(root);
  try {
    write(root, "src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    write(root, "graphflow.policy.json", JSON.stringify({ version: 1, enforcement: "advisory" }));
    commit(root, "pr");
    const report = verify(alias);
    assert.equal(report.status, "FAIL", "the base policy was read, not presumed missing");
    assert.equal(report.enforcement, "strict");
    assert.equal(report.policySource, "base-branch");
    assert.equal(findingsOf(report, "policy-missing").length, 0);
    assert.equal(report.policyChange.changed, true, "the loosened policy was compared with the base one");
    assert.deepEqual(locationsOf(report, "call-site-arity-mismatch"), ["src/a.ts:3", "src/b.ts:3", "tests/hub.test.ts:4"]);
  } finally {
    removeAlias(alias);
    rmSync(root, { recursive: true, force: true });
  }

  // A workspace that is one package of the repository: paths stay relative to it and
  // scoped to it, whichever way the caller spelled it.
  const nested = makeRepo("gf-pr-nested-", {
    "README.md": "# Monorepo\n",
    "packages/app/graphflow.policy.json": STRICT_POLICY,
    "packages/app/src/hub.ts": HUB,
    "packages/app/src/a.ts": caller("a"),
    "packages/app/tests/hub.test.ts": TS_TEST,
  });
  const app = join(nested, "packages", "app");
  const appAlias = aliasOf(app);
  try {
    write(nested, "packages/app/src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    write(nested, "README.md", "# Monorepo, edited outside the package\n");
    commit(nested, "pr");
    const report = verify(appAlias);
    assert.equal(report.status, "FAIL");
    assert.equal(report.enforcement, "strict", "the package's own policy judges its pull request");
    assert.deepEqual(report.changedFiles, ["src/hub.ts"], "relative to the package, and only its files");
    assert.deepEqual(report.tests.affectedTests, ["tests/hub.test.ts"]);
    assert.deepEqual(locationsOf(report, "call-site-arity-mismatch"), ["src/a.ts:3", "tests/hub.test.ts:4"]);
  } finally {
    removeAlias(appAlias);
    rmSync(nested, { recursive: true, force: true });
  }
}

// ── 2. Advisory enforcement reports the same facts and never fails ────────────────
{
  const root = makeRepo("gf-pr-advisory-", TS_FILES, JSON.stringify({
    version: 1, enforcement: "advisory",
    blastRadius: { blockCallSites: 1 }, tests: { requireAffectedTestsOnPr: true },
  }));
  try {
    write(root, "src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    commit(root, "pr");
    const report = verify(root);
    assert.equal(report.status, "PASS");
    assert.equal(report.exitCode, 0);
    assert.ok(report.findings.length > 0, "the facts are still reported");
    assert.ok(report.findings.every((finding) => !finding.blocks), "nothing blocks under advisory");
    assert.ok(findingsOf(report, "call-site-arity-mismatch").every((finding) => finding.severity === "error"));
    assert.ok(findingsOf(report, "blast-radius-threshold").some((finding) => finding.severity === "error"), "a BLOCK threshold is reported as an error-level finding");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 3. A docs-only PR: nothing affected, nothing to report ────────────────────────
{
  const root = makeRepo("gf-pr-docs-", TS_FILES, STRICT_POLICY);
  try {
    write(root, "README.md", "# Docs only\n");
    commit(root, "pr");
    const report = verify(root);
    assert.equal(report.status, "PASS");
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.changedFiles, ["README.md"]);
    assert.deepEqual(report.tests.affectedTests, []);
    assert.deepEqual(report.findings, []);
    assert.equal(report.policyChange.changed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 4. Protected paths ────────────────────────────────────────────────────────────
{
  const root = makeRepo("gf-pr-protected-", { ...TS_FILES, LICENSE: "MIT\n" }, JSON.stringify({
    version: 1, enforcement: "strict",
    protectedPaths: [{ pattern: "LICENSE", action: "block" }, { pattern: "src/auth/**", action: "elicit" }],
  }));
  try {
    write(root, "LICENSE", "Apache-2.0\n");
    write(root, "src/auth/session.ts", "export const session = 1;\n");
    commit(root, "pr");
    const report = verify(root);
    assert.equal(report.status, "FAIL");
    const protectedFindings = findingsOf(report, "policy-protected-path");
    assert.equal(protectedFindings.length, 2);
    const licence = protectedFindings.find((finding) => finding.file === "LICENSE");
    const session = protectedFindings.find((finding) => finding.file === "src/auth/session.ts");
    assert.equal(licence?.blocks, true, "a block rule fails the gate");
    assert.equal(licence?.severity, "error");
    assert.equal(session?.blocks, false, "an elicit rule asks for a human, it does not block CI");
    assert.match(session?.message ?? "", /reviewer's approval is the human confirmation/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // Deleting a protected file is a change to it.
  const removed = makeRepo("gf-pr-protected-rm-", { ...TS_FILES, LICENSE: "MIT\n" }, JSON.stringify({
    version: 1, enforcement: "strict", protectedPaths: [{ pattern: "LICENSE", action: "block" }],
  }));
  try {
    rmSync(join(removed, "LICENSE"));
    commit(removed, "pr");
    const report = verify(removed);
    assert.equal(report.status, "FAIL");
    assert.deepEqual(locationsOf(report, "policy-protected-path"), ["LICENSE:0"]);
  } finally {
    rmSync(removed, { recursive: true, force: true });
  }
}

// ── 5. A real test run, with the command the base policy names ────────────────────
{
  const JS_FILES = {
    "package.json": JSON.stringify({ name: "gate-fixture", type: "module" }),
    "src/hub.js": "export function greet(name) {\n  return 'hello ' + name;\n}\n",
    "src/a.js": "import { greet } from './hub.js';\n\nexport const a = greet('a');\n",
    "tests/hub.test.js": "import { greet } from '../src/hub.js';\n\nif (greet('x') !== 'hello x') {\n  console.error('greet is broken');\n  process.exit(1);\n}\n",
  };
  const RUN_POLICY = JSON.stringify({
    version: 1, enforcement: "strict", tests: { requireAffectedTestsOnPr: true, command: "node {tests}" },
  });
  const failing = makeRepo("gf-pr-tests-fail-", JS_FILES, RUN_POLICY);
  try {
    write(failing, "src/hub.js", "export function greet(name) {\n  return 'hi ' + name;\n}\n");
    commit(failing, "pr");
    const report = verify(failing, { runTests: true });
    assert.equal(report.tests.run, true);
    assert.equal(report.tests.command, "node tests/hub.test.js", "`{tests}` is replaced by the affected test files");
    assert.equal(report.tests.exitCode, 1);
    assert.equal(report.tests.status, "FAIL");
    assert.match(report.tests.failureFingerprint ?? "", /^sha256:/);
    assert.equal(report.status, "FAIL");
    const failed = findingsOf(report, "affected-tests-failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?.blocks, true);
    assert.equal(findingsOf(report, "affected-tests-not-run").length, 0);
  } finally {
    rmSync(failing, { recursive: true, force: true });
  }

  const passing = makeRepo("gf-pr-tests-pass-", JS_FILES, RUN_POLICY);
  try {
    // The PR changes behaviour and updates the test with it.
    write(passing, "src/hub.js", "export function greet(name) {\n  return 'hi ' + name;\n}\n");
    write(passing, "tests/hub.test.js", JS_FILES["tests/hub.test.js"]!.replace("'hello x'", "'hi x'"));
    commit(passing, "pr");
    const report = verify(passing, { runTests: true });
    assert.equal(report.tests.exitCode, 0);
    assert.equal(report.tests.status, "PASS");
    assert.equal(report.status, "PASS");
    assert.deepEqual(report.findings, []);
  } finally {
    rmSync(passing, { recursive: true, force: true });
  }
}

// ── 6. Configuration errors exit 2, whatever the enforcement ─────────────────────
{
  const root = makeRepo("gf-pr-config-", TS_FILES, STRICT_POLICY);
  try {
    const unknownBase = verifyPullRequest(root, { baseRef: "no-such-ref" });
    assert.equal(unknownBase.status, "CONFIG_ERROR");
    assert.equal(unknownBase.exitCode, 2);
    assert.equal(findingsOf(unknownBase, "configuration-error").length, 1);
    assert.match(unknownBase.findings[0]?.message ?? "", /git merge-base no-such-ref HEAD failed/);

    assert.equal(verifyPullRequest(root, { baseRef: "-rf" }).exitCode, 2, "a ref cannot smuggle in an option");

    const invalidPolicy = makeRepo("gf-pr-config-policy-", TS_FILES, "{ broken");
    try {
      // The policy asked for strict enforcement, so the gate must not quietly run on defaults.
      const report = verifyPullRequest(invalidPolicy, { baseRef: "main" });
      assert.equal(report.status, "CONFIG_ERROR");
      assert.equal(report.exitCode, 2);
      assert.match(report.findings[0]?.message ?? "", /graphflow\.policy\.json on main is invalid/);
    } finally {
      rmSync(invalidPolicy, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 7. No policy on the base branch ───────────────────────────────────────────────
{
  const root = makeRepo("gf-pr-nopolicy-", TS_FILES);
  try {
    write(root, "src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    commit(root, "pr");
    const report = verify(root);
    assert.equal(report.status, "PASS", "advisory defaults report, they never block");
    assert.equal(report.policySource, "missing");
    assert.equal(report.enforcement, "advisory");
    assert.equal(findingsOf(report, "policy-missing").length, 1);
    assert.equal(findingsOf(report, "policy-missing")[0]?.severity, "note");
    assert.equal(findingsOf(report, "test-coverage-blind-spot").length, 0, "a test imports the changed file");

    // Code Scanning refuses the whole SARIF file when one result has no location. With no
    // policy anywhere, this note has no file to stand on: it stays in the report, and the
    // file says how many results it left out.
    const unlocated = sarifOf(report).runs[0]!;
    assert.deepEqual(unlocated.results.map((result) => result.ruleId), ["GF1001", "GF1001", "GF1001"]);
    assert.equal(unlocated.properties.resultsNotLocated, 1);

    // Adding a policy is a tightening, still judged by what the base branch had (nothing).
    write(root, "graphflow.policy.json", STRICT_POLICY);
    commit(root, "pr");
    const tightened = verify(root);
    assert.equal(tightened.status, "PASS");
    assert.equal(tightened.policyChange.changed, true);
    assert.equal(tightened.policyChange.direction, "tightened");
    assert.deepEqual(tightened.policyChange.details, ["the policy file is added"]);
    assert.equal(findingsOf(tightened, "policy-changed-in-pr").length, 1);

    // The file is in the pull request now, so both policy findings stand on it.
    const located = sarifOf(tightened).runs[0]!;
    assert.deepEqual(
      located.results
        .filter((result) => result.ruleId === "GF1007" || result.ruleId === "GF1008")
        .map((result) => `${result.ruleId} ${result.locations?.[0]?.physicalLocation.artifactLocation.uri}:${result.locations?.[0]?.physicalLocation.region.startLine}`),
      ["GF1007 graphflow.policy.json:1", "GF1008 graphflow.policy.json:1"],
    );
    assert.equal(located.properties.resultsNotLocated, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 8. A changed source file no test imports ──────────────────────────────────────
{
  const root = makeRepo("gf-pr-blind-", { "src/hub.ts": HUB, "src/a.ts": caller("a") }, STRICT_POLICY);
  try {
    write(root, "src/hub.ts", HUB.replace("hello", "hi"));
    commit(root, "pr");
    const report = verify(root);
    const blind = findingsOf(report, "test-coverage-blind-spot");
    assert.equal(blind.length, 1);
    assert.equal(blind[0]?.severity, "warning");
    assert.match(blind[0]?.message ?? "", /1 changed source file\(s\), and no test imports it within 6 hop/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 9. Parameter lists ────────────────────────────────────────────────────────────
{
  assert.deepEqual(parseArity("export function f(a: number, b: string): void {"), { total: 2, required: 2, rest: false });
  assert.deepEqual(parseArity("export function f(token: string, limit = 3, flag?: boolean): boolean {"),
    { total: 3, required: 1, rest: false });
  assert.deepEqual(parseArity("function run(...args: string[]) {"), { total: 1, required: 0, rest: true });
  assert.deepEqual(parseArity("export const add = (a: number, b: number) => a + b;"), { total: 2, required: 2, rest: false });
  // Nested groups never leak their own markers: `b = 1` is a member default, `=>` is a function type.
  assert.deepEqual(parseArity("function g(cb: () => void, { a, b = 1 }: Opts, map: Map<string, number> = new Map()) {"),
    { total: 3, required: 2, rest: false });
  assert.deepEqual(parseArity("function h(this: Service, id: string) {"), { total: 1, required: 1, rest: false });
  assert.deepEqual(parseArity("function none() {"), { total: 0, required: 0, rest: false });
  assert.deepEqual(parseArity("function py(a, b=1, *args):"), { total: 3, required: 1, rest: true });
  // The trailing comma of a multi-line signature is formatting, not one more parameter.
  assert.deepEqual(parseArity("export function f(\n  a: number,\n  b: string,\n): void {"), { total: 2, required: 2, rest: false });
  assert.deepEqual(parseArity("export function run(\n  rules: string[],\n  target: string,\n  options: { all?: boolean } = {},\n): void {"),
    { total: 3, required: 2, rest: false });
  assert.equal(parseArity("export class Service"), undefined);
  assert.equal(parseArity("function broken(a: string"), undefined, "an unbalanced list is not guessed");
}

// ── 9b. Two false alarms the gate raised on its own release pull request ───────────
{
  // A signature written across lines ends with a comma; its callers are still right.
  const comma = makeRepo("gf-pr-arity-comma-", TS_FILES, STRICT_POLICY);
  try {
    write(comma, "src/hub.ts", "export function greet(\n  name: string,\n  greeting?: string,\n): string {\n  return `hello ${name}`;\n}\n");
    commit(comma, "pr");
    const report = verify(comma);
    assert.equal(report.blastRadius.totalCallSites, 3, "the callers were seen");
    assert.deepEqual(locationsOf(report, "call-site-arity-mismatch"), []);
  } finally {
    rmSync(comma, { recursive: true, force: true });
  }

  // A method that shares the function's name is not a call of it, whatever it passes.
  const METHOD_FILES = {
    "src/hub.ts": HUB,
    "src/use.ts": "import { greet } from './hub.js';\n\nconst counter = { greet: (): number => 1 };\n\nexport const a = counter.greet();\nexport const b = greet('b');\n",
  };
  const method = makeRepo("gf-pr-arity-method-", METHOD_FILES, STRICT_POLICY);
  try {
    write(method, "src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    commit(method, "pr");
    const report = verify(method);
    assert.equal(report.blastRadius.provenCallSites, 1, "`greet('b')` is resolved to the changed function");
    assert.equal(report.blastRadius.heuristicCallSites, 1, "`counter.greet()` is a name match, nothing more");
    assert.deepEqual(locationsOf(report, "call-site-arity-mismatch"), ["src/use.ts:6"]);
  } finally {
    rmSync(method, { recursive: true, force: true });
  }
}

// ── 10. SARIF, card, summary and the attestation digest ───────────────────────────
{
  assert.ok(broken, "scenario 1 produced a report");
  const report = broken;
  const sarif = toSarif(report) as {
    version: string;
    runs: Array<{
      tool: { driver: { name: string; version: string; rules: Array<{ id: string }> } };
      invocations: Array<{ executionSuccessful: boolean; properties: { exitCode: number } }>;
      results: Array<{ ruleId: string; level: string; kind: string; message: { text: string };
        locations?: Array<{ physicalLocation: { artifactLocation: { uri: string }; region?: { startLine: number } } }> }>;
      properties: Record<string, unknown>;
    }>;
  };
  assert.equal(sarif.version, "2.1.0");
  const run = sarif.runs[0]!;
  assert.equal(run.tool.driver.name, "GraphFlow");
  assert.equal(run.tool.driver.rules.length, Object.keys(GATE_RULES).length);
  assert.deepEqual(run.tool.driver.rules.map((rule) => rule.id), Object.values(GATE_RULES).map((rule) => rule.id));
  assert.equal(run.invocations[0]?.executionSuccessful, true);
  assert.equal(run.invocations[0]?.properties.exitCode, 1);
  assert.equal(run.results.length, report.findings.length);
  const arity = run.results.filter((result) => result.ruleId === "GF1001");
  assert.deepEqual(arity.map((result) => result.locations?.[0]?.physicalLocation.region?.startLine), [3, 3, 4]);
  assert.deepEqual(arity.map((result) => result.locations?.[0]?.physicalLocation.artifactLocation.uri), ["src/a.ts", "src/b.ts", "tests/hub.test.ts"]);

  // Code Scanning refused the first SARIF file of this repository's own release pull request:
  // every result needs a location, and a region with all four of its edges.
  for (const result of sarifOf(report).runs[0]!.results) {
    const physical = result.locations?.[0]?.physicalLocation;
    assert.ok(physical?.artifactLocation.uri, `${result.ruleId} names a file`);
    assert.deepEqual(Object.keys(physical.region).sort(), ["endColumn", "endLine", "startColumn", "startLine"], `${result.ruleId} has a whole region`);
    assert.ok(Object.values(physical.region).every((edge) => edge >= 1), `${result.ruleId} has its region inside the file`);
  }
  assert.ok(arity.every((result) => result.level === "error" && result.kind === "fail"));
  assert.equal(run.properties["enforcement"], "strict");
  assert.equal(run.properties["testExitCode"], null);
  // Unique ids per rule kind.
  assert.equal(new Set(Object.values(GATE_RULES).map((rule) => rule.id)).size, Object.keys(GATE_RULES).length);

  const configError = toSarif(verifyPullRequest(process.cwd(), { baseRef: "no-such-ref" })) as {
    runs: Array<{ invocations: Array<{ executionSuccessful: boolean }>; results: unknown[] }>;
  };
  assert.equal(configError.runs[0]?.invocations[0]?.executionSuccessful, false, "a run that could not verify is not presented as a clean one");

  const card = formatPrCard(report);
  assert.match(card, /\*\*FAIL\*\* · enforcement `strict`/);
  assert.match(card, /\| ⚠️ warning \| GF1007 \|/);
  assert.match(card, /\| ❌ error \*\*blocking\*\* \| GF1001 \| `src\/a\.ts:3` \|/);
  assert.match(card, /1 routed, not run \(required\)/);
  assert.match(card, /Policy change: .*enforcement strict → advisory/);
  assert.match(card, /\[!\[Verified by GraphFlow\]\(https:\/\/img\.shields\.io\/badge\//);
  assert.match(formatPrSummary(report), /VERIFY-PR \[FAIL\] main \([0-9a-f]{12}\) -> HEAD/);
  assert.match(formatPrSummary(report), /GF1001 error \[blocking\] src\/a\.ts:3 /);
}

async function cliChecks(): Promise<void> {
  const root = makeRepo("gf-pr-cli-", TS_FILES, STRICT_POLICY);
  const gateCli = async (rest: string[]): Promise<{ code: number; out: string; err: string }> => {
    const out: string[] = [];
    const err: string[] = [];
    const original = { log: console.log, error: console.error };
    console.log = (...parts: unknown[]) => { out.push(parts.map(String).join(" ")); };
    console.error = (...parts: unknown[]) => { err.push(parts.map(String).join(" ")); };
    try {
      return { code: await runGateCli("verify-pr", rest, root), out: out.join("\n"), err: err.join("\n") };
    } finally {
      console.log = original.log;
      console.error = original.error;
    }
  };
  try {
    // ── 11. Nothing to verify is a usage error, distinct from a failed gate ────────
    const usage = await gateCli([]);
    assert.equal(usage.code, 2);
    assert.match(usage.err, /USAGE graphflow verify-pr --base <ref>/);

    write(root, "src/hub.ts", "export function greet(name: string, greeting: string): string {\n  return `${greeting} ${name}`;\n}\n");
    commit(root, "pr");
    refreshIndex(root);

    const out = join(root, ".graphflow", "out");
    const jsonPath = join(out, "attestation.json");
    const sarifPath = join(out, "gate.sarif");
    const mdPath = join(out, "pr-card.md");
    const failed = await gateCli(["--base", "main", "--no-cache", "--format", "md", "--out-json", jsonPath, "--out-sarif", sarifPath, "--out-md", mdPath]);
    assert.equal(failed.code, 1, failed.err);
    assert.match(failed.out, /## GraphFlow PR verification/);
    for (const path of [jsonPath, sarifPath, mdPath]) assert.ok(existsSync(path), `${path} written`);

    const attestation = readAttestation(jsonPath);
    assert.equal(attestation.intact, true, "the digest matches the artifact as written");
    assert.equal(attestation.report.status, "FAIL");
    assert.equal(attestation.report.blastRadius.symbols[0]?.symbol, "greet");

    const edited = JSON.parse(readFileSync(jsonPath, "utf8")) as PrVerificationReport;
    edited.status = "PASS";
    edited.findings = [];
    writeFileSync(jsonPath, JSON.stringify(edited, null, 2));
    assert.equal(readAttestation(jsonPath).intact, false, "an edited attestation no longer matches its digest");

    const sarif = JSON.parse(readFileSync(sarifPath, "utf8")) as { version: string; runs: Array<{ results: unknown[] }> };
    assert.equal(sarif.version, "2.1.0");
    assert.ok(sarif.runs[0]!.results.length > 0);
    assert.match(readFileSync(mdPath, "utf8"), /Verified by GraphFlow/);

    const json = await gateCli(["--base", "main", "--format", "json"]);
    assert.equal(json.code, 1);
    assert.equal((JSON.parse(json.out) as PrVerificationReport).status, "FAIL");

    // The same PR on its own, judged on its own base: still a failure, with the same head.
    const text = await gateCli(["--base", "main"]);
    assert.equal(text.code, 1);
    assert.match(text.out, /VERIFY-PR \[FAIL\]/);
    assert.match(text.out, /GF1001 error \[blocking\] src\/a\.ts:3 /);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await cliChecks();
  console.log("PASS v5 PR verification: base-branch policy, blast radius, arity, test run, SARIF, attestation and CLI");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
