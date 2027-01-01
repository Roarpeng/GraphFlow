/**
 * GraphFlow v5.0 — Layer 2: Ultra-Compact Code IR & Micro-Instruction Op-Code Codec (`src/v5/ir-codec.ts`)
 *
 * Compresses target TS/JS source code into a dense IR using `@babel/parser` (stripping redundant
 * imports, comments, long JSDoc, blank lines, and collapsing non-target function bodies), then applies
 * the repository short-code dictionary (`@0`, `@1`, ...). Also defines & validates the 7 AST
 * micro-instruction op-codes executed by `src/v5/primitives.ts`.
 */

import { parse as babelParse } from "@babel/parser";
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
    }
  | {
      op: "ADD_GUARD_CLAUSE";
      file: string;
      symbol: string;
      condition: string;
      returnExpr: string;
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
    };

export const MICRO_OP_KINDS = [
  "ADD_OPT_PARAM",
  "FORWARD_EXPORT",
  "RENAME_SYMBOL",
  "ADD_GUARD_CLAUSE",
  "REPLACE_BODY",
  "INSERT_LINES",
  "ADD_TEST_CASE",
] as const;

export function parseMicroOps(input: unknown): MicroOp[] {
  const raw = typeof input === "string" ? JSON.parse(input) : input;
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

  try {
    const isJsx = /\.[tj]sx$/.test(relPath);
    const ast = babelParse(sourceCode, {
      sourceType: "unambiguous",
      plugins: isJsx ? ["typescript", "jsx", "decorators-legacy"] : ["typescript", "decorators-legacy"],
      errorRecovery: true,
    });
    const folds: FoldRange[] = [];

    for (const stmt of ast.program.body) {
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
