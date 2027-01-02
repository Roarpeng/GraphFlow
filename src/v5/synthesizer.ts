/**
 * GraphFlow v5.0 — Layer 0/3: Deterministic Op Synthesizer & 1-to-N Fan-Out Engine (`src/v5/synthesizer.ts`)
 *
 * Two host-agnostic, zero-LLM-token capabilities:
 *   1. `trySynthesizeDeterministicOps()` — emits exact micro-ops with 0 LLM tokens for
 *      unambiguous structural intents (rename, barrel re-export, explicit guard clause).
 *   2. `expandFanoutOps()` — expands a single verified seed op carrying `fanoutFiles` or
 *      `fanoutGlob` across N sibling files with automatic per-file symbol/stem adaptation.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { analyzeSourceFile } from "../ast-engine.js";
import type { ContextPacket } from "./engine.js";
import type { MicroOp } from "./ir-codec.js";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(glob: string): RegExp {
  const norm = glob.replace(/\\/g, "/").replace(/^\.\//, "");
  let re = "^";
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        re += ".*";
        i += 1;
        if (norm[i + 1] === "/") i += 1;
      } else {
        re += "[^/]*";
      }
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += escapeRegExp(ch);
    }
  }
  re += "$";
  return new RegExp(re);
}

function resolveGlobFiles(rootDir: string, glob: string): string[] {
  const resolvedRoot = resolve(rootDir);
  const normGlob = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  const skipDirs = new Set(["node_modules", ".git", "dist", "build", ".graphflow", "coverage"]);
  const firstWild = normGlob.search(/[*?]/);
  const prefixBeforeWild = firstWild >= 0 ? normGlob.slice(0, firstWild) : normGlob;
  const lastSlash = prefixBeforeWild.lastIndexOf("/");
  const staticDir = lastSlash >= 0 ? prefixBeforeWild.slice(0, lastSlash) : "";
  const isRecursive = normGlob.includes("**") || (firstWild >= 0 && normGlob.slice(firstWild).includes("/"));
  const startDir = staticDir ? join(resolvedRoot, staticDir) : resolvedRoot;
  if (!existsSync(startDir)) return [];

  const out: string[] = [];
  if (!isRecursive) {
    // Fast O(dir) non-recursive listing — never walks the rest of the repo
    let entries;
    try {
      entries = readdirSync(startDir, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      out.push(staticDir ? `${staticDir}/${entry.name}` : entry.name);
    }
    return out.sort();
  }

  // Recursive walk with NO arbitrary maxFiles truncation
  function visit(dir: string): void {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) visit(full);
      } else if (entry.isFile()) {
        out.push(relative(resolvedRoot, full).replace(/\\/g, "/"));
      }
    }
  }

  visit(startDir);
  return out.sort();
}

const FAST_PRIMARY_SYMBOL_PATTERNS = [
  /^\s*export\s+(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*[<(]/m,
  /^\s*export\s+const\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/m,
  /^\s*export\s+(?:default\s+)?class\s+([A-Za-z_$][\w$]*)\b/m,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/m,
  /^func\s+(?:\([^)]*\)\s*)?([A-Z]\w*)\s*\(/m,
  /^\s*pub(?:\([^)]*\))?\s+(?:async\s+)?fn\s+([A-Za-z_]\w*)\b/m,
  /^\s*fn\s+([A-Za-z_]\w*)\b/m,
  /^\s*(?:public|private|internal|protected|open|override|suspend|static|\s)*fun\s+(?:<[^>]+>\s*)?(?:[\w.<>?]+\.)?([A-Za-z_]\w*)\s*\(/m,
  /^\s*(?:public|private|internal|open|fileprivate|static|class|\s)*func\s+([A-Za-z_]\w*)\s*[<(]/m,
  /^\s*(?:(?:public|private|internal|protected|static|async|virtual|override|inline|constexpr|extern|const)\s+)*(?:[A-Za-z_][\w:<>.,?[\]*&\s]*?)\s+([A-Za-z_]\w*)\s*\([^;{}]*\)\s*(?:const|noexcept|override|final)?\s*\{/m,
  /^[-+]\s*\([^)]+\)\s*([A-Za-z_]\w*)/m,
];

const CONTROL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "else", "return", "sizeof", "alignof", "decltype"]);

function detectPrimaryExportedSymbol(src: string, filePath?: string): string | undefined {
  // Fast header scan first — avoids full Babel/tree-sitter + callsite extraction
  // across hundreds of sibling fanout files. Falls back to full AST on miss.
  for (const re of FAST_PRIMARY_SYMBOL_PATTERNS) {
    const m = src.match(re);
    const name = m?.[1];
    if (name && !CONTROL_KEYWORDS.has(name)) return name;
  }
  if (filePath) {
    try {
      const analysis = analyzeSourceFile(filePath, src);
      const exportedCallable = analysis.symbols.find(
        (s) => s.exported && (s.kind === "function" || s.kind === "method")
      );
      if (exportedCallable?.name) return exportedCallable.name;
      const anyCallable = analysis.symbols.find(
        (s) => s.kind === "function" || s.kind === "method"
      );
      if (anyCallable?.name) return anyCallable.name;
      const anyExported = analysis.symbols.find((s) => s.exported);
      if (anyExported?.name) return anyExported.name;
    } catch {
      // Fall back below
    }
  }
  const fallback = src.match(/export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/);
  return fallback?.[1];
}

function stemOf(relPath: string): string {
  return basename(relPath, extname(relPath));
}

function resolveFanoutTargets(rootDir: string, seedFile: string, fanoutFiles?: string[], fanoutGlob?: string): string[] {
  const resolvedRoot = resolve(rootDir);
  const normSeed = seedFile.replace(/\\/g, "/").replace(/^\.\//, "");
  const out = new Set<string>();

  if (Array.isArray(fanoutFiles)) {
    for (const f of fanoutFiles) {
      const clean = f.trim().replace(/\\/g, "/").replace(/^\.\//, "");
      if (!clean || clean === normSeed) continue;
      const abs = resolve(resolvedRoot, clean);
      const rel = relative(resolvedRoot, abs).replace(/\\/g, "/");
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) continue;
      if (existsSync(abs) && statSync(abs).isFile()) out.add(rel);
    }
  }

  if (fanoutGlob && fanoutGlob.trim()) {
    const normGlob = fanoutGlob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
    const re = globToRegExp(normGlob);
    const includeTests = /test|spec/i.test(normGlob);
    const isTestFile = (p: string) =>
      /(?:\.(?:test|spec)\.[cm]?[tj]sx?|_test\.(?:go|rs|py|c|cpp)|(?:^|\/)test_[^/]+\.py|Tests?\.(?:cs|java|kt|swift|m|mm))$/i.test(p);
    for (const rel of resolveGlobFiles(resolvedRoot, normGlob)) {
      if (rel === normSeed) continue;
      if (!includeTests && isTestFile(rel)) {
        continue;
      }
      if (re.test(rel)) out.add(rel);
    }
  }

  return [...out].sort();
}

function adaptText(
  text: string,
  seedSym: string | undefined,
  targetSym: string | undefined,
  seedStem: string,
  targetStem: string
): string {
  let out = text;
  if (seedSym && targetSym && seedSym !== targetSym) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(seedSym)}(?![A-Za-z0-9_$])`, "g"), targetSym);
  }
  if (seedStem && targetStem && seedStem !== targetStem) {
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(seedStem)}(?![A-Za-z0-9_$])`, "g"), targetStem);
  }
  return out;
}

function detectBatchFanoutGlob(repoRoot: string, taskText: string, seedFile: string): string | undefined {
  const isBatch = /\b(all|every|each|across|batch|fanout|files)\b|所有|全部|批量|\.\./i.test(taskText);
  if (!isBatch) return undefined;
  const globMatch = taskText.match(/([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/\*\.([a-z]{1,6}))/i);
  if (globMatch?.[1]) return globMatch[1];
  const ext = extname(seedFile);
  if (!ext) return undefined;
  const dir = seedFile.replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  if (!dir) return undefined;
  const absDir = join(repoRoot, dir);
  if (!existsSync(absDir)) return undefined;
  try {
    const count = readdirSync(absDir).filter(
      (f) => f.endsWith(ext) && !/(?:\.(?:test|spec)\.|_test\.(?:go|rs|py|c|cpp)$|^test_.*\.py$|Tests?\.(?:cs|java|kt|swift|m|mm)$)/i.test(f)
    ).length;
    if (count >= 2) return `${dir}/*${ext}`;
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Deterministic L0 synthesizer: returns micro-ops with 0 LLM tokens ONLY when
 * the user prompt encodes an unambiguous structural transformation (EN + ZH, single or 1-to-N batch).
 */
export function trySynthesizeDeterministicOps(
  repoRoot: string,
  taskText: string,
  packet: Pick<ContextPacket, "targetFile" | "targetSymbol">
): MicroOp[] | null {
  const text = taskText.trim();
  const targetFile = packet.targetFile;
  if (!targetFile || !existsSync(join(repoRoot, targetFile))) return null;

  const hasExtraWorkEn = /\b(?:and\s+(?:add|update|implement|write|refactor|modify|change|return|use|handle|strip|support|when|throw)|also\s+|plus\s+|returning|so\s+that)\b/i.test(text);
  const hasExtraWorkZh = /(?:并且|同时|以及|顺便|并修改|并更新|并添加|并返回|并处理|并编写测试)/.test(text);
  const hasExtraWork = hasExtraWorkEn || hasExtraWorkZh;

  // 1. Explicit rename (EN + ZH)
  const renameEn = text.match(
    /\brename\s+(?:(?:symbol|function|const|class|method|identifier)\s+)?[`'"]?([A-Za-z_$][\w$]*)[`'"]?\s+to\s+[`'"]?([A-Za-z_$][\w$]*)[`'"]?(?=\s|$|[.,;])/i
  );
  const renameZh = text.match(
    /(?:重命名|改名)(?:函数|符号|类|方法|变量)?\s*[`'"]?([A-Za-z_$][\w$]*)[`'"]?\s*(?:为|改成|改为|->|→)\s*[`'"]?([A-Za-z_$][\w$]*)[`'"]?/
  );
  const renameMatch = renameEn ?? renameZh;
  if (renameMatch?.[1] && renameMatch[2] && renameMatch[1] !== renameMatch[2] && !hasExtraWork) {
    return [
      {
        op: "RENAME_SYMBOL",
        file: targetFile,
        symbol: renameMatch[1],
        renameTo: renameMatch[2],
      },
    ];
  }

  // 2. Explicit barrel re-export (EN + ZH)
  const exportEn = text.match(
    /\b(?:re-?export|forward\s+export)\s+(?:type\s+)?[`'"]?([A-Za-z_$][\w$]*)[`'"]?\s+from\s+['"`]?([^\s'"`;,]+)['"`]?/i
  );
  const exportZh = text.match(
    /(?:转发导出|透传导出|重新导出|导出)\s+(?:type\s+)?[`'"]?([A-Za-z_$][\w$]*)[`'"]?\s+(?:from|自|从)\s+['"`]?([^\s'"`;,，。]+)['"`]?/
  );
  const exportMatch = exportEn ?? exportZh;
  if (exportMatch?.[1] && exportMatch[2] && !hasExtraWork) {
    const isType = /(?:re-?export|forward\s+export|导出)\s+type\s+/i.test(text);
    return [
      {
        op: "FORWARD_EXPORT",
        file: targetFile,
        fromModule: exportMatch[2],
        symbol: exportMatch[1],
        ...(isType ? { isType: true } : {}),
      },
    ];
  }

  const fanoutGlob = detectBatchFanoutGlob(repoRoot, text, targetFile);
  const seedSym = packet.targetSymbol || detectPrimaryExportedSymbol(readFileSync(join(repoRoot, targetFile), "utf8"), targetFile);

  // 3. Explicit guard clause (EN + ZH; supports 1-level nested parens like `req.is_empty()` or `len(x) == 0`; single or 1-to-N batch fanout)
  const guardEn = text.match(
    /\badd\s+guard\s+clause\s+if\s*\(((?:[^()]|\([^()]*\))+)\)\s+return\s+(.+?)(?=\s+(?:to|in|on|for|at|from|across)\s+|$|[.;\n])/i
  );
  const guardZh = text.match(
    /(?:添加|增加|新增|加上)(?:前置)?(?:守卫|卫语句|检查)\s*(?:if\s*\(((?:[^()]|\([^()]*\))+)\)\s*(?:return\s+)?(.+?)|当\s*(.+?)\s*(?:时|则)?\s*(?:直接)?返回\s*(.+?))(?=\s+(?:到|于|in|to)\s+|[，。；;\n]|$)/i
  );
  const guardCond = (guardEn?.[1] ?? guardZh?.[1] ?? guardZh?.[3])?.trim();
  const guardRet = (guardEn?.[2] ?? guardZh?.[2] ?? guardZh?.[4])?.trim().replace(/[.;，。]+$/, "");
  if (guardCond && guardRet && seedSym && !hasExtraWork) {
    return [
      {
        op: "ADD_GUARD_CLAUSE",
        file: targetFile,
        symbol: seedSym,
        condition: guardCond,
        returnExpr: guardRet,
        ...(fanoutGlob ? { fanoutGlob } : {}),
      },
    ];
  }

  // 4. Explicit optional parameter with no custom body logic (EN + ZH, TS/JS + Python; single or 1-to-N batch fanout)
  const optParamEn = text.match(
    /\badd\s+optional\s+param(?:eter)?\s+([A-Za-z_$][\w$]*)\s*\?:\s*(\{[^}]+\}|[A-Za-z_$][\w$<>\[\]| &]*)/i
  );
  const optParamPy = text.match(
    /\badd\s+optional\s+param(?:eter)?\s+([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w\[\]| ]+?)\s*=\s*([^,\n]+?)(?=\s+(?:to|in|on|for|across)\s+|$|[.;\n])/i
  );
  const optParamZh = text.match(
    /(?:添加|增加|新增|加上)可选参数\s*([A-Za-z_$][\w$]*)\s*\?:\s*(\{[^}]+\}|[A-Za-z_$][\w$<>\[\]| &]*)/
  );
  const optParamZhPy = text.match(
    /(?:添加|增加|新增|加上)可选参数\s*([A-Za-z_]\w*)\s*:\s*([A-Za-z_][\w\[\]| ]+?)\s*=\s*([^，。；;\n]+?)(?=\s+(?:到|于|在|in|to)\s+|[，。；;\n]|$)/
  );
  const optParamMatch = optParamEn ?? optParamZh;
  const pyMatch = optParamPy ?? optParamZhPy;
  if (optParamMatch?.[1] && optParamMatch[2] && seedSym && !hasExtraWork) {
    return [
      {
        op: "ADD_OPT_PARAM",
        file: targetFile,
        symbol: seedSym,
        paramName: optParamMatch[1].trim(),
        paramType: optParamMatch[2].trim(),
        ...(fanoutGlob ? { fanoutGlob } : {}),
      },
    ];
  }
  if (pyMatch?.[1] && pyMatch[2] && pyMatch[3] && seedSym && !hasExtraWork) {
    return [
      {
        op: "ADD_OPT_PARAM",
        file: targetFile,
        symbol: seedSym,
        paramName: pyMatch[1].trim(),
        paramType: pyMatch[2].trim(),
        defaultValue: pyMatch[3].trim(),
        ...(fanoutGlob ? { fanoutGlob } : {}),
      },
    ];
  }

  return null;
}

/**
 * Expands any op with `fanoutFiles` / `fanoutGlob` into concrete per-file ops
 * across the seed file and matched sibling files, adapting exported symbol
 * names and file stems when needed.
 */
export function expandFanoutOps(repoRoot: string, ops: MicroOp[]): MicroOp[] {
  const expanded: MicroOp[] = [];
  const seen = new Set<string>();

  const pushUnique = (op: MicroOp) => {
    const anyOp = op as Record<string, unknown>;
    const discriminator =
      op.op === "PATCH"
        ? `${String(anyOp.oldCode ?? "")}::${String(anyOp.newCode ?? "")}`
        : op.op === "ADD_OPT_PARAM"
          ? `${String(anyOp.symbol ?? "")}::${String(anyOp.paramName ?? "")}`
          : op.op === "ADD_GUARD_CLAUSE"
            ? `${String(anyOp.symbol ?? "")}::${String(anyOp.condition ?? "")}`
            : op.op === "RENAME_SYMBOL"
              ? `${String(anyOp.symbol ?? "")}::${String(anyOp.renameTo ?? "")}`
              : String(anyOp.symbol ?? anyOp.testName ?? anyOp.afterLine ?? "");
    const key = `${op.op}::${op.file.replace(/\\/g, "/")}::${discriminator}`;
    if (!seen.has(key)) {
      seen.add(key);
      expanded.push(op);
    }
  };

  for (const op of ops) {
    const anyOp = op as MicroOp & { fanoutFiles?: string[]; fanoutGlob?: string };
    const hasFanout =
      (Array.isArray(anyOp.fanoutFiles) && anyOp.fanoutFiles.length > 0) ||
      (typeof anyOp.fanoutGlob === "string" && anyOp.fanoutGlob.trim().length > 0);

    // Strip fanout metadata from the emitted concrete seed op
    const { fanoutFiles, fanoutGlob, ...cleanSeed } = anyOp;
    pushUnique(cleanSeed as MicroOp);

    if (!hasFanout) continue;
    const targets = resolveFanoutTargets(repoRoot, op.file, fanoutFiles, fanoutGlob);
    if (targets.length === 0) continue;

    const seedAbs = join(repoRoot, op.file);
    const seedSrc = existsSync(seedAbs) ? readFileSync(seedAbs, "utf8") : "";
    const seedSym = detectPrimaryExportedSymbol(seedSrc, op.file);
    const seedStem = stemOf(op.file);

    for (const targetRel of targets) {
      const targetAbs = join(repoRoot, targetRel);
      let targetSrc = "";
      try {
        targetSrc = readFileSync(targetAbs, "utf8");
      } catch {
        continue;
      }
      const targetSym = detectPrimaryExportedSymbol(targetSrc, targetRel);
      const targetStem = stemOf(targetRel);

      if (cleanSeed.op === "PATCH") {
        let oldCode = cleanSeed.oldCode;
        let newCode = cleanSeed.newCode;
        if (!targetSrc.includes(oldCode)) {
          const adaptedOld = adaptText(cleanSeed.oldCode, seedSym, targetSym, seedStem, targetStem);
          const adaptedNew = adaptText(cleanSeed.newCode, seedSym, targetSym, seedStem, targetStem);
          const normTarget = targetSrc.replace(/\r\n/g, "\n");
          const normAdaptedOld = adaptedOld.replace(/\r\n/g, "\n");
          if (normTarget.includes(normAdaptedOld) || normTarget.split("\n").map((l) => l.trim()).join("\n").includes(normAdaptedOld.split("\n").map((l) => l.trim()).join("\n"))) {
            oldCode = adaptedOld;
            newCode = adaptedNew;
          } else {
            // Still emit adapted PATCH so atomic rollback / caller sees honest mismatch if needed
            oldCode = adaptedOld;
            newCode = adaptedNew;
          }
        }
        pushUnique({ op: "PATCH", file: targetRel, oldCode, newCode });
      } else if (cleanSeed.op === "ADD_OPT_PARAM") {
        const sym = targetSym ?? cleanSeed.symbol;
        const bodyPatch = cleanSeed.bodyPatch
          ? {
              anchor: targetSrc.includes(cleanSeed.bodyPatch.anchor)
                ? cleanSeed.bodyPatch.anchor
                : adaptText(cleanSeed.bodyPatch.anchor, seedSym, targetSym, seedStem, targetStem),
              replaceWith: targetSrc.includes(cleanSeed.bodyPatch.anchor)
                ? cleanSeed.bodyPatch.replaceWith
                : adaptText(cleanSeed.bodyPatch.replaceWith, seedSym, targetSym, seedStem, targetStem),
            }
          : undefined;
        pushUnique({
          op: "ADD_OPT_PARAM",
          file: targetRel,
          symbol: sym,
          paramName: cleanSeed.paramName,
          paramType: cleanSeed.paramType,
          ...(cleanSeed.defaultValue !== undefined ? { defaultValue: cleanSeed.defaultValue } : {}),
          ...(bodyPatch ? { bodyPatch } : {}),
        });
      } else if (cleanSeed.op === "ADD_GUARD_CLAUSE") {
        pushUnique({
          op: "ADD_GUARD_CLAUSE",
          file: targetRel,
          symbol: targetSym ?? cleanSeed.symbol,
          condition: cleanSeed.condition,
          returnExpr: cleanSeed.returnExpr,
        });
      } else if (cleanSeed.op === "RENAME_SYMBOL") {
        pushUnique({
          op: "RENAME_SYMBOL",
          file: targetRel,
          symbol: cleanSeed.symbol,
          renameTo: cleanSeed.renameTo,
        });
      }
    }
  }

  return expanded;
}
