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

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as babelParse } from "@babel/parser";
import { executeSurgicalEdit } from "../surgical-edit.js";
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
  const src = readFileSync(abs, "utf8");
  const ast = parseTs(src, params.file);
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
    const openIdx = findOpenParenOffset(src, target.declStart, target.bodyStart);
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
  parseTs(updated, params.file);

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
  const src = readFileSync(abs, "utf8");
  const ast = parseTs(src, params.file);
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
  parseTs(updated, params.file);

  const uAst = parseTs(updated, params.file);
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
      const abs = join(rootDir, op.file);
      if (!existsSync(abs)) {
        return { ok: false, op: op.op, file: op.file, status: "NOT_FOUND", addedLines: 0, removedLines: 0, message: `Test file not found: ${op.file}` };
      }
      const lines = readFileSync(abs, "utf8").split(/\r?\n/);
      const ln = op.afterLine ? Math.max(1, Math.min(lines.length, op.afterLine)) : lines.length;
      const existing = lines[ln - 1] ?? "";
      const block = op.code.includes(op.testName) ? op.code : `\ntest("${op.testName}", () => {\n${op.code}\n});`;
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
  }
}
