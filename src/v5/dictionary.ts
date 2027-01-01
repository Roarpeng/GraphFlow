/**
 * GraphFlow v5.0 — Layer 0: Repository-Level Short-Code Dictionary (`src/v5/dictionary.ts`)
 *
 * Assigns compact `@0`, `@1`, ... short codes to high-frequency file paths and symbol names
 * inside a repository. Encoding and decoding are 100% lossless (literal `@<digits>` tokens
 * are escaped via `@@` before substitution and restored during decode).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getWorkspaceAstIndex } from "../slicer.js";
import { ensureGraphflowDir } from "../graphflow-dir.js";

export interface ShortCodeDict {
  version: 1;
  rootHash?: string;
  builtAt: string;
  /** code (e.g. "@0") -> original path or symbol */
  decodeMap: Record<string, string>;
  /** original path or symbol -> code (e.g. "@0") */
  encodeMap: Record<string, string>;
}

export interface DictStats {
  entryCount: number;
  pathEntries: number;
  symbolEntries: number;
  rawBytes: number;
  encodedBytes: number;
  reductionPct: number;
}

const DICT_FILE_NAME = "v5_dict.json";
const MAX_ENTRIES = 128;

export function buildDictionary(rootDir: string, maxEntries = MAX_ENTRIES): ShortCodeDict {
  const index = getWorkspaceAstIndex(rootDir);
  const pathScores = new Map<string, number>();
  const symbolScores = new Map<string, number>();

  for (const rel of index.getFiles()) {
    const ast = index.getFileAnalysis(rel)?.ast;
    if (!ast) continue;
    // Higher score for longer paths and files imported/containing more symbols
    const symbolWeight = Math.max(1, ast.symbols.length);
    if (rel.length >= 8) {
      pathScores.set(rel, (pathScores.get(rel) ?? 0) + symbolWeight + Math.floor(rel.length / 8));
    }
    for (const imp of ast.imports) {
      if (imp.module && imp.module.length >= 8) {
        pathScores.set(imp.module, (pathScores.get(imp.module) ?? 0) + 3);
      }
    }
    for (const sym of ast.symbols) {
      if (sym.name.length >= 7) {
        symbolScores.set(sym.name, (symbolScores.get(sym.name) ?? 0) + (sym.exported ? 4 : 1));
      }
    }
    for (const call of ast.calls) {
      if (call.callee.length >= 7) {
        symbolScores.set(call.callee, (symbolScores.get(call.callee) ?? 0) + 1);
      }
    }
  }

  const rankedPaths = [...pathScores.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, Math.floor(maxEntries * 0.5))
    .map(([k]) => k);

  const rankedSymbols = [...symbolScores.entries()]
    .sort((a, b) => b[1] - a[1] || b[0].length - a[0].length)
    .slice(0, maxEntries - rankedPaths.length)
    .map(([k]) => k);

  const decodeMap: Record<string, string> = {};
  const encodeMap: Record<string, string> = {};
  let idx = 0;

  for (const value of [...rankedPaths, ...rankedSymbols]) {
    const code = `@${idx}`;
    // Only assign if code is strictly shorter than the token it replaces
    if (value.length <= code.length + 1) continue;
    if (encodeMap[value]) continue;
    decodeMap[code] = value;
    encodeMap[value] = code;
    idx += 1;
    if (idx >= maxEntries) break;
  }

  return {
    version: 1,
    builtAt: new Date().toISOString(),
    decodeMap,
    encodeMap,
  };
}

export function saveDictionary(rootDir: string, dict: ShortCodeDict): string {
  const dir = ensureGraphflowDir(rootDir);
  const filePath = join(dir, DICT_FILE_NAME);
  writeFileSync(filePath, JSON.stringify(dict, null, 2) + "\n", "utf8");
  return filePath;
}

export function loadDictionary(rootDir: string): ShortCodeDict | null {
  const filePath = join(rootDir, ".graphflow", DICT_FILE_NAME);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as ShortCodeDict;
    if (parsed && parsed.version === 1 && parsed.decodeMap && parsed.encodeMap) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function loadOrBuildDictionary(rootDir: string, forceRebuild = false): ShortCodeDict {
  if (!forceRebuild) {
    const existing = loadDictionary(rootDir);
    if (existing) return existing;
  }
  const built = buildDictionary(rootDir);
  try {
    saveDictionary(rootDir, built);
  } catch {
    // Non-fatal in read-only workspaces
  }
  return built;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Losslessly encodes text using `dict`:
 * 1. Escapes any existing `@` before digits (and `@@` itself) using `@@` doubling.
 * 2. Replaces longest dictionary keys first so nested paths/symbols do not collide.
 */
export function encodeWithDict(text: string, dict: ShortCodeDict): string {
  if (!text) return text;
  // Step 1: Escape literal `@` so decoded `@0` is unambiguous
  let out = text.replace(/@/g, "@@");
  // Step 2: Sort keys longest-first for greedy non-overlapping substitution
  const keys = Object.keys(dict.encodeMap).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (!out.includes(key)) continue;
    const code = dict.encodeMap[key]!;
    if (key.includes("/") || key.includes(".")) {
      // Path token: literal match
      out = out.split(key).join(code);
    } else {
      // Symbol token: word-boundary match (avoid corrupting substrings)
      const re = new RegExp(`(?<![A-Za-z0-9_$@])${escapeRegExp(key)}(?![A-Za-z0-9_$])`, "g");
      out = out.replace(re, code);
    }
  }
  return out;
}

/**
 * Losslessly reverses `encodeWithDict`.
 */
export function decodeWithDict(encoded: string, dict: ShortCodeDict): string {
  if (!encoded) return encoded;
  // Single-pass scan distinguishes escaped `@@` (literal `@`) from `@<digits>` codes.
  return encoded.replace(/@@|@(\d+)/g, (match, digits: string | undefined) => {
    if (match === "@@") return "@";
    const code = `@${digits}`;
    return Object.prototype.hasOwnProperty.call(dict.decodeMap, code) ? dict.decodeMap[code]! : match;
  });
}

export function measureDictCompression(text: string, dict: ShortCodeDict): DictStats {
  const encoded = encodeWithDict(text, dict);
  const rawBytes = Buffer.byteLength(text, "utf8");
  const encodedBytes = Buffer.byteLength(encoded, "utf8");
  const entries = Object.values(dict.decodeMap);
  const pathEntries = entries.filter((v) => v.includes("/") || v.includes(".")).length;
  const symbolEntries = entries.length - pathEntries;
  const reductionPct = rawBytes > 0 ? Number((((rawBytes - encodedBytes) / rawBytes) * 100).toFixed(1)) : 0;
  return {
    entryCount: entries.length,
    pathEntries,
    symbolEntries,
    rawBytes,
    encodedBytes,
    reductionPct,
  };
}
