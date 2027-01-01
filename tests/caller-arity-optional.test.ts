import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArity } from "../src/pr-verifier.js";
import { executeSurgicalEdit } from "../src/surgical-edit.js";

function withTempRepo(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "gf-arity-opt-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// 1. parseArity edge cases: optional param, default with comma/equals, nested generics, object type, rest, this
assert.deepEqual(
  parseArity("export function prettifyError(error: StandardSchemaV1.FailureResult, opts?: { maxIssues?: number }): string {"),
  { total: 2, required: 1, rest: false },
  "optional object param must not increase required arity"
);
assert.deepEqual(
  parseArity("export function joinItems(items: string[], sep = ', ', opt = 'a=b', map: Map<string, number> = new Map()): string {"),
  { total: 4, required: 1, rest: false },
  "string defaults containing commas or equals must not split params"
);
assert.deepEqual(
  parseArity("export function withThis(this: { a: number }, id: string, opts?: { verbose?: boolean }, ...tags: string[]) {"),
  { total: 3, required: 1, rest: true },
  "TS explicit this param is excluded; optional and rest do not increase required"
);
assert.deepEqual(
  parseArity("export function addRequired(error: Error, mode: 'short' | 'full'): string {"),
  { total: 2, required: 2, rest: false },
  "adding a required param must increase required arity"
);

// 2. Adding optional param to prettifyError with untouched sibling exports must produce 0 false positives
withTempRepo((dir) => {
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src/errors.ts"),
    [
      "export function flattenError(error: { issues: string[] }, mapper = (x: string) => x) {",
      "  return error.issues.map(mapper);",
      "}",
      "export function formatError(error: { issues: string[] }, mapper = (x: string) => x) {",
      "  return error.issues.map(mapper).join(';');",
      "}",
      "export function treeifyError(error: { issues: string[] }, mapper = (x: string) => x) {",
      "  return { errors: error.issues.map(mapper) };",
      "}",
      "export function prettifyError(error: { issues: string[] }): string {",
      "  return error.issues.join('\\n');",
      "}",
    ].join("\n") + "\n",
    "utf8"
  );
  writeFileSync(
    join(dir, "src/caller.ts"),
    [
      "import { flattenError, formatError, treeifyError, prettifyError } from './errors.js';",
      "export function run(err: { issues: string[] }) {",
      "  flattenError(err);",
      "  formatError(err);",
      "  treeifyError(err);",
      "  return prettifyError(err);",
      "}",
    ].join("\n") + "\n",
    "utf8"
  );

  // Optional param edit MUST succeed with 0 caller-arity-mismatch diagnostics
  const okRes = executeSurgicalEdit({
    rootDir: dir,
    file: "src/errors.ts",
    symbol: "prettifyError",
    newCode: [
      "export function prettifyError(error: { issues: string[] }, opts?: { maxIssues?: number }): string {",
      "  const list = opts?.maxIssues !== undefined ? error.issues.slice(0, opts.maxIssues) : error.issues;",
      "  return list.join('\\n');",
      "}",
    ].join("\n"),
  });
  const okArityDiags = okRes.diagnostics.filter((d) => d.kind === "caller-arity-mismatch");
  assert.equal(okRes.status, "COMMITTED", `Expected committed, got ${okRes.status}: ${JSON.stringify(okArityDiags)}`);
  assert.equal(okArityDiags.length, 0, `Expected 0 false positives, got: ${JSON.stringify(okArityDiags)}`);

  // Required param edit MUST be rejected with caller-arity-mismatch (only for prettifyError, not siblings)
  const badRes = executeSurgicalEdit({
    rootDir: dir,
    file: "src/errors.ts",
    symbol: "prettifyError",
    newCode: [
      "export function prettifyError(error: { issues: string[] }, mode: 'short' | 'full'): string {",
      "  return mode === 'short' ? error.issues[0] ?? '' : error.issues.join('\\n');",
      "}",
    ].join("\n"),
  });
  const badArityDiags = badRes.diagnostics.filter((d) => d.kind === "caller-arity-mismatch");
  assert.equal(badRes.status, "REJECTED", "Adding a required param with 1-arg caller must be rejected");
  assert.equal(badArityDiags.length, 1, `Expected exactly 1 mismatch for prettifyError, got: ${JSON.stringify(badArityDiags)}`);
  assert.ok(badArityDiags[0]!.message.includes("prettifyError"), "Diagnostic must name prettifyError");
  assert.equal(badArityDiags[0]!.location, "src/caller.ts:6", "Diagnostic must point to the exact caller line");
});

console.log("PASS caller-arity-optional: optional params, string defaults, untouched siblings, and required param rejection");
