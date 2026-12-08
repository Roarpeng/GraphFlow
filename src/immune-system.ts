/**
 * GraphFlow — Self-Evolving Repository Immune System (`src/immune-system.ts`)
 *
 * Built for the spiral where foundation models absorb tools and host agents
 * internalize skills: instead of competing with host features, GraphFlow turns
 * the Git repository itself into a vendor-neutral, zero-LLM, self-evolving
 * verification immune system:
 *
 *  1. `bootstrapRepositoryImmuneSystem` (`graphflow init`):
 *     - Inspects the workspace AST, high-fan-in hubs, public entrypoints, and Git
 *       fix-commit history (`mineRuleCandidates`).
 *     - Pre-verifies EVERY candidate invariant with `evaluateWorkspaceInvariants`:
 *       only rules with ZERO violations on the current tree enter
 *       `graphflow.policy.json` (guaranteed zero Day-1 false blocks).
 *     - Optionally installs `.github/workflows/graphflow-gate.yml` (reusable
 *       `action.yml`) and an idempotent Git `pre-push` hook so ANY agent — even
 *       one with zero MCP or hook support — is deterministically gated.
 *
 *  2. `immunizeRepository` (`graphflow immunize`):
 *     - Compiles Git fix-commit patterns into new, verified, deduplicated deterministic
 *       antibodies (`InvariantRule`s) in `graphflow.policy.json`, and reports the
 *       repeated dead-ends of the Cross-Agent Session Bus as hints.
 */

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { mineRuleCandidates } from "./audit-repo.js";
import { resolveGitLocation } from "./branch-scope.js";
import { evaluateWorkspaceInvariants } from "./invariants.js";
import {
  DEFAULT_POLICY,
  POLICY_FILE_NAME,
  loadPolicy,
  parsePolicyText,
  type InvariantRule,
  type PolicyFile,
  type ProtectedPathRule,
} from "./policy-engine.js";
import { loadBranchSessionState } from "./session-bus.js";
import { getWorkspaceAstIndex } from "./slicer.js";

const GIT_HOOK_BEGIN = "# GRAPHFLOW-IMMUNE-BEGIN";
const GIT_HOOK_END = "# GRAPHFLOW-IMMUNE-END";

export interface ImmuneAntibody {
  rule: InvariantRule;
  source: "structure" | "git-history" | "session-dead-end";
  reason: string;
  cleanOnMain: boolean;
  existingViolations: number;
}

export interface BootstrapOptions {
  /** Write `enforcement: "strict"` instead of `"advisory"` (default: false -> advisory). */
  strict?: boolean;
  /** Also write `.github/workflows/graphflow-gate.yml` using the reusable GitHub Action. */
  withCi?: boolean;
  /** Also install an idempotent Git `pre-push` hook for agent-agnostic local gating. */
  withGitHook?: boolean;
  /** Preview without writing any files. */
  dryRun?: boolean;
  /** Git mining window in days (default: 365). */
  days?: number;
}

export interface BootstrapReport {
  policyPath: string;
  policyWritten: boolean;
  ciWorkflowPath?: string;
  ciWorkflowWritten: boolean;
  gitHookPath?: string;
  gitHookWritten: boolean;
  acceptedAntibodies: ImmuneAntibody[];
  skippedAntibodies: ImmuneAntibody[];
  policy: PolicyFile;
}

export interface ImmunizeOptions {
  /** Apply clean antibodies directly to `graphflow.policy.json` (default: false -> dry-run preview). */
  apply?: boolean;
  /** Git history lookback window in days (default: 180). */
  days?: number;
  /** Minimum fix-commit occurrences for git-mined rules (default: 2). */
  minEvidence?: number;
}

export interface ImmunizeReport {
  policyPath: string;
  applied: boolean;
  addedAntibodies: ImmuneAntibody[];
  skippedExisting: number;
  skippedDirty: ImmuneAntibody[];
  deadEndHints: string[];
}

function stableRuleId(prefix: string, seed: string): string {
  const slug = seed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const hash = createHash("sha256").update(`${prefix}|${seed}`).digest("hex").slice(0, 6);
  const id = `${prefix}-${slug || "rule"}-${hash}`.replace(/[^A-Za-z0-9_-]/g, "-");
  return /^[A-Za-z]/.test(id) ? id : `gf-${id}`;
}

function ruleSignature(rule: InvariantRule): string {
  return JSON.stringify([
    rule.kind,
    rule.in,
    rule.from ?? "",
    rule.call ?? "",
    rule.receiverType ?? "",
    rule.wrapper ?? "",
    rule.symbol ?? "",
    rule.pattern ?? "",
  ]);
}

function discoverStructuralCandidates(rootDir: string): Array<{ rule: InvariantRule; reason: string }> {
  const out: Array<{ rule: InvariantRule; reason: string }> = [];
  const index = getWorkspaceAstIndex(rootDir);
  const files = index.getFiles();

  const hasSrc = files.some((f) => f.startsWith("src/"));
  const hasTests = files.some((f) => f.startsWith("tests/") || f.startsWith("test/"));
  if (hasSrc && hasTests) {
    const testGlob = files.some((f) => f.startsWith("tests/")) ? "tests/**" : "test/**";
    out.push({
      rule: {
        id: "no-test-imports-in-src",
        kind: "forbidImport",
        in: "src/**",
        from: testGlob,
        message: "production code does not import from the test tree",
      },
      reason: "detected separate src/ and test tree layout",
    });
  }

  for (const entrypoint of ["src/index.ts", "src/index.js", "src/lib.rs"]) {
    if (files.includes(entrypoint)) {
      out.push({
        rule: {
          id: "no-internal-export-leak",
          kind: "forbidExport",
          in: entrypoint,
          pattern: "^_|Internal$",
          message: "keep internal helpers unexported from the public entrypoint",
        },
        reason: `detected public entrypoint ${entrypoint}`,
      });
      break;
    }
  }

  return out;
}

function discoverDefaultProtectedPaths(rootDir: string): ProtectedPathRule[] {
  const rules: ProtectedPathRule[] = [];
  if (existsSync(join(rootDir, "LICENSE"))) {
    rules.push({ pattern: "LICENSE", action: "block" });
  }
  if (existsSync(join(rootDir, ".github", "workflows"))) {
    rules.push({ pattern: ".github/workflows/**", action: "elicit", minApprovers: 1 });
  }
  return rules;
}

/**
 * Verifies every candidate rule against the current workspace using
 * `evaluateWorkspaceInvariants`. Only 0-violation rules are marked `cleanOnMain: true`.
 */
export function verifyAntibodyCandidates(
  rootDir: string,
  candidates: Array<{ rule: InvariantRule; source: ImmuneAntibody["source"]; reason: string }>
): { clean: ImmuneAntibody[]; dirty: ImmuneAntibody[] } {
  const clean: ImmuneAntibody[] = [];
  const dirty: ImmuneAntibody[] = [];
  if (candidates.length === 0) return { clean, dirty };

  const rules = candidates.map((c) => c.rule);
  const result = evaluateWorkspaceInvariants(rootDir, rules);
  const countByRule = new Map<string, number>();
  for (const v of result.violations) {
    countByRule.set(v.ruleId, (countByRule.get(v.ruleId) ?? 0) + 1);
  }

  for (const c of candidates) {
    const existingViolations = countByRule.get(c.rule.id) ?? 0;
    const antibody: ImmuneAntibody = {
      rule: c.rule,
      source: c.source,
      reason: c.reason,
      cleanOnMain: existingViolations === 0,
      existingViolations,
    };
    if (existingViolations === 0) {
      clean.push(antibody);
    } else {
      dirty.push(antibody);
    }
  }
  return { clean, dirty };
}

function renderCiWorkflowYaml(): string {
  return [
    "name: GraphFlow Change Gate",
    "",
    "on:",
    "  pull_request:",
    "    types: [opened, synchronize, reopened]",
    "",
    "permissions:",
    "  contents: read",
    "  pull-requests: write",
    "  security-events: write",
    "",
    "jobs:",
    "  verify-pr:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - uses: actions/checkout@v4",
    "        with:",
    "          fetch-depth: 0",
    "      - uses: Roarpeng/GraphFlow@v4",
    "        with:",
    "          run-tests: true",
    "          upload-sarif: true",
    "          comment-pr: true",
    "",
  ].join("\n");
}

/**
 * Installs an idempotent, non-destructive Git `pre-push` hook that runs
 * `graphflow policy invariants` before any code leaves the machine — regardless of
 * which AI coding agent (or human) wrote the commits.
 */
export function installGitPrePushHook(rootDir: string, dryRun = false): { path?: string; written: boolean } {
  const gitLoc = resolveGitLocation(rootDir);
  if (!gitLoc) return { written: false };
  const hooksDir = join(gitLoc.commonDir, "hooks");
  const hookPath = join(hooksDir, "pre-push");

  const managedBlock = [
    GIT_HOOK_BEGIN,
    'if command -v graphflow >/dev/null 2>&1; then',
    '  graphflow policy invariants || exit 1',
    'elif [ -f "./dist/cli.js" ]; then',
    '  node ./dist/cli.js policy invariants || exit 1',
    'fi',
    GIT_HOOK_END,
  ].join("\n");

  let nextContent: string;
  if (existsSync(hookPath)) {
    const existing = readFileSync(hookPath, "utf8");
    const beginIdx = existing.indexOf(GIT_HOOK_BEGIN);
    const endIdx = existing.indexOf(GIT_HOOK_END);
    if (beginIdx >= 0 && endIdx > beginIdx) {
      nextContent =
        existing.slice(0, beginIdx) +
        managedBlock +
        existing.slice(endIdx + GIT_HOOK_END.length);
    } else {
      nextContent = `${existing.trimEnd()}\n\n${managedBlock}\n`;
    }
  } else {
    nextContent = `#!/usr/bin/env sh\n\n${managedBlock}\n`;
  }

  if (!dryRun) {
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(hookPath, nextContent, "utf8");
    try {
      chmodSync(hookPath, 0o755);
    } catch {
      // Windows does not use POSIX chmod bits
    }
  }
  return { path: hookPath, written: !dryRun };
}

/**
 * One-command zero-config bootstrap (`graphflow init`):
 * Builds a clean-on-main `graphflow.policy.json`, optionally adds the reusable
 * GitHub Actions CI gate and an agent-agnostic Git `pre-push` hook.
 */
export function bootstrapRepositoryImmuneSystem(
  rootDir: string,
  options: BootstrapOptions = {}
): BootstrapReport {
  const policyPath = join(rootDir, POLICY_FILE_NAME);
  const existingState = loadPolicy(rootDir);
  const basePolicy: PolicyFile =
    existingState.status === "loaded"
      ? structuredClone(existingState.policy)
      : {
          ...structuredClone(DEFAULT_POLICY),
          enforcement: options.strict ? "strict" : "advisory",
          protectedPaths: discoverDefaultProtectedPaths(rootDir),
          blastRadius: { warnCallSites: 12, elicitCallSites: 40, blockCallSites: 80, countTier: "proven" },
          tests: { requireAffectedTestsOnPr: true, maxHops: 6 },
          circuitBreaker: { maxConsecutiveFailures: 3, onTrip: "block" },
          commands: {
            denyPatterns: [
              "git\\s+push\\s+.*--force",
              "rm\\s+-rf\\s+(/|~|\\.)",
              "DROP\\s+TABLE",
            ],
          },
          invariants: [],
        };

  if (options.strict) {
    basePolicy.enforcement = "strict";
  }

  const existingSigs = new Set(basePolicy.invariants.map(ruleSignature));
  const rawCandidates: Array<{ rule: InvariantRule; source: ImmuneAntibody["source"]; reason: string }> = [];

  for (const s of discoverStructuralCandidates(rootDir)) {
    if (!existingSigs.has(ruleSignature(s.rule))) {
      rawCandidates.push({ rule: s.rule, source: "structure", reason: s.reason });
    }
  }

  try {
    const mined = mineRuleCandidates(rootDir, {
      ...(options.days !== undefined ? { days: options.days } : {}),
    });
    for (const c of mined.candidates.slice(0, 8)) {
      const rule: InvariantRule = {
        id: stableRuleId(c.kind === "forbidImport" ? "no-import" : "wrap", `${c.rule.in}|${c.rule.from ?? c.rule.call ?? ""}`),
        ...c.rule,
      };
      if (!existingSigs.has(ruleSignature(rule))) {
        rawCandidates.push({ rule, source: "git-history", reason: c.reason });
      }
    }
  } catch {
    // Non-git workspace: structural candidates still apply
  }

  const { clean, dirty } = verifyAntibodyCandidates(rootDir, rawCandidates);
  for (const ab of clean) {
    basePolicy.invariants.push(ab.rule);
  }

  // Validate final policy through the canonical parser before touching disk
  const serialized = `${JSON.stringify(basePolicy, null, 2)}\n`;
  const validated = parsePolicyText(serialized);
  if (!validated.ok) {
    throw new Error(`Generated policy failed self-validation: ${validated.error}`);
  }

  let policyWritten = false;
  if (!options.dryRun) {
    writeFileSync(policyPath, serialized, "utf8");
    policyWritten = true;
  }

  let ciWorkflowPath: string | undefined;
  let ciWorkflowWritten = false;
  if (options.withCi) {
    ciWorkflowPath = join(rootDir, ".github", "workflows", "graphflow-gate.yml");
    if (!options.dryRun) {
      mkdirSync(dirname(ciWorkflowPath), { recursive: true });
      writeFileSync(ciWorkflowPath, renderCiWorkflowYaml(), "utf8");
      ciWorkflowWritten = true;
    }
  }

  let gitHookPath: string | undefined;
  let gitHookWritten = false;
  if (options.withGitHook) {
    const hookRes = installGitPrePushHook(rootDir, Boolean(options.dryRun));
    gitHookPath = hookRes.path;
    gitHookWritten = hookRes.written;
  }

  return {
    policyPath,
    policyWritten,
    ...(ciWorkflowPath ? { ciWorkflowPath } : {}),
    ciWorkflowWritten,
    ...(gitHookPath ? { gitHookPath } : {}),
    gitHookWritten,
    acceptedAntibodies: clean,
    skippedAntibodies: dirty,
    policy: validated.policy,
  };
}

/**
 * Self-evolving immunization pass (`graphflow immunize`):
 * Mines recurring bug-fix patterns from Git history + recurring Dead-Ends from the
 * Cross-Agent Session Bus, verifies every candidate is 100% clean on the current tree,
 * and optionally appends them to `graphflow.policy.json`.
 */
export function immunizeRepository(
  rootDir: string,
  options: ImmunizeOptions = {}
): ImmunizeReport {
  const policyPath = join(rootDir, POLICY_FILE_NAME);
  const loaded = loadPolicy(rootDir);
  const policy: PolicyFile =
    loaded.status === "loaded"
      ? structuredClone(loaded.policy)
      : structuredClone(DEFAULT_POLICY);

  const existingSigs = new Set(policy.invariants.map(ruleSignature));
  const rawCandidates: Array<{ rule: InvariantRule; source: ImmuneAntibody["source"]; reason: string }> = [];
  let skippedExisting = 0;

  try {
    const mined = mineRuleCandidates(rootDir, {
      days: options.days ?? 180,
      minEvidence: options.minEvidence ?? 2,
    });
    for (const c of mined.candidates) {
      const rule: InvariantRule = {
        id: stableRuleId(c.kind === "forbidImport" ? "immune-import" : "immune-wrap", `${c.rule.in}|${c.rule.from ?? c.rule.call ?? ""}`),
        ...c.rule,
      };
      if (existingSigs.has(ruleSignature(rule))) {
        skippedExisting += 1;
        continue;
      }
      rawCandidates.push({ rule, source: "git-history", reason: c.reason });
    }
  } catch {
    // Non-git workspace
  }

  // Also inspect Cross-Agent Session Bus dead-ends for recurring failure hints
  const deadEndHints: string[] = [];
  try {
    const session = loadBranchSessionState(rootDir);
    for (const de of session.deadEnds) {
      if (de.attempts >= 2) {
        const filesStr = de.files.length > 0 ? ` on [${de.files.join(", ")}]` : "";
        deadEndHints.push(
          `[${de.id}] (${de.attempts}x failures${filesStr}) ${de.summary} — consider freezing or guarding affected surface`
        );
      }
    }
  } catch {
    // ignore
  }

  const { clean, dirty } = verifyAntibodyCandidates(rootDir, rawCandidates);

  let applied = false;
  if (options.apply && clean.length > 0) {
    for (const ab of clean) {
      policy.invariants.push(ab.rule);
    }
    const serialized = `${JSON.stringify(policy, null, 2)}\n`;
    const validated = parsePolicyText(serialized);
    if (!validated.ok) {
      throw new Error(`Immunized policy failed validation: ${validated.error}`);
    }
    writeFileSync(policyPath, serialized, "utf8");
    applied = true;
  }

  return {
    policyPath,
    applied,
    addedAntibodies: clean,
    skippedExisting,
    skippedDirty: dirty,
    deadEndHints,
  };
}
