/**
 * v5 M4: offline repository audit — where a change lands hardest and what has no test.
 *
 * Standalone: `npx tsx tests/audit-repo.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { auditRepository, formatAuditHtml, formatAuditMarkdown, type RepoAudit } from "../src/audit-repo.js";
import { runGateCli } from "../src/gate-cli.js";
import { getWorkspaceAstIndex } from "../src/slicer.js";

const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = process.env): void => {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
};

const write = (root: string, relPath: string, content: string): void => {
  mkdirSync(dirname(join(root, relPath)), { recursive: true });
  writeFileSync(join(root, relPath), content, "utf8");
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

function buildWorkspace(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  write(root, ".gitignore", ".graphflow/\n");
  write(root, "src/hub.ts", "export function hub(): number {\n  return 1;\n}\n");
  write(root, "src/quiet.ts", "export function quiet(): number {\n  return 0;\n}\n");
  write(root, "src/lone.ts", "export const lone = 3;\n");
  for (let i = 1; i <= 4; i += 1) {
    write(root, `src/c${i}.ts`, `import { quiet } from './quiet.js';\n\nexport const v${i} = quiet();\n`);
  }
  write(root, "tests/hub.test.ts", "import assert from 'node:assert/strict';\nimport { hub } from '../src/hub.js';\n\nassert.equal(hub(), 1);\n");
  // Not production code: a tooling script is neither ranked nor counted as a blind spot.
  write(root, "scripts/tool.ts", "export function tool(): void {}\n");
  return root;
}

async function auditedRepo(): Promise<void> {
  const root = buildWorkspace("gf-audit-");
  try {
    git(root, ["init", "-q"]);
    git(root, ["config", "user.email", "audit@example.com"]);
    git(root, ["config", "user.name", "GraphFlow audit test"]);
    git(root, ["config", "commit.gpgsign", "false"]);
    // History is dated monotonically, as real histories are: `git log --since` walks commits
    // in date order and stops at the first one older than the window.
    const longAgo = new Date(Date.now() - 300 * 86_400_000).toISOString();
    const old = { ...process.env, GIT_AUTHOR_DATE: longAgo, GIT_COMMITTER_DATE: longAgo };
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "base"], old);
    for (let round = 1; round <= 3; round += 1) {
      write(root, "src/quiet.ts", `export function quiet(): number {\n  return ${1 + round};\n}\n`);
      write(root, "src/c1.ts", `import { quiet } from './quiet.js';\n\nexport const v1 = quiet() + ${round};\n`);
      git(root, ["add", "-A"]);
      git(root, ["commit", "-q", "-m", `quiet ${round}`], old);
    }
    // A change to the covered file and its test, today.
    write(root, "src/hub.ts", "export function hub(): number {\n  return 7;\n}\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "hub"]);
    write(root, "tests/hub.test.ts", "import assert from 'node:assert/strict';\nimport { hub } from '../src/hub.js';\n\nassert.equal(hub(), 7);\n");
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "test follows"]);
    // The index was built on the very first files; every later write needs to be seen.
    const index = getWorkspaceAstIndex(root);
    for (const file of index.getFiles(true)) index.invalidateFile(file);

    const audit = auditRepository(root, { days: 365 });
    assert.equal(audit.days, 365);
    assert.equal(audit.filesAudited, 7, "tests and tooling scripts are not production files");
    assert.equal(audit.testFiles, 1);
    assert.equal(audit.coveredFiles, 1, "src/hub.ts is imported by a test");
    assert.equal(audit.untestedFiles, 6);

    // The riskiest symbol is the untested one with the most call sites behind it.
    const top = audit.riskiest[0];
    assert.equal(top?.file, "src/quiet.ts");
    assert.equal(top?.symbol, "quiet");
    assert.equal(top?.callSites, 4);
    assert.equal(top?.callSites, (top?.provenCallSites ?? 0) + (top?.typedCallSites ?? 0) + (top?.heuristicCallSites ?? 0), "the tiers add up");
    assert.equal(top?.blindSpot, true);
    assert.equal(top?.tests, 0);
    const hubRow = audit.riskiest.find((row) => row.symbol === "hub");
    assert.equal(hubRow?.blindSpot, false);
    assert.equal(hubRow?.tests, 1);

    // History is reported for source files that still exist.
    assert.deepEqual(audit.hotspots.slice(0, 2).map((row) => `${row.file}:${row.commitCount}`), ["src/c1.ts:4", "src/quiet.ts:4"]);
    assert.ok(audit.hotspots.every((row) => row.file.startsWith("src/")), "readmes and changelogs are not change risk");
    const pair = audit.coChangePairs.find((row) => row.fileA === "src/c1.ts" && row.fileB === "src/quiet.ts");
    assert.equal(pair?.coCommitCount, 4);
    assert.equal(pair?.confidence, 1);
    assert.equal(audit.commitsScanned, 6);

    // Blind spots are ranked by the call sites of their exports; commits come from git.
    assert.deepEqual(audit.blindSpots.map((spot) => spot.file), ["src/quiet.ts", "src/c1.ts", "src/c2.ts", "src/c3.ts", "src/c4.ts", "src/lone.ts"]);
    assert.deepEqual(audit.blindSpots.slice(0, 2).map((spot) => spot.callSites), [4, 0]);
    assert.equal(audit.blindSpots[0]?.commits, 4);
    assert.equal(audit.blindSpots[0]?.symbols, 1);

    // The day window reaches the miner: only today's two commits are inside 30 days.
    const recent = auditRepository(root, { days: 30 });
    assert.equal(recent.commitsScanned, 2);
    assert.deepEqual(recent.hotspots.map((row) => `${row.file}:${row.commitCount}`), ["src/hub.ts:1"]);
    assert.deepEqual(recent.coChangePairs, [], "today's commits each touch one production file");

    const markdown = formatAuditMarkdown(audit);
    assert.match(markdown, /\*\*6 of 7 production files are not imported by any test\.\*\*/);
    assert.match(markdown, /\| 1 \| `src\/quiet\.ts#quiet` \| 4 \|/);
    assert.match(markdown, /## Blind spots: risky and untested/);
    assert.match(markdown, /`src\/c1\.ts`<br>`src\/quiet\.ts` \| 4 \| 100%/);
    assert.doesNotMatch(markdown, /scripts\/tool\.ts|tests\/hub\.test\.ts#/);

    const html = formatAuditHtml(audit);
    assert.match(html, /<title>GraphFlow repository audit<\/title>/);
    assert.match(html, /src\/quiet\.ts#quiet/);
    assert.match(html, /6 of 7 production files/);
    assert.match(html, /<em>none<\/em>/, "a blind spot's test count is rendered, not dropped");

    // ── CLI ──────────────────────────────────────────────────────────────────────
    const report = await gateCli("audit-repo", [], root);
    assert.equal(report.code, 0, report.err);
    assert.match(report.out, /# GraphFlow repository audit/);

    const asJson = await gateCli("audit-repo", ["--json"], root);
    assert.equal(asJson.code, 0);
    assert.equal((JSON.parse(asJson.out) as RepoAudit).riskiest[0]?.symbol, "quiet");

    const out = join(root, ".graphflow", "out");
    const files = await gateCli("audit-repo", ["--out", join(out, "report.md"), "--out-html", join(out, "report.html")], root);
    assert.equal(files.code, 0, files.err);
    assert.match(readFileSync(join(out, "report.md"), "utf8"), /# GraphFlow repository audit/);
    assert.match(readFileSync(join(out, "report.html"), "utf8"), /<table>/);

    assert.equal((await gateCli("audit-repo", ["--days", "soon"], root)).code, 2, "the window must be a number of days");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// A workspace without git is audited on the AST alone.
function workspaceWithoutGit(): void {
  const root = buildWorkspace("gf-audit-nogit-");
  try {
    const audit = auditRepository(root);
    assert.equal(audit.commitsScanned, 0);
    assert.deepEqual(audit.hotspots, []);
    assert.deepEqual(audit.coChangePairs, []);
    assert.equal(audit.riskiest[0]?.symbol, "quiet");
    assert.match(formatAuditMarkdown(audit), /0 commits over the last 90 days/);
    assert.match(formatAuditMarkdown(audit), /\| — \| no pair changed together often enough \| \| \|/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await auditedRepo();
  workspaceWithoutGit();
  console.log("PASS v5 repository audit: blast radius, evidence tiers, git history, blind spots, reports and CLI");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
