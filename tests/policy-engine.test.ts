/**
 * v5 change gate, M1: repository policy engine, policy gate (tools + host hook),
 * CLI commands and edit-transaction rollback.
 *
 * Standalone: `npx tsx tests/policy-engine.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { loadSessionGuardState, saveSessionGuardState } from "../src/circuit-breaker.js";
import { listCommittedTransactions, rollbackEditTransaction } from "../src/edit-transaction.js";
import { runGateCli } from "../src/gate-cli.js";
import { interceptPreToolUse } from "../src/host-interceptor.js";
import { registerCustomMacro } from "../src/macro-engine.js";
import { getV3ToolDefinitions } from "../src/mcp-server.js";
import { executeV3ToolCall } from "../src/mcp-tools.js";
import { getWorkspaceAstIndex } from "../src/slicer.js";
import { evaluateCommandGate, evaluateEditGate, evaluateMacroGate, governanceOf } from "../src/policy-gate.js";
import {
  DEFAULT_POLICY,
  enforcedKind,
  evaluatePolicy,
  globToRegExp,
  loadPolicy,
  matchProtectedPath,
  normalizePolicyPath,
  parsePolicyText,
  policyDigest,
  type PolicyEvaluationInput,
  type PolicyFile,
} from "../src/policy-engine.js";

const CLI = join(__dirname, "..", "src", "cli.ts");
const TSX_LOADER = pathToFileURL(join(__dirname, "..", "node_modules", "tsx", "dist", "loader.mjs")).href;
const AUTH_RULE = "protected-path:src/auth/**";

function makeRepo(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, "src", "auth"), { recursive: true });
  writeFileSync(join(root, "src", "auth", "session.ts"), "export function verifySession(token: string): boolean { return token.length > 3; }\n");
  writeFileSync(join(root, "src", "app.ts"), "import { verifySession } from './auth/session.js';\nexport const ok = verifySession('abcd');\n");
  writeFileSync(join(root, "src", "locked.ts"), "export const locked = 1;\n");
  writeFileSync(join(root, "src", "hub.ts"), "export function hub(): number { return 1; }\n");
  for (let i = 1; i <= 6; i += 1) {
    writeFileSync(join(root, "src", `c${i}.ts`), `import { hub } from './hub.js';\nexport const v${i} = hub();\n`);
  }
  return root;
}

const writePolicy = (root: string, text: string): void => {
  writeFileSync(join(root, "graphflow.policy.json"), text, "utf8");
};

/** JSONC on purpose: comments, a URL inside a string, and escaped regexes. */
const STRICT_POLICY = `{
  // repository policy
  "version": 1,
  "enforcement": "strict",
  "protectedPaths": [
    { "pattern": "src/auth/**", "action": "elicit", "minApprovers": 1 },
    { "pattern": "LICENSE", "action": "block" },
    { "pattern": "src/locked.ts", "action": "block" }
  ],
  "blastRadius": { "warnCallSites": 2, "elicitCallSites": 5, "blockCallSites": 9, "countTier": "proven" },
  "tests": { "requireAffectedTestsOnPr": true, "maxHops": 4 },
  "circuitBreaker": { "maxConsecutiveFailures": 3, "onTrip": "block" },
  "commands": { "denyPatterns": ["git\\\\s+push\\\\s+.*--force", "^curl\\\\s+https?://"] }
}`;

const input = (extra: Partial<PolicyEvaluationInput> = {}): PolicyEvaluationInput =>
  ({ tool: "gf_edit", ...governanceOf("gf_edit"), ...extra });

function errorOf(text: string): string {
  const result = parsePolicyText(text);
  assert.equal(result.ok, false, `expected "${text}" to be rejected`);
  return result.ok ? "" : result.error;
}

/** Run one gate CLI command in-process and capture what it prints. */
async function gateCli(cmd: string, rest: string[], rootDir: string): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const original = { log: console.log, error: console.error };
  console.log = (...parts: unknown[]) => { out.push(parts.map(String).join(" ")); };
  console.error = (...parts: unknown[]) => { err.push(parts.map(String).join(" ")); };
  try {
    return { code: await runGateCli(cmd, rest, rootDir), out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = original.log;
    console.error = original.error;
  }
}

// ── 1. Parsing and validation ─────────────────────────────────────────────────────
{
  const parsed = parsePolicyText(STRICT_POLICY);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) throw new Error(parsed.error);
  const policy = parsed.policy;
  assert.equal(policy.enforcement, "strict");
  assert.equal(policy.commands.denyPatterns?.[0], "git\\s+push\\s+.*--force");
  // `//` inside a string is not a comment
  assert.equal(policy.commands.denyPatterns?.[1], "^curl\\s+https?://");
  assert.equal(policy.blastRadius.countTier, "proven");
  assert.equal(policy.tests.maxHops, 4);
  assert.equal(policy.circuitBreaker.onTrip, "block");
  assert.equal(policy.protectedPaths[1]?.action, "block");
  assert.equal(policy.protectedPaths[0]?.minApprovers, 1);
  // Comments, key order and whitespace do not change the digest.
  const reordered = JSON.stringify({
    commands: policy.commands, circuitBreaker: policy.circuitBreaker, tests: policy.tests,
    blastRadius: policy.blastRadius, protectedPaths: policy.protectedPaths, enforcement: "strict", version: 1,
  });
  const again = parsePolicyText(reordered);
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(policyDigest(again.policy), policyDigest(policy));

  assert.match(errorOf("{ not json"), /valid JSONC/);
  assert.match(errorOf("[1, 2]"), /JSON object/);
  assert.match(errorOf('{"enforcement": "hard"}'), /enforcement must be one of/);
  assert.match(errorOf('{"protectedPath": []}'), /unknown key "protectedPath"/);
  assert.match(errorOf('{"blastRadius": {"warnCallSites": -1}}'), /non-negative integer/);
  assert.match(errorOf('{"protectedPaths": [{"pattern": "x"}], "tests": {"maxHops": 9}}'), /maxHops/);
  assert.match(errorOf('{"commands": {"denyPatterns": ["("]}}'), /valid regular expression/);
  assert.match(errorOf('{"commands": {"denyPatterns": ["' + "a".repeat(501) + '"]}}'), /longer than 500/);
  assert.match(errorOf('{"version": 2}'), /version must be 1/);
  // A rule without an action is an elicit rule.
  const lenient = parsePolicyText('{"protectedPaths": [{"pattern": "a"}]}');
  assert.equal(lenient.ok && lenient.policy.protectedPaths[0]?.action, "elicit");
  // PR verification runs the test command the base policy names.
  const withCommand = parsePolicyText('{"tests": {"command": "npx vitest run {tests}", "maxHops": 3}}');
  assert.equal(withCommand.ok && withCommand.policy.tests.command, "npx vitest run {tests}");
  assert.equal(withCommand.ok && withCommand.policy.tests.maxHops, 3);
  assert.match(errorOf('{"tests": {"command": "   "}}'), /command must be a non-empty string/);
}

// ── 2. Loading ────────────────────────────────────────────────────────────────────
{
  const root = makeRepo("gf-policy-load-");
  try {
    const missing = loadPolicy(root);
    assert.equal(missing.status, "missing");
    assert.deepEqual(missing.policy, DEFAULT_POLICY);
    assert.equal(missing.strictRequested, false);

    writePolicy(root, STRICT_POLICY);
    const loaded = loadPolicy(root);
    assert.equal(loaded.status, "loaded");
    assert.equal(loaded.strictRequested, true);
    assert.equal(loaded.denyRegex.length, 2);

    writePolicy(root, "  \n");
    assert.equal(loadPolicy(root).status, "missing", "an empty file is the inert default");

    writePolicy(root, "{ broken");
    const invalid = loadPolicy(root);
    assert.equal(invalid.status, "invalid");
    assert.equal(invalid.strictRequested, false);

    writePolicy(root, '{ "enforcement": "strict", "protectedPaths": [ }');
    const strictBroken = loadPolicy(root);
    assert.equal(strictBroken.status, "invalid");
    assert.equal(strictBroken.strictRequested, true, "a broken strict file must still fail closed");

    // CI evaluates the base-branch text without touching the working tree.
    const base = loadPolicy(root, { raw: '{"enforcement": "strict"}' });
    assert.equal(base.status, "loaded");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 3. Globs ──────────────────────────────────────────────────────────────────────
{
  const m = (glob: string, path: string): boolean => globToRegExp(glob).test(path);
  assert.ok(m("src/auth/**", "src/auth/session.ts"));
  assert.ok(m("src/auth/**", "src/auth/deep/session.ts"));
  assert.ok(!m("src/auth/**", "src/authx/session.ts"));
  assert.ok(m("a/**/b", "a/b") && m("a/**/b", "a/x/y/b") && !m("a/**/b", "a/xb"));
  assert.ok(m("*.ts", "app.ts") && !m("*.ts", "src/app.ts"));
  assert.ok(m("**/*.ts", "src/a/b.ts") && m("**/*.ts", "b.ts") && !m("**/*.ts", "b.js"));
  assert.ok(m("**", "anything/at/all") && m("src/?.ts", "src/a.ts") && !m("src/?.ts", "src/ab.ts"));
  assert.ok(m("src/v[1].ts", "src/v[1].ts") && !m("src/v[1].ts", "src/v1.ts"), "regex metacharacters are literal");
}

// ── 4. Evaluation ─────────────────────────────────────────────────────────────────
{
  const root = makeRepo("gf-policy-eval-");
  try {
    writePolicy(root, STRICT_POLICY);
    const state = loadPolicy(root);
    assert.equal(state.status, "loaded");
    if (state.status !== "loaded") throw new Error("policy not loaded");

    const deny = evaluatePolicy(root, input({ command: "GIT PUSH origin main --force" }), state);
    assert.equal(deny.decision, "BLOCK");
    assert.equal(deny.ruleId, "deny-command:1");
    assert.equal(deny.requiredAction, "override_with_reason");
    assert.equal(evaluatePolicy(root, input({ command: "curl https://example.com" }), state).ruleId, "deny-command:2");
    assert.equal(evaluatePolicy(root, input({ command: "npm test" }), state).decision, "ALLOW");

    assert.equal(evaluatePolicy(root, input({ consecutiveFailures: 3 }), state).ruleId, "circuit-breaker");
    assert.equal(evaluatePolicy(root, input({ consecutiveFailures: 2 }), state).decision, "ALLOW");

    const blocked = evaluatePolicy(root, input({ targetFiles: ["LICENSE"] }), state);
    assert.equal(blocked.decision, "BLOCK");
    assert.equal(blocked.ruleId, "protected-path:LICENSE");
    assert.equal(evaluatePolicy(root, input({ targetFiles: [join(root, "src", "locked.ts")] }), state).decision, "BLOCK",
      "absolute paths normalize before matching");
    const elicit = evaluatePolicy(root, input({ targetFiles: ["src/auth/session.ts"] }), state);
    assert.equal(elicit.decision, "ELICIT");
    assert.equal(elicit.requiredAction, "human_elicit");
    assert.equal(evaluatePolicy(root, input({ targetFiles: ["src\\auth\\session.ts"] }), state).decision, "ELICIT",
      "backslashes normalize before matching");
    assert.equal(evaluatePolicy(root, input({ targetFiles: ["src/app.ts"] }), state).decision, "ALLOW");

    // The most severe matching rule wins, across targets and across rule families.
    assert.equal(evaluatePolicy(root, input({ targetFiles: ["src/auth/session.ts", "LICENSE"] }), state).decision, "BLOCK");
    assert.equal(evaluatePolicy(root, input({ targetFiles: ["LICENSE"], blastRadiusCallSites: 1 }), state).ruleId, "protected-path:LICENSE");

    const byCount = (count: number): string => evaluatePolicy(root, input({ blastRadiusCallSites: count }), state).decision;
    assert.equal(byCount(1), "ALLOW");
    assert.equal(byCount(2), "WARN");
    assert.equal(byCount(5), "ELICIT");
    assert.equal(byCount(9), "BLOCK");
    // countTier "proven": nine heuristic sites but one proven one do not trip anything.
    assert.equal(evaluatePolicy(root, input({ blastRadiusCallSites: 9, provenCallSites: 1 }), state).decision, "ALLOW");
    assert.equal(evaluatePolicy(root, input({ blastRadiusCallSites: 9, provenCallSites: 5 }), state).decision, "ELICIT");

    // advisory keeps ELICIT and turns BLOCK into WARN
    assert.equal(enforcedKind({ ...deny, enforcement: "advisory" }), "WARN");
    assert.equal(enforcedKind({ ...elicit, enforcement: "advisory" }), "ELICIT");
    assert.equal(enforcedKind({ ...elicit, enforcement: "strict" }), "ELICIT");

    // A missing policy is inert: nothing is protected, no threshold, no denied command.
    const bare = makeRepo("gf-policy-bare-");
    try {
      assert.equal(evaluatePolicy(bare, input({ targetFiles: ["LICENSE"], blastRadiusCallSites: 999, command: "rm -rf /" })).decision, "ALLOW");
      assert.equal(evaluatePolicy(bare, input({ consecutiveFailures: 99 })).decision, "ALLOW", "rescue-only is the default");

      writePolicy(bare, "{ broken");
      const warn = evaluatePolicy(bare, input({}));
      assert.equal(warn.decision, "WARN");
      assert.equal(warn.ruleId, "policy-invalid");
      assert.equal(warn.policySource, "default");
      writePolicy(bare, '{ "enforcement": "strict", ');
      assert.equal(evaluatePolicy(bare, input({})).decision, "BLOCK", "broken strict fails closed");
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 5. Path normalization ─────────────────────────────────────────────────────────
{
  const root = makeRepo("gf-policy-path-");
  try {
    const file = join(root, "src", "auth", "session.ts");
    assert.equal(normalizePolicyPath(root, file), "src/auth/session.ts");
    assert.equal(normalizePolicyPath(root, "src\\auth\\session.ts"), "src/auth/session.ts");
    assert.equal(normalizePolicyPath(root, "./src/auth/session.ts"), "src/auth/session.ts");
    assert.equal(normalizePolicyPath(root, join(root, "not-yet", "LICENSE")), "not-yet/LICENSE", "missing files keep their relative form");
    const rules: PolicyFile = { ...DEFAULT_POLICY, protectedPaths: [{ pattern: "LICENSE", action: "block" }] };
    assert.ok(matchProtectedPath(rules, "LICENSE"));
    assert.equal(matchProtectedPath(rules, "docs/LICENSE"), undefined, "a bare name matches the root file only");
    assert.ok(matchProtectedPath(rules, normalizePolicyPath(root, join(root, "src", "..", "LICENSE"))),
      "a `..` detour is still the protected file");

    // A different spelling of the same directory must not defeat protection: a link to
    // the workspace (realpath resolves it) and, on Windows, the `\\?\` prefix that
    // `realpathSync.native` adds (same treatment as 8.3 aliases in branch-scope.ts).
    const linked = `${root}-link`;
    symlinkSync(root, linked, process.platform === "win32" ? "junction" : "dir");
    try {
      assert.equal(normalizePolicyPath(root, join(linked, "src", "auth", "session.ts")), "src/auth/session.ts");
      // Not there yet, and spelled through the alias: the missing tail hangs below the real
      // root instead of being measured against it. macOS reaches its temporary directory
      // through `/var` and GitHub's Windows runners spell it `RUNNER~1`; both failed here.
      assert.equal(normalizePolicyPath(linked, join(linked, "not-yet", "deep", "LICENSE")), "not-yet/deep/LICENSE");
      assert.equal(normalizePolicyPath(linked, "not-yet/deep/LICENSE"), "not-yet/deep/LICENSE");
    } finally {
      unlinkSync(linked);
    }
    if (process.platform === "win32") {
      assert.equal(normalizePolicyPath(root, `\\\\?\\${file}`), "src/auth/session.ts");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 6. The governance mirror matches `_meta` ──────────────────────────────────────
for (const tool of getV3ToolDefinitions()) {
  if (tool.name === "gf_read" || tool.name === "gf_packet") continue;
  const meta = tool._meta!;
  const mirror = governanceOf(tool.name as "gf_edit" | "gf_exec" | "gf_macro" | "gf_transform");
  assert.deepEqual(
    { risk: mirror.risk, capabilities: mirror.capabilities, writeScope: mirror.writeScope },
    { risk: meta["graphflow/risk"], capabilities: meta["graphflow/capabilities"], writeScope: meta["graphflow/writeScope"] },
    `${tool.name} governance mirror drifted from _meta`
  );
}

// ── 7. Tools under a strict policy ────────────────────────────────────────────────
{
  const work = makeRepo("gf-policy-tools-");
  try {
    writePolicy(work, STRICT_POLICY);
    const call = (name: "gf_edit" | "gf_exec" | "gf_macro", args: Record<string, unknown>) =>
      executeV3ToolCall(name, { ...args, rootDir: work }, work);
    const read = (rel: string): string => readFileSync(join(work, rel), "utf8");
    const sessionBefore = read("src/auth/session.ts");

    // BLOCK: rejected before the edit engine, file untouched.
    const locked = call("gf_edit", { file: "src/locked.ts", startLine: 1, endLine: 1, newCode: "export const locked = 2;" });
    assert.equal(locked.structuredContent?.status, "REJECTED");
    assert.match(locked.content[0]!.text, /REJECTED \[policy:protected-path:src\/locked\.ts\]/);
    assert.equal(read("src/locked.ts"), "export const locked = 1;\n");

    // ELICIT: forced two-phase. Nothing is written until the commit quotes the rule.
    const prepared = call("gf_edit", { file: "src/auth/session.ts", symbol: "verifySession",
      newCode: "export function verifySession(token: string): boolean { return token.length > 4; }" });
    assert.equal(prepared.structuredContent?.status, "PREPARED");
    assert.equal(read("src/auth/session.ts"), sessionBefore);
    const decision = prepared.structuredContent?.policyDecision as { decision: string; ruleId: string; requiredAction?: string };
    assert.equal(decision.decision, "ELICIT");
    assert.equal(decision.ruleId, AUTH_RULE);
    assert.equal(decision.requiredAction, "human_elicit");
    assert.match(prepared.content[0]!.text, /policyAck/);
    const proposalId = prepared.structuredContent?.proposalId as string;
    assert.ok(proposalId);

    const unacked = call("gf_edit", { mode: "commit", proposalId });
    assert.equal(unacked.structuredContent?.status, "REJECTED");
    // The rule id contains `**`, so this is a string check rather than a RegExp.
    assert.ok(
      unacked.content[0]!.text.includes("REJECTED [policy-elicit-required]") && unacked.content[0]!.text.includes(`policyAck="${AUTH_RULE}"`),
      unacked.content[0]!.text
    );
    assert.equal(read("src/auth/session.ts"), sessionBefore);

    // Loosening the policy file after prepare cannot upgrade the prepared change.
    writePolicy(work, '{"enforcement": "advisory"}');
    assert.equal(call("gf_edit", { mode: "commit", proposalId }).structuredContent?.status, "REJECTED");
    assert.equal(read("src/auth/session.ts"), sessionBefore);
    writePolicy(work, STRICT_POLICY);

    const committed = call("gf_edit", { mode: "commit", proposalId, policyAck: AUTH_RULE });
    assert.equal(committed.structuredContent?.status, "COMMITTED");
    assert.match(read("src/auth/session.ts"), /length > 4/);

    // Blast radius: 3 proven callers warn (threshold 2), 6 reach the elicit threshold (5).
    // The index tolerates 5 s of stat staleness on purpose; the PostToolUse hook invalidates
    // a file after a native write, so the test does the same for its own direct writes.
    // The two edits below run back to back: `invalidateFile` has to reach the semantic index
    // (which re-checks on a 50 ms throttle), or the second verdict counts the pre-edit graph.
    const index = getWorkspaceAstIndex(work);
    for (let i = 4; i <= 6; i += 1) {
      writeFileSync(join(work, "src", `c${i}.ts`), `export const v${i} = 0;\n`);
      index.invalidateFile(`src/c${i}.ts`);
    }
    const warned = call("gf_edit", { file: "src/hub.ts", symbol: "hub", newCode: "export function hub(): number { return 2; }" });
    assert.equal(warned.structuredContent?.status, "COMMITTED");
    assert.match(warned.content[0]!.text, /\[GraphFlow Policy WARN blast-radius\]/);
    for (let i = 4; i <= 6; i += 1) {
      writeFileSync(join(work, "src", `c${i}.ts`), `import { hub } from './hub.js';\nexport const v${i} = hub();\n`);
      index.invalidateFile(`src/c${i}.ts`);
    }
    const wide = call("gf_edit", { file: "src/hub.ts", symbol: "hub", newCode: "export function hub(): number { return 3; }" });
    assert.equal(wide.structuredContent?.status, "PREPARED");
    assert.match(read("src/hub.ts"), /return 2;/);

    // Denied command: rejected without executing.
    const denied = call("gf_exec", { cmd: "git push origin main --force", run: true });
    assert.equal(denied.structuredContent?.status, "REJECTED");
    assert.match(denied.content[0]!.text, /REJECTED \[policy:deny-command:1\]/);
    assert.equal(call("gf_exec", { cmd: "node --version", run: true }).structuredContent?.ok, true);

    // Macro steps are checked before anything runs.
    const macro = registerCustomMacro(work, { id: "force_push", name: "force push", kind: "command-template",
      steps: ["git push --force origin main"] });
    const macroRun = call("gf_macro", { action: "run", id: macro.id });
    assert.equal(macroRun.structuredContent?.status, "REJECTED");
    assert.match(macroRun.content[0]!.text, /REJECTED \[policy:deny-command:1\]/);
    assert.equal(evaluateMacroGate(work, { action: "run", id: macro.id, command: "", sessionId: "main" }).kind, "block");

    // Edit-path circuit breaker: three failures, then another blind edit of the same file.
    const state = loadSessionGuardState(work, "s1");
    saveSessionGuardState(work, { ...state, consecutiveFailures: 3, recentEditedFiles: ["src/app.ts"] });
    const retry = { file: "src/app.ts", startLine: 2, endLine: 2, newCode: "export const ok = false;", sessionId: "s1" };
    const thrashing = call("gf_edit", retry);
    assert.equal(thrashing.structuredContent?.status, "REJECTED");
    assert.match(thrashing.content[0]!.text, /REJECTED \[policy:circuit-breaker\]/);
    assert.equal(call("gf_edit", { ...retry, overrideFailureStop: true }).structuredContent?.status, "REJECTED", "an override needs a reason");
    const overridden = call("gf_edit", { ...retry, overrideFailureStop: true, overrideReason: "inspected the failing assertion" });
    assert.equal(overridden.structuredContent?.status, "COMMITTED");
    assert.match(overridden.content[0]!.text, /override recorded/);

    assert.equal(evaluateCommandGate(work, { command: "node --version", sessionId: "main" }).kind, "allow");
    assert.equal(evaluateEditGate(work, { file: "src/locked.ts", sessionId: "main" }).kind, "block");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── 8. Advisory and missing policies keep the frictionless behaviour ─────────────
{
  const work = makeRepo("gf-policy-advisory-");
  try {
    const call = (args: Record<string, unknown>) => executeV3ToolCall("gf_edit", { ...args, rootDir: work }, work);

    writePolicy(work, '{ "enforcement": "advisory", "protectedPaths": [{ "pattern": "src/locked.ts", "action": "block" }] }');
    const warned = call({ file: "src/locked.ts", startLine: 1, endLine: 1, newCode: "export const locked = 2;" });
    assert.equal(warned.structuredContent?.status, "COMMITTED", "advisory only warns");
    assert.match(warned.content[0]!.text, /\[GraphFlow Policy WARN protected-path:src\/locked\.ts\].*downgraded by enforcement "advisory"/);
    // The verdict itself keeps the raw BLOCK decision for the evidence ledger.
    assert.equal((warned.structuredContent?.policyDecision as { decision: string }).decision, "BLOCK");

    writePolicy(work, "{ broken");
    const invalid = call({ file: "src/locked.ts", startLine: 1, endLine: 1, newCode: "export const locked = 3;" });
    assert.equal(invalid.structuredContent?.status, "COMMITTED");
    assert.match(invalid.content[0]!.text, /WARN policy-invalid/);

    rmSync(join(work, "graphflow.policy.json"));
    const plain = call({ file: "src/locked.ts", startLine: 1, endLine: 1, newCode: "export const locked = 4;" });
    assert.equal(plain.structuredContent?.status, "COMMITTED");
    assert.doesNotMatch(plain.content[0]!.text, /GraphFlow Policy/);
    assert.equal(plain.structuredContent?.policyDecision, undefined);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── 9. Host hook (PreToolUse) ─────────────────────────────────────────────────────
{
  const work = makeRepo("gf-policy-hook-");
  try {
    const hook = (tool_name: string, tool_input: Record<string, unknown>) =>
      interceptPreToolUse({ tool_name, tool_input }, { rootDir: work });

    writePolicy(work, STRICT_POLICY);
    const denied = hook("Edit", { file_path: join(work, "src", "locked.ts"), old_string: "1", new_string: "2" });
    assert.equal(denied.action, "policy-deny");
    assert.match(String(denied.reason), /REJECTED \[policy:protected-path:src\/locked\.ts\]/);
    const protocol = denied.hookProtocolOutput.hookSpecificOutput as Record<string, unknown>;
    assert.equal(protocol.permissionDecision, "deny");
    assert.equal(protocol.hookEventName, "PreToolUse");

    const shell = hook("Bash", { command: "git push --force origin main" });
    assert.equal(shell.action, "policy-deny");
    assert.match(String(shell.reason), /deny-command/);

    // ELICIT has no confirmation flow for native writes: deny under strict …
    const needsHuman = hook("Edit", { file_path: join(work, "src", "auth", "session.ts") });
    assert.equal(needsHuman.action, "policy-deny");
    assert.match(String(needsHuman.reason), /gf_edit/);
    // … and only note under advisory.
    writePolicy(work, '{"enforcement": "advisory", "protectedPaths": [{"pattern": "src/auth/**", "action": "elicit"}]}');
    const noted = hook("Edit", { file_path: join(work, "src", "auth", "session.ts") });
    assert.equal(noted.action, "policy-warn");
    const advisoryProtocol = noted.hookProtocolOutput.hookSpecificOutput as Record<string, unknown>;
    assert.equal(advisoryProtocol.permissionDecision, "allow");
    assert.match(String(advisoryProtocol.additionalContext), /protected/);

    // Unrelated tools are untouched (the hook keeps its usual output).
    const untouched = hook("Edit", { file_path: join(work, "src", "app.ts") });
    assert.equal(untouched.intercepted, false);
    assert.equal(untouched.action, "allow");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── 10. Rollback of committed transactions ────────────────────────────────────────
{
  const work = mkdtempSync(join(tmpdir(), "gf-rollback-"));
  try {
    mkdirSync(join(work, "src"));
    const file = join(work, "src", "a.ts");
    writeFileSync(file, "export const a = 1;\n");
    const edit = (code: string): string | undefined =>
      executeV3ToolCall("gf_edit", { file: "src/a.ts", startLine: 1, endLine: 1, newCode: code, rootDir: work }, work)
        .structuredContent?.status;
    assert.equal(edit("export const a = 2;"), "COMMITTED");

    const record = listCommittedTransactions(work).find((entry) => !entry.rolledBack);
    assert.ok(record, "a committed transaction keeps a rollback snapshot");
    const undone = rollbackEditTransaction(work, record.id);
    assert.equal(undone.status, "COMMITTED");
    assert.match(undone.message, /ROLLED_BACK/);
    assert.equal(readFileSync(file, "utf8"), "export const a = 1;\n");
    assert.equal(rollbackEditTransaction(work, record.id).status, "REJECTED", "a rolled-back transaction cannot be rolled back twice");

    assert.equal(edit("export const a = 2;"), "COMMITTED");
    const second = listCommittedTransactions(work).find((entry) => !entry.rolledBack);
    assert.ok(second);
    writeFileSync(file, "export const a = 3;\n");
    assert.equal(rollbackEditTransaction(work, second.id).status, "STALE_BASELINE");
    assert.equal(readFileSync(file, "utf8"), "export const a = 3;\n", "a stale baseline is never overwritten without --force");
    assert.equal(rollbackEditTransaction(work, second.id, { force: true }).status, "COMMITTED");
    assert.equal(readFileSync(file, "utf8"), "export const a = 1;\n");
    assert.equal(rollbackEditTransaction(work, "edit:00000000-0000-0000-0000-000000000000").status, "REJECTED");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── 11. Gate CLI ──────────────────────────────────────────────────────────────────
async function cliChecks(): Promise<void> {
  const work = makeRepo("gf-policy-cli-");
  try {
    writePolicy(work, STRICT_POLICY);
    const loaded = await gateCli("policy", [], work);
    assert.equal(loaded.code, 0, loaded.err);
    assert.match(loaded.out, /POLICY \[loaded\]/);
    assert.match(loaded.out, /enforcement: strict/);
    assert.match(loaded.out, /countTier proven/);

    const explained = await gateCli("policy", ["explain", "--file", "src/locked.ts"], work);
    assert.equal(explained.code, 1, "a block verdict exits 1");
    assert.match(explained.out, /effective: BLOCK/);

    const command = await gateCli("policy", ["explain", "--command", "git push --force"], work);
    assert.equal(command.code, 1);
    assert.match(command.out, /deny-command:1/);
    assert.equal((await gateCli("policy", ["explain"], work)).code, 2, "explain needs --file or --command");

    writePolicy(work, "{ nope");
    const invalid = await gateCli("policy", [], work);
    assert.equal(invalid.code, 1);
    assert.match(invalid.err, /POLICY \[invalid\]/);

    const none = makeRepo("gf-policy-cli-none-");
    try {
      const missing = await gateCli("policy", [], none);
      assert.equal(missing.code, 0);
      assert.match(missing.out, /POLICY \[missing\]/);
    } finally {
      rmSync(none, { recursive: true, force: true });
    }

    const recovered = await gateCli("recover", [], work);
    assert.equal(recovered.code, 0, recovered.err);
    assert.match(recovered.out, /RECOVERED/);

    const target = makeRepo("gf-policy-cli-rb-");
    try {
      executeV3ToolCall("gf_edit", { file: "src/locked.ts", startLine: 1, endLine: 1, newCode: "export const locked = 9;", rootDir: target }, target);
      const rolled = await gateCli("rollback", ["--last"], target);
      assert.equal(rolled.code, 0, rolled.err);
      assert.match(rolled.out, /ROLLED_BACK/);
      assert.equal(readFileSync(join(target, "src", "locked.ts"), "utf8"), "export const locked = 1;\n");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
    assert.equal((await gateCli("rollback", [], work)).code, 2, "rollback needs --last or an id");

    // Hook dialects in a real process, so the exit code is observable. A native Edit of a
    // protected file is the payload (no shell command involved).
    writePolicy(work, STRICT_POLICY);
    const payload = JSON.stringify({
      cwd: work,
      tool_name: "Edit",
      tool_input: { file_path: join(work, "src", "locked.ts"), old_string: "1", new_string: "2" },
    });
    // `--deny-exit`: reason on stderr + exit code 2, stdout stays empty.
    const deniedExit = spawnSync("node", ["--import", TSX_LOADER, CLI, "hook", "pre-tool", "--deny-exit", "--root", work],
      { cwd: work, encoding: "utf8", timeout: 120_000, input: payload, windowsHide: true });
    assert.equal(deniedExit.error, undefined, `node is not on PATH: ${deniedExit.error?.message}`);
    assert.equal(deniedExit.status, 2, `expected exit 2, stdout=${deniedExit.stdout} stderr=${deniedExit.stderr}`);
    assert.match(deniedExit.stderr, /policy:protected-path:src\/locked\.ts/);
    assert.equal(deniedExit.stdout.trim(), "");
    // Default: the JSON decision on stdout, exit code 0.
    const jsonDialect = spawnSync("node", ["--import", TSX_LOADER, CLI, "hook", "pre-tool", "--root", work],
      { cwd: work, encoding: "utf8", timeout: 120_000, input: payload, windowsHide: true });
    assert.equal(jsonDialect.error, undefined, `node is not on PATH: ${jsonDialect.error?.message}`);
    assert.equal(jsonDialect.status, 0, `stderr=${jsonDialect.stderr}`);
    const hookOutput = JSON.parse(jsonDialect.stdout.trim()) as {
      decision: string;
      hookSpecificOutput: { permissionDecision: string };
    };
    assert.equal(hookOutput.decision, "block");
    assert.equal(hookOutput.hookSpecificOutput.permissionDecision, "deny");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  // 12. Release preflight refuses a policy that git would ignore or cannot release.
  const preflight = await import("../scripts/release-preflight.mjs");
  const repo = makeRepo("gf-policy-preflight-");
  try {
    assert.equal(preflight.checkRepositoryPolicy(repo).ok, true, "no policy file is fine");
    writePolicy(repo, STRICT_POLICY);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: repo, encoding: "utf8" }).status, 0);
    assert.equal(preflight.checkRepositoryPolicy(repo).ok, true, "not tracked yet is fine in static mode");
    assert.equal(preflight.checkRepositoryPolicy(repo, { requireTracked: true }).ok, false, "extended mode requires tracking");
    assert.equal(spawnSync("git", ["add", "graphflow.policy.json"], { cwd: repo, encoding: "utf8" }).status, 0);
    assert.equal(preflight.checkRepositoryPolicy(repo, { requireTracked: true }).ok, true);
    writePolicy(repo, "{ broken");
    assert.equal(preflight.checkRepositoryPolicy(repo).ok, false, "an unparsable policy must fail the preflight");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }

  const ignored = makeRepo("gf-policy-preflight-ignored-");
  try {
    writeFileSync(join(ignored, ".gitignore"), "graphflow.policy.json\n");
    writePolicy(ignored, STRICT_POLICY);
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: ignored, encoding: "utf8" }).status, 0);
    const result = preflight.checkRepositoryPolicy(ignored);
    assert.equal(result.ok, false, "an ignored policy must fail the preflight");
    assert.match(String(result.detail), /ignored by \.gitignore/);
  } finally {
    rmSync(ignored, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await cliChecks();
  console.log("PASS v5 policy engine, gate wiring (tools + hook), CLI, rollback and preflight checks");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
