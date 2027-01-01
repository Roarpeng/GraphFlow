/**
 * GraphFlow 3.3 — Pillar 2A: Blast-Radius Call-Site Micro-Snippets (`blast-radius.ts`)
 *
 * Uses a two-stage pipeline for <50ms workspace-wide call-site discovery across
 * TypeScript/JS, Python, Go, Rust, C/C++, and C#:
 *   Stage 1 (Fast Word-Boundary Pre-filter): Checks if `raw.content` contains
 *           `symbolName` as a whole identifier — `ID_Continue` boundaries, not `\b`,
 *           so `$symbolName` and non-ASCII identifiers are not false positives.
 *   Stage 2 (AST Verification): Parses only the candidate files that pass Stage 1
 *           and extracts exact call sites + 3-line numbered micro-snippets.
 *
 * Semantics:
 *   - Language-scoped: a Rust `cancel` never matches a C++ `cancel` (and vice versa).
 *   - Receiver-aware for methods: `service.cancelOrder(...)`, `this.cancelOrder(...)`,
 *     `OrderService.cancelOrder(...)`, `Engine::cancel(...)` are found through the
 *     imported parent class, not just through a direct import of the method name.
 *   - Receiver-TYPE-aware for methods: a lightweight per-file inference
 *     (`inferReceiverTypeIndex` in ast-engine) maps locals/parameters/fields to declared
 *     types, so `b.cancel()` is NOT counted for `A.cancel` when `b` is known to be a `B`.
 *     Unresolved receivers still fall back to the importer heuristic in other files
 *     (duck typing); in the declaring file, unknown receivers are ignored rather than
 *     attributed to every same-named method.
 *   - Inheritance-aware: `super`/`base` resolve to the parent class, and a subclass receiver
 *     dispatches to an inherited base method only when no class in between overrides it
 *     (`class B extends A` etc. parsed into a workspace parent map).
 *   - Generic/array/nullable annotations are unwrapped to their base type for matching.
 *   - Wildcard imports (`importedNames` containing "*", e.g. C++ `#include`) are never
 *     treated as importing a specific symbol.
 *   - Declaration headers (`bool Engine::cancel(int id);`) are never counted as calls.
 *   - Implicit package scope is narrow: Go = same package directory, C# = same
 *     directory (namespace approximation), C/C++ = same directory or header-stem match.
 *
 * A scoped symbol query (`A.cancel`, `A::cancel`) or the optional `targetParentClass`
 * argument selects one same-named method declaration; otherwise the first declaration wins.
 */

import { basename, dirname } from "node:path";
import {
  createWorkspaceTypeHierarchy,
  inImplicitPackageScope,
  inferReceiverTypeIndex,
  resolveReceiverType,
  resolveRelativeImportPath,
  sourceLanguageFamily,
  splitQualifiedSymbolName,
  stripLineCommentsAndStrings,
  type AstCallSite,
  type AstImport,
  type AstSymbol,
  type FileAstAnalysis,
  type ReceiverTypeIndex,
  type SourceLanguageFamily,
  type WorkspaceTypeHierarchy,
} from "./ast-engine.js";
import { getWorkspaceNameIndex } from "./name-index.js";
import { formatNumberedLines, type getWorkspaceAstIndex } from "./slicer.js";
import {
  getSemanticIndex,
  SEMANTIC_CONFIDENCE_MIN,
  type SemanticResolvedCall,
} from "./semantic-index.js";
import { identifierBoundary, identifierBoundaryRe } from "./identifier-regex.js";

export { createWorkspaceTypeHierarchy, inImplicitPackageScope, type WorkspaceTypeHierarchy };

/**
 * How a counted call site was tied to its target, strongest evidence first (ADR-004):
 *   proven    the semantic index resolved the call target with confidence;
 *   typed     the receiver's static type (inheritance aware) names the method's class;
 *   heuristic a name match backed by an import, a package scope or the same file.
 * `totalCallSites` counts all three; `blastRadius.countTier: "proven"` counts only the first.
 */
export type CallResolution = "proven" | "typed" | "heuristic";

export interface CallSiteSnippet {
  file: string;
  line: number;
  caller?: string;
  argsCount: number;
  snippet: string; // 3-line numbered snippet around the call
  resolution: CallResolution;
}

export interface ImporterSite {
  file: string;
  line: number;
  rawImport: string;
}

export interface SymbolBlastRadius {
  targetFile: string;
  symbolName: string;
  totalCallSites: number;
  callSites: CallSiteSnippet[];
  importers: ImporterSite[];
  /** Call sites per evidence tier; the three add up to `totalCallSites`. */
  provenCallSites: number;
  typedCallSites: number;
  heuristicCallSites: number;
}

function stemOf(relPath: string): string {
  return basename(relPath).replace(/\.[^.]+$/, "").toLowerCase();
}

/**
 * Whether `name` may be bound nearer than any module-level declaration at `line`: a
 * parameter of the enclosing declaration, or a local function, closure, variable or loop
 * variable of that name declared in the scope before the call.
 *
 * The semantic index resolves direct calls by file, import and package scope and does not
 * see local bindings, so its verdict is proof only when nothing local can answer the call.
 * Over-detecting costs a call site its proven status (it stays counted, as heuristic);
 * under-detecting would claim a proof that is not there.
 *
 * `source` holds what this reads in the call's file; see `localBindingSource`.
 */
function isLocallyBound(source: LocalBindingSource, line: number): boolean {
  const { lines, symbols, boundary } = source;
  // The innermost declaration containing the call is the scope; module level starts at line 1.
  const scope = symbols
    .filter((symbol) => symbol.line <= line && symbol.endLine >= line)
    .sort((a, b) => a.endLine - a.line - (b.endLine - b.line))[0];
  const scopeStart = scope?.line ?? 1;

  // 1. A parameter of the enclosing declaration: the balanced parameter list that follows
  //    its name (for Python `bodyStartLine` is already the first body line).
  if (scope) {
    const headerFrom = scope.line - 1;
    const header = lines
      .slice(headerFrom, scope.bodyStartLine ?? scope.line)
      .map((_, offset) => source.code(headerFrom + offset))
      .join(" ");
    const nameAt = header.search(identifierBoundaryRe(scope.name));
    const open = header.indexOf("(", nameAt < 0 ? 0 : nameAt);
    let depth = 0;
    let parameters = "";
    for (let index = open; open >= 0 && index >= 0 && index < header.length; index += 1) {
      const ch = header[index]!;
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        depth -= 1;
        if (depth === 0) {
          parameters = header.slice(open, index + 1);
          break;
        }
      }
    }
    if (parameters && new RegExp(boundary, "u").test(parameters)) return true;
  }

  // 2. A local binding declared in the scope before the call: a declaration keyword, a
  //    short declaration (`:=`), an assignment, or a loop/`as` binding.
  const last = Math.min(line - 1, lines.length);
  for (let index = scopeStart - 1; index < last; index += 1) {
    if (source.declaredIn(index)) return true;
  }

  // 3. An inline callback whose parameter carries the name (`items.map((name) => name(x))`):
  //    it has no declaration of its own in the symbol table, and its parameter sits on the
  //    call's own line or just above it.
  const windowFrom = Math.max(scopeStart - 1, line - 4);
  const window = lines
    .slice(windowFrom, line)
    .map((_, offset) => source.code(windowFrom + offset))
    .join(" ");
  return new RegExp(`\\([^()]*${boundary}[^()]*\\)\\s*=>`, "u").test(window);
}

/**
 * What `isLocallyBound` reads in one file: its lines, each line with comments and strings
 * stripped on first use, and whether a line declares `name`, tested once. A blast-radius
 * query asks about every call of the name in the file; doing this per call site made it
 * cost call sites x file lines.
 */
function localBindingSource(
  content: string,
  symbols: readonly AstSymbol[],
  name: string,
  family: SourceLanguageFamily
) {
  const lines = content.split(/\r?\n/);
  const comment = family === "python" ? "#" : "//";
  const boundary = identifierBoundary(name);
  const stripped: string[] = [];
  const hits: boolean[] = [];
  const declared = new RegExp(
    `\\b(?:const|let|var|function|class|def|fn|struct|for|as|mut)\\s+(?:mut\\s+)?${boundary}|${boundary}\\s*(?::=|=(?!=))`,
    "u"
  );
  const code = (lineIndex: number): string => {
    const text = stripped[lineIndex] ?? stripLineCommentsAndStrings(lines[lineIndex] ?? "", comment);
    stripped[lineIndex] = text;
    return text;
  };
  return {
    lines,
    symbols,
    boundary,
    code,
    declaredIn: (lineIndex: number): boolean => {
      const hit = hits[lineIndex] ?? declared.test(code(lineIndex));
      hits[lineIndex] = hit;
      return hit;
    },
  };
}
type LocalBindingSource = ReturnType<typeof localBindingSource>;

/**
 * A namespace/wildcard import can still expose a symbol through a module member
 * access (`import * as m from "./mod"; m.foo()` or `#include "engine.h"`).
 * It is never treated as a *specific symbol importer*, but it does make member
 * calls in that file visible when the import resolves to the target file (or,
 * for C/C++, to a header with the same stem).
 */
function isNamespaceImportOfTarget(
  imp: AstImport,
  importerFile: string,
  targetFile: string,
  family: SourceLanguageFamily,
  rootDir: string,
  fileSet: ReadonlySet<string>
): boolean {
  // TS `import * as ns from "./mod"` is recorded as `importedNames: ["ns"]`, so the
  // wildcard must also be detected from the raw import statement.
  const isWildcard =
    imp.importedNames.includes("*") || /\bimport\s+\*\s+as\b/.test(imp.raw);
  if (!isWildcard) return false;
  const resolved = resolveRelativeImportPath(rootDir, importerFile, imp.module, fileSet);
  if (resolved) {
    if (resolved === targetFile) return true;
    if (family === "c" && stemOf(resolved) === stemOf(targetFile)) return true;
  }
  if (family === "go") {
    // Go imports are package paths, not relative files: compare the package leaf.
    const tail = imp.module.split("/").filter(Boolean).pop();
    if (tail && tail === basename(dirname(targetFile))) return true;
  }
  return false;
}

/**
 * R3: `alias.symbol(...)` where `alias` is an imported module (`import flask`,
 * `import x as flask`, `from . import helpers as h`) must resolve to the module that
 * actually defines `symbol`. Unresolvable aliases stay uncounted (no guessing).
 */
interface ModuleAliasBinding {
  alias: string;
  module: string;
}

function moduleAliasBindings(imp: AstImport, family: SourceLanguageFamily): ModuleAliasBinding[] {
  const raw = imp.raw.trim();
  if (family === "python") {
    const fromMatch = raw.match(/^from\s+([A-Za-z0-9_.]+)\s+import\s+\(?([^)]+)\)?/);
    if (fromMatch) {
      const base = fromMatch[1]!;
      const bindings: ModuleAliasBinding[] = [];
      for (const part of fromMatch[2]!.split(",")) {
        const match = part.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
        if (!match) continue;
        bindings.push({
          alias: match[2] ?? match[1]!,
          module: base.endsWith(".") ? `${base}${match[1]}` : `${base}.${match[1]}`,
        });
      }
      return bindings;
    }
    const directMatch = raw.match(/^import\s+(.+)$/);
    if (!directMatch) return [];
    const bindings: ModuleAliasBinding[] = [];
    for (const part of directMatch[1]!.split(",")) {
      const match = part.trim().match(/^([A-Za-z0-9_.]+)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?$/);
      if (!match) continue;
      bindings.push({
        alias: match[2] ?? match[1]!.split(".").pop()!,
        module: match[1]!,
      });
    }
    return bindings;
  }
  if (family === "js") {
    const namespaceMatch = raw.match(
      /\bimport\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/
    );
    if (namespaceMatch) {
      return [{ alias: namespaceMatch[1]!, module: namespaceMatch[2]! }];
    }
  }
  return [];
}

/** Python absolute imports are package paths; match their file/`__init__.py` suffix. */
function pythonModuleCandidates(moduleSpec: string, fileSet: ReadonlySet<string>): string[] {
  const clean = moduleSpec.replace(/^\.+/, "").replace(/\./g, "/");
  if (!clean) return [];
  const moduleFile = `${clean}.py`;
  const initFile = `${clean}/__init__.py`;
  return [...fileSet]
    .filter(
      (relPath) =>
        relPath === moduleFile ||
        relPath.endsWith(`/${moduleFile}`) ||
        relPath === initFile ||
        relPath.endsWith(`/${initFile}`)
    )
    .sort(
      (a, b) =>
        a.split("/").length - b.split("/").length ||
        a.length - b.length ||
        a.localeCompare(b)
    );
}

/**
 * True when `moduleFile` (a package `__init__.py` or a module) re-exports `symbolName`
 * from `targetFile` through an explicit import chain (one or more hops).
 */
function moduleReexportsSymbolFromTarget(
  index: ReturnType<typeof getWorkspaceAstIndex>,
  moduleFile: string,
  symbolName: string,
  targetFile: string,
  fileSet: ReadonlySet<string>,
  depth: number,
  visited: Set<string>
): boolean {
  if (moduleFile === targetFile) return true;
  if (depth <= 0 || visited.has(moduleFile)) return false;
  visited.add(moduleFile);
  const fileData = index.getFileAnalysis(moduleFile);
  if (!fileData) return false;
  for (const imp of fileData.ast.imports) {
    if (!imp.importedNames.includes(symbolName) && !imp.importedNames.includes("*")) continue;
    const resolved = resolveRelativeImportPath(index.rootDir, moduleFile, imp.module, fileSet);
    if (!resolved) continue;
    if (resolved === targetFile) return true;
    if (moduleReexportsSymbolFromTarget(index, resolved, symbolName, targetFile, fileSet, depth - 1, visited)) {
      return true;
    }
  }
  return false;
}

function aliasModuleResolvesToTarget(
  index: ReturnType<typeof getWorkspaceAstIndex>,
  fromFile: string,
  moduleSpec: string,
  symbolName: string,
  targetFile: string,
  family: SourceLanguageFamily,
  fileSet: ReadonlySet<string>
): boolean {
  const resolved = resolveRelativeImportPath(index.rootDir, fromFile, moduleSpec, fileSet);
  if (resolved) {
    if (resolved === targetFile) return true;
    if (
      moduleReexportsSymbolFromTarget(index, resolved, symbolName, targetFile, fileSet, 5, new Set<string>())
    ) {
      return true;
    }
  }
  // Monorepo/workspace bare package specifier fallback (e.g. "zod/v4" -> packages/zod/src/v4/index.ts)
  if (family === "js" && !moduleSpec.startsWith(".") && !moduleSpec.startsWith("/")) {
    const parts = moduleSpec.split("/").filter(Boolean);
    const subPath = parts.length > 1 ? parts.slice(1).join("/") : "";
    const pkgName = parts[0]!;
    const candidates = [
      ...(subPath ? [
        `packages/${pkgName}/src/${subPath}/index.ts`,
        `packages/${pkgName}/src/${subPath}/external.ts`,
        `packages/${pkgName}/src/${subPath}.ts`,
        `src/${subPath}/index.ts`,
        `src/${subPath}.ts`,
      ] : [
        `packages/${pkgName}/src/index.ts`,
        `src/index.ts`,
      ]),
    ];
    for (const candidate of candidates) {
      if (!fileSet.has(candidate)) continue;
      if (candidate === targetFile) return true;
      if (moduleReexportsSymbolFromTarget(index, candidate, symbolName, targetFile, fileSet, 5, new Set<string>())) {
        return true;
      }
    }
  }
  if (family === "python") {
    for (const candidate of pythonModuleCandidates(moduleSpec, fileSet)) {
      if (candidate === targetFile) return true;
      if (
        moduleReexportsSymbolFromTarget(index, candidate, symbolName, targetFile, fileSet, 3, new Set<string>())
      ) {
        return true;
      }
    }
  }
  return false;
}

/** E6: constructors are not callable symbols, so `this.m()` needs the enclosing class by range. */
function findEnclosingTypeName(ast: FileAstAnalysis, line: number): string | undefined {
  let best: { name: string; span: number } | undefined;
  for (const sym of ast.symbols) {
    if (
      sym.kind !== "class" &&
      sym.kind !== "interface" &&
      sym.kind !== "struct" &&
      sym.kind !== "type" &&
      sym.kind !== "enum"
    ) {
      continue;
    }
    if (line < sym.line || line > sym.endLine) continue;
    const span = sym.endLine - sym.line;
    if (!best || span < best.span) best = { name: sym.name, span };
  }
  return best?.name;
}

export function computeBlastRadius(
  index: ReturnType<typeof getWorkspaceAstIndex>,
  targetFile: string,
  symbolName: string,
  maxCallSites = 6,
  targetParentClass?: string
): SymbolBlastRadius {
  const callSites: CallSiteSnippet[] = [];
  const importers: ImporterSite[] = [];
  let totalCallSites = 0;
  let provenCallSites = 0;
  let typedCallSites = 0;
  let heuristicCallSites = 0;

  // A scoped query (`A.cancel`) or an explicit parent-class argument selects one of
  // several same-named method declarations in the target file.
  const parsedQuery = splitQualifiedSymbolName(symbolName);
  const effectiveSymbolName = parsedQuery.member;
  const parentClassHint = targetParentClass ?? parsedQuery.container;

  const wordRe = identifierBoundaryRe(effectiveSymbolName);
  const targetFamily = sourceLanguageFamily(targetFile);
  const fileSet = index.getFileSet();
  const targetAst = index.getFileAnalysis(targetFile)?.ast;
  const targetSymbol =
    parentClassHint !== undefined
      ? targetAst?.symbols.find(
          (s) => s.name === effectiveSymbolName && s.parentClass === parentClassHint
        )
      : targetAst?.symbols.find((s) => s.name === effectiveSymbolName);
  // An explicit `Class.method` query that does not exist in the target file has no callers.
  if (parentClassHint !== undefined && !targetSymbol) {
    return { targetFile, symbolName, totalCallSites: 0, callSites: [], importers: [], provenCallSites: 0, typedCallSites: 0, heuristicCallSites: 0 };
  }
  // Method-level analysis is keyed off the declaration's `parentClass`.
  const parentClass = targetSymbol?.parentClass ?? parentClassHint;
  const isMethodTarget = Boolean(parentClass);
  // Inheritance-aware matching for method receivers (`B extends A` -> inherited A methods).
  // Built lazily and, when the semantic index is available, from the class parents it
  // already holds — otherwise the hierarchy reads every source file in the workspace.
  let hierarchyRef: ReturnType<typeof createWorkspaceTypeHierarchy> | null | undefined;
  const getHierarchy = (): ReturnType<typeof createWorkspaceTypeHierarchy> | undefined => {
    if (!isMethodTarget) return undefined;
    if (hierarchyRef !== undefined) return hierarchyRef ?? undefined;
    const semantic = getSemantic();
    try {
      hierarchyRef = semantic ? semantic.getHierarchy() : createWorkspaceTypeHierarchy(index);
    } catch {
      hierarchyRef = null;
    }
    return hierarchyRef ?? undefined;
  };

  // Prefer semantic call-target resolution when it can prove an answer; unresolved calls fall
  // back to the per-file heuristics below (guards/scoping remain unchanged either way).
  // The local-binding check reads a file once however many of its calls it is asked about.
  const localSources = new Map<FileAstAnalysis, LocalBindingSource>();
  let semanticIndexRef: ReturnType<typeof getSemanticIndex> | null | undefined;
  const getSemantic = (): ReturnType<typeof getSemanticIndex> | undefined => {
    if (semanticIndexRef !== undefined) return semanticIndexRef ?? undefined;
    try {
      semanticIndexRef = getSemanticIndex(index.rootDir);
    } catch {
      semanticIndexRef = null;
    }
    return semanticIndexRef ?? undefined;
  };
  const isResolvedCallToTarget = (
    relPath: string,
    fileData: { content: string; ast: FileAstAnalysis },
    call: AstCallSite
  ): boolean | undefined => {
    const semantic = getSemantic();
    if (!semantic) return undefined;
    let resolved: SemanticResolvedCall;
    try {
      resolved = semantic.resolveCall(relPath, call);
    } catch {
      return undefined;
    }
    if (!resolved.targetFile || !resolved.targetSymbol) return undefined;
    // Weak global-unique guesses are not authoritative; they fall back to the heuristic
    // guards below (e.g. a same-named symbol in another directory must not leak across
    // package/include boundaries).
    if (resolved.confidence < SEMANTIC_CONFIDENCE_MIN) return undefined;
    const matchesTarget =
      resolved.targetFile === targetFile &&
      resolved.targetSymbol === effectiveSymbolName &&
      (!isMethodTarget || (resolved.parentClass ?? "") === parentClass);
    // A mismatch stays authoritative. A match on a direct call is proof only when nothing
    // local — a parameter, a closure, a variable — can answer the call instead; then the
    // call is left to the weaker tiers, which can only under-claim.
    if (!matchesTarget) return false;
    if (call.member) return true;
    let source = localSources.get(fileData.ast);
    if (!source) {
      source = localBindingSource(fileData.content, fileData.ast.symbols, call.callee, targetFamily);
      localSources.set(fileData.ast, source);
    }
    return isLocallyBound(source, call.line) ? undefined : true;
  };

  // Prioritize production files ahead of tests/ and benchmarks/
  const allFiles = [...index.getFiles()].sort((a, b) => {
    const aProd = a.startsWith("tests/") || a.startsWith("benchmarks/") ? 1 : 0;
    const bProd = b.startsWith("tests/") || b.startsWith("benchmarks/") ? 1 : 0;
    return aProd - bProd || a.localeCompare(b);
  });

  // Candidate filter without reading sources: the persisted name index knows which
  // identifiers each file mentions. A certain "no" skips the file; anything unknown falls
  // back to the byte scan below.
  const nameIndex = getWorkspaceNameIndex(index.rootDir, index);

  for (const relPath of allFiles) {
    // Tests/benchmarks are still scanned so `totalCallSites` is the real count; only
    // their snippets are withheld once the display quota is full (below).
    // Never match across language families (identifier names collide frequently).
    if (sourceLanguageFamily(relPath) !== targetFamily) continue;

    if (relPath !== targetFile) {
      const mentions = nameIndex.mentions(relPath, effectiveSymbolName);
      if (mentions === false) continue;
      if (mentions === undefined) {
        const raw = index.getRawFile(relPath);
        if (!raw || !wordRe.test(raw.content)) continue;
      }
    }

    const fileData = index.getFileAnalysis(relPath);
    if (!fileData) continue;

    const isSameFile = relPath === targetFile;
    const samePackageScope = !isSameFile && inImplicitPackageScope(targetFile, relPath, targetFamily);

    // Explicit symbol/class imports only — a wildcard import imports nothing specific.
    const matchingImport = fileData.ast.imports.find((imp) =>
      imp.importedNames.includes(effectiveSymbolName)
    );
    const classImport = parentClass
      ? fileData.ast.imports.find((imp) => imp.importedNames.includes(parentClass))
      : undefined;
    const namespaceImport = fileData.ast.imports.find((imp) =>
      isNamespaceImportOfTarget(imp, relPath, targetFile, targetFamily, index.rootDir, fileSet)
    );

    // R3: module-alias receivers (`flask.url_for`, `h.foo` after `from . import helpers as h`).
    // Only aliases whose module actually defines/re-exports the target symbol are accepted.
    let moduleAliasReceivers: Set<string> | undefined;
    const getModuleAliasReceivers = (): Set<string> => {
      if (moduleAliasReceivers) return moduleAliasReceivers;
      const aliases = new Set<string>();
      if (!isMethodTarget) {
        for (const imp of fileData.ast.imports) {
          for (const binding of moduleAliasBindings(imp, targetFamily)) {
            if (
              aliasModuleResolvesToTarget(
                index,
                relPath,
                binding.module,
                effectiveSymbolName,
                targetFile,
                targetFamily,
                fileSet
              )
            ) {
              aliases.add(binding.alias);
            }
          }
        }
      }
      moduleAliasReceivers = aliases;
      return aliases;
    };

    // R3 (Python): `current_app.url_for(...)` binds an imported proxy name, not a module
    // alias. Accept it only when that import lives in the target's own package.
    let pythonProxyReceivers: Set<string> | undefined;
    const getPythonProxyReceivers = (): Set<string> => {
      if (pythonProxyReceivers) return pythonProxyReceivers;
      const receivers = new Set<string>();
      if (targetFamily === "python" && !isMethodTarget) {
        const targetDir = dirname(targetFile);
        for (const imp of fileData.ast.imports) {
          const resolved =
            resolveRelativeImportPath(index.rootDir, relPath, imp.module, fileSet) ??
            pythonModuleCandidates(imp.module, fileSet)[0];
          if (!resolved || dirname(resolved) !== targetDir) continue;
          for (const name of imp.importedNames) {
            if (name !== "*") receivers.add(name);
          }
        }
      }
      pythonProxyReceivers = receivers;
      return receivers;
    };

    // Receiver-type inference is only needed for receiver-aware method matching.
    let receiverIndex: ReceiverTypeIndex | undefined;
    const getReceiverIndex = (): ReceiverTypeIndex => {
      if (!receiverIndex) {
        receiverIndex = inferReceiverTypeIndex(relPath, fileData.content, fileData.ast);
      }
      return receiverIndex;
    };

    if (!isSameFile) {
      const importerImport = matchingImport ?? classImport;
      if (importerImport) {
        importers.push({
          file: relPath,
          line: importerImport.line,
          rawImport: importerImport.raw,
        });
      }
    }

    // For a method, resolve the receiver's inferred static type when possible:
    //   known & mismatched -> never a caller of this symbol; known & matching -> caller;
    //   unknown -> declaring file: ignore (fixes A/B same-name false positives),
    //              other file: existing importer heuristic (duck-typed receivers).
    // The result is the evidence tier of the call; `undefined` means "not a caller".
    const resolutionOf = (call: AstCallSite): CallResolution | undefined => {
      // A proven semantic target is authoritative (match or mismatch); only unresolved calls
      // fall to the two weaker tiers below.
      const semanticVerdict = isResolvedCallToTarget(relPath, fileData, call);
      if (semanticVerdict !== undefined) return semanticVerdict ? "proven" : undefined;
      if (!isMethodTarget) {
        if (isSameFile || Boolean(matchingImport) || Boolean(namespaceImport) || samePackageScope) {
          return "heuristic";
        }
        if (call.member && call.receiver) {
          if (getModuleAliasReceivers().has(call.receiver)) return "heuristic";
          if (getPythonProxyReceivers().has(call.receiver)) return "heuristic";
        }
        return undefined;
      }
      if (call.member) {
        let receiverType = resolveReceiverType(call, fileData.ast, getReceiverIndex());
        // E6: a constructor is not an AstSymbol, so `this.merge()` inside it has no
        // enclosing callable. Fall back to the enclosing class by line range.
        if (
          receiverType === undefined &&
          (call.receiver === "this" ||
            call.receiver === "self" ||
            call.receiver === "cls" ||
            call.receiver === "Self")
        ) {
          receiverType = findEnclosingTypeName(fileData.ast, call.line);
        }
        if (receiverType !== undefined) {
          // Inheritance-aware: a subclass receiver may dispatch to an inherited base method
          // only when no intermediate class overrides it; `super`/`base` resolve to the parent.
          const hierarchy = getHierarchy();
          const compatible = hierarchy
            ? hierarchy.isCompatibleReceiver(receiverType, parentClass!, effectiveSymbolName)
            : receiverType === parentClass;
          return compatible ? "typed" : undefined;
        }
        if (
          call.receiver === "this" ||
          call.receiver === "self" ||
          call.receiver === "cls" ||
          call.receiver === "Self" ||
          call.receiver === "super" ||
          call.receiver === "base"
        ) {
          return undefined;
        }
        if (isSameFile) return undefined;
        return Boolean(classImport) ||
          Boolean(matchingImport) ||
          Boolean(namespaceImport) ||
          samePackageScope
          ? "heuristic"
          : undefined;
      }
      // Direct (non-member) calls keep the previous behaviour.
      return isSameFile || Boolean(matchingImport) || Boolean(namespaceImport) || samePackageScope
        ? "heuristic"
        : undefined;
    };

    const fileCalls: Array<{ call: AstCallSite; resolution: CallResolution }> = [];
    for (const call of fileData.ast.calls) {
      if (call.callee !== effectiveSymbolName || call.isDeclaration) continue;
      const resolution = resolutionOf(call);
      if (resolution !== undefined) fileCalls.push({ call, resolution });
    }
    if (fileCalls.length > 0) {
      const lines = fileData.content.split(/\r?\n/);
      for (const { call, resolution } of fileCalls) {
        totalCallSites += 1;
        if (resolution === "proven") provenCallSites += 1;
        else if (resolution === "typed") typedCallSites += 1;
        else heuristicCallSites += 1;
        if (callSites.length < maxCallSites) {
          const startL = Math.max(1, call.line - 1);
          const endL = Math.min(lines.length, call.line + 1);
          callSites.push({
            file: relPath,
            line: call.line,
            ...(call.caller ? { caller: call.caller } : {}),
            argsCount: call.argsCount,
            snippet: formatNumberedLines(lines, startL, endL),
            resolution,
          });
        }
      }
    }
  }

  return {
    targetFile,
    symbolName,
    totalCallSites,
    callSites,
    importers: importers.slice(0, maxCallSites),
    provenCallSites,
    typedCallSites,
    heuristicCallSites,
  };
}

export function formatBlastRadiusText(blast: SymbolBlastRadius): string {
  if (blast.totalCallSites === 0 && blast.importers.length === 0) {
    return `// [Blast Radius] 0 external callers/importers for ${blast.symbolName}`;
  }

  const lines: string[] = [];
  if (blast.totalCallSites > 0) {
    const shown = blast.callSites.length;
    const more = blast.totalCallSites > shown ? ` (showing ${shown}/${blast.totalCallSites})` : "";
    lines.push(`// [Blast Radius: ${blast.totalCallSites} call site(s)${more}]`);
    lines.push(`// [Evidence] proven ${blast.provenCallSites} / typed ${blast.typedCallSites} / heuristic ${blast.heuristicCallSites}`);
    for (const site of blast.callSites) {
      const inFn = site.caller ? ` in ${site.caller}()` : "";
      lines.push(`// -> ${site.file}:${site.line}${inFn} [args=${site.argsCount}]`);
      lines.push(site.snippet);
    }
  } else if (blast.importers.length > 0) {
    lines.push(`// [Blast Radius: imported by ${blast.importers.length} file(s)]`);
    for (const imp of blast.importers) {
      lines.push(`// -> ${imp.file}:${imp.line}: ${imp.rawImport}`);
    }
  }

  return lines.join("\n");
}
