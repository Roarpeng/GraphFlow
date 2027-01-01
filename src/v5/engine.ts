/**
 * GraphFlow v5.0 — Layer 4: Closed-Loop Compiler Engine (`src/v5/engine.ts`)
 *
 * Exposes the two flagship v5.0 high-level operations:
 *   - `buildPacket(repoRoot, task, opts)` → budgeted <= 2,000 est. tokens context/IR packet
 *   - `runTransform(repoRoot, opPayload, verifyCmd, opts)` → execute micro-op(s) + contract-guard +
 *     macro cache + optional verify command; outputs 1-line PASS or minimal error slice.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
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
  version: "5.0.1";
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
    defaultValue: "(optional)",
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
  const re = new RegExp(`(?:export\\s+)?(?:async\\s+)?(?:function|const|class)\\s+${symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  const idx = lines.findIndex((l) => re.test(l));
  if (idx < 0) return "";
  const slice = lines.slice(idx, Math.min(lines.length, idx + 14)).join("\n");
  return slice.length > 520 ? slice.slice(0, 520) + "\n/*…*/" : slice;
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
        version: "5.0.1",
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
        affectedTests = aff.affectedTests.slice(0, decision.route === "PRIMITIVE_AST" && !opts.fullIr ? 3 : 5);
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
    version: "5.0.1",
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

  const results: PrimitiveResult[] = [];
  let added = 0;
  let removed = 0;
  const macroRecorded: string[] = [];

  for (const op of ops) {
    const res = applyMicroOp(repoRoot, op);
    results.push(res);
    if (!res.ok) {
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      return {
        ok: false,
        summaryLine: `FAIL (route=PRIMITIVE_AST, op=${op.op}, status=${res.status}, ms=${elapsedMs})`,
        opsCount: results.length,
        addedLines: added,
        removedLines: removed,
        verifyStatus: "skipped",
        macroRecorded,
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
      const errOut = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`.trim().slice(-1500);
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      return {
        ok: false,
        summaryLine: `FAIL (route=PRIMITIVE_AST, ops=${ops.length}, diff +${added}/-${removed}, verify=exit:${exitCode}, ms=${elapsedMs})`,
        opsCount: ops.length,
        addedLines: added,
        removedLines: removed,
        verifyStatus: "fail",
        macroRecorded,
        results,
        errorSlice: errOut,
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
