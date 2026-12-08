/**
 * GraphFlow v5 — Architecture invariants (`src/invariants.ts`)
 *
 * A team's architecture rules — "controllers never import the database client", "HTTP
 * goes through `lib/http`", "the public ledger API keeps its parameters" — as data in
 * `graphflow.policy.json`, compiled here into deterministic assertions over the AST the
 * index already holds. No LLM and no new engine: milliseconds per repository, and the
 * same answer locally and in CI.
 *
 * Four kinds of rule (`InvariantRule` in `policy-engine.ts`):
 *   forbidImport      files matching `in` do not import `from`
 *   forbidCallInPath  files matching `in` do not call `call`, optionally only when the
 *                     called binding is imported from `from`
 *   requireWrapper    in files matching `in`, `call` is only ever the binding imported
 *                     from `wrapper`
 *   signatureFreeze   `symbol`, declared in `in`, keeps its parameter names
 *
 * Every rule reports what is new. Given the previous content of a file — the base branch
 * in CI, the state before an edit locally — a violation already present there is not
 * introduced by the change and never blocks it: legacy code never fails a rule that was
 * added after it.
 *
 * What a rule can see is bounded by the AST: names, not types. `call` matches any call of
 * that name, a method included, which is why `receiver.name` and `from` exist. A rule may
 * only block in CI once it has run clean on the merged main branch.
 */
import { extname } from "node:path";
import { SUPPORTED_SOURCE_EXTS, analyzeSourceFile, resolveRelativeImportPath, sourceLanguageFamily, type AstImport, type FileAstAnalysis, type SourceLanguageFamily } from "./ast-engine.js";
import type { ProposedWrite } from "./edit-transaction.js";
import { globToRegExp, type InvariantKind, type InvariantRule, type PolicyFile } from "./policy-engine.js";
import { getWorkspaceAstIndex } from "./slicer.js";
import {
  SEMANTIC_CONFIDENCE_MIN,
  getSemanticIndex,
  type SemanticIndex,
} from "./semantic-index.js";

export interface InvariantViolation {
  ruleId: string;
  kind: InvariantKind;
  /** Workspace-relative, `/`-separated. */
  file: string;
  /** Line of the import, the call or the declaration; absent when the symbol is gone. */
  line?: number;
  message: string;
  /** The violated fact without its position. The same fact in the previous content is the same key. */
  key: string;
  /** False when the previous content already held this violation. */
  introduced: boolean;
}

/** One file to judge, and what it held before. */
export interface InvariantTarget {
  relPath: string;
  content: string;
  previous?: string;
}

export interface InvariantEvaluateOptions {
  /** Report every violation with its `introduced` flag, not only the introduced ones. */
  all?: boolean;
  /** Indexed files, for resolving relative imports. Read only when a rule needs it. */
  knownFiles?: () => ReadonlySet<string>;
  /** Optional semantic index for barrel re-export resolution & receiverType checks. */
  semanticIndex?: SemanticIndex;
}

export interface WorkspaceInvariantResult {
  violations: InvariantViolation[];
  rules: number;
  filesChecked: number;
  /** The rules alone, over analyses the index already holds. */
  durationMs: number;
  /** Getting the index ready first (a cache load, or a parse without one). Not the rules' time. */
  indexMs: number;
}

/** The verdict of `checkProposedWrites`. */
export interface InvariantCheck {
  violations: InvariantViolation[];
  /** Strict enforcement, and these writes introduce a violation. */
  blocked: boolean;
  /** Lines for the tool's response: the rejection, or one warning per violation. */
  notes: string[];
}

// ── Matchers ─────────────────────────────────────────────────────────────────────

const foldCase = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const hasGlobMeta = (pattern: string): boolean => /[*?[\]{}!]/.test(pattern);

const pathMatchers = new Map<string, (path: string) => boolean>();

/** Glob over workspace-relative paths; the same case rules as the protected paths. */
function pathMatcher(pattern: string): (path: string) => boolean {
  const normalized = pattern.replace(/\\/g, "/").replace(/^\.\//, "");
  let matcher = pathMatchers.get(normalized);
  if (!matcher) {
    if (pathMatchers.size > 512) pathMatchers.clear();
    const regexp = globToRegExp(foldCase(normalized));
    matcher = (path: string) => regexp.test(foldCase(path));
    pathMatchers.set(normalized, matcher);
  }
  return matcher;
}

interface ImportRef {
  module: string;
  /** Workspace file a relative import points at, when it resolves to one. */
  resolved?: string;
  line: number;
  /**
   * What the statement binds: `spawn as launch` is `{ local: "launch", imported: "spawn" }`.
   * A namespace or a package is imported as `"*"`; a default export as `"default"`.
   */
  bindings: Array<{ local: string; imported: string }>;
}

const pair = (local: string, imported: string): Array<{ local: string; imported: string }> => [{ local, imported }];

/**
 * A module pattern matches the specifier as written, and for a relative import also the
 * file it resolves to, so `from: "src/db/**"` holds wherever the importer lives. A bare
 * name (`@prisma/client`) also covers its subpaths, and a `node:` prefix is optional on
 * both sides: `node:fs` and `fs` are the same built-in.
 */
function moduleMatcher(pattern: string): (imp: ImportRef) => boolean {
  const clean = pattern.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^node:/, "");
  const test = (value: string, isPath: boolean): boolean => {
    const candidate = (isPath ? foldCase(value) : value).replace(/^node:/, "");
    const name = isPath ? foldCase(clean) : clean;
    return hasGlobMeta(name) ? globToRegExp(name).test(candidate) : candidate === name || candidate.startsWith(`${name}/`);
  };
  return (imp) => test(imp.module, false) || (imp.resolved !== undefined && test(imp.resolved, true));
}

const JS_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

function splitNames(list: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i <= list.length; i++) {
    const ch = list[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    if ((ch === "," && depth === 0) || ch === undefined) {
      const name = list.slice(start, i).trim();
      if (name) names.push(name);
      start = i + 1;
    }
  }
  return names;
}

/** What an import statement binds in the importing file, and under which exported name. */
function localBindings(imp: AstImport, ext: string): Array<{ local: string; imported: string }> {
  const raw = imp.raw;
  if (JS_EXTENSIONS.has(ext)) {
    if (/^import\s+type\s/.test(raw)) return []; // types are not values: nothing can be called through them
    const clause = raw.match(/^import\s+([^;]*?)\s*from\s*["']/)?.[1];
    if (clause === undefined) return []; // `import "m"`, `export … from "m"`
    const bindings: Array<{ local: string; imported: string }> = [];
    const defaultName = clause.match(/^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/)?.[1];
    if (defaultName) bindings.push({ local: defaultName, imported: "default" });
    const namespace = clause.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/)?.[1];
    if (namespace) bindings.push({ local: namespace, imported: "*" });
    const named = clause.match(/\{([^}]*)\}/)?.[1];
    for (const spec of named ? splitNames(named) : []) {
      if (/^type\s/.test(spec)) continue;
      const parts = spec.split(/\s+as\s+/);
      const local = parts[parts.length - 1]!.trim();
      if (local && local !== "type") bindings.push({ local, imported: parts.length === 2 ? parts[0]!.trim() : local });
    }
    return bindings;
  }
  if (ext === ".py" || ext === ".pyi") {
    const fromImport = raw.match(/^from\s+[\w.]+\s+import\s+\(?([^)]*)/);
    if (fromImport) {
      return splitNames(fromImport[1]!).flatMap((spec) => {
        const parts = spec.split(/\s+as\s+/).map((part) => part.trim());
        return parts[0] && parts[0] !== "*" ? [{ local: parts[parts.length - 1]!, imported: parts[0]! }] : [];
      });
    }
    if (/^import\s/.test(raw)) {
      // A module is a namespace: `import a.b as c` binds `c`; `import a.b` binds the package `a`.
      return splitNames(raw.slice("import".length)).map((spec) => {
        const [module, alias] = spec.split(/\s+as\s+/);
        return { local: alias?.trim() || module!.trim().split(".")[0]!, imported: "*" };
      });
    }
  }
  if (ext === ".go") {
    // Both backends record the alias, or the package's own name, as the first imported name.
    const name = imp.importedNames[0];
    return name && name !== "*" && name !== "." && name !== "_" ? pair(name, "*") : [];
  }
  return imp.importedNames.flatMap((name) => (name !== "*" && name !== "default" ? pair(name, name) : []));
}

/** The names an import statement binds in the importing file, for callers outside this module (`exec as run` binds `run`). */
export function importBindings(imp: AstImport, relPath: string): Array<{ local: string; imported: string }> {
  return localBindings(imp, extname(relPath).toLowerCase());
}

function importRefs(
  analysis: FileAstAnalysis,
  relPath: string,
  family: SourceLanguageFamily,
  knownFiles: () => ReadonlySet<string>,
  content?: string,
): ImportRef[] {
  const ext = extname(relPath).toLowerCase();
  const refs: ImportRef[] = analysis.imports.map((imp) => {
    const relative = (family === "js" && imp.module.startsWith(".")) || family === "python";
    const resolved = relative ? resolveRelativeImportPath(".", relPath, imp.module, knownFiles()) : undefined;
    return { module: imp.module, ...(resolved ? { resolved } : {}), line: imp.line, bindings: localBindings(imp, ext) };
  });
  if (family !== "js" || content === undefined || !/\b(?:require|import)\s*\(/.test(content)) return refs;
  // CommonJS and dynamic imports are calls in the AST, not import statements.
  const blanked = blankComments(content);
  const pattern = /\b(?:require|import)\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
  for (const match of blanked.matchAll(pattern)) {
    const module = match[2]!;
    const line = blanked.slice(0, match.index).split("\n").length;
    const resolved = module.startsWith(".") ? resolveRelativeImportPath(".", relPath, module, knownFiles()) : undefined;
    refs.push({ module, ...(resolved ? { resolved } : {}), line, bindings: [] });
  }
  return refs;
}

/**
 * `content` with comments blanked out. The length and the line breaks are kept, so
 * positions found in the result are the positions in the source.
 */
function blankComments(content: string): string {
  let out = "";
  let state: "code" | "line" | "block" | "single" | "double" | "template" = "code";
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (state === "code") {
      if (ch === "/" && next === "/") { state = "line"; out += "  "; i++; continue; }
      if (ch === "/" && next === "*") { state = "block"; out += "  "; i++; continue; }
      if (ch === "'") state = "single";
      else if (ch === '"') state = "double";
      else if (ch === "`") state = "template";
      out += ch;
      continue;
    }
    if (state === "line") {
      if (ch === "\n") { state = "code"; out += ch; } else out += " ";
      continue;
    }
    if (state === "block") {
      if (ch === "*" && next === "/") { state = "code"; out += "  "; i++; }
      else out += ch === "\n" || ch === "\r" ? ch : " ";
      continue;
    }
    if (ch === "\\") { out += next === undefined ? ch : ch + next; if (next !== undefined) i++; continue; }
    if ((state === "single" && ch === "'") || (state === "double" && ch === '"') || (state === "template" && ch === "`")) state = "code";
    else if (ch === "\n" && state !== "template") state = "code";
    out += ch;
  }
  return out;
}

interface CallRef {
  name: string;
  /** The identifier before the dot (`cp` in `cp.exec()`), when the receiver is a plain name. */
  receiver?: string;
  line: number;
}

/** Executable calls; declarations are not calls. */
function callRefs(analysis: FileAstAnalysis): CallRef[] {
  const calls: CallRef[] = [];
  for (const call of analysis.calls) {
    if (call.isDeclaration || !call.callee) continue;
    const receiver = call.member && call.receiver && IDENTIFIER.test(call.receiver) && !call.receiverCall ? call.receiver : undefined;
    calls.push({ name: call.callee, ...(receiver ? { receiver } : {}), line: call.line });
  }
  return calls;
}

// ── Parameter lists ──────────────────────────────────────────────────────────────

function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < list.length; i++) {
    const ch = list[i]!;
    const prev = list[i - 1] ?? "";
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "<" && /[A-Za-z0-9_$>\]]/.test(prev)) depth += 1;
    else if (ch === ">" && /[A-Za-z0-9_$>\]]/.test(prev)) depth -= 1;
    else if (ch === "," && depth === 0) { parts.push(list.slice(start, i)); start = i + 1; }
  }
  parts.push(list.slice(start));
  return parts;
}

/** The text before the first `separator` that is not inside a bracket, brace or generic. */
function cutTopLevel(text: string, separator: ":" | "="): string {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    const prev = text[i - 1] ?? "";
    if (ch === "(" || ch === "[" || ch === "{" || (ch === "<" && /[A-Za-z0-9_$>\]]/.test(prev))) depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}" || (ch === ">" && /[A-Za-z0-9_$>\]]/.test(prev))) depth -= 1;
    else if (ch === separator && depth === 0 && text[i + 1] !== separator) return text.slice(0, i);
  }
  return text;
}

/** The first balanced `(...)` in a declaration header: its parameter list. */
function firstParameterList(header: string): string | undefined {
  const open = header.indexOf("(");
  if (open < 0) return undefined;
  let depth = 0;
  for (let i = open; i < header.length; i++) {
    const ch = header[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) return header.slice(open + 1, i);
    }
  }
  return undefined;
}

const stripToIdentifier = (text: string): string => text.replace(/^\.\.\./, "").replace(/[^\w$]/g, "");

function objectPatternNames(body: string): string[] {
  return splitTopLevel(body).flatMap((part) => {
    let spec = cutTopLevel(part.trim(), "=").trim();
    const colon = spec.search(/:\s*(?!:)/);
    if (colon >= 0) spec = spec.slice(colon + 1).trim();
    if (spec.startsWith("...")) spec = spec.slice(3).trim();
    if (spec.startsWith("{")) return objectPatternNames(spec.slice(1, spec.lastIndexOf("}")));
    if (spec.startsWith("[")) return arrayPatternNames(spec.slice(1, spec.lastIndexOf("]")));
    return IDENTIFIER.test(spec) ? [spec] : [];
  });
}

function arrayPatternNames(body: string): string[] {
  return splitTopLevel(body).flatMap((part) => {
    let spec = cutTopLevel(part.trim(), "=").trim();
    if (spec.startsWith("...")) spec = spec.slice(3).trim();
    if (spec.startsWith("{")) return objectPatternNames(spec.slice(1, spec.lastIndexOf("}")));
    if (spec.startsWith("[")) return arrayPatternNames(spec.slice(1, spec.lastIndexOf("]")));
    return IDENTIFIER.test(spec) ? [spec] : [];
  });
}

function jsParamNames(param: string): string[] {
  let text = cutTopLevel(param.trim(), "=").trim();
  text = cutTopLevel(text, ":").trim().replace(/\?$/, "").trim();
  for (const modifier of ["public ", "private ", "protected ", "readonly ", "override "]) {
    if (text.startsWith(modifier)) text = text.slice(modifier.length).trim();
  }
  if (/^this\b/.test(text)) return [];
  if (text.startsWith("...")) text = text.slice(3).trim();
  if (IDENTIFIER.test(text)) return [text];
  if (text.startsWith("{")) return objectPatternNames(text.slice(1, text.lastIndexOf("}")));
  if (text.startsWith("[")) return arrayPatternNames(text.slice(1, text.lastIndexOf("]")));
  return [];
}

function pythonParamNames(param: string): string[] {
  const text = cutTopLevel(param.trim(), "=").trim();
  const name = cutTopLevel(text, ":").trim();
  if (name === "*" || name === "/") return [name];
  return [name.replace(/^\*\*?/, "")].filter(Boolean);
}

/** Go: the names come first, then one type (`a, b int`, `ch chan int`); a lone token is a name. */
function goParamNames(param: string): string[] {
  const tokens = param.trim().split(/\s+/).filter(Boolean);
  const last = tokens[tokens.length - 1];
  if (!last) return [];
  if (tokens.length === 1) return IDENTIFIER.test(last) ? [last] : [];
  const names: string[] = [];
  for (const token of tokens.slice(0, -1)) {
    if (!IDENTIFIER.test(token) || GO_TYPE_KEYWORDS.has(token)) break;
    names.push(token);
  }
  return names;
}

/** Rust: `name: Type`, with `mut` / `&` in front of it. */
function rustParamNames(param: string): string[] {
  const name = cutTopLevel(cutTopLevel(param.trim(), "=").trim(), ":").trim().replace(/^&\s*(?:mut\s+)?/, "").replace(/^mut\s+/, "");
  return name ? [name] : [];
}

/** C, C++ and C#: the name is the last identifier (`const int id`, `char *argv[]`, `ref int a`). */
function lastIdentifierParamNames(param: string): string[] {
  const last = cutTopLevel(param.trim(), "=").trim().split(/\s+/).filter(Boolean).pop();
  const name = last === undefined ? "" : stripToIdentifier(last);
  return name ? [name] : [];
}

/** Parameter names in declaration order, markers included (`*`, `/` in Python). */
export function paramNames(header: string, family: SourceLanguageFamily): string[] | undefined {
  const list = firstParameterList(header);
  if (list === undefined) return undefined;
  const ofParam = PARAM_NAME_READERS[family] ?? lastIdentifierParamNames;
  return splitTopLevel(list).flatMap((param) => (param.trim() ? ofParam(param) : []));
}

const GO_TYPE_KEYWORDS = new Set(["chan", "func", "interface", "struct", "map", "<-"]);
const PARAM_NAME_READERS: Partial<Record<SourceLanguageFamily, (param: string) => string[]>> = {
  js: jsParamNames,
  python: pythonParamNames,
  go: goParamNames,
  rust: rustParamNames,
};

// ── Rules ────────────────────────────────────────────────────────────────────────

interface CompiledRule {
  rule: InvariantRule;
  in: (path: string) => boolean;
  from?: (imp: ImportRef) => boolean;
  fromRaw?: string;
  wrapper?: (imp: ImportRef) => boolean;
  /** `receiver.name` is split; a plain `name` matches member calls too. */
  call?: { name: string; receiver?: string };
  exportPattern?: RegExp;
}

function compileRules(rules: readonly InvariantRule[]): CompiledRule[] {
  return rules.map((rule) => {
    const parts = rule.call?.split(".");
    return {
      rule,
      in: pathMatcher(rule.in),
      ...(rule.from !== undefined ? { from: moduleMatcher(rule.from), fromRaw: rule.from } : {}),
      ...(rule.pattern !== undefined ? { exportPattern: new RegExp(rule.pattern) } : {}),
      ...(rule.wrapper !== undefined ? { wrapper: moduleMatcher(rule.wrapper) } : {}),
      ...(rule.call !== undefined
        ? { call: parts?.length === 2 ? { name: parts[1]!, receiver: parts[0]! } : { name: rule.call } }
        : {}),
    };
  });
}

const DEFAULT_EXPLANATION: Record<InvariantKind, (rule: InvariantRule) => string> = {
  forbidImport: (rule) => `files matching "${rule.in}" do not import "${rule.from}"`,
  forbidCallInPath: (rule) => `files matching "${rule.in}" do not call "${rule.receiverType ? `${rule.receiverType}.${rule.call}` : rule.call}"${rule.from ? ` from "${rule.from}"` : ""}`,
  requireWrapper: (rule) => `in files matching "${rule.in}", "${rule.call}" is only called through "${rule.wrapper}"`,
  signatureFreeze: (rule) => `the parameter list of "${rule.symbol}" is frozen`,
  forbidExport: (rule) => `files matching "${rule.in}" do not export ${rule.symbol ? `"${rule.symbol}"` : `symbols matching /${rule.pattern}/`}`,
};

function violation(rule: InvariantRule, file: string, key: string, fact: string, line?: number): InvariantViolation {
  return {
    ruleId: rule.id, kind: rule.kind, file, key, introduced: true,
    message: `${fact} — ${rule.message ?? DEFAULT_EXPLANATION[rule.kind](rule)}`,
    ...(line !== undefined ? { line } : {}),
  };
}

/** The name a local binding was imported under (`launch` was imported as `spawn`). */
function importedNameOf(imports: ImportRef[], local: string): string | undefined {
  for (const imp of imports) {
    const found = imp.bindings.find((item) => item.local === local);
    if (found) return found.imported;
  }
  return undefined;
}

/**
 * The name the called function has where it comes from. A plain `launch(cmd)` is `spawn`
 * when `launch` was imported as `spawn`; a member call keeps the member's own name.
 */
function sourceNameOf(call: CallRef, imports: ImportRef[]): string {
  if (call.receiver !== undefined) return call.name;
  const imported = importedNameOf(imports, call.name);
  return imported !== undefined && imported !== "default" ? imported : call.name;
}

/**
 * The call matches the rule's name, its receiver when one is required, and its module when
 * one is given. An alias (`launch` for `spawn`) can only be followed together with `from`:
 * the module is what says which `spawn` is meant.
 */
function declaredLocalReceiverType(lines: readonly string[], receiver: string): string | undefined {
  const escaped = receiver.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const typeRe = new RegExp(
    `\\b(?:const|let|var)\\s+${escaped}\\s*:\\s*([A-Za-z_$][A-Za-z0-9_$]*)|` +
      `\\b(?:const|let|var)\\s+${escaped}\\s*=\\s*new\\s+([A-Za-z_$][A-Za-z0-9_$]*)|` +
      `\\b${escaped}\\s*:\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\s*[,)]`
  );
  for (const line of lines) {
    const m = line.match(typeRe);
    if (m) return m[1] ?? m[2] ?? m[3];
  }
  return undefined;
}

function moduleMatchesResolvedFile(fromPattern: string, resolvedFile: string): boolean {
  const normFile = resolvedFile.replace(/\\/g, "/").replace(/^\.\//, "");
  const normPat = fromPattern.replace(/\\/g, "/").replace(/^\.\//, "");
  if (normFile === normPat) return true;
  if (normPat.includes("*")) return pathMatcher(normPat)(normFile);
  return normFile.replace(/\.[^.]+$/, "") === normPat.replace(/\.[^.]+$/, "");
}

function callMatches(
  compiled: CompiledRule,
  call: CallRef,
  imports: ImportRef[],
  relPath: string,
  lines: readonly string[],
  semanticIndex?: SemanticIndex,
): boolean {
  const wanted = compiled.call!;
  const wantedReceiverType = compiled.rule.receiverType;

  // Semantic receiverType check: match `x.method()` ONLY when `x` has type `receiverType`
  if (wantedReceiverType) {
    if (call.name !== wanted.name || !call.receiver) return false;
    if (semanticIndex) {
      const resolved = semanticIndex.resolveCall(relPath, {
        callee: `${call.receiver}.${call.name}`,
        line: call.line,
        argsCount: 0,
      });
      if (
        resolved.confidence >= SEMANTIC_CONFIDENCE_MIN &&
        resolved.parentClass === wantedReceiverType
      ) {
        return true;
      }
    }
    const localType = declaredLocalReceiverType(lines, call.receiver);
    return localType === wantedReceiverType;
  }

  if (wanted.receiver !== undefined && call.receiver !== wanted.receiver) return false;
  const aliased = call.receiver === undefined && call.name !== wanted.name;
  if (aliased && (!compiled.from || importedNameOf(imports, call.name) !== wanted.name)) {
    if (semanticIndex && compiled.fromRaw) {
      const resolved = semanticIndex.resolveCall(relPath, { callee: call.name, line: call.line, argsCount: 0 });
      if (
        resolved.confidence >= SEMANTIC_CONFIDENCE_MIN &&
        resolved.targetFile &&
        resolved.targetSymbol === wanted.name &&
        moduleMatchesResolvedFile(compiled.fromRaw, resolved.targetFile)
      ) {
        return true;
      }
    }
    return false;
  }
  if (call.receiver !== undefined && call.name !== wanted.name) return false;
  if (!compiled.from) return true;
  const local = call.receiver ?? call.name;
  const directImportMatch = imports.some(
    (imp) => compiled.from!(imp) && imp.bindings.some((item) => item.local === local)
  );
  if (directImportMatch) return true;

  // Semantic barrel re-export resolution: catches calls imported via an intermediate barrel file!
  if (semanticIndex && compiled.fromRaw) {
    const callee = call.receiver ? `${call.receiver}.${call.name}` : call.name;
    const resolved = semanticIndex.resolveCall(relPath, { callee, line: call.line, argsCount: 0 });
    if (
      resolved.confidence >= SEMANTIC_CONFIDENCE_MIN &&
      resolved.targetFile &&
      moduleMatchesResolvedFile(compiled.fromRaw, resolved.targetFile)
    ) {
      return true;
    }
  }
  return false;
}

interface FileFacts {
  analysis: FileAstAnalysis;
  imports: ImportRef[];
  calls: CallRef[];
  lines: string[];
}

/**
 * What the rules read in one file. The index already holds the AST of every file on disk,
 * so callers pass that analysis in instead of parsing again; only content that is not on
 * disk yet (what `gf_edit` is about to write) is parsed here.
 */
function factsFromAst(
  relPath: string,
  content: string,
  analysis: FileAstAnalysis,
  compiled: readonly CompiledRule[],
  knownFiles: () => ReadonlySet<string>,
): FileFacts {
  const family = sourceLanguageFamily(relPath);
  // CommonJS `require()` and dynamic `import()` are calls in the AST; reading them off the
  // text is only worth it for a rule about imports.
  const needsDynamicImports = compiled.some((item) => item.in(relPath) && item.rule.kind === "forbidImport");
  return {
    analysis,
    imports: importRefs(analysis, relPath, family, knownFiles, needsDynamicImports ? content : undefined),
    calls: callRefs(analysis),
    lines: content.split(/\r?\n/),
  };
}

function factsOf(relPath: string, content: string, compiled: readonly CompiledRule[], knownFiles: () => ReadonlySet<string>): FileFacts {
  return factsFromAst(relPath, content, analyzeSourceFile(relPath, content), compiled, knownFiles);
}

/**
 * `symbol`'s last top-level declaration. `declared` is false when the symbol exists but has
 * no parameter list (a variable), which is not something `signatureFreeze` can judge.
 */
function declarationOf(facts: FileFacts, relPath: string, symbol: string): { declared: boolean; names: string[]; line: number } | undefined {
  const declarations = facts.analysis.symbols.filter((item) => item.name === symbol && item.parentClass === undefined);
  const last = declarations[declarations.length - 1];
  if (!last) return undefined;
  const bodyStartsLater = last.bodyStartLine !== undefined && last.bodyStartLine > last.line;
  // The header may end on the line the body starts (`): X {`), which is kept when the
  // parameter list would otherwise be cut open.
  const end = last.bodyStartLine !== undefined && last.bodyStartLine >= last.line ? last.bodyStartLine : last.line;
  let header = facts.lines.slice(last.line - 1, end).join(" ");
  if (bodyStartsLater && facts.lines[end] !== undefined && firstParameterList(header) === undefined) header += ` ${facts.lines[end]}`;
  const names = paramNames(header, sourceLanguageFamily(relPath));
  return { declared: names !== undefined, names: names ?? [], line: last.line };
}

function ruleViolations(compiled: CompiledRule, relPath: string, facts: FileFacts, previous?: FileFacts, semanticIndex?: SemanticIndex): InvariantViolation[] {
  const { rule } = compiled;
  const found: InvariantViolation[] = [];
  if (rule.kind === "forbidImport") {
    for (const imp of facts.imports) {
      if (compiled.from!(imp)) found.push(violation(rule, relPath, `import|${imp.module}`, `imports "${imp.module}"`, imp.line));
    }
  } else if (rule.kind === "forbidCallInPath") {
    for (const call of facts.calls) {
      if (callMatches(compiled, call, facts.imports, relPath, facts.lines, semanticIndex)) {
        const label = rule.receiverType ? `${rule.receiverType}.${rule.call}` : rule.call;
        found.push(violation(rule, relPath, `call|${rule.receiverType ?? compiled.call!.receiver ?? ""}.${call.name}`, `calls "${label}"`, call.line));
      }
    }
  } else if (rule.kind === "forbidExport") {
    for (const sym of facts.analysis.symbols) {
      if (!sym.exported) continue;
      const hitExact = rule.symbol !== undefined && sym.name === rule.symbol;
      const hitPattern = compiled.exportPattern !== undefined && compiled.exportPattern.test(sym.name);
      if (hitExact || hitPattern) {
        found.push(violation(rule, relPath, `export|${sym.name}`, `exports forbidden symbol "${sym.name}"`, sym.line));
      }
    }
  } else if (rule.kind === "requireWrapper") {
    // A plain call (`fetch(x)`) is the global or a named import; a member call counts only
    // when its receiver is an imported binding (`http.fetch(x)`, a namespace). A method on
    // anything else (`service.fetch()`), or a binding that merely borrowed the name
    // (`import { request as fetch }`), is another function.
    for (const call of facts.calls) {
      const wanted = compiled.call!;
      if (wanted.receiver !== undefined && call.receiver !== wanted.receiver) continue;
      if (call.receiver === undefined ? sourceNameOf(call, facts.imports) !== wanted.name : call.name !== wanted.name) continue;
      const sources = facts.imports.filter((imp) => imp.bindings.some((item) => item.local === (call.receiver ?? call.name)));
      if (call.receiver !== undefined && sources.length === 0) continue;
      if (!sources.some((imp) => compiled.wrapper!(imp))) {
        found.push(violation(rule, relPath, `call|${call.receiver ?? call.name}`, `calls "${rule.call}" outside "${rule.wrapper}"`, call.line));
      }
    }
  } else {
    const current = declarationOf(facts, relPath, rule.symbol!);
    const frozen = rule.params ?? (previous ? declarationOf(previous, relPath, rule.symbol!)?.names : undefined);
    if (frozen === undefined || (current && !current.declared)) return found;
    if (!current) {
      found.push(violation(rule, relPath, `signature|${rule.symbol}|missing`, `"${rule.symbol}" is no longer declared`));
    } else if (current.names.join(",") !== frozen.join(",")) {
      found.push(violation(rule, relPath, `signature|${rule.symbol}|${current.names.join(",")}`,
        `"${rule.symbol}" now takes (${current.names.join(", ")}) instead of (${frozen.join(", ")})`, current.line));
    }
  }
  return found;
}

function violationsOfFacts(compiled: readonly CompiledRule[], relPath: string, facts: FileFacts, previous?: FileFacts, semanticIndex?: SemanticIndex): InvariantViolation[] {
  return compiled.filter((item) => item.in(relPath)).flatMap((item) => ruleViolations(item, relPath, facts, previous, semanticIndex));
}

/** Whether any rule's `in` covers the file, by path alone: the cheap question before reading a file. */
export function hasApplicableRule(rules: readonly InvariantRule[], relPath: string): boolean {
  const path = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  return SUPPORTED_SOURCE_EXTS.has(extname(path).toLowerCase()) && rules.some((rule) => pathMatcher(rule.in)(path));
}

/**
 * Judge one file against the rules. With `previous` (and without `all`), only what the
 * previous content did not already have is returned.
 */
export function evaluateInvariants(
  rules: readonly InvariantRule[],
  target: InvariantTarget,
  options: InvariantEvaluateOptions = {},
): InvariantViolation[] {
  if (rules.length === 0) return [];
  const knownFiles = options.knownFiles ?? (() => new Set<string>());
  const compiled = compileRules(rules);
  const relPath = target.relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  // Rules are about code. A document may quote an import, but it declares nothing.
  if (!hasApplicableRule(rules, relPath)) return [];
  const previous = target.previous === undefined ? undefined : factsOf(relPath, target.previous, compiled, knownFiles);
  const now = violationsOfFacts(compiled, relPath, factsOf(relPath, target.content, compiled, knownFiles), previous, options.semanticIndex);
  if (previous === undefined) return now;
  const held = new Map<string, number>();
  for (const item of violationsOfFacts(compiled, relPath, previous)) held.set(item.key, (held.get(item.key) ?? 0) + 1);
  const result: InvariantViolation[] = [];
  for (const item of now) {
    const count = held.get(item.key) ?? 0;
    if (count > 0) {
      held.set(item.key, count - 1);
      if (options.all) result.push({ ...item, introduced: false });
    } else {
      result.push(item);
    }
  }
  return result;
}

/** Run every rule over the workspace (or the given files) and report all violations. */
export function evaluateWorkspaceInvariants(
  rootDir: string,
  rules: readonly InvariantRule[],
  options: { files?: readonly string[] } = {},
): WorkspaceInvariantResult {
  if (rules.length === 0) return { violations: [], rules: 0, filesChecked: 0, durationMs: 0, indexMs: 0 };
  const indexStarted = Date.now();
  const index = getWorkspaceAstIndex(rootDir);
  const known = new Set(index.getFiles());
  const indexMs = Date.now() - indexStarted;
  const started = Date.now();
  const knownFiles = () => known;
  const compiled = compileRules(rules);
  let semanticIndex: SemanticIndex | undefined;
  if (rules.some((r) => r.kind === "forbidCallInPath" && (r.from || r.receiverType))) {
    try { semanticIndex = getSemanticIndex(rootDir); } catch { /* AST-only fallback */ }
  }
  const violations: InvariantViolation[] = [];
  let filesChecked = 0;
  for (const file of options.files ?? [...known]) {
    const relPath = file.replace(/\\/g, "/");
    if (!compiled.some((item) => item.in(relPath))) continue;
    const analysis = index.getFileAnalysis(relPath);
    if (!analysis) continue;
    filesChecked += 1;
    violations.push(...violationsOfFacts(compiled, relPath, factsFromAst(relPath, analysis.content, analysis.ast, compiled, knownFiles), undefined, semanticIndex));
  }
  return { violations, rules: rules.length, filesChecked, durationMs: Date.now() - started, indexMs };
}

// ── Local gate ───────────────────────────────────────────────────────────────────

/**
 * Judge the content `gf_edit` is about to write, before anything is written. The file as
 * it is now is the baseline: only a violation this edit introduces counts.
 */
export function checkProposedWrites(rootDir: string, writes: readonly ProposedWrite[], policy: PolicyFile): InvariantCheck {
  if (policy.invariants.length === 0 || writes.length === 0) return { violations: [], blocked: false, notes: [] };
  const index = getWorkspaceAstIndex(rootDir);
  const knownFiles = () => new Set(index.getFiles());
  let semanticIndex: SemanticIndex | undefined;
  if (policy.invariants.some((r) => r.kind === "forbidCallInPath" && (r.from || r.receiverType))) {
    try { semanticIndex = getSemanticIndex(rootDir); } catch { /* AST-only fallback */ }
  }
  const violations = writes.flatMap((write) => evaluateInvariants(policy.invariants, {
    relPath: write.file.replace(/\\/g, "/"), content: write.after, previous: write.before,
  }, { knownFiles, ...(semanticIndex ? { semanticIndex } : {}) }));
  if (violations.length === 0) return { violations, blocked: false, notes: [] };
  const where = (item: InvariantViolation): string => `${item.file}${item.line !== undefined ? `:${item.line}` : ""}`;
  const blocked = policy.enforcement === "strict";
  return {
    violations,
    blocked,
    notes: blocked
      ? [`REJECTED [invariant:${[...new Set(violations.map((item) => item.ruleId))].join(",")}] nothing was written:`,
        ...violations.map((item) => `  - ${where(item)} ${item.message}`)]
      : violations.map((item) => `INVARIANT-WARN [${item.ruleId}] ${where(item)} ${item.message}`),
  };
}
