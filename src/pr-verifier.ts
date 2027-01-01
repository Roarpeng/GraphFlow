/**
 * GraphFlow v5 — Independent PR verification (`src/pr-verifier.ts`)
 *
 * `graphflow verify-pr` is the trust anchor of the change gate (ADR-003). It does not read
 * what an agent or a developer claimed: it rebuilds the blast radius from
 * `git diff base...head`, routes the affected tests itself and judges everything with the
 * policy of the BASE branch, so a pull request cannot loosen the gate it is measured by.
 *
 * Exit codes: 0 pass, 1 the gate failed (strict enforcement only), 2 configuration or
 * runtime error. Advisory enforcement never fails the command: it reports, it does not block.
 *
 * The analysis always runs on the checked-out tree. In CI that is the head commit; a local
 * run on a dirty work tree reports `dirtyWorktree`, so it is not mistaken for the PR's result.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, extname } from "node:path";
import { SUPPORTED_SOURCE_EXTS } from "./ast-engine.js";
import { computeBlastRadius } from "./blast-radius.js";
import { buildAffectedTestCommand, execAndDehydrate, isTestFilePath, resolveAffectedTests } from "./dehydrator.js";
import { canonicalJson } from "./evidence-ledger.js";
import { contentSha256 } from "./edit-transaction.js";
import { extensionRuleId, registeredGateExtensions, type GateExtensionFinding } from "./gate-extension.js";
import { evaluateInvariants, hasApplicableRule } from "./invariants.js";
import { getSemanticIndex, type SemanticIndex } from "./semantic-index.js";
import { buildHandoffCapsule, hasActionableHandoffSignal } from "./session-bus.js";
import { governanceOf } from "./policy-gate.js";
import {
  effectiveCountTier,
  effectiveMaxHops,
  evaluatePolicy,
  loadPolicy,
  parsePolicyText,
  POLICY_FILE_NAME,
  policyDigest,
  type CountTier,
  type InvariantRule,
  type PolicyDecision,
  type PolicyEnforcement,
  type PolicyLoadState,
  type ProtectedPathRule,
} from "./policy-engine.js";
import { GATE_RULES, type GateRuleKind } from "./sarif-exporter.js";
import { failureFingerprint } from "./test-evidence.js";
import { getWorkspaceAstIndex } from "./slicer.js";
import { PACKAGE_VERSION } from "./version.js";

export type FindingSeverity = "error" | "warning" | "note";

export interface PrFinding {
  kind: GateRuleKind;
  severity: FindingSeverity;
  /** True when this finding fails the check: an error under strict enforcement. */
  blocks: boolean;
  message: string;
  /** Workspace-relative path of the location, when the finding has one. */
  file?: string;
  line?: number;
  /**
   * The one rule this finding comes from, when it is not one of the fixed gate rules: a
   * policy invariant's id, or `ext:<name>` for a registered extension.
   */
  rule?: string;
}

/** Architecture invariants (`policy.invariants`) over the changed source files. */
export interface PrInvariants {
  /** The rules that ran, as declared on the base branch. */
  rules: InvariantRule[];
  filesChecked: number;
  /** Violations this pull request introduces. */
  introduced: number;
  /** Already on the merge base: reported as notes, never blocking. */
  preExisting: number;
  durationMs: number;
}

export interface BlastSymbolSummary {
  file: string;
  symbol: string;
  callSites: number;
  /** Call sites per evidence tier; they add up to `callSites` (ADR-004). */
  provenCallSites: number;
  typedCallSites: number;
  heuristicCallSites: number;
}

export interface BlastCallSite {
  file: string;
  line: number;
  caller?: string;
  argsCount: number;
}

export interface PrBlastRadius {
  /** Changed exported symbols, most call sites first. */
  symbols: BlastSymbolSummary[];
  symbolsAnalysed: number;
  /** Distinct call sites over all analysed symbols. */
  totalCallSites: number;
  maxCallSites: number;
  /** Summed over the analysed symbols: how many call sites rest on each tier of evidence. */
  provenCallSites: number;
  typedCallSites: number;
  heuristicCallSites: number;
  callSites: BlastCallSite[];
}

export interface PrTestEvidence {
  /** `tests.requireAffectedTestsOnPr` of the base policy. */
  required: boolean;
  maxHops: number;
  affectedTests: string[];
  run: boolean;
  command?: string;
  exitCode?: number;
  durationMs?: number;
  /** `PASS`, `FAIL`, or the dehydrator's reason for an interrupted run. */
  status?: string;
  failureFingerprint?: string;
}

export interface PolicyChange {
  changed: boolean;
  direction: "loosened" | "tightened" | "changed";
  details: string[];
  headHash?: string;
  /** Set when the policy this pull request introduces cannot be parsed. */
  headError?: string;
}

export interface PrVerificationReport {
  status: "PASS" | "FAIL" | "CONFIG_ERROR";
  exitCode: 0 | 1 | 2;
  rootDir: string;
  base: string;
  head: string;
  baseCommit: string;
  headCommit: string;
  mergeBase: string;
  headTree: string;
  dirtyWorktree: boolean;
  enforcement: PolicyEnforcement;
  policySource: "base-branch" | "missing";
  policyHash: string;
  /** Evidence tier the blast-radius thresholds count (`blastRadius.countTier` of the base policy). */
  countTier: CountTier;
  changedFiles: string[];
  sourceFiles: string[];
  blastRadius: PrBlastRadius;
  tests: PrTestEvidence;
  policyChange: PolicyChange;
  invariants: PrInvariants;
  /** Names of the extensions that took part, in registration order. */
  extensions: string[];
  findings: PrFinding[];
  /** Privacy-safe Cross-Agent Session Bus summary attached when active branch session state exists. */
  handoff?: {
    branch: string;
    lastAgent?: string;
    goal?: string;
    decisions: string[];
    unresolvedDeadEnds: string[];
  };
  index: { files: number; fingerprint: string };
  graphflowVersion: string;
  /** sha256 of the canonical report without this field; recompute it to detect edits of the artifact. */
  contentDigest: string;
  at: string;
}

export interface VerifyPrOptions {
  baseRef: string;
  headRef?: string;
  runTests?: boolean;
  /** Replaces the base policy's `tests.command` and the detected runner (programmatic use). */
  testCommand?: string;
  testTimeoutMs?: number;
}

/** A ref on the command line: no leading dash, no shell or revision metacharacters beyond `~`. */
const REF_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_./:@~-]*$/;
const MAX_SYMBOLS_PER_FILE = 25;
const MAX_SYMBOLS_PER_PR = 400;
const MAX_CALL_SITES_PER_SYMBOL = 200;
const MAX_CALL_SITES_KEPT = 500;
const MAX_FINDINGS = 200;
const MAX_INVARIANT_FILES = 200;
const MAX_EXTENSION_FINDINGS = 50;
const GIT_TIMEOUT_MS = 30_000;
const SEVERITY_ORDER: Record<FindingSeverity, number> = { error: 0, warning: 1, note: 2 };

class GateConfigError extends Error {}

function git(rootDir: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024,
  }).trim();
}

/** `undefined` when git refuses because the object or the path does not exist at that ref. */
function gitOptional(rootDir: string, args: string[]): string | undefined {
  try {
    return git(rootDir, args);
  } catch {
    return undefined;
  }
}

function gitError(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const firstLine = typeof stderr === "string" ? stderr.trim().split(/\r?\n/)[0] ?? "" : "";
  return firstLine || (error instanceof Error ? error.message : String(error));
}

/**
 * Content of one path at one revision, byte for byte (not trimmed: it is a file that is
 * about to be compared). `undefined` when the path does not exist there, i.e. the pull
 * request adds it. One argv-array call per path, and only for the paths a rule applies to.
 */
function gitShow(rootDir: string, revision: string, repoPath: string): string | undefined {
  try {
    return execFileSync("git", ["show", `${revision}:${repoPath}`], {
      cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

// ── Policy change between base and head ───────────────────────────────────────────

const ACTION_RANK: Record<ProtectedPathRule["action"], number> = { warn: 1, elicit: 2, block: 3 };

function describePolicyChange(baseState: PolicyLoadState, headText: string | undefined): PolicyChange {
  const unchanged: PolicyChange = { changed: false, direction: "changed", details: [] };
  if (headText === undefined) {
    return baseState.status === "missing" ? unchanged
      : { changed: true, direction: "loosened", details: ["the policy file is deleted"] };
  }
  const head = parsePolicyText(headText);
  if (!head.ok) {
    return { changed: true, direction: "loosened", details: [`the policy this pull request introduces is invalid (${head.error})`], headError: head.error };
  }
  if (baseState.status !== "loaded") {
    return { changed: true, direction: "tightened", details: ["the policy file is added"], headHash: policyDigest(head.policy) };
  }
  const base = baseState.policy;
  const baseHash = baseState.policyHash;
  const headHash = policyDigest(head.policy);
  if (headHash === baseHash) return unchanged;

  // Each facet is tagged with the direction it moves the gate; the summary names the worst.
  const moved: Array<{ direction: PolicyChange["direction"]; detail: string }> = [];
  if (base.enforcement !== head.policy.enforcement) {
    moved.push({ direction: head.policy.enforcement === "advisory" ? "loosened" : "tightened",
      detail: `enforcement ${base.enforcement} → ${head.policy.enforcement}` });
  }
  const headRule = (pattern: string): ProtectedPathRule | undefined =>
    head.policy.protectedPaths.find((rule) => rule.pattern === pattern);
  for (const rule of base.protectedPaths) {
    const next = headRule(rule.pattern);
    if (!next) moved.push({ direction: "loosened", detail: `protected path ${rule.pattern} removed` });
    else if (ACTION_RANK[next.action] < ACTION_RANK[rule.action]) moved.push({ direction: "loosened", detail: `protected path ${rule.pattern} ${rule.action} → ${next.action}` });
    else if (ACTION_RANK[next.action] > ACTION_RANK[rule.action]) moved.push({ direction: "tightened", detail: `protected path ${rule.pattern} ${rule.action} → ${next.action}` });
  }
  for (const rule of head.policy.protectedPaths) {
    if (!base.protectedPaths.some((known) => known.pattern === rule.pattern)) {
      moved.push({ direction: "tightened", detail: `protected path ${rule.pattern} added` });
    }
  }
  const thresholds: Array<["warnCallSites" | "elicitCallSites" | "blockCallSites", string]> = [
    ["warnCallSites", "warn threshold"], ["elicitCallSites", "elicit threshold"], ["blockCallSites", "block threshold"],
  ];
  for (const [key, label] of thresholds) {
    const before = base.blastRadius[key];
    const after = head.policy.blastRadius[key];
    if (before === after) continue;
    if (after === undefined) moved.push({ direction: "loosened", detail: `blast radius ${label} removed (${before})` });
    else if (before === undefined) moved.push({ direction: "tightened", detail: `blast radius ${label} set to ${after}` });
    else moved.push({ direction: Number(after) > Number(before) ? "loosened" : "tightened", detail: `blast radius ${label} ${before} → ${after}` });
  }
  if (base.blastRadius.countTier !== head.policy.blastRadius.countTier) {
    const loosened = head.policy.blastRadius.countTier === "proven";
    moved.push({ direction: loosened ? "loosened" : "tightened", detail: `blast radius countTier ${base.blastRadius.countTier ?? "all"} → ${head.policy.blastRadius.countTier ?? "all"}` });
  }
  if ((base.tests.requireAffectedTestsOnPr === true) !== (head.policy.tests.requireAffectedTestsOnPr === true)) {
    moved.push({ direction: head.policy.tests.requireAffectedTestsOnPr === true ? "tightened" : "loosened",
      detail: `affected tests in PRs ${base.tests.requireAffectedTestsOnPr === true} → ${head.policy.tests.requireAffectedTestsOnPr === true}` });
  }
  if (base.tests.maxHops !== head.policy.tests.maxHops) {
    const loosened = (head.policy.tests.maxHops ?? 6) < (base.tests.maxHops ?? 6);
    moved.push({ direction: loosened ? "loosened" : "tightened", detail: `routing depth ${base.tests.maxHops ?? 6} → ${head.policy.tests.maxHops ?? 6}` });
  }
  if (base.tests.command !== head.policy.tests.command) moved.push({ direction: "changed", detail: "the affected-tests command changed" });
  if ((base.circuitBreaker.maxConsecutiveFailures ?? 3) !== (head.policy.circuitBreaker.maxConsecutiveFailures ?? 3)) {
    const loosened = (head.policy.circuitBreaker.maxConsecutiveFailures ?? 3) > (base.circuitBreaker.maxConsecutiveFailures ?? 3);
    moved.push({ direction: loosened ? "loosened" : "tightened",
      detail: `circuit breaker ${base.circuitBreaker.maxConsecutiveFailures ?? 3} → ${head.policy.circuitBreaker.maxConsecutiveFailures ?? 3} failures` });
  }
  if (base.circuitBreaker.onTrip !== head.policy.circuitBreaker.onTrip) {
    moved.push({ direction: head.policy.circuitBreaker.onTrip === "block" ? "tightened" : "loosened",
      detail: `circuit breaker on trip ${base.circuitBreaker.onTrip ?? "rescue-only"} → ${head.policy.circuitBreaker.onTrip ?? "rescue-only"}` });
  }
  const basePatterns = base.commands.denyPatterns ?? [];
  const headPatterns = head.policy.commands.denyPatterns ?? [];
  for (const pattern of basePatterns) {
    if (!headPatterns.includes(pattern)) moved.push({ direction: "loosened", detail: `denied command pattern removed (${pattern})` });
  }
  for (const pattern of headPatterns) {
    if (!basePatterns.includes(pattern)) moved.push({ direction: "tightened", detail: `denied command pattern added (${pattern})` });
  }
  // Invariants are named, so a rule can be followed: removing one loosens, adding one tightens.
  const headInvariants = new Map(head.policy.invariants.map((rule) => [rule.id, rule]));
  for (const rule of base.invariants) {
    const next = headInvariants.get(rule.id);
    if (!next) moved.push({ direction: "loosened", detail: `invariant ${rule.id} removed` });
    else if (JSON.stringify(next) !== JSON.stringify(rule)) moved.push({ direction: "changed", detail: `invariant ${rule.id} redefined` });
  }
  for (const id of headInvariants.keys()) {
    if (!base.invariants.some((rule) => rule.id === id)) moved.push({ direction: "tightened", detail: `invariant ${id} added` });
  }
  const direction: PolicyChange["direction"] = moved.some((item) => item.direction === "loosened") ? "loosened"
    : moved.some((item) => item.direction === "tightened") ? "tightened" : "changed";
  return { changed: true, direction, details: moved.map((item) => `${item.detail} (${item.direction})`), headHash };
}

/** Whether the head tree holds the policy file, for a finding about the policy to stand on. */
export function policyFileAtHead(report: PrVerificationReport): boolean {
  if (report.policySource === "base-branch") return !report.policyChange.details.includes("the policy file is deleted");
  return report.changedFiles.includes(POLICY_FILE_NAME);
}

// ── Arity of a changed function ───────────────────────────────────────────────────

interface Arity {
  total: number;
  required: number;
  rest: boolean;
}

/** Split a parameter list on top-level commas; brackets, braces, generics and strings keep it whole. */
function splitTopLevel(list: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < list.length; i += 1) {
    const ch = list[i]!;
    const prev = list[i - 1] ?? "";
    if (quote) {
      if (ch === quote && prev !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (ch === "<" && /[A-Za-z0-9_$>\]]/.test(prev)) depth += 1;
    else if (ch === ">" && /[A-Za-z0-9_$>\]]/.test(prev)) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(list.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(list.slice(start));
  return parts;
}

/** The parameter's own text: nested groups (types, destructuring patterns) and string literals removed. */
function flatten(param: string): string {
  let flat = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < param.length; i += 1) {
    const ch = param[i]!;
    const prev = param[i - 1] ?? "";
    if (quote) {
      if (ch === quote && prev !== "\\") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
    else if (depth === 0) flat += ch;
  }
  return flat.replace(/=>/g, "");
}

/**
 * Parameter list of the first `(...)` in `declText`, the declaration header of one symbol.
 * A parameter is optional when it has a default, a `?:` marker or is a rest parameter
 * (`...rest`, `*args`). `undefined` when no balanced parameter list can be read.
 */
export function parseArity(declText: string): Arity | undefined {
  const open = declText.indexOf("(");
  if (open < 0) return undefined;
  let depth = 0;
  let close = -1;
  for (let i = open; i < declText.length && close < 0; i += 1) {
    const ch = declText[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth -= 1;
      if (depth === 0) close = i;
    }
  }
  if (close < 0) return undefined;
  const list = declText.slice(open + 1, close).trim();
  if (list === "") return { total: 0, required: 0, rest: false };
  const params = splitTopLevel(list)
    .map((param) => param.trim())
    // The trailing comma of a multi-line signature is formatting, not one more parameter.
    .filter((param) => param.length > 0);
  let required = 0;
  let rest = false;
  let total = 0;
  for (const param of params) {
    if (/^this\s*:/.test(param)) continue; // TypeScript's `this` parameter is not an argument
    total += 1;
    // `...rest` (TS/JS, Rust, C++) and `*args` / `**kwargs` (Python) take any number of arguments.
    if (param.startsWith("...") || param.startsWith("*")) rest = true;
    else if (!/\?\s*:/.test(flatten(param)) && !flatten(param).includes("=")) required += 1;
  }
  return { total, required, rest };
}

// ── Verification ──────────────────────────────────────────────────────────────────

type Location = { file?: string; line?: number };

const shortHash = (value: string): string => value.slice(0, 12);

function finish(report: Omit<PrVerificationReport, "contentDigest">): PrVerificationReport {
  const contentDigest = `sha256:${contentSha256(canonicalJson(report))}`;
  return { ...report, contentDigest };
}

function configError(rootDir: string, base: string, head: string, message: string): PrVerificationReport {
  const at = new Date().toISOString();
  return finish({
    status: "CONFIG_ERROR", exitCode: 2, rootDir, base, head, baseCommit: "", headCommit: "", mergeBase: "", headTree: "",
    dirtyWorktree: false, enforcement: "advisory", policySource: "missing", policyHash: "sha256:invalid", countTier: "all", changedFiles: [], sourceFiles: [],
    blastRadius: { symbols: [], symbolsAnalysed: 0, totalCallSites: 0, maxCallSites: 0, provenCallSites: 0, typedCallSites: 0, heuristicCallSites: 0, callSites: [] },
    tests: { required: false, maxHops: 6, affectedTests: [], run: false },
    policyChange: { changed: false, direction: "changed", details: [] },
    invariants: { rules: [], filesChecked: 0, introduced: 0, preExisting: 0, durationMs: 0 },
    extensions: [],
    findings: [{ kind: "configuration-error", severity: "error", blocks: false, message }],
    index: { files: 0, fingerprint: "" }, graphflowVersion: PACKAGE_VERSION, at,
  });
}

/** Expand a policy's `tests.command`: `{tests}` becomes the affected test files, appended when absent. */
function withTestFiles(template: string | undefined, tests: string[]): string | undefined {
  if (template === undefined) return undefined;
  const list = tests.map((file) => (/[^A-Za-z0-9_./-]/.test(file) ? `"${file.replace(/(["\\$`])/g, "\\$1")}"` : file)).join(" ");
  return template.includes("{tests}") ? template.split("{tests}").join(list) : `${template} ${list}`;
}

/**
 * Verify one pull request independently of anything claimed locally. Never throws for a
 * gate or configuration problem: those come back as `CONFIG_ERROR` (exit code 2).
 */
export function verifyPullRequest(rootDir: string, options: VerifyPrOptions): PrVerificationReport {
  const base = options.baseRef.trim();
  const head = options.headRef?.trim() || "HEAD";
  try {
    if (!REF_PATTERN.test(base) || !REF_PATTERN.test(head)) {
      throw new GateConfigError(`invalid ref (allowed: letters, digits, "_", ".", "/", ":", "@", "~", "-"): --base ${base} --head ${head}`);
    }
    const must = (args: string[]): string => {
      try {
        return git(rootDir, args);
      } catch (error) {
        throw new GateConfigError(`git ${args.join(" ")} failed in ${rootDir}: ${gitError(error)}`);
      }
    };
    const mergeBase = must(["merge-base", base, head]);
    const baseCommit = must(["rev-parse", "--verify", base]);
    const headCommit = must(["rev-parse", "--verify", head]);
    const headTree = must(["rev-parse", "--verify", `${head}^{tree}`]);
    // Where the workspace sits in the repository, in git's own spelling. `--show-toplevel`
    // prints the physical path, which is not how the caller reached the checkout when a
    // symlink (macOS `/var`) or an 8.3 alias (GitHub's Windows runners) is in the way: the
    // path that came out of comparing the two left the repository, no policy was found on
    // the base branch, and the gate ran advisory.
    const policyPath = `${must(["rev-parse", "--show-prefix"]).replace(/\\/g, "/")}${POLICY_FILE_NAME}`;
    /** The policy at `ref`; `undefined` only when the tree there has no such file. */
    const policyAt = (ref: string): string | undefined =>
      // Listed first: `git show` fails alike for a file that is absent and for one it cannot read.
      must(["ls-tree", "-z", "--name-only", ref]).split("\0").includes(POLICY_FILE_NAME)
        ? must(["show", `${ref}:${policyPath}`])
        : undefined;
    const dirtyWorktree = (gitOptional(rootDir, ["status", "--porcelain"]) ?? "") !== "";

    // Paths are relative to the workspace and scoped to it, whatever the repository layout.
    const changedFiles = must(["diff", "--name-only", "--no-renames", "-z", "--relative", `${base}...${head}`])
      .split("\0").map((file) => file.trim().replace(/\\/g, "/")).filter((file) => file.length > 0);

    // The BASE policy judges this pull request; the head version is only compared against it.
    const baseText = policyAt(base);
    const state = loadPolicy(rootDir, { raw: baseText ?? "" });
    if (state.status === "invalid") {
      throw new GateConfigError(`${POLICY_FILE_NAME} on ${base} is invalid and the gate cannot judge with it: ${state.error}`);
    }
    const policy = state.policy;
    const strict = policy.enforcement === "strict";
    const policyChange = describePolicyChange(state, policyAt(head));

    const findings: PrFinding[] = [];
    const add = (kind: GateRuleKind, severity: FindingSeverity, message: string, location: Location = {}, rule?: string): void => {
      if (findings.length >= MAX_FINDINGS) return;
      findings.push({
        kind, severity, blocks: severity === "error" && strict, message,
        ...(location.file ? { file: location.file } : {}),
        ...(location.line !== undefined ? { line: location.line } : {}),
        ...(rule ? { rule } : {}),
      });
    };
    const severityOf = (decision: PolicyDecision): FindingSeverity => (decision.decision === "BLOCK" ? "error" : "warning");

    if (state.status === "missing") {
      add("policy-missing", "note", `no ${POLICY_FILE_NAME} on ${base}: judged on advisory defaults, nothing can block`);
    }

    // 1. Protected paths: every path in the diff, deleted ones included.
    for (const file of changedFiles) {
      const decision = evaluatePolicy(rootDir, { tool: "gf_edit", ...governanceOf("gf_edit"), targetFiles: [file] }, state);
      if (decision.decision === "ALLOW") continue;
      const confirm = decision.decision === "ELICIT" ? "; a reviewer's approval is the human confirmation" : "";
      add("policy-protected-path", severityOf(decision), `${decision.reason}${confirm} [${decision.ruleId}]`, { file });
    }

    // 2. Blast radius and signature arity over the exported symbols of the changed files.
    const sourceFiles = changedFiles.filter((file) => SUPPORTED_SOURCE_EXTS.has(extname(file).toLowerCase()));
    const index = getWorkspaceAstIndex(rootDir);
    const symbols: BlastSymbolSummary[] = [];
    const callSiteKeys = new Set<string>();
    const callSites: BlastCallSite[] = [];
    let symbolsAnalysed = 0;
    for (const file of sourceFiles) {
      if (symbolsAnalysed >= MAX_SYMBOLS_PER_PR) break;
      const analysis = index.getFileAnalysis(file);
      if (!analysis) continue; // deleted in this pull request
      const declarations = analysis.ast.symbols;
      const exported = declarations.filter((symbol) => symbol.exported).slice(0, MAX_SYMBOLS_PER_FILE);
      const lines = analysis.content.split(/\r?\n/);
      for (const symbol of exported) {
        if (symbolsAnalysed >= MAX_SYMBOLS_PER_PR) break;
        symbolsAnalysed += 1;
        const query = symbol.parentClass ? `${symbol.parentClass}.${symbol.name}` : symbol.name;
        const blast = computeBlastRadius(index, file, query, MAX_CALL_SITES_PER_SYMBOL);
        symbols.push({
          file, symbol: query, callSites: blast.totalCallSites,
          provenCallSites: blast.provenCallSites, typedCallSites: blast.typedCallSites, heuristicCallSites: blast.heuristicCallSites,
        });
        const decision = evaluatePolicy(rootDir, {
          tool: "gf_edit", ...governanceOf("gf_edit"),
          blastRadiusCallSites: blast.totalCallSites, provenCallSites: blast.provenCallSites,
        }, state);
        if (decision.decision !== "ALLOW") {
          add("blast-radius-threshold", severityOf(decision), `${file}#${query}: ${decision.reason} [${decision.ruleId}]`, { file, line: symbol.line });
        }
        for (const site of blast.callSites) {
          const key = `${site.file}:${site.line}:${site.caller ?? ""}`;
          if (callSiteKeys.has(key)) continue;
          callSiteKeys.add(key);
          if (callSites.length < MAX_CALL_SITES_KEPT) callSites.push({ file: site.file, line: site.line, ...(site.caller ? { caller: site.caller } : {}), argsCount: site.argsCount });
        }

        // Arity is checked for plain exported functions only: a method's call sites depend on
        // receiver resolution, where a heuristic match must never fail a pull request.
        if (symbol.kind !== "function" || symbol.parentClass !== undefined) continue;
        if (declarations.filter((other) => other.name === symbol.name && other.parentClass === undefined).length !== 1) continue; // overloads
        const headerEnd = symbol.bodyStartLine !== undefined && symbol.bodyStartLine >= symbol.line ? symbol.bodyStartLine : symbol.line;
        const header = lines.slice(symbol.line - 1, headerEnd).join(" ");
        const arity = parseArity(header);
        if (!arity || (arity.total === 0 && !arity.rest)) continue;
        for (const site of blast.callSites) {
          // Only a call the semantic index resolved is known to reach this declaration. A name
          // match may be a method that shares it (`stats.isFile()` beside a file's own
          // `isFile(path)`), and its arity says nothing about this function.
          if (site.resolution !== "proven") continue;
          if (site.snippet.includes("...")) continue; // a spread may pass any number of arguments
          const tooFew = site.argsCount < arity.required;
          const tooMany = !arity.rest && site.argsCount > arity.total;
          if (!tooFew && !tooMany) continue;
          add("call-site-arity-mismatch", "error",
            `${site.file}:${site.line} calls ${symbol.name} with ${site.argsCount} argument(s); ${file} declares ${arity.total} (${arity.required} required)`,
            { file: site.file, line: site.line });
        }
      }
    }
    const bySize = (a: BlastSymbolSummary, b: BlastSymbolSummary): number => b.callSites - a.callSites || a.file.localeCompare(b.file) || a.symbol.localeCompare(b.symbol);
    const orderedSymbols = [...symbols].sort(bySize);
    const maxCallSites = orderedSymbols[0]?.callSites ?? 0;
    const sum = (tier: "provenCallSites" | "typedCallSites" | "heuristicCallSites"): number =>
      symbols.reduce((count, symbol) => count + symbol[tier], 0);
    const blastRadius: PrBlastRadius = {
      symbols: orderedSymbols.slice(0, 25), symbolsAnalysed, totalCallSites: callSites.length, maxCallSites,
      provenCallSites: sum("provenCallSites"), typedCallSites: sum("typedCallSites"), heuristicCallSites: sum("heuristicCallSites"),
      callSites,
    };

    // 2b. Architecture invariants: every changed source file a rule applies to, its content
    // now against the merge base. What the base branch already had is reported, never blocking.
    const invariantStarted = Date.now();
    const knownFiles = new Set(index.getFiles());
    const scope = dirname(policyPath);
    let filesChecked = 0;
    let introducedCount = 0;
    let preExistingCount = 0;
    if (policy.invariants.length > 0) {
      let semanticIndex: SemanticIndex | undefined;
      if (policy.invariants.some((r) => r.kind === "forbidCallInPath" && (r.from || r.receiverType))) {
        try { semanticIndex = getSemanticIndex(rootDir); } catch { /* AST-only fallback */ }
      }
      for (const file of sourceFiles.slice(0, MAX_INVARIANT_FILES)) {
        const analysis = index.getFileAnalysis(file);
        if (!analysis || !hasApplicableRule(policy.invariants, file)) continue;
        const baseContent = gitShow(rootDir, mergeBase, scope === "." ? file : `${scope}/${file}`);
        filesChecked += 1;
        const violations = evaluateInvariants(policy.invariants, {
          relPath: file, content: analysis.content, ...(baseContent !== undefined ? { previous: baseContent } : {}),
        }, { all: true, knownFiles: () => knownFiles, ...(semanticIndex ? { semanticIndex } : {}) });
        for (const item of violations) {
          if (item.introduced) introducedCount += 1;
          else preExistingCount += 1;
          add("invariant-violation", item.introduced ? "error" : "note",
            `${item.file}${item.line !== undefined ? `:${item.line}` : ""} ${item.message} [${item.ruleId}]${item.introduced ? "" : ` (already on ${shortHash(mergeBase)})`}`,
            { file: item.file, ...(item.line !== undefined ? { line: item.line } : {}) }, item.ruleId);
        }
      }
    }
    const invariants: PrInvariants = {
      rules: policy.invariants, filesChecked, introduced: introducedCount, preExisting: preExistingCount, durationMs: Date.now() - invariantStarted,
    };

    // 3. Affected tests: routed here, from the diff, never from the working tree's status.
    const maxHops = effectiveMaxHops(policy);
    const routed = changedFiles.length > 0 ? resolveAffectedTests(rootDir, changedFiles, { maxHops }) : { changedFiles: [], affectedTests: [] };
    const tests: PrTestEvidence = {
      required: policy.tests.requireAffectedTestsOnPr === true, maxHops, affectedTests: routed.affectedTests, run: false,
    };
    const changedSource = sourceFiles.filter((file) => !isTestFilePath(file));
    if (routed.affectedTests.length === 0) {
      if (changedSource.length > 0) {
        add("test-coverage-blind-spot", "warning",
          `${changedSource.length} changed source file(s), and no test imports ${changedSource.length === 1 ? "it" : "them"} within ${maxHops} hop(s): tests cannot verify ${changedSource.length === 1 ? "this change" : "these changes"}`);
      }
    } else if (options.runTests) {
      const command = options.testCommand ?? withTestFiles(policy.tests.command, routed.affectedTests) ?? buildAffectedTestCommand(routed.affectedTests, rootDir);
      tests.run = true;
      if (command) {
        tests.command = command.length > 300 ? `${command.slice(0, 297)}...` : command;
        const run = execAndDehydrate({ rootDir, command, ...(options.testTimeoutMs !== undefined ? { timeoutMs: options.testTimeoutMs } : {}) });
        tests.exitCode = run.exitCode;
        tests.durationMs = run.durationMs;
        tests.status = run.ok ? "PASS" : /^(TIMEOUT|OUTPUT-LIMIT)\b/.test(run.text) ? run.text.split(/\s/, 2).join(" ") : "FAIL";
        if (!run.ok) {
          tests.failureFingerprint = failureFingerprint(rootDir, command, run.text, changedFiles);
          add("affected-tests-failed", "error", `the affected tests did not pass (${tests.status}, exit code ${run.exitCode}); failure fingerprint ${tests.failureFingerprint}`);
        }
      }
    } else if (tests.required) {
      add("affected-tests-not-run", "error", `${routed.affectedTests.length} affected test(s) were not run in this check; verify-pr needs --run-tests`);
    }

    // 4. The policy itself: reported, never applied.
    if (policyChange.changed) {
      add("policy-changed-in-pr", policyChange.headError ? "error" : "warning",
        `${POLICY_FILE_NAME} ${policyChange.direction} in this pull request: ${policyChange.details.join("; ")}. Judged by the ${base} policy regardless`);
    }

    // 5. Extensions registered in code: their findings are the gate's own from here on.
    const extensionNames: string[] = [];
    for (const extension of registeredGateExtensions()) {
      if (!extension.evaluateInvariants && !extension.onAttestation) continue;
      extensionNames.push(extension.name);
      if (!extension.evaluateInvariants) continue;
      let found: GateExtensionFinding[];
      try {
        found = extension.evaluateInvariants({ rootDir, base, head, baseCommit, headCommit, mergeBase, changedFiles, sourceFiles, invariants }) ?? [];
      } catch (error) {
        throw new GateConfigError(`gate extension "${extension.name}" failed, so this pull request cannot be verified: ${error instanceof Error ? error.message : String(error)}`);
      }
      const rule = extensionRuleId(extension.name);
      for (const item of found.slice(0, MAX_EXTENSION_FINDINGS)) {
        const where = item.file === undefined ? "" : `${item.file}${item.line !== undefined ? `:${item.line}` : ""} `;
        add("extension-finding", item.severity, `${where}${item.message} [${rule}]`,
          { ...(item.file !== undefined ? { file: item.file } : {}), ...(item.line !== undefined ? { line: item.line } : {}) }, rule);
      }
    }

    findings.sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      (a.file ?? "").localeCompare(b.file ?? "") || (a.line ?? 0) - (b.line ?? 0));
    const failed = findings.some((finding) => finding.blocks);
    const report = finish({
      status: failed ? "FAIL" : "PASS", exitCode: failed ? 1 : 0, rootDir, base, head,
      baseCommit, headCommit, mergeBase, headTree, dirtyWorktree,
      enforcement: policy.enforcement, policySource: state.status === "loaded" ? "base-branch" : "missing", policyHash: state.policyHash,
      countTier: effectiveCountTier(policy),
      changedFiles, sourceFiles, blastRadius, tests, policyChange, invariants, extensions: extensionNames, findings,
      ...(() => {
        try {
          const cap = buildHandoffCapsule(rootDir, { includeBlastRadius: false });
          if (hasActionableHandoffSignal(cap) && (cap.goal || cap.decisions.length > 0 || cap.unresolvedDeadEnds.length > 0)) {
            return {
              handoff: {
                branch: cap.branch,
                ...(cap.lastAgent ? { lastAgent: cap.lastAgent.agentId } : {}),
                ...(cap.goal ? { goal: cap.goal } : {}),
                decisions: cap.decisions.slice(-4).map((d) => d.summary),
                unresolvedDeadEnds: cap.unresolvedDeadEnds.slice(-3).map((d) => `${d.id}: ${d.summary}`),
              },
            };
          }
        } catch {
          // non-fatal
        }
        return {};
      })(),
      index: { files: index.getFiles().length, fingerprint: `sha256:${contentSha256([...index.getFiles()].sort().join("\n"))}` },
      graphflowVersion: PACKAGE_VERSION, at: new Date().toISOString(),
    });
    // The attestation is complete from here: an extension may record it, never change it.
    for (const extension of registeredGateExtensions()) {
      if (!extension.onAttestation) continue;
      try {
        extension.onAttestation({ report, contentDigest: report.contentDigest });
      } catch (error) {
        throw new GateConfigError(`gate extension "${extension.name}" failed on the attestation: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return report;
  } catch (error) {
    const message = error instanceof GateConfigError ? error.message
      : `unexpected error during verification: ${error instanceof Error ? error.stack ?? error.message : String(error)}`;
    return configError(rootDir, base, head, message);
  }
}

// ── Rendering ─────────────────────────────────────────────────────────────────────

const MARK: Record<FindingSeverity, string> = { error: "❌", warning: "⚠️", note: "ℹ️" };
const cell = (text: string): string => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
const locationOf = (finding: PrFinding): string => (finding.file ? `${finding.file}${finding.line !== undefined ? `:${finding.line}` : ""}` : "—");
/** The rule an attestation should be read by: the fixed one, or the single policy invariant or extension behind the finding. */
const ruleLabel = (finding: PrFinding): string => finding.rule ?? GATE_RULES[finding.kind].id;

const invariantLine = (invariants: PrInvariants): string => invariants.rules.length === 0 ? "none declared"
  : `${invariants.rules.length} rule(s) over ${invariants.filesChecked} file(s) in ${invariants.durationMs} ms: ` +
    `${invariants.introduced} violated by this pull request, ${invariants.preExisting} already on the base`;

/** Markdown card for a PR comment or the job summary. */
export function formatPrCard(report: PrVerificationReport): string {
  const verdict = report.status === "PASS" ? "PASS" : report.status === "FAIL" ? "FAIL" : "CONFIG ERROR";
  const tests = report.tests;
  const testLine = tests.affectedTests.length === 0 ? "none affected"
    : tests.run ? `${tests.affectedTests.length} routed, ${tests.status ?? "FAIL"} (exit code ${tests.exitCode ?? "n/a"})`
      : `${tests.affectedTests.length} routed, not run${tests.required ? " (required)" : ""}`;
  const largest = report.blastRadius.symbols[0];
  const lines = [
    "## GraphFlow PR verification",
    "",
    `**${verdict}** · enforcement \`${report.enforcement}\` · policy \`${shortHash(report.policyHash)}\` from \`${report.base}\``,
    "",
    "| | |",
    "|---|---|",
    `| Range | \`${report.base}\` → \`${report.head}\` · merge base \`${shortHash(report.mergeBase)}\`${report.dirtyWorktree ? " · **dirty work tree**" : ""} |`,
    `| Changed files | ${report.changedFiles.length} (${report.sourceFiles.length} source) |`,
    `| Blast radius | ${report.blastRadius.totalCallSites} call site(s) over ${report.blastRadius.symbolsAnalysed} changed symbol(s)` +
      `${largest ? `; largest \`${largest.file}#${largest.symbol}\` (${largest.callSites})` : ""} |`,
    `| Evidence | proven ${report.blastRadius.provenCallSites} · typed ${report.blastRadius.typedCallSites} · heuristic ${report.blastRadius.heuristicCallSites} (counted tier: ${report.countTier}) |`,
    `| Affected tests | ${cell(testLine)} |`,
    `| Policy in this PR | ${report.policyChange.changed ? cell(report.policyChange.direction) : "unchanged"} |`,
    `| Invariants | ${cell(invariantLine(report.invariants))} |`,
    ...(report.extensions.length > 0 ? [`| Extensions | ${report.extensions.map((name) => cell(name)).join(", ")} |`] : []),
    "",
  ];
  if (report.policyChange.changed) {
    lines.push(`Policy change: ${cell(report.policyChange.details.join("; "))}.`, "");
  }
  lines.push(`### Findings (${report.findings.length})`, "");
  if (report.findings.length === 0) {
    lines.push("Nothing to report.");
  } else {
    lines.push("| Level | Rule | Location | Message |", "|---|---|---|---|");
    for (const finding of report.findings.slice(0, 50)) {
      lines.push(`| ${MARK[finding.severity]} ${finding.severity}${finding.blocks ? " **blocking**" : ""} | ${cell(ruleLabel(finding))} | \`${cell(locationOf(finding))}\` | ${cell(finding.message)} |`);
    }
    if (report.findings.length > 50) lines.push(`| … | | | ${report.findings.length - 50} more in the SARIF and JSON artifacts |`);
  }
  if (report.handoff) {
    lines.push("", "### Cross-Agent Session Context", "");
    if (report.handoff.goal) lines.push(`- **Goal:** ${cell(report.handoff.goal)}`);
    if (report.handoff.lastAgent) lines.push(`- **Last Agent:** \`${cell(report.handoff.lastAgent)}\``);
    if (report.handoff.decisions.length > 0) {
      lines.push(`- **Decisions:** ${report.handoff.decisions.map((d) => cell(d)).join(" · ")}`);
    }
    if (report.handoff.unresolvedDeadEnds.length > 0) {
      lines.push(`- **Unresolved Dead-Ends:** ${report.handoff.unresolvedDeadEnds.map((d) => cell(d)).join(" · ")}`);
    }
  }
  lines.push("",
    `[![Verified by GraphFlow](https://img.shields.io/badge/Verified%20by-GraphFlow-2f6fed)](https://github.com/Roarpeng/GraphFlow)`,
    `<sub>Rebuilt from the diff and the base-branch policy, not from local claims · GraphFlow v${report.graphflowVersion} · attestation \`${shortHash(report.contentDigest)}\`</sub>`,
    "");
  return lines.join("\n");
}

/** Plain-text summary for the terminal. */
export function formatPrSummary(report: PrVerificationReport): string {
  const status = report.status === "PASS" ? "PASS" : report.status === "FAIL" ? "FAIL" : "CONFIG_ERROR";
  const largest = report.blastRadius.symbols[0];
  const lines = [
    `VERIFY-PR [${status}] ${report.base} (${shortHash(report.baseCommit)}) -> ${report.head} (${shortHash(report.headCommit)})`,
    `enforcement ${report.enforcement}, policy ${report.policyHash} from ${report.base}${report.dirtyWorktree ? ", DIRTY work tree" : ""}`,
    `changed ${report.changedFiles.length} file(s), ${report.sourceFiles.length} source; blast radius ${report.blastRadius.totalCallSites} call site(s) over ${report.blastRadius.symbolsAnalysed} symbol(s)` +
      (largest ? ` (largest ${largest.file}#${largest.symbol} ${largest.callSites})` : "") +
      `; evidence proven ${report.blastRadius.provenCallSites} / typed ${report.blastRadius.typedCallSites} / heuristic ${report.blastRadius.heuristicCallSites}, counted tier ${report.countTier}`,
    `affected tests ${report.tests.affectedTests.length}: ${report.tests.run ? `${report.tests.status} exit ${report.tests.exitCode}` : "not run"}; policy in PR ${report.policyChange.changed ? report.policyChange.direction : "unchanged"}`,
    `invariants ${report.invariants.rules.length} rule(s) over ${report.invariants.filesChecked} file(s): ${report.invariants.introduced} introduced, ${report.invariants.preExisting} already on the base` +
      (report.extensions.length > 0 ? `; extensions ${report.extensions.join(", ")}` : ""),
  ];
  for (const finding of report.findings) {
    lines.push(`${ruleLabel(finding)} ${finding.severity}${finding.blocks ? " [blocking]" : ""} ${locationOf(finding)} ${finding.message}`);
  }
  return lines.join("\n");
}

/** Recompute the digest of a report, to check an artifact against its content. */
export function prReportDigest(report: PrVerificationReport): string {
  const { contentDigest, ...rest } = report;
  return `sha256:${contentSha256(canonicalJson(rest))}`;
}

/** The attestation as written by `--out-json`; recompute `contentDigest` to check it was not edited. */
export function readAttestation(path: string): { report: PrVerificationReport; intact: boolean } {
  const report = JSON.parse(readFileSync(path, "utf8")) as PrVerificationReport;
  return { report, intact: prReportDigest(report) === report.contentDigest };
}
