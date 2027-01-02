/**
 * GraphFlow v5.0 — Layer 3: Content-Addressed Isomorphic Macro Cache (`src/v5/macro-cache.ts`)
 *
 * Abstracts verified AST micro-instructions into parameterized structural templates persisted in
 * `.graphflow/v5_macros.json`. Enables 0-LLM-token reuse when the same structural transformation
 * repeats across new files or symbols.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ensureGraphflowDir } from "../graphflow-dir.js";
import type { MicroOp } from "./ir-codec.js";

export interface MacroTemplate {
  fingerprint: string;
  opKind: MicroOp["op"];
  /** Parameterized JSON template with `$file`, `$symbol`, etc. */
  template: Record<string, unknown>;
  /** Keys required to instantiate the template */
  slots: string[];
  hitCount: number;
  createdAt: string;
  lastUsedAt: string;
}

interface MacroStore {
  version: 1;
  macros: Record<string, MacroTemplate>;
}

const MACRO_FILE_NAME = "v5_macros.json";

const SLOT_FIELDS = [
  "file",
  "symbol",
  "paramName",
  "paramType",
  "defaultValue",
  "fromModule",
  "renameTo",
  "condition",
  "returnExpr",
  "testName",
  "newCode",
  "oldCode",
  "content",
  "code",
  "afterLine",
] as const;

export function abstractMicroOp(op: MicroOp): {
  fingerprint: string;
  template: Record<string, unknown>;
  slots: string[];
} {
  const template: Record<string, unknown> = { op: op.op };
  const slots: string[] = [];
  const obj = op as unknown as Record<string, unknown>;

  for (const field of SLOT_FIELDS) {
    if (field in obj && obj[field] !== undefined) {
      template[field] = `$${field}`;
      slots.push(field);
    }
  }
  if ("isType" in obj && typeof obj.isType === "boolean") {
    template.isType = obj.isType;
  }
  if ("bodyPatch" in obj && obj.bodyPatch && typeof obj.bodyPatch === "object") {
    template.bodyPatch = { anchor: "$bodyPatchAnchor", replaceWith: "$bodyPatchReplaceWith" };
    slots.push("bodyPatchAnchor", "bodyPatchReplaceWith");
  }

  const shape = JSON.stringify({ op: op.op, slots: [...slots].sort(), isType: template.isType ?? null });
  const fingerprint = `m_${createHash("sha256").update(shape).digest("hex").slice(0, 12)}`;
  return { fingerprint, template, slots };
}

function loadStore(rootDir: string): MacroStore {
  const fp = join(rootDir, ".graphflow", MACRO_FILE_NAME);
  if (!existsSync(fp)) return { version: 1, macros: {} };
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8")) as MacroStore;
    if (parsed && parsed.version === 1 && parsed.macros && typeof parsed.macros === "object") {
      return parsed;
    }
  } catch {
    // Ignore corrupt cache and start clean
  }
  return { version: 1, macros: {} };
}

function saveStore(rootDir: string, store: MacroStore): void {
  const dir = ensureGraphflowDir(rootDir);
  writeFileSync(join(dir, MACRO_FILE_NAME), JSON.stringify(store, null, 2) + "\n", "utf8");
}

export function recordVerifiedMacro(rootDir: string, op: MicroOp): MacroTemplate {
  return recordVerifiedMacrosBatch(rootDir, [op])[0]!;
}

/** Batch-record N verified macros with a single JSON load and single disk write. */
export function recordVerifiedMacrosBatch(rootDir: string, ops: MicroOp[]): MacroTemplate[] {
  if (ops.length === 0) return [];
  const store = loadStore(rootDir);
  const now = new Date().toISOString();
  const recorded: MacroTemplate[] = [];
  for (const op of ops) {
    const { fingerprint, template, slots } = abstractMicroOp(op);
    const existing = store.macros[fingerprint];
    const entry: MacroTemplate = existing
      ? { ...existing, hitCount: existing.hitCount + 1, lastUsedAt: now }
      : {
          fingerprint,
          opKind: op.op,
          template,
          slots,
          hitCount: 1,
          createdAt: now,
          lastUsedAt: now,
        };
    store.macros[fingerprint] = entry;
    recorded.push(entry);
  }
  try {
    saveStore(rootDir, store);
  } catch {
    // Non-fatal in read-only workspaces
  }
  return recorded;
}

export function listMacros(rootDir: string): MacroTemplate[] {
  const store = loadStore(rootDir);
  return Object.values(store.macros).sort((a, b) => b.hitCount - a.hitCount);
}

export function matchMacro(
  rootDir: string,
  opKindOrFingerprint: string,
  bindings: Record<string, unknown>
): { matched: MacroTemplate; op: MicroOp } | null {
  const store = loadStore(rootDir);
  let macro = store.macros[opKindOrFingerprint];
  if (!macro) {
    macro = Object.values(store.macros).find((m) => m.opKind === opKindOrFingerprint);
  }
  if (!macro) return null;

  const concrete: Record<string, unknown> = { op: macro.opKind };
  for (const [k, v] of Object.entries(macro.template)) {
    if (k === "op") continue;
    if (k === "bodyPatch" && v && typeof v === "object") {
      if (bindings.bodyPatch && typeof bindings.bodyPatch === "object") {
        concrete.bodyPatch = bindings.bodyPatch;
      } else if (
        typeof bindings.bodyPatchAnchor === "string" &&
        typeof bindings.bodyPatchReplaceWith === "string"
      ) {
        concrete.bodyPatch = {
          anchor: bindings.bodyPatchAnchor,
          replaceWith: bindings.bodyPatchReplaceWith,
        };
      }
      continue;
    }
    if (typeof v === "string" && v.startsWith("$")) {
      const slotName = v.slice(1);
      if (!(slotName in bindings)) return null;
      concrete[k] = bindings[slotName];
    } else {
      concrete[k] = v;
    }
  }

  macro.hitCount += 1;
  macro.lastUsedAt = new Date().toISOString();
  try {
    saveStore(rootDir, store);
  } catch {
    // Non-fatal
  }

  return { matched: macro, op: concrete as unknown as MicroOp };
}

// ── Verified Structural Recipe Auto-Mining & 0-LLM Replay ─────────────────────────

export interface RecipeTemplate {
  id: string;
  normalizedPattern: string;
  canonicalPattern?: string;
  slots: string[];
  templateOps: Array<Record<string, unknown>>;
  hitCount: number;
  createdAt: string;
  lastUsedAt: string;
}

interface RecipeStore {
  version: 1;
  recipes: Record<string, RecipeTemplate>;
}

const RECIPE_FILE_NAME = "v5_recipes.json";
const RECIPE_SLOT_KEYS = ["fanoutGlob", "file", "symbol", "renameTo", "paramName", "paramType", "fromModule", "condition", "returnExpr"] as const;

function getGlobalRecipesPath(): string {
  const override = process.env.GRAPHFLOW_GLOBAL_RECIPES_PATH?.trim();
  return override || join(homedir(), ".graphflow", RECIPE_FILE_NAME);
}

export function canonicalizeIntent(raw: string): string {
  // Replace Chinese/English synonym phrases with canonical English tokens (preserving identifiers/paths/code)
  let s = raw.trim();
  const pairs: Array<[RegExp, string]> = [
    [/(?:给|为|对)\s*(?:所有|全部)(?:文件)?/g, " across all "],
    [/(?:添加|增加|新增|加上)/g, " add "],
    [/(?:重命名|改名)(?:函数|符号|类|方法|变量)?/g, " rename "],
    [/可选参数/g, " optional param "],
    [/(?:前置)?(?:守卫|卫语句|检查)/g, " guard clause "],
    [/(?:转发导出|透传导出|重新导出)/g, " re-export "],
    [/\s*(?:改为|改成|为|到|->|→)\s*/g, " to "],
    [/\s*(?:在|于|从|自)\s*/g, " in "],
    [/\badd\s+an?\s+/gi, "add "],
    [/\boptional\s+parameter\b/gi, "optional param"],
    [/\bearly\s+return\s+guard\b/gi, "guard clause"],
    [/\bguard\b(?!\s+clause)/gi, "guard clause"],
    [/[，。；！？,.;!]+$/g, ""],
  ];
  for (const [re, rep] of pairs) s = s.replace(re, rep);
  return s.replace(/\s+/g, " ").trim();
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function loadRecipeStoreFromFile(fp: string): RecipeStore {
  if (!existsSync(fp)) return { version: 1, recipes: {} };
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8")) as RecipeStore;
    if (parsed && parsed.version === 1 && parsed.recipes && typeof parsed.recipes === "object") {
      return parsed;
    }
  } catch {
    // ignore corrupt recipe store
  }
  return { version: 1, recipes: {} };
}

function loadRecipeStore(rootDir: string): RecipeStore {
  return loadRecipeStoreFromFile(join(rootDir, ".graphflow", RECIPE_FILE_NAME));
}

function saveRecipeStore(rootDir: string, store: RecipeStore): void {
  const dir = ensureGraphflowDir(rootDir);
  writeFileSync(join(dir, RECIPE_FILE_NAME), JSON.stringify(store, null, 2) + "\n", "utf8");
}

function saveRecipeStoreToFile(fp: string, store: RecipeStore): void {
  mkdirSync(dirname(fp), { recursive: true });
  writeFileSync(fp, JSON.stringify(store, null, 2) + "\n", "utf8");
}

function normWhitespace(s: string): string {
  return s.trim().replace(/\s+/g, " ");
}

/**
 * Mine a generalized zero-LLM recipe from a verified (`verifyStatus === "ok"`) task + ops pair.
 * Supports single-op primitives, compact patches, and `fanoutGlob` multi-file recipes.
 */
export function recordVerifiedRecipe(
  rootDir: string,
  taskText: string,
  ops: MicroOp[],
  opts?: { shareGlobal?: boolean }
): RecipeTemplate | null {
  if (!taskText.trim() || ops.length === 0) return null;
  // Skip large greenfield writes or giant multi-op payloads
  if (ops.length > 2) return null;
  if (ops.some((o) => o.op === "WRITE_FILE" || o.op === "REPLACE_BODY")) return null;
  const first = ops[0] as unknown as Record<string, unknown>;
  if (first.op === "PATCH") {
    if (String(first.oldCode ?? "").length > 240 || String(first.newCode ?? "").length > 240) return null;
  }

  const normTask = normWhitespace(taskText);
  const canonTask = canonicalizeIntent(taskText);
  // Gather candidate concrete slot values that literally appear in taskText
  const candidates: Array<{ key: string; value: string }> = [];
  for (const key of RECIPE_SLOT_KEYS) {
    const val = first[key];
    if (typeof val !== "string" || val.trim().length < 1) continue;
    if (val.length > 120) continue;
    if (normTask.includes(val) || canonTask.includes(val)) {
      candidates.push({ key, value: val });
    }
  }
  if (candidates.length < 2) return null;

  // Replace longest concrete literals first to avoid partial overlap collisions
  candidates.sort((a, b) => b.value.length - a.value.length);
  let pattern = normTask;
  let canonPattern = canonTask;
  const usedSlots: string[] = [];
  for (const c of candidates) {
    const token = `<${c.key.toUpperCase()}>`;
    let hit = false;
    if (pattern.includes(c.value)) {
      pattern = pattern.split(c.value).join(token);
      hit = true;
    }
    if (canonPattern.includes(c.value)) {
      canonPattern = canonPattern.split(c.value).join(token);
      hit = true;
    }
    if (hit) usedSlots.push(c.key);
  }
  if (usedSlots.length < 2) return null;

  const valueToSlot = new Map(candidates.filter((c) => usedSlots.includes(c.key)).map((c) => [c.value, c.key]));
  const templateOps = ops.map((op) => {
    const raw = op as unknown as Record<string, unknown>;
    const tpl: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") {
        if (usedSlots.includes(k)) {
          tpl[k] = `$${k}`;
        } else {
          // Also parameterize occurrences inside code strings (e.g. PATCH oldCode/newCode)
          let s = v;
          for (const [val, slot] of valueToSlot.entries()) {
            if (val.length >= 2 && s.includes(val)) s = s.split(val).join(`{{${slot}}}`);
          }
          tpl[k] = s;
        }
      } else {
        tpl[k] = v;
      }
    }
    return tpl;
  });

  const id = `r_${createHash("sha256").update(`${canonPattern}::${JSON.stringify(templateOps)}`).digest("hex").slice(0, 12)}`;
  const store = loadRecipeStore(rootDir);
  const now = new Date().toISOString();
  const existing = store.recipes[id];
  const entry: RecipeTemplate = existing
    ? { ...existing, hitCount: existing.hitCount + 1, lastUsedAt: now }
    : {
        id,
        normalizedPattern: pattern,
        canonicalPattern: canonPattern,
        slots: usedSlots,
        templateOps,
        hitCount: 1,
        createdAt: now,
        lastUsedAt: now,
      };
  store.recipes[id] = entry;
  try {
    saveRecipeStore(rootDir, store);
  } catch {
    // non-fatal
  }
  if (opts?.shareGlobal || Boolean(process.env.GRAPHFLOW_GLOBAL_RECIPES_PATH?.trim())) {
    try {
      const gPath = getGlobalRecipesPath();
      const gStore = loadRecipeStoreFromFile(gPath);
      gStore.recipes[id] = entry;
      saveRecipeStoreToFile(gPath, gStore);
    } catch {
      // non-fatal
    }
  }
  return entry;
}

function compileRecipePattern(pattern: string): { regex: RegExp; order: string[] } | null {
  const tokenRe = /<([A-Z_]+)>/g;
  const seen = new Set<string>();
  const order: string[] = [];
  let src = "^";
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pattern)) !== null) {
    src += escapeRegexLiteral(pattern.slice(lastIdx, m.index));
    const upper = m[1]!;
    const slotKey = RECIPE_SLOT_KEYS.find((k) => k.toUpperCase() === upper);
    if (!slotKey) return null;
    if (seen.has(slotKey)) {
      src += `\\k<${slotKey}>`;
    } else {
      seen.add(slotKey);
      order.push(slotKey);
      const cls =
        slotKey === "file" || slotKey === "fanoutGlob"
          ? "[A-Za-z0-9_./\\\\*?\\-]+"
          : slotKey === "symbol" || slotKey === "renameTo" || slotKey === "paramName"
            ? "[A-Za-z_$][\\w$]*"
            : ".+?";
      src += `(?<${slotKey}>${cls})`;
    }
    lastIdx = m.index + m[0].length;
  }
  src += escapeRegexLiteral(pattern.slice(lastIdx)) + "$";
  try {
    return { regex: new RegExp(src, "i"), order };
  } catch {
    return null;
  }
}

function tryInstantiateRecipe(
  rootDir: string,
  recipe: RecipeTemplate,
  input: string,
  pattern: string
): { recipe: RecipeTemplate; ops: MicroOp[]; bindings: Record<string, string> } | null {
  const compiled = compileRecipePattern(pattern);
  if (!compiled) return null;
  const m = input.match(compiled.regex);
  if (!m?.groups) return null;

  const bindings: Record<string, string> = {};
  for (const k of compiled.order) {
    const val = m.groups[k]?.trim();
    if (!val) return null;
    bindings[k] = val;
  }
  if (bindings.file && !existsSync(join(rootDir, bindings.file))) return null;

  const ops = recipe.templateOps.map((tpl) => {
    const concrete: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tpl)) {
      if (typeof v === "string") {
        if (v.startsWith("$") && v.slice(1) in bindings) {
          concrete[k] = bindings[v.slice(1)!];
        } else {
          let s = v;
          for (const [slot, val] of Object.entries(bindings)) {
            s = s.split(`{{${slot}}}`).join(val);
          }
          concrete[k] = s;
        }
      } else {
        concrete[k] = v;
      }
    }
    return concrete as unknown as MicroOp;
  });
  return { recipe, ops, bindings };
}

export function matchVerifiedRecipe(
  rootDir: string,
  taskText: string
): { recipe: RecipeTemplate; ops: MicroOp[]; bindings: Record<string, string>; source?: "local" | "global" } | null {
  const normTask = normWhitespace(taskText);
  const canonTask = canonicalizeIntent(taskText);

  const searchStore = (store: RecipeStore, source: "local" | "global", saveFp?: string) => {
    const recipes = Object.values(store.recipes).sort((a, b) => b.hitCount - a.hitCount);
    for (const recipe of recipes) {
      const hit =
        tryInstantiateRecipe(rootDir, recipe, normTask, recipe.normalizedPattern) ??
        (recipe.canonicalPattern ? tryInstantiateRecipe(rootDir, recipe, canonTask, recipe.canonicalPattern) : null);
      if (!hit) continue;
      recipe.hitCount += 1;
      recipe.lastUsedAt = new Date().toISOString();
      if (saveFp) {
        try {
          saveRecipeStoreToFile(saveFp, store);
        } catch {
          // non-fatal
        }
      }
      return { ...hit, source };
    }
    return null;
  };

  const localStore = loadRecipeStore(rootDir);
  const localHit = searchStore(localStore, "local", join(rootDir, ".graphflow", RECIPE_FILE_NAME));
  if (localHit) return localHit;

  const gPath = getGlobalRecipesPath();
  if (existsSync(gPath)) {
    const gStore = loadRecipeStoreFromFile(gPath);
    const gHit = searchStore(gStore, "global");
    if (gHit) return gHit;
  }
  return null;
}

export function listRecipes(rootDir: string): RecipeTemplate[] {
  const store = loadRecipeStore(rootDir);
  return Object.values(store.recipes).sort((a, b) => b.hitCount - a.hitCount);
}

export interface RecipePack {
  version: 1;
  exportedAt: string;
  count: number;
  checksum: string;
  recipes: RecipeTemplate[];
}

export function exportRecipePack(rootDir: string, outFile: string): RecipePack {
  const recipes = listRecipes(rootDir);
  const checksum = createHash("sha256").update(JSON.stringify(recipes)).digest("hex");
  const pack: RecipePack = {
    version: 1,
    exportedAt: new Date().toISOString(),
    count: recipes.length,
    checksum,
    recipes,
  };
  saveRecipeStoreToFile(outFile, pack as unknown as RecipeStore);
  writeFileSync(outFile, JSON.stringify(pack, null, 2) + "\n", "utf8");
  return pack;
}

export function importRecipePack(
  rootDir: string,
  inFile: string,
  opts?: { global?: boolean }
): { ok: boolean; imported: number; total: number; error?: string } {
  if (!existsSync(inFile)) {
    return { ok: false, imported: 0, total: 0, error: `Pack file not found: ${inFile}` };
  }
  let pack: RecipePack;
  try {
    pack = JSON.parse(readFileSync(inFile, "utf8")) as RecipePack;
  } catch (err) {
    return { ok: false, imported: 0, total: 0, error: `Invalid JSON pack: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!pack || pack.version !== 1 || !Array.isArray(pack.recipes)) {
    return { ok: false, imported: 0, total: 0, error: "Unsupported recipe pack format" };
  }
  const actualHash = createHash("sha256").update(JSON.stringify(pack.recipes)).digest("hex");
  if (pack.checksum && pack.checksum !== actualHash) {
    return { ok: false, imported: 0, total: 0, error: `Checksum mismatch (expected ${pack.checksum.slice(0, 12)}, got ${actualHash.slice(0, 12)})` };
  }
  const targetPath = opts?.global ? getGlobalRecipesPath() : join(rootDir, ".graphflow", RECIPE_FILE_NAME);
  const store = loadRecipeStoreFromFile(targetPath);
  let imported = 0;
  for (const r of pack.recipes) {
    if (!r || typeof r.id !== "string" || !Array.isArray(r.templateOps)) continue;
    const prev = store.recipes[r.id];
    if (!prev) {
      store.recipes[r.id] = r;
      imported += 1;
    } else if ((r.hitCount ?? 0) > (prev.hitCount ?? 0)) {
      store.recipes[r.id] = { ...prev, hitCount: r.hitCount };
    }
  }
  saveRecipeStoreToFile(targetPath, store);
  return { ok: true, imported, total: Object.keys(store.recipes).length };
}
