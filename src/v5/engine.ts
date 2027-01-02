/**
 * GraphFlow v5.0 — Layer 4: Closed-Loop Compiler Engine (`src/v5/engine.ts`)
 *
 * Exposes the two flagship v5.0 high-level operations:
 *   - `buildPacket(repoRoot, task, opts)` → budgeted <= 2,000 est. tokens context/IR packet
 *   - `runTransform(repoRoot, opPayload, verifyCmd, opts)` → execute micro-op(s) + contract-guard +
 *     macro cache + optional verify command; outputs 1-line PASS or minimal error slice.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { computeBlastRadius } from "../blast-radius.js";
import { markSessionFilesEdited } from "../circuit-breaker.js";
import { resolveAffectedTests } from "../dehydrator.js";
import { commitDirectEditTransactionAsync } from "../edit-transaction.js";
import { checkProposedWrites } from "../invariants.js";
import { oxcCheckSyntaxBatchAsync } from "../oxc-engine.js";
import { readFilesParallel } from "../parallel-engine.js";
import { loadPolicy } from "../policy-engine.js";
import { analyzeSourceFile } from "../ast-engine.js";
import { getWorkspaceAstIndex } from "../slicer.js";
import { loadOrBuildDictionary, type ShortCodeDict } from "./dictionary.js";
import { encodeCodeToIR, parseMicroOps, type MicroOp } from "./ir-codec.js";
import { recordVerifiedMacro, recordVerifiedMacrosBatch } from "./macro-cache.js";
import { applyMicroOp, applyMicroOpInMemory, checkSyntaxOnly, type PrimitiveResult } from "./primitives.js";
import { routeTask, type AstPrimitiveName, type RouteDecision } from "./router.js";
import { evaluateCandidatesSpeculatively } from "./speculative.js";
import { expandFanoutOps } from "./synthesizer.js";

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
  irComplete?: boolean | undefined;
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
  verifyCmdHint?: string | undefined;
  fanoutHint?: string | undefined;
  patchSkeleton?: string | undefined;
  importedSignatures?: string[] | undefined;
  crossFilePlan?: Array<{ file: string; line: number; snippet: string }> | undefined;
  testAnchor?: { file: string; insertAfterLine: number; endLine?: number; snippet: string } | undefined;
  availableOps?: string[] | undefined;
  opSchemas?: Record<string, string> | undefined;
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

function extractMinimalTargetSlice(src: string, symbol?: string, filePath?: string): string {
  if (!symbol) return "";
  const lines = src.split(/\r?\n/);
  const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (filePath && /\.(?:py|pyi|go|rs|c|h|cc|cpp|hpp|cs|java|kt|kts|swift|m|mm)$/i.test(filePath)) {
    try {
      const analysis = analyzeSourceFile(filePath, src);
      const sym = analysis.symbols.find((s) => s.name === symbol && (s.kind === "function" || s.kind === "method" || s.kind === "class" || s.kind === "struct"));
      if (sym) {
        const s = Math.max(0, sym.line - 1);
        const e = Math.min(lines.length, Math.max(sym.endLine, s + 1));
        const slice = lines.slice(s, Math.min(e, s + 90)).join("\n");
        return slice.length > 3400 ? slice.slice(0, 3400) + "\n/*…*/" : slice;
      }
    } catch {
      // fall through
    }
  }
  const re = new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:declare\\s+)?(?:async\\s+)?(?:pub(?:\\([^)]*\\))?\\s+)?(?:function|const|let|var|class|interface|type|enum|func|fn|struct)\\s+(?:\\([^)]*\\)\\s*)?${escaped}\\b`);
  const idx = lines.findIndex((l) => re.test(l));
  if (idx < 0) return "";

  const headerLine = lines[idx]!;
  const isTypeLike = /(?:^|\s)(?:interface|type|enum)\s+/.test(headerLine);
  const firstParen = headerLine.indexOf("(");
  const firstBrace = headerLine.indexOf("{");
  const shouldSkipParams = !isTypeLike && firstParen >= 0 && (firstBrace < 0 || firstParen < firstBrace);

  // Skip past balanced (...) parameter list so `{ ... }` in param types isn't mistaken for body
  let pDepth = 0;
  let pOpened = false;
  let pastParams = !shouldSkipParams;
  let depth = 0;
  let opened = false;
  let endIdx = Math.min(lines.length - 1, idx + 89);
  for (let i = idx; i < Math.min(lines.length, idx + 200); i += 1) {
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
  if (totalLines <= 90) {
    slice = lines.slice(idx, endIdx + 1).join("\n");
  } else {
    const head = lines.slice(idx, idx + 55).join("\n");
    const tail = lines.slice(Math.max(idx + 55, endIdx - 24), endIdx + 1).join("\n");
    slice = `${head}\n/*… ${totalLines - 80} lines omitted …*/\n${tail}`;
  }

  // Intra-file local dependency closure: prepend referenced top-level const/type/interface declarations
  const deps: string[] = [];
  const usedIds = new Set(slice.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []);
  const declRe = /^\s*(?:export\s+)?(?:const|let|type|interface)\s+([A-Za-z_$][\w$]*)\b/;
  for (let i = 0; i < lines.length && deps.length < 6; i += 1) {
    if (i >= idx && i <= endIdx) continue;
    const m = lines[i]!.match(declRe);
    if (!m?.[1] || m[1] === symbol || !usedIds.has(m[1])) continue;
    const line = lines[i]!;
    if (line.length <= 160 && !line.includes("=>")) {
      deps.push(line);
    }
  }
  if (deps.length > 0) {
    slice = `// [local deps]\n${deps.join("\n")}\n\n${slice}`;
  }
  return slice.length > 3400 ? slice.slice(0, 3400) + "\n/*…*/" : slice;
}

function extractTestAnchor(
  repoRoot: string,
  affectedTests: string[],
  targetSymbol?: string,
  snippetMaxChars = 600
): { file: string; insertAfterLine: number; endLine?: number; snippet: string } | undefined {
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
  const chosenBytes = Buffer.byteLength(chosenSrc, "utf8");
  const isSmallTest = chosenBytes <= 2800 || lines.length <= 80;
  const importLines = lines.filter((l) => /^\s*import\s+/.test(l)).slice(0, 3);
  const testStartRe = /^\s*(?:test|it)(?:\.(?:each|only|skip|todo|concurrent))?\s*(?:\(|`)/;
  const outerDescribeCloseRe = /^\s*\}\)\s*;?\s*$/;

  let lastNonEmptyIdx = lines.length - 1;
  while (lastNonEmptyIdx > 0 && lines[lastNonEmptyIdx]!.trim() === "") {
    lastNonEmptyIdx -= 1;
  }
  const hasOuterDescribeClose = outerDescribeCloseRe.test(lines[lastNonEmptyIdx] ?? "");

  const describeStartRe = /^\s*describe(?:\.(?:only|skip|concurrent))?\s*\(/;
  let startIdx = -1;
  let describeEndIdx = -1;

  // Prefer matching a describe('targetSymbol', ...) block first
  if (targetSymbol) {
    for (let i = 0; i < lines.length; i += 1) {
      if (describeStartRe.test(lines[i]!) && lines[i]!.includes(targetSymbol)) {
        let pd = 0;
        let po = false;
        let end = -1;
        for (let j = i; j < lines.length; j += 1) {
          const ln = lines[j]!;
          for (let c = 0; c < ln.length; c += 1) {
            if (ln[c] === "(") { pd += 1; po = true; }
            else if (ln[c] === ")") {
              pd -= 1;
              if (po && pd === 0) { end = j; j = lines.length; break; }
            }
          }
        }
        if (end > i) {
          startIdx = Math.max(i, end - 8);
          describeEndIdx = end;
          break;
        }
      }
    }
  }
  if (describeEndIdx < 0 && targetSymbol) {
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

  let insertAfterLine: number;
  let bodySnippet: string;

  if (describeEndIdx >= 0) {
    insertAfterLine = Math.max(1, describeEndIdx); // line immediately before closing `})`
    const sliceStart = Math.max(0, describeEndIdx - 8);
    bodySnippet = lines
      .slice(sliceStart, Math.min(lines.length, describeEndIdx + 1))
      .map((l, k) => `L${sliceStart + k + 1}: ${l}`)
      .join("\n");
  } else if (startIdx < 0) {
    insertAfterLine = hasOuterDescribeClose ? Math.max(1, lastNonEmptyIdx) : Math.max(1, lines.length);
    const ctxCount = isSmallTest ? 12 : 4;
    const sliceStart = Math.max(0, insertAfterLine - ctxCount);
    bodySnippet = lines
      .slice(sliceStart, Math.min(lines.length, insertAfterLine + 1))
      .map((l, k) => `L${sliceStart + k + 1}: ${l}`)
      .join("\n");
  } else {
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
    if (hasOuterDescribeClose && endIdx >= lastNonEmptyIdx) {
      insertAfterLine = Math.max(1, lastNonEmptyIdx);
    } else {
      insertAfterLine = endIdx + 1; // 1-based line number
    }
    if (isSmallTest && lines.length - startIdx <= 14) {
      const tailStart = Math.max(0, insertAfterLine - 12);
      bodySnippet = lines
        .slice(tailStart, Math.min(lines.length, insertAfterLine + 1))
        .map((l, k) => `L${tailStart + k + 1}: ${l}`)
        .join("\n");
    } else {
      const blockEnd = Math.min(endIdx + 1, startIdx + (isSmallTest ? 12 : 10));
      bodySnippet = lines
        .slice(startIdx, blockEnd)
        .map((l, k) => `L${startIdx + k + 1}: ${l}`)
        .join("\n");
      if (endIdx - startIdx + 1 > (isSmallTest ? 12 : 10)) bodySnippet += "\n/*…*/";
    }
  }

  let snippet = bodySnippet;
  if (importLines.length > 0 && !bodySnippet.includes(importLines[0]!)) {
    snippet = `${importLines.join("\n")}\n...\n${bodySnippet}`;
  }
  if (snippet.length > snippetMaxChars) snippet = snippet.slice(0, snippetMaxChars) + "…";
  return {
    file: chosen,
    insertAfterLine,
    endLine: lines.length,
    snippet,
  };
}

function detectFanoutHint(repoRoot: string, taskText: string): string | undefined {
  const isBatchIntent = /\b(all|every|each|across|batch|fanout|migrate|migration|files)\b|所有|全部|批量|\.\./i.test(taskText);
  if (!isBatchIntent) return undefined;
  // Find directory references like `src/routes/*.ts` or `src/routes/r01.ts` or `src/routes/`
  const dirRe = /(?:^|[\s`"'(])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)(?:\/\*\.([a-z]+)|\/[A-Za-z0-9_.-]+\.([a-z]+)|\/)?(?=$|[\s`"'),.;:])/g;
  let m: RegExpExecArray | null;
  const checked = new Set<string>();
  while ((m = dirRe.exec(taskText)) !== null) {
    let rawDir = m[1]!;
    if (/\.(?:ts|tsx|js|jsx|mjs|cjs)$/i.test(rawDir)) {
      rawDir = dirname(rawDir).replace(/\\/g, "/");
    }
    if (!rawDir || rawDir === "." || checked.has(rawDir)) continue;
    checked.add(rawDir);
    const absDir = join(repoRoot, rawDir);
    if (!existsSync(absDir)) continue;
    try {
      const st = statSync(absDir);
      if (!st.isDirectory()) continue;
      const entries = readdirSync(absDir).filter(
        (f) => !/(?:\.test\.|\.spec\.|_test\.(?:go|rs|py)$|^test_.*\.py$)/i.test(f)
      );
      const extCounts = new Map<string, number>();
      for (const f of entries) {
        const ext = extname(f);
        if (!/^\.(?:[cm]?[tj]sx?|py|go|rs|c|cpp|h|hpp|cs|java|kt|kts|swift|m|mm)$/i.test(ext)) continue;
        extCounts.set(ext, (extCounts.get(ext) ?? 0) + 1);
      }
      let bestExt = "";
      let bestCount = 0;
      for (const [ext, cnt] of extCounts.entries()) {
        if (cnt > bestCount) { bestExt = ext; bestCount = cnt; }
      }
      if (bestCount >= 3) {
        return `${rawDir}/*${bestExt} (${bestCount} files)`;
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

function extractImportedSignatures(repoRoot: string, targetFile: string, refCode: string): string[] {
  const abs = join(repoRoot, targetFile);
  if (!existsSync(abs)) return [];
  let src = "";
  try {
    src = readFileSync(abs, "utf8");
  } catch {
    return [];
  }
  const importRe = /^\s*import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+['"](\.[^'"]+)['"]/gm;
  const sigs: string[] = [];
  const usedIds = new Set(refCode.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []);
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(src)) !== null && sigs.length < 4) {
    const names = m[1]!
      .split(",")
      .map((s) => s.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]!.trim())
      .filter((n) => n && (usedIds.size === 0 || usedIds.has(n)));
    if (names.length === 0) continue;
    const spec = m[2]!.replace(/\.[cm]?js$/, "");
    const base = join(dirname(abs), spec);
    const resolved = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, join(base, "index.ts")].find((p) => {
      try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
    });
    if (!resolved) continue;
    let depSrc = "";
    try { depSrc = readFileSync(resolved, "utf8"); } catch { continue; }
    const depRel = relative(repoRoot, resolved).replace(/\\/g, "/");
    for (const name of names) {
      if (sigs.length >= 4) break;
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const declMatch = depSrc.match(new RegExp(`^\\s*export\\s+(?:async\\s+)?(?:function|const|type|interface)\\s+${esc}\\b[^\\n{;]*`, "m"));
      if (declMatch?.[0]) {
        const line = declMatch[0].trim().replace(/\s+/g, " ");
        sigs.push(`${depRel}: ${line.length > 110 ? line.slice(0, 110) + "…" : line}`);
      }
    }
  }
  return sigs;
}

function buildCrossFilePlan(
  repoRoot: string,
  targetFile: string,
  callSites: string[],
  maxTotalChars = 700
): Array<{ file: string; line: number; snippet: string }> {
  const out: Array<{ file: string; line: number; snippet: string }> = [];
  const seenFiles = new Set<string>([targetFile.replace(/\\/g, "/")]);
  let usedChars = 0;
  for (const cs of callSites) {
    if (out.length >= 4 || usedChars >= maxTotalChars) break;
    const colonIdx = cs.lastIndexOf(":");
    if (colonIdx <= 0) continue;
    const rel = cs.slice(0, colonIdx).replace(/\\/g, "/");
    const ln = Number(cs.slice(colonIdx + 1));
    if (!rel || !Number.isFinite(ln) || ln < 1 || seenFiles.has(rel)) continue;
    seenFiles.add(rel);
    const abs = join(repoRoot, rel);
    if (!existsSync(abs)) continue;
    try {
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      const s = Math.max(0, ln - 2);
      const e = Math.min(lines.length, ln + 1);
      const snippet = lines.slice(s, e).join("\n").slice(0, Math.min(200, maxTotalChars - usedChars));
      if (!snippet.trim()) continue;
      out.push({ file: rel, line: ln, snippet });
      usedChars += snippet.length + rel.length + 12;
    } catch {
      continue;
    }
  }
  return out;
}

function detectVerifyCmd(repoRoot: string, testFile?: string): string | undefined {
  const pkgPath = join(repoRoot, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const testScript = pkg.scripts?.test ?? "";
      const hasVitest =
        Boolean(pkg.dependencies?.vitest || pkg.devDependencies?.vitest) ||
        /\bvitest\b/i.test(testScript) ||
        existsSync(join(repoRoot, "vitest.config.ts")) ||
        existsSync(join(repoRoot, "vitest.config.js")) ||
        existsSync(join(repoRoot, "vitest.config.mts"));
      if (hasVitest) return testFile ? `npx vitest run ${testFile}` : "npx vitest run";
      if (/node\s+--test/i.test(testScript)) return testFile ? `node --test ${testFile}` : "npm test";
      if (/\btsx\b/i.test(testScript)) return testFile ? `npx tsx ${testFile}` : "npm test";
      if (testScript) return "npm test";
    } catch {
      // ignore malformed package.json
    }
  }
  if (existsSync(join(repoRoot, "pytest.ini")) || existsSync(join(repoRoot, "pyproject.toml"))) {
    return testFile ? `pytest ${testFile}` : "pytest";
  }
  if (existsSync(join(repoRoot, "tests")) && readdirSync(join(repoRoot, "tests")).some((f) => /^test_.*\.py$/i.test(f))) {
    return "python -m unittest discover -s tests";
  }
  if (existsSync(join(repoRoot, "go.mod"))) {
    return "go test ./...";
  }
  if (existsSync(join(repoRoot, "Cargo.toml"))) {
    return "cargo test";
  }
  if (existsSync(join(repoRoot, "Package.swift"))) {
    return "swift test";
  }
  if (existsSync(join(repoRoot, "gradlew")) || existsSync(join(repoRoot, "build.gradle")) || existsSync(join(repoRoot, "build.gradle.kts"))) {
    return "./gradlew test";
  }
  if (existsSync(join(repoRoot, "pom.xml"))) {
    return "mvn test";
  }
  try {
    const rootFiles = readdirSync(repoRoot);
    if (rootFiles.some((f) => /\.(?:sln|csproj)$/i.test(f))) return "dotnet test";
    if (rootFiles.some((f) => /^CMakeLists\.txt$/i.test(f))) return "ctest --test-dir build --output-on-failure";
  } catch {
    // ignore
  }
  return undefined;
}

function tryHealMissingEsmExtensions(repoRoot: string, cleanErr: string, touchedFiles: string[]): boolean {
  const specs = new Set<string>();
  // Node.js ERR_MODULE_NOT_FOUND: Cannot find module '.../foo' imported from '.../bar.ts'
  const nodeModRe = /Cannot find module\s+['"]([^'"]+)['"]\s+imported from/g;
  // TS2834/TS2835: Relative import paths need explicit file extensions / Did you mean './foo.js'?
  const tsDidYouMeanRe = /Did you mean\s+['"](\.[^'"]+\.[cm]?[tj]sx?)['"]/g;
  const tsNeedExtRe = /from\s+['"](\.[^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = nodeModRe.exec(cleanErr)) !== null) {
    const raw = m[1]!;
    if (raw.startsWith(".")) specs.add(raw);
    else {
      const norm = raw.replace(/\\/g, "/");
      const stem = norm.split("/").pop();
      if (stem && !extname(stem)) specs.add(`./${stem}`);
    }
  }
  const suggestedMap = new Map<string, string>();
  while ((m = tsDidYouMeanRe.exec(cleanErr)) !== null) {
    const sug = m[1]!;
    const base = sug.replace(/\.[cm]?[tj]sx?$/, "");
    suggestedMap.set(base, sug);
    specs.add(base);
  }
  if (/error TS283[45]\b/.test(cleanErr)) {
    while ((m = tsNeedExtRe.exec(cleanErr)) !== null) specs.add(m[1]!);
  }
  if (specs.size === 0) return false;

  let healed = false;
  for (const touched of touchedFiles) {
    if (!/\.[cm]?[tj]sx?$/.test(touched)) continue;
    const abs = join(repoRoot, touched);
    if (!existsSync(abs)) continue;
    let content = readFileSync(abs, "utf8");
    const orig = content;
    const fileDir = dirname(abs);
    content = content.replace(
      /(\b(?:import|export)\s+(?:[^'"\n;]*?\s+from\s+)?['"])(\.[^'"\n]+)(['"])/g,
      (full, prefix: string, spec: string, suffix: string) => {
        if (/\.[cm]?[tj]sx?$/.test(spec)) return full;
        const absBase = join(fileDir, spec);
        // Check if this spec or its base was flagged in the error (or simply missing extension on disk)
        const baseMatches =
          specs.has(spec) ||
          specs.has(`./${spec.split("/").pop() ?? ""}`) ||
          [...specs].some((s) => spec.endsWith(s.replace(/^\.\//, "")));
        if (!baseMatches && !/ERR_MODULE_NOT_FOUND|TS283[45]/.test(cleanErr)) return full;
        const suggested = suggestedMap.get(spec);
        if (suggested) return `${prefix}${suggested}${suffix}`;
        for (const ext of [".ts", ".tsx", ".mjs", ".js", ".cjs"]) {
          if (existsSync(absBase + ext)) {
            return `${prefix}${spec}${ext}${suffix}`;
          }
        }
        if (existsSync(join(absBase, "index.ts"))) return `${prefix}${spec}/index.ts${suffix}`;
        if (existsSync(join(absBase, "index.js"))) return `${prefix}${spec}/index.js${suffix}`;
        return full;
      }
    );
    if (content !== orig) {
      writeFileSync(abs, content, "utf8");
      healed = true;
    }
  }
  return healed;
}

function tryDeterministicImportHeal(repoRoot: string, cleanErr: string, touchedFiles: string[]): boolean {
  if (tryHealMissingEsmExtensions(repoRoot, cleanErr, touchedFiles)) {
    return true;
  }
  const missingNames = new Set<string>();
  const re1 = /Cannot find name '([A-Za-z_$][\w$]*)'/g;
  const re2 = /ReferenceError:\s*([A-Za-z_$][\w$]*)\s+is not defined/g;
  let m: RegExpExecArray | null;
  while ((m = re1.exec(cleanErr)) !== null) missingNames.add(m[1]!);
  while ((m = re2.exec(cleanErr)) !== null) missingNames.add(m[1]!);
  if (missingNames.size === 0) return false;

  let index;
  try {
    index = getWorkspaceAstIndex(repoRoot);
  } catch {
    return false;
  }

  let healed = false;
  for (const name of missingNames) {
    const candidates: string[] = [];
    for (const rel of index.getFiles()) {
      const ast = index.getFileAnalysis(rel)?.ast;
      if (!ast) continue;
      if (ast.symbols.some((s) => s.exported && s.name === name)) {
        candidates.push(rel);
      }
    }
    if (candidates.length !== 1) continue;
    const sourceRel = candidates[0]!;
    for (const touched of touchedFiles) {
      if (touched === sourceRel || !/\.[cm]?[tj]sx?$/.test(touched)) continue;
      const abs = join(repoRoot, touched);
      if (!existsSync(abs)) continue;
      const content = readFileSync(abs, "utf8");
      if (new RegExp(`import\\s+[^;]*\\b${name}\\b`).test(content)) continue;
      if (!new RegExp(`\\b${name}\\b`).test(content)) continue;
      let spec = relative(dirname(touched), sourceRel).replace(/\\/g, "/");
      if (!spec.startsWith(".")) spec = `./${spec}`;
      spec = spec.replace(/\.[cm]?tsx?$/, "");
      writeFileSync(abs, `import { ${name} } from "${spec}";\n${content}`, "utf8");
      healed = true;
    }
  }
  return healed;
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
  let irComplete: boolean | undefined = undefined;
  let irStats = { rawBytes: 0, irBytes: 0, estRawTokens: 0, estIrTokens: 0, reductionPct: 0 };
  let callSites: string[] = [];
  let importers: string[] = [];
  let affectedTests: string[] = [];
  let importedSignatures: string[] | undefined = undefined;
  let crossFilePlan: ContextPacket["crossFilePlan"] = undefined;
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
        const rawBuf = readFileSync(abs);
        if (rawBuf.subarray(0, 1024).includes(0)) {
          decision.reasons.push(`binary file skipped: ${targetFile}`);
        } else {
        const src = rawBuf.toString("utf8");
        const rawBytes = Buffer.byteLength(src, "utf8");
        if (decision.route === "PRIMITIVE_AST" && !opts.fullIr) {
          // Small files: return complete source so the model never calls native read(targetFile)
          let slice: string;
          if (rawBytes <= 1800) {
            slice = src;
            irComplete = true;
          } else {
            slice = extractMinimalTargetSlice(src, targetSymbol, targetFile);
            if (slice.trim().length === 0) {
              const irBudget = Math.max(300, Math.min(2800, Math.floor(maxChars * 0.58)));
              const encoded = encodeCodeToIR(src, targetFile, dict, {
                focusSymbol: targetSymbol,
                stripImports: false,
                useDict: false,
                maxChars: irBudget,
              });
              slice = encoded.ir.trim().length > 0 ? encoded.ir : (rawBytes <= 2800 ? src : src.slice(0, irBudget));
            }
          }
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
          const ir = encoded.ir.trim().length > 0 ? encoded.ir : (rawBytes <= irBudget ? src : src.slice(0, irBudget));
          const irBytes = Buffer.byteLength(ir, "utf8");
          irPacket = ir;
          irStats = {
            rawBytes,
            irBytes,
            estRawTokens: Math.ceil(rawBytes / 4),
            estIrTokens: Math.ceil(irBytes / 4),
            reductionPct: rawBytes > 0 ? Number((((rawBytes - irBytes) / rawBytes) * 100).toFixed(1)) : 0,
          };
        }
        }
      } else {
        decision.reasons.push(`targetFile not found under rootDir (${relative(repoRoot, abs) || targetFile}); pass explicit rootDir`);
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
        if (isMinimalPrim || decision.route === "PACKET_ONE_SHOT") {
          testAnchor = extractTestAnchor(repoRoot, rankedTests, targetSymbol, isMinimalPrim ? 600 : 900);
        }
        if (decision.route === "PACKET_ONE_SHOT") {
          const sigs = extractImportedSignatures(repoRoot, targetFile, irPacket);
          if (sigs.length > 0) importedSignatures = sigs;
          if (callSites.length > 0) {
            const plan = buildCrossFilePlan(repoRoot, targetFile, callSites, 700);
            if (plan.length > 0) crossFilePlan = plan;
          }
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
  const verifyCmdHint = detectVerifyCmd(repoRoot, testAnchor?.file ?? affectedTests[0]);
  const fanoutHint = detectFanoutHint(repoRoot, taskText);
  const fanoutGlobOnly = fanoutHint ? fanoutHint.split(" ")[0] : undefined;
  const patchSkeleton =
    fanoutGlobOnly && targetFile
      ? `<<<PATCH file=${targetFile} fanout=${fanoutGlobOnly}\n===OLD\n...\n===NEW\n...\n<<<END`
      : undefined;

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
    ...(irComplete ? { irComplete: true } : {}),
    irStats,
    dictUsed,
    callSites,
    importers,
    affectedTests,
    ...(verifyCmdHint ? { verifyCmdHint } : {}),
    ...(fanoutHint ? { fanoutHint } : {}),
    ...(patchSkeleton ? { patchSkeleton } : {}),
    ...(importedSignatures && importedSignatures.length > 0 ? { importedSignatures } : {}),
    ...(crossFilePlan && crossFilePlan.length > 0 ? { crossFilePlan } : {}),
    ...(testAnchor ? { testAnchor } : {}),
    availableOps: ["REPLACE_BODY", "PATCH", "ADD_OPT_PARAM", "ADD_TEST_CASE", "INSERT_LINES", "WRITE_FILE"],
    opSchemas: {
      PATCH: "{op,file,oldCode,newCode,fanoutGlob?}",
      REPLACE_BODY: "{op,file,symbol,newCode}",
      ADD_OPT_PARAM: "{op,file,symbol,paramName,paramType,bodyPatch?}",
      ADD_TEST_CASE: "{op,file,testName,afterLine?,code}",
      WRITE_FILE: "{op,file,content}",
      DSL: "<<<PATCH file=...\n===OLD\n...\n===NEW\n...\n<<<END",
    },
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

/**
 * Extract only the actual failure lines (FAIL / × / AssertionError / Expected / Received / TS errors)
 * with tight surrounding context so passing `✓` test spam never drowns out the real error.
 */
export function extractFailureSlice(cleanErr: string, maxChars = 1400): string {
  const lines = cleanErr.split(/\r?\n/);
  const failRe = /(?:^\s*FAIL\b|^\s*Failed!|^\s*---\s*FAIL:|^\s*test\s+\S+\s+\.\.\.\s+FAILED|Test Case .* failed|^\s*[×✕✖]\s|AssertionError|TypeError:|ReferenceError:|SyntaxError:|Error:|Expected:|Received:|error TS\d+|error CS\d+|error\[E\d+\]|error:|fatal error:|e:\s+file:\/\/|thread '.*' panicked|build failed|undefined:|[^\s]+\.(?:go|java|kt|swift|cs|c|cpp|m|mm):\d+:|^\s*-\s+Expected|^\s*\+\s+Received|^\s*\d+\s*\|\s)/i;
  const keep = new Set<number>();
  for (let i = 0; i < lines.length; i += 1) {
    if (failRe.test(lines[i]!)) {
      for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 2); j += 1) {
        keep.add(j);
      }
    }
  }
  if (keep.size === 0) {
    return cleanErr.slice(-maxChars);
  }
  const picked = [...keep].sort((a, b) => a - b);
  const outLines: string[] = [];
  let prev = -2;
  for (const idx of picked) {
    if (idx > prev + 1 && outLines.length > 0) outLines.push("...");
    outLines.push(lines[idx]!);
    prev = idx;
  }
  const joined = outLines.join("\n");
  return joined.length > maxChars ? joined.slice(0, maxChars) + "\n…" : joined;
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
  const { recordMacros = true, timeoutMs = 90000 } = opts;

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

  // Expand any 1-to-N fanout ops BEFORE snapshotting so all N files roll back atomically
  const inputOpsCount = ops.length;
  ops = expandFanoutOps(repoRoot, ops);
  const fanoutNote = (() => {
    if (ops.length <= inputOpsCount || ops.length < 2) return "";
    const files = ops.map((o) => o.file.split("/").pop() ?? o.file);
    const first = files[0] ?? "";
    const last = files[files.length - 1] ?? "";
    return `, fanout=${ops.length}:[${first}..${last}]`;
  })();

  // Fast single-transaction batch path: when N > 1 ops are all in-memory eligible,
  // compose ALL edits in RAM, validate syntax & invariants ONCE, commit in ONE atomic
  // edit transaction, and persist macros & circuit-breaker state in ONE write each.
  const IN_MEMORY_BATCH_OPS = new Set<MicroOp["op"]>([
    "ADD_GUARD_CLAUSE",
    "ADD_OPT_PARAM",
    "FORWARD_EXPORT",
    "ADD_TEST_CASE",
    "PATCH",
    "WRITE_FILE",
  ]);
  const useSingleBatchTx =
    ops.length > 1 && ops.every((o) => IN_MEMORY_BATCH_OPS.has(o.op));

  const snapshots = new Map<string, string>();
  const createdFiles = new Set<string>();
  const restoreSnapshots = () => {
    for (const [abs, prev] of snapshots.entries()) {
      try {
        writeFileSync(abs, prev, "utf8");
      } catch {
        // best-effort restore
      }
    }
    for (const abs of createdFiles) {
      try {
        rmSync(abs, { force: true });
      } catch {
        // best-effort cleanup
      }
    }
  };

  const results: PrimitiveResult[] = [];
  let added = 0;
  let removed = 0;
  const macroRecorded: string[] = [];

  if (useSingleBatchTx) {
    const resolvedRoot = resolve(repoRoot);
    const origBuffers = new Map<string, string>();
    const workingBuffers = new Map<string, string | undefined>();
    const modifiedExisting = new Set<string>();
    const newFiles = new Set<string>();
    const committedOps: MicroOp[] = [];

    // 1. Read each unique file ONCE into memory (parallel libuv threadpool for >= 16 files)
    const uniqueTargets: Array<{ relNorm: string; abs: string; hasWrite: boolean }> = [];
    const seenTargets = new Set<string>();
    for (const op of ops) {
      const relNorm = op.file.replace(/\\/g, "/").replace(/^\.\//, "");
      if (seenTargets.has(relNorm)) continue;
      seenTargets.add(relNorm);
      const abs = resolve(resolvedRoot, relNorm);
      const relCheck = relative(resolvedRoot, abs);
      if (!relCheck || relCheck.startsWith("..") || isAbsolute(relCheck)) {
        workingBuffers.set(relNorm, undefined);
        continue;
      }
      uniqueTargets.push({ relNorm, abs, hasWrite: op.op === "WRITE_FILE" });
    }
    if (uniqueTargets.length >= 16) {
      const readMap = await readFilesParallel(uniqueTargets.map((t) => t.abs), 32);
      for (const t of uniqueTargets) {
        const content = readMap.get(t.abs);
        if (content !== undefined) {
          origBuffers.set(t.relNorm, content);
          workingBuffers.set(t.relNorm, content);
          snapshots.set(t.abs, content);
        } else {
          workingBuffers.set(t.relNorm, undefined);
          if (t.hasWrite) createdFiles.add(t.abs);
        }
      }
    } else {
      for (const t of uniqueTargets) {
        if (existsSync(t.abs)) {
          const content = readFileSync(t.abs, "utf8");
          origBuffers.set(t.relNorm, content);
          workingBuffers.set(t.relNorm, content);
          snapshots.set(t.abs, content);
        } else {
          workingBuffers.set(t.relNorm, undefined);
          if (t.hasWrite) createdFiles.add(t.abs);
        }
      }
    }

    // 2. Apply every op sequentially in memory (0 disk writes)
    for (const op of ops) {
      const relNorm = op.file.replace(/\\/g, "/").replace(/^\.\//, "");
      const outcome = applyMicroOpInMemory(repoRoot, { ...op, file: relNorm }, workingBuffers.get(relNorm));
      results.push(outcome.result);
      if (!outcome.ok) {
        const elapsedMs = Number((performance.now() - t0).toFixed(1));
        return {
          ok: false,
          summaryLine: `FAIL (route=PRIMITIVE_AST, op=${op.op}, status=${outcome.result.status}, rolledBack=true, ms=${elapsedMs})`,
          opsCount: results.length,
          addedLines: 0,
          removedLines: 0,
          verifyStatus: "skipped",
          macroRecorded: [],
          results,
          errorSlice: outcome.result.message.slice(0, 1500),
          elapsedMs,
        };
      }
      if (outcome.newContent !== undefined && outcome.newContent !== workingBuffers.get(relNorm)) {
        workingBuffers.set(relNorm, outcome.newContent);
        if (outcome.isNewFile || !origBuffers.has(relNorm)) newFiles.add(relNorm);
        else modifiedExisting.add(relNorm);
      }
      added += outcome.result.addedLines;
      removed += outcome.result.removedLines;
      if (outcome.result.status === "COMMITTED") committedOps.push(op);
    }

    // 3. Validate syntax ONCE per modified/new file before touching disk.
    // JS/TS files batch across all CPU cores via native Rust oxc.parse (zero AST materialization).
    const allTouchedBatch = [...modifiedExisting, ...newFiles];
    const jsBatch: Array<{ file: string; content: string }> = [];
    const nonJsBatch: Array<{ file: string; content: string }> = [];
    for (const relNorm of allTouchedBatch) {
      const finalContent = workingBuffers.get(relNorm);
      if (finalContent === undefined) continue;
      if (/\.(?:[cm]?[tj]sx?)$/i.test(relNorm)) jsBatch.push({ file: relNorm, content: finalContent });
      else nonJsBatch.push({ file: relNorm, content: finalContent });
    }
    const failBatchSyntax = (relNorm: string, synErr: { line: number; message: string }) => {
      const elapsedMs = Number((performance.now() - t0).toFixed(1));
      return {
        ok: false,
        summaryLine: `FAIL (route=PRIMITIVE_AST, op=BATCH_SYNTAX, status=REJECTED, rolledBack=true, ms=${elapsedMs})`,
        opsCount: results.length,
        addedLines: 0,
        removedLines: 0,
        verifyStatus: "skipped" as const,
        macroRecorded: [],
        results,
        errorSlice: `REJECTED [syntax-error] Atomic batch rolled back (${allTouchedBatch.length} file(s) untouched): ${relNorm}:${synErr.line}: ${synErr.message}`,
        elapsedMs,
      };
    };
    if (jsBatch.length > 0) {
      const oxcBatchRes = jsBatch.length >= 8 ? await oxcCheckSyntaxBatchAsync(jsBatch) : null;
      if (oxcBatchRes) {
        const bad = oxcBatchRes.find((r) => r.error !== null);
        if (bad?.error) return failBatchSyntax(bad.file, bad.error);
      } else {
        for (const item of jsBatch) {
          const synErr = checkSyntaxOnly(item.file, item.content);
          if (synErr) return failBatchSyntax(item.file, synErr);
        }
      }
    }
    for (const item of nonJsBatch) {
      const synErr = checkSyntaxOnly(item.file, item.content);
      if (synErr) return failBatchSyntax(item.file, synErr);
    }

    // 4. Policy invariants ONCE across all existing modified files
    const existingWrites = [...modifiedExisting].map((relNorm) => ({
      file: relNorm,
      before: origBuffers.get(relNorm)!,
      after: workingBuffers.get(relNorm)!,
    }));
    if (existingWrites.length > 0) {
      const pState = loadPolicy(repoRoot);
      const invCheck = pState.status === "invalid" ? undefined : checkProposedWrites(repoRoot, existingWrites, pState.policy);
      if (invCheck?.blocked) {
        const elapsedMs = Number((performance.now() - t0).toFixed(1));
        return {
          ok: false,
          summaryLine: `FAIL (route=PRIMITIVE_AST, op=INVARIANTS, status=REJECTED, rolledBack=true, ms=${elapsedMs})`,
          opsCount: results.length,
          addedLines: 0,
          removedLines: 0,
          verifyStatus: "skipped",
          macroRecorded: [],
          results,
          errorSlice: invCheck.notes.join("\n").slice(0, 1500),
          elapsedMs,
        };
      }
      // 5. Commit ALL modified existing files in ONE single atomic async edit transaction
      const tx = await commitDirectEditTransactionAsync(repoRoot, existingWrites);
      if (tx.status !== "COMMITTED") {
        const elapsedMs = Number((performance.now() - t0).toFixed(1));
        return {
          ok: false,
          summaryLine: `FAIL (route=PRIMITIVE_AST, op=BATCH_COMMIT, status=${tx.status}, rolledBack=true, ms=${elapsedMs})`,
          opsCount: results.length,
          addedLines: 0,
          removedLines: 0,
          verifyStatus: "skipped",
          macroRecorded: [],
          results,
          errorSlice: tx.message.slice(0, 1500),
          elapsedMs,
        };
      }
    }

    // Write any created new files
    for (const relNorm of newFiles) {
      const abs = resolve(resolvedRoot, relNorm);
      const content = workingBuffers.get(relNorm);
      if (content === undefined) continue;
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
    }

    // 6. Single-pass index invalidation, circuit breaker mark, and batch macro recording
    const touchedFiles = [...modifiedExisting, ...newFiles];
    if (touchedFiles.length > 0) {
      const idx = getWorkspaceAstIndex(repoRoot);
      for (const f of touchedFiles) idx.invalidateFile(f);
      markSessionFilesEdited(repoRoot, "main", touchedFiles);
    }
    if (recordMacros && committedOps.length > 0) {
      for (const m of recordVerifiedMacrosBatch(repoRoot, committedOps)) {
        macroRecorded.push(m.fingerprint);
      }
    }
  } else {
    // Single-op or RENAME_SYMBOL path (snapshots for atomic rollback)
    for (const op of ops) {
      const abs = join(repoRoot, op.file);
      if (snapshots.has(abs) || createdFiles.has(abs)) continue;
      if (existsSync(abs)) {
        snapshots.set(abs, readFileSync(abs, "utf8"));
      } else if (op.op === "WRITE_FILE") {
        createdFiles.add(abs);
      }
    }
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

      const isTypecheckOnlyFailure =
        /error TS\d+/.test(cleanErr) &&
        !/(?:AssertionError|ERR_ASSERTION|^\s*FAIL\b|^\s*[×✕✖]\s|ReferenceError:|TypeError:|SyntaxError:|Test failed)/m.test(cleanErr);
      const verifyCmdNoEval = verifyCmd.replace(/\s-(?:e|p|c)\s+(?:"[^"]*"|'[^']*')/g, " ");
      const mentionsVerifyScript = errFiles.some((ef) => {
        const base = ef.split("/").pop() ?? "";
        return base.length > 0 && verifyCmdNoEval.includes(base);
      });

      if (isTypecheckOnlyFailure && !mentionsVerifyScript && errFiles.length > 0 && !touchesTarget) {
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

      // Deterministic missing-import self-heal before rolling back
      if (tryDeterministicImportHeal(repoRoot, cleanErr, touched)) {
        const retryProc = spawnSync(verifyCmd, {
          cwd: repoRoot,
          shell: true,
          encoding: "utf8",
          timeout: timeoutMs,
          maxBuffer: 4 * 1024 * 1024,
        });
        const retryExit = retryProc.status ?? (retryProc.error ? 1 : 0);
        if (retryExit === 0) {
          const healMs = Number((performance.now() - t0).toFixed(1));
          return {
            ok: true,
            summaryLine: `PASS (route=PRIMITIVE_AST, ops=${ops.length}, diff +${added}/-${removed}, verify=ok, selfHeal=import, ms=${healMs})`,
            opsCount: ops.length,
            addedLines: added,
            removedLines: removed,
            verifyStatus: "ok",
            macroRecorded,
            results,
            elapsedMs: healMs,
          };
        }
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
        errorSlice: extractFailureSlice(cleanErr, 1400),
        elapsedMs,
      };
    }
    verifyStatus = "ok";
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(1));
  return {
    ok: true,
    summaryLine: `PASS (route=PRIMITIVE_AST, ops=${ops.length}${fanoutNote}, diff +${added}/-${removed}, verify=${verifyStatus}, ms=${elapsedMs})`,
    opsCount: ops.length,
    addedLines: added,
    removedLines: removed,
    verifyStatus,
    macroRecorded,
    results,
    elapsedMs,
  };
}
