/**
 * GraphFlow v5 — CLI of the change gate (`src/gate-cli.ts`)
 *
 *   graphflow policy [check|explain|invariants]  inspect the repository policy / a verdict / its invariants
 *   graphflow verify-ledger [--json]      recompute the local evidence-ledger hash chain
 *   graphflow verify-pr --base <ref>      independent PR verification (CI trust anchor)
 *   graphflow audit-repo [--days N]       offline change-risk report (zero code egress)
 *   graphflow audit-repo --mine-rules     suggest candidate invariants from the history (advice only)
 *   graphflow recover                     roll back interrupted edit transactions
 *   graphflow rollback [--last | <id>]    undo a committed edit transaction
 *
 * `cli.ts` imports this module lazily, so every other command keeps its cold start.
 * Exit codes: 0 ok, 1 the command's own check failed, 2 usage or configuration error.
 */
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  recoverEditTransactions,
  rollbackEditTransaction,
  undoableTransactions,
  type TransactionOutcome,
} from "./edit-transaction.js";
import { LEDGER_FILE_NAME, verifyEvidenceLedger } from "./evidence-ledger.js";
import {
  POLICY_FILE_NAME,
  effectiveCountTier,
  effectiveMaxFailures,
  effectiveMaxHops,
  effectiveOnTrip,
  formatDecision,
  loadPolicy,
  type PolicyFile,
} from "./policy-engine.js";
import { evaluateCommandGate, evaluateEditGate } from "./policy-gate.js";
import { evaluateWorkspaceInvariants, type InvariantViolation } from "./invariants.js";
import { describeInvariant } from "./sarif-exporter.js";

export const GATE_COMMANDS: ReadonlySet<string> = new Set([
  "policy",
  "verify-ledger",
  "verify-pr",
  "audit-repo",
  "recover",
  "rollback",
]);

const USAGE_ERROR = 2;

function flag(rest: string[], name: string): string | undefined {
  const index = rest.indexOf(name);
  if (index >= 0 && typeof rest[index + 1] === "string") return rest[index + 1];
  const inline = rest.find((value) => value.startsWith(`${name}=`));
  return inline ? inline.slice(name.length + 1) : undefined;
}

// ── graphflow policy ─────────────────────────────────────────────────────────────

function describePolicy(policy: PolicyFile): string[] {
  const lines = [`enforcement: ${policy.enforcement}`];
  lines.push(policy.protectedPaths.length === 0
    ? "protectedPaths: (none)"
    : `protectedPaths (${policy.protectedPaths.length}):`);
  for (const rule of policy.protectedPaths) {
    lines.push(`  - ${rule.action.padEnd(6)} ${rule.pattern}${rule.minApprovers ? ` (minApprovers ${rule.minApprovers})` : ""}`);
  }
  const radius = policy.blastRadius;
  const thresholds = [radius.warnCallSites, radius.elicitCallSites, radius.blockCallSites];
  lines.push(thresholds.every((value) => value === undefined)
    ? "blastRadius: (no thresholds)"
    : `blastRadius: warn ${radius.warnCallSites ?? "-"} / elicit ${radius.elicitCallSites ?? "-"} / block ${radius.blockCallSites ?? "-"} (countTier ${effectiveCountTier(policy)})`);
  lines.push(`tests: requireAffectedTestsOnPr ${policy.tests.requireAffectedTestsOnPr === true} / maxHops ${effectiveMaxHops(policy)}` +
    (policy.tests.command ? ` / command "${policy.tests.command}"` : ""));
  lines.push(`circuitBreaker: ${effectiveMaxFailures(policy)} consecutive failures → ${effectiveOnTrip(policy)}`);
  lines.push(policy.commands.denyPatterns && policy.commands.denyPatterns.length > 0
    ? `commands.denyPatterns (${policy.commands.denyPatterns.length}):`
    : "commands.denyPatterns: (none)");
  for (const pattern of policy.commands.denyPatterns ?? []) lines.push(`  - ${pattern}`);
  lines.push(policy.invariants.length === 0
    ? "invariants: (none)"
    : `invariants (${policy.invariants.length}):  \`graphflow policy invariants\` runs them on this working tree`);
  for (const rule of policy.invariants) lines.push(`  - ${rule.id.padEnd(8)} ${describeInvariant(rule)}`);
  return lines;
}

/** `graphflow policy invariants`: every rule over the working tree, rule by rule. */
function invariantsCommand(rootDir: string): number {
  const state = loadPolicy(rootDir);
  if (state.status === "invalid") {
    console.error(`INVARIANTS [invalid] ${POLICY_FILE_NAME}: ${state.error}`);
    return 1;
  }
  const rules = state.policy.invariants;
  const none = { violations: [] as InvariantViolation[], filesChecked: 0, durationMs: 0, indexMs: 0 };
  const result = rules.length === 0 ? none : evaluateWorkspaceInvariants(rootDir, rules);
  const ofRule = new Map<string, InvariantViolation[]>();
  for (const violation of result.violations) ofRule.set(violation.ruleId, [...(ofRule.get(violation.ruleId) ?? []), violation]);
  console.log(`INVARIANTS ${rules.length} rule(s) over ${result.filesChecked} file(s): ${result.violations.length} violation(s) on this working tree.`);
  console.log(`rules ${result.durationMs} ms; index ${result.indexMs} ms (a cache load, or a parse when there is none).`);
  for (const rule of rules) {
    const found = ofRule.get(rule.id) ?? [];
    console.log(found.length === 0 ? `  OK    ${rule.id}  ${describeInvariant(rule)}` : `  FAIL  ${rule.id}  ${found.length} violation(s)`);
    for (const violation of found.slice(0, 20)) console.log(`        ${violation.file}${violation.line !== undefined ? `:${violation.line}` : ""} ${violation.message}`);
  }
  if (rules.length === 0) {
    console.log('  (none declared) add rules to "invariants" in graphflow.policy.json; `graphflow audit-repo --mine-rules` suggests candidates.');
  }
  console.log("A rule may block in CI only once it reads OK here on the merged main branch; what fails a pull request is a violation the pull request introduces.");
  return result.violations.length > 0 ? 1 : 0;
}

function policyCommand(rest: string[], rootDir: string): number {
  if (rest[0] === "invariants") return invariantsCommand(rootDir);
  const sub = rest[0] === "check" || rest[0] === "explain" ? rest[0] : "check";
  const state = loadPolicy(rootDir);

  if (sub === "explain") {
    const command = flag(rest, "--command");
    const file = flag(rest, "--file");
    if (!command && !file) {
      console.error("USAGE graphflow policy explain --file <path> [--symbol <name>] | --command <command>");
      return USAGE_ERROR;
    }
    const symbol = flag(rest, "--symbol");
    const session = flag(rest, "--session") ?? "main";
    const verdict = command
      ? evaluateCommandGate(rootDir, { command, sessionId: session })
      : evaluateEditGate(rootDir, {
          // `--file` is guaranteed by the usage check above.
          file: file ?? "",
          ...(symbol ? { symbol } : {}),
          sessionId: session,
        });
    console.log(`effective: ${verdict.kind.toUpperCase()}`);
    console.log(formatDecision(verdict.decision));
    return verdict.kind === "block" ? 1 : 0;
  }

  if (state.status === "invalid") {
    console.error(`POLICY [invalid] ${POLICY_FILE_NAME}: ${state.error}`);
    console.error(state.strictRequested
      ? "enforcement \"strict\" was requested: strict callers fail closed until the file is fixed."
      : "Callers fall back to the default advisory policy until the file is fixed.");
    return 1;
  }
  if (state.status === "missing") {
    console.log(`POLICY [missing] no ${POLICY_FILE_NAME} in ${rootDir}; the engine runs on defaults.`);
    console.log("enforcement: advisory");
    console.log("protectedPaths: (none)");
    console.log("blastRadius: (no thresholds)");
    console.log("commands.denyPatterns: (none)");
    return 0;
  }
  console.log(`POLICY [loaded] ${POLICY_FILE_NAME} ${state.policyHash}`);
  console.log(describePolicy(state.policy).join("\n"));
  return 0;
}

// ── graphflow recover / rollback ─────────────────────────────────────────────────

/** Age after which a `commit.lock` belongs to a dead process (mirrors `commitEditTransaction`). */
const STALE_LOCK_MS = 60_000;

function recoverCommand(rootDir: string): number {
  const lock = join(rootDir, ".graphflow", "edit-transactions", "commit.lock");
  if (existsSync(lock)) {
    let ageMs = 0;
    try {
      ageMs = Date.now() - statSync(lock).mtimeMs;
    } catch {
      ageMs = 0;
    }
    if (ageMs > STALE_LOCK_MS) {
      rmSync(lock, { recursive: true, force: true });
      console.log(`RECOVERED removed stale commit.lock (age ${Math.round(ageMs / 1000)}s)`);
    } else {
      console.log(`RECOVER-SKIPPED [lock-held] another edit is committing (lock age ${Math.round(ageMs / 1000)}s); nothing done.`);
      return 0;
    }
  }
  const unresolved = recoverEditTransactions(rootDir);
  if (unresolved.length > 0) {
    console.error(`RECOVERABLE_FAILURE [${unresolved.join(", ")}] these transactions need manual recovery.`);
    return 1;
  }
  console.log("RECOVERED no interrupted edit transaction is pending.");
  return 0;
}

function rollbackCommand(rest: string[], rootDir: string): number {
  const force = rest.includes("--force");
  let id: string | undefined;
  if (rest.includes("--last")) {
    id = undoableTransactions(rootDir)[0]?.id;
    if (!id) {
      console.log("ROLLED_BACK nothing to undo: no committed transaction is available.");
      return 0;
    }
  } else {
    const raw = rest.find((value) => !value.startsWith("--") && value !== "rollback");
    if (!raw) {
      console.error("USAGE graphflow rollback --last | <transaction-id> [--force]");
      return USAGE_ERROR;
    }
    id = raw.startsWith("edit:") ? raw : `edit:${raw}`;
  }
  const outcome: TransactionOutcome = rollbackEditTransaction(rootDir, id, { force });
  console.log(outcome.message);
  return outcome.status === "COMMITTED" ? 0 : 1;
}

// ── graphflow verify-ledger ───────────────────────────────────────────────────────

/** Recompute the local evidence-ledger hash chain. Only a `BROKEN` chain fails the command. */
function verifyLedgerCommand(rest: string[], rootDir: string): number {
  const verification = verifyEvidenceLedger(rootDir);
  if (rest.includes("--json")) {
    console.log(JSON.stringify(verification, null, 2));
    return verification.status === "BROKEN" ? 1 : 0;
  }
  const file = join(".graphflow", LEDGER_FILE_NAME);
  if (verification.status === "EMPTY") {
    console.log(`LEDGER [EMPTY] no entries in ${file} yet.`);
    return 0;
  }
  if (verification.status === "LEGACY") {
    console.log(`LEDGER [LEGACY] ${verification.legacy} entries in ${file}, none hash-chained yet (written before schema 2).`);
    return 0;
  }
  const problem = verification.problem;
  if (verification.status === "BROKEN" && problem) {
    console.error(`LEDGER [BROKEN] ${file} line ${problem.line}: ${problem.reason}`);
    console.error(`${verification.chained} chained entries before it verify; head seq ${verification.headSeq} ${verification.headHash}`);
    return 1;
  }
  console.log(`LEDGER [OK] ${file}: ${verification.chained} chained entries` +
    `${verification.legacy > 0 ? `, ${verification.legacy} legacy` : ""}; head seq ${verification.headSeq} ${verification.headHash}`);
  console.log(`policy verdicts on ${verification.policyEntries} entries; toolSchemaHash ` +
    (verification.toolSchemaHashes.length === 1 ? verification.toolSchemaHashes[0]
      : verification.toolSchemaHashes.length === 0 ? "(none recorded)"
        : `${verification.toolSchemaHashes.length} distinct (the wire schema changed mid-ledger)`));
  return 0;
}

// ── graphflow verify-pr ───────────────────────────────────────────────────────────

/**
 * The CI trust anchor: rebuild blast radius, affected tests and the verdict from the diff,
 * judged by the base-branch policy. Exit 0 pass, 1 strict gate failure, 2 usage/config.
 * `pr-verifier` is imported here, inside the command, so the other gate commands keep
 * their cold start.
 */
async function verifyPrCommand(rest: string[], rootDir: string): Promise<number> {
  const base = flag(rest, "--base");
  if (!base) {
    console.error("USAGE graphflow verify-pr --base <ref> [--head <ref>] [--run-tests] [--no-cache]");
    console.error("                             [--format text|md|json|sarif] [--out-md <file>] [--out-json <file>] [--out-sarif <file>]");
    return USAGE_ERROR;
  }
  if (rest.includes("--no-cache")) {
    // Re-analyse from source instead of the on-disk AST and semantic caches.
    process.env.GRAPHFLOW_AST_CACHE = "0";
    process.env.GRAPHFLOW_SEMANTIC_CACHE = "0";
  }
  const head = flag(rest, "--head");
  const { formatPrCard, formatPrSummary, verifyPullRequest } = await import("./pr-verifier.js");
  const { toSarif } = await import("./sarif-exporter.js");
  const report = verifyPullRequest(rootDir, {
    baseRef: base,
    ...(head ? { headRef: head } : {}),
    ...(rest.includes("--run-tests") ? { runTests: true } : {}),
  });
  const json = JSON.stringify(report, null, 2);
  const outputs: Array<[string | undefined, string]> = [
    [flag(rest, "--out-md"), formatPrCard(report)],
    [flag(rest, "--out-json"), json],
    [flag(rest, "--out-sarif"), JSON.stringify(toSarif(report), null, 2)],
  ];
  for (const [path, content] of outputs) {
    if (!path) continue;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${content}\n`, "utf8");
    console.log(`WROTE ${path}`);
  }
  const format = flag(rest, "--format") ?? "text";
  if (format === "json") console.log(json);
  else if (format === "sarif") console.log(JSON.stringify(toSarif(report), null, 2));
  else if (format === "md") console.log(formatPrCard(report));
  else console.log(formatPrSummary(report));
  return report.exitCode;
}

// ── graphflow audit-repo ──────────────────────────────────────────────────────────

/** Offline change-risk report: where a change lands hardest, and what has no test. */
async function auditRepoCommand(rest: string[], rootDir: string): Promise<number> {
  const mineRules = rest.includes("--mine-rules");
  // Rules are distilled from a longer history than the risk report looks at: fixes are sparse.
  const daysRaw = flag(rest, "--days") ?? (mineRules ? "365" : "90");
  const days = Number(daysRaw);
  if (!Number.isInteger(days) || days < 1 || days > 3650) {
    console.error(`USAGE graphflow audit-repo [--days <1..3650>] [--mine-rules] [--json] (got "${daysRaw}")`);
    return USAGE_ERROR;
  }
  const { auditRepository, formatAuditHtml, formatAuditMarkdown } = await import("./audit-repo.js");
  if (mineRules) {
    const { formatRuleCandidates, mineRuleCandidates } = await import("./audit-repo.js");
    const mined = mineRuleCandidates(rootDir, { days });
    // The summary goes to stderr: stdout holds the candidates and nothing else, so it can be
    // redirected — and stays empty when there is nothing to suggest.
    console.error(`MINE-RULES ${mined.candidates.length} candidate(s): ${mined.fixCommits} fix commit(s), ${mined.coChangePairs} co-change pair(s) over ${days} day(s) in ${(mined.durationMs / 1000).toFixed(1)} s. ` +
      "Advice only: confirm a rule with `graphflow policy invariants` before adding it to graphflow.policy.json; nothing was written.");
    if (rest.includes("--json")) {
      console.log(JSON.stringify(mined.candidates.map((candidate) => ({ ...candidate, rule: { id: "<choose-an-id>", ...candidate.rule } })), null, 2));
    } else {
      const blocks = formatRuleCandidates(mined);
      if (blocks.length > 0) console.log(blocks.join("\n"));
    }
    return 0;
  }
  const audit = auditRepository(rootDir, { days });
  const markdown = formatAuditMarkdown(audit);
  const out = flag(rest, "--out");
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${markdown}\n`, "utf8");
    console.log(`WROTE ${out}`);
  }
  const outHtml = flag(rest, "--out-html");
  if (outHtml) {
    mkdirSync(dirname(outHtml), { recursive: true });
    writeFileSync(outHtml, formatAuditHtml(audit), "utf8");
    console.log(`WROTE ${outHtml}`);
  }
  if (rest.includes("--json")) console.log(JSON.stringify(audit, null, 2));
  else console.log(markdown);
  return 0;
}

// ── dispatcher ───────────────────────────────────────────────────────────────────

/** Run one gate command. Returns the process exit code to apply. */
export async function runGateCli(cmd: string, rest: string[], rootDir: string): Promise<number> {
  switch (cmd) {
    case "policy":
      return policyCommand(rest, rootDir);
    case "verify-ledger":
      return verifyLedgerCommand(rest, rootDir);
    case "verify-pr":
      return verifyPrCommand(rest, rootDir);
    case "audit-repo":
      return auditRepoCommand(rest, rootDir);
    case "recover":
      return recoverCommand(rootDir);
    case "rollback":
      return rollbackCommand(rest, rootDir);
    default:
      console.error(`ERR [unknown-gate-command] '${cmd}'`);
      return USAGE_ERROR;
  }
}
