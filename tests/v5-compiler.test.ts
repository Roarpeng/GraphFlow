import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  abstractMicroOp,
  addGuardClause,
  addOptionalParam,
  buildDictionary,
  buildPacket,
  clearPacketSessionCache,
  decodeWithDict,
  encodeCodeToIR,
  encodeWithDict,
  evaluateCandidatesSpeculatively,
  expandFanoutOps,
  exportRecipePack,
  extractFailureSlice,
  extractFeatures,
  forwardBarrelExport,
  importRecipePack,
  listMacros,
  listRecipes,
  loadOrBuildDictionary,
  matchMacro,
  matchVerifiedRecipe,
  parseDslOps,
  parseMicroOps,
  recordVerifiedMacro,
  recordVerifiedRecipe,
  renameSymbolPrimitive,
  routeTask,
  runTransform,
  trySynthesizeDeterministicOps,
} from "../src/v5/index.js";
import { extractJsonPayload, runV5Cli } from "../src/v5/solve-cli.js";
import { getActiveToolDefinitions, V3_TOOL_DEFINITIONS, V5_TOOL_DEFINITIONS } from "../src/mcp-tools.js";

async function withTempRepo(fn: (dir: string) => void | Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "gf-v5-test-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedFixtureRepo(dir: string) {
  mkdirSync(join(dir, "src/core"), { recursive: true });
  writeFileSync(
    join(dir, "src/core/errors.ts"),
    [
      "/**",
      " * Very long documentation comment explaining error formatting in detail.",
      " * This should be stripped during IR compression to save tokens.",
      " * Line 4 of JSDoc.",
      " */",
      "export interface ErrorShape {",
      "  code: string;",
      "  message: string;",
      "  path: string[];",
      "  details?: Record<string, unknown>;",
      "  severity?: 'warn' | 'error';",
      "  timestamp?: number;",
      "}",
      "export function helperFormat(item: ErrorShape): string {",
      "  const prefix = item.code ? `[${item.code}] ` : '';",
      "  const suffix = item.path.length > 0 ? ` (${item.path.join('.')})` : '';",
      "  return `${prefix}${item.message}${suffix}`;",
      "}",
      "export function prettifyError(error: { issues: ErrorShape[] }): string {",
      "  const lines: string[] = [];",
      "  for (const issue of error.issues) {",
      "    lines.push(helperFormat(issue));",
      "  }",
      "  return lines.join('\\n');",
      "}",
    ].join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "src/index.ts"),
    'export { prettifyError } from "./core/errors.js";\n',
    "utf8"
  );
  writeFileSync(
    join(dir, "src/caller.ts"),
    [
      'import { prettifyError } from "./core/errors.js";',
      "export function render(err: { issues: any[] }) {",
      "  return prettifyError(err);",
      "}",
    ].join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "src/core/errors.test.ts"),
    [
      'import { prettifyError } from "./errors.js";',
      "export function smokeTest() {",
      "  return prettifyError({ issues: [] });",
      "}",
    ].join("\n") + "\n",
    "utf8"
  );
}

async function main() {
  // 1. Features & 4-class router
  await withTempRepo((dir) => {
    seedFixtureRepo(dir);

    const f = extractFeatures(dir, "Add optional param opts?: { maxIssues?: number } to prettifyError", "src/core/errors.ts#prettifyError");
    assert.equal(f.vector.length, 18, "must emit exactly 18 features");
    assert.equal(f.named.hitAddOptParam, 1, "must detect optional param feature");

    const rNative1 = routeTask(dir, "git diff --stat");
    assert.equal(rNative1.route, "NATIVE_FAST", `expected NATIVE_FAST for git diff, got ${rNative1.route}`);

    const rNative2 = routeTask(dir, "从零新建一个 taskdag 命令行项目 scaffold from scratch");
    assert.equal(rNative2.route, "NATIVE_FAST", `expected NATIVE_FAST for greenfield repo, got ${rNative2.route}`);

    const rPrim = routeTask(dir, "给 prettifyError 增加可选参数 opts?: { maxIssues?: number }", "src/core/errors.ts#prettifyError");
    assert.equal(rPrim.route, "PRIMITIVE_AST", `expected PRIMITIVE_AST, got ${rPrim.route}`);
    assert.equal(rPrim.matchedPrimitive, "add_optional_param");

    const rPacket = routeTask(dir, "跨文件修改 error 模块并修复调用方 bugfix across modules", "src/core/errors.ts#prettifyError");
    assert.equal(rPacket.route, "PACKET_ONE_SHOT", `expected PACKET_ONE_SHOT, got ${rPacket.route}`);
  });

  // 2. Short-code dictionary lossless round-trip (including literal @0!)
  await withTempRepo((dir) => {
    seedFixtureRepo(dir);
    const dict = loadOrBuildDictionary(dir, true);
    assert.ok(Object.keys(dict.decodeMap).length > 0, "dictionary should contain entries");
    const sample = "See src/core/errors.ts#prettifyError and literal @0 and @@tag with helperFormat!";
    const encoded = encodeWithDict(sample, dict);
    const decoded = decodeWithDict(encoded, dict);
    assert.equal(decoded, sample, "dictionary encode/decode must be 100% lossless");
    assert.ok(Buffer.byteLength(encoded, "utf8") < Buffer.byteLength(sample, "utf8"), "encoded text should shrink");
  });

  // 3. IR codec compression & micro-op validation
  await withTempRepo((dir) => {
    seedFixtureRepo(dir);
    const dict = buildDictionary(dir);
    const src = readFileSync(join(dir, "src/core/errors.ts"), "utf8");
    const ir = encodeCodeToIR(src, "src/core/errors.ts", dict, { focusSymbol: "prettifyError" });
    assert.ok(ir.irBytes < ir.rawBytes, `IR should compress (${ir.irBytes} vs ${ir.rawBytes})`);
    assert.ok(decodeWithDict(ir.ir, dict).includes("prettifyError"), "focused symbol must remain in IR");

    const ops = parseMicroOps({
      op: "ADD_OPT_PARAM",
      file: "src/core/errors.ts",
      symbol: "prettifyError",
      paramName: "opts",
      paramType: "{ maxIssues?: number }",
    });
    assert.equal(ops.length, 1);
    assert.throws(() => parseMicroOps({ op: "UNKNOWN_OP", file: "x.ts" }));
  });

  // 4. All 4 real AST primitives + idempotency
  await withTempRepo((dir) => {
    seedFixtureRepo(dir);

    const p1 = addOptionalParam(dir, {
      file: "src/core/errors.ts",
      symbol: "prettifyError",
      paramName: "opts",
      paramType: "{ maxIssues?: number }",
    });
    assert.equal(p1.ok, true, `addOptionalParam failed: ${p1.message}`);
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes("opts?: { maxIssues?: number }"));
    // Idempotent re-run
    const p1Again = addOptionalParam(dir, {
      file: "src/core/errors.ts",
      symbol: "prettifyError",
      paramName: "opts",
      paramType: "{ maxIssues?: number }",
    });
    assert.equal(p1Again.status, "NOOP");

    const p2 = forwardBarrelExport(dir, {
      file: "src/index.ts",
      fromModule: "./core/errors.js",
      symbol: "helperFormat",
    });
    assert.equal(p2.ok, true, `forwardBarrelExport failed: ${p2.message}`);
    assert.ok(readFileSync(join(dir, "src/index.ts"), "utf8").includes("helperFormat"));

    const p3 = addGuardClause(dir, {
      file: "src/core/errors.ts",
      symbol: "prettifyError",
      condition: "!error.issues.length",
      returnExpr: '""',
    });
    assert.equal(p3.ok, true, `addGuardClause failed: ${p3.message}`);
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes('if (!error.issues.length) return "";'));

    const p4 = renameSymbolPrimitive(dir, {
      file: "src/core/errors.ts",
      symbol: "helperFormat",
      renameTo: "formatIssueLine",
    });
    assert.equal(p4.ok, true, `renameSymbolPrimitive failed: ${p4.message}`);
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes("formatIssueLine"));
  });

  // 5. Isomorphic macro cache 0-token reuse
  await withTempRepo((dir) => {
    seedFixtureRepo(dir);
    const tpl = recordVerifiedMacro(dir, {
      op: "ADD_OPT_PARAM",
      file: "src/core/errors.ts",
      symbol: "prettifyError",
      paramName: "opts",
      paramType: "{ maxIssues?: number }",
    });
    assert.ok(listMacros(dir).length >= 1);
    const hit = matchMacro(dir, tpl.fingerprint, {
      file: "src/core/errors.ts",
      symbol: "helperFormat",
      paramName: "compact",
      paramType: "boolean",
    });
    assert.ok(hit !== null, "macro cache should match fingerprint");
    assert.equal((hit!.op as any).symbol, "helperFormat");
    assert.equal((hit!.op as any).paramName, "compact");
  });

  // 6. Speculative parallel evaluator picks valid candidate & ignores failing one
  await withTempRepo(async (dir) => {
    seedFixtureRepo(dir);
    const spec = await evaluateCandidatesSpeculatively(
      dir,
      [
        // Candidate 0 fails (missing symbol)
        [{ op: "ADD_OPT_PARAM", file: "src/core/errors.ts", symbol: "noSuchFn", paramName: "x", paramType: "string" }],
        // Candidate 1 succeeds
        [{ op: "ADD_GUARD_CLAUSE", file: "src/core/errors.ts", symbol: "prettifyError", condition: "!error", returnExpr: '""' }],
      ],
      "node -e \"process.exit(0)\"",
      { concurrency: 2, applyWinner: true }
    );
    assert.equal(spec.winnerIndex, 1, `expected winner 1, got ${spec.winnerIndex}`);
    assert.equal(spec.appliedToWorkspace, true);
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes('if (!error) return "";'));
  });

  // 7. buildPacket (<= 2000 est tokens) & runTransform 1-line PASS
  await withTempRepo(async (dir) => {
    seedFixtureRepo(dir);
    const packet = buildPacket(dir, "给 prettifyError 增加可选参数 opts?: { maxIssues?: number }", {
      target: "src/core/errors.ts#prettifyError",
      maxTokens: 2000,
    });
    assert.equal(packet.version, "5.0.0");
    assert.equal(packet.route, "PRIMITIVE_AST");
    assert.ok(packet.estPacketTokens <= 2000, `packet too large: ${packet.estPacketTokens}`);
    assert.ok(packet.primitiveSchema, "PRIMITIVE_AST packet must include primitiveSchema");

    const tr = await runTransform(dir, {
      op: "ADD_OPT_PARAM",
      file: "src/core/errors.ts",
      symbol: "prettifyError",
      paramName: "opts",
      paramType: "{ maxIssues?: number }",
    });
    assert.equal(tr.ok, true, tr.errorSlice ?? tr.summaryLine);
    assert.ok(tr.summaryLine.startsWith("PASS ("), `expected 1-line PASS, got ${tr.summaryLine}`);
  });

  // 8. MCP dual-profile schema check (default = v5 2-tool, explicit v3/v4 = legacy 4-tool)
  const prevProfile = process.env.GRAPHFLOW_MCP_PROFILE;
  try {
    delete process.env.GRAPHFLOW_MCP_PROFILE;
    const defaultDefs = getActiveToolDefinitions();
    assert.equal(defaultDefs.length, 2);
    assert.deepEqual(defaultDefs.map((d) => d.name), ["gf_packet", "gf_transform"]);
    process.env.GRAPHFLOW_MCP_PROFILE = "v3";
    assert.equal(getActiveToolDefinitions().length, V3_TOOL_DEFINITIONS.length);
    process.env.GRAPHFLOW_MCP_PROFILE = "v5";
    const v5Defs = getActiveToolDefinitions();
    assert.equal(v5Defs.length, 2);
    assert.deepEqual(v5Defs.map((d) => d.name), ["gf_packet", "gf_transform"]);
    const v5Bytes = Buffer.byteLength(JSON.stringify(V5_TOOL_DEFINITIONS), "utf8");
    const v3Bytes = Buffer.byteLength(JSON.stringify(V3_TOOL_DEFINITIONS), "utf8");
    assert.ok(v5Bytes < v3Bytes, `v5 schema (${v5Bytes} B) should be smaller than v4 (${v3Bytes} B)`);
  } finally {
    if (prevProfile === undefined) delete process.env.GRAPHFLOW_MCP_PROFILE;
    else process.env.GRAPHFLOW_MCP_PROFILE = prevProfile;
  }

  // 9. v5.0 atomic regressions: PRIMITIVE_AST body+testAnchor packet, session dedup, router false-match guard, atomic gf_transform + rollback
  await withTempRepo(async (dir) => {
    seedFixtureRepo(dir);
    clearPacketSessionCache();

    // 9a. PRIMITIVE_AST packet <= 2,600 B with target body + testAnchor
    const pMin = buildPacket(dir, "给 prettifyError 增加可选参数 opts?: { maxIssues?: number }", {
      target: "src/core/errors.ts#prettifyError",
    });
    assert.equal(pMin.version, "5.0.0");
    assert.equal(pMin.route, "PRIMITIVE_AST");
    assert.ok(pMin.packetBytes <= 2600, `expected PRIMITIVE_AST packet <= 2600 B, got ${pMin.packetBytes}`);
    assert.ok(pMin.irPacket.includes("return lines.join"), "PRIMITIVE_AST packet must include target function body");
    assert.ok(pMin.testAnchor && pMin.testAnchor.insertAfterLine >= 1, "PRIMITIVE_AST packet must include testAnchor");
    assert.deepEqual(pMin.reasons, []);
    assert.deepEqual(pMin.dictUsed, {});

    // 9b. Repeat call returns 1-line UNCHANGED (< 150 B), force: true bypasses cache
    const pDup = buildPacket(dir, "给 prettifyError 增加可选参数 opts?: { maxIssues?: number }", {
      target: "src/core/errors.ts#prettifyError",
    });
    assert.equal(pDup.deduped, true, "repeat call on unchanged target must be deduped");
    assert.ok(pDup.dedupMessage && pDup.dedupMessage.startsWith("UNCHANGED"), `unexpected dedupMessage: ${pDup.dedupMessage}`);
    assert.ok(Buffer.byteLength(pDup.dedupMessage, "utf8") < 150, `dedupMessage too long: ${pDup.dedupMessage}`);

    const pForce = buildPacket(dir, "给 prettifyError 增加可选参数 opts?: { maxIssues?: number }", {
      target: "src/core/errors.ts#prettifyError",
      force: true,
    });
    assert.ok(!pForce.deduped, "force: true must bypass session cache");

    // 9c. Router must not false-match add_optional_param on test/replace-body tasks mentioning maxIssues
    const rTest = routeTask(dir, "Add test case for prettifyError with maxIssues", "src/core/errors.ts#prettifyError");
    assert.notEqual(rTest.matchedPrimitive, "add_optional_param", `test task false-matched add_optional_param`);

    const rReplace = routeTask(dir, "替换函数体 prettifyError 并处理 maxIssues 逻辑", "src/core/errors.ts#prettifyError");
    assert.notEqual(rReplace.matchedPrimitive, "add_optional_param", `replace-body task false-matched add_optional_param`);

    // 9d. Atomic gf_transform: signature + bodyPatch + ADD_TEST_CASE + verifyCmd in 1 call
    const beforeErr = readFileSync(join(dir, "src/core/errors.ts"), "utf8");
    const beforeTest = readFileSync(join(dir, "src/core/errors.test.ts"), "utf8");
    const failTr = await runTransform(
      dir,
      [
        {
          op: "ADD_OPT_PARAM",
          file: "src/core/errors.ts",
          symbol: "prettifyError",
          paramName: "opts",
          paramType: "{ maxIssues?: number }",
          bodyPatch: {
            anchor: "return lines.join('\\n');",
            replaceWith: "return (opts?.maxIssues === 0 ? [] : lines).join('\\n');",
          },
        },
        {
          op: "ADD_TEST_CASE",
          file: "src/core/errors.test.ts",
          testName: "prettifyError maxIssues",
          afterLine: pMin.testAnchor!.insertAfterLine,
          code: "const out = prettifyError({ issues: [] }, { maxIssues: 0 }); if (out !== \"\") throw new Error(out);",
        },
      ],
      'node -e "process.exit(1)"'
    );
    assert.equal(failTr.ok, false);
    assert.ok(failTr.summaryLine.includes("rolledBack=true"), `expected rollback receipt, got ${failTr.summaryLine}`);
    assert.equal(readFileSync(join(dir, "src/core/errors.ts"), "utf8"), beforeErr, "errors.ts must roll back on verify failure");
    assert.equal(readFileSync(join(dir, "src/core/errors.test.ts"), "utf8"), beforeTest, "errors.test.ts must roll back on verify failure");

    const passTr = await runTransform(
      dir,
      [
        {
          op: "ADD_OPT_PARAM",
          file: "src/core/errors.ts",
          symbol: "prettifyError",
          paramName: "opts",
          paramType: "{ maxIssues?: number }",
          bodyPatch: {
            anchor: "return lines.join('\\n');",
            replaceWith: "return (opts?.maxIssues === 0 ? [] : lines).join('\\n');",
          },
        },
        {
          op: "ADD_TEST_CASE",
          file: "src/core/errors.test.ts",
          testName: "prettifyError maxIssues",
          afterLine: pMin.testAnchor!.insertAfterLine,
          code: "const out = prettifyError({ issues: [] }, { maxIssues: 0 }); if (out !== \"\") throw new Error(out);",
        },
      ],
      'node -e "process.exit(0)"'
    );
    assert.equal(passTr.ok, true, passTr.errorSlice ?? passTr.summaryLine);
    assert.ok(passTr.summaryLine.startsWith("PASS (") && Buffer.byteLength(passTr.summaryLine, "utf8") < 150, `expected <150B PASS, got ${passTr.summaryLine}`);
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes("opts?: { maxIssues?: number }"));
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes("opts?.maxIssues === 0"));
    assert.ok(readFileSync(join(dir, "src/core/errors.test.ts"), "utf8").includes("prettifyError maxIssues"));

  });


  // 10. v5.0 final hardening: ANSI stripping, preexisting-error non-rollback, target-error rollback, ADD_TEST_CASE auto testName
  await withTempRepo(async (dir) => {
    seedFixtureRepo(dir);

    // 10a. ADD_TEST_CASE auto-extracts testName from double, single, and backtick quotes
    const opsDouble = parseMicroOps({
      op: "ADD_TEST_CASE",
      file: "src/core/errors.test.ts",
      code: 'test("handles double quote", () => { expect(1).toBe(1); });',
    });
    assert.equal((opsDouble[0] as any).testName, "handles double quote");

    const opsSingle = parseMicroOps({
      op: "ADD_TEST_CASE",
      file: "src/core/errors.test.ts",
      code: "it('handles single quote', () => { expect(1).toBe(1); });",
    });
    assert.equal((opsSingle[0] as any).testName, "handles single quote");

    const opsTick = parseMicroOps({
      op: "ADD_TEST_CASE",
      file: "src/core/errors.test.ts",
      code: "describe(`handles backtick quote`, () => {});",
    });
    assert.equal((opsTick[0] as any).testName, "handles backtick quote");

    // 10b. Missing both testName and title header throws clear PARSE_ERROR
    assert.throws(
      () => parseMicroOps({ op: "ADD_TEST_CASE", file: "src/core/errors.test.ts", code: "const x = 1;" }),
      /Example:/
    );

    // 10c. Unrelated file error with ANSI codes -> strip ANSI, DO NOT rollback, return preexisting-errors-only
    const trPreexisting = await runTransform(
      dir,
      {
        op: "ADD_OPT_PARAM",
        file: "src/core/errors.ts",
        symbol: "prettifyError",
        paramName: "opts",
        paramType: "{ maxIssues?: number }",
      },
      `node -e "console.error(String.fromCharCode(27) + '[31merror TS2304' + String.fromCharCode(27) + '[0m packages/zod/src/v4/classic/external.ts:12:3'); process.exit(1);"`
    );
    assert.equal(trPreexisting.ok, true, `expected pass on unrelated preexisting error, got ${trPreexisting.summaryLine}`);
    assert.ok(trPreexisting.summaryLine.includes("preexisting-errors-only"), trPreexisting.summaryLine);
    assert.ok(Buffer.byteLength(trPreexisting.summaryLine, "utf8") < 200, trPreexisting.summaryLine);
    assert.ok(!trPreexisting.errorSlice?.includes("\x1b["), "ANSI escape codes must be stripped from errorSlice");
    assert.ok(readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes("opts?: { maxIssues?: number }"), "valid edit must stay committed");

    // 10d. Target file error with ANSI codes -> strip ANSI AND strictly rollback
    const trTargetErr = await runTransform(
      dir,
      {
        op: "ADD_GUARD_CLAUSE",
        file: "src/core/errors.ts",
        symbol: "prettifyError",
        condition: "!error",
        returnExpr: '""',
      },
      `node -e "console.error(String.fromCharCode(27) + '[31mTypeError' + String.fromCharCode(27) + '[0m src/core/errors.ts:19:5'); process.exit(1);"`
    );
    assert.equal(trTargetErr.ok, false);
    assert.ok(trTargetErr.summaryLine.includes("rolledBack=true"), trTargetErr.summaryLine);
    assert.ok(!trTargetErr.errorSlice?.includes("\x1b["), "ANSI escape codes must be stripped from errorSlice");
    assert.ok(!readFileSync(join(dir, "src/core/errors.ts"), "utf8").includes('if (!error) return "";'), "target error must roll back");
  });

  // 11. AB-driven regressions: symbol disambiguation (Pool vs createPool), non-empty IR, describe+test.each anchor, PATCH & WRITE_FILE atomic rollback
  await withTempRepo(async (dir) => {
    const utilsDir = join(dir, "src/utils");
    mkdirSync(utilsDir, { recursive: true });
    writeFileSync(
      join(utilsDir, "concurrent.ts"),
      [
        "export interface Pool {",
        "  run<T>(fn: () => T): Promise<T>;",
        "}",
        "export const createPool = ({ concurrency }: { concurrency?: number } = {}): Pool => {",
        "  const pool = new Set<{}>();",
        "  const run = async <T>(fn: () => T): Promise<T> => {",
        "    const marker = {};",
        "    pool.add(marker);",
        "    const result = await fn();",
        "    pool.delete(marker);",
        "    return result;",
        "  };",
        "  return { run };",
        "};",
        "",
      ].join("\n"),
      "utf8"
    );
    writeFileSync(
      join(utilsDir, "concurrent.test.ts"),
      [
        "import { createPool } from './concurrent';",
        "",
        "describe('concurrent execution', () => {",
        "  test.each`",
        "    concurrency",
        "    ${1}",
        "  `('runs with $concurrency', async ({ concurrency }) => {",
        "    const pool = createPool({ concurrency });",
        "    expect(await pool.run(() => 1)).toBe(1);",
        "  });",
        "});",
        "",
      ].join("\n"),
      "utf8"
    );
    clearPacketSessionCache();

    // 11a. Must pick createPool (not interface Pool) and return non-empty body + describe-interior anchor with imports
    const pPool = buildPacket(dir, "enhance createPool in src/utils/concurrent.ts and add optional maxQueue?: number", {
      target: "src/utils/concurrent.ts",
    });
    assert.equal(pPool.targetSymbol, "createPool", `expected createPool, got ${pPool.targetSymbol}`);
    assert.equal(pPool.irComplete, true, "small file should set irComplete: true");
    assert.ok(pPool.irPacket.includes("pool.add(marker)"), "irPacket must include createPool body");
    assert.ok(pPool.irPacket.includes("export interface Pool"), "irComplete packet must include full file");
    assert.ok(pPool.irStats.irBytes > 0 && pPool.irStats.reductionPct < 100, "irStats must reflect real non-empty slice");
    assert.ok(Array.isArray(pPool.availableOps) && pPool.availableOps.includes("PATCH") && pPool.availableOps.includes("WRITE_FILE"));
    assert.ok(pPool.opSchemas && pPool.opSchemas.PATCH && pPool.opSchemas.WRITE_FILE, "opSchemas must be inlined");
    assert.ok(pPool.testAnchor, "testAnchor must be present");
    assert.ok(pPool.testAnchor!.snippet.includes("import { createPool }"), "testAnchor snippet must include imports");
    const testLines = readFileSync(join(utilsDir, "concurrent.test.ts"), "utf8").split(/\r?\n/);
    assert.ok(pPool.testAnchor!.insertAfterLine < testLines.length - 1, `insertAfterLine=${pPool.testAnchor!.insertAfterLine} should be inside outer describe`);

    // 11b. PATCH op (using oldString/newString alias)
    const patchRes = await runTransform(dir, {
      op: "PATCH",
      file: "src/utils/concurrent.ts",
      oldString: "    const result = await fn();\n    pool.delete(marker);",
      newString: "    let result: T;\n    try { result = await fn(); } finally { pool.delete(marker); }",
    });
    assert.equal(patchRes.ok, true, patchRes.errorSlice ?? patchRes.summaryLine);
    assert.ok(readFileSync(join(utilsDir, "concurrent.ts"), "utf8").includes("finally { pool.delete(marker); }"));

    // 11c. WRITE_FILE path traversal rejected
    const travRes = await runTransform(dir, {
      op: "WRITE_FILE",
      file: "../escape.ts",
      content: "export const bad = 1;\n",
    });
    assert.equal(travRes.ok, false);
    assert.equal(travRes.results[0]?.status, "PATH_TRAVERSAL");

    // 11d. WRITE_FILE syntax error rejected without creating file
    const synRes = await runTransform(dir, {
      op: "WRITE_FILE",
      file: "src/broken.ts",
      content: "export const = ;",
    });
    assert.equal(synRes.ok, false);
    assert.equal(synRes.results[0]?.status, "SYNTAX_ERROR");
    assert.equal(existsSync(join(dir, "src/broken.ts")), false);

    // 11e. WRITE_FILE rolls back (deletes newly created file) when verifyCmd fails
    const rbRes = await runTransform(
      dir,
      {
        op: "WRITE_FILE",
        file: "src/new-mod.ts",
        content: "export const ok = 42;\n",
      },
      'node -e "console.error(\'src/new-mod.ts:1:1 fail\'); process.exit(1)"'
    );
    assert.equal(rbRes.ok, false);
    assert.ok(rbRes.summaryLine.includes("rolledBack=true"));
    assert.equal(existsSync(join(dir, "src/new-mod.ts")), false, "newly created file must be deleted on rollback");

    // 11f. WRITE_FILE commits cleanly when verifyCmd passes
    const okWrite = await runTransform(
      dir,
      {
        op: "WRITE_FILE",
        file: "src/new-mod.ts",
        content: "export const ok = 42;\n",
      },
      'node -e "process.exit(0)"'
    );
    assert.equal(okWrite.ok, true, okWrite.errorSlice ?? okWrite.summaryLine);
    assert.equal(existsSync(join(dir, "src/new-mod.ts")), true);

    // 11g. Macro replay for PATCH & WRITE_FILE (0 LLM tokens) + CLI `v5 macro run`
    const wfMacro = abstractMicroOp({ op: "WRITE_FILE", file: "src/a.ts", content: "export const a = 1;\n" });
    assert.ok(wfMacro.slots.includes("content"), "WRITE_FILE macro must parameterize content");
    const patchMacro = abstractMicroOp({ op: "PATCH", file: "src/a.ts", oldCode: "a = 1", newCode: "a = 2" });
    assert.ok(patchMacro.slots.includes("oldCode") && patchMacro.slots.includes("newCode"), "PATCH macro must parameterize oldCode/newCode");
    const savedWrite = recordVerifiedMacro(dir, { op: "WRITE_FILE", file: "src/seed.ts", content: "export const seed = 0;\n" });
    const cliExit = await runV5Cli([
      "macro",
      "run",
      savedWrite.fingerprint,
      "--bindings",
      JSON.stringify({ file: "src/replayed.ts", content: "export const replayed = 99;\n" }),
      "--verify",
      'node -e "process.exit(0)"',
      "--root",
      dir,
      "--json",
    ]);
    assert.equal(cliExit, 0, "v5 macro run must succeed with exit 0");
    assert.ok(readFileSync(join(dir, "src/replayed.ts"), "utf8").includes("replayed = 99"));

    // 11h. extractJsonPayload preserves nested markdown fences inside JSON string values (e.g. README.md)
    const readmeOps = [
      {
        op: "WRITE_FILE",
        file: "README.md",
        content: "# token-bucket\n\n```ts\nimport { TokenBucket } from './src/token-bucket.ts'\n```\n",
      },
    ];
    const rawJson = JSON.stringify(readmeOps);
    const parsedRaw = JSON.parse(extractJsonPayload(rawJson));
    assert.deepEqual(parsedRaw, readmeOps, "raw JSON with nested code fences must stay intact");

    const fencedJson = "```json\n" + rawJson + "\n```";
    const parsedFenced = JSON.parse(extractJsonPayload(fencedJson));
    assert.deepEqual(parsedFenced, readmeOps, "outer-fenced JSON with nested code fences must stay intact");
  });

  // 11i. Empty directory structurally routes to NATIVE_FAST regardless of phrasing
  await withTempRepo((emptyDir) => {
    const rEmpty = routeTask(
      emptyDir,
      "In this empty directory, create a small zero-dependency TypeScript library with src/token-bucket.ts"
    );
    assert.equal(rEmpty.features.named.isGreenfieldCreate, 1, "empty workspace must set isGreenfieldCreate=1");
    assert.equal(rEmpty.route, "NATIVE_FAST", `expected NATIVE_FAST for empty dir, got ${rEmpty.route}`);
  });

  // 12. Stage A+B: escape-free DSL, fuzzy PATCH, L0 deterministic synthesizer, 1-to-N fanout + atomic 10-file rollback
  await withTempRepo(async (dir) => {
    // 12a. parseDslOps handles PATCH(fanout), FILE (nested markdown fences + regex/backslash), REPLACE, TEST, INSERT
    const dsl = [
      "<<<PATCH file=src/handlers/service01.ts fanout=src/handlers/*.ts",
      "===OLD",
      "export function handleService01(req: { id: string }) {",
      "  return { service: 'service01', id: req.id };",
      "}",
      "===NEW",
      "export function handleService01(req: { id: string }, opts?: { traceId?: string }) {",
      "  return { service: 'service01', id: req.id, traceId: opts?.traceId };",
      "}",
      "<<<END",
      "<<<FILE file=README.md",
      "# Demo",
      "```ts",
      "const re = /\\d+\\/\\w+/;",
      "```",
      "<<<END",
      "<<<REPLACE file=src/a.ts symbol=foo",
      "export function foo() { return 2; }",
      "<<<END",
      '<<<TEST file=tests/a.test.ts name="works" afterLine=3',
      'test("works", () => { expect(1).toBe(1); });',
      "<<<END",
      "<<<INSERT file=src/a.ts afterLine=1",
      "// banner",
      "<<<END",
    ].join("\n");
    const parsedDsl = parseDslOps(dsl);
    assert.equal(parsedDsl.length, 5);
    assert.equal(parsedDsl[0]?.op, "PATCH");
    assert.equal((parsedDsl[0] as any).fanoutGlob, "src/handlers/*.ts");
    assert.equal(parsedDsl[1]?.op, "WRITE_FILE");
    assert.ok((parsedDsl[1] as any).content.includes("```ts") && (parsedDsl[1] as any).content.includes("\\d+"));
    assert.equal(parsedDsl[2]?.op, "REPLACE_BODY");
    assert.equal(parsedDsl[3]?.op, "ADD_TEST_CASE");
    assert.equal(parsedDsl[4]?.op, "INSERT_LINES");

    // 12b. Fuzzy whitespace/CRLF-tolerant PATCH (unique commits; ambiguous rejects)
    const fzDir = join(dir, "src");
    mkdirSync(fzDir, { recursive: true });
    writeFileSync(join(fzDir, "fuzzy.ts"), "export function calc(x: number) {\r\n    return x + 1;\r\n}\r\n", "utf8");
    const fzOk = await runTransform(dir, {
      op: "PATCH",
      file: "src/fuzzy.ts",
      oldCode: "  return x + 1;",
      newCode: "  return x + 2;",
    });
    assert.equal(fzOk.ok, true, fzOk.errorSlice ?? fzOk.summaryLine);
    assert.ok(readFileSync(join(fzDir, "fuzzy.ts"), "utf8").includes("return x + 2;"));

    writeFileSync(join(fzDir, "ambig.ts"), "export function a() {\n  return 1;\n}\nexport function b() {\n  return 1;\n}\n", "utf8");
    const fzAmbig = await runTransform(dir, {
      op: "PATCH",
      file: "src/ambig.ts",
      oldCode: "return 1;",
      newCode: "return 9;",
    });
    assert.equal(fzAmbig.ok, false, "ambiguous duplicate patch match must reject");

    // 12c. L0 deterministic synthesizer
    writeFileSync(join(fzDir, "util.ts"), "export function oldFn(x: number) { return x; }\n", "utf8");
    assert.equal(
      trySynthesizeDeterministicOps(dir, "rename function oldFn to newFn", { targetFile: "src/util.ts", targetSymbol: "oldFn" })?.[0]?.op,
      "RENAME_SYMBOL"
    );
    assert.equal(
      trySynthesizeDeterministicOps(dir, "re-export oldFn from './util.js'", { targetFile: "src/util.ts", targetSymbol: "oldFn" })?.[0]?.op,
      "FORWARD_EXPORT"
    );
    assert.equal(
      trySynthesizeDeterministicOps(dir, "add guard clause if (!x) return 0", { targetFile: "src/util.ts", targetSymbol: "oldFn" })?.[0]?.op,
      "ADD_GUARD_CLAUSE"
    );
    assert.equal(
      trySynthesizeDeterministicOps(dir, "design a caching strategy for oldFn", { targetFile: "src/util.ts", targetSymbol: "oldFn" }),
      null
    );

    // 12d. 10-file 1-to-N fanout with per-file symbol adaptation + atomic rollback on verify failure
    const hDir = join(dir, "src/handlers");
    mkdirSync(hDir, { recursive: true });
    for (let i = 1; i <= 10; i++) {
      const id = String(i).padStart(2, "0");
      writeFileSync(
        join(hDir, `service${id}.ts`),
        `export function handleService${id}(req: { id: string }) {\n  return { service: 'service${id}', id: req.id };\n}\n`,
        "utf8"
      );
    }
    const seedDsl = [
      "<<<PATCH file=src/handlers/service01.ts fanout=src/handlers/*.ts",
      "===OLD",
      "export function handleService01(req: { id: string }) {",
      "  return { service: 'service01', id: req.id };",
      "}",
      "===NEW",
      "export function handleService01(req: { id: string }, opts?: { traceId?: string }) {",
      "  return { service: 'service01', id: req.id, traceId: opts?.traceId };",
      "}",
      "<<<END",
    ].join("\n");
    const expanded = expandFanoutOps(dir, parseMicroOps(seedDsl));
    assert.equal(expanded.length, 10, `expected 10 expanded ops, got ${expanded.length}`);

    const rbAll = await runTransform(dir, seedDsl, 'node -e "console.error(\'src/handlers/service05.ts:1:1 fail\'); process.exit(1)"');
    assert.equal(rbAll.ok, false);
    assert.ok(rbAll.summaryLine.includes("rolledBack=true"));
    for (let i = 1; i <= 10; i++) {
      const id = String(i).padStart(2, "0");
      assert.ok(!readFileSync(join(hDir, `service${id}.ts`), "utf8").includes("traceId"), `service${id}.ts must roll back`);
    }

    const okAll = await runTransform(dir, seedDsl, 'node -e "process.exit(0)"');
    assert.equal(okAll.ok, true, okAll.errorSlice ?? okAll.summaryLine);
    assert.equal(okAll.opsCount, 10);
    for (let i = 1; i <= 10; i++) {
      const id = String(i).padStart(2, "0");
      const content = readFileSync(join(hDir, `service${id}.ts`), "utf8");
      assert.ok(content.includes(`handleService${id}(req: { id: string }, opts?: { traceId?: string })`), `service${id} symbol adapted`);
      assert.ok(content.includes(`service: 'service${id}', id: req.id, traceId: opts?.traceId`), `service${id} stem adapted`);
    }

    // 13. Round 1 fixes: lenient DSL aliases (path= + positional), extractFailureSlice, intra-file dep closure
    const aliasDsl = parseDslOps("<<<FILE path=pkg.json\n{}\n<<<END\n<<<FILE notes.md\n# hi\n<<<END\n<<<TEST file=t.test.ts title=\"ok\" line=4\nexpect(1).toBe(1);\n<<<END");
    assert.equal(aliasDsl.length, 3);
    assert.equal(aliasDsl[0]?.file, "pkg.json");
    assert.equal(aliasDsl[1]?.file, "notes.md");
    assert.equal((aliasDsl[2] as any).testName, "ok");
    assert.equal((aliasDsl[2] as any).afterLine, 4);

    const noisyTestOut = [
      "FAIL src/foo.test.ts > breaks",
      "AssertionError: expected 1 to be 2",
      "Expected: 2",
      "Received: 1",
      ...Array.from({ length: 80 }, (_, i) => `  ✓ passing test #${i} 0ms`),
    ].join("\n");
    const sliced = extractFailureSlice(noisyTestOut, 500);
    assert.ok(sliced.includes("AssertionError") && sliced.includes("Expected: 2"), `failure slice must keep assertion: ${sliced}`);
    assert.ok(!sliced.includes("passing test #79"), "failure slice must drop trailing passing spam");

    // Intra-file dep closure (large file > 1800B referencing top-level regex const)
    const bigSrc = [
      "const LOCAL_REGEX = /^foo/;",
      ...Array.from({ length: 80 }, (_, i) => `export const pad_${i} = 'padding-line-${i}-xxxxxxxxxxxxxxxx';`),
      "export function targetFn(s: string): boolean {",
      "  return LOCAL_REGEX.test(s);",
      "}",
    ].join("\n");
    writeFileSync(join(dir, "src/big.ts"), bigSrc, "utf8");
    clearPacketSessionCache();
    const pBig = buildPacket(dir, "add optional param opts?: { trim?: boolean } to targetFn in src/big.ts", {
      target: "src/big.ts#targetFn",
    });
    assert.ok(pBig.irPacket.includes("const LOCAL_REGEX = /^foo/;"), "intra-file dep closure must prepend referenced LOCAL_REGEX");
    assert.ok(pBig.irPacket.includes("return LOCAL_REGEX.test(s);"), "slice must include targetFn body");

    // 14. Round 3 fixes: comment-stripped IR PATCH, typed arrow fn + rest param guard, fanoutHint
    writeFileSync(
      join(dir, "src/commented.ts"),
      [
        "export function parsePair(raw: string): string[] {",
        "  // Fast-path: no separator present",
        "  if (!raw.includes(':')) {",
        "    return [raw];",
        "  }",
        "  /* split on first colon */",
        "  const idx = raw.indexOf(':');",
        "  return [raw.slice(0, idx), raw.slice(idx + 1)];",
        "}",
      ].join("\n") + "\n",
      "utf8"
    );
    const irPatch = await runTransform(dir, {
      op: "PATCH",
      file: "src/commented.ts",
      oldCode: [
        "if (!raw.includes(':')) {",
        "  return [raw];",
        "}",
        "const idx = raw.indexOf(':');",
        "return [raw.slice(0, idx), raw.slice(idx + 1)];",
      ].join("\n"),
      newCode: [
        "if (!raw.includes(':')) {",
        "  return [raw.trim()];",
        "}",
        "const idx = raw.indexOf(':');",
        "return [raw.slice(0, idx).trim(), raw.slice(idx + 1).trim()];",
      ].join("\n"),
    });
    assert.equal(irPatch.ok, true, `comment-stripped IR patch must succeed: ${irPatch.errorSlice ?? irPatch.summaryLine}`);
    assert.ok(readFileSync(join(dir, "src/commented.ts"), "utf8").includes("return [raw.trim()];"));

    // Ambiguous comment-stripped patch must still reject
    writeFileSync(
      join(dir, "src/ambig_c.ts"),
      "export function a() {\n  // one\n  return 1;\n}\nexport function b() {\n  // two\n  return 1;\n}\n",
      "utf8"
    );
    const ambigC = await runTransform(dir, {
      op: "PATCH",
      file: "src/ambig_c.ts",
      oldCode: "return 1;",
      newCode: "return 2;",
    });
    assert.equal(ambigC.ok, false, "ambiguous comment-stripped patch must still reject");

    // Typed arrow function with rest param must return structured REST_PARAM_UNSUPPORTED (no uncaught SyntaxError)
    writeFileSync(
      join(dir, "src/typed_rest.ts"),
      "export const mergePath: (...paths: string[]) => string = (base: string, sub: string, ...rest: string[]): string => {\n  return [base, sub, ...rest].join('/');\n};\n",
      "utf8"
    );
    const restRes = addOptionalParam(dir, {
      file: "src/typed_rest.ts",
      symbol: "mergePath",
      paramName: "opts",
      paramType: "{ strict?: boolean }",
    });
    assert.equal(restRes.ok, false);
    assert.equal(restRes.status, "REST_PARAM_UNSUPPORTED", `expected REST_PARAM_UNSUPPORTED, got ${restRes.status}: ${restRes.message}`);

    // Typed arrow function WITHOUT rest param must skip TS type annotation and insert in actual params
    writeFileSync(
      join(dir, "src/typed_arrow.ts"),
      "export const greet: (name: string) => string = (name: string): string => {\n  return `hi ${name}`;\n};\n",
      "utf8"
    );
    const arrowRes = addOptionalParam(dir, {
      file: "src/typed_arrow.ts",
      symbol: "greet",
      paramName: "opts",
      paramType: "{ loud?: boolean }",
    });
    assert.equal(arrowRes.ok, true, `typed arrow addOptionalParam failed: ${arrowRes.message}`);
    const arrowSrc = readFileSync(join(dir, "src/typed_arrow.ts"), "utf8");
    assert.ok(arrowSrc.includes("(name: string) => string = (name: string, opts?: { loud?: boolean })"), `unexpected arrowSrc: ${arrowSrc}`);

    // fanoutHint auto-detected when task mentions batch edit across directory with >= 3 files
    clearPacketSessionCache();
    const pFan = buildPacket(dir, "add traceId across all handlers in src/handlers/service01.ts", {
      target: "src/handlers/service01.ts#handleService01",
    });
    assert.equal(pFan.fanoutHint, "src/handlers/*.ts (10 files)", `expected fanoutHint, got ${pFan.fanoutHint}`);

    // 15. Round 4 fixes: multi-PATCH fanout same file, strict preexisting-errors-only, ESM ext self-heal, verified recipes
    const multiSeedDsl = [
      "<<<PATCH file=src/handlers/service01.ts fanout=src/handlers/*.ts",
      "===OLD",
      "export function handleService01(req: { id: string }, opts?: { traceId?: string }) {",
      "===NEW",
      "export function handleService01(req: { id: string }, opts?: { traceId?: string; spanId?: string }) {",
      "<<<END",
      "<<<PATCH file=src/handlers/service01.ts fanout=src/handlers/*.ts",
      "===OLD",
      "  return { service: 'service01', id: req.id, traceId: opts?.traceId };",
      "===NEW",
      "  return { service: 'service01', id: req.id, traceId: opts?.traceId, spanId: opts?.spanId };",
      "<<<END",
    ].join("\n");
    const multiExpanded = expandFanoutOps(dir, parseMicroOps(multiSeedDsl));
    assert.equal(multiExpanded.length, 20, `expected 20 expanded ops (2 patches x 10 files), got ${multiExpanded.length}`);
    const multiRes = await runTransform(dir, multiSeedDsl);
    assert.equal(multiRes.ok, true, multiRes.errorSlice ?? multiRes.summaryLine);
    assert.ok(readFileSync(join(hDir, "service07.ts"), "utf8").includes("spanId: opts?.spanId"));

    // Runtime AssertionError from external script must NEVER be swallowed as preexisting-errors-only
    const fakeVerifyFail = await runTransform(
      dir,
      [{ op: "PATCH", file: "src/handlers/service01.ts", oldCode: "spanId?: string", newCode: "spanId?: string" }],
      'node -e "console.error(\'AssertionError [ERR_ASSERTION]: expected x\\n  at external_check.mjs:12:5\'); process.exit(1)"'
    );
    assert.equal(fakeVerifyFail.ok, false, "AssertionError in external verify script must FAIL, never preexisting-errors-only");
    assert.ok(!fakeVerifyFail.summaryLine.includes("preexisting-errors-only"));

    // ESM relative import extension self-heal
    const esmDir = join(dir, "src/esm_heal");
    mkdirSync(esmDir, { recursive: true });
    writeFileSync(join(esmDir, "helper.ts"), "export const add = (a: number, b: number) => a + b;\n", "utf8");
    const esmRes = await runTransform(
      dir,
      [{ op: "WRITE_FILE", file: "src/esm_heal/main.ts", content: 'import { add } from "./helper";\nconsole.log(add(1, 2));\n' }],
      'node --input-type=module -e "import(\'./src/esm_heal/main.ts\').catch(e => { console.error(e.code, e.message); process.exit(1); })"'
    );
    assert.equal(esmRes.ok, true, `ESM extension self-heal should pass: ${esmRes.errorSlice ?? esmRes.summaryLine}`);
    assert.ok(readFileSync(join(esmDir, "main.ts"), "utf8").includes('"./helper.ts"'), "should rewrite ./helper -> ./helper.ts");

    // Verified recipe auto-mining & 0-LLM replay
    const recDir = join(dir, "src/recipes");
    mkdirSync(recDir, { recursive: true });
    writeFileSync(join(recDir, "a.ts"), "export function calcA(x: number) {\n  return x + 1;\n}\n", "utf8");
    writeFileSync(join(recDir, "b.ts"), "export function calcB(x: number) {\n  return x + 1;\n}\n", "utf8");
    const mined = recordVerifiedRecipe(
      dir,
      "add guard clause if (x < 0) return 0 to calcA in src/recipes/a.ts",
      [{ op: "ADD_GUARD_CLAUSE", file: "src/recipes/a.ts", symbol: "calcA", condition: "x < 0", returnExpr: "0" }]
    );
    assert.ok(mined && listRecipes(dir).length >= 1, "recipe should be persisted");
    const replay = matchVerifiedRecipe(dir, "add guard clause if (x <= 0) return -1 to calcB in src/recipes/b.ts");
    assert.ok(replay !== null, "isomorphic follow-up task should match verified recipe");
    const replayRes = await runTransform(dir, replay!.ops);
    assert.equal(replayRes.ok, true, replayRes.errorSlice ?? replayRes.summaryLine);
    assert.ok(readFileSync(join(recDir, "b.ts"), "utf8").includes("if (x <= 0) return -1;"));

    // 16. Round 5 fix: guard clause synthesizer stops returnExpr before "to fn in file" + addGuardClause PARSE_ERROR guard
    const guardOps = trySynthesizeDeterministicOps(
      dir,
      "add guard clause if (!id) return null to calcA in src/recipes/a.ts",
      { targetFile: "src/recipes/a.ts", targetSymbol: "calcA" }
    );
    assert.ok(guardOps && guardOps[0]?.op === "ADD_GUARD_CLAUSE");
    assert.equal((guardOps[0] as any).returnExpr, "null", `guard returnExpr must not swallow trailing clause: ${JSON.stringify(guardOps[0])}`);
    const badGuard = addGuardClause(dir, {
      file: "src/recipes/a.ts",
      symbol: "calcA",
      condition: "!id",
      returnExpr: "null invalid syntax here",
    });
    assert.equal(badGuard.ok, false);
    assert.equal(badGuard.status, "PARSE_ERROR", `expected PARSE_ERROR, got ${badGuard.status}`);

    // 17. Round 6: bilingual EN+ZH L0 synthesis & 1-to-N batch L0 fanout
    const zhRename = trySynthesizeDeterministicOps(dir, "重命名函数 calcA 为 computeA", { targetFile: "src/recipes/a.ts", targetSymbol: "calcA" });
    assert.equal(zhRename?.[0]?.op, "RENAME_SYMBOL");
    assert.equal((zhRename?.[0] as any)?.renameTo, "computeA");

    const zhExport = trySynthesizeDeterministicOps(dir, "转发导出 calcA 从 './recipes/a.js'", { targetFile: "src/recipes/a.ts", targetSymbol: "calcA" });
    assert.equal(zhExport?.[0]?.op, "FORWARD_EXPORT");

    const zhGuard = trySynthesizeDeterministicOps(dir, "添加守卫 if (x === 0) return -1 到 calcA", { targetFile: "src/recipes/a.ts", targetSymbol: "calcA" });
    assert.equal(zhGuard?.[0]?.op, "ADD_GUARD_CLAUSE");
    assert.equal((zhGuard?.[0] as any)?.condition, "x === 0");
    assert.equal((zhGuard?.[0] as any)?.returnExpr, "-1");

    const zhOpt = trySynthesizeDeterministicOps(dir, "给所有文件添加可选参数 ctx?: { trace?: boolean } 在 src/handlers/*.ts", {
      targetFile: "src/handlers/service01.ts",
      targetSymbol: "handleService01",
    });
    assert.equal(zhOpt?.[0]?.op, "ADD_OPT_PARAM");
    assert.equal((zhOpt?.[0] as any)?.fanoutGlob, "src/handlers/*.ts");
    const zhBatchRes = await runTransform(dir, zhOpt!);
    assert.equal(zhBatchRes.ok, true, zhBatchRes.errorSlice ?? zhBatchRes.summaryLine);
    assert.equal(zhBatchRes.opsCount, 10, "batch L0 fanout must apply across all 10 handlers");
    assert.ok(readFileSync(join(hDir, "service10.ts"), "utf8").includes("ctx?: { trace?: boolean }"));

    // 18. Round 7: bilingual canonical recipe replay, cross-repo global store, fanoutGlob recipe, patchSkeleton
    const globalRecPath = join(dir, "global_recipes.json");
    const prevGlobal = process.env.GRAPHFLOW_GLOBAL_RECIPES_PATH;
    process.env.GRAPHFLOW_GLOBAL_RECIPES_PATH = globalRecPath;
    try {
      const repoA = join(dir, "repoA");
      const repoB = join(dir, "repoB");
      mkdirSync(join(repoA, "src"), { recursive: true });
      mkdirSync(join(repoB, "src"), { recursive: true });
      writeFileSync(join(repoA, "src/alpha.ts"), "export function alpha(x: number) {\n  return x;\n}\n", "utf8");
      writeFileSync(join(repoB, "src/beta.ts"), "export function beta(x: number) {\n  return x;\n}\n", "utf8");
      const recA = recordVerifiedRecipe(
        repoA,
        "add guard clause if (!x) return 0 to alpha in src/alpha.ts",
        [{ op: "ADD_GUARD_CLAUSE", file: "src/alpha.ts", symbol: "alpha", condition: "!x", returnExpr: "0" }],
        { shareGlobal: true }
      );
      assert.ok(recA && existsSync(globalRecPath), "global recipe file must be created");
      // Replay inside a DIFFERENT repo using a paraphrased CHINESE prompt!
      const crossHit = matchVerifiedRecipe(repoB, "添加前置守卫 if (!x) return -1 到 beta 在 src/beta.ts");
      assert.ok(crossHit !== null, "paraphrased Chinese prompt must hit cross-repo global recipe");
      assert.equal(crossHit!.source, "global");
      const crossRes = await runTransform(repoB, crossHit!.ops);
      assert.equal(crossRes.ok, true, crossRes.errorSlice ?? crossRes.summaryLine);
      assert.ok(readFileSync(join(repoB, "src/beta.ts"), "utf8").includes("if (!x) return -1;"));

      clearPacketSessionCache();
      const pSkel = buildPacket(dir, "add traceId across all handlers in src/handlers/service01.ts", {
        target: "src/handlers/service01.ts#handleService01",
      });
      assert.ok(pSkel.patchSkeleton?.includes("fanout=src/handlers/*.ts"), `expected patchSkeleton, got ${pSkel.patchSkeleton}`);
    } finally {
      if (prevGlobal === undefined) delete process.env.GRAPHFLOW_GLOBAL_RECIPES_PATH;
      else process.env.GRAPHFLOW_GLOBAL_RECIPES_PATH = prevGlobal;
    }

    // 19. Round 8: multi-language v5 engine (Python, Go, Rust IR compression + AST primitives + fanout)
    const pyDir = join(dir, "py_pkg");
    const goDir = join(dir, "go_pkg");
    const rsDir = join(dir, "rs_pkg");
    mkdirSync(pyDir, { recursive: true });
    mkdirSync(goDir, { recursive: true });
    mkdirSync(rsDir, { recursive: true });
    writeFileSync(
      join(pyDir, "mod.py"),
      [
        "import os",
        "def helper(a: int) -> int:",
        "    x = a + 1",
        "    y = x * 2",
        "    z = y - 1",
        "    return z",
        "",
        "def compute(name: str) -> str:",
        '    """Compute greeting."""',
        '    return f"hi {name}"',
      ].join("\n") + "\n",
      "utf8"
    );
    const pyIr = encodeCodeToIR(readFileSync(join(pyDir, "mod.py"), "utf8"), "py_pkg/mod.py", undefined, { focusSymbol: "compute", useDict: false });
    assert.ok(pyIr.ir.includes("# ...") && pyIr.ir.includes("Compute greeting"), `Python IR should fold helper and keep compute: ${pyIr.ir}`);
    const pyOpt = addOptionalParam(dir, { file: "py_pkg/mod.py", symbol: "compute", paramName: "loud", paramType: "bool", defaultValue: "False" });
    assert.equal(pyOpt.ok, true, pyOpt.message);
    const pyGuard = addGuardClause(dir, { file: "py_pkg/mod.py", symbol: "compute", condition: "not name", returnExpr: '""' });
    assert.equal(pyGuard.ok, true, pyGuard.message);
    const pyAfter = readFileSync(join(pyDir, "mod.py"), "utf8");
    assert.ok(pyAfter.includes("def compute(name: str, loud: bool = False) -> str:"), `bad pyOpt: ${pyAfter}`);
    assert.ok(pyAfter.includes('"""Compute greeting."""\n    if not name: return ""'), `guard must follow docstring: ${pyAfter}`);

    writeFileSync(
      join(goDir, "svc.go"),
      ["package svc", "func Helper(a int) int {", "\tx := a + 1", "\ty := x * 2", "\tz := y - 1", "\treturn z", "}", "func Greet(name string) string {", '\treturn "hi " + name', "}"].join("\n") + "\n",
      "utf8"
    );
    const goIr = encodeCodeToIR(readFileSync(join(goDir, "svc.go"), "utf8"), "go_pkg/svc.go", undefined, { focusSymbol: "Greet", useDict: false });
    assert.ok(goIr.ir.includes("{ ... }") && goIr.ir.includes("func Greet"), `Go IR failed: ${goIr.ir}`);
    const goOpt = addOptionalParam(dir, { file: "go_pkg/svc.go", symbol: "Greet", paramName: "loud", paramType: "bool" });
    const goGuard = addGuardClause(dir, { file: "go_pkg/svc.go", symbol: "Greet", condition: 'name == ""', returnExpr: '""' });
    assert.ok(goOpt.ok && goGuard.ok, `Go primitives failed: ${goOpt.message} | ${goGuard.message}`);
    assert.ok(readFileSync(join(goDir, "svc.go"), "utf8").includes("func Greet(name string, loud bool) string"));

    writeFileSync(
      join(rsDir, "lib.rs"),
      ["pub fn helper(a: i32) -> i32 {", "    let x = a + 1;", "    let y = x * 2;", "    let z = y - 1;", "    z", "}", "pub fn greet(name: &str) -> String {", '    format!("hi {}", name)', "}"].join("\n") + "\n",
      "utf8"
    );
    const rsIr = encodeCodeToIR(readFileSync(join(rsDir, "lib.rs"), "utf8"), "rs_pkg/lib.rs", undefined, { focusSymbol: "greet", useDict: false });
    assert.ok(rsIr.ir.includes("{ ... }") && rsIr.ir.includes("pub fn greet"), `Rust IR failed: ${rsIr.ir}`);
    const rsOpt = addOptionalParam(dir, { file: "rs_pkg/lib.rs", symbol: "greet", paramName: "loud", paramType: "bool" });
    const rsGuard = addGuardClause(dir, { file: "rs_pkg/lib.rs", symbol: "greet", condition: "name.is_empty()", returnExpr: "String::new()" });
    assert.ok(rsOpt.ok && rsGuard.ok, `Rust primitives failed: ${rsOpt.message} | ${rsGuard.message}`);
    assert.ok(readFileSync(join(rsDir, "lib.rs"), "utf8").includes("pub fn greet(name: &str, loud: bool) -> String"));

    // 20. Round 9: crossFilePlan multi-caller closure, DSL_MARKER_LEAK guard, Go/Rust 1-to-N fanout
    const cfDir = join(dir, "cf_ts");
    mkdirSync(join(cfDir, "core"), { recursive: true });
    mkdirSync(join(cfDir, "api"), { recursive: true });
    writeFileSync(join(cfDir, "core/pricing.ts"), "export function calcPrice(amount: number): number {\n  return amount * 1.1;\n}\n", "utf8");
    writeFileSync(join(cfDir, "api/cart.ts"), 'import { calcPrice } from "../core/pricing.js";\nexport function cartTotal(a: number) {\n  return calcPrice(a);\n}\n', "utf8");
    writeFileSync(join(cfDir, "api/order.ts"), 'import { calcPrice } from "../core/pricing.js";\nexport function orderTotal(a: number) {\n  return calcPrice(a);\n}\n', "utf8");
    clearPacketSessionCache();
    const cfPacket = buildPacket(cfDir, "across modules refactor calcPrice and update callers in api", {
      target: "core/pricing.ts#calcPrice",
    });
    assert.equal(cfPacket.route, "PACKET_ONE_SHOT", `expected PACKET_ONE_SHOT, got ${cfPacket.route}`);
    assert.ok(cfPacket.crossFilePlan && cfPacket.crossFilePlan.length >= 2, `expected >=2 callers in crossFilePlan, got ${JSON.stringify(cfPacket.crossFilePlan)}`);
    assert.ok(cfPacket.crossFilePlan!.some((c) => c.file.includes("cart.ts") && c.snippet.includes("calcPrice")));

    const leakRes = await runTransform(dir, {
      op: "PATCH",
      file: "src/recipes/a.ts",
      oldCode: "return x + 1;",
      newCode: "===NEW\nreturn x + 2;",
    });
    assert.equal(leakRes.ok, false);
    assert.ok(leakRes.summaryLine.includes("DSL_MARKER_LEAK"), `expected DSL_MARKER_LEAK, got ${leakRes.summaryLine}`);

    const goFanDir = join(dir, "go_fan");
    const rsFanDir = join(dir, "rs_fan");
    mkdirSync(goFanDir, { recursive: true });
    mkdirSync(rsFanDir, { recursive: true });
    for (let i = 1; i <= 5; i++) {
      writeFileSync(join(goFanDir, `h0${i}.go`), `package h\nfunc Handle0${i}(req string) string {\n\treturn "h0${i}:" + req\n}\n`, "utf8");
      writeFileSync(join(rsFanDir, `r0${i}.rs`), `pub fn handle_0${i}(req: &str) -> String {\n    format!("r0${i}:{}", req)\n}\n`, "utf8");
    }
    const goFanRes = await runTransform(dir, [{ op: "ADD_GUARD_CLAUSE", file: "go_fan/h01.go", symbol: "Handle01", condition: 'req == ""', returnExpr: '""', fanoutGlob: "go_fan/*.go" }]);
    const rsFanRes = await runTransform(dir, [{ op: "ADD_GUARD_CLAUSE", file: "rs_fan/r01.rs", symbol: "handle_01", condition: "req.is_empty()", returnExpr: "String::new()", fanoutGlob: "rs_fan/*.rs" }]);
    assert.equal(goFanRes.ok && goFanRes.opsCount === 5, true, `Go fanout failed: ${goFanRes.summaryLine} ${goFanRes.errorSlice ?? ""}`);
    assert.equal(rsFanRes.ok && rsFanRes.opsCount === 5, true, `Rust fanout failed: ${rsFanRes.summaryLine} ${rsFanRes.errorSlice ?? ""}`);
    assert.ok(readFileSync(join(goFanDir, "h05.go"), "utf8").includes('if req == "" { return "" }'));
    assert.ok(readFileSync(join(rsFanDir, "r05.rs"), "utf8").includes("if req.is_empty() { return String::new(); }"));

    // Round 9 follow-up: nested parens inside guard condition (e.g. Rust req.is_empty(), Python len(x) == 0)
    const rsL0 = trySynthesizeDeterministicOps(
      dir,
      "add guard clause if (req.is_empty()) return String::new() across all rs_fan/*.rs",
      { targetFile: "rs_fan/r01.rs", targetSymbol: "handle_01" }
    );
    assert.equal(rsL0?.[0]?.op, "ADD_GUARD_CLAUSE");
    assert.equal((rsL0?.[0] as any)?.condition, "req.is_empty()");
    assert.equal((rsL0?.[0] as any)?.returnExpr, "String::new()");

    // 21. Round 12/13: Go/Rust extractFailureSlice + portable checksummed recipe pack export/import
    const goErr = [
      "ok  pkg/util 0.01s",
      "--- FAIL: TestPrice (0.00s)",
      "    pricing_test.go:18: expected 110, got 100",
      "FAIL",
    ].join("\n");
    const goSlice = extractFailureSlice(goErr, 400);
    assert.ok(goSlice.includes("--- FAIL: TestPrice") && goSlice.includes("pricing_test.go:18"), `bad Go slice: ${goSlice}`);

    const rsErr = [
      "compiling rs_app v0.1.0",
      "error[E0308]: mismatched types",
      "test auth::tests::bad_token ... FAILED",
    ].join("\n");
    const rsSlice = extractFailureSlice(rsErr, 400);
    assert.ok(rsSlice.includes("error[E0308]") && rsSlice.includes("bad_token ... FAILED"), `bad Rust slice: ${rsSlice}`);

    const packFile = join(dir, "team-pack.json");
    const exp = exportRecipePack(dir, packFile);
    assert.ok(exp.count >= 1 && exp.checksum.length === 64, "recipe pack export must emit sha256 checksum");
    const targetRepo = join(dir, "team_import_target");
    mkdirSync(targetRepo, { recursive: true });
    const imp = importRecipePack(targetRepo, packFile);
    assert.equal(imp.ok, true, imp.error);
    assert.equal(imp.imported, exp.count);
    // Tampered checksum must reject
    const tamperedFile = join(dir, "tampered-pack.json");
    const badPack = { ...exp, checksum: "0".repeat(64) };
    writeFileSync(tamperedFile, JSON.stringify(badPack), "utf8");
    const badImp = importRecipePack(targetRepo, tamperedFile);
    assert.equal(badImp.ok, false, "tampered recipe pack must be rejected");

    // Multi-language test file exclusion in fanout (never inject guards into *_test.go / *_test.rs / test_*.py)
    writeFileSync(join(goFanDir, "h_test.go"), 'package h\nfunc TestH(t *testing.T) { return }\n', "utf8");
    writeFileSync(join(rsFanDir, "r_test.rs"), "#[test]\nfn test_r() {}\n", "utf8");
    const goFanSkipTest = expandFanoutOps(dir, [{ op: "ADD_GUARD_CLAUSE", file: "go_fan/h01.go", symbol: "Handle01", condition: 'req == ""', returnExpr: '""', fanoutGlob: "go_fan/*.go" }]);
    const rsFanSkipTest = expandFanoutOps(dir, [{ op: "ADD_GUARD_CLAUSE", file: "rs_fan/r01.rs", symbol: "handle_01", condition: "req.is_empty()", returnExpr: "String::new()", fanoutGlob: "rs_fan/*.rs" }]);
    assert.ok(!goFanSkipTest.some((o) => o.file.endsWith("_test.go")), "fanout must skip *_test.go");
    assert.ok(!rsFanSkipTest.some((o) => o.file.endsWith("_test.rs")), "fanout must skip *_test.rs");
  });

  console.log("PASS v5-compiler: features, 4-class router, lossless dict, IR codec, 4 AST primitives, macro cache, speculative evaluator, packet/transform, MCP v5 profile");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
