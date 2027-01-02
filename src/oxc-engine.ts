/**
 * GraphFlow — Native Rust `oxc-parser` AST Engine (`src/oxc-engine.ts`)
 *
 * Uses prebuilt N-API Rust binaries (zero compiler required at install time) with
 * `rawTransfer: true` zero-copy ESTree ASTs for TypeScript / JavaScript files:
 *   - 3.8×–5.1× faster than `@babel/parser` / `ts.createSourceFile` single-core
 *   - Native Rust multi-threaded batch syntax checking via libuv threadpool (`oxc.parse`)
 *   - Exact UTF-16 code-unit offsets (CJK & emoji safe)
 *   - Transparent fallback to `@babel/parser` when unavailable or `GRAPHFLOW_OXC=0`
 */

import { createRequire } from "node:module";
import type { AstCallSite, AstImport, AstSymbol, FileAstAnalysis, SymbolKind } from "./ast-engine.js";

const requireFn = createRequire(__filename);

interface OxcModule {
  parseSync: (filename: string, sourceText: string, options?: Record<string, unknown>) => any;
  parse: (filename: string, sourceText: string, options?: Record<string, unknown>) => Promise<any>;
  rawTransferSupported?: () => boolean;
  visitorKeys?: Record<string, string[]>;
}

let cachedOxc: OxcModule | null | undefined = undefined;
let cachedRawTransfer = false;

function loadOxc(): OxcModule | null {
  if (cachedOxc !== undefined) return cachedOxc;
  try {
    const mod = requireFn("oxc-parser") as OxcModule;
    if (mod && typeof mod.parseSync === "function" && typeof mod.parse === "function") {
      cachedRawTransfer = typeof mod.rawTransferSupported === "function" ? Boolean(mod.rawTransferSupported()) : false;
      cachedOxc = mod;
      return mod;
    }
  } catch {
    // Optional dependency missing or unsupported platform — gracefully fall back to Babel
  }
  cachedOxc = null;
  cachedRawTransfer = false;
  return null;
}

export function isOxcEnabled(): boolean {
  return process.env.GRAPHFLOW_OXC !== "0" && loadOxc() !== null;
}

export function isOxcAvailable(): boolean {
  return loadOxc() !== null;
}

function buildLineStarts(content: string): Int32Array {
  let count = 1;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) count += 1;
  }
  const starts = new Int32Array(count);
  starts[0] = 0;
  let idx = 1;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      starts[idx++] = i + 1;
    }
  }
  return starts;
}

function offsetToLine(lineStarts: Int32Array, offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function offsetToLineCol(lineStarts: Int32Array, offset: number): { line: number; column: number } {
  const line = offsetToLine(lineStarts, offset);
  const start = lineStarts[line - 1] ?? 0;
  return { line, column: Math.max(0, offset - start) };
}

/**
 * Parse a JS/TS file using native Rust `oxc-parser` with `rawTransfer: true` when supported.
 * Returns `null` if `oxc-parser` is unavailable or disabled (`GRAPHFLOW_OXC=0`).
 */
export function oxcParseRaw(relPath: string, content: string): any | null {
  if (process.env.GRAPHFLOW_OXC === "0") return null;
  const oxc = loadOxc();
  if (!oxc) return null;
  const opts = cachedRawTransfer ? { rawTransfer: true } : undefined;
  return oxc.parseSync(relPath, content, opts);
}

/**
 * Fast syntax-only validation via `oxc-parser` WITHOUT accessing `.program`
 * (zero AST object materialization across the N-API boundary).
 * Returns `undefined` when oxc is unavailable/disabled, `null` when valid, or first error.
 */
export function oxcCheckSyntaxOnly(
  relPath: string,
  content: string
): { line: number; message: string } | null | undefined {
  if (process.env.GRAPHFLOW_OXC === "0") return undefined;
  const oxc = loadOxc();
  if (!oxc) return undefined;
  const res = oxc.parseSync(relPath, content);
  const errs = res?.errors;
  if (!Array.isArray(errs) || errs.length === 0) return null;
  const first = errs[0]!;
  const startOffset = typeof first.labels?.[0]?.start === "number" ? first.labels[0].start : 0;
  const lineStarts = buildLineStarts(content);
  return {
    line: offsetToLine(lineStarts, startOffset),
    message: String(first.message ?? "Syntax error"),
  };
}

/**
 * Multi-threaded Rust syntax check across all logical CPU cores via libuv threadpool.
 * Never deserializes `.program` — reads only `.errors`.
 */
export async function oxcCheckSyntaxBatchAsync(
  files: Array<{ file: string; content: string }>
): Promise<Array<{ file: string; error: { line: number; message: string } | null }> | null> {
  if (process.env.GRAPHFLOW_OXC === "0") return null;
  const oxc = loadOxc();
  if (!oxc) return null;
  const results = await Promise.all(
    files.map(async (f) => {
      const res = await oxc.parse(f.file, f.content);
      const errs = res?.errors;
      if (!Array.isArray(errs) || errs.length === 0) {
        return { file: f.file, error: null };
      }
      const first = errs[0]!;
      const startOffset = typeof first.labels?.[0]?.start === "number" ? first.labels[0].start : 0;
      const lineStarts = buildLineStarts(f.content);
      return {
        file: f.file,
        error: {
          line: offsetToLine(lineStarts, startOffset),
          message: String(first.message ?? "Syntax error"),
        },
      };
    })
  );
  return results;
}

export interface OxcCallableSpan {
  declStart: number;
  declEnd: number;
  bodyStart: number;
  bodyEnd: number;
  nodeStart: number;
  params: any[];
}

/**
 * Locate a callable declaration by name using native Rust `oxc-parser` (`rawTransfer: true`).
 * Returns `undefined` if `oxc-parser` is unavailable/disabled, `null` if symbol not found.
 */
export function oxcFindCallableByName(
  relPath: string,
  content: string,
  symbolName: string
): OxcCallableSpan | null | undefined {
  const res = oxcParseRaw(relPath, content);
  if (!res) return undefined;
  if (Array.isArray(res.errors) && res.errors.length > 0) {
    // Let caller surface parse error cleanly via Babel or fallback
    return undefined;
  }
  const body = res.program?.body;
  if (!Array.isArray(body)) return null;

  for (const stmt of body) {
    const inner =
      stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration"
        ? stmt.declaration
        : stmt;
    if (!inner) continue;
    if (
      (inner.type === "FunctionDeclaration" || inner.type === "TSDeclareFunction") &&
      inner.id?.name === symbolName &&
      inner.body
    ) {
      return {
        declStart: stmt.start,
        declEnd: stmt.end,
        bodyStart: inner.body.start,
        bodyEnd: inner.body.end,
        nodeStart: inner.start,
        params: Array.isArray(inner.params) ? inner.params : [],
      };
    }
    if (inner.type === "VariableDeclaration" && Array.isArray(inner.declarations)) {
      for (const decl of inner.declarations) {
        const init = decl.init;
        if (
          decl.id?.name === symbolName &&
          init &&
          (init.type === "ArrowFunctionExpression" || init.type === "FunctionExpression") &&
          init.body
        ) {
          return {
            declStart: inner.declarations.length === 1 ? stmt.start : decl.start,
            declEnd: inner.declarations.length === 1 ? stmt.end : decl.end,
            bodyStart: init.body.start,
            bodyEnd: init.body.end,
            nodeStart: init.start,
            params: Array.isArray(init.params) ? init.params : [],
          };
        }
      }
    }
    if (inner.type === "ClassDeclaration" && Array.isArray(inner.body?.body)) {
      for (const m of inner.body.body) {
        const mName = m.key?.name ?? m.key?.value;
        if (m.type === "MethodDefinition" && mName === symbolName && m.value?.body) {
          return {
            declStart: m.start,
            declEnd: m.end,
            bodyStart: m.value.body.start,
            bodyEnd: m.value.body.end,
            nodeStart: m.value.start,
            params: Array.isArray(m.value.params) ? m.value.params : [],
          };
        }
      }
    }
  }
  return null;
}

export interface OxcAnalyzeHelpers {
  cleanSignatureHeader: (lines: string[], startLine: number, bodyStartOrEndLine: number) => string;
  extractPascalCaseTypes: (code: string, excludeName?: string) => string[];
  extractStructFields: (rawBlock: string, ext: string) => string[];
}

function getExt(relPath: string): string {
  const dot = relPath.lastIndexOf(".");
  return dot >= 0 ? relPath.slice(dot).toLowerCase() : "";
}

function unwrapExpr(node: any): any {
  let cur = node;
  while (
    cur &&
    (cur.type === "TSAsExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ParenthesizedExpression" ||
      cur.type === "ChainExpression" ||
      cur.type === "TSSatisfiesExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

/**
 * Full semantic AST extraction for JS/TS using native Rust `oxc-parser` (`rawTransfer: true`).
 * Produces output matching `parseWithBabel` (`symbols`, `imports`, `calls`, `syntaxErrors`).
 */
export function analyzeWithOxc(
  relPath: string,
  content: string,
  helpers: OxcAnalyzeHelpers
): FileAstAnalysis | null {
  if (process.env.GRAPHFLOW_OXC === "0") return null;
  const oxc = loadOxc();
  if (!oxc) return null;

  const opts = cachedRawTransfer ? { rawTransfer: true } : undefined;
  let res: any;
  try {
    res = oxc.parseSync(relPath, content, opts);
  } catch {
    return null;
  }
  if (!res?.program) return null;

  const ext = getExt(relPath);
  const lineStarts = buildLineStarts(content);
  const totalLines = lineStarts.length;
  // Lazy-split lines only when a symbol header needs `cleanSignatureHeader`
  let linesCache: string[] | null = null;
  const getLines = (): string[] => {
    if (!linesCache) linesCache = content.split(/\r?\n/);
    return linesCache;
  };

  const symbols: AstSymbol[] = [];
  const imports: AstImport[] = [];
  const calls: AstCallSite[] = [];
  const syntaxErrors: Array<{ line: number; column?: number; message: string }> = [];

  if (Array.isArray(res.errors) && res.errors.length > 0) {
    for (const err of res.errors) {
      const startOffset = typeof err.labels?.[0]?.start === "number" ? err.labels[0].start : 0;
      const lc = offsetToLineCol(lineStarts, startOffset);
      syntaxErrors.push({
        line: lc.line,
        column: lc.column,
        message: String(err.message ?? "Syntax error").replace(/\s*\(\d+:\d+\)\s*$/, ""),
      });
    }
  }

  const sliceNode = (node: any): string =>
    typeof node?.start === "number" && typeof node?.end === "number"
      ? content.slice(node.start, node.end)
      : "";

  const addSymbol = (
    name: string | undefined,
    kind: SymbolKind,
    exported: boolean,
    outerNode: any,
    innerNode: any,
    extras?: Partial<AstSymbol>
  ) => {
    if (!name || typeof name !== "string") return;
    const startOff = typeof outerNode?.start === "number" ? outerNode.start : (innerNode?.start ?? 0);
    const endOff = typeof outerNode?.end === "number" ? outerNode.end : (innerNode?.end ?? startOff);
    const line = offsetToLine(lineStarts, startOff);
    const endLine = offsetToLine(lineStarts, endOff > startOff ? endOff - 1 : endOff);
    const bodyNode = innerNode?.body;
    const bodyStartLine = typeof bodyNode?.start === "number" ? offsetToLine(lineStarts, bodyNode.start) : undefined;
    const rawText = sliceNode(outerNode);
    const sig = helpers.cleanSignatureHeader(getLines(), line, bodyStartLine ?? endLine);
    const fields =
      kind === "interface" || kind === "type" || kind === "class"
        ? helpers.extractStructFields(rawText, ext)
        : undefined;
    symbols.push({
      name,
      kind,
      exported,
      line,
      endLine,
      ...(bodyStartLine ? { bodyStartLine } : {}),
      signature: sig,
      referencedTypes: helpers.extractPascalCaseTypes(rawText, name),
      ...(fields && fields.length > 0 ? { fields } : {}),
      ...extras,
    });
  };

  const handleDeclaration = (decl: any, outerNode: any, exported: boolean) => {
    if (!decl) return;
    switch (decl.type) {
      case "FunctionDeclaration":
      case "TSDeclareFunction": {
        const name = decl.id?.name;
        const paramsCount = Array.isArray(decl.params) ? decl.params.length : 0;
        const returnType = decl.returnType?.typeAnnotation
          ? sliceNode(decl.returnType.typeAnnotation).slice(0, 80)
          : undefined;
        addSymbol(name, "function", exported, outerNode, decl, {
          paramsCount,
          ...(returnType ? { returnType } : {}),
        });
        break;
      }
      case "ClassDeclaration": {
        const className = decl.id?.name;
        addSymbol(className, "class", exported, outerNode, decl);
        const bodyItems = decl.body?.body;
        if (Array.isArray(bodyItems)) {
          for (const member of bodyItems) {
            if (member.type === "MethodDefinition" || member.type === "TSAbstractMethodDefinition") {
              const methodName = member.key?.name ?? member.key?.value;
              if (methodName && methodName !== "constructor" && member.kind !== "constructor") {
                const fnVal = member.value;
                const paramsCount = Array.isArray(fnVal?.params) ? fnVal.params.length : 0;
                addSymbol(methodName, "method", exported, member, fnVal ?? member, {
                  paramsCount,
                  ...(className ? { parentClass: className } : {}),
                });
              }
            }
          }
        }
        break;
      }
      case "TSInterfaceDeclaration": {
        addSymbol(decl.id?.name, "interface", exported, outerNode, decl);
        break;
      }
      case "TSTypeAliasDeclaration": {
        addSymbol(decl.id?.name, "type", exported, outerNode, decl);
        break;
      }
      case "TSEnumDeclaration": {
        addSymbol(decl.id?.name, "enum", exported, outerNode, decl);
        break;
      }
      case "VariableDeclaration": {
        if (!Array.isArray(decl.declarations)) break;
        for (const d of decl.declarations) {
          const name = d.id?.name;
          if (!name) continue;
          const init = d.init;
          const isFunc =
            init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression";
          const paramsCount = isFunc && Array.isArray(init.params) ? init.params.length : undefined;
          addSymbol(
            name,
            isFunc ? "function" : "variable",
            exported,
            decl.declarations.length === 1 ? outerNode : d,
            isFunc ? init : d,
            paramsCount !== undefined ? { paramsCount } : undefined
          );
        }
        break;
      }
    }
  };

  const memberAssignmentInfo = (left: any): { name?: string; parentClass?: string } => {
    if (!left || left.type !== "MemberExpression" || left.computed) return {};
    const prop = left.property;
    const name =
      prop?.type === "Identifier" || prop?.type === "PrivateIdentifier"
        ? prop.name
        : typeof prop?.value === "string"
          ? prop.value
          : undefined;
    if (!name) return {};
    const obj = left.object;
    let parentClass: string | undefined;
    if (obj?.type === "Identifier") {
      parentClass = obj.name;
    } else if (
      obj?.type === "MemberExpression" &&
      !obj.computed &&
      obj.object?.type === "Identifier" &&
      obj.property?.type === "Identifier"
    ) {
      parentClass = `${obj.object.name}.${obj.property.name}`;
    }
    return { name, ...(parentClass ? { parentClass } : {}) };
  };

  const collectMemberAssignments = (node: any): void => {
    if (!node || node.type !== "AssignmentExpression") return;
    const info = memberAssignmentInfo(node.left);
    const value = unwrapExpr(node.right);
    const isExportContainer = info.parentClass === "module" && info.name === "exports";
    if (info.name && !isExportContainer) {
      const isFunction =
        value?.type === "FunctionExpression" || value?.type === "ArrowFunctionExpression";
      const paramsCount = isFunction && Array.isArray(value.params) ? value.params.length : undefined;
      addSymbol(info.name, isFunction ? "function" : "variable", true, node, value ?? node, {
        ...(paramsCount !== undefined ? { paramsCount } : {}),
        ...(info.parentClass ? { parentClass: info.parentClass } : {}),
      });
    }
    if (node.right?.type === "AssignmentExpression") collectMemberAssignments(node.right);
  };

  const body = res.program.body ?? [];
  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration") {
      const mod = stmt.source?.value;
      if (typeof mod === "string") {
        const names: string[] = [];
        for (const spec of stmt.specifiers ?? []) {
          const importedName = spec.imported?.name ?? spec.local?.name;
          if (importedName) names.push(importedName);
        }
        const startL = offsetToLine(lineStarts, stmt.start);
        const endL = offsetToLine(lineStarts, stmt.end > stmt.start ? stmt.end - 1 : stmt.end);
        imports.push({
          module: mod,
          importedNames: names,
          line: startL,
          endLine: endL,
          raw: sliceNode(stmt).replace(/\s+/g, " ").trim(),
        });
      }
    } else if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.source?.value) {
        const startL = offsetToLine(lineStarts, stmt.start);
        const endL = offsetToLine(lineStarts, stmt.end > stmt.start ? stmt.end - 1 : stmt.end);
        const names: string[] = [];
        for (const spec of stmt.specifiers ?? []) {
          const localName = spec.local?.name;
          const resolvedName =
            localName === "default" ? spec.exported?.name : localName ?? spec.exported?.name;
          if (resolvedName) names.push(resolvedName);
        }
        imports.push({
          module: stmt.source.value,
          importedNames: names,
          line: startL,
          endLine: endL,
          raw: sliceNode(stmt).replace(/\s+/g, " ").trim(),
        });
      }
      if (stmt.declaration) handleDeclaration(stmt.declaration, stmt, true);
    } else if (stmt.type === "ExportDefaultDeclaration") {
      if (stmt.declaration) handleDeclaration(stmt.declaration, stmt, true);
    } else if (stmt.type === "ExportAllDeclaration") {
      if (stmt.source?.value) {
        const startL = offsetToLine(lineStarts, stmt.start);
        const endL = offsetToLine(lineStarts, stmt.end > stmt.start ? stmt.end - 1 : stmt.end);
        imports.push({
          module: stmt.source.value,
          importedNames: ["*"],
          line: startL,
          endLine: endL,
          raw: sliceNode(stmt).replace(/\s+/g, " ").trim(),
        });
      }
    } else {
      handleDeclaration(stmt, stmt, false);
      if (stmt.type === "ExpressionStatement") collectMemberAssignments(stmt.expression);
    }
  }

  // Fast call-site traversal using precomputed oxc.visitorKeys (zero Object.keys allocation)
  const vKeys = oxc.visitorKeys;
  const walkCalls = (node: any, enclosingCaller?: string) => {
    if (!node || typeof node !== "object") return;
    let currentCaller = enclosingCaller;
    const t = node.type;
    if (t === "FunctionDeclaration" && node.id?.name) {
      currentCaller = node.id.name;
    } else if (t === "MethodDefinition" && (node.key?.name ?? node.key?.value)) {
      currentCaller = node.key?.name ?? node.key?.value;
    } else if (t === "Property" && node.method && node.key?.name) {
      currentCaller = node.key.name;
    } else if (
      t === "VariableDeclarator" &&
      node.id?.name &&
      (node.init?.type === "ArrowFunctionExpression" || node.init?.type === "FunctionExpression")
    ) {
      currentCaller = node.id.name;
    }

    if (t === "CallExpression" || t === "NewExpression") {
      const callee = node.callee;
      let calleeName: string | undefined;
      let receiver: string | undefined;
      let receiverCall: string | undefined;
      let member = false;
      if (callee?.type === "Identifier") {
        calleeName = callee.name;
      } else if (callee?.type === "MemberExpression") {
        calleeName = callee.property?.name;
        member = true;
        const obj = unwrapExpr(callee.object);
        if (obj?.type === "Identifier") {
          receiver = obj.name;
        } else if (obj?.type === "ThisExpression") {
          receiver = "this";
        } else if (obj?.type === "Super") {
          receiver = "super";
        } else if (obj?.type === "CallExpression") {
          if (obj.callee?.type === "Identifier") receiverCall = obj.callee.name;
        } else if (obj?.type === "NewExpression") {
          const ctor = unwrapExpr(obj.callee);
          if (ctor?.type === "Identifier") receiver = ctor.name;
          else if (ctor?.type === "MemberExpression" && !ctor.computed && typeof ctor.property?.name === "string") {
            receiver = ctor.property.name;
          }
        } else if (obj?.type === "MemberExpression") {
          if (!obj.computed && typeof obj.property?.name === "string") receiver = obj.property.name;
          else if (obj.object?.type === "Identifier") receiver = obj.object.name;
        }
      }
      if (calleeName && calleeName !== "require" && calleeName !== "import") {
        calls.push({
          ...(currentCaller ? { caller: currentCaller } : {}),
          callee: calleeName,
          line: offsetToLine(lineStarts, node.start),
          argsCount: Array.isArray(node.arguments) ? node.arguments.length : 0,
          ...(receiver ? { receiver } : {}),
          ...(member ? { member: true } : {}),
          ...(receiverCall ? { receiverCall } : {}),
        });
      }
    }

    const keys = vKeys?.[t];
    if (keys) {
      for (let k = 0; k < keys.length; k += 1) {
        const child = node[keys[k]!];
        if (!child) continue;
        if (Array.isArray(child)) {
          for (let j = 0; j < child.length; j += 1) {
            const item = child[j];
            if (item && typeof item.type === "string") walkCalls(item, currentCaller);
          }
        } else if (typeof child.type === "string") {
          walkCalls(child, currentCaller);
        }
      }
    }
  };

  walkCalls(res.program, undefined);

  return {
    relPath,
    totalLines,
    backend: "oxc",
    engine: "oxc",
    symbols,
    imports,
    calls,
    syntaxErrors,
  };
}
