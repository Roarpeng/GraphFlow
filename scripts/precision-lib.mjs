/**
 * GraphFlow precision measurement (ADR-004) — shared by `scripts/benchmark.mjs --precision`
 * (against the built `dist/`) and `tests/blast-radius-precision.test.ts` (against the sources),
 * so both measure exactly the same thing.
 *
 * A fixture is a mini-project plus a hand-written `labels.json` that states the truth:
 *   targets[]  { file, symbol, callers: ["file:line", …] }  every real call site
 *   routing[]  { changed: […], affected: […] }               the tests a change must route to
 *
 * What is measured:
 *   recall            labelled call sites the engine found (a miss is a false negative);
 *   false positives   counted call sites that are not labelled, per evidence tier:
 *                     proven (semantic index), typed (receiver type), heuristic (name match);
 *   routing           recall of the affected tests, and how many routed tests were not needed;
 *   timing            index build, one blast-radius query, one routing (machine dependent).
 *
 * The labels are the ground truth. This module never bends them towards the engine's output.
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

export const TIERS = ["proven", "typed", "heuristic"];

/** Read every file once, so the index is really built and later queries are warm. */
export const warmIndex = (index) => {
  for (const file of index.getFiles(true)) index.getFileAnalysis(file);
};

/** Coarse, so the committed report does not churn on every run. */
const bucket = (ms) => {
  if (ms < 1) return "< 1 ms";
  if (ms < 10) return "1–9 ms";
  if (ms < 100) return "10–99 ms";
  if (ms < 1000) return "100–999 ms";
  return "≥ 1 s";
};

const percent = (part, whole) => (whole === 0 ? null : Number(((part / whole) * 100).toFixed(1)));

/** Every fixture directory under `dir` that holds a `labels.json`, in name order. */
export function loadFixtures(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, source: join(dir, entry.name) }))
    .filter((fixture) => existsSync(join(fixture.source, "labels.json")))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((fixture) => ({ ...fixture, labels: JSON.parse(readFileSync(join(fixture.source, "labels.json"), "utf8")) }));
}

/** A fixture that lives in a real repository (`--repo <path> --labels <file>`). */
export function loadRepositoryFixture(repoDir, labelsPath) {
  if (!statSync(repoDir).isDirectory()) throw new Error(`--repo must be a directory: ${repoDir}`);
  return [{ name: basename(repoDir), source: repoDir, external: true, labels: JSON.parse(readFileSync(labelsPath, "utf8")) }];
}

/** Copy a fixture to a fresh workspace, so `.graphflow` caches never land in the repository. */
export function materializeFixture(fixture) {
  const dir = mkdtempSync(join(tmpdir(), `gf-precision-${fixture.name}-`));
  cpSync(fixture.source, dir, { recursive: true });
  return dir;
}

export const siteKey = (site) => `${site.file}:${site.line}`;

/**
 * Problems in the labels themselves: a file that does not exist or a line past the end of
 * the file means the labels went stale after an edit. Such a fixture measures nothing.
 */
export function labelProblems(fixture, workspaceDir) {
  const problems = [];
  for (const target of fixture.labels.targets ?? []) {
    const path = join(workspaceDir, target.file);
    if (!existsSync(path)) {
      problems.push(`${fixture.name}: target file ${target.file} does not exist`);
      continue;
    }
    for (const caller of target.callers ?? []) {
      const file = caller.slice(0, caller.lastIndexOf(":"));
      const line = Number(caller.slice(caller.lastIndexOf(":") + 1));
      const callerPath = join(workspaceDir, file);
      if (!Number.isInteger(line) || line < 1) problems.push(`${fixture.name}: malformed caller "${caller}"`);
      else if (!existsSync(callerPath)) problems.push(`${fixture.name}: caller file ${file} does not exist`);
      else if (line > readFileSync(callerPath, "utf8").split(/\r?\n/).length) {
        problems.push(`${fixture.name}: ${caller} is past the end of ${file}`);
      }
    }
    if (!Array.isArray(target.callers)) problems.push(`${fixture.name}: ${target.file}#${target.symbol} has no callers list`);
  }
  for (const routing of fixture.labels.routing ?? []) {
    for (const test of routing.affected ?? []) {
      if (!existsSync(join(workspaceDir, test))) problems.push(`${fixture.name}: affected test ${test} does not exist`);
    }
  }
  return problems;
}

/**
 * Measure the fixtures. `api` supplies the engine:
 *   index(rootDir)                    → the workspace AST index
 *   blast(index, file, symbol)        → SymbolBlastRadius with every call site and its tier
 *   route(rootDir, files)             → { affectedTests }
 *   warm(index)                       → reads every file once (the index handle itself is lazy)
 */
export function evaluatePrecision(fixtures, api) {
  const tiers = Object.fromEntries(TIERS.map((tier) => [tier, { truePositives: 0, falsePositives: 0 }]));
  const result = {
    fixtures: fixtures.length,
    targets: 0,
    expectedCallSites: 0,
    falseNegatives: 0,
    routingCases: 0,
    recallSum: 0,
    overSelectionSum: 0,
    labelErrors: [],
    tiers,
    details: [],
    routing: [],
    timings: { indexMs: 0, blastMs: 0, blastQueries: 0, routeMs: 0, routeQueries: 0 },
  };
  const round = (value) => Number(value.toFixed(2));

  for (const fixture of fixtures) {
    const workspaceDir = fixture.external ? fixture.source : materializeFixture(fixture);
    try {
      result.labelErrors.push(...labelProblems(fixture, workspaceDir));
      const indexStarted = performance.now();
      const index = api.index(workspaceDir);
      if (api.warm) api.warm(index);
      result.timings.indexMs += performance.now() - indexStarted;

      for (const target of fixture.labels.targets ?? []) {
        const started = performance.now();
        const blast = api.blast(index, target.file, target.symbol);
        result.timings.blastMs += performance.now() - started;
        result.timings.blastQueries += 1;
        const expected = new Set(target.callers ?? []);
        const found = new Set((blast.callSites ?? []).map(siteKey));
        const missed = [...expected].filter((key) => !found.has(key));
        const falsePositives = [];
        for (const site of blast.callSites ?? []) {
          const tier = TIERS.includes(site.resolution) ? site.resolution : "heuristic";
          if (expected.has(siteKey(site))) tiers[tier].truePositives += 1;
          else {
            tiers[tier].falsePositives += 1;
            falsePositives.push(`${siteKey(site)} (${tier})`);
          }
        }
        result.targets += 1;
        result.expectedCallSites += expected.size;
        result.falseNegatives += missed.length;
        result.details.push({
          fixture: fixture.name,
          target: `${target.file}#${target.symbol}`,
          expected: expected.size,
          found: blast.callSites?.length ?? 0,
          counted: blast.totalCallSites ?? 0,
          missed,
          falsePositives,
          tiers: {
            proven: blast.provenCallSites ?? 0,
            typed: blast.typedCallSites ?? 0,
            heuristic: blast.heuristicCallSites ?? 0,
          },
        });
      }

      for (const routing of fixture.labels.routing ?? []) {
        const started = performance.now();
        const routed = api.route(workspaceDir, routing.changed).affectedTests;
        result.timings.routeMs += performance.now() - started;
        result.timings.routeQueries += 1;
        const expectedTests = new Set(routing.affected ?? []);
        const hit = routed.filter((file) => expectedTests.has(file)).length;
        const recall = expectedTests.size === 0 ? 1 : hit / expectedTests.size;
        const overSelection = routed.length === 0 ? 0 : (routed.length - hit) / routed.length;
        result.routingCases += 1;
        result.recallSum += recall;
        result.overSelectionSum += overSelection;
        result.routing.push({
          fixture: fixture.name,
          changed: routing.changed,
          expected: [...expectedTests],
          routed,
          recall: round(recall * 100),
          overSelection: round(overSelection * 100),
        });
      }
    } finally {
      if (!fixture.external) rmSync(workspaceDir, { recursive: true, force: true });
    }
  }

  const totalTrue = TIERS.reduce((sum, tier) => sum + tiers[tier].truePositives, 0);
  result.callSiteRecallPct = percent(result.expectedCallSites - result.falseNegatives, result.expectedCallSites);
  result.countedCallSites = totalTrue + TIERS.reduce((sum, tier) => sum + tiers[tier].falsePositives, 0);
  for (const tier of TIERS) {
    const { truePositives, falsePositives } = tiers[tier];
    tiers[tier].falsePositiveRatePct = percent(falsePositives, truePositives + falsePositives);
  }
  result.routingRecallPct = result.routingCases === 0 ? null : Number((result.recallSum / result.routingCases * 100).toFixed(1));
  result.routingOverSelectionPct = result.routingCases === 0 ? null : Number((result.overSelectionSum / result.routingCases * 100).toFixed(1));
  delete result.recallSum;
  delete result.overSelectionSum;
  result.timings.averageBlastMs = round(result.timings.blastMs / Math.max(1, result.timings.blastQueries));
  result.timings.averageRouteMs = round(result.timings.routeMs / Math.max(1, result.timings.routeQueries));
  return result;
}

/** Markdown report. Deterministic apart from the timing buckets, so the file does not churn. */
export function formatPrecisionMarkdown(result, meta = {}) {
  const show = (value) => (value === null ? "—" : `${value}%`);
  const lines = [
    "# GraphFlow call-site precision",
    "",
    `_GraphFlow ${meta.version ?? ""} · ${result.fixtures} hand-labelled fixtures · ${result.targets} targets · ` +
      `${result.expectedCallSites} labelled call sites · ${result.routingCases} routing ${result.routingCases === 1 ? "case" : "cases"} · ` +
      "measured by `npm run bench -- --precision`_",
    "",
    "The labels are written by hand (`tests/fixtures/.precision/`) and are the ground truth. A *false positive* is a call site the engine counts that the labels do not list.",
    "",
    "## Call-site recall",
    "",
    "| Metric | Value |",
    "|---|---:|",
    `| Labelled call sites | ${result.expectedCallSites} |`,
    `| Missed (false negatives) | ${result.falseNegatives} |`,
    `| Recall | ${show(result.callSiteRecallPct)} |`,
    "",
    "## False positives by evidence tier",
    "",
    "| Tier | How a call site is tied to the target | True positives | False positives | False-positive rate |",
    "|---|---|---:|---:|---:|",
  ];
  const how = {
    proven: "the semantic index resolved the call target",
    typed: "the receiver's declared type names the method's class",
    heuristic: "a name match backed by an import, a package scope or the same file",
  };
  for (const tier of TIERS) {
    const { truePositives, falsePositives, falsePositiveRatePct } = result.tiers[tier];
    lines.push(`| \`${tier}\` | ${how[tier]} | ${truePositives} | ${falsePositives} | ${show(falsePositiveRatePct)} |`);
  }
  lines.push(
    "",
    `A policy with \`blastRadius.countTier: "proven"\` counts only the first tier: on these fixtures that tier has ${result.tiers.proven.falsePositives} false positive(s) in ` +
      `${result.tiers.proven.truePositives + result.tiers.proven.falsePositives} counted call sites. The heuristic tier's rate is what the fixtures measure, not a bound for other repositories.`,
    "",
    "## Known false-positive classes",
    "",
    "| Fixture | Target | What the engine reports |",
    "|---|---|---|",
  );
  for (const detail of result.details) {
    if (detail.expected !== 0 && detail.falsePositives.length === 0) continue;
    lines.push(`| ${detail.fixture} | \`${detail.target}\` | ${detail.falsePositives.length === 0 ? "nothing (correctly excluded)" : detail.falsePositives.map((item) => `\`${item}\``).join(", ")} |`);
  }
  lines.push(
    "",
    "## Affected-test routing",
    "",
    "| Metric | Value |",
    "|---|---:|",
    `| Recall of the labelled tests | ${result.routingRecallPct === null ? "—" : `${result.routingRecallPct}%`} |`,
    `| Routed tests that were not needed | ${result.routingOverSelectionPct === null ? "—" : `${result.routingOverSelectionPct}%`} |`,
    "",
    "## Timing (this machine, average per query)",
    "",
    "| Step | Average |",
    "|---|---|",
    `| Index build per fixture | ${bucket(result.timings.indexMs / Math.max(1, result.fixtures))} |`,
    `| Blast-radius query, warm index | ${bucket(result.timings.averageBlastMs)} |`,
    `| Affected-test routing | ${bucket(result.timings.averageRouteMs)} |`,
    "",
    `<sub>Reproduce with \`npm run build && npm run bench -- --precision\`. To measure another repository: \`npm run bench -- --precision --repo <path> --labels <labels.json>\`.</sub>`,
    "",
  );
  return lines.join("\n");
}
