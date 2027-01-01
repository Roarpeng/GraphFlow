import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addGuardClause,
  addOptionalParam,
  buildDictionary,
  buildPacket,
  clearPacketSessionCache,
  decodeWithDict,
  encodeCodeToIR,
  encodeWithDict,
  evaluateCandidatesSpeculatively,
  extractFeatures,
  forwardBarrelExport,
  listMacros,
  loadOrBuildDictionary,
  matchMacro,
  parseMicroOps,
  recordVerifiedMacro,
  renameSymbolPrimitive,
  routeTask,
  runTransform,
} from "../src/v5/index.js";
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

  // 8. MCP dual-profile schema size check
  const prevProfile = process.env.GRAPHFLOW_MCP_PROFILE;
  try {
    delete process.env.GRAPHFLOW_MCP_PROFILE;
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

  console.log("PASS v5-compiler: features, 4-class router, lossless dict, IR codec, 4 AST primitives, macro cache, speculative evaluator, packet/transform, MCP v5 profile");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
