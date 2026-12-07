/**
 * v5 M4: call-site precision on the hand-labelled fixtures (ADR-004).
 *
 * The labels in tests/fixtures/.precision are the ground truth. This test fails when a real
 * call site is missed, when a false positive is claimed outside the heuristic tier, or when
 * the labels no longer match the fixture files. `npm run bench -- --precision` prints the
 * same measurement and rewrites benchmarks/precision.md.
 *
 * Standalone: `npx tsx tests/blast-radius-precision.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeBlastRadius, formatBlastRadiusText } from "../src/blast-radius.js";
import { resolveAffectedTests } from "../src/dehydrator.js";
import { executeV3ToolCall } from "../src/mcp-tools.js";
import { getWorkspaceAstIndex } from "../src/slicer.js";

interface Detail {
  fixture: string;
  target: string;
  expected: number;
  found: number;
  missed: string[];
  falsePositives: string[];
  tiers: { proven: number; typed: number; heuristic: number };
}

interface Measurement {
  fixtures: number;
  targets: number;
  labelErrors: string[];
  details: Detail[];
  falseNegatives: number;
  expectedCallSites: number;
  callSiteRecallPct: number | null;
  routingCases: number;
  routingRecallPct: number | null;
  routingOverSelectionPct: number | null;
  tiers: Record<"proven" | "typed" | "heuristic", { truePositives: number; falsePositives: number; falsePositiveRatePct: number | null }>;
}

async function main(): Promise<void> {
  const lib = await import("../scripts/precision-lib.mjs");
  const fixtures = lib.loadFixtures(join(__dirname, "fixtures", ".precision")) as unknown[];
  const result: Measurement = lib.evaluatePrecision(fixtures, {
    index: (dir: string) => getWorkspaceAstIndex(dir),
    warm: lib.warmIndex,
    blast: (index: ReturnType<typeof getWorkspaceAstIndex>, file: string, symbol: string) => computeBlastRadius(index, file, symbol, 500),
    route: (dir: string, files: string[]) => resolveAffectedTests(dir, files),
  });

  // ── 1. The labels match the fixture files: a stale label measures nothing ─────────
  assert.deepEqual(result.labelErrors, []);
  assert.equal(result.fixtures, 7);
  assert.equal(result.targets, 8);
  assert.equal(result.expectedCallSites, 12);

  // ── 2. Recall: a real call site is never missed ──────────────────────────────────
  const missing = result.details.filter((detail) => detail.missed.length > 0)
    .map((detail) => `${detail.fixture} ${detail.target}: ${detail.missed.join(", ")}`);
  assert.deepEqual(missing, [], "real call sites were missed");
  assert.equal(result.falseNegatives, 0);
  assert.equal(result.callSiteRecallPct, 100);

  // ── 3. The proven and typed tiers never claim a false positive ───────────────────
  assert.equal(result.tiers.proven.falsePositives, 0, `proven false positives: ${result.details.flatMap((detail) => detail.falsePositives).filter((item) => item.endsWith("(proven)")).join(", ")}`);
  assert.equal(result.tiers.typed.falsePositives, 0);
  assert.ok(result.tiers.proven.truePositives >= 10,
    `only ${result.tiers.proven.truePositives} proven call site(s): the semantic index did not answer`);

  const detailOf = (fixture: string, target: string): Detail => {
    const detail = result.details.find((entry) => entry.fixture === fixture && entry.target === target);
    assert.ok(detail, `${fixture} ${target} was not measured`);
    return detail as Detail;
  };
  const neverStrong = (fixture: string, target: string, sites: string[]): void => {
    const detail = detailOf(fixture, target);
    for (const site of sites) {
      assert.ok(!detail.falsePositives.includes(`${site} (proven)`) && !detail.falsePositives.includes(`${site} (typed)`),
        `${fixture}: ${site} must not be claimed as proven or typed (${detail.falsePositives.join(", ") || "nothing counted"})`);
    }
  };

  // ── 4. Every known false-positive class stays in the heuristic tier ──────────────
  // A barrel re-exports another module's function with the same name.
  neverStrong("barrel-shadow", "src/hub.ts#greet", ["src/consumer.ts:3"]);
  assert.equal(detailOf("barrel-shadow", "src/hub.ts#greet").found, 0, "the semantic index follows the barrel to the other module");
  assert.equal(detailOf("barrel-shadow", "src/other.ts#greet").missed.length, 0, "the real caller through the barrel is found");
  // A same-named method on an unrelated receiver.
  neverStrong("duck-receiver", "src/a.ts#A.cancel", ["src/duck.ts:5", "src/typed.ts:6"]);
  assert.equal(detailOf("duck-receiver", "src/a.ts#A.cancel").missed.length, 0);
  // A non-method call in the same package that a local closure answers.
  neverStrong("package-scope", "go/p/helper.go#helper", ["go/p/other.go:5"]);
  assert.equal(detailOf("package-scope", "go/p/helper.go#helper").missed.length, 0, "the real same-package caller is found");
  // A parameter, a closure or a callback parameter named like an imported function.
  neverStrong("local-shadow", "src/hub.ts#greet", ["src/shadow.ts:4", "src/shadow.ts:9", "src/shadow.ts:13"]);
  assert.equal(detailOf("local-shadow", "src/hub.ts#greet").tiers.proven, 1, "the real call under the same import stays proven");
  // Without the shadow guard the local closure is exactly where the semantic index over-claims.
  assert.ok(result.tiers.heuristic.falsePositives >= 5, "the false-positive classes are counted somewhere: the fixtures measure them");

  // Direct calls are found in every shape.
  for (const [fixture, target] of [["direct", "src/hub.ts#greet"], ["typed-receiver", "src/base.ts#Base.cancel"], ["python-alias", "py/hub.py#greet"]] as const) {
    const detail = detailOf(fixture, target);
    assert.equal(detail.missed.length, 0, `${fixture}`);
    assert.deepEqual(detail.falsePositives, [], `${fixture}`);
  }

  // ── 5. Affected-test routing ─────────────────────────────────────────────────────
  assert.equal(result.routingRecallPct, 100);
  assert.equal(result.routingOverSelectionPct, 0);

  // ── 6. The tiers reach the gate and the text ─────────────────────────────────────
  {
    const work = mkdtempSync(join(tmpdir(), "gf-tier-gate-"));
    try {
      mkdirSync(join(work, "src"));
      writeFileSync(join(work, "src", "a.ts"), "export class A {\n  cancel(id: string): void {\n    void id;\n  }\n}\n");
      writeFileSync(join(work, "src", "duck.ts"), "import { A } from './a.js';\n\nexport function duck(x: { cancel: (id: string) => void }): void {\n  x.cancel('duck');\n}\n");
      const policy = (countTier: string): string => JSON.stringify({
        version: 1, enforcement: "advisory", blastRadius: { warnCallSites: 1, countTier },
      });
      // `gf_edit` replaces the whole symbol named by `symbol`, so the body travels with it.
      const edit = (body: string): ReturnType<typeof executeV3ToolCall> =>
        executeV3ToolCall("gf_edit", { file: "src/a.ts", symbol: "cancel", newCode: `cancel(id: string): void {\n${body}\n  }`, rootDir: work }, work);

      writeFileSync(join(work, "graphflow.policy.json"), policy("proven"));
      const provenOnly = edit("    void id;\n    void id;");
      assert.equal(provenOnly.structuredContent?.status, "COMMITTED", provenOnly.content[0]!.text);
      assert.doesNotMatch(provenOnly.content[0]!.text, /GraphFlow Policy/, "a heuristic call site does not reach a proven-only threshold");

      writeFileSync(join(work, "graphflow.policy.json"), policy("all"));
      const everyTier = edit("    void id;");
      assert.equal(everyTier.structuredContent?.status, "COMMITTED", everyTier.content[0]!.text);
      assert.match(everyTier.content[0]!.text, /\[GraphFlow Policy WARN blast-radius\] 1 call site\(s\) reach the warn threshold/);

      const blast = computeBlastRadius(getWorkspaceAstIndex(work), "src/a.ts", "A.cancel", 10);
      assert.equal(blast.totalCallSites, 1);
      assert.equal(blast.heuristicCallSites, 1);
      assert.equal(blast.provenCallSites + blast.typedCallSites + blast.heuristicCallSites, blast.totalCallSites);
      assert.equal(blast.callSites[0]?.resolution, "heuristic");
      assert.match(formatBlastRadiusText(blast), /\/\/ \[Blast Radius: 1 call site\(s\)\]\n\/\/ \[Evidence\] proven 0 \/ typed 0 \/ heuristic 1\n/);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  // ── 7. The report states the same numbers ────────────────────────────────────────
  const markdown = lib.formatPrecisionMarkdown(result, { version: "0.0.0-test" }) as string;
  assert.match(markdown, /## Call-site recall[\s\S]*\| Recall \| 100% \|/);
  assert.match(markdown, new RegExp(`\\| \`proven\` \\| the semantic index resolved the call target \\| ${result.tiers.proven.truePositives} \\| 0 \\| 0% \\|`));
  assert.match(markdown, /## Known false-positive classes[\s\S]*\| local-shadow \|/);
  assert.match(markdown, /\| barrel-shadow \| `src\/hub\.ts#greet` \| nothing \(correctly excluded\) \|/);
  assert.doesNotMatch(markdown, /\d{4}-\d{2}-\d{2}T\d{2}:/, "no timestamp: the committed report must not churn between runs");
  assert.equal(lib.formatPrecisionMarkdown(result, { version: "0.0.0-test" }), markdown);

  console.log(`PASS v5 call-site precision: ${result.expectedCallSites} labelled call sites, 0 missed, 0 false positives outside the heuristic tier`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
