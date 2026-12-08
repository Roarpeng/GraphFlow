/**
 * GraphFlow v5 — Offline repository audit (`src/audit-repo.ts`)
 *
 * `graphflow audit-repo` answers one question for a repository that has not adopted the
 * gate yet: where does a change land hardest, and which of those places has no test? It is
 * the adoption entry point of the change gate, and it runs entirely on this machine: the AST
 * index, the blast radius, the test router and `git log`. Nothing leaves it.
 *
 * Three independent inputs:
 *   blast radius   what a change can break today, with the evidence tier of each call site;
 *   git history    what changed often, and what changed together (`git-miner.ts`);
 *   the test graph which of those files any test imports at all.
 *
 * `--mine-rules` (opt-in) reads the same history for candidate architecture invariants:
 * imports that fix commits removed, wrappers that fix commits adopted, and direct imports
 * between files that always change together. It prints advice and writes nothing.
 */
import { analyzeSourceFile, resolveRelativeImportPath } from "./ast-engine.js";
import { computeBlastRadius } from "./blast-radius.js";
import { isTestFilePath, resolveAffectedTests } from "./dehydrator.js";
import { mineGitCoChangeHistory, readFixCommitPatches, type FixPatch, type GitCoChangePair, type GitHotspot } from "./git-miner.js";
import { importBindings } from "./invariants.js";
import type { InvariantRule } from "./policy-engine.js";
import { getWorkspaceAstIndex } from "./slicer.js";
import { PACKAGE_VERSION } from "./version.js";

export interface AuditSymbolRisk {
  file: string;
  symbol: string;
  callSites: number;
  provenCallSites: number;
  typedCallSites: number;
  heuristicCallSites: number;
  /** Test files a change to the file routes to. */
  tests: number;
  /** True when no test imports the file within the routing depth. */
  blindSpot: boolean;
}

export interface AuditBlindSpot {
  file: string;
  /** Summed call sites of the file's exported symbols. */
  callSites: number;
  symbols: number;
  commits: number;
}

export interface RepoAudit {
  rootDir: string;
  days: number;
  graphflowVersion: string;
  /** Source files the index knows, tests included. */
  sourceFiles: number;
  testFiles: number;
  filesAudited: number;
  symbolsAudited: number;
  commitsScanned: number;
  hotspots: GitHotspot[];
  coChangePairs: GitCoChangePair[];
  /** Exported symbols with the most call sites, most proven evidence first on a tie. */
  riskiest: AuditSymbolRisk[];
  /** Production files no test imports, most exported call sites first. */
  blindSpots: AuditBlindSpot[];
  /** Production files with, and without, a test that imports them. */
  coveredFiles: number;
  untestedFiles: number;
  durationMs: number;
}

export interface AuditOptions {
  /** Window of the git history to mine (default 90 days). */
  days?: number;
  maxFiles?: number;
  maxSymbolsPerFile?: number;
  /** Rows kept per table in the report (default 15). */
  top?: number;
}

/** Trees that are not production code: a change there is not what the audit is about. */
const NON_PRODUCTION_PREFIXES = [
  "tests/", "test/", "__tests__/", "spec/", "benchmarks/", "scripts/", "dist/", "build/", "out/", "examples/", "node_modules/",
];

const isProductionFile = (relPath: string): boolean =>
  !isTestFilePath(relPath) && !NON_PRODUCTION_PREFIXES.some((prefix) => relPath.startsWith(prefix));

/**
 * Audit one repository. Never throws for a missing git history (a fresh clone without
 * commits is audited on the AST alone); the git part of the report is then empty.
 */
export function auditRepository(rootDir: string, options: AuditOptions = {}): RepoAudit {
  const started = Date.now();
  const days = options.days ?? 90;
  const top = options.top ?? 15;
  const index = getWorkspaceAstIndex(rootDir);
  const allFiles = index.getFiles();
  const production = allFiles.filter(isProductionFile);
  const mined = mineGitCoChangeHistory(rootDir, { days });

  const symbolByKey = new Map<string, AuditSymbolRisk>();
  const blindSpots: AuditBlindSpot[] = [];
  let coveredFiles = 0;
  let untestedFiles = 0;
  let filesAudited = 0;
  let symbolsAudited = 0;

  for (const file of production.slice(0, options.maxFiles ?? 600)) {
    const analysis = index.getFileAnalysis(file);
    if (!analysis) continue;
    filesAudited += 1;
    const tests = resolveAffectedTests(rootDir, [file]).affectedTests.length;
    if (tests === 0) untestedFiles += 1;
    else coveredFiles += 1;

    let fileCallSites = 0;
    let fileSymbols = 0;
    const exported = analysis.ast.symbols.filter((symbol) => symbol.exported).slice(0, options.maxSymbolsPerFile ?? 60);
    for (const symbol of exported) {
      const query = symbol.parentClass ? `${symbol.parentClass}.${symbol.name}` : symbol.name;
      const blast = computeBlastRadius(index, file, query, 0);
      symbolsAudited += 1;
      fileSymbols += 1;
      fileCallSites += blast.totalCallSites;
      // Overloads share a name: one row, the widest declaration.
      const key = `${file}#${query}`;
      const previous = symbolByKey.get(key);
      if (previous && previous.callSites >= blast.totalCallSites) continue;
      symbolByKey.set(key, {
        file, symbol: query, callSites: blast.totalCallSites,
        provenCallSites: blast.provenCallSites, typedCallSites: blast.typedCallSites, heuristicCallSites: blast.heuristicCallSites,
        tests, blindSpot: tests === 0,
      });
    }
    if (tests === 0) {
      blindSpots.push({ file, callSites: fileCallSites, symbols: fileSymbols, commits: mined.fileCommits[file] ?? 0 });
    }
  }

  const riskiest = [...symbolByKey.values()]
    .sort((a, b) => b.callSites - a.callSites || b.provenCallSites - a.provenCallSites || a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol))
    .slice(0, top);
  blindSpots.sort((a, b) => b.callSites - a.callSites || b.commits - a.commits || a.file.localeCompare(b.file));

  // History is reported for the source files that still exist: changelogs, readmes and
  // deleted paths say nothing about where a change lands today.
  const inTree = new Set(production);
  const hotspots: GitHotspot[] = Object.entries(mined.fileCommits)
    .filter(([file]) => inTree.has(file))
    .map(([file, commitCount]) => ({ file, commitCount }))
    .sort((a, b) => b.commitCount - a.commitCount || a.file.localeCompare(b.file));

  return {
    rootDir, days, graphflowVersion: PACKAGE_VERSION,
    sourceFiles: allFiles.length, testFiles: allFiles.filter(isTestFilePath).length,
    filesAudited, symbolsAudited, commitsScanned: mined.commitsScanned,
    hotspots: hotspots.slice(0, top),
    coChangePairs: mined.coChangePairs.filter((pair) => inTree.has(pair.fileA) && inTree.has(pair.fileB)).slice(0, top),
    riskiest, blindSpots: blindSpots.slice(0, top), coveredFiles, untestedFiles,
    durationMs: Date.now() - started,
  };
}

// ── Candidate rules (`audit-repo --mine-rules`) ───────────────────────────────────

export type RuleCandidateSource = "fix-removed-import" | "fix-adopted-wrapper" | "co-change-import";

/** A rule the history points at. Advice: a person confirms it on the repository before it enters the policy. */
export interface RuleCandidate {
  kind: "forbidImport" | "requireWrapper";
  /** The rule without its id. Give it one, run `graphflow policy invariants`, then add it to `invariants`. */
  rule: Omit<InvariantRule, "id">;
  source: RuleCandidateSource;
  /** Where the evidence came from, with its numbers. */
  reason: string;
  /** Short hashes of the commits behind the candidate (none for a co-change pair: it counts them). */
  commits: string[];
  occurrences: number;
}

export interface RuleMiningOptions {
  /** Window of the git history to mine (default 365 days). */
  days?: number;
  /** Fix commits read at most (default 120). */
  maxFixCommits?: number;
  /** Fix commits, or files, in which an import must have been removed before it is suggested (default 2). */
  minEvidence?: number;
}

export interface RuleMiningResult {
  candidates: RuleCandidate[];
  fixCommits: number;
  /** Co-change pairs that were strong enough to be looked at and are joined by an import. */
  coChangePairs: number;
  durationMs: number;
}

interface Evidence {
  commits: Set<string>;
  files: Set<string>;
}

const shortHash = (hash: string): string => hash.slice(0, 7);
/** `src/controllers` for `src/controllers/order.ts`; empty for a file at the root. */
const directoryOf = (file: string): string => file.slice(0, Math.max(0, file.lastIndexOf("/")));
/** The `in` glob that covers a file's directory (a root-level file is `*`, which stays inside one segment). */
const scopeOf = (file: string): string => (directoryOf(file) ? `${directoryOf(file)}/**` : "*");

/** Only a line that can be an import statement is handed to the parser. */
const maybeImport = (line: string): boolean => /^\s*(?:import\b|from\s+[\w.]+\s+import\b|use\s+[\w:{},*\s]+\s*;)/.test(line);

const CALL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "function", "new", "typeof", "await", "with", "def", "class"]);

/** Names called on the given lines: a name followed by `(`. Evidence for a suggestion, not a proof. */
function calledNames(lines: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const line of lines) {
    for (const match of line.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (!CALL_KEYWORDS.has(match[1]!)) names.add(match[1]!);
    }
  }
  return names;
}

/**
 * Whether `wrapper` is where `name` belongs: it declares `name` for export, or it calls
 * `name` the way a wrapper does — as a plain function call (`fetch(url)`), not as a method on
 * something (`.replace(...)`) and not as a constructor (`new RegExp(...)`). Either of those
 * is a thing any file does, and would turn every shared helper into a candidate.
 */
function provides(index: ReturnType<typeof getWorkspaceAstIndex>, wrapper: string, name: string): boolean {
  const analysis = index.getFileAnalysis(wrapper);
  if (!analysis) return false;
  if (analysis.ast.symbols.some((symbol) => symbol.name === name && symbol.exported)) return true;
  const lines = analysis.content.split(/\r?\n/);
  return analysis.ast.calls.some((call) => {
    if (call.isDeclaration || call.member || call.callee !== name) return false;
    const constructed = [...(lines[call.line - 1] ?? "").matchAll(/\bnew\s+([A-Za-z_$][\w$]*)\s*\(/g)].some((match) => match[1] === name);
    return !constructed;
  });
}

/**
 * Distill candidate invariants from the history. Three signals, each weak on its own:
 *   fix-removed-import   fix commits dropped an import from files of one directory;
 *   fix-adopted-wrapper  a fix started calling a local module instead of `X`, and that
 *                        module itself calls `X`: it is `X`'s wrapper;
 *   co-change-import     two files always change together and one imports the other.
 * A repository without history, or with merge commits only, yields nothing.
 */
export function mineRuleCandidates(rootDir: string, options: RuleMiningOptions = {}): RuleMiningResult {
  const started = Date.now();
  const days = options.days ?? 365;
  const minEvidence = options.minEvidence ?? 2;
  const index = getWorkspaceAstIndex(rootDir);
  const known = new Set(index.getFiles());
  const resolve = (file: string, module: string): string | undefined => resolveRelativeImportPath(".", file, module, known);
  const note = (evidence: Evidence, patch: FixPatch): void => {
    evidence.commits.add(patch.hash);
    evidence.files.add(patch.file);
  };

  const patches = readFixCommitPatches(rootDir, { days, maxCommits: options.maxFixCommits ?? 120 });
  const removedImports = new Map<string, { rule: Omit<InvariantRule, "id">; evidence: Evidence }>();
  const wrappers = new Map<string, { rule: Omit<InvariantRule, "id">; evidence: Evidence }>();
  for (const patch of patches) {
    const before = patch.removed.filter(maybeImport).flatMap((line) => analyzeSourceFile(patch.file, line).imports);
    const after = patch.added.filter(maybeImport).flatMap((line) => analyzeSourceFile(patch.file, line).imports);
    const modulesBefore = new Set(before.map((imp) => imp.module));
    const modulesAfter = new Set(after.map((imp) => imp.module));
    const calledAfter = calledNames(patch.added);
    const abandoned = [...calledNames(patch.removed)].filter((name) => !calledAfter.has(name));

    for (const imp of before) {
      if (modulesAfter.has(imp.module)) continue; // the statement moved or changed; the import stayed
      // A relative import is a stable rule only as the file it names; one that no longer resolves is skipped.
      const from = imp.module.startsWith(".") ? resolve(patch.file, imp.module) : imp.module;
      if (!from) continue;
      const key = `${scopeOf(patch.file)}|${from}`;
      const entry = removedImports.get(key) ?? { rule: { kind: "forbidImport", in: scopeOf(patch.file), from }, evidence: { commits: new Set(), files: new Set() } };
      removedImports.set(key, entry);
      note(entry.evidence, patch);
    }
    for (const imp of after) {
      if (modulesBefore.has(imp.module)) continue; // not adopted by this fix
      const target = resolve(patch.file, imp.module);
      if (!target) continue; // only a wrapper inside this repository can be checked for what it wraps
      const startsUsingWrapper = importBindings(imp, patch.file).some((binding) => calledAfter.has(binding.local));
      if (!startsUsingWrapper || abandoned.length === 0) continue;
      for (const call of abandoned) {
        if (!provides(index, target, call)) continue;
        const key = `${scopeOf(patch.file)}|${call}|${target}`;
        const entry = wrappers.get(key) ?? { rule: { kind: "requireWrapper", in: scopeOf(patch.file), call, wrapper: target }, evidence: { commits: new Set(), files: new Set() } };
        wrappers.set(key, entry);
        note(entry.evidence, patch);
      }
    }
  }

  const coupling = new Map<string, { rule: Omit<InvariantRule, "id">; pairs: Array<{ importer: string; imported: string; pair: GitCoChangePair }> }>();
  let coChangePairs = 0;
  for (const pair of mineGitCoChangeHistory(rootDir, { days }).coChangePairs) {
    if (pair.coCommitCount < 5 || pair.confidence < 0.8) continue;
    if (!isProductionFile(pair.fileA) || !isProductionFile(pair.fileB)) continue;
    const importer = [pair.fileA, pair.fileB].find((file) => (index.getFileAnalysis(file)?.ast.imports ?? []).some((imp) => resolve(file, imp.module) === (file === pair.fileA ? pair.fileB : pair.fileA)));
    if (!importer) continue;
    const imported = importer === pair.fileA ? pair.fileB : pair.fileA;
    coChangePairs += 1;
    const key = `${scopeOf(importer)}|${imported}`;
    const entry = coupling.get(key) ?? { rule: { kind: "forbidImport", in: scopeOf(importer), from: imported }, pairs: [] };
    entry.pairs.push({ importer, imported, pair });
    coupling.set(key, entry);
  }

  const candidates: RuleCandidate[] = [];
  for (const { rule, evidence } of removedImports.values()) {
    const commits = [...evidence.commits].sort();
    if (Math.max(commits.length, evidence.files.size) < minEvidence) continue;
    candidates.push({
      kind: "forbidImport", rule, source: "fix-removed-import", commits: commits.map(shortHash), occurrences: commits.length,
      reason: `fix commits removed this import from ${[...evidence.files].sort().join(", ")}: once a repair drops a dependency, a rule can keep it out`,
    });
  }
  for (const { rule, evidence } of wrappers.values()) {
    const commits = [...evidence.commits].sort();
    candidates.push({
      kind: "requireWrapper", rule, source: "fix-adopted-wrapper", commits: commits.map(shortHash), occurrences: commits.length,
      reason: `a fix made ${[...evidence.files].sort().join(", ")} go through ${rule.wrapper} instead of calling ${rule.call}, and ${rule.wrapper} is where ${rule.call} lives`,
    });
  }
  for (const { rule, pairs } of coupling.values()) {
    const strongest = pairs.reduce((best, item) => (item.pair.coCommitCount > best.pair.coCommitCount ? item : best));
    candidates.push({
      kind: "forbidImport", rule, source: "co-change-import", commits: [], occurrences: strongest.pair.coCommitCount,
      reason: `${strongest.importer} imports ${strongest.imported}, and the two changed together in ${strongest.pair.coCommitCount} commit(s) ` +
        `(${Math.round(strongest.pair.confidence * 100)}% of one of them): a boundary between them would keep their changes apart`,
    });
  }
  candidates.sort((a, b) => b.occurrences - a.occurrences || a.rule.in.localeCompare(b.rule.in) || String(a.rule.from ?? a.rule.call).localeCompare(String(b.rule.from ?? b.rule.call)));
  return { candidates, fixCommits: new Set(patches.map((patch) => patch.hash)).size, coChangePairs, durationMs: Date.now() - started };
}

/** The candidates as text, one block each; an empty list when there is nothing to suggest. */
export function formatRuleCandidates(result: RuleMiningResult): string[] {
  return result.candidates.map((candidate) => [
    `CANDIDATE ${candidate.kind} (${candidate.source})`,
    `  rule: ${JSON.stringify({ id: "<choose-an-id>", ...candidate.rule })}`,
    `  why:  ${candidate.reason}`,
  ].join("\n"));
}

// ── Reports ───────────────────────────────────────────────────────────────────────

const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} s`;
const evidence = (row: AuditSymbolRisk): string => `${row.provenCallSites} / ${row.typedCallSites} / ${row.heuristicCallSites}`;
const testsOf = (row: AuditSymbolRisk): string => (row.blindSpot ? "**none**" : `${row.tests}`);
const code = (text: string): string => `\`${text}\``;

/** Markdown report. */
export function formatAuditMarkdown(audit: RepoAudit): string {
  const lines = [
    "# GraphFlow repository audit",
    "",
    `_${audit.filesAudited} production files (${audit.symbolsAudited} exported symbols), ${audit.testFiles} test files, ` +
      `${audit.commitsScanned} commits over the last ${audit.days} days · computed locally in ${seconds(audit.durationMs)}, nothing left this machine._`,
    "",
    `**${audit.untestedFiles} of ${audit.coveredFiles + audit.untestedFiles} production files are not imported by any test.** ` +
      "A change there cannot be verified by running tests; the blind spots below are the ones with the most call sites behind them.",
    "",
    "## Where a change lands hardest",
    "",
    "Exported symbols with the most call sites. *Evidence* is proven / typed / heuristic call sites: only the first tier is proved by the semantic index.",
    "",
    "| # | Symbol | Call sites | Evidence | Tests covering the file |",
    "|---:|---|---:|---|---:|",
  ];
  if (audit.riskiest.length === 0) lines.push("| — | no exported symbol with call sites | | | |");
  audit.riskiest.forEach((row, rank) => {
    lines.push(`| ${rank + 1} | ${code(`${row.file}#${row.symbol}`)} | ${row.callSites} | ${evidence(row)} | ${testsOf(row)} |`);
  });

  lines.push("", "## Change hotspots", "", "Source files with the most commits in the window.", "",
    "| # | File | Commits |", "|---:|---|---:|");
  if (audit.hotspots.length === 0) lines.push("| — | no commits in the window | |");
  audit.hotspots.forEach((row, rank) => {
    lines.push(`| ${rank + 1} | ${code(row.file)} | ${row.commitCount} |`);
  });

  lines.push("", "## Files that change together", "",
    "Pairs that share commits. A change to one is a reason to look at the other.", "",
    "| # | Files | Shared commits | Confidence |", "|---:|---|---:|---:|");
  if (audit.coChangePairs.length === 0) lines.push("| — | no pair changed together often enough | | |");
  audit.coChangePairs.forEach((row, rank) => {
    lines.push(`| ${rank + 1} | ${code(row.fileA)}<br>${code(row.fileB)} | ${row.coCommitCount} | ${(row.confidence * 100).toFixed(0)}% |`);
  });

  lines.push("", "## Blind spots: risky and untested", "",
    "No test imports these files. They are ranked by the call sites of their exports.", "",
    "| # | File | Exported call sites | Symbols | Commits |", "|---:|---|---:|---:|---:|");
  if (audit.blindSpots.length === 0) lines.push("| — | every audited production file is imported by a test | | | |");
  audit.blindSpots.forEach((row, rank) => {
    lines.push(`| ${rank + 1} | ${code(row.file)} | ${row.callSites} | ${row.symbols} | ${row.commits} |`);
  });

  lines.push("",
    "<sub>Generated by `graphflow audit-repo` (GraphFlow v" + PACKAGE_VERSION + "). Recompute with `graphflow audit-repo --days " +
      `${audit.days}\`; a heuristic call site is a name match, not a proved one.</sub>`,
    "");
  return lines.join("\n");
}

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Standalone HTML page with the same tables, for teams that prefer a link over a diff. */
export function formatAuditHtml(audit: RepoAudit): string {
  const table = (headings: string[], rows: string[][]): string =>
    `<table><thead><tr>${headings.map((heading) => `<th>${escapeHtml(heading)}</th>`).join("")}</tr></thead>` +
    `<tbody>${rows.map((row) => `<tr>${row.map((cellText) => `<td>${cellText}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${headings.length}">—</td></tr>`}</tbody></table>`;
  const spot = (row: AuditSymbolRisk): string => (row.blindSpot ? "<em>none</em>" : String(row.tests));
  const total = audit.coveredFiles + audit.untestedFiles;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>GraphFlow repository audit</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body{margin:0;padding:32px 24px 64px;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;color:#1b1f24;background:#fbfbfd}
main{max-width:960px;margin:0 auto}h1{font-size:24px;margin:0 0 4px}h2{font-size:17px;margin:36px 0 8px}
p{margin:6px 0}.lead{color:#59636e}.callout{margin:16px 0;padding:12px 16px;border-left:4px solid #c2410c;background:#fff7ed;border-radius:0 8px 8px 0}
table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #e3e6ea;border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #eef0f3;vertical-align:top}th{background:#f3f5f8;font-weight:600}
td:nth-child(n+2),th:nth-child(n+2){text-align:right}td:first-child code,td:nth-child(2) code{text-align:left}
code{font:12.5px/1.45 ui-monospace,SFMono-Regular,Consolas,monospace;background:#f1f3f6;padding:1px 5px;border-radius:4px}
footer{margin-top:40px;color:#7a828c;font-size:12px}
</style></head><body><main>
<h1>GraphFlow repository audit</h1>
<p class="lead">${audit.filesAudited} production files (${audit.symbolsAudited} exported symbols), ${audit.testFiles} test files, ${audit.commitsScanned} commits over the last ${audit.days} days. Computed locally in ${seconds(audit.durationMs)}; nothing left this machine.</p>
<div class="callout"><strong>${audit.untestedFiles} of ${total} production files are not imported by any test.</strong> A change there cannot be verified by running tests.</div>
<h2>Where a change lands hardest</h2>
<p class="lead">Evidence = proven / typed / heuristic call sites. Only the first tier is proved by the semantic index.</p>
${table(["#", "Symbol", "Call sites", "Evidence", "Tests covering the file"],
    audit.riskiest.map((row, rank) => [String(rank + 1), `<code>${escapeHtml(`${row.file}#${row.symbol}`)}</code>`, String(row.callSites), evidence(row), spot(row)]))}
<h2>Change hotspots</h2>
${table(["#", "File", "Commits"], audit.hotspots.map((row, rank) => [String(rank + 1), `<code>${escapeHtml(row.file)}</code>`, String(row.commitCount)]))}
<h2>Files that change together</h2>
${table(["#", "Files", "Shared commits", "Confidence"], audit.coChangePairs.map((row, rank) => [String(rank + 1),
    `<code>${escapeHtml(row.fileA)}</code><br><code>${escapeHtml(row.fileB)}</code>`, String(row.coCommitCount), `${(row.confidence * 100).toFixed(0)}%`]))}
<h2>Blind spots: risky and untested</h2>
${table(["#", "File", "Exported call sites", "Symbols", "Commits"], audit.blindSpots.map((row, rank) => [String(rank + 1),
    `<code>${escapeHtml(row.file)}</code>`, String(row.callSites), String(row.symbols), String(row.commits)]))}
<footer>Generated by <code>graphflow audit-repo</code> (GraphFlow v${escapeHtml(PACKAGE_VERSION)}). A heuristic call site is a name match, not a proved one.</footer>
</main></body></html>
`;
}
