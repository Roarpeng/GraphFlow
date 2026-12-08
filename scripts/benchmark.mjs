#!/usr/bin/env node
/**
 * GraphFlow benchmark harness — measures the claims the README makes:
 *   1. MCP tool-schema token tax (4 tools, target < 460 tokens)
 *   2. large-file symbol skeleton compression
 *   3. single-symbol slice vs full-file read
 *   4. passing test-suite output dehydration
 *   5. failure dehydration with auto-attached source context
 *   6. knowledge-graph build time / node / edge counts
 *   7. affected-test routing latency
 *
 * Run from the repo root after `npm run build`:
 *   node scripts/benchmark.mjs
 * It writes benchmarks/latest.md + benchmarks/latest.json (untracked cache dir).
 *
 * Precision mode (ADR-004), a report of its own:
 *   node scripts/benchmark.mjs --precision [--repo <path> --labels <labels.json>]
 * measures call-site recall, false positives per evidence tier and test routing on the
 * hand-labelled fixtures in tests/fixtures/.precision, and rewrites benchmarks/precision.md.
 */
import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const rootDir = resolve(process.cwd());
const gf = require(join(rootDir, "dist", "index.js"));
const pkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8"));

// 0. Precision mode -----------------------------------------------------------------
// It stops after its own report: a deterministic precision table, not a latency run.
if (process.argv.includes("--precision")) {
  await runPrecision(process.argv.slice(2));
  process.exit(0);
}

async function runPrecision(args) {
  const { evaluatePrecision, formatPrecisionMarkdown, loadFixtures, loadRepositoryFixture, warmIndex } = await import("./precision-lib.mjs");
  const option = (name) => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : undefined;
  };
  const repo = option("--repo");
  const labels = option("--labels");
  if ((repo === undefined) !== (labels === undefined)) throw new Error("--repo and --labels go together");
  const fixtures = repo !== undefined && labels !== undefined
    ? loadRepositoryFixture(resolve(repo), resolve(labels))
    : loadFixtures(join(rootDir, "tests", "fixtures", ".precision"));
  const result = evaluatePrecision(fixtures, {
    index: (dir) => gf.getWorkspaceAstIndex(dir),
    warm: warmIndex,
    blast: (index, file, symbol) => gf.computeBlastRadius(index, file, symbol, 500),
    route: (dir, files) => gf.resolveAffectedTests(dir, files),
  });
  if (result.labelErrors.length > 0) throw new Error(`the labels do not match the fixtures:\n${result.labelErrors.join("\n")}`);
  const markdown = formatPrecisionMarkdown(result, { version: pkg.version });
  mkdirSync(join(rootDir, "benchmarks"), { recursive: true });
  writeFileSync(join(rootDir, "benchmarks", "precision.md"), `${markdown}\n`, "utf8");
  writeFileSync(join(rootDir, "benchmarks", "precision.json"), `${JSON.stringify({ version: pkg.version, generatedAt: new Date().toISOString(), ...result }, null, 2)}\n`, "utf8");
  console.log(markdown);
}

const tokens = (text) => Math.max(1, Math.ceil(Buffer.byteLength(text, "utf8") / 4));
const pct = (before, after) => (before > 0 ? ((before - after) / before) * 100 : 0);
const fmt = (n) => n.toLocaleString("en-US");

// A timing row is the median of seven timed rounds after five untimed ones. A single first
// call in a cold process reported 51–788 ms for the same graph, and rounds 2–4 of a
// blast-radius query still take about twice their settled time.
const TIMING_WARMUP = 5;
const TIMING_ROUNDS = 7;
const timedMedian = (operation) => {
  let result;
  for (let round = 0; round < TIMING_WARMUP; round += 1) result = operation();
  const samples = [];
  for (let round = 0; round < TIMING_ROUNDS; round += 1) {
    const started = performance.now();
    result = operation();
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  return { ms: Math.round(samples[Math.floor(samples.length / 2)] * 10) / 10, result };
};
const rows = [];
const json = { version: pkg.version, generatedAt: new Date().toISOString(), metrics: {} };

function record(id, label, before, after, extra = {}) {
  const saving = pct(before, after);
  rows.push({ id, label, before, after, saving, ...extra });
  json.metrics[id] = { label, before, after, savingPct: Number(saving.toFixed(1)), ...extra };
}

// 1. MCP tool schema tax -----------------------------------------------------
{
  const defs = gf.getToolDefinitions();
  const raw = JSON.stringify(defs);
  const toolTokens = tokens(raw);
  rows.push({
    id: "schema",
    label: `MCP schema tax (${defs.length} tools)`,
    before: null,
    after: toolTokens,
    saving: null,
    extra: { target: "< 460 tokens", pass: toolTokens < 460 },
  });
  json.metrics.schema = {
    tools: defs.length,
    tokens: toolTokens,
    target: "<460",
    pass: toolTokens < 460,
    bytes: Buffer.byteLength(raw, "utf8"),
  };
}

// 2. Large-file skeleton folding --------------------------------------------
{
  const rel = "src/ast-engine.ts";
  const content = readFileSync(join(rootDir, rel), "utf8");
  const ast = gf.analyzeSourceFile(rel, content);
  const skeleton = gf.foldFileSkeleton(content, ast);
  record("skeleton", `Skeleton fold ${rel} (${ast.totalLines}L)`, tokens(content), tokens(skeleton), {
    lines: ast.totalLines,
    symbols: ast.symbols.length,
  });
}

// 3. Single-symbol slice -----------------------------------------------------
{
  const rel = "src/ast-engine.ts";
  const content = readFileSync(join(rootDir, rel), "utf8");
  const slice = gf.executeSurgicalRead({
    rootDir,
    targets: [`${rel}#analyzeSourceFile`],
    includeCallers: true,
  });
  record("slice", "Symbol slice vs full-file read (ast-engine.ts#analyzeSourceFile)", tokens(content), slice.estimatedTokens, {
    resolvedKeys: slice.resolvedKeys.length,
  });
}

// 4. Passing test-suite dehydration -----------------------------------------
{
  const started = Date.now();
  const result = gf.execAndDehydrate({ rootDir, command: "npm test", timeoutMs: 300_000 });
  record("pass-dehydrate", `${result.ok ? "Passing" : "FAILED"} test suite: raw vs dehydrated (${Date.now() - started}ms)`, result.rawEstimatedTokens, result.dehydratedTokens, {
    exitCode: result.exitCode,
    rawBytes: result.rawBytes,
    ok: result.ok,
  });
  if (!result.ok) console.error(`npm test exited with ${result.exitCode}:\n${result.text}`);
}

// 5. Failure dehydration with source context --------------------------------
{
  const failRoot = mkdtempSync(join(tmpdir(), "gf-bench-fail-"));
  try {
    writeFileSync(
      join(failRoot, "fail.js"),
      [
        'console.error("Error: expected 42 but received 7");',
        'console.error("    at run (fail.js:3:9)");',
        "process.exit(1);",
        "",
      ].join("\n"),
      "utf8"
    );
    const result = gf.execAndDehydrate({ rootDir: failRoot, command: "node fail.js" });
    record("fail-dehydrate", "Failure log: raw vs dehydrated + source context", result.rawEstimatedTokens, result.dehydratedTokens, {
      exitCode: result.exitCode,
      hasSourceContext: result.text.includes("# Auto-Attached Failure Source Context"),
    });
  } finally {
    rmSync(failRoot, { recursive: true, force: true });
  }
}

// 6. Knowledge graph ---------------------------------------------------------
{
  const index = gf.getWorkspaceAstIndex(rootDir);
  const { ms: elapsed, result: graph } = timedMedian(() => gf.buildKnowledgeGraphData(index));
  const kinds = {};
  for (const edge of graph.edges) kinds[edge.kind] = (kinds[edge.kind] ?? 0) + 1;
  rows.push({
    id: "graph",
    label: "Knowledge-graph build",
    before: null,
    after: elapsed,
    saving: null,
    extra: { nodes: graph.nodes.length, edges: graph.edges.length, kinds, rounds: TIMING_ROUNDS },
  });
  json.metrics.graph = { ms: elapsed, nodes: graph.nodes.length, edges: graph.edges.length, kinds, rounds: TIMING_ROUNDS };
}

// 7. Affected-test routing ---------------------------------------------------
{
  const { ms: elapsed, result } = timedMedian(() => gf.resolveAffectedTests(rootDir, ["src/dehydrator.ts"]));
  rows.push({
    id: "affected",
    label: "Affected-test routing (changed src/dehydrator.ts)",
    before: null,
    after: elapsed,
    saving: null,
    extra: { tests: result.affectedTests.length, rounds: TIMING_ROUNDS },
  });
  json.metrics.affected = { ms: elapsed, rounds: TIMING_ROUNDS, changedFiles: result.changedFiles.length, affectedTests: result.affectedTests };
}

// 8. Blast radius ------------------------------------------------------------
{
  const index = gf.getWorkspaceAstIndex(rootDir);
  const { ms: elapsed, result: blast } = timedMedian(() =>
    gf.computeBlastRadius(index, "src/ast-engine.ts", "analyzeSourceFile")
  );
  rows.push({
    id: "blast",
    label: "Blast radius (analyzeSourceFile)",
    before: null,
    after: elapsed,
    saving: null,
    extra: { callSites: blast.totalCallSites, importers: blast.importers.length, rounds: TIMING_ROUNDS },
  });
  json.metrics.blast = { ms: elapsed, rounds: TIMING_ROUNDS, callSites: blast.totalCallSites, importers: blast.importers.length };
}

// Report ---------------------------------------------------------------------
const md = [];
md.push(`# GraphFlow ${pkg.version} benchmark report`);
md.push("");
md.push(`Generated: ${json.generatedAt}`);
md.push("");
md.push("| Metric | Before | After | Saving | Notes |");
md.push("| :--- | ---: | ---: | ---: | :--- |");
for (const row of rows) {
  const before = row.before === null ? "—" : fmt(row.before);
  const after = typeof row.after === "number" && row.id === "graph" || row.id === "affected" || row.id === "blast"
    ? `${fmt(row.after)} ms`
    : fmt(row.after);
  const saving = row.saving === null ? "—" : `${row.saving.toFixed(1)}%`;
  const notes = Object.entries(row.extra ?? {})
    .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : v}`)
    .join(", ");
  md.push(`| ${row.label} | ${before} | ${after} | ${saving} | ${notes} |`);
}
md.push("");
md.push("Raw JSON: `benchmarks/latest.json`");

const outDir = join(rootDir, "benchmarks");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "latest.md"), `${md.join("\n")}\n`, "utf8");
writeFileSync(join(outDir, "latest.json"), `${JSON.stringify(json, null, 2)}\n`, "utf8");
console.log(md.join("\n"));
