process.env.GRAPHFLOW_GRAPH_MAX_EDGES = process.env.GRAPHFLOW_GRAPH_MAX_EDGES ?? "5000";
/**
 * Knowledge graph under its edge cap (`src/doc-graph.ts`).
 *
 *  1. A graph that fits the cap is emitted in the order of the kinds, whatever the cap is set to.
 *  2. Over the cap, doc links are kept first, then the code structure and the co-edits; only
 *     the tail of what does not fit is cut, and `omitted` says how much.
 *  3. `GRAPHFLOW_GRAPH_MAX_EDGES` sets the cap; a value that is not a positive number means
 *     the default, 5,000.
 *  4. Incremental and full rebuilds agree under the cap.
 *  5. The HTML/JSON export, its cache and the `visualize` answer say what was left out.
 *
 * Temp dirs only. Exits non-zero on failure.
 */

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildKnowledgeGraphData,
  describeOmittedEdges,
  generateKnowledgeGraphHtml,
  getWorkspaceAstIndex,
  type KnowledgeGraphData,
} from "../src/index.js";
import { executeV3ToolCall } from "../src/mcp-tools.js";

const CAP_ENV = "GRAPHFLOW_GRAPH_MAX_EDGES";
const DEFAULT_CAP = 5000; // explicit env cap test fixture (default raised to 50000 in v4.1)
const KINDS = ["defines", "imports", "calls", "doc-links-code", "co-edit"] as const;

function writeFile(root: string, relPath: string, content: string): void {
  const absPath = join(root, ...relPath.split("/"));
  mkdirSync(join(absPath, ".."), { recursive: true });
  writeFileSync(absPath, content, "utf8");
}

/**
 * Two files, a document that names their symbols and one co-edit habit. `chains` adds that
 * many files of `size` functions, each calling the one before it: one `defines` and one
 * `calls` edge per function.
 */
function makeRepo(prefix: string, chains = 0, size = 0): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  writeFile(
    root,
    "src/model.ts",
    ["export class Order {", "  cancel() {", "    return 1;", "  }", "}", ""].join("\n")
  );
  writeFile(
    root,
    "src/app.ts",
    [
      'import { Order } from "./model.ts";',
      "",
      "export function run() {",
      "  const o = new Order();",
      "  return o.cancel();",
      "}",
      "",
    ].join("\n")
  );
  writeFile(
    root,
    "README.md",
    ["# Payments", "", "## Orders", "", "`Order.cancel` stops a payment. See `run` in `app.ts`.", ""].join("\n")
  );
  writeFile(
    root,
    ".graphflow/macros.json",
    JSON.stringify({
      version: "3.1",
      macros: [],
      habits: {
        coEdits: [{ fileA: "src/app.ts", fileB: "src/model.ts", coEditCount: 6, confidence: 0.9 }],
        dirVerifyCommands: [],
      },
    })
  );
  for (const letter of ["a", "b", "c"].slice(0, chains)) {
    const lines = [`export function ${letter}0() { return 0; }`];
    for (let n = 1; n < size; n += 1) {
      lines.push(`export function ${letter}${n}() { return ${letter}${n - 1}() + 1; }`);
    }
    writeFile(root, `src/chain-${letter}.ts`, `${lines.join("\n")}\n`);
  }
  if (chains > 0) {
    writeFile(root, "docs/chains.md", ["# Chains", "", "## Start", "", "`a1` is the first link of the chain.", ""].join("\n"));
  }
  return root;
}

/** Runs `run` with the cap set to `value` (`undefined`: the variable is not set), then restores it. */
function withCap<T>(value: string | undefined, run: () => T): T {
  const previous = process.env[CAP_ENV];
  if (value === undefined) delete process.env[CAP_ENV];
  else process.env[CAP_ENV] = value;
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env[CAP_ENV];
    else process.env[CAP_ENV] = previous;
  }
}

/** A graph without its timestamp, so that two builds of one repository compare equal. */
function stable(graph: KnowledgeGraphData): Omit<KnowledgeGraphData, "generatedAt"> {
  return { nodes: graph.nodes, edges: graph.edges, ...(graph.omitted ? { omitted: graph.omitted } : {}) };
}

const kindsOf = (graph: KnowledgeGraphData): string[] => graph.edges.map((edge) => edge.kind);
const ofKind = (graph: KnowledgeGraphData, kind: (typeof KINDS)[number]): KnowledgeGraphData["edges"] =>
  graph.edges.filter((edge) => edge.kind === kind);
const leftOut = (graph: KnowledgeGraphData, kind: (typeof KINDS)[number]): number => graph.omitted?.[kind] ?? 0;

/**
 * A capped graph is the complete one with only the tail of the kinds that did not fit removed.
 */
function assertCappedGraph(capped: KnowledgeGraphData, complete: KnowledgeGraphData, cap: number, note: string): void {
  assert.ok(capped.edges.length <= cap, `${note}: at most ${cap} edges`);
  if (capped.edges.length < complete.edges.length) {
    assert.equal(capped.edges.length, cap, `${note}: a graph that leaves edges out uses the whole cap`);
  }
  assert.deepEqual(capped.nodes, complete.nodes, `${note}: the cap concerns edges only`);
  const ranks = capped.edges.map((edge) => KINDS.indexOf(edge.kind));
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), `${note}: the kinds are emitted in their order`);
  let omitted = 0;
  for (const kind of KINDS) {
    const kept = ofKind(capped, kind);
    const all = ofKind(complete, kind);
    assert.equal(all.length - kept.length, leftOut(capped, kind), `${note}: how many ${kind} edges are missing`);
    assert.deepEqual(kept, all.slice(0, kept.length), `${note}: ${kind} keeps the head of its edges, in file order`);
    omitted += leftOut(capped, kind);
  }
  assert.equal(complete.edges.length - capped.edges.length, omitted, `${note}: omitted accounts for every missing edge`);
  assert.equal(capped.omitted !== undefined, capped.edges.length < complete.edges.length, `${note}: omitted is reported exactly when edges are missing`);
}

const roots: string[] = [];
const previousIncremental = process.env.GRAPHFLOW_GRAPH_INCREMENTAL;
try {
  // ── 1. A graph that fits ─────────────────────────────────────────────────────────
  const small = makeRepo("gf-kg-cap-small-");
  roots.push(small);
  const smallIndex = getWorkspaceAstIndex(small);
  const complete = buildKnowledgeGraphData(smallIndex);
  assert.deepEqual(
    kindsOf(complete),
    ["defines", "defines", "defines", "imports", "calls", "calls", "doc-links-code", "doc-links-code", "co-edit"],
    "the edge kinds come in their order, whatever order they were added in"
  );
  assert.ok(!("omitted" in complete), "a complete graph does not report an omission");
  for (const cap of ["9", "1000000"]) {
    assert.deepEqual(
      stable(withCap(cap, () => buildKnowledgeGraphData(smallIndex))),
      stable(complete),
      `a cap of ${cap} changes nothing for a graph that fits it`
    );
  }
  // The order of preference, read off what each cap leaves out. (`edges` itself is always
  // in the order of the kinds, so the preference shows in `omitted`, not in the array.)
  assert.deepEqual(
    kindsOf(withCap("1", () => buildKnowledgeGraphData(smallIndex))),
    ["doc-links-code"],
    "a doc link is what goes in first"
  );
  assert.deepEqual(
    withCap("6", () => buildKnowledgeGraphData(smallIndex)).omitted,
    { calls: 2, "co-edit": 1 },
    "then the structure of the code: with room for six, the defines and the import are in, no co-edit and no call"
  );
  assert.deepEqual(
    withCap("7", () => buildKnowledgeGraphData(smallIndex)).omitted,
    { calls: 2 },
    "then the co-edit, ahead of the calls"
  );
  for (const cap of [1, 3, 6, 7, 8, 9]) {
    assertCappedGraph(
      withCap(String(cap), () => buildKnowledgeGraphData(smallIndex)),
      complete,
      cap,
      `cap ${cap}`
    );
  }

  // ── 2. Over the default cap: the calls are what give ─────────────────────────────
  // 3,003 functions: more code than the cap holds, with room for everything but the calls.
  const large = makeRepo("gf-kg-cap-large-", 3, 1000);
  roots.push(large);
  const largeIndex = getWorkspaceAstIndex(large);
  const whole = withCap("1000000", () => buildKnowledgeGraphData(largeIndex));
  assert.ok(whole.edges.length > DEFAULT_CAP, `the fixture must not fit the default cap (${whole.edges.length} edges)`);
  assert.ok(!("omitted" in whole));
  // Which links the doc-link stage accepts is decided there, by the whole repository; the
  // edge cap must keep every one it accepted.
  assert.ok(ofKind(whole, "doc-links-code").length >= 1, "the documents link to the code");
  const capped = buildKnowledgeGraphData(largeIndex);
  assert.equal(capped.edges.length, DEFAULT_CAP, "the default cap is 5,000");
  assertCappedGraph(capped, whole, DEFAULT_CAP, "default cap");
  assert.deepEqual(Object.keys(capped.omitted ?? {}), ["calls"], "only calls are left out");
  assert.deepEqual(ofKind(capped, "doc-links-code"), ofKind(whole, "doc-links-code"), "every doc link is kept");
  assert.deepEqual(ofKind(capped, "co-edit"), ofKind(whole, "co-edit"), "and every co-edit");

  // ── 3. When even the structure does not fit, the doc links still do ──────────────
  const tight = withCap("2500", () => buildKnowledgeGraphData(largeIndex));
  assertCappedGraph(tight, whole, 2500, "cap 2,500");
  assert.deepEqual(ofKind(tight, "doc-links-code"), ofKind(whole, "doc-links-code"), "doc links are kept ahead of the structure");
  assert.ok(leftOut(tight, "defines") > 0, "`defines` is what is cut instead");
  assert.deepEqual(
    Object.keys(tight.omitted ?? {}),
    ["defines", "calls", "co-edit"],
    "everything that did not fit is named"
  );

  // ── 4. GRAPHFLOW_GRAPH_MAX_EDGES ─────────────────────────────────────────────────
  for (const value of ["abc", "0", "-5", " "]) {
    assert.deepEqual(
      stable(withCap(value, () => buildKnowledgeGraphData(largeIndex))),
      stable(whole),
      `"${value}" is not a cap, so the default (50,000) applies`
    );
  }
  assert.deepEqual(
    stable(withCap("7000", () => buildKnowledgeGraphData(largeIndex))),
    stable(whole),
    "a cap above what the repository has keeps the whole graph"
  );

  // ── 5. Incremental and full rebuilds agree under the cap ─────────────────────────
  for (const value of [undefined, "2500", "7"]) {
    withCap(value, () => {
      process.env.GRAPHFLOW_GRAPH_INCREMENTAL = "0";
      const full = buildKnowledgeGraphData(largeIndex);
      process.env.GRAPHFLOW_GRAPH_INCREMENTAL = "1";
      // Same process, same index: force the shard store to be rebuilt from scratch first.
      rmSync(join(large, ".graphflow", "graph-shards.json"), { force: true });
      rmSync(join(large, ".graphflow", "doc-links"), { recursive: true, force: true });
      const incremental = buildKnowledgeGraphData(largeIndex);
      assert.deepEqual(stable(incremental), stable(full), `incremental equals full (cap ${value ?? "default"})`);
      return undefined;
    });
  }

  // ── 6. The export says what it left out ──────────────────────────────────────────
  assert.equal(describeOmittedEdges(undefined), "", "a complete graph has nothing to say");
  assert.equal(
    describeOmittedEdges({ "doc-links-code": 3, calls: 12 }),
    "calls=12 · doc-links-code=3",
    "the kinds keep their order"
  );
  const exportIndex = getWorkspaceAstIndex(small);
  const cappedExport = withCap("6", () => generateKnowledgeGraphHtml(exportIndex));
  assert.deepEqual(cappedExport.omitted, { calls: 2, "co-edit": 1 });
  const html = readFileSync(cappedExport.htmlPath, "utf8");
  assert.ok(html.includes('id="omitted-edges"'), "the page says that edges are missing");
  assert.ok(html.includes("calls=2 · co-edit=1"), "the page says which and how many");
  assert.ok(html.includes(CAP_ENV), "the page names the variable that raises the cap");
  assert.deepEqual(
    (JSON.parse(readFileSync(cappedExport.jsonPath, "utf8")) as KnowledgeGraphData).omitted,
    { calls: 2, "co-edit": 1 },
    "the JSON artifact carries it too"
  );
  assert.deepEqual(
    withCap("6", () => generateKnowledgeGraphHtml(exportIndex)).omitted,
    { calls: 2, "co-edit": 1 },
    "an export answered from the cache still says so"
  );
  const wholeExport = generateKnowledgeGraphHtml(exportIndex);
  assert.equal(wholeExport.omitted, undefined, "a complete export reports nothing");
  assert.equal(wholeExport.edgeCount, 9, "another cap is another graph, not a cache hit");
  assert.ok(!readFileSync(wholeExport.htmlPath, "utf8").includes('id="omitted-edges"'));

  const visualize = (): string =>
    executeV3ToolCall("gf_macro", { action: "visualize", rootDir: small }, small).content[0]?.text ?? "";
  assert.match(visualize(), /HTML graph \(6 nodes, 9 edges\) -> /, "a complete graph is announced as before");
  assert.match(
    withCap("6", visualize),
    /HTML graph \(6 nodes, 6 edges\); not shown, edge cap reached: calls=2 · co-edit=1 -> /,
    "a capped graph is announced with what is missing"
  );

  console.log(
    `PASS knowledge graph edge cap: doc links first, calls last, GRAPHFLOW_GRAPH_MAX_EDGES, omission reported ` +
      `(${whole.edges.length} edges capped to ${capped.edges.length}, ${leftOut(capped, "calls")} calls left out)`
  );
} finally {
  if (previousIncremental === undefined) delete process.env.GRAPHFLOW_GRAPH_INCREMENTAL;
  else process.env.GRAPHFLOW_GRAPH_INCREMENTAL = previousIncremental;
  for (const root of roots) rmSync(root, { recursive: true, force: true });
}
