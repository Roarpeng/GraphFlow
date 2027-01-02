/**
 * GraphFlow v5.0 — Layer 3: Executable AST Skill Primitives (`src/v5/primitives.ts`)
 *
 * Four real `@babel/parser`-backed AST transformation primitives plus micro-op executor:
 *   1. `add_optional_param`     — safely add `name?: type` (or `= default`) + optional body patch
 *   2. `forward_barrel_export`  — idempotently re-export symbol from barrel `index.ts` / `external.ts`
 *   3. `rename_symbol`          — receiver-aware cross-repo symbol rename
 *   4. `add_guard_clause`       — inject early-return guard at function entry
 * All mutations run through `executeSurgicalEdit` so `contract-guard` & atomic rollback apply.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parse as babelParse } from "@babel/parser";
import { analyzeSourceFile, sourceLanguageFamily } from "../ast-engine.js";
import { oxcCheckSyntaxOnly, oxcFindCallableByName } from "../oxc-engine.js";
import { executeSurgicalEdit } from "../surgical-edit.js";
import { checkTreeSitterSyntaxOnly } from "../tree-sitter-engine.js";
import type { MicroOp } from "./ir-codec.js";

export interface PrimitiveResult {
  ok: boolean;
  op: MicroOp["op"];
  file: string;
  symbol?: string;
  status: string;
  addedLines: number;
  removedLines: number;
  message: string;
  diagnostics?: unknown[];
}

function parseTs(code: string, relPath: string) {
  const isJsx = /\.[tj]sx$/.test(relPath);
  return babelParse(code, {
    sourceType: "unambiguous",
    plugins: isJsx ? ["typescript", "jsx", "decorators-legacy"] : ["typescript", "decorators-legacy"],
  });
}

interface LocatedCallable {
  node: any; // FunctionDeclaration | ArrowFunctionExpression | FunctionExpression | ObjectMethod | ClassMethod
  declStart: number;
  declEnd: number;
  params: any[];
  bodyStart: number;
  bodyEnd: number;
}

function findCallableByName(ast: any, name: string): LocatedCallable | null {
  function inspectDecl(node: any, outerStart?: number): LocatedCallable | null {
    if (!node) return null;
    if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
      return inspectDecl(node.declaration, node.start);
    }
    if (node.type === "FunctionDeclaration" && node.id?.name === name) {
      return {
        node,
        declStart: outerStart ?? node.start,
        declEnd: node.end,
        params: node.params ?? [],
        bodyStart: node.body.start,
        bodyEnd: node.body.end,
      };
    }
    if (node.type === "VariableDeclaration") {
      for (const d of node.declarations ?? []) {
        if (
          d.id?.name === name &&
          d.init &&
          (d.init.type === "ArrowFunctionExpression" || d.init.type === "FunctionExpression")
        ) {
          return {
            node: d.init,
            declStart: outerStart ?? node.start,
            declEnd: node.end,
            params: d.init.params ?? [],
            bodyStart: d.init.body.start,
            bodyEnd: d.init.body.end,
          };
        }
      }
    }
    if (node.type === "ClassDeclaration" && node.body?.body) {
      for (const member of node.body.body) {
        if (member.type === "ClassMethod" && member.key?.name === name) {
          return {
            node: member,
            declStart: member.start,
            declEnd: member.end,
            params: member.params ?? [],
            bodyStart: member.body.start,
            bodyEnd: member.body.end,
          };
        }
      }
    }
    return null;
  }

  for (const stmt of ast.program.body ?? []) {
    const hit = inspectDecl(stmt);
    if (hit) return hit;
  }
  return null;
}

function countDiffLines(before: string, after: string): { added: number; removed: number } {
  const bLines = before.split(/\r?\n/);
  const aLines = after.split(/\r?\n/);
  const bSet = new Map<string, number>();
  for (const l of bLines) bSet.set(l, (bSet.get(l) ?? 0) + 1);
  let added = 0;
  for (const l of aLines) {
    const c = bSet.get(l) ?? 0;
    if (c > 0) bSet.set(l, c - 1);
    else added += 1;
  }
  let removed = 0;
  for (const c of bSet.values()) removed += c;
  return { added, removed };
}

function findClosingParenOffset(source: string, afterOffset: number, limitOffset: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = afterOffset; i < limitOffset; i += 1) {
    const ch = source[i]!;
    const prev = source[i - 1] ?? "";
    if (quote) {
      if (ch === quote && prev !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0 && ch === ")") return i;
      depth -= 1;
    }
  }
  return -1;
}

function findOpenParenOffset(source: string, startOffset: number, limitOffset: number): number {
  for (let i = startOffset; i < limitOffset; i += 1) {
    if (source[i] === "(") return i;
  }
  return -1;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type NonJsLangFamily = "python" | "go" | "rust" | "c" | "csharp" | "java" | "kotlin" | "swift" | "objc";

function isNonJsV5Family(f: string): f is NonJsLangFamily {
  return (
    f === "python" || f === "go" || f === "rust" || f === "c" ||
    f === "csharp" || f === "java" || f === "kotlin" || f === "swift" || f === "objc"
  );
}

function applyNonJsAddOptionalParam(
  rootDir: string,
  family: NonJsLangFamily,
  params: { file: string; symbol: string; paramName: string; paramType: string; defaultValue?: string }
): PrimitiveResult {
  const abs = join(rootDir, params.file);
  const src = readFileSync(abs, "utf8");
  const esc = escapeRe(params.symbol);
  const analysis = analyzeSourceFile(params.file, src);
  const sym = analysis.symbols.find((s) => s.name === params.symbol && (s.kind === "function" || s.kind === "method"));

  let openIdx = -1;
  if (sym) {
    const lines = src.split(/\r?\n/);
    let charOffset = 0;
    for (let i = 0; i < sym.line - 1; i++) charOffset += (lines[i]?.length ?? 0) + 1;
    // Handle both LF and CRLF offsets accurately by searching from sym.line header text
    const headerIdx = src.indexOf(lines[sym.line - 1] ?? "", Math.max(0, charOffset - 2));
    const searchFrom = headerIdx >= 0 ? headerIdx : Math.max(0, charOffset);
    const parenPos = src.indexOf("(", searchFrom);
    const bracePos = src.indexOf("{", searchFrom);
    if (parenPos >= 0 && (bracePos < 0 || parenPos < bracePos || family === "python")) {
      openIdx = parenPos;
    }
  }
  if (openIdx < 0) {
    const re =
      family === "python"
        ? new RegExp(`^([ \\t]*)(?:async\\s+)?def\\s+${esc}\\s*\\(`, "m")
        : family === "go"
          ? new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${esc}\\s*\\(`, "m")
          : family === "rust"
            ? new RegExp(`^[ \\t]*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${esc}(?:<[^>]*>)?\\s*\\(`, "m")
            : family === "kotlin"
              ? new RegExp(`^[ \\t]*(?:[a-z]+\\s+)*fun\\s+(?:<[^>]+>\\s*)?(?:[\\w.<>?]+\\.)?${esc}\\s*\\(`, "m")
              : family === "swift"
                ? new RegExp(`^[ \\t]*(?:[a-z]+\\s+)*func\\s+${esc}(?:<[^>]+>)?\\s*\\(`, "m")
                : new RegExp(`\\b${esc}\\s*\\(`, "m");
    const m = re.exec(src);
    if (!m) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "SYMBOL_NOT_FOUND", addedLines: 0, removedLines: 0,
        message: `Function '${params.symbol}' not found in ${params.file} (${family})`,
      };
    }
    openIdx = m.index + m[0].length - 1;
  }
  const closeIdx = findClosingParenOffset(src, openIdx + 1, src.length);
  if (closeIdx < 0) {
    return {
      ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
      status: "PARSE_ERROR", addedLines: 0, removedLines: 0,
      message: `Unbalanced parameter list for '${params.symbol}' in ${params.file}`,
    };
  }
  const existingRaw = src.slice(openIdx + 1, closeIdx);
  const existingTrim = existingRaw.trim();
  if (new RegExp(`\\b${escapeRe(params.paramName)}\\b`).test(existingTrim)) {
    return {
      ok: true, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
      status: "NOOP", addedLines: 0, removedLines: 0,
      message: `Parameter '${params.paramName}' already present on '${params.symbol}'`,
    };
  }

  let paramSpec: string;
  if (family === "python") {
    const defVal = params.defaultValue !== undefined ? params.defaultValue : "None";
    const pyType = params.defaultValue !== undefined || /\bNone\b/.test(params.paramType)
      ? params.paramType
      : `${params.paramType} | None`;
    paramSpec = `${params.paramName}: ${pyType} = ${defVal}`;
    const varMatch = existingRaw.match(/(?:,\s*)?\*{1,2}[A-Za-z_]\w*/);
    if (varMatch && varMatch.index !== undefined) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0,
        message: `Cannot safely append optional param to '${params.symbol}': uses *args/**kwargs`,
      };
    }
  } else if (family === "go") {
    if (existingTrim.includes("...")) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0,
        message: `Cannot append param to '${params.symbol}': uses variadic ... parameter`,
      };
    }
    paramSpec = `${params.paramName} ${params.paramType}`;
  } else if (family === "rust") {
    paramSpec = `${params.paramName}: ${params.paramType}`;
  } else if (family === "kotlin" || family === "swift") {
    if (/\bvararg\b/.test(existingTrim) || (family === "swift" && existingTrim.includes("..."))) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0,
        message: `Cannot append param to '${params.symbol}': uses vararg/... parameter`,
      };
    }
    const defVal = params.defaultValue ?? (family === "swift" ? "nil" : "null");
    const optType = params.defaultValue !== undefined || params.paramType.endsWith("?") ? params.paramType : `${params.paramType}?`;
    paramSpec = `${params.paramName}: ${optType} = ${defVal}`;
  } else if (family === "csharp") {
    if (/\bparams\s+/.test(existingTrim)) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0,
        message: `Cannot append param to '${params.symbol}': uses params array`,
      };
    }
    const defVal = params.defaultValue ?? "default";
    paramSpec = `${params.paramType} ${params.paramName} = ${defVal}`;
  } else if (family === "java") {
    if (existingTrim.includes("...")) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0,
        message: `Cannot append param to '${params.symbol}': uses Java varargs ...`,
      };
    }
    paramSpec = `${params.paramType} ${params.paramName}`;
  } else if (family === "c") {
    if (existingTrim.includes("...")) {
      return {
        ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0,
        message: `Cannot append param to '${params.symbol}': uses variadic ...`,
      };
    }
    const isCpp = /\.(?:cc|cpp|hpp|cxx|hxx)$/i.test(params.file);
    paramSpec = isCpp && params.defaultValue !== undefined
      ? `${params.paramType} ${params.paramName} = ${params.defaultValue}`
      : `${params.paramType} ${params.paramName}`;
  } else {
    return {
      ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
      status: "UNSUPPORTED_LANGUAGE", addedLines: 0, removedLines: 0,
      message: `ADD_OPT_PARAM is not supported directly on ${family}; use PATCH instead`,
    };
  }

  const insertion =
    existingTrim.length === 0 ? paramSpec : existingTrim.endsWith(",") ? ` ${paramSpec}` : `, ${paramSpec}`;
  const updated = src.slice(0, closeIdx) + insertion + src.slice(closeIdx);
  const startLine = src.slice(0, openIdx).split(/\r?\n/).length;
  const endLine = src.slice(0, closeIdx + 1).split(/\r?\n/).length;
  const updatedLines = updated.split(/\r?\n/);
  const editRes = executeSurgicalEdit({
    rootDir,
    file: params.file,
    startLine,
    endLine,
    newCode: updatedLines.slice(startLine - 1, endLine).join("\n"),
  });
  if (editRes.status !== "COMMITTED") {
    return {
      ok: false, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
      status: editRes.status ?? "REJECTED", addedLines: 0, removedLines: 0,
      message: editRes.text, diagnostics: editRes.diagnostics,
    };
  }
  const diff = countDiffLines(src, updated);
  return {
    ok: true, op: "ADD_OPT_PARAM", file: params.file, symbol: params.symbol,
    status: "COMMITTED", addedLines: diff.added, removedLines: diff.removed,
    message: `Added optional param '${paramSpec}' to ${params.file}#${params.symbol} (${family})`,
  };
}

function applyNonJsAddGuardClause(
  rootDir: string,
  family: NonJsLangFamily,
  params: { file: string; symbol: string; condition: string; returnExpr: string }
): PrimitiveResult {
  const abs = join(rootDir, params.file);
  const src = readFileSync(abs, "utf8");
  const lines = src.split(/\r?\n/);
  const analysis = analyzeSourceFile(params.file, src);
  const sym = analysis.symbols.find((s) => s.name === params.symbol && (s.kind === "function" || s.kind === "method"));
  let defLineIdx = sym ? sym.line - 1 : -1;
  if (defLineIdx < 0) {
    const esc = escapeRe(params.symbol);
    const re =
      family === "python"
        ? new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\b`)
        : family === "go"
          ? new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${esc}\\b`)
          : new RegExp(`^[ \\t]*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${esc}\\b`);
    defLineIdx = lines.findIndex((l) => re.test(l));
  }
  if (defLineIdx < 0) {
    return {
      ok: false, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
      status: "SYMBOL_NOT_FOUND", addedLines: 0, removedLines: 0,
      message: `Function '${params.symbol}' not found in ${params.file} (${family})`,
    };
  }

  if (family === "python") {
    const defIndent = (lines[defLineIdx] ?? "").match(/^[ \t]*/)?.[0] ?? "";
    // Advance to the header line ending with ':'
    let headerEnd = defLineIdx;
    while (headerEnd < lines.length - 1 && !lines[headerEnd]!.trimEnd().endsWith(":")) headerEnd += 1;
    let insertAfter = headerEnd;
    // Detect body indent from first non-empty line after header
    let bodyIndent = `${defIndent}    `;
    let firstBody = headerEnd + 1;
    while (firstBody < lines.length && lines[firstBody]!.trim() === "") firstBody += 1;
    if (firstBody < lines.length) {
      const ind = lines[firstBody]!.match(/^[ \t]*/)?.[0] ?? "";
      if (ind.length > defIndent.length) bodyIndent = ind;
      // Skip immediate docstring so __doc__ stays intact
      const ft = lines[firstBody]!.trim();
      if (ft.startsWith('"""') || ft.startsWith("'''")) {
        const q = ft.slice(0, 3);
        if (ft.length > 3 && ft.slice(3).includes(q)) {
          insertAfter = firstBody;
        } else {
          for (let j = firstBody + 1; j < lines.length; j += 1) {
            if (lines[j]!.includes(q)) { insertAfter = j; break; }
          }
        }
      }
    }
    const guardLine = `${bodyIndent}if ${params.condition}: return ${params.returnExpr}`;
    if (src.includes(guardLine.trim())) {
      return {
        ok: true, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
        status: "NOOP", addedLines: 0, removedLines: 0,
        message: `Guard clause already exists in ${params.file}#${params.symbol}`,
      };
    }
    const editRes = executeSurgicalEdit({
      rootDir,
      file: params.file,
      startLine: insertAfter + 1,
      endLine: insertAfter + 1,
      newCode: `${lines[insertAfter]}\n${guardLine}`,
    });
    if (editRes.status !== "COMMITTED") {
      return {
        ok: false, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
        status: editRes.status ?? "REJECTED", addedLines: 0, removedLines: 0,
        message: editRes.text, diagnostics: editRes.diagnostics,
      };
    }
    return {
      ok: true, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
      status: "COMMITTED", addedLines: 1, removedLines: 0,
      message: `Injected Python guard '${guardLine.trim()}' in ${params.file}#${params.symbol}`,
    };
  }

  // Go / Rust brace-body guard insertion
  let braceLine = defLineIdx;
  while (braceLine < lines.length - 1 && !lines[braceLine]!.includes("{")) braceLine += 1;
  if (!lines[braceLine]?.includes("{")) {
    return {
      ok: false, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
      status: "NOT_BLOCK_BODY", addedLines: 0, removedLines: 0,
      message: `'${params.symbol}' does not have a '{' block body in ${params.file}`,
    };
  }
  const guardStmt =
    family === "go"
      ? `if ${params.condition} { return ${params.returnExpr} }`
      : family === "swift"
        ? `if ${params.condition} { return ${params.returnExpr} }`
        : family === "kotlin"
          ? `if (${params.condition}) return ${params.returnExpr}`
          : family === "rust"
            ? `if ${params.condition} { return ${params.returnExpr}; }`
            : `if (${params.condition}) { return ${params.returnExpr}; }`;
  if (src.includes(guardStmt)) {
    return {
      ok: true, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
      status: "NOOP", addedLines: 0, removedLines: 0,
      message: `Guard clause already exists in ${params.file}#${params.symbol}`,
    };
  }
  const indent = ((lines[braceLine] ?? "").match(/^[ \t]*/)?.[0] ?? "") + (family === "go" ? "\t" : "    ");
  const editRes = executeSurgicalEdit({
    rootDir,
    file: params.file,
    startLine: braceLine + 1,
    endLine: braceLine + 1,
    newCode: `${lines[braceLine]}\n${indent}${guardStmt}`,
  });
  if (editRes.status !== "COMMITTED") {
    return {
      ok: false, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
      status: editRes.status ?? "REJECTED", addedLines: 0, removedLines: 0,
      message: editRes.text, diagnostics: editRes.diagnostics,
    };
  }
  return {
    ok: true, op: "ADD_GUARD_CLAUSE", file: params.file, symbol: params.symbol,
    status: "COMMITTED", addedLines: 1, removedLines: 0,
    message: `Injected ${family} guard '${guardStmt}' in ${params.file}#${params.symbol}`,
  };
}

// ── Primitive 1: add_optional_param ────────────────────────────────────────────────

export function addOptionalParam(
  rootDir: string,
  params: {
    file: string;
    symbol: string;
    paramName: string;
    paramType: string;
    defaultValue?: string;
    bodyPatch?: { anchor: string; replaceWith: string };
  }
): PrimitiveResult {
  const abs = join(rootDir, params.file);
  if (!existsSync(abs)) {
    return {
      ok: false,
      op: "ADD_OPT_PARAM",
      file: params.file,
      symbol: params.symbol,
      status: "NOT_FOUND",
      addedLines: 0,
      removedLines: 0,
      message: `File not found: ${params.file}`,
    };
  }
  const family = sourceLanguageFamily(params.file);
  if (isNonJsV5Family(family)) {
    return applyNonJsAddOptionalParam(rootDir, family, params);
  }
  const src = readFileSync(abs, "utf8");
  let ast: any;
  try {
    ast = parseTs(src, params.file);
  } catch (err) {
    return {
      ok: false,
      op: "ADD_OPT_PARAM",
      file: params.file,
      symbol: params.symbol,
      status: "PARSE_ERROR",
      addedLines: 0,
      removedLines: 0,
      message: `Syntax error parsing ${params.file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const target = findCallableByName(ast, params.symbol);
  if (!target) {
    return {
      ok: false,
      op: "ADD_OPT_PARAM",
      file: params.file,
      symbol: params.symbol,
      status: "SYMBOL_NOT_FOUND",
      addedLines: 0,
      removedLines: 0,
      message: `Function/method '${params.symbol}' not found in ${params.file}`,
    };
  }

  // Idempotency: if paramName already exists in parameter list, skip param insertion
  const paramExists = target.params.some(
    (p: any) =>
      p.name === params.paramName ||
      p.left?.name === params.paramName ||
      p.argument?.name === params.paramName
  );

  let updated = src;
  const paramSpec =
    params.defaultValue !== undefined
      ? `${params.paramName}: ${params.paramType} = ${params.defaultValue}`
      : `${params.paramName}?: ${params.paramType}`;

  if (!paramExists) {
    // Guard against RestElement (...rest) — appending after rest is a SyntaxError in JS/TS
    if (target.params.some((p: any) => p.type === "RestElement")) {
      return {
        ok: false,
        op: "ADD_OPT_PARAM",
        file: params.file,
        symbol: params.symbol,
        status: "REST_PARAM_UNSUPPORTED",
        addedLines: 0,
        removedLines: 0,
        message: `Cannot append optional parameter to '${params.symbol}' in ${params.file}: function uses a rest parameter (...rest). Use PATCH instead.`,
      };
    }
    // Use target.node.start (not declStart) so TS type annotations like `const fn: (...) => ... = (...) =>` are skipped
    const searchStart =
      typeof target.node?.start === "number" && target.node.start >= target.declStart && target.node.start < target.bodyStart
        ? target.node.start
        : target.declStart;
    const openIdx = findOpenParenOffset(src, searchStart, target.bodyStart);
    const closeIdx = openIdx >= 0 ? findClosingParenOffset(src, openIdx + 1, target.bodyStart) : -1;
    if (openIdx < 0 || closeIdx < 0) {
      return {
        ok: false,
        op: "ADD_OPT_PARAM",
        file: params.file,
        symbol: params.symbol,
        status: "PARSE_ERROR",
        addedLines: 0,
        removedLines: 0,
        message: `Could not locate parameter list for '${params.symbol}'`,
      };
    }
    const existingList = src.slice(openIdx + 1, closeIdx).trim();
    const insertion =
      existingList.length === 0
        ? paramSpec
        : existingList.endsWith(",")
          ? ` ${paramSpec}`
          : `, ${paramSpec}`;
    updated = src.slice(0, closeIdx) + insertion + src.slice(closeIdx);
  }

  if (params.bodyPatch) {
    if (!updated.includes(params.bodyPatch.anchor)) {
      return {
        ok: false,
        op: "ADD_OPT_PARAM",
        file: params.file,
        symbol: params.symbol,
        status: "ANCHOR_NOT_FOUND",
        addedLines: 0,
        removedLines: 0,
        message: `bodyPatch anchor not found in ${params.file}`,
      };
    }
    updated = updated.replace(params.bodyPatch.anchor, params.bodyPatch.replaceWith);
  }

  if (updated === src) {
    return {
      ok: true,
      op: "ADD_OPT_PARAM",
      file: params.file,
      symbol: params.symbol,
      status: "NOOP",
      addedLines: 0,
      removedLines: 0,
      message: `Parameter '${params.paramName}' already present on '${params.symbol}'`,
    };
  }

  // Validate resulting syntax before committing via executeSurgicalEdit
  try {
    parseTs(updated, params.file);
  } catch (err) {
    return {
      ok: false,
      op: "ADD_OPT_PARAM",
      file: params.file,
      symbol: params.symbol,
      status: "PARSE_ERROR",
      addedLines: 0,
      removedLines: 0,
      message: `Resulting syntax error in ${params.file}#${params.symbol}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const srcLines = src.split(/\r?\n/);
  const updatedLines = updated.split(/\r?\n/);
  const newCodeSlice = (() => {
    const uAst = parseTs(updated, params.file);
    const uTarget = findCallableByName(uAst, params.symbol);
    if (!uTarget) return updated;
    return updated.slice(uTarget.declStart, uTarget.declEnd);
  })();

  const editRes = executeSurgicalEdit({
    rootDir,
    file: params.file,
    symbol: params.symbol,
    newCode: newCodeSlice,
  });

  if (editRes.status !== "COMMITTED") {
    return {
      ok: false,
      op: "ADD_OPT_PARAM",
      file: params.file,
      symbol: params.symbol,
      status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
      addedLines: 0,
      removedLines: 0,
      message: editRes.text,
      diagnostics: editRes.diagnostics,
    };
  }

  const diff = countDiffLines(srcLines.join("\n"), updatedLines.join("\n"));
  return {
    ok: true,
    op: "ADD_OPT_PARAM",
    file: params.file,
    symbol: params.symbol,
    status: "COMMITTED",
    addedLines: diff.added,
    removedLines: diff.removed,
    message: `Added optional param '${paramSpec}' to ${params.file}#${params.symbol}`,
  };
}

// ── Primitive 2: forward_barrel_export ─────────────────────────────────────────────

export function forwardBarrelExport(
  rootDir: string,
  params: {
    file: string;
    fromModule: string;
    symbol: string;
    isType?: boolean;
  }
): PrimitiveResult {
  const abs = join(rootDir, params.file);
  if (!existsSync(abs)) {
    return {
      ok: false,
      op: "FORWARD_EXPORT",
      file: params.file,
      symbol: params.symbol,
      status: "NOT_FOUND",
      addedLines: 0,
      removedLines: 0,
      message: `Barrel file not found: ${params.file}`,
    };
  }
  const src = readFileSync(abs, "utf8");
  const lines = src.split(/\r?\n/);
  const escapedMod = params.fromModule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^export\\s+(type\\s+)?\\{([^}]*)\\}\\s+from\\s+(['"])${escapedMod}\\3;?\\s*$`);

  let replaced = false;
  let updated = src;
  let startLine = lines.length;
  let endLine = lines.length;
  let newCode = "";

  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i]!.match(re);
    if (!m) continue;
    const lineIsType = Boolean(m[1]);
    if (lineIsType !== Boolean(params.isType)) continue;
    const existing = m[2]!
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (existing.includes(params.symbol)) {
      return {
        ok: true,
        op: "FORWARD_EXPORT",
        file: params.file,
        symbol: params.symbol,
        status: "NOOP",
        addedLines: 0,
        removedLines: 0,
        message: `Symbol '${params.symbol}' is already re-exported from '${params.fromModule}'`,
      };
    }
    const q = m[3]!;
    const merged = [...existing, params.symbol].join(", ");
    newCode = `export ${params.isType ? "type " : ""}{ ${merged} } from ${q}${params.fromModule}${q};`;
    startLine = i + 1;
    endLine = i + 1;
    const nextLines = [...lines];
    nextLines[i] = newCode;
    updated = nextLines.join("\n");
    replaced = true;
    break;
  }

  if (!replaced) {
    const exportLine = `export ${params.isType ? "type " : ""}{ ${params.symbol} } from "${params.fromModule}";`;
    newCode = exportLine;
    startLine = lines.length;
    endLine = lines.length;
    const lastLine = lines[lines.length - 1] ?? "";
    const replacement = lastLine.length > 0 ? `${lastLine}\n${exportLine}` : exportLine;
    const editRes = executeSurgicalEdit({
      rootDir,
      file: params.file,
      startLine,
      endLine,
      newCode: replacement,
    });
    if (editRes.status !== "COMMITTED") {
      return {
        ok: false,
        op: "FORWARD_EXPORT",
        file: params.file,
        symbol: params.symbol,
        status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
        addedLines: 0,
        removedLines: 0,
        message: editRes.text,
        diagnostics: editRes.diagnostics,
      };
    }
    return {
      ok: true,
      op: "FORWARD_EXPORT",
      file: params.file,
      symbol: params.symbol,
      status: "COMMITTED",
      addedLines: 1,
      removedLines: 0,
      message: `Appended export '${params.symbol}' from '${params.fromModule}' in ${params.file}`,
    };
  }

  const editRes = executeSurgicalEdit({
    rootDir,
    file: params.file,
    startLine,
    endLine,
    newCode,
  });
  if (editRes.status !== "COMMITTED") {
    return {
      ok: false,
      op: "FORWARD_EXPORT",
      file: params.file,
      symbol: params.symbol,
      status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
      addedLines: 0,
      removedLines: 0,
      message: editRes.text,
      diagnostics: editRes.diagnostics,
    };
  }
  const diff = countDiffLines(src, updated);
  return {
    ok: true,
    op: "FORWARD_EXPORT",
    file: params.file,
    symbol: params.symbol,
    status: "COMMITTED",
    addedLines: diff.added,
    removedLines: diff.removed,
    message: `Merged '${params.symbol}' into re-export from '${params.fromModule}' in ${params.file}`,
  };
}

// ── Primitive 3: rename_symbol ─────────────────────────────────────────────────────

export function renameSymbolPrimitive(
  rootDir: string,
  params: { file: string; symbol: string; renameTo: string }
): PrimitiveResult {
  const editRes = executeSurgicalEdit({
    rootDir,
    file: params.file,
    symbol: params.symbol,
    renameTo: params.renameTo,
  });
  return {
    ok: editRes.status === "COMMITTED",
    op: "RENAME_SYMBOL",
    file: params.file,
    symbol: params.symbol,
    status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
    addedLines: editRes.touchedFiles.length,
    removedLines: editRes.touchedFiles.length,
    message: editRes.text,
    diagnostics: editRes.diagnostics,
  };
}

// ── Primitive 4: add_guard_clause ──────────────────────────────────────────────────

export function addGuardClause(
  rootDir: string,
  params: { file: string; symbol: string; condition: string; returnExpr: string }
): PrimitiveResult {
  const abs = join(rootDir, params.file);
  if (!existsSync(abs)) {
    return {
      ok: false,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: "NOT_FOUND",
      addedLines: 0,
      removedLines: 0,
      message: `File not found: ${params.file}`,
    };
  }
  const family = sourceLanguageFamily(params.file);
  if (isNonJsV5Family(family)) {
    return applyNonJsAddGuardClause(rootDir, family, params);
  }
  const src = readFileSync(abs, "utf8");
  let ast: any;
  try {
    ast = parseTs(src, params.file);
  } catch (err) {
    return {
      ok: false,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: "PARSE_ERROR",
      addedLines: 0,
      removedLines: 0,
      message: `Syntax error parsing ${params.file}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const target = findCallableByName(ast, params.symbol);
  if (!target) {
    return {
      ok: false,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: "SYMBOL_NOT_FOUND",
      addedLines: 0,
      removedLines: 0,
      message: `Function/method '${params.symbol}' not found in ${params.file}`,
    };
  }

  const bodyText = src.slice(target.bodyStart, target.bodyEnd);
  const guardStmt = `if (${params.condition}) return ${params.returnExpr};`;
  if (bodyText.includes(guardStmt)) {
    return {
      ok: true,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: "NOOP",
      addedLines: 0,
      removedLines: 0,
      message: `Guard clause already exists in ${params.file}#${params.symbol}`,
    };
  }

  const openBrace = target.bodyStart;
  if (src[openBrace] !== "{") {
    return {
      ok: false,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: "NOT_BLOCK_BODY",
      addedLines: 0,
      removedLines: 0,
      message: `'${params.symbol}' does not have a block body`,
    };
  }

  const updated = src.slice(0, openBrace + 1) + `\n  ${guardStmt}` + src.slice(openBrace + 1);
  let uAst: any;
  try {
    uAst = parseTs(updated, params.file);
  } catch (err) {
    return {
      ok: false,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: "PARSE_ERROR",
      addedLines: 0,
      removedLines: 0,
      message: `Invalid guard syntax in ${params.file}#${params.symbol}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const uTarget = findCallableByName(uAst, params.symbol);
  const newCode = uTarget ? updated.slice(uTarget.declStart, uTarget.declEnd) : updated;

  const editRes = executeSurgicalEdit({
    rootDir,
    file: params.file,
    symbol: params.symbol,
    newCode,
  });

  if (editRes.status !== "COMMITTED") {
    return {
      ok: false,
      op: "ADD_GUARD_CLAUSE",
      file: params.file,
      symbol: params.symbol,
      status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
      addedLines: 0,
      removedLines: 0,
      message: editRes.text,
      diagnostics: editRes.diagnostics,
    };
  }
  return {
    ok: true,
    op: "ADD_GUARD_CLAUSE",
    file: params.file,
    symbol: params.symbol,
    status: "COMMITTED",
    addedLines: 1,
    removedLines: 0,
    message: `Injected guard '${guardStmt}' at entry of ${params.file}#${params.symbol}`,
  };
}

function stripCommentsPreserveLines(lines: string[]): string[] {
  let inBlock = false;
  return lines.map((line) => {
    let out = "";
    let quote: string | null = null;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      const next = line[i + 1] ?? "";
      const prev = line[i - 1] ?? "";
      if (inBlock) {
        if (ch === "*" && next === "/") {
          inBlock = false;
          i += 1;
        }
        continue;
      }
      if (quote) {
        out += ch;
        if (ch === quote && prev !== "\\") quote = null;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === "`") {
        quote = ch;
        out += ch;
        continue;
      }
      if (ch === "/" && next === "/") {
        break; // line comment outside quotes
      }
      if (ch === "/" && next === "*") {
        inBlock = true;
        i += 1;
        continue;
      }
      out += ch;
    }
    return out.trim();
  });
}

function findUniqueNormalizedLineSpan(
  source: string,
  oldCode: string
): { startLine: number; endLine: number; baseIndent: string; oldIndent: string; eol: string } | null {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const srcLines = source.split(/\r?\n/);
  let oldLines = oldCode.split(/\r?\n/);
  while (oldLines.length > 0 && oldLines[0]!.trim() === "") oldLines = oldLines.slice(1);
  while (oldLines.length > 0 && oldLines[oldLines.length - 1]!.trim() === "") oldLines = oldLines.slice(0, -1);
  if (oldLines.length === 0 || oldLines.length > srcLines.length) return null;

  // Pass 1: exact trimmed line-by-line match (strict uniqueness)
  const normOld = oldLines.map((l) => l.trim());
  const normSrc = srcLines.map((l) => l.trim());
  const matches: number[] = [];

  for (let i = 0; i <= normSrc.length - normOld.length; i += 1) {
    let ok = true;
    for (let j = 0; j < normOld.length; j += 1) {
      if (normSrc[i + j] !== normOld[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      matches.push(i);
      if (matches.length > 1) return null; // Ambiguous — refuse to guess
    }
  }
  if (matches.length === 1) {
    const startIdx = matches[0]!;
    const baseIndent = (srcLines[startIdx] ?? "").match(/^[ \t]*/)?.[0] ?? "";
    const oldIndent = (oldLines[0] ?? "").match(/^[ \t]*/)?.[0] ?? "";
    return {
      startLine: startIdx + 1,
      endLine: startIdx + oldLines.length,
      baseIndent,
      oldIndent,
      eol,
    };
  }

  // Pass 2: fallback ignoring comments (//, /* */) and blank lines (for comment-stripped IR patches).
  // Still enforces strict uniqueness (matches.length === 1).
  const strippedOld = stripCommentsPreserveLines(oldLines).filter((l) => l.length > 0);
  if (strippedOld.length === 0) return null;
  const strippedSrcAll = stripCommentsPreserveLines(srcLines);
  const keptSrc: Array<{ origIdx: number; text: string }> = [];
  for (let i = 0; i < strippedSrcAll.length; i += 1) {
    const t = strippedSrcAll[i]!;
    if (t.length > 0) keptSrc.push({ origIdx: i, text: t });
  }
  if (strippedOld.length > keptSrc.length) return null;

  const cMatches: number[] = [];
  for (let i = 0; i <= keptSrc.length - strippedOld.length; i += 1) {
    let ok = true;
    for (let j = 0; j < strippedOld.length; j += 1) {
      if (keptSrc[i + j]!.text !== strippedOld[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      cMatches.push(i);
      if (cMatches.length > 1) return null; // Ambiguous — refuse to guess
    }
  }
  if (cMatches.length !== 1) return null;

  const mStart = cMatches[0]!;
  const origStart = keptSrc[mStart]!.origIdx;
  const origEnd = keptSrc[mStart + strippedOld.length - 1]!.origIdx;
  const baseIndent = (srcLines[origStart] ?? "").match(/^[ \t]*/)?.[0] ?? "";
  const oldIndent = (oldLines[0] ?? "").match(/^[ \t]*/)?.[0] ?? "";
  return {
    startLine: origStart + 1,
    endLine: origEnd + 1,
    baseIndent,
    oldIndent,
    eol,
  };
}

function reindentBlock(code: string, oldIndent: string, baseIndent: string, eol: string): string {
  if (oldIndent === baseIndent) return code.replace(/\r?\n/g, eol);
  return code
    .split(/\r?\n/)
    .map((line) => {
      if (line.trim() === "") return "";
      if (oldIndent && line.startsWith(oldIndent)) return baseIndent + line.slice(oldIndent.length);
      return line;
    })
    .join(eol);
}

// ── Unified Micro-Op Executor ──────────────────────────────────────────────────────

export function applyMicroOp(rootDir: string, op: MicroOp): PrimitiveResult {
  switch (op.op) {
    case "ADD_OPT_PARAM":
      return addOptionalParam(rootDir, op);
    case "FORWARD_EXPORT":
      return forwardBarrelExport(rootDir, op);
    case "RENAME_SYMBOL":
      return renameSymbolPrimitive(rootDir, op);
    case "ADD_GUARD_CLAUSE":
      return addGuardClause(rootDir, op);
    case "REPLACE_BODY": {
      const editRes = executeSurgicalEdit({
        rootDir,
        file: op.file,
        symbol: op.symbol,
        newCode: op.newCode,
      });
      return {
        ok: editRes.status === "COMMITTED",
        op: op.op,
        file: op.file,
        symbol: op.symbol,
        status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
        addedLines: op.newCode.split(/\r?\n/).length,
        removedLines: 0,
        message: editRes.text,
        diagnostics: editRes.diagnostics,
      };
    }
    case "INSERT_LINES": {
      const abs = join(rootDir, op.file);
      if (!existsSync(abs)) {
        return { ok: false, op: op.op, file: op.file, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `File not found: ${op.file}` };
      }
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      const ln = Math.max(1, Math.min(lines.length, op.afterLine));
      const existing = lines[ln - 1] ?? "";
      const editRes = executeSurgicalEdit({
        rootDir,
        file: op.file,
        startLine: ln,
        endLine: ln,
        newCode: `${existing}\n${op.code}`,
      });
      return {
        ok: editRes.status === "COMMITTED",
        op: op.op,
        file: op.file,
        status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
        addedLines: op.code.split(/\r?\n/).length,
        removedLines: 0,
        message: editRes.text,
        diagnostics: editRes.diagnostics,
      };
    }
    case "ADD_TEST_CASE": {
      if (/^[ \t]*(?:===(?:OLD|NEW)|<<<(?:END|PATCH|FILE|REPLACE|TEST|INSERT))[ \t]*$/m.test(op.code)) {
        return {
          ok: false,
          op: op.op,
          file: op.file,
          status: "DSL_MARKER_LEAK",
          addedLines: 0,
          removedLines: 0,
          message: `Refusing ADD_TEST_CASE in ${op.file}: leaked DSL marker (===OLD / ===NEW / <<<END) inside test code`,
        };
      }
      const abs = join(rootDir, op.file);
      if (!existsSync(abs)) {
        return { ok: false, op: op.op, file: op.file, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `Test file not found: ${op.file}` };
      }
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      let ln: number;
      if (op.afterLine) {
        ln = Math.max(1, Math.min(lines.length, op.afterLine));
      } else {
        // Smart auto-anchor: insert inside outer describe(...) block if present
        let lastNonEmpty = lines.length - 1;
        while (lastNonEmpty > 0 && lines[lastNonEmpty]!.trim() === "") lastNonEmpty -= 1;
        const closesDescribe = /^\s*\}\)\s*;?\s*$/.test(lines[lastNonEmpty] ?? "");
        ln = closesDescribe ? Math.max(1, lastNonEmpty) : lines.length;
      }
      const existing = lines[ln - 1] ?? "";
      const isNonJs = isNonJsV5Family(sourceLanguageFamily(op.file));
      const hasTestWrapper = /^\s*(?:test|it|describe)(?:\.(?:each|only|skip|todo|concurrent))?\s*(?:\(|`)/.test(op.code) ||
        /(?:^|[\s;])(?:test|it|describe)(?:\.(?:each|only|skip|todo|concurrent))?\s*(?:\(|`)/.test(op.code);
      const block = isNonJs || op.code.includes(op.testName) || hasTestWrapper
        ? op.code
        : `\ntest("${op.testName}", () => {\n${op.code}\n});`;
      const editRes = executeSurgicalEdit({
        rootDir,
        file: op.file,
        startLine: ln,
        endLine: ln,
        newCode: `${existing}\n${block}`,
      });
      return {
        ok: editRes.status === "COMMITTED",
        op: op.op,
        file: op.file,
        status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
        addedLines: block.split(/\r?\n/).length,
        removedLines: 0,
        message: editRes.text,
        diagnostics: editRes.diagnostics,
      };
    }
    case "PATCH": {
      if (/^[ \t]*(?:===(?:OLD|NEW)|<<<(?:END|PATCH|FILE|REPLACE|TEST|INSERT))[ \t]*$/m.test(op.newCode)) {
        return {
          ok: false,
          op: op.op,
          file: op.file,
          status: "DSL_MARKER_LEAK",
          addedLines: 0,
          removedLines: 0,
          message: `Refusing PATCH in ${op.file}: leaked DSL marker (===OLD / ===NEW / <<<END) inside newCode`,
        };
      }
      const abs = join(rootDir, op.file);
      const before = existsSync(abs) ? readFileSync(abs, "utf8") : "";
      if (existsSync(abs)) {
        const normBefore = before.replace(/\r\n/g, "\n");
        const normOld = op.oldCode.replace(/\r\n/g, "\n");
        if (normOld.length > 0) {
          const firstIdx = normBefore.indexOf(normOld);
          if (firstIdx >= 0 && normBefore.indexOf(normOld, firstIdx + 1) >= 0) {
            return {
              ok: false,
              op: op.op,
              file: op.file,
              status: "AMBIGUOUS_MATCH",
              addedLines: 0,
              removedLines: 0,
              message: `Ambiguous PATCH in ${op.file}: oldCode matches multiple locations; provide more surrounding context lines.`,
            };
          }
        }
      }
      let editRes = executeSurgicalEdit({
        rootDir,
        file: op.file,
        oldCode: op.oldCode,
        newCode: op.newCode,
      });
      if (editRes.status !== "COMMITTED" && existsSync(abs)) {
        const span = findUniqueNormalizedLineSpan(before, op.oldCode);
        if (span) {
          const adjusted = reindentBlock(op.newCode, span.oldIndent, span.baseIndent, span.eol);
          editRes = executeSurgicalEdit({
            rootDir,
            file: op.file,
            startLine: span.startLine,
            endLine: span.endLine,
            newCode: adjusted,
          });
        }
      }
      if (editRes.status !== "COMMITTED") {
        return {
          ok: false,
          op: op.op,
          file: op.file,
          status: editRes.status ?? (editRes.ok ? "COMMITTED" : "REJECTED"),
          addedLines: 0,
          removedLines: 0,
          message: editRes.text,
          diagnostics: editRes.diagnostics,
        };
      }
      const after = existsSync(abs) ? readFileSync(abs, "utf8") : "";
      const diff = countDiffLines(before, after);
      return {
        ok: true,
        op: op.op,
        file: op.file,
        status: "COMMITTED",
        addedLines: diff.added,
        removedLines: diff.removed,
        message: editRes.text,
        diagnostics: editRes.diagnostics,
      };
    }
    case "WRITE_FILE": {
      const resolvedRoot = resolve(rootDir);
      const abs = resolve(resolvedRoot, op.file);
      const rel = relative(resolvedRoot, abs);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        return {
          ok: false,
          op: op.op,
          file: op.file,
          status: "PATH_TRAVERSAL",
          addedLines: 0,
          removedLines: 0,
          message: `Refusing to write outside rootDir: ${op.file}`,
        };
      }
      if (/\.(?:[cm]?[tj]sx?)$/i.test(op.file)) {
        try {
          parseTs(op.content, op.file);
        } catch (err) {
          return {
            ok: false,
            op: op.op,
            file: op.file,
            status: "SYNTAX_ERROR",
            addedLines: 0,
            removedLines: 0,
            message: `Syntax error in ${op.file}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      const existed = existsSync(abs);
      const before = existed ? readFileSync(abs, "utf8") : "";
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, op.content, "utf8");
      const diff = existed
        ? countDiffLines(before, op.content)
        : { added: op.content.split(/\r?\n/).length, removed: 0 };
      return {
        ok: true,
        op: op.op,
        file: op.file,
        status: "COMMITTED",
        addedLines: diff.added,
        removedLines: diff.removed,
        message: `${existed ? "Updated" : "Created"} ${op.file}`,
      };
    }
  }
}

export interface InMemoryOpOutcome {
  ok: boolean;
  newContent?: string;
  isNewFile?: boolean;
  result: PrimitiveResult;
}

/**
 * Lightweight syntax-only validator for batch commit pre-flight.
 * Uses pure Babel parse on JS/TS (skipping symbol/callsite/type regex extraction)
 * and falls back to `analyzeSourceFile(...).syntaxErrors` on other languages.
 */
export function checkSyntaxOnly(
  relPath: string,
  content: string
): { line: number; message: string } | null {
  if (/\.(?:[cm]?[tj]sx?)$/i.test(relPath)) {
    const oxcErr = oxcCheckSyntaxOnly(relPath, content);
    if (oxcErr !== undefined) return oxcErr;
    try {
      parseTs(content, relPath);
      return null;
    } catch (err) {
      const e = err as { loc?: { line?: number }; message?: string };
      return { line: e.loc?.line ?? 1, message: e.message ?? String(err) };
    }
  }
  const tsErr = checkTreeSitterSyntaxOnly(relPath, content);
  if (tsErr !== undefined) return tsErr;
  const ast = analyzeSourceFile(relPath, content);
  return ast.syntaxErrors[0] ?? null;
}

/**
 * Pure in-memory single micro-op transformer for zero-I/O batch composition.
 * Supports ADD_GUARD_CLAUSE, ADD_OPT_PARAM, FORWARD_EXPORT, ADD_TEST_CASE, PATCH, WRITE_FILE.
 * Returns `status: "UNSUPPORTED_IN_MEMORY"` for ops requiring cross-repo index mutations (RENAME_SYMBOL).
 */
export function applyMicroOpInMemory(
  rootDir: string,
  op: MicroOp,
  currentContent: string | undefined
): InMemoryOpOutcome {
  const insertAfterLineEol = (src: string, line1Based: number, insertion: string): string => {
    const eol = src.includes("\r\n") ? "\r\n" : "\n";
    const lines = src.split(/\r?\n/);
    const idx = Math.max(0, Math.min(lines.length - 1, line1Based - 1));
    lines[idx] = `${lines[idx]}${eol}${insertion.replace(/\r?\n/g, eol)}`;
    return lines.join(eol);
  };

  switch (op.op) {
    case "WRITE_FILE": {
      const resolvedRoot = resolve(rootDir);
      const abs = resolve(resolvedRoot, op.file);
      const rel = relative(resolvedRoot, abs);
      if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
        return {
          ok: false,
          result: {
            ok: false,
            op: op.op,
            file: op.file,
            status: "PATH_TRAVERSAL",
            addedLines: 0,
            removedLines: 0,
            message: `Refusing to write outside rootDir: ${op.file}`,
          },
        };
      }
      if (/\.(?:[cm]?[tj]sx?)$/i.test(op.file)) {
        try {
          parseTs(op.content, op.file);
        } catch (err) {
          return {
            ok: false,
            result: {
              ok: false,
              op: op.op,
              file: op.file,
              status: "SYNTAX_ERROR",
              addedLines: 0,
              removedLines: 0,
              message: `Syntax error in ${op.file}: ${err instanceof Error ? err.message : String(err)}`,
            },
          };
        }
      }
      const existed = currentContent !== undefined;
      const diff = existed
        ? countDiffLines(currentContent, op.content)
        : { added: op.content.split(/\r?\n/).length, removed: 0 };
      return {
        ok: true,
        newContent: op.content,
        isNewFile: !existed,
        result: {
          ok: true,
          op: op.op,
          file: op.file,
          status: "COMMITTED",
          addedLines: diff.added,
          removedLines: diff.removed,
          message: `${existed ? "Updated" : "Created"} ${op.file}`,
        },
      };
    }
    case "ADD_GUARD_CLAUSE": {
      if (currentContent === undefined) {
        return {
          ok: false,
          result: {
            ok: false, op: op.op, file: op.file, symbol: op.symbol,
            status: "NOT_FOUND", addedLines: 0, removedLines: 0,
            message: `File not found: ${op.file}`,
          },
        };
      }
      const src = currentContent;
      const family = sourceLanguageFamily(op.file);
      if (isNonJsV5Family(family)) {
        const lines = src.split(/\r?\n/);
        const analysis = analyzeSourceFile(op.file, src);
        const sym = analysis.symbols.find((s) => s.name === op.symbol && (s.kind === "function" || s.kind === "method"));
        let defLineIdx = sym ? sym.line - 1 : -1;
        if (defLineIdx < 0) {
          const esc = escapeRe(op.symbol);
          const re =
            family === "python"
              ? new RegExp(`^[ \\t]*(?:async\\s+)?def\\s+${esc}\\b`)
              : family === "go"
                ? new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${esc}\\b`)
                : new RegExp(`^[ \\t]*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${esc}\\b`);
          defLineIdx = lines.findIndex((l) => re.test(l));
        }
        if (defLineIdx < 0) {
          return {
            ok: false,
            result: {
              ok: false, op: op.op, file: op.file, symbol: op.symbol,
              status: "SYMBOL_NOT_FOUND", addedLines: 0, removedLines: 0,
              message: `Function '${op.symbol}' not found in ${op.file} (${family})`,
            },
          };
        }
        if (family === "python") {
          const defIndent = (lines[defLineIdx] ?? "").match(/^[ \t]*/)?.[0] ?? "";
          let headerEnd = defLineIdx;
          while (headerEnd < lines.length - 1 && !lines[headerEnd]!.trimEnd().endsWith(":")) headerEnd += 1;
          let insertAfter = headerEnd;
          let bodyIndent = `${defIndent}    `;
          let firstBody = headerEnd + 1;
          while (firstBody < lines.length && lines[firstBody]!.trim() === "") firstBody += 1;
          if (firstBody < lines.length) {
            const ind = lines[firstBody]!.match(/^[ \t]*/)?.[0] ?? "";
            if (ind.length > defIndent.length) bodyIndent = ind;
            const ft = lines[firstBody]!.trim();
            if (ft.startsWith('"""') || ft.startsWith("'''")) {
              const q = ft.slice(0, 3);
              if (ft.length > 3 && ft.slice(3).includes(q)) insertAfter = firstBody;
              else {
                for (let j = firstBody + 1; j < lines.length; j += 1) {
                  if (lines[j]!.includes(q)) { insertAfter = j; break; }
                }
              }
            }
          }
          const guardLine = `${bodyIndent}if ${op.condition}: return ${op.returnExpr}`;
          if (src.includes(guardLine.trim())) {
            return {
              ok: true,
              newContent: src,
              result: {
                ok: true, op: op.op, file: op.file, symbol: op.symbol,
                status: "NOOP", addedLines: 0, removedLines: 0,
                message: `Guard clause already exists in ${op.file}#${op.symbol}`,
              },
            };
          }
          return {
            ok: true,
            newContent: insertAfterLineEol(src, insertAfter + 1, guardLine),
            result: {
              ok: true, op: op.op, file: op.file, symbol: op.symbol,
              status: "COMMITTED", addedLines: 1, removedLines: 0,
              message: `Injected Python guard '${guardLine.trim()}' in ${op.file}#${op.symbol}`,
            },
          };
        }
        let braceLine = defLineIdx;
        while (braceLine < lines.length - 1 && !lines[braceLine]!.includes("{")) braceLine += 1;
        if (!lines[braceLine]?.includes("{")) {
          return {
            ok: false,
            result: {
              ok: false, op: op.op, file: op.file, symbol: op.symbol,
              status: "NOT_BLOCK_BODY", addedLines: 0, removedLines: 0,
              message: `'${op.symbol}' does not have a '{' block body in ${op.file}`,
            },
          };
        }
        const guardStmt =
          family === "go" || family === "swift"
            ? `if ${op.condition} { return ${op.returnExpr} }`
            : family === "kotlin"
              ? `if (${op.condition}) return ${op.returnExpr}`
              : family === "rust"
                ? `if ${op.condition} { return ${op.returnExpr}; }`
                : `if (${op.condition}) { return ${op.returnExpr}; }`;
        if (src.includes(guardStmt)) {
          return {
            ok: true,
            newContent: src,
            result: {
              ok: true, op: op.op, file: op.file, symbol: op.symbol,
              status: "NOOP", addedLines: 0, removedLines: 0,
              message: `Guard clause already exists in ${op.file}#${op.symbol}`,
            },
          };
        }
        const indent = ((lines[braceLine] ?? "").match(/^[ \t]*/)?.[0] ?? "") + (family === "go" ? "\t" : "    ");
        return {
          ok: true,
          newContent: insertAfterLineEol(src, braceLine + 1, `${indent}${guardStmt}`),
          result: {
            ok: true, op: op.op, file: op.file, symbol: op.symbol,
            status: "COMMITTED", addedLines: 1, removedLines: 0,
            message: `Injected ${family} guard '${guardStmt}' in ${op.file}#${op.symbol}`,
          },
        };
      }
      // JS / TS path — native Rust oxc-parser first, Babel fallback
      let target: { declStart: number; declEnd: number; bodyStart: number; bodyEnd: number; nodeStart?: number; node?: any; params: any[] } | null = null;
      const oxcTarget = oxcFindCallableByName(op.file, src, op.symbol);
      if (oxcTarget !== undefined) {
        target = oxcTarget;
      } else {
        let ast: any;
        try {
          ast = parseTs(src, op.file);
        } catch (err) {
          return {
            ok: false,
            result: {
              ok: false, op: op.op, file: op.file, symbol: op.symbol,
              status: "PARSE_ERROR", addedLines: 0, removedLines: 0,
              message: `Syntax error parsing ${op.file}: ${err instanceof Error ? err.message : String(err)}`,
            },
          };
        }
        target = findCallableByName(ast, op.symbol);
      }
      if (!target) {
        return {
          ok: false,
          result: {
            ok: false, op: op.op, file: op.file, symbol: op.symbol,
            status: "SYMBOL_NOT_FOUND", addedLines: 0, removedLines: 0,
            message: `Function/method '${op.symbol}' not found in ${op.file}`,
          },
        };
      }
      const bodyText = src.slice(target.bodyStart, target.bodyEnd);
      const guardStmt = `if (${op.condition}) return ${op.returnExpr};`;
      if (bodyText.includes(guardStmt)) {
        return {
          ok: true,
          newContent: src,
          result: {
            ok: true, op: op.op, file: op.file, symbol: op.symbol,
            status: "NOOP", addedLines: 0, removedLines: 0,
            message: `Guard clause already exists in ${op.file}#${op.symbol}`,
          },
        };
      }
      const openBrace = target.bodyStart;
      if (src[openBrace] !== "{") {
        return {
          ok: false,
          result: {
            ok: false, op: op.op, file: op.file, symbol: op.symbol,
            status: "NOT_BLOCK_BODY", addedLines: 0, removedLines: 0,
            message: `'${op.symbol}' does not have a block body`,
          },
        };
      }
      const eol = src.includes("\r\n") ? "\r\n" : "\n";
      const updated = src.slice(0, openBrace + 1) + `${eol}  ${guardStmt}` + src.slice(openBrace + 1);
      return {
        ok: true,
        newContent: updated,
        result: {
          ok: true, op: op.op, file: op.file, symbol: op.symbol,
          status: "COMMITTED", addedLines: 1, removedLines: 0,
          message: `Injected guard '${guardStmt}' at entry of ${op.file}#${op.symbol}`,
        },
      };
    }
    case "ADD_OPT_PARAM": {
      if (currentContent === undefined) {
        return {
          ok: false,
          result: {
            ok: false, op: op.op, file: op.file, symbol: op.symbol,
            status: "NOT_FOUND", addedLines: 0, removedLines: 0,
            message: `File not found: ${op.file}`,
          },
        };
      }
      const src = currentContent;
      const family = sourceLanguageFamily(op.file);
      if (isNonJsV5Family(family)) {
        const esc = escapeRe(op.symbol);
        const analysis = analyzeSourceFile(op.file, src);
        const sym = analysis.symbols.find((s) => s.name === op.symbol && (s.kind === "function" || s.kind === "method"));
        let openIdx = -1;
        if (sym) {
          const lines = src.split(/\r?\n/);
          let charOffset = 0;
          for (let i = 0; i < sym.line - 1; i++) charOffset += (lines[i]?.length ?? 0) + 1;
          const headerIdx = src.indexOf(lines[sym.line - 1] ?? "", Math.max(0, charOffset - 2));
          const searchFrom = headerIdx >= 0 ? headerIdx : Math.max(0, charOffset);
          const parenPos = src.indexOf("(", searchFrom);
          const bracePos = src.indexOf("{", searchFrom);
          if (parenPos >= 0 && (bracePos < 0 || parenPos < bracePos || family === "python")) openIdx = parenPos;
        }
        if (openIdx < 0) {
          const re =
            family === "python"
              ? new RegExp(`^([ \\t]*)(?:async\\s+)?def\\s+${esc}\\s*\\(`, "m")
              : family === "go"
                ? new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${esc}\\s*\\(`, "m")
                : family === "rust"
                  ? new RegExp(`^[ \\t]*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?fn\\s+${esc}(?:<[^>]*>)?\\s*\\(`, "m")
                  : family === "kotlin"
                    ? new RegExp(`^[ \\t]*(?:[a-z]+\\s+)*fun\\s+(?:<[^>]+>\\s*)?(?:[\\w.<>?]+\\.)?${esc}\\s*\\(`, "m")
                    : family === "swift"
                      ? new RegExp(`^[ \\t]*(?:[a-z]+\\s+)*func\\s+${esc}(?:<[^>]+>)?\\s*\\(`, "m")
                      : new RegExp(`\\b${esc}\\s*\\(`, "m");
          const m = re.exec(src);
          if (!m) {
            return {
              ok: false,
              result: {
                ok: false, op: op.op, file: op.file, symbol: op.symbol,
                status: "SYMBOL_NOT_FOUND", addedLines: 0, removedLines: 0,
                message: `Function '${op.symbol}' not found in ${op.file} (${family})`,
              },
            };
          }
          openIdx = m.index + m[0].length - 1;
        }
        const closeIdx = findClosingParenOffset(src, openIdx + 1, src.length);
        if (closeIdx < 0) {
          return {
            ok: false,
            result: {
              ok: false, op: op.op, file: op.file, symbol: op.symbol,
              status: "PARSE_ERROR", addedLines: 0, removedLines: 0,
              message: `Unbalanced parameter list for '${op.symbol}' in ${op.file}`,
            },
          };
        }
        const existingRaw = src.slice(openIdx + 1, closeIdx);
        const existingTrim = existingRaw.trim();
        if (new RegExp(`\\b${escapeRe(op.paramName)}\\b`).test(existingTrim)) {
          return {
            ok: true,
            newContent: src,
            result: {
              ok: true, op: op.op, file: op.file, symbol: op.symbol,
              status: "NOOP", addedLines: 0, removedLines: 0,
              message: `Parameter '${op.paramName}' already present on '${op.symbol}'`,
            },
          };
        }
        let paramSpec: string;
        if (family === "python") {
          const defVal = op.defaultValue !== undefined ? op.defaultValue : "None";
          const pyType = op.defaultValue !== undefined || /\bNone\b/.test(op.paramType) ? op.paramType : `${op.paramType} | None`;
          paramSpec = `${op.paramName}: ${pyType} = ${defVal}`;
          if (/(?:,\s*)?\*{1,2}[A-Za-z_]\w*/.test(existingRaw)) {
            return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot safely append optional param to '${op.symbol}': uses *args/**kwargs` } };
          }
        } else if (family === "go") {
          if (existingTrim.includes("...")) return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot append param to '${op.symbol}': uses variadic ... parameter` } };
          paramSpec = `${op.paramName} ${op.paramType}`;
        } else if (family === "rust") {
          paramSpec = `${op.paramName}: ${op.paramType}`;
        } else if (family === "kotlin" || family === "swift") {
          if (/\bvararg\b/.test(existingTrim) || (family === "swift" && existingTrim.includes("..."))) return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot append param to '${op.symbol}': uses variadic parameter` } };
          paramSpec = op.defaultValue !== undefined ? `${op.paramName}: ${op.paramType} = ${op.defaultValue}` : `${op.paramName}: ${op.paramType}`;
        } else if (family === "csharp") {
          if (/\bparams\b/.test(existingTrim)) return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot append param to '${op.symbol}': uses params array` } };
          paramSpec = op.defaultValue !== undefined ? `${op.paramType} ${op.paramName} = ${op.defaultValue}` : `${op.paramType} ${op.paramName}`;
        } else if (family === "java") {
          if (existingTrim.includes("...")) return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot append param to '${op.symbol}': uses varargs ...` } };
          paramSpec = `${op.paramType} ${op.paramName}`;
        } else if (family === "c") {
          if (existingTrim.includes("...")) return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot append param to '${op.symbol}': uses variadic ...` } };
          const isCpp = /\.(?:cc|cpp|hpp|cxx|hxx)$/i.test(op.file);
          paramSpec = isCpp && op.defaultValue !== undefined ? `${op.paramType} ${op.paramName} = ${op.defaultValue}` : `${op.paramType} ${op.paramName}`;
        } else {
          return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "UNSUPPORTED_LANGUAGE", addedLines: 0, removedLines: 0, message: `ADD_OPT_PARAM is not supported directly on ${family}; use PATCH instead` } };
        }
        const insertion = existingTrim.length === 0 ? paramSpec : existingTrim.endsWith(",") ? ` ${paramSpec}` : `, ${paramSpec}`;
        const updated = src.slice(0, closeIdx) + insertion + src.slice(closeIdx);
        const diff = countDiffLines(src, updated);
        return {
          ok: true,
          newContent: updated,
          result: {
            ok: true, op: op.op, file: op.file, symbol: op.symbol,
            status: "COMMITTED", addedLines: diff.added, removedLines: diff.removed,
            message: `Added optional param '${paramSpec}' to ${op.file}#${op.symbol} (${family})`,
          },
        };
      }
      // JS / TS — native Rust oxc-parser first, Babel fallback
      let target: { declStart: number; declEnd: number; bodyStart: number; bodyEnd: number; nodeStart?: number; node?: any; params: any[] } | null = null;
      const oxcTarget = oxcFindCallableByName(op.file, src, op.symbol);
      if (oxcTarget !== undefined) {
        target = oxcTarget;
      } else {
        let ast: any;
        try { ast = parseTs(src, op.file); } catch (err) {
          return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "PARSE_ERROR", addedLines: 0, removedLines: 0, message: `Syntax error parsing ${op.file}: ${err instanceof Error ? err.message : String(err)}` } };
        }
        target = findCallableByName(ast, op.symbol);
      }
      if (!target) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "SYMBOL_NOT_FOUND", addedLines: 0, removedLines: 0, message: `Function/method '${op.symbol}' not found in ${op.file}` } };
      }
      const paramExists = target.params.some((p: any) => p.name === op.paramName || p.left?.name === op.paramName || p.argument?.name === op.paramName);
      let updated = src;
      const paramSpec = op.defaultValue !== undefined ? `${op.paramName}: ${op.paramType} = ${op.defaultValue}` : `${op.paramName}?: ${op.paramType}`;
      if (!paramExists) {
        if (target.params.some((p: any) => p.type === "RestElement")) {
          return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "REST_PARAM_UNSUPPORTED", addedLines: 0, removedLines: 0, message: `Cannot append optional parameter to '${op.symbol}' in ${op.file}: function uses a rest parameter (...rest). Use PATCH instead.` } };
        }
        const rawNodeStart = target.nodeStart ?? target.node?.start;
        const searchStart = typeof rawNodeStart === "number" && rawNodeStart >= target.declStart && rawNodeStart < target.bodyStart ? rawNodeStart : target.declStart;
        const openIdx = findOpenParenOffset(src, searchStart, target.bodyStart);
        const closeIdx = openIdx >= 0 ? findClosingParenOffset(src, openIdx + 1, target.bodyStart) : -1;
        if (openIdx < 0 || closeIdx < 0) {
          return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "PARSE_ERROR", addedLines: 0, removedLines: 0, message: `Could not locate parameter list for '${op.symbol}'` } };
        }
        const existingList = src.slice(openIdx + 1, closeIdx).trim();
        const insertion = existingList.length === 0 ? paramSpec : existingList.endsWith(",") ? ` ${paramSpec}` : `, ${paramSpec}`;
        updated = src.slice(0, closeIdx) + insertion + src.slice(closeIdx);
      }
      if (op.bodyPatch) {
        if (!updated.includes(op.bodyPatch.anchor)) {
          return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "ANCHOR_NOT_FOUND", addedLines: 0, removedLines: 0, message: `bodyPatch anchor not found in ${op.file}` } };
        }
        updated = updated.replace(op.bodyPatch.anchor, op.bodyPatch.replaceWith);
      }
      if (updated === src) {
        return { ok: true, newContent: src, result: { ok: true, op: op.op, file: op.file, symbol: op.symbol, status: "NOOP", addedLines: 0, removedLines: 0, message: `Parameter '${op.paramName}' already present on '${op.symbol}'` } };
      }
      const diff = countDiffLines(src, updated);
      return {
        ok: true,
        newContent: updated,
        result: { ok: true, op: op.op, file: op.file, symbol: op.symbol, status: "COMMITTED", addedLines: diff.added, removedLines: diff.removed, message: `Added optional param '${paramSpec}' to ${op.file}#${op.symbol}` },
      };
    }
    case "FORWARD_EXPORT": {
      if (currentContent === undefined) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, symbol: op.symbol, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `Barrel file not found: ${op.file}` } };
      }
      const eol = currentContent.includes("\r\n") ? "\r\n" : "\n";
      const lines = currentContent.split(/\r?\n/);
      const escapedMod = op.fromModule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(`^export\\s+(type\\s+)?\\{([^}]*)\\}\\s+from\\s+(['"])${escapedMod}\\3;?\\s*$`);
      for (let i = 0; i < lines.length; i += 1) {
        const m = lines[i]!.match(re);
        if (!m) continue;
        if (Boolean(m[1]) !== Boolean(op.isType)) continue;
        const existing = m[2]!.split(",").map((s) => s.trim()).filter(Boolean);
        if (existing.includes(op.symbol)) {
          return { ok: true, newContent: currentContent, result: { ok: true, op: op.op, file: op.file, symbol: op.symbol, status: "NOOP", addedLines: 0, removedLines: 0, message: `Symbol '${op.symbol}' is already re-exported from '${op.fromModule}'` } };
        }
        const q = m[3]!;
        const nextLines = [...lines];
        nextLines[i] = `export ${op.isType ? "type " : ""}{ ${[...existing, op.symbol].join(", ")} } from ${q}${op.fromModule}${q};`;
        const updated = nextLines.join(eol);
        const diff = countDiffLines(currentContent, updated);
        return { ok: true, newContent: updated, result: { ok: true, op: op.op, file: op.file, symbol: op.symbol, status: "COMMITTED", addedLines: diff.added, removedLines: diff.removed, message: `Merged '${op.symbol}' into re-export from '${op.fromModule}' in ${op.file}` } };
      }
      const exportLine = `export ${op.isType ? "type " : ""}{ ${op.symbol} } from "${op.fromModule}";`;
      const lastLine = lines[lines.length - 1] ?? "";
      const updated = lastLine.length > 0 ? `${currentContent}${eol}${exportLine}` : `${currentContent}${exportLine}`;
      return { ok: true, newContent: updated, result: { ok: true, op: op.op, file: op.file, symbol: op.symbol, status: "COMMITTED", addedLines: 1, removedLines: 0, message: `Appended export '${op.symbol}' from '${op.fromModule}' in ${op.file}` } };
    }
    case "ADD_TEST_CASE": {
      if (/^[ \t]*(?:===(?:OLD|NEW)|<<<(?:END|PATCH|FILE|REPLACE|TEST|INSERT))[ \t]*$/m.test(op.code)) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, status: "DSL_MARKER_LEAK", addedLines: 0, removedLines: 0, message: `Refusing ADD_TEST_CASE in ${op.file}: leaked DSL marker (===OLD / ===NEW / <<<END) inside test code` } };
      }
      if (currentContent === undefined) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `Test file not found: ${op.file}` } };
      }
      const lines = currentContent.split(/\r?\n/);
      let ln: number;
      if (op.afterLine) ln = Math.max(1, Math.min(lines.length, op.afterLine));
      else {
        let lastNonEmpty = lines.length - 1;
        while (lastNonEmpty > 0 && lines[lastNonEmpty]!.trim() === "") lastNonEmpty -= 1;
        ln = /^\s*\}\)\s*;?\s*$/.test(lines[lastNonEmpty] ?? "") ? Math.max(1, lastNonEmpty) : lines.length;
      }
      const isNonJs = isNonJsV5Family(sourceLanguageFamily(op.file));
      const hasTestWrapper = /^\s*(?:test|it|describe)(?:\.(?:each|only|skip|todo|concurrent))?\s*(?:\(|`)/.test(op.code) || /(?:^|[\s;])(?:test|it|describe)(?:\.(?:each|only|skip|todo|concurrent))?\s*(?:\(|`)/.test(op.code);
      const block = isNonJs || op.code.includes(op.testName) || hasTestWrapper ? op.code : `\ntest("${op.testName}", () => {\n${op.code}\n});`;
      return {
        ok: true,
        newContent: insertAfterLineEol(currentContent, ln, block),
        result: { ok: true, op: op.op, file: op.file, status: "COMMITTED", addedLines: block.split(/\r?\n/).length, removedLines: 0, message: `Added test case in ${op.file}` },
      };
    }
    case "PATCH": {
      if (/^[ \t]*(?:===(?:OLD|NEW)|<<<(?:END|PATCH|FILE|REPLACE|TEST|INSERT))[ \t]*$/m.test(op.newCode)) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, status: "DSL_MARKER_LEAK", addedLines: 0, removedLines: 0, message: `Refusing PATCH in ${op.file}: leaked DSL marker (===OLD / ===NEW / <<<END) inside newCode` } };
      }
      if (currentContent === undefined) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `File not found: ${op.file}` } };
      }
      const eol = currentContent.includes("\r\n") ? "\r\n" : "\n";
      const normBefore = currentContent.replace(/\r\n/g, "\n");
      const normOld = op.oldCode.replace(/\r\n/g, "\n");
      if (normOld.length > 0) {
        const firstIdx = normBefore.indexOf(normOld);
        if (firstIdx >= 0) {
          if (normBefore.indexOf(normOld, firstIdx + 1) >= 0) {
            return { ok: false, result: { ok: false, op: op.op, file: op.file, status: "AMBIGUOUS_MATCH", addedLines: 0, removedLines: 0, message: `Ambiguous PATCH in ${op.file}: oldCode matches multiple locations; provide more surrounding context lines.` } };
          }
          const normNew = op.newCode.replace(/\r\n/g, "\n");
          const updated = (normBefore.slice(0, firstIdx) + normNew + normBefore.slice(firstIdx + normOld.length)).replace(/\n/g, eol);
          const diff = countDiffLines(currentContent, updated);
          return { ok: true, newContent: updated, result: { ok: true, op: op.op, file: op.file, status: "COMMITTED", addedLines: diff.added, removedLines: diff.removed, message: `Patched ${op.file}` } };
        }
      }
      const span = findUniqueNormalizedLineSpan(currentContent, op.oldCode);
      if (!span) {
        return { ok: false, result: { ok: false, op: op.op, file: op.file, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `PATCH oldCode not found uniquely in ${op.file}` } };
      }
      const lines = currentContent.split(/\r?\n/);
      const adjusted = reindentBlock(op.newCode, span.oldIndent, span.baseIndent, span.eol);
      const updated = [...lines.slice(0, span.startLine - 1), adjusted, ...lines.slice(span.endLine)].join(span.eol);
      const diff = countDiffLines(currentContent, updated);
      return { ok: true, newContent: updated, result: { ok: true, op: op.op, file: op.file, status: "COMMITTED", addedLines: diff.added, removedLines: diff.removed, message: `Patched ${op.file}` } };
    }
    default:
      return {
        ok: false,
        result: {
          ok: false, op: op.op, file: op.file,
          status: "UNSUPPORTED_IN_MEMORY", addedLines: 0, removedLines: 0,
          message: `Op ${op.op} requires direct execution`,
        },
      };
  }
}
