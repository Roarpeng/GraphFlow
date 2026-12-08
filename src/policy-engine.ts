/**
 * GraphFlow v5 — Repository policy engine (`src/policy-engine.ts`)
 *
 * The policy is a tracked file at the repository root (`graphflow.policy.json`,
 * JSONC — ADR-006). It turns the governance metadata the four tools already declare
 * (`_meta` risk / capabilities / writeScope) into one deterministic verdict:
 *
 *   ALLOW | WARN | ELICIT | BLOCK
 *
 * evaluated in a fixed order — denied command patterns, circuit breaker, protected
 * paths, blast-radius thresholds, default allow — before anything is written or
 * executed. `enforcement: "strict"` enforces the verdict; the default `advisory`
 * downgrades BLOCK to WARN, so a missing or permissive policy never gets in the way.
 *
 * This module is pure: no AST, no index, no git. AST-aware call-site counts and the
 * tool wiring live in `policy-gate.ts`. Local enforcement is not a security boundary
 * (the machine owner can delete it); CI is the trust anchor (ADR-003).
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { contentSha256 } from "./edit-transaction.js";
import type { GraphFlowToolCapability, GraphFlowToolRisk, ToolGovernanceMeta } from "./mcp-server.js";
import { stripJsonComments } from "./semantic-index.js";

/** Tracked policy file, relative to the repository root. Never under `.graphflow/` (self-ignored). */
export const POLICY_FILE_NAME = "graphflow.policy.json";
/** Bound on one deny pattern. Patterns come from the tracked policy, but stay bounded anyway. */
const MAX_PATTERN_LENGTH = 500;
/** Bound on the test command PR verification runs (`tests.command`). */
const MAX_TEST_COMMAND_LENGTH = 300;
/** Router ceiling of `resolveAffectedTests`; a policy may lower it, never raise it. */
export const MAX_ROUTING_HOPS = 6;

export type PolicyEnforcement = "advisory" | "strict";
export type ProtectedPathAction = "warn" | "elicit" | "block";
export type CountTier = "all" | "proven";
export type ToolWriteScope = ToolGovernanceMeta["graphflow/writeScope"];

export interface ProtectedPathRule {
  /** Glob relative to the repository root, e.g. `src/auth/**`. */
  pattern: string;
  action: ProtectedPathAction;
  minApprovers?: number;
}

export interface BlastRadiusPolicy {
  warnCallSites?: number;
  elicitCallSites?: number;
  blockCallSites?: number;
  /** `proven` counts only call sites the semantic index proved (ADR-004). Default `all`. */
  countTier?: CountTier;
}

export interface TestsPolicy {
  requireAffectedTestsOnPr?: boolean;
  maxHops?: number;
  /**
   * Command PR verification runs for the affected tests. `{tests}` is replaced by the
   * affected test files (appended when absent). Default: the runner detected in the repository.
   */
  command?: string;
}

export interface CircuitBreakerPolicy {
  maxConsecutiveFailures?: number;
  onTrip?: "rescue-only" | "block";
}

export interface CommandsPolicy {
  /** Case-insensitive regular expressions matched against the whole command line. */
  denyPatterns?: string[];
}

export type InvariantKind = "forbidImport" | "requireWrapper" | "forbidCallInPath" | "signatureFreeze" | "forbidExport";

/**
 * One architecture invariant (M6): a team rule such as "controllers do not import the
 * database client" written as data, and compiled by `invariants.ts` into a deterministic
 * assertion over the AST. The same rule runs locally (`gf_edit`) and in CI (`verify-pr`).
 */
export interface InvariantRule {
  /** Stable and unique in the policy: findings, SARIF and the evidence ledger name the rule by it. */
  id: string;
  kind: InvariantKind;
  /** Glob relative to the repository root: the files the rule applies to. */
  in: string;
  /** `forbidImport` (required) / `forbidCallInPath` (optional): the module. A bare name also covers its subpaths. */
  from?: string;
  /** `forbidCallInPath` / `requireWrapper`: the called name, or `receiver.name` to match only member calls. */
  call?: string;
  /** `requireWrapper`: the only module the call may come from. */
  wrapper?: string;
  /** `forbidCallInPath` (optional): semantic receiver class/type name (e.g. "PrismaClient") so unrelated same-named methods do not false-positive. */
  receiverType?: string;
  /** `signatureFreeze` / `forbidExport`: the symbol name. */
  symbol?: string;
  /** `forbidExport`: regex pattern matched against exported symbol names (e.g. "^_|Internal$"). */
  pattern?: string;
  /** `signatureFreeze`: the frozen parameter names. The base-branch (or pre-edit) declaration when omitted. */
  params?: string[];
  /** Shown with every violation. A sentence derived from the rule when omitted. */
  message?: string;
}

export interface PolicyFile {
  version: 1;
  enforcement: PolicyEnforcement;
  protectedPaths: ProtectedPathRule[];
  blastRadius: BlastRadiusPolicy;
  tests: TestsPolicy;
  circuitBreaker: CircuitBreakerPolicy;
  commands: CommandsPolicy;
  /** Architecture invariants, evaluated by `invariants.ts`. Unbounded: a rule is data, not code. */
  invariants: InvariantRule[];
}

/** What a policy without the file does: advisory, no rules. Existing behaviour is unchanged. */
export const DEFAULT_POLICY: PolicyFile = {
  version: 1,
  enforcement: "advisory",
  protectedPaths: [],
  blastRadius: {},
  tests: {},
  circuitBreaker: {},
  commands: {},
  invariants: [],
};

export function effectiveMaxHops(policy: PolicyFile): number {
  return Math.min(MAX_ROUTING_HOPS, Math.max(1, policy.tests.maxHops ?? MAX_ROUTING_HOPS));
}

export function effectiveMaxFailures(policy: PolicyFile): number {
  return Math.max(1, policy.circuitBreaker.maxConsecutiveFailures ?? 3);
}

export function effectiveOnTrip(policy: PolicyFile): "rescue-only" | "block" {
  return policy.circuitBreaker.onTrip ?? "rescue-only";
}

export function effectiveCountTier(policy: PolicyFile): CountTier {
  return policy.blastRadius.countTier ?? "all";
}

// ── Glob and path helpers ────────────────────────────────────────────────────────

/**
 * Minimal glob → RegExp: a double star spans directories, a single star and `?` stay
 * inside one path segment. A double star between two slashes also matches zero
 * directories (`a/<**>/b` matches `a/b`); a trailing double star matches everything below.
 */
export function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1; // i is the second star
        const atStart = i === 1;
        const prevSlash = !atStart && pattern[i - 2] === "/";
        if (pattern[i + 1] === "/" && (atStart || prevSlash)) {
          i += 1; // `**/` is zero or more directories: `a/**/b` also matches `a/b`
          source += "(?:.*/)?";
        } else {
          source += ".*"; // trailing (`src/**`) or bare `**`
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}

/** `realpathSync.native` resolves 8.3 aliases and symlinks but prefixes `\\?\` on Windows. */
function stripUncPrefix(path: string): string {
  if (path.startsWith("\\\\?\\UNC\\")) return `\\\\${path.slice(8)}`;
  if (path.startsWith("\\\\?\\")) return path.slice(4);
  return path;
}

/**
 * Real path of `path`, falling back to its deepest existing ancestor (targets need not exist
 * yet). What does not exist is appended name by name, so it is spelled like the root it is
 * later measured against: `realpathSync.native` answers for what exists only.
 */
function realpathish(path: string): string {
  try {
    return stripUncPrefix(realpathSync.native(path));
  } catch {
    const missing: string[] = [];
    let existing = path;
    for (let depth = 0; depth < 128; depth++) {
      const parent = dirname(existing);
      if (parent === existing) break;
      missing.unshift(basename(existing));
      existing = parent;
      try {
        return stripUncPrefix(join(realpathSync.native(existing), ...missing));
      } catch {
        // this ancestor is missing too
      }
    }
    return stripUncPrefix(resolve(path));
  }
}

/**
 * Repository-relative, `/`-separated form of a target path. Absolute paths, backslashes,
 * `./` prefixes, 8.3 aliases and symlinks all normalize to the same key (the Windows
 * realpath treatment mirrors `src/branch-scope.ts`, see commit 114abe5).
 */
export function normalizePolicyPath(rootDir: string, rawPath: string): string {
  const trimmed = rawPath.trim();
  const root = realpathish(rootDir);
  const absolute = isAbsolute(trimmed) ? trimmed : resolve(rootDir, trimmed.replace(/\\/g, "/").replace(/^\.\//, ""));
  const rel = relative(root, realpathish(absolute)).split(sep).join("/");
  return rel === "" ? "." : rel;
}

function foldCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

/** First protected-path rule that matches a normalized repository-relative path. */
export function matchProtectedPath(policy: PolicyFile, relPath: string): ProtectedPathRule | undefined {
  const target = foldCase(relPath);
  for (const rule of policy.protectedPaths) {
    const glob = foldCase(rule.pattern.replace(/\\/g, "/").replace(/^\.\//, ""));
    if (globToRegExp(glob).test(target)) return rule;
  }
  return undefined;
}

// ── Invariants ───────────────────────────────────────────────────────────────────

const MAX_INVARIANT_ID_LENGTH = 100;
const MAX_INVARIANT_MESSAGE_LENGTH = 500;
/** Letters, digits, `_` and `-`: the rule id becomes a SARIF rule id, where other characters are not portable. */
const INVARIANT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const INVARIANT_KINDS: readonly InvariantKind[] = ["forbidImport", "requireWrapper", "forbidCallInPath", "signatureFreeze", "forbidExport"];
const INVARIANT_KEYS: Record<InvariantKind, readonly string[]> = {
  forbidImport: ["id", "kind", "in", "from", "message"],
  forbidCallInPath: ["id", "kind", "in", "call", "from", "receiverType", "message"],
  requireWrapper: ["id", "kind", "in", "call", "wrapper", "message"],
  signatureFreeze: ["id", "kind", "in", "symbol", "params", "message"],
  forbidExport: ["id", "kind", "in", "symbol", "pattern", "message"],
};
const INVARIANT_REQUIRED: Record<InvariantKind, readonly (keyof InvariantRule)[]> = {
  forbidImport: ["id", "in", "from"],
  forbidCallInPath: ["id", "in", "call"],
  requireWrapper: ["id", "in", "call", "wrapper"],
  signatureFreeze: ["id", "in", "symbol"],
  forbidExport: ["id", "in"],
};

function readText(value: unknown, where: string, max: number, errors: string[]): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    errors.push(`${where} must be a non-empty string`);
    return undefined;
  }
  if (value.trim().length > max) {
    errors.push(`${where} is longer than ${max} characters`);
    return undefined;
  }
  return value.trim();
}

/** A call name is `name` or `receiver.name`, both plain identifiers. */
function readCallName(value: unknown, where: string, errors: string[]): string | undefined {
  const text = readText(value, where, 200, errors);
  if (text === undefined) return undefined;
  const parts = text.split(".");
  if (parts.length <= 2 && parts.every((part) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part))) return text;
  errors.push(`${where} must be a call name such as "fetch" or "console.log"`);
  return undefined;
}

/** Validate `policy.invariants`. A rule with any invalid field is left out; the policy itself is rejected. */
function parseInvariants(raw: unknown, errors: string[]): InvariantRule[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    errors.push("policy.invariants must be an array");
    return [];
  }
  const rules: InvariantRule[] = [];
  const ids = new Set<string>();
  raw.forEach((entry: unknown, index: number) => {
    const where = `policy.invariants[${index}]`;
    if (!isObject(entry)) {
      errors.push(`${where} must be an object`);
      return;
    }
    const kind = INVARIANT_KINDS.find((candidate) => candidate === entry.kind);
    if (kind === undefined) {
      errors.push(`${where}.kind must be one of ${INVARIANT_KINDS.join(", ")}`);
      return;
    }
    checkKeys(entry, INVARIANT_KEYS[kind], where, errors);
    const id = readText(entry.id, `${where}.id`, MAX_INVARIANT_ID_LENGTH, errors);
    if (id !== undefined && !INVARIANT_ID_PATTERN.test(id)) {
      errors.push(`${where}.id must start with a letter and use only letters, digits, "_" and "-"`);
      return;
    }
    if (id !== undefined && ids.has(id)) errors.push(`${where}.id "${id}" is used by another invariant`);
    const draft: { [K in keyof InvariantRule]: InvariantRule[K] | undefined } = {
      id,
      kind,
      in: readText(entry.in, `${where}.in`, MAX_PATTERN_LENGTH, errors),
    };
    if (entry.message !== undefined) draft.message = readText(entry.message, `${where}.message`, MAX_INVARIANT_MESSAGE_LENGTH, errors);
    if (kind === "forbidImport" || (kind === "forbidCallInPath" && entry.from !== undefined)) {
      draft.from = readText(entry.from, `${where}.from`, MAX_PATTERN_LENGTH, errors);
    }
    if (kind === "forbidCallInPath" || kind === "requireWrapper") draft.call = readCallName(entry.call, `${where}.call`, errors);
    if (kind === "requireWrapper") draft.wrapper = readText(entry.wrapper, `${where}.wrapper`, MAX_PATTERN_LENGTH, errors);
    if (kind === "forbidCallInPath" && entry.receiverType !== undefined) {
      draft.receiverType = readText(entry.receiverType, `${where}.receiverType`, 200, errors);
    }
    if (kind === "forbidExport") {
      if (entry.symbol !== undefined) {
        draft.symbol = readText(entry.symbol, `${where}.symbol`, 200, errors);
      }
      if (entry.pattern !== undefined) {
        const pat = readText(entry.pattern, `${where}.pattern`, MAX_PATTERN_LENGTH, errors);
        if (pat !== undefined) {
          try {
            new RegExp(pat);
            draft.pattern = pat;
          } catch {
            errors.push(`${where}.pattern is not a valid regular expression`);
          }
        }
      }
      if (entry.symbol === undefined && entry.pattern === undefined) {
        errors.push(`${where} (forbidExport) requires either "symbol" or "pattern"`);
      }
    }
    if (kind === "signatureFreeze") {
      draft.symbol = readText(entry.symbol, `${where}.symbol`, 200, errors);
      if (entry.params !== undefined) {
        if (!Array.isArray(entry.params) || entry.params.some((name) => typeof name !== "string" || !String(name).trim())) {
          errors.push(`${where}.params must be an array of non-empty parameter names`);
        } else {
          draft.params = (entry.params as string[]).map((name) => name.trim());
        }
      }
    }
    if (id !== undefined) ids.add(id);
    if (INVARIANT_REQUIRED[kind].some((key) => draft[key] === undefined)) return;
    rules.push({
      id: draft.id!, kind, in: draft.in!,
      ...(draft.from !== undefined ? { from: draft.from } : {}),
      ...(draft.call !== undefined ? { call: draft.call } : {}),
      ...(draft.wrapper !== undefined ? { wrapper: draft.wrapper } : {}),
      ...(draft.receiverType !== undefined ? { receiverType: draft.receiverType } : {}),
      ...(draft.symbol !== undefined ? { symbol: draft.symbol } : {}),
      ...(draft.pattern !== undefined ? { pattern: draft.pattern } : {}),
      ...(draft.params !== undefined ? { params: draft.params } : {}),
      ...(draft.message !== undefined ? { message: draft.message } : {}),
    });
  });
  return rules;
}

// ── Parsing and validation ───────────────────────────────────────────────────────

type RawObject = Record<string, unknown>;

const isObject = (value: unknown): value is RawObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function checkKeys(value: RawObject, allowed: readonly string[], where: string, errors: string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`${where}: unknown key "${key}"`);
  }
}

function readCount(value: unknown, where: string, errors: string[]): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    errors.push(`${where} must be a non-negative integer`);
    return undefined;
  }
  return value;
}

function readEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
  where: string,
  errors: string[]
): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !allowed.includes(value as T)) {
    errors.push(`${where} must be one of ${allowed.join("|")}`);
    return fallback;
  }
  return value as T;
}

/**
 * Parse and validate policy text. Every violation is reported, unknown keys are
 * rejected (a typo must not silently disable a rule), and the result is rebuilt in a
 * fixed key order so the policy digest is stable.
 */
export function parsePolicyText(text: string): { ok: true; policy: PolicyFile } | { ok: false; error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stripJsonComments(text));
  } catch (error) {
    return { ok: false, error: `not valid JSONC: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isObject(raw)) return { ok: false, error: "top level must be a JSON object" };

  const errors: string[] = [];
  checkKeys(raw, ["version", "enforcement", "protectedPaths", "blastRadius", "tests", "circuitBreaker", "commands", "invariants"],
    "policy", errors);
  if (raw.version !== undefined && raw.version !== 1) errors.push("policy.version must be 1");
  const enforcement = readEnum(raw.enforcement, ["advisory", "strict"] as const, "advisory", "policy.enforcement", errors);

  const protectedPaths: ProtectedPathRule[] = [];
  if (raw.protectedPaths !== undefined && !Array.isArray(raw.protectedPaths)) {
    errors.push("policy.protectedPaths must be an array");
  }
  const rules = Array.isArray(raw.protectedPaths) ? raw.protectedPaths : [];
  rules.forEach((entry: unknown, index: number) => {
    const where = `policy.protectedPaths[${index}]`;
    if (!isObject(entry)) {
      errors.push(`${where} must be an object`);
      return;
    }
    checkKeys(entry, ["pattern", "action", "minApprovers"], where, errors);
    const pattern = entry.pattern;
    if (typeof pattern !== "string" || !pattern.trim()) {
      errors.push(`${where}.pattern must be a non-empty string`);
      return;
    }
    const action = readEnum(entry.action, ["warn", "elicit", "block"] as const, "elicit", `${where}.action`, errors);
    const minApprovers = readCount(entry.minApprovers, `${where}.minApprovers`, errors);
    protectedPaths.push({ pattern: pattern.trim(), action, ...(minApprovers !== undefined ? { minApprovers } : {}) });
  });

  const blastRadius: BlastRadiusPolicy = {};
  if (raw.blastRadius !== undefined) {
    if (!isObject(raw.blastRadius)) errors.push("policy.blastRadius must be an object");
    else {
      checkKeys(raw.blastRadius, ["warnCallSites", "elicitCallSites", "blockCallSites", "countTier"], "policy.blastRadius", errors);
      const warnCallSites = readCount(raw.blastRadius.warnCallSites, "policy.blastRadius.warnCallSites", errors);
      const elicitCallSites = readCount(raw.blastRadius.elicitCallSites, "policy.blastRadius.elicitCallSites", errors);
      const blockCallSites = readCount(raw.blastRadius.blockCallSites, "policy.blastRadius.blockCallSites", errors);
      const countTier = readEnum(raw.blastRadius.countTier, ["all", "proven"] as const, "all", "policy.blastRadius.countTier", errors);
      Object.assign(blastRadius,
        warnCallSites === undefined ? {} : { warnCallSites },
        elicitCallSites === undefined ? {} : { elicitCallSites },
        blockCallSites === undefined ? {} : { blockCallSites },
        countTier === "all" ? {} : { countTier });
    }
  }

  const tests: TestsPolicy = {};
  if (raw.tests !== undefined) {
    if (!isObject(raw.tests)) errors.push("policy.tests must be an object");
    else {
      checkKeys(raw.tests, ["requireAffectedTestsOnPr", "maxHops", "command"], "policy.tests", errors);
      if (raw.tests.requireAffectedTestsOnPr !== undefined && typeof raw.tests.requireAffectedTestsOnPr !== "boolean") {
        errors.push("policy.tests.requireAffectedTestsOnPr must be a boolean");
      }
      const maxHops = readCount(raw.tests.maxHops, "policy.tests.maxHops", errors);
      if (maxHops !== undefined && (maxHops < 1 || maxHops > MAX_ROUTING_HOPS)) {
        errors.push(`policy.tests.maxHops must be between 1 and ${MAX_ROUTING_HOPS}`);
      }
      const command = raw.tests.command;
      if (command !== undefined && (typeof command !== "string" || !command.trim())) {
        errors.push("policy.tests.command must be a non-empty string");
      } else if (typeof command === "string" && command.length > MAX_TEST_COMMAND_LENGTH) {
        errors.push(`policy.tests.command is longer than ${MAX_TEST_COMMAND_LENGTH} characters`);
      }
      Object.assign(tests,
        raw.tests.requireAffectedTestsOnPr === true ? { requireAffectedTestsOnPr: true } : {},
        maxHops !== undefined && maxHops >= 1 && maxHops <= MAX_ROUTING_HOPS ? { maxHops } : {},
        typeof command === "string" && command.trim() && command.length <= MAX_TEST_COMMAND_LENGTH ? { command } : {});
    }
  }

  const circuitBreaker: CircuitBreakerPolicy = {};
  if (raw.circuitBreaker !== undefined) {
    if (!isObject(raw.circuitBreaker)) errors.push("policy.circuitBreaker must be an object");
    else {
      checkKeys(raw.circuitBreaker, ["maxConsecutiveFailures", "onTrip"], "policy.circuitBreaker", errors);
      const maxConsecutiveFailures = readCount(raw.circuitBreaker.maxConsecutiveFailures, "policy.circuitBreaker.maxConsecutiveFailures", errors);
      const onTrip = readEnum(raw.circuitBreaker.onTrip, ["rescue-only", "block"] as const, "rescue-only", "policy.circuitBreaker.onTrip", errors);
      Object.assign(circuitBreaker,
        maxConsecutiveFailures === undefined ? {} : { maxConsecutiveFailures },
        onTrip === "rescue-only" ? {} : { onTrip });
    }
  }

  const commands: CommandsPolicy = {};
  if (raw.commands !== undefined) {
    if (!isObject(raw.commands)) errors.push("policy.commands must be an object");
    else {
      checkKeys(raw.commands, ["denyPatterns"], "policy.commands", errors);
      const patterns = raw.commands.denyPatterns;
      if (patterns !== undefined && !Array.isArray(patterns)) errors.push("policy.commands.denyPatterns must be an array");
      const denyPatterns: string[] = [];
      (Array.isArray(patterns) ? patterns : []).forEach((entry: unknown, index: number) => {
        const where = `policy.commands.denyPatterns[${index}]`;
        if (typeof entry !== "string" || !entry.trim()) {
          errors.push(`${where} must be a non-empty string`);
          return;
        }
        if (entry.length > MAX_PATTERN_LENGTH) {
          errors.push(`${where} is longer than ${MAX_PATTERN_LENGTH} characters`);
          return;
        }
        try {
          new RegExp(entry, "i");
        } catch (error) {
          errors.push(`${where} is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`);
          return;
        }
        denyPatterns.push(entry);
      });
      if (denyPatterns.length > 0) commands.denyPatterns = denyPatterns;
    }
  }

  const invariants = parseInvariants(raw.invariants, errors);

  if (errors.length > 0) return { ok: false, error: errors.join("; ") };
  return { ok: true, policy: { version: 1, enforcement, protectedPaths, blastRadius, tests, circuitBreaker, commands, invariants } };
}

/** Stable digest of a validated policy (comments and key order do not affect it). */
export function policyDigest(policy: PolicyFile): string {
  return `sha256:${contentSha256(JSON.stringify(policy))}`;
}

// ── Loading ──────────────────────────────────────────────────────────────────────

export type PolicyLoadState =
  | {
      status: "loaded";
      policy: PolicyFile;
      policyHash: string;
      denyRegex: readonly RegExp[];
      strictRequested: boolean;
    }
  | {
      status: "missing";
      /** The inert defaults. */
      policy: PolicyFile;
      policyHash: string;
      denyRegex: readonly RegExp[];
      strictRequested: false;
    }
  | {
      status: "invalid";
      policy: undefined;
      policyHash: string;
      denyRegex: readonly RegExp[];
      error: string;
      /** The unparsable text still asks for `enforcement: "strict"`, so callers fail closed. */
      strictRequested: boolean;
    };

const digestOf = policyDigest;

/**
 * Load the repository policy. `options.raw` evaluates a given text instead of the file
 * on disk (CI passes the base-branch version, see `pr-verifier.ts`).
 */
export function loadPolicy(rootDir: string, options: { raw?: string } = {}): PolicyLoadState {
  let text: string | undefined = options.raw;
  if (text === undefined) {
    const path = join(rootDir, POLICY_FILE_NAME);
    if (!existsSync(path)) {
      return { status: "missing", policy: DEFAULT_POLICY, policyHash: digestOf(DEFAULT_POLICY), denyRegex: [], strictRequested: false };
    }
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      return {
        status: "invalid",
        policy: undefined,
        policyHash: "sha256:invalid",
        denyRegex: [],
        error: `unreadable: ${error instanceof Error ? error.message : String(error)}`,
        strictRequested: false,
      };
    }
  }
  if (text.trim() === "") {
    return { status: "missing", policy: DEFAULT_POLICY, policyHash: digestOf(DEFAULT_POLICY), denyRegex: [], strictRequested: false };
  }
  const parsed = parsePolicyText(text);
  if (!parsed.ok) {
    let strictRequested = false;
    try {
      strictRequested = /["']?enforcement["']?\s*:\s*["']strict["']/.test(stripJsonComments(text));
    } catch {
      strictRequested = false;
    }
    return { status: "invalid", policy: undefined, policyHash: "sha256:invalid", denyRegex: [], error: parsed.error, strictRequested };
  }
  return {
    status: "loaded",
    policy: parsed.policy,
    policyHash: policyDigest(parsed.policy),
    denyRegex: (parsed.policy.commands.denyPatterns ?? []).map((pattern) => new RegExp(pattern, "i")),
    strictRequested: parsed.policy.enforcement === "strict",
  };
}

// ── Evaluation ───────────────────────────────────────────────────────────────────

export type PolicyDecisionKind = "ALLOW" | "WARN" | "ELICIT" | "BLOCK";
export type PolicyRequiredAction = "human_elicit" | "senior_review" | "rollback" | "override_with_reason";

export interface PolicyEvaluationInput {
  tool: string;
  risk: GraphFlowToolRisk;
  capabilities: GraphFlowToolCapability[];
  writeScope: ToolWriteScope;
  /** Paths this call would write. Normalized before matching. */
  targetFiles?: string[];
  command?: string;
  blastRadiusCallSites?: number;
  /** Only meaningful once blast-radius results carry resolution tiers (ADR-004). */
  provenCallSites?: number;
  consecutiveFailures?: number;
}

export interface PolicyDecision {
  decision: PolicyDecisionKind;
  ruleId: string;
  reason: string;
  /** SHA-256 of the canonical policy; what the verdict was made against. */
  policyHash: string;
  /** `default` when the file is missing or invalid. */
  policySource: "file" | "default";
  enforcement: PolicyEnforcement;
  requiredAction?: PolicyRequiredAction;
}

const SEVERITY: Record<PolicyDecisionKind, number> = { ALLOW: 0, WARN: 1, ELICIT: 2, BLOCK: 3 };

const moreSevere = (a: PolicyDecision, b: PolicyDecision): PolicyDecision => (SEVERITY[b.decision] > SEVERITY[a.decision] ? b : a);

/** What actually happens: `advisory` downgrades BLOCK to WARN and keeps ELICIT (it only asks a human). */
export function enforcedKind(decision: PolicyDecision): PolicyDecisionKind {
  if (decision.enforcement === "strict") return decision.decision;
  return decision.decision === "BLOCK" ? "WARN" : decision.decision;
}

/**
 * Deterministic policy verdict. Rule order: denied command → circuit breaker →
 * protected paths ∥ blast-radius thresholds → default allow. Within the last group the
 * most severe matching rule wins, so a `block` path is never masked by a `warn` threshold.
 */
export function evaluatePolicy(
  rootDir: string,
  input: PolicyEvaluationInput,
  state: PolicyLoadState = loadPolicy(rootDir)
): PolicyDecision {
  const policySource = state.status === "loaded" ? "file" : "default";
  const enforcement = state.policy?.enforcement ?? (state.strictRequested ? "strict" : "advisory");
  const make = (
    decision: PolicyDecisionKind,
    ruleId: string,
    reason: string,
    requiredAction?: PolicyRequiredAction
  ): PolicyDecision => ({
    decision,
    ruleId,
    reason,
    policyHash: state.policyHash,
    policySource,
    enforcement,
    ...(requiredAction ? { requiredAction } : {}),
  });

  if (state.status === "invalid") {
    return state.strictRequested
      ? make("BLOCK", "policy-invalid", `${POLICY_FILE_NAME} is invalid (${state.error}); failing closed`, "senior_review")
      : make("WARN", "policy-invalid", `${POLICY_FILE_NAME} is invalid (${state.error}); using the default advisory policy`);
  }
  const policy = state.policy;

  if (input.command !== undefined) {
    for (const [index, regex] of state.denyRegex.entries()) {
      if (regex.test(input.command)) {
        const pattern = policy.commands.denyPatterns?.[index] ?? "";
        return make("BLOCK", `deny-command:${index + 1}`, `"${input.tool}" matches denied pattern ${index + 1} (${pattern})`, "override_with_reason");
      }
    }
  }

  const maxFailures = effectiveMaxFailures(policy);
  if (effectiveOnTrip(policy) === "block" &&
      input.consecutiveFailures !== undefined && input.consecutiveFailures >= maxFailures) {
    return make("BLOCK", "circuit-breaker",
      `${input.consecutiveFailures} consecutive failures reached the limit (${maxFailures}); inspect diagnostics or override with a reason`,
      "override_with_reason");
  }

  let verdict = make("ALLOW", "default-allow", "no policy rule matched");

  if (input.targetFiles !== undefined && policy.protectedPaths.length > 0) {
    for (const target of input.targetFiles) {
      const rel = normalizePolicyPath(rootDir, target);
      const rule = matchProtectedPath(policy, rel);
      if (!rule) continue;
      verdict = moreSevere(verdict, rule.action === "block"
        ? make("BLOCK", `protected-path:${rule.pattern}`, `${rel} is protected (${rule.pattern}); the repository policy blocks this change`,
          rule.minApprovers ? "senior_review" : undefined)
        : rule.action === "elicit"
          ? make("ELICIT", `protected-path:${rule.pattern}`, `${rel} is protected (${rule.pattern}); a human must confirm this change`, "human_elicit")
          : make("WARN", `protected-path:${rule.pattern}`, `${rel} is protected (${rule.pattern})`));
    }
  }

  const radius = policy.blastRadius;
  const tier = effectiveCountTier(policy);
  const count = tier === "proven" && input.provenCallSites !== undefined
    ? input.provenCallSites
    : input.blastRadiusCallSites;
  if (count !== undefined) {
    const label = `${count} ${tier === "proven" ? "proven " : ""}call site(s)`;
    verdict = moreSevere(verdict, radius.blockCallSites !== undefined && count >= radius.blockCallSites
      ? make("BLOCK", "blast-radius", `${label} reach the block threshold (${radius.blockCallSites})`, "senior_review")
      : radius.elicitCallSites !== undefined && count >= radius.elicitCallSites
        ? make("ELICIT", "blast-radius", `${label} reach the elicit threshold (${radius.elicitCallSites})`, "human_elicit")
        : radius.warnCallSites !== undefined && count >= radius.warnCallSites
          ? make("WARN", "blast-radius", `${label} reach the warn threshold (${radius.warnCallSites})`)
          : verdict);
  }
  return verdict;
}

/** One-line, log-friendly form of a verdict. */
export function formatDecision(decision: PolicyDecision): string {
  const action = decision.requiredAction ? ` → ${decision.requiredAction}` : "";
  return `${decision.decision} [policy:${decision.ruleId}] ${decision.reason}${action}`;
}
