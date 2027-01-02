/**
 * GraphFlow v5.0 — Layer 0: Deterministic 18-D Structural Feature Extractor (`src/v5/features.ts`)
 *
 * Extracts an 18-dimensional numeric feature vector from `(repoRoot, taskText, optionalTarget)`
 * in milliseconds with 0 LLM tokens. Feeds the tiny linear router classifier (`src/v5/router.ts`).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { computeBlastRadius } from "../blast-radius.js";
import { getWorkspaceAstIndex, tokenizeQuery } from "../slicer.js";

export const FEATURE_NAMES = [
  "explicitPathCount",
  "targetLineCount",
  "symbolKindCode",
  "inDegree",
  "outDegree",
  "callSitesCount",
  "isBarrelReexport",
  "isTypeDense",
  "isReadOnlyShortCmd",
  "hasErrorStack",
  "isIncrementalR2",
  "isGreenfieldCreate",
  "hitAddOptParam",
  "hitBarrelExport",
  "hitRenameSymbol",
  "hitGuardClause",
  "bm25Top1Margin",
  "crossFileSpanScore",
] as const;

export type FeatureName = (typeof FEATURE_NAMES)[number];

export interface FeatureMeta {
  resolvedFile?: string | undefined;
  resolvedSymbol?: string | undefined;
  explicitPaths: string[];
  rawLines: number;
  callSites: number;
  importers: number;
  bm25TopFile?: string | undefined;
  bm25Top1Score: number;
  bm25Top2Score: number;
}

export interface FeatureExtractionResult {
  vector: number[];
  names: readonly string[];
  named: Record<FeatureName, number>;
  meta: FeatureMeta;
  elapsedMs: number;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));

function parseTarget(optionalTarget?: string): { file?: string | undefined; symbol?: string | undefined } {
  if (!optionalTarget) return {};
  const trimmed = optionalTarget.trim();
  if (!trimmed) return {};
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0) {
    return {
      file: trimmed.slice(0, hashIdx).trim(),
      symbol: trimmed.slice(hashIdx + 1).trim() || undefined,
    };
  }
  if (trimmed.includes("/") || trimmed.includes(".")) {
    return { file: trimmed };
  }
  return { symbol: trimmed };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pickBestSymbolFromTask(
  symbols: Array<{ name: string; kind: string }>,
  taskText: string,
  explicitSymbol?: string
): { name: string; kind: string } | undefined {
  if (explicitSymbol) {
    return symbols.find((s) => s.name === explicitSymbol);
  }
  let best: { sym: { name: string; kind: string }; score: number } | undefined;
  for (const sym of symbols) {
    if (!sym.name) continue;
    const escaped = escapeRegExp(sym.name);
    const exactBoundary = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`);
    const ciBoundary = new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`, "i");
    let score = 0;
    if (exactBoundary.test(taskText)) {
      score = 100 + sym.name.length * 2;
    } else if (ciBoundary.test(taskText)) {
      score = 60 + sym.name.length;
    } else {
      continue;
    }
    const isCallableOrValue =
      sym.kind === "function" ||
      sym.kind === "method" ||
      sym.kind === "class" ||
      sym.kind === "variable";
    const explicitTypeMention = new RegExp(`\\b(?:interface|type|enum)\\s+${escaped}\\b`, "i").test(taskText);
    if (isCallableOrValue && !explicitTypeMention) {
      score += 20;
    }
    if (!best || score > best.score) {
      best = { sym, score };
    }
  }
  return best?.sym;
}

function symbolKindToCode(kind?: string): number {
  switch (kind) {
    case "type":
    case "interface":
    case "enum":
      return 0.25;
    case "function":
      return 0.5;
    case "class":
    case "struct":
      return 0.75;
    case "method":
      return 1.0;
    default:
      return 0;
  }
}

export function extractFeatures(
  repoRoot: string,
  taskText: string,
  optionalTarget?: string
): FeatureExtractionResult {
  const t0 = performance.now();
  const text = taskText.trim();

  // Explicit file paths mentioned in task text or target
  const pathMatches = text.match(/[A-Za-z0-9_.\-/]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|c|cpp|h|hpp)/g) ?? [];
  const target = parseTarget(optionalTarget);
  const explicitPaths = [...new Set([...(target.file ? [target.file] : []), ...pathMatches])];

  // Lightweight lexical intent features
  const isReadOnlyShortCmd =
    /^\s*(?:git\s+(?:diff|status|log|show|branch)|ls|cat|head|tail|sed|rg|grep|wc|pwd|which|node\s+-v)\b/i.test(text) ||
    /(?:只读|查看状态|看\s*diff|检查 git|check git status|list files)/i.test(text)
      ? 1
      : 0;

  const hasErrorStack =
    /(?:Error:|TypeError:|ReferenceError:|SyntaxError:|AssertionError:|FAIL\b|stack trace|at\s+\S+:\d+:\d+|报错|异常栈)/i.test(text)
      ? 1
      : 0;

  const isIncrementalR2 =
    /(?:二轮|增量|追加|follow[- ]?up|incremental|second round|extend existing|add support for|r2[-_])/i.test(text)
      ? 1
      : 0;

  let isGreenfieldCreate =
    /(?:从零新建|新建库|新建项目|创建新项目|scaffold|greenfield|from scratch|new library|new package|new cli tool|bootstrap a new|create a new repo|empty\s+(?:dir|directory|folder|repo)|create\s+a\s+(?:small|new|minimal|simple|zero-dependency)\b|taskdag)/i.test(text)
      ? 1
      : 0;

  const isTestOrReplaceBody =
    /(?:\b(?:add\s+(?:a\s+)?(?:unit\s+)?test(?:\s+case)?|write\s+(?:a\s+)?test|replace\s+(?:the\s+)?(?:function\s+)?body)\b|新增测试|补(?:充)?单测|替换函数体)/i.test(text);
  const explicitOptParamIntent =
    /(?:可选参数|optional\s+param(?:eter)?|add\s+opt(?:ion(?:al)?)?|opts\s*\?:|options\s*\?:|默认值参数|add\s+an?\s+optional)/i.test(text);
  const hitAddOptParam =
    explicitOptParamIntent || (!isTestOrReplaceBody && /\bmaxIssues\b/i.test(text))
      ? 1
      : 0;

  const hitBarrelExport =
    /(?:透传导出|re-?export|barrel\s+export|forward\s+export|index\.ts.*export|external\.ts.*export)/i.test(text)
      ? 1
      : 0;

  const hitRenameSymbol =
    /(?:重命名|rename\s+(?:symbol|function|method|class|variable|identifier|export)|全局改名)/i.test(text)
      ? 1
      : 0;

  const hitGuardClause =
    /(?:早返回|保护语句|guard\s+clause|early\s+return|null\s+check|空值检查|防御性返回)/i.test(text)
      ? 1
      : 0;

  // AST & graph features (safe even on empty/new repos)
  let rawLines = 0;
  let symKindCode = 0;
  let inDegree = 0;
  let outDegree = 0;
  let callSites = 0;
  let isBarrelReexport = 0;
  let isTypeDense = 0;
  let resolvedFile = target.file;
  let resolvedSymbol = target.symbol;
  let bm25Top1Score = 0;
  let bm25Top2Score = 0;
  let bm25TopFile: string | undefined;

  try {
    const index = getWorkspaceAstIndex(repoRoot);
    const files = index.getFiles();
    if (files.length === 0 && isReadOnlyShortCmd === 0) {
      isGreenfieldCreate = 1;
    }

    // Fast explicit-target resolution before any repo-wide scan.
    if (!resolvedFile && explicitPaths.length > 0) {
      resolvedFile = files.find((f) => f === explicitPaths[0] || f.endsWith(explicitPaths[0]!)) ?? explicitPaths[0];
    }

    // Lexical BM25-like scoring WITHOUT parsing every file in the repository!
    // When an explicit target file is already given, skip the repo-wide AST scan entirely.
    if (resolvedFile) {
      bm25TopFile = resolvedFile;
      bm25Top1Score = 1;
      bm25Top2Score = 0;
    } else {
      const tq = tokenizeQuery(text);
      const qTokens = [...tq.exactIdentifiers, ...tq.subTokens, ...tq.cjkTokens].slice(0, 12);
      if (qTokens.length > 0 && files.length > 0) {
        const scored: Array<{ file: string; score: number }> = [];
        const candidates: Array<{ file: string; pathScore: number }> = [];
        for (const rel of files) {
          const hayPath = rel.toLowerCase();
          let pathScore = 0;
          for (const tok of qTokens) {
            if (hayPath.includes(tok)) pathScore += 2.2;
          }
          if (pathScore > 0) candidates.push({ file: rel, pathScore });
        }
        // Only run AST symbol scoring on path-matched candidates (or lexical raw-content matches if none)
        const pool =
          candidates.length > 0
            ? candidates.sort((a, b) => b.pathScore - a.pathScore).slice(0, 40)
            : files
                .filter((rel) => {
                  const raw = index.getRawFile(rel)?.content.toLowerCase();
                  return raw !== undefined && qTokens.some((tok) => raw.includes(tok));
                })
                .slice(0, 40)
                .map((file) => ({ file, pathScore: 0 }));

        for (const { file: rel, pathScore } of pool) {
          const ast = index.getFileAnalysis(rel)?.ast;
          let s = pathScore;
          if (ast) {
            const haySyms = ast.symbols.map((sym) => sym.name.toLowerCase()).join(" ");
            for (const tok of qTokens) {
              if (haySyms.includes(tok)) s += 1.5;
            }
          }
          if (s > 0) scored.push({ file: rel, score: s });
        }
        scored.sort((a, b) => b.score - a.score);
        if (scored.length > 0) {
          bm25Top1Score = scored[0]!.score;
          bm25TopFile = scored[0]!.file;
        }
        if (scored.length > 1) bm25Top2Score = scored[1]!.score;
      }
      if (!resolvedFile && bm25TopFile && !isGreenfieldCreate) {
        resolvedFile = bm25TopFile;
      }
    }

    if (resolvedFile) {
      const analysisEntry = index.getFileAnalysis(resolvedFile);
      const ast = analysisEntry?.ast;
      const content = analysisEntry?.content ?? (() => {
        const abs = join(repoRoot, resolvedFile);
        return existsSync(abs) ? readFileSync(abs, "utf8") : undefined;
      })();
      if (content !== undefined) {
        const lines = content.split(/\r?\n/);
        rawLines = lines.length;
        const typeLines = lines.filter((l) => /^\s*(?:export\s+)?(?:type|interface|enum)\b/.test(l)).length;
        isTypeDense = clamp01(typeLines / Math.max(1, rawLines / 4));
        const reexportLines = lines.filter((l) => /^\s*export\s+(?:type\s+)?(?:\*|\{[^}]*\})\s+from\s+/.test(l)).length;
        isBarrelReexport = reexportLines >= 2 || (/(?:^|\/)(?:index|external)\.[tj]sx?$/.test(resolvedFile) && reexportLines >= 1) ? 1 : 0;
      }
      if (ast) {
        outDegree = ast.imports.length;
        const sym = pickBestSymbolFromTask(ast.symbols, text, resolvedSymbol);
        if (sym) {
          resolvedSymbol = sym.name;
          symKindCode = symbolKindToCode(sym.kind);
          const br = computeBlastRadius(index, resolvedFile, sym.name, 4);
          callSites = br.callSites.length;
          inDegree = br.importers.length;
        }
      }
    }
  } catch {
    // Non-fatal: greenfield or non-code directories still return valid lexical features
  }

  const bm25Top1Margin = bm25Top1Score > 0 ? clamp01((bm25Top1Score - bm25Top2Score) / Math.max(1, bm25Top1Score)) : 0;
  const crossFileKeywords = /(?:跨文件|跨模块|多文件|cross[- ]?file|cross[- ]?module|across\s+modules|multiple\s+files|all\s+callers|bug\s*fix|新功能|refactor|重构)/i.test(text) ? 0.45 : 0;
  const crossFileSpanScore = clamp01(
    crossFileKeywords +
      (explicitPaths.length >= 2 ? 0.35 : 0) +
      (inDegree >= 2 ? 0.25 : 0) +
      (callSites >= 3 ? 0.2 : 0) +
      (isGreenfieldCreate ? -0.4 : 0)
  );

  const vector: number[] = [
    clamp01(explicitPaths.length / 4), // 0 explicitPathCount
    clamp01(rawLines / 1500), // 1 targetLineCount
    clamp01(symKindCode), // 2 symbolKindCode
    clamp01(inDegree / 10), // 3 inDegree
    clamp01(outDegree / 20), // 4 outDegree
    clamp01(callSites / 15), // 5 callSitesCount
    isBarrelReexport, // 6 isBarrelReexport
    isTypeDense, // 7 isTypeDense
    isReadOnlyShortCmd, // 8 isReadOnlyShortCmd
    hasErrorStack, // 9 hasErrorStack
    isIncrementalR2, // 10 isIncrementalR2
    isGreenfieldCreate, // 11 isGreenfieldCreate
    hitAddOptParam, // 12 hitAddOptParam
    hitBarrelExport, // 13 hitBarrelExport
    hitRenameSymbol, // 14 hitRenameSymbol
    hitGuardClause, // 15 hitGuardClause
    bm25Top1Margin, // 16 bm25Top1Margin
    crossFileSpanScore, // 17 crossFileSpanScore
  ];

  const named = {} as Record<FeatureName, number>;
  FEATURE_NAMES.forEach((name, i) => {
    named[name] = Number((vector[i] ?? 0).toFixed(4));
  });

  return {
    vector: vector.map((v) => Number(v.toFixed(4))),
    names: FEATURE_NAMES,
    named,
    meta: {
      resolvedFile,
      resolvedSymbol,
      explicitPaths,
      rawLines,
      callSites,
      importers: inDegree,
      bm25TopFile,
      bm25Top1Score: Number(bm25Top1Score.toFixed(2)),
      bm25Top2Score: Number(bm25Top2Score.toFixed(2)),
    },
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}
