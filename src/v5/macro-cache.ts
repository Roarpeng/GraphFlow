/**
 * GraphFlow v5.0 — Layer 3: Content-Addressed Isomorphic Macro Cache (`src/v5/macro-cache.ts`)
 *
 * Abstracts verified AST micro-instructions into parameterized structural templates persisted in
 * `.graphflow/v5_macros.json`. Enables 0-LLM-token reuse when the same structural transformation
 * repeats across new files or symbols.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
  const store = loadStore(rootDir);
  const { fingerprint, template, slots } = abstractMicroOp(op);
  const now = new Date().toISOString();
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
  try {
    saveStore(rootDir, store);
  } catch {
    // Non-fatal in read-only workspaces
  }
  return entry;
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
