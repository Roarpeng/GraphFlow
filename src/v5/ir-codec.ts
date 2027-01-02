/**
 * GraphFlow v5.0 — Layer 2: Ultra-Compact Code IR & Micro-Instruction Op-Code Codec (`src/v5/ir-codec.ts`)
 *
 * Compresses target TS/JS source code into a dense IR using `@babel/parser` (stripping redundant
 * imports, comments, long JSDoc, blank lines, and collapsing non-target function bodies), then applies
 * the repository short-code dictionary (`@0`, `@1`, ...). Also defines & validates the 7 AST
 * micro-instruction op-codes executed by `src/v5/primitives.ts`.
 */

import { parse as babelParse } from "@babel/parser";
import { analyzeSourceFile, sourceLanguageFamily } from "../ast-engine.js";
import { oxcParseRaw } from "../oxc-engine.js";
import { encodeWithDict, type ShortCodeDict } from "./dictionary.js";

export interface IrEncodeOptions {
  /** Keep the full body of this symbol; collapse other top-level function bodies */
  focusSymbol?: string | undefined;
  /** Strip import statements from IR (default: true) */
  stripImports?: boolean;
  /** Apply dictionary short-code encoding (default: true) */
  useDict?: boolean;
  /** Max output characters (0 = unlimited) */
  maxChars?: number;
}

export interface IrEncodeResult {
  ir: string;
  rawBytes: number;
  irBytes: number;
  estRawTokens: number;
  estIrTokens: number;
  reductionPct: number;
  focusSymbol?: string | undefined;
}

// ── 7 AST Micro-Instruction Op-Codes ────────────────────────────────────────────────

export type MicroOp =
  | {
      op: "ADD_OPT_PARAM";
      file: string;
      symbol: string;
      paramName: string;
      paramType: string;
      defaultValue?: string;
      bodyPatch?: { anchor: string; replaceWith: string };
      fanoutFiles?: string[];
      fanoutGlob?: string;
    }
  | {
      op: "FORWARD_EXPORT";
      file: string;
      fromModule: string;
      symbol: string;
      isType?: boolean;
    }
  | {
      op: "RENAME_SYMBOL";
      file: string;
      symbol: string;
      renameTo: string;
      fanoutFiles?: string[];
      fanoutGlob?: string;
    }
  | {
      op: "ADD_GUARD_CLAUSE";
      file: string;
      symbol: string;
      condition: string;
      returnExpr: string;
      fanoutFiles?: string[];
      fanoutGlob?: string;
    }
  | {
      op: "REPLACE_BODY";
      file: string;
      symbol: string;
      newCode: string;
    }
  | {
      op: "INSERT_LINES";
      file: string;
      afterLine: number;
      code: string;
    }
  | {
      op: "ADD_TEST_CASE";
      file: string;
      testName: string;
      code: string;
      afterLine?: number;
    }
  | {
      op: "PATCH";
      file: string;
      oldCode: string;
      newCode: string;
      fanoutFiles?: string[];
      fanoutGlob?: string;
    }
  | {
      op: "WRITE_FILE";
      file: string;
      content: string;
    };

export const MICRO_OP_KINDS = [
  "ADD_OPT_PARAM",
  "FORWARD_EXPORT",
  "RENAME_SYMBOL",
  "ADD_GUARD_CLAUSE",
  "REPLACE_BODY",
  "INSERT_LINES",
  "ADD_TEST_CASE",
  "PATCH",
  "WRITE_FILE",
] as const;

const DSL_HEADER_RE = /^<<<(PATCH|FILE|REPLACE|TEST|INSERT)(?:[ \t]+(.*))?$/;

function parseDslAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const trimmed = raw.trim();
  const re = /([A-Za-z_][\w-]*)=("([^"]*)"|'([^']*)'|([^\s]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(trimmed)) !== null) {
    attrs[m[1]!] = m[3] ?? m[4] ?? m[5] ?? "";
  }
  // Support positional file path (e.g. `<<<FILE package.json`) when no key=val file attr given
  if (!attrs.file && !attrs.path && !attrs.target) {
    const firstToken = trimmed.split(/\s+/)[0];
    if (firstToken && !firstToken.includes("=") && !firstToken.startsWith("-")) {
      attrs.file = firstToken.replace(/^['"]|['"]$/g, "");
    }
  }
  return attrs;
}

/**
 * Parse GraphFlow's escape-free fenced DSL into MicroOp records.
 * Supports `<<<PATCH`, `<<<FILE`, `<<<REPLACE`, `<<<TEST`, `<<<INSERT` terminated by `<<<END`.
 * Embedded markdown fences (```ts), quotes, regexes, and backslashes pass through verbatim.
 */
export function parseDslOps(text: string): MicroOp[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const ops: MicroOp[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const header = line.trim().match(DSL_HEADER_RE);
    if (!header) {
      i += 1;
      continue;
    }
    const kind = header[1]!;
    const attrs = parseDslAttrs(header[2] ?? "");
    const bodyLines: string[] = [];
    i += 1;
    let closed = false;
    while (i < lines.length) {
      if (lines[i]!.trim() === "<<<END") {
        closed = true;
        i += 1;
        break;
      }
      bodyLines.push(lines[i]!);
      i += 1;
    }
    if (!closed) {
      throw new Error(`Unterminated DSL block <<<${kind} (missing <<<END)`);
    }
    const file = (attrs.file ?? attrs.path ?? attrs.target)?.trim();
    if (!file) {
      throw new Error(`DSL block <<<${kind} requires file=<path>`);
    }

    if (kind === "PATCH") {
      const oldIdx = bodyLines.findIndex((l) => l.trim() === "===OLD");
      const newIdx = bodyLines.findIndex((l, idx) => idx > oldIdx && l.trim() === "===NEW");
      if (oldIdx < 0 || newIdx < 0) {
        throw new Error(`DSL <<<PATCH for ${file} requires ===OLD and ===NEW sections`);
      }
      const oldCode = bodyLines.slice(oldIdx + 1, newIdx).join("\n");
      const newCode = bodyLines.slice(newIdx + 1).join("\n");
      const op: MicroOp & { fanoutFiles?: string[]; fanoutGlob?: string } = {
        op: "PATCH",
        file,
        oldCode,
        newCode,
      };
      const fanRaw = (attrs.fanout ?? attrs.glob)?.trim();
      if (fanRaw) {
        if (fanRaw.includes("*") || fanRaw.includes("?")) op.fanoutGlob = fanRaw;
        else op.fanoutFiles = fanRaw.split(",").map((s) => s.trim()).filter(Boolean);
      }
      ops.push(op);
    } else if (kind === "FILE") {
      ops.push({
        op: "WRITE_FILE",
        file,
        content: bodyLines.join("\n") + (bodyLines.length > 0 ? "\n" : ""),
      });
    } else if (kind === "REPLACE") {
      const symbol = (attrs.symbol ?? attrs.fn ?? attrs.func)?.trim();
      if (!symbol) throw new Error(`DSL <<<REPLACE for ${file} requires symbol=<name>`);
      ops.push({
        op: "REPLACE_BODY",
        file,
        symbol,
        newCode: bodyLines.join("\n"),
      });
    } else if (kind === "TEST") {
      const code = bodyLines.join("\n");
      const testName = (attrs.name ?? attrs.testName ?? attrs.title)?.trim() || "";
      const afterRaw = attrs.afterLine ?? attrs.line;
      const afterLine = afterRaw ? Number(afterRaw) : undefined;
      ops.push({
        op: "ADD_TEST_CASE",
        file,
        testName,
        code,
        ...(afterLine !== undefined && Number.isFinite(afterLine) ? { afterLine } : {}),
      });
    } else if (kind === "INSERT") {
      const afterLine = Number(attrs.afterLine ?? attrs.line);
      if (!Number.isFinite(afterLine)) {
        throw new Error(`DSL <<<INSERT for ${file} requires afterLine=<number>`);
      }
      ops.push({
        op: "INSERT_LINES",
        file,
        afterLine,
        code: bodyLines.join("\n"),
      });
    }
  }

  if (ops.length === 0) {
    throw new Error("No valid DSL blocks found (expected <<<PATCH, <<<FILE, <<<REPLACE, <<<TEST, or <<<INSERT)");
  }
  return ops;
}

export function parseMicroOps(input: unknown): MicroOp[] {
  const isDsl =
    typeof input === "string" && /^<<<(?:PATCH|FILE|REPLACE|TEST|INSERT)\b/m.test(input.replace(/\r\n/g, "\n"));
  const raw = isDsl ? parseDslOps(input as string) : typeof input === "string" ? JSON.parse(input) : input;
  const list = Array.isArray(raw) ? raw : [raw];
  const ops: MicroOp[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || !("op" in item)) {
      throw new Error(`Invalid micro-op: expected object with 'op' field`);
    }
    const op = String((item as { op: unknown }).op);
    if (!MICRO_OP_KINDS.includes(op as (typeof MICRO_OP_KINDS)[number])) {
      throw new Error(`Unknown micro-op '${op}'. Allowed: ${MICRO_OP_KINDS.join(", ")}`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.file !== "string" || !obj.file.trim()) {
      throw new Error(`Micro-op '${op}' requires non-empty string field 'file'`);
    }
    switch (op) {
      case "ADD_OPT_PARAM":
        if (typeof obj.symbol !== "string" || typeof obj.paramName !== "string" || typeof obj.paramType !== "string") {
          throw new Error("ADD_OPT_PARAM requires string fields: file, symbol, paramName, paramType");
        }
        break;
      case "FORWARD_EXPORT":
        if (typeof obj.fromModule !== "string" || typeof obj.symbol !== "string") {
          throw new Error("FORWARD_EXPORT requires string fields: file, fromModule, symbol");
        }
        break;
      case "RENAME_SYMBOL":
        if (typeof obj.symbol !== "string" || typeof obj.renameTo !== "string") {
          throw new Error("RENAME_SYMBOL requires string fields: file, symbol, renameTo");
        }
        break;
      case "ADD_GUARD_CLAUSE":
        if (typeof obj.symbol !== "string" || typeof obj.condition !== "string" || typeof obj.returnExpr !== "string") {
          throw new Error("ADD_GUARD_CLAUSE requires string fields: file, symbol, condition, returnExpr");
        }
        break;
      case "REPLACE_BODY":
        if (typeof obj.symbol !== "string" || typeof obj.newCode !== "string") {
          throw new Error("REPLACE_BODY requires string fields: file, symbol, newCode");
        }
        break;
      case "INSERT_LINES":
        if (typeof obj.afterLine !== "number" || typeof obj.code !== "string") {
          throw new Error("INSERT_LINES requires number 'afterLine' and string 'code'");
        }
        break;
      case "ADD_TEST_CASE": {
        const codeStr =
          typeof obj.code === "string"
            ? obj.code
            : typeof obj.testCode === "string"
              ? obj.testCode
              : typeof obj.body === "string"
                ? obj.body
                : "";
        if (!codeStr.trim()) {
          throw new Error(
            'ADD_TEST_CASE requires file, code, and testName (or test("...") header). Example: {"op":"ADD_TEST_CASE","file":"a.test.ts","testName":"handles 0","code":"expect(f(0)).toBe(0);"}'
          );
        }
        let testName = typeof obj.testName === "string" ? obj.testName.trim() : "";
        if (!testName) {
          const m = codeStr.match(/(?:^|[\s;])(?:test|it|describe)(?:\.\w+)?\s*\(\s*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`)/);
          testName = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
        }
        if (!testName) {
          throw new Error(
            'ADD_TEST_CASE requires testName or test("...")/it("...") header in code. Example: {"op":"ADD_TEST_CASE","file":"a.test.ts","testName":"handles 0","code":"expect(f(0)).toBe(0);"}'
          );
        }
        obj.code = codeStr;
        obj.testName = testName;
        break;
      }
      case "PATCH": {
        const oldCode =
          typeof obj.oldCode === "string"
            ? obj.oldCode
            : typeof obj.oldString === "string"
              ? obj.oldString
              : undefined;
        const newCode =
          typeof obj.newCode === "string"
            ? obj.newCode
            : typeof obj.newString === "string"
              ? obj.newString
              : undefined;
        if (typeof oldCode !== "string" || oldCode.length === 0 || typeof newCode !== "string") {
          throw new Error("PATCH requires non-empty string 'oldCode' (or 'oldString') and string 'newCode' (or 'newString')");
        }
        obj.oldCode = oldCode;
        obj.newCode = newCode;
        break;
      }
      case "WRITE_FILE": {
        const content =
          typeof obj.content === "string"
            ? obj.content
            : typeof obj.code === "string"
              ? obj.code
              : undefined;
        if (typeof content !== "string") {
          throw new Error("WRITE_FILE requires string field 'content' (or 'code')");
        }
        obj.content = content;
        break;
      }
    }
    ops.push(item as MicroOp);
  }
  return ops;
}

function stripCommentsAndBlankLines(src: string): string {
  // Remove block comments (including JSDoc) and full-line comments, preserving strings
  let out = src.replace(/\/\*[\s\S]*?\*\//g, "");
  out = out
    .split(/\r?\n/)
    .filter((line) => {
      const t = line.trim();
      return t.length > 0 && !t.startsWith("//");
    })
    .map((line) => line.trimEnd())
    .join("\n");
  return out;
}

interface FoldRange {
  start: number;
  end: number;
  replacement: string;
}

function getAstDeclarationName(node: any): string | undefined {
  if (!node) return undefined;
  if (node.id?.name) return String(node.id.name);
  if (node.type === "ExportNamedDeclaration" || node.type === "ExportDefaultDeclaration") {
    return getAstDeclarationName(node.declaration);
  }
  if (node.type === "VariableDeclaration" && node.declarations?.length === 1) {
    return node.declarations[0]?.id?.name ? String(node.declarations[0].id.name) : undefined;
  }
  return undefined;
}

/**
 * Encodes TS/JS source code into an ultra-compact IR.
 */
export function encodeCodeToIR(
  sourceCode: string,
  relPath: string,
  dict?: ShortCodeDict,
  opts: IrEncodeOptions = {}
): IrEncodeResult {
  const { focusSymbol, stripImports = true, useDict = true, maxChars = 0 } = opts;
  const rawBytes = Buffer.byteLength(sourceCode, "utf8");
  let working = sourceCode;
  const family = sourceLanguageFamily(relPath);

  const nonJsFamilies = new Set(["python", "go", "rust", "c", "csharp", "java", "kotlin", "swift", "objc"]);
  if (nonJsFamilies.has(family)) {
    const analysis = analyzeSourceFile(relPath, sourceCode);
    const lines = sourceCode.split(/\r?\n/);
    const skip = new Set<number>();
    const replaceLine = new Map<number, string>();
    for (const sym of analysis.symbols) {
      if (sym.kind !== "function" && sym.kind !== "method") continue;
      if (focusSymbol && sym.name === focusSymbol) continue;
      const span = sym.endLine - sym.line;
      if (span >= 3) {
        if (family === "python") {
          replaceLine.set(sym.line, `${lines[sym.line - 1] ?? ""}\n  # ...`);
        } else {
          const hdr = lines[sym.line - 1] ?? "";
          replaceLine.set(sym.line, hdr.includes("{") ? hdr.replace(/\{.*$/, "{ ... }") : `${hdr} { ... }`);
        }
        for (let ln = sym.line + 1; ln <= sym.endLine; ln += 1) skip.add(ln);
      }
    }
    const kept: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const ln = i + 1;
      if (stripImports && family === "python" && /^\s*(?:import|from)\s+/.test(lines[i]!)) continue;
      if (stripImports && (family === "java" || family === "kotlin" || family === "swift") && /^\s*import\s+/.test(lines[i]!)) continue;
      if (stripImports && family === "csharp" && /^\s*using\s+/.test(lines[i]!)) continue;
      if (skip.has(ln)) continue;
      if (replaceLine.has(ln)) kept.push(replaceLine.get(ln)!);
      else kept.push(lines[i]!);
    }
    working = kept.join("\n");
  } else try {
    const isJsx = /\.[tj]sx$/.test(relPath);
    const oxcAst = oxcParseRaw(relPath, sourceCode);
    const ast =
      oxcAst?.program ??
      babelParse(sourceCode, {
        sourceType: "unambiguous",
        plugins: isJsx ? ["typescript", "jsx", "decorators-legacy"] : ["typescript", "decorators-legacy"],
        errorRecovery: true,
      }).program;
    const folds: FoldRange[] = [];

    for (const stmt of ast.body) {
      if (stripImports && stmt.type === "ImportDeclaration" && typeof stmt.start === "number" && typeof stmt.end === "number") {
        folds.push({ start: stmt.start, end: stmt.end, replacement: "" });
        continue;
      }

      const declName = getAstDeclarationName(stmt);
      const isFocused = Boolean(focusSymbol && declName === focusSymbol);
      if (isFocused) continue;

      const inner: any =
        stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration" ? stmt.declaration : stmt;

      // Collapse non-focused function bodies
      if (
        inner?.type === "FunctionDeclaration" &&
        inner.body &&
        typeof inner.body.start === "number" &&
        typeof inner.body.end === "number" &&
        inner.body.end - inner.body.start > 16
      ) {
        folds.push({ start: inner.body.start, end: inner.body.end, replacement: "{/*...*/}" });
      }
      // Collapse non-focused arrow/function variable initializers
      else if (inner?.type === "VariableDeclaration" && inner.declarations?.length === 1) {
        const init = inner.declarations[0]?.init;
        if (
          init &&
          (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression") &&
          init.body &&
          typeof init.body.start === "number" &&
          typeof init.body.end === "number" &&
          init.body.end - init.body.start > 24
        ) {
          folds.push({ start: init.body.start, end: init.body.end, replacement: "{/*...*/}" });
        }
      }
      // Collapse non-focused interface / type literal bodies (> 120 chars)
      else if (
        inner?.type === "TSInterfaceDeclaration" &&
        inner.body &&
        typeof inner.body.start === "number" &&
        typeof inner.body.end === "number" &&
        inner.body.end - inner.body.start > 120
      ) {
        folds.push({ start: inner.body.start, end: inner.body.end, replacement: "{/*types*/}" });
      }
    }

    // Apply folds descending so offsets never shift
    folds.sort((a, b) => b.start - a.start);
    let lastStart = working.length + 1;
    for (const f of folds) {
      if (f.end <= lastStart && f.start >= 0 && f.end <= working.length) {
        working = working.slice(0, f.start) + f.replacement + working.slice(f.end);
        lastStart = f.start;
      }
    }
  } catch {
    // Non-TS/JS fallback: still strip comments and blank lines
    if (stripImports) {
      working = working.replace(/^\s*import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, "");
    }
  }

  let compact = stripCommentsAndBlankLines(working);
  // Collapse multiple spaces (not inside indentation) lightly
  compact = compact.replace(/[ \t]{2,}/g, " ").replace(/^\s+/gm, (m) => (m.length >= 2 ? "  " : m));

  const header = `//IR ${relPath}${focusSymbol ? `#${focusSymbol}` : ""}\n`;
  let ir = header + compact;
  if (useDict && dict) {
    ir = encodeWithDict(ir, dict);
  }
  if (maxChars > 0 && ir.length > maxChars) {
    ir = ir.slice(0, maxChars) + "\n/*…truncated*/";
  }

  const irBytes = Buffer.byteLength(ir, "utf8");
  const estRawTokens = Math.ceil(rawBytes / 4);
  const estIrTokens = Math.ceil(irBytes / 4);
  const reductionPct = rawBytes > 0 ? Number((((rawBytes - irBytes) / rawBytes) * 100).toFixed(1)) : 0;

  return {
    ir,
    rawBytes,
    irBytes,
    estRawTokens,
    estIrTokens,
    reductionPct,
    focusSymbol,
  };
}
