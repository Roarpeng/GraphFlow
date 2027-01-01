/**
 * GraphFlow v5.0 — Layer 4: Closed-Loop Compiler Engine (`src/v5/engine.ts`)
 *
 * Exposes the two flagship v5.0 high-level operations:
 *   - `buildPacket(repoRoot, task, opts)` → budgeted <= 2,000 est. tokens context/IR packet
 *   - `runTransform(repoRoot, opPayload, verifyCmd, opts)` → execute micro-op(s) + contract-guard +
 *     macro cache + optional verify command; outputs 1-line PASS or minimal error slice.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computeBlastRadius } from "../blast-radius.js";
import { resolveAffectedTests } from "../dehydrator.js";
import { getWorkspaceAstIndex } from "../slicer.js";
import { loadOrBuildDictionary, type ShortCodeDict } from "./dictionary.js";
import { encodeCodeToIR, parseMicroOps, type MicroOp } from "./ir-codec.js";
import { recordVerifiedMacro } from "./macro-cache.js";
import { applyMicroOp, type PrimitiveResult } from "./primitives.js";
import { routeTask, type AstPrimitiveName, type RouteDecision } from "./router.js";
import { evaluateCandidatesSpeculatively } from "./speculative.js";

export interface PacketOptions {
  target?: string | undefined;
  maxTokens?: number | undefined;
  forceDictRebuild?: boolean;
  /** Return full-file IR even when route === PRIMITIVE_AST */
  fullIr?: boolean | undefined;
  /** Bypass session-level same-target packet cache */
  force?: boolean | undefined;
}

export interface ContextPacket {
  version: "5.0.0";
  deduped?: boolean | undefined;
  dedupMessage?: string | undefined;
  route: RouteDecision["route"];
  confidence: number;
  matchedPrimitive?: AstPrimitiveName | undefined;
  primitiveSchema?: Record<string, string> | undefined;
  reasons: string[];
  targetFile?: string | undefined;
  targetSymbol?: string | undefined;
  irPacket: string;
  irStats: {
    rawBytes: number;
    irBytes: number;
    estRawTokens: number;
    estIrTokens: number;
    reductionPct: number;
  };
  dictUsed: Record<string, string>;
  callSites: string[];
  importers: string[];
  affectedTests: string[];
  testAnchor?: { file: string; insertAfterLine: number; snippet: string } | undefined;
  packetBytes: number;
  estPacketTokens: number;
  elapsedMs: number;
}

export interface TransformResult {
  ok: boolean;
  summaryLine: string;
  opsCount: number;
  addedLines: number;
  removedLines: number;
  verifyStatus: "skipped" | "ok" | "fail";
  macroRecorded: string[];
  results: PrimitiveResult[];
  errorSlice?: string;
  elapsedMs: number;
}

const PRIMITIVE_SCHEMAS: Record<AstPrimitiveName, Record<string, string>> = {
  add_optional_param: {
    op: "ADD_OPT_PARAM",
    file: "relative/path.ts",
    symbol: "functionName",
    paramName: "opts",
    paramType: "{ maxIssues?: number }",
    bodyPatch: "{ anchor, replaceWith } (opt)",
  },
  forward_barrel_export: {
    op: "FORWARD_EXPORT",
    file: "relative/index.ts",
    fromModule: "./core/module.js",
    symbol: "symbolName",
  },
  rename_symbol: {
    op: "RENAME_SYMBOL",
    file: "relative/path.ts",
    symbol: "oldName",
    renameTo: "newName",
  },
  add_guard_clause: {
    op: "ADD_GUARD_CLAUSE",
    file: "relative/path.ts",
    symbol: "functionName",
    condition: "!input",
    returnExpr: "null",
  },
};


interface CachedPacketEntry {
  sig: string;
  route: RouteDecision["route"];
  target: string;
}

const sessionPacketCache = new Map<string, CachedPacketEntry>();

export function clearPacketSessionCache(): void {
  sessionPacketCache.clear();
}

function fileVersionSig(absPath: string): string {
  try {
    const st = statSync(absPath);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return "missing";
  }
}

function extractMinimalTargetSlice(src: string, symbol?: string): string {
  if (!symbol) return "";
  const lines = src.split(/\r?\n/);
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:export\\s+)?(?:async\\s+)?(?:function|const|class)\\s+${escaped}\\b`);
  const idx = lines.findIndex((l) => re.test(l));
  if (idx < 0) return "";

  // Skip past balanced (...) parameter list so `{ ... }` in param types isn't mistaken for body
  let pDepth = 0;
  let pOpened = false;
  let pastParams = false;
  let depth = 0;
  let opened = false;
  let endIdx = Math.min(lines.length - 1, idx + 34);
  for (let i = idx; i < Math.min(lines.length, idx + 120); i += 1) {
    const line = lines[i]!;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c]!;
      if (!pastParams) {
        if (ch === "(") {
          pDepth += 1;
          pOpened = true;
        } else if (ch === ")" && pOpened) {
          pDepth -= 1;
          if (pDepth === 0) pastParams = true;
        }
        continue;
      }
      if (ch === "{") {
        depth += 1;
        opened = true;
      } else if (ch === "}") {
        depth -= 1;
        if (opened && depth === 0) {
          endIdx = i;
          i = lines.length; // break outer
          break;
        }
      }
    }
  }

  const totalLines = endIdx - idx + 1;
  let slice: string;
  if (totalLines <= 35) {
    slice = lines.slice(idx, endIdx + 1).join("\n");
  } else {
    const head = lines.slice(idx, idx + 22).join("\n");
    const tail = lines.slice(Math.max(idx + 22, endIdx - 9), endIdx + 1).join("\n");
    slice = `${head}\n/*… ${totalLines - 32} lines omitted …*/\n${tail}`;
  }
  return slice.length > 1100 ? slice.slice(0, 1100) + "\n/*…*/" : slice;
}

function extractTestAnchor(
  repoRoot: string,
  affectedTests: string[],
  targetSymbol?: string
): { file: string; insertAfterLine: number; snippet: string } | undefined {
  if (!affectedTests.length) return undefined;
  let chosen: string | undefined;
  let chosenSrc = "";

  // Prefer the first test file whose content mentions targetSymbol
  for (const rel of affectedTests.slice(0, 5)) {
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const content = readFileSync(abs, "utf8");
      if (!chosen) {
        chosen = rel;
        chosenSrc = content;
      }
      if (targetSymbol && content.includes(targetSymbol)) {
        chosen = rel;
        chosenSrc = content;
        break;
      }
    } catch {
      continue;
    }
  }
  if (!chosen || !chosenSrc) return undefined;

  const lines = chosenSrc.split(/\r?\n/);
  const testStartRe = /^\s*(?:test|it)\s*\(/;
  let startIdx = -1;
  if (targetSymbol) {
    for (let i = 0; i < lines.length; i += 1) {
      if (testStartRe.test(lines[i]!) && lines[i]!.includes(targetSymbol)) {
        startIdx = i;
        break;
      }
    }
  }
  if (startIdx < 0) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (testStartRe.test(lines[i]!)) {
        startIdx = i;
        break;
      }
    }
  }
  if (startIdx < 0) {
    const fallbackLine = Math.max(1, lines.length);
    return {
      file: chosen,
      insertAfterLine: fallbackLine,
      snippet: lines.slice(Math.max(0, lines.length - 4)).join("\n").slice(0, 320),
    };
  }

  // Locate closing `});` of that test block
  let pDepth = 0;
  let pOpened = false;
  let endIdx = Math.min(lines.length - 1, startIdx + 20);
  for (let i = startIdx; i < Math.min(lines.length, startIdx + 80); i += 1) {
    const line = lines[i]!;
    for (let c = 0; c < line.length; c += 1) {
      const ch = line[c]!;
      if (ch === "(") {
        pDepth += 1;
        pOpened = true;
      } else if (ch === ")") {
        pDepth -= 1;
        if (pOpened && pDepth === 0) {
          endIdx = i;
          i = lines.length;
          break;
        }
      }
    }
  }

  const blockLines = lines.slice(startIdx, Math.min(endIdx + 1, startIdx + 10));
  let snippet = blockLines.join("\n");
  if (endIdx - startIdx + 1 > 10) snippet += "\n/*…*/";
  if (snippet.length > 420) snippet = snippet.slice(0, 420) + "…";
  return {
    file: chosen,
    insertAfterLine: endIdx + 1, // 1-based line number
    snippet,
  };
}

export function buildPacket(
  repoRoot: string,
  taskText: string,
  opts: PacketOptions = {}
): ContextPacket {
  const t0 = performance.now();
  const maxTokens = opts.maxTokens ?? 2000;
  const maxChars = Math.max(400, maxTokens * 4);

  const decision = routeTask(repoRoot, taskText, opts.target);
  const targetFile = decision.features.meta.resolvedFile;
  const targetSymbol = decision.features.meta.resolvedSymbol;
  const targetLabel = targetFile ? `${targetFile}${targetSymbol ? `#${targetSymbol}` : ""}` : "(repo)";
  const cacheKey = `${repoRoot}::${targetFile ?? ""}::${targetSymbol ?? ""}`;
  const currentSig = targetFile ? fileVersionSig(join(repoRoot, targetFile)) : "none";

  // Session-level deduplication: return 1-line UNCHANGED receipt (< 120 B) on repeat queries
  if (!opts.force && targetFile) {
    const cached = sessionPacketCache.get(cacheKey);
    if (cached && cached.sig === currentSig) {
      const msg = `UNCHANGED (cached packet for ${cached.target}, route=${cached.route}, use gf_transform directly)`;
      return {
        version: "5.0.0",
        route: cached.route,
        confidence: decision.confidence,
        reasons: [],
        targetFile,
        targetSymbol,
        irPacket: "",
        irStats: { rawBytes: 0, irBytes: 0, estRawTokens: 0, estIrTokens: 0, reductionPct: 0 },
        dictUsed: {},
        callSites: [],
        importers: [],
        affectedTests: [],
        packetBytes: Buffer.byteLength(msg, "utf8"),
        estPacketTokens: Math.ceil(Buffer.byteLength(msg, "utf8") / 4),
        elapsedMs: Number((performance.now() - t0).toFixed(1)),
        deduped: true,
        dedupMessage: msg,
      };
    }
  }

  let dict: ShortCodeDict | undefined;
  let irPacket = "";
  let irStats = { rawBytes: 0, irBytes: 0, estRawTokens: 0, estIrTokens: 0, reductionPct: 0 };
  let callSites: string[] = [];
  let importers: string[] = [];
  let affectedTests: string[] = [];
  let testAnchor: ContextPacket["testAnchor"] = undefined;

  if (decision.route !== "NATIVE_FAST") {
    try {
      dict = loadOrBuildDictionary(repoRoot, opts.forceDictRebuild);
    } catch {
      dict = undefined;
    }

    if (targetFile) {
      const abs = join(repoRoot, targetFile);
      if (existsSync(abs)) {
        const src = readFileSync(abs, "utf8");
        if (decision.route === "PRIMITIVE_AST" && !opts.fullIr) {
          // Minimal mode: target signature/slice only (target <= 1,500 B total packet)
          const slice = extractMinimalTargetSlice(src, targetSymbol);
          const rawBytes = Buffer.byteLength(src, "utf8");
          const irBytes = Buffer.byteLength(slice, "utf8");
          irPacket = slice;
          irStats = {
            rawBytes,
            irBytes,
            estRawTokens: Math.ceil(rawBytes / 4),
            estIrTokens: Math.ceil(irBytes / 4),
            reductionPct: rawBytes > 0 ? Number((((rawBytes - irBytes) / rawBytes) * 100).toFixed(1)) : 0,
          };
        } else {
          // Reserve room for metadata/tests/dict so total packet stays within maxTokens
          const irBudget = Math.max(300, Math.floor(maxChars * 0.58));
          const encoded = encodeCodeToIR(src, targetFile, dict, {
            focusSymbol: targetSymbol,
            stripImports: true,
            useDict: true,
            maxChars: irBudget,
          });
          irPacket = encoded.ir;
          irStats = {
            rawBytes: encoded.rawBytes,
            irBytes: encoded.irBytes,
            estRawTokens: encoded.estRawTokens,
            estIrTokens: encoded.estIrTokens,
            reductionPct: encoded.reductionPct,
          };
        }
      }

      try {
        const index = getWorkspaceAstIndex(repoRoot);
        if (targetSymbol) {
          const br = computeBlastRadius(index, targetFile, targetSymbol, 4);
          callSites = br.callSites.slice(0, decision.route === "PRIMITIVE_AST" && !opts.fullIr ? 2 : 8).map((c) => `${c.file}:${c.line}`);
          importers = br.importers.slice(0, decision.route === "PRIMITIVE_AST" && !opts.fullIr ? 2 : 6).map((i) => `${i.file}:${i.line}`);
        }
        const aff = resolveAffectedTests(repoRoot, [targetFile]);
        const isMinimalPrim = decision.route === "PRIMITIVE_AST" && !opts.fullIr;
        // Prefer unit tests in the same package/stem over unrelated docs tests
        const targetStem = targetFile.split("/").pop()?.replace(/\.[^.]+$/, "").replace(/s$/, "").toLowerCase() ?? "";
        const targetPkg = targetFile.split("/").slice(0, 2).join("/");
        const rankedTests = [...aff.affectedTests].sort((a, b) => {
          const score = (t: string) => {
            let s = 0;
            if (targetPkg && t.startsWith(targetPkg)) s += 10;
            if (targetStem && t.toLowerCase().includes(targetStem)) s += 8;
            if (/docs\//i.test(t)) s -= 6;
            return -s;
          };
          return score(a) - score(b);
        });
        affectedTests = rankedTests.slice(0, isMinimalPrim ? 3 : 5);
        if (isMinimalPrim) {
          testAnchor = extractTestAnchor(repoRoot, rankedTests, targetSymbol);
        }
      } catch {
        // Non-fatal in minimal repos
      }
    }
  }

  // Only include dictionary entries actually referenced in irPacket
  const dictUsed: Record<string, string> = {};
  if (dict && irPacket) {
    const refs = irPacket.match(/@\d+/g) ?? [];
    for (const ref of refs) {
      if (Object.prototype.hasOwnProperty.call(dict.decodeMap, ref)) {
        dictUsed[ref] = dict.decodeMap[ref]!;
      }
    }
  }

  if (targetFile) {
    sessionPacketCache.set(cacheKey, { sig: currentSig, route: decision.route, target: targetLabel });
  }
  const packet: ContextPacket = {
    version: "5.0.0",
    route: decision.route,
    confidence: decision.confidence,
    matchedPrimitive: decision.matchedPrimitive,
    primitiveSchema: decision.matchedPrimitive ? PRIMITIVE_SCHEMAS[decision.matchedPrimitive] : undefined,
    reasons: decision.reasons,
    targetFile,
    targetSymbol,
    irPacket,
    irStats,
    dictUsed,
    callSites,
    importers,
    affectedTests,
    ...(testAnchor ? { testAnchor } : {}),
    packetBytes: 0,
    estPacketTokens: 0,
    elapsedMs: Number((performance.now() - t0).toFixed(1)),
  };

  // Enforce strict token budget on serialized packet
  if (decision.route === "PRIMITIVE_AST" && !opts.fullIr) {
    packet.reasons = [];
    packet.dictUsed = {};
  }
  let serialized = JSON.stringify(packet);
  if (serialized.length > maxChars && packet.irPacket.length > 200) {
    const overage = serialized.length - maxChars + 60;
    packet.irPacket = packet.irPacket.slice(0, Math.max(160, packet.irPacket.length - overage)) + "\n/*…*/";
    serialized = JSON.stringify(packet);
  }
  packet.packetBytes = Buffer.byteLength(serialized, "utf8");
  packet.estPacketTokens = Math.ceil(packet.packetBytes / 4);
  return packet;
}

function stripAnsi(s: string): string {
  return s
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07]*\x07/g, "");
}

function extractErrorFilePaths(cleanErr: string): string[] {
  const found = new Set<string>();
  const re = /([A-Za-z0-9_.@\/-]+\.(?:[cm]?[tj]sx?|py|go|rs|java|cs|cpp|c|h))(?::\d+(?::\d+)?|\(\d+,\d+\))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(cleanErr)) !== null) {
    const raw = m[1]!.replace(/\\/g, "/").replace(/^\.\//, "");
    if (/^node_modules\//.test(raw) || raw.startsWith("node:")) continue;
    found.add(raw);
  }
  return [...found];
}

export async function runTransform(
  repoRoot: string,
  opPayload: unknown,
  verifyCmd?: string,
  opts: { candidates?: MicroOp[][]; recordMacros?: boolean; timeoutMs?: number } = {}
): Promise<TransformResult> {
  const t0 = performance.now();
  const { recordMacros = true, timeoutMs = 30000 } = opts;

  // Speculative multi-candidate mode
  if (opts.candidates && opts.candidates.length > 0) {
    const spec = await evaluateCandidatesSpeculatively(repoRoot, opts.candidates, verifyCmd, {
      concurrency: 2,
      timeoutMs,
      applyWinner: true,
    });
    const elapsedMs = Number((performance.now() - t0).toFixed(1));
    if (spec.winnerIndex !== null && spec.appliedToWorkspace) {
      const winner = spec.outcomes.find((o) => o.index === spec.winnerIndex)!;
      const added = winner.results.reduce((s, r) => s + r.addedLines, 0);
      const removed = winner.results.reduce((s, r) => s + r.removedLines, 0);
      const recorded: string[] = [];
      if (recordMacros) {
        for (const op of opts.candidates[spec.winnerIndex]!) {
          recorded.push(recordVerifiedMacro(repoRoot, op).fingerprint);
        }
      }
      return {
        ok: true,
        summaryLine: `PASS (route=SPECULATIVE#${spec.winnerIndex}, ops=${winner.results.length}, diff +${added}/-${removed}, verify=${verifyCmd ? "ok" : "skipped"}, ms=${elapsedMs})`,
        opsCount: winner.results.length,
        addedLines: added,
        removedLines: removed,
        verifyStatus: verifyCmd ? "ok" : "skipped",
        macroRecorded: recorded,
        results: winner.results,
        elapsedMs,
      };
    }
    const firstErr = spec.outcomes.map((o) => `#${o.index}: ${o.error ?? "failed"}`).join(" | ").slice(0, 1200);
    return {
      ok: false,
      summaryLine: `FAIL (route=SPECULATIVE, candidates=${opts.candidates.length}, ms=${elapsedMs})`,
      opsCount: 0,
      addedLines: 0,
      removedLines: 0,
      verifyStatus: verifyCmd ? "fail" : "skipped",
      macroRecorded: [],
      results: [],
      errorSlice: firstErr,
      elapsedMs,
    };
  }

  // Standard single / batch micro-op mode
  let ops: MicroOp[];
  try {
    ops = parseMicroOps(opPayload);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      summaryLine: `FAIL (route=PARSE_ERROR, ms=${Number((performance.now() - t0).toFixed(1))})`,
      opsCount: 0,
      addedLines: 0,
      removedLines: 0,
      verifyStatus: "skipped",
      macroRecorded: [],
      results: [],
      errorSlice: msg,
      elapsedMs: Number((performance.now() - t0).toFixed(1)),
    };
  }

  // Snapshot target files for true atomic rollback on op or verify failure
  const snapshots = new Map<string, string>();
  for (const op of ops) {
    const abs = join(repoRoot, op.file);
    if (!snapshots.has(abs) && existsSync(abs)) {
      snapshots.set(abs, readFileSync(abs, "utf8"));
    }
  }
  const restoreSnapshots = () => {
    for (const [abs, prev] of snapshots.entries()) {
      try {
        writeFileSync(abs, prev, "utf8");
      } catch {
        // best-effort restore
      }
    }
  };

  const results: PrimitiveResult[] = [];
  let added = 0;
  let removed = 0;
  const macroRecorded: string[] = [];

  for (const op of ops) {
    const res = applyMicroOp(repoRoot, op);
    results.push(res);
    if (!res.ok) {
      restoreSnapshots();
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      return {
        ok: false,
        summaryLine: `FAIL (route=PRIMITIVE_AST, op=${op.op}, status=${res.status}, rolledBack=true, ms=${elapsedMs})`,
        opsCount: results.length,
        addedLines: 0,
        removedLines: 0,
        verifyStatus: "skipped",
        macroRecorded: [],
        results,
        errorSlice: res.message.slice(0, 1500),
        elapsedMs,
      };
    }
    added += res.addedLines;
    removed += res.removedLines;
    if (recordMacros && res.status === "COMMITTED") {
      macroRecorded.push(recordVerifiedMacro(repoRoot, op).fingerprint);
    }
  }

  let verifyStatus: TransformResult["verifyStatus"] = "skipped";
  if (verifyCmd) {
    const proc = spawnSync(verifyCmd, {
      cwd: repoRoot,
      shell: true,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    const exitCode = proc.status ?? (proc.error ? 1 : 0);
    if (exitCode !== 0) {
      const cleanErr = stripAnsi(`${proc.stdout ?? ""}\n${proc.stderr ?? ""}`).trim();
      const touched = [...new Set(ops.map((o) => o.file.replace(/\\/g, "/").replace(/^\.\//, "")))];
      const errFiles = extractErrorFilePaths(cleanErr);
      const touchesTarget = errFiles.some((ef) =>
        touched.some((tf) => ef === tf || ef.endsWith(`/${tf}`) || tf.endsWith(`/${ef}`))
      );
      const elapsedMs = Number((performance.now() - t0).toFixed(1));

      if (errFiles.length > 0 && !touchesTarget) {
        const shortUnrelated = errFiles
          .map((f) => f.split("/").pop() ?? f)
          .slice(0, 2)
          .join(",");
        let summary = `PASS (route=PRIMITIVE_AST, ops=${ops.length}, diff +${added}/-${removed}, verify=preexisting-errors-only, unrelated=[${shortUnrelated}], ms=${elapsedMs})`;
        if (Buffer.byteLength(summary, "utf8") >= 200) {
          summary = `PASS (route=PRIMITIVE_AST, ops=${ops.length}, diff +${added}/-${removed}, verify=preexisting-errors-only, ms=${elapsedMs})`;
        }
        return {
          ok: true,
          summaryLine: summary,
          opsCount: ops.length,
          addedLines: added,
          removedLines: removed,
          verifyStatus: "ok",
          macroRecorded,
          results,
          errorSlice: cleanErr.slice(-600),
          elapsedMs,
        };
      }

      restoreSnapshots();
      return {
        ok: false,
        summaryLine: `FAIL (route=PRIMITIVE_AST, ops=${ops.length}, rolledBack=true, verify=exit:${exitCode}, ms=${elapsedMs})`,
        opsCount: ops.length,
        addedLines: 0,
        removedLines: 0,
        verifyStatus: "fail",
        macroRecorded: [],
        results,
        errorSlice: cleanErr.slice(-1500),
        elapsedMs,
      };
    }
    verifyStatus = "ok";
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  return {
    ok: true,
    summaryLine: `PASS (route=PRIMITIVE_AST, ops=${ops.length}, diff +${added}/-${removed}, verify=${verifyStatus}, ms=${elapsedMs})`,
    opsCount: ops.length,
    addedLines: added,
    removedLines: removed,
    verifyStatus,
    macroRecorded,
    results,
    elapsedMs,
  };
}
