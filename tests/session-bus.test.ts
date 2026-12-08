/**
 * End-to-end test suite for the 1000x Deterministic Cross-Agent Session Bus (`src/session-bus.ts`):
 *  1. Branch-scoped isolation across `git checkout`
 *  2. Native host hook capture (Edit + Bash pass/fail) & automatic dead-end resolution
 *  3. Zero-KV-Cache-Break first-turn auto-wakeup (ADR-002) & Turn 2+ silence
 *  4. Cross-agent dead-end warning in PreToolUse when re-running unedited failing command
 *  5. Multi-worktree parallel agent conflict detection via shared git commonDir leases
 *  6. Live deterministic facts (proven blast radius, policy invariant violations, pending recovery)
 *  7. Portable privacy-preserving Handoff Capsule export/import & CLI `graphflow handoff`
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resetBranchScopeState } from "../src/branch-scope.js";
import {
  interceptPostToolUse,
  interceptPreToolUse,
  interceptUserPromptSubmit,
} from "../src/host-interceptor.js";
import {
  buildHandoffCapsule,
  computeDeadEndFingerprint,
  exportHandoffCapsule,
  importHandoffCapsule,
  listActiveAgentLeases,
  loadBranchSessionState,
  recordSessionCheckpoint,
  recordSessionEdit,
} from "../src/session-bus.js";

const repoRoot = join(__dirname, "..");
const tsxLoader = pathToFileURL(join(repoRoot, "node_modules", "tsx", "dist", "loader.mjs")).href;
const cliScript = join(repoRoot, "src", "cli.ts");

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@graphflow.local"]);
  git(dir, ["config", "user.name", "GraphFlow Test"]);
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(
    join(dir, "src", "math.ts"),
    `export function add(a: number, b: number): number {\n  return a + b;\n}\n`,
    "utf8"
  );
  writeFileSync(
    join(dir, "src", "caller.ts"),
    `import { add } from "./math.js";\nexport function run(): number {\n  return add(1, 2);\n}\n`,
    "utf8"
  );
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "initial"]);
  return dir;
}

let passed = 0;
function test(name: string, fn: () => void): void {
  resetBranchScopeState();
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 1. Clean repo stays silent on UserPromptSubmit (ADR-002 + backward compatibility)
test("clean workspace stays completely silent on UserPromptSubmit", () => {
  const dir = makeGitRepo("gf-sb-clean-");
  try {
    const res = interceptUserPromptSubmit(
      { prompt: "explain how add works", session_id: "sess-1" },
      { rootDir: dir, sessionId: "sess-1" }
    );
    assert.equal(res.action, "allow");
    assert.equal(res.hint, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 2. Native PostToolUse capture + Dead-End inheritance + First-Turn Auto-Wakeup + Turn 2 Silence
test("native hooks capture edits/failures, auto-wake switched agent once, and stay silent on turn 2", () => {
  const dir = makeGitRepo("gf-sb-handoff-");
  try {
    // Agent A (Claude Code) sets a checkpoint, edits src/math.ts natively, and hits a failing test
    recordSessionCheckpoint(dir, {
      sessionId: "sess-claude",
      agentId: "claude-code",
      goal: "Fix overflow in add()",
      decision: "Keep add() synchronous without BigInt",
      nextAction: "Run unit tests after boundary check",
    });

    writeFileSync(
      join(dir, "src", "math.ts"),
      `export function add(a: number, b: number): number {\n  return a + b + 1;\n}\n`,
      "utf8"
    );

    interceptPostToolUse(
      {
        tool_name: "Edit",
        tool_input: { file_path: join(dir, "src", "math.ts") },
        session_id: "sess-claude",
      },
      { rootDir: dir, sessionId: "sess-claude" }
    );

    interceptPostToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "npm run test:math" },
        tool_response: {
          exit_code: 1,
          stderr: "AssertionError: expected 3 to equal 4 at src/math.ts:2:10",
        },
        session_id: "sess-claude",
      },
      { rootDir: dir, sessionId: "sess-claude" }
    );

    // Agent B (Cursor) joins on a new session -> Turn 1 automatically gets <graphflow-handoff>
    const turn1 = interceptUserPromptSubmit(
      { prompt: "continue fixing the math bug", session_id: "sess-cursor" },
      { rootDir: dir, sessionId: "sess-cursor" }
    );
    assert.equal(turn1.action, "hint");
    assert.ok(turn1.hint?.includes("<graphflow-handoff>"), "expected XML handoff capsule");
    assert.ok(turn1.hint?.includes("Fix overflow in add()"), "expected goal");
    assert.ok(turn1.hint?.includes("Keep add() synchronous"), "expected decision");
    assert.ok(turn1.hint?.includes("Dead-Ends"), "expected inherited dead-ends section");
    assert.ok(turn1.hint?.includes("npm run test:math"), "expected failed command in dead-ends");
    assert.ok(turn1.hint?.includes("src/math.ts"), "expected modified file");

    // Agent B Turn 2 -> MUST be silent (zero KV-cache disruption)
    const turn2 = interceptUserPromptSubmit(
      { prompt: "now inspect caller.ts", session_id: "sess-cursor" },
      { rootDir: dir, sessionId: "sess-cursor" }
    );
    assert.equal(turn2.action, "allow", "turn 2 must be silent");

    // PreToolUse warns Agent B if it blindly re-runs the exact same failed command without editing
    const preRun = interceptPreToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "npm run test:math" },
        session_id: "sess-cursor",
      },
      { rootDir: dir, sessionId: "sess-cursor" }
    );
    assert.equal(preRun.action, "dead-end-warn");
    assert.ok(preRun.reason?.includes("Cross-Agent Dead-End Warning"));

    // Once Agent B edits src/math.ts and the test passes, dead-end auto-resolves!
    interceptPostToolUse(
      {
        tool_name: "Edit",
        tool_input: { file_path: join(dir, "src", "math.ts") },
        session_id: "sess-cursor",
      },
      { rootDir: dir, sessionId: "sess-cursor" }
    );
    const preRunAfterEdit = interceptPreToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "npm run test:math" },
        session_id: "sess-cursor",
      },
      { rootDir: dir, sessionId: "sess-cursor" }
    );
    assert.equal(preRunAfterEdit.action, "allow");

    interceptPostToolUse(
      {
        tool_name: "Bash",
        tool_input: { command: "npm run test:math" },
        tool_response: { exit_code: 0, stdout: "PASS math" },
        session_id: "sess-cursor",
      },
      { rootDir: dir, sessionId: "sess-cursor" }
    );

    const afterPass = loadBranchSessionState(dir);
    assert.equal(afterPass.deadEnds.filter((d) => !d.resolved).length, 0, "dead-end should auto-resolve on PASS");

    // Switching back to Agent A wakes Agent A with the updated stateVersion
    const backToA = interceptUserPromptSubmit(
      { prompt: "check final status", session_id: "sess-claude" },
      { rootDir: dir, sessionId: "sess-claude" }
    );
    assert.equal(backToA.action, "hint");
    assert.ok(backToA.hint?.includes("PASS"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 3. Branch isolation across git checkout
test("session bus state is strictly isolated per git branch", () => {
  const dir = makeGitRepo("gf-sb-branch-");
  try {
    git(dir, ["checkout", "-q", "-b", "feature/alpha"]);
    resetBranchScopeState();
    recordSessionCheckpoint(dir, {
      sessionId: "sess-a",
      agentId: "claude-code",
      goal: "Alpha branch goal",
    });
    assert.equal(loadBranchSessionState(dir).goal, "Alpha branch goal");

    git(dir, ["checkout", "-q", "-b", "feature/beta"]);
    resetBranchScopeState();
    // Note: warm-start copies caches; verify beta can have its own independent goal without mutating alpha
    recordSessionCheckpoint(dir, {
      sessionId: "sess-b",
      agentId: "cursor",
      goal: "Beta branch goal",
    });
    assert.equal(loadBranchSessionState(dir).goal, "Beta branch goal");

    git(dir, ["checkout", "-q", "feature/alpha"]);
    resetBranchScopeState();
    assert.equal(loadBranchSessionState(dir).goal, "Alpha branch goal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 4. Multi-worktree parallel agent conflict detection via shared git commonDir
test("multi-worktree parallel agents detect overlapping file edits in PreToolUse", () => {
  const mainRepo = makeGitRepo("gf-sb-wt-main-");
  const wtParent = mkdtempSync(join(tmpdir(), "gf-sb-wt-sibling-"));
  const wtDir = join(wtParent, "wt-b");
  try {
    git(mainRepo, ["worktree", "add", "-q", "-b", "feature/peer", wtDir]);

    // Agent A edits src/math.ts in main worktree
    recordSessionEdit(mainRepo, {
      sessionId: "agent-a",
      agentId: "claude-code",
      source: "native-hook",
      files: ["src/math.ts"],
      symbols: ["add"],
    });

    // Sibling worktree sees Agent A's active lease via shared git commonDir
    const leases = listActiveAgentLeases(wtDir);
    assert.ok(leases.some((l) => l.sessionId === "agent-a" && l.files.includes("src/math.ts")));

    // Agent B in sibling worktree tries to edit src/math.ts -> PreToolUse warns!
    const pre = interceptPreToolUse(
      {
        tool_name: "Edit",
        tool_input: { file_path: join(wtDir, "src", "math.ts") },
        session_id: "agent-b",
      },
      { rootDir: wtDir, sessionId: "agent-b" }
    );
    assert.equal(pre.action, "peer-conflict-warn");
    assert.ok(pre.reason?.includes("Multi-Agent Conflict"));
    assert.ok(pre.reason?.includes("src/math.ts"));
  } finally {
    try { git(mainRepo, ["worktree", "remove", "--force", wtDir]); } catch { /* ignore */ }
    rmSync(mainRepo, { recursive: true, force: true });
    rmSync(wtParent, { recursive: true, force: true });
  }
});

// 5. Live deterministic facts: proven blast radius + policy invariants + pending recovery
test("live facts compute proven blast radius, policy invariants, and crashed edit recovery", () => {
  const dir = makeGitRepo("gf-sb-facts-");
  try {
    writeFileSync(
      join(dir, "graphflow.policy.json"),
      JSON.stringify({
        version: 1,
        enforcement: "advisory",
        invariants: [
          {
            id: "no-forbidden-import",
            kind: "forbidImport",
            in: "src/**",
            from: "node:child_process",
            message: "no child_process in src",
          },
        ],
      }),
      "utf8"
    );
    writeFileSync(
      join(dir, "src", "math.ts"),
      `import { execSync } from "node:child_process";\nexport function add(a: number, b: number): number {\n  void execSync;\n  return a + b;\n}\n`,
      "utf8"
    );
    mkdirSync(join(dir, ".graphflow", "edit-transactions"), { recursive: true });
    writeFileSync(
      join(dir, ".graphflow", "edit-transactions", "journal.json"),
      JSON.stringify({ id: "edit:crashed", status: "writing" }),
      "utf8"
    );

    const capsule = buildHandoffCapsule(dir);
    assert.ok(capsule.facts.modifiedFiles.includes("src/math.ts"));
    assert.ok(
      capsule.facts.changedSymbols.some((s) => s.symbol === "add" && s.provenCallSites >= 1),
      `expected provenCallSites >= 1, got ${JSON.stringify(capsule.facts.changedSymbols)}`
    );
    assert.ok(
      capsule.facts.invariantViolations.some((v) => v.ruleId === "no-forbidden-import"),
      `expected invariant violation, got ${JSON.stringify(capsule.facts.invariantViolations)}`
    );
    assert.equal(capsule.facts.pendingRecovery, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 6. Portable Handoff Capsule export/import & CLI `graphflow handoff`
test("portable capsule export/import and CLI handoff subcommands round-trip cleanly", () => {
  const srcRepo = makeGitRepo("gf-sb-exp-");
  const dstRepo = makeGitRepo("gf-sb-imp-");
  try {
    // Run CLI checkpoint & dead-end
    const ckpt = spawnSync(
      process.execPath,
      [
        "--import", tsxLoader, cliScript,
        "handoff", "checkpoint",
        "--root", srcRepo,
        "--goal", "Migrate parser",
        "--decision", "Use JSONC without YAML",
        "--next", "Verify PR in CI",
        "--agent", "codex",
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    assert.equal(ckpt.status, 0, ckpt.stderr);
    assert.ok(ckpt.stdout.includes("OK [handoff-checkpoint]"));

    const de = spawnSync(
      process.execPath,
      [
        "--import", tsxLoader, cliScript,
        "handoff", "dead-end",
        "--root", srcRepo,
        "--summary", "ESM loader failed on Node 18",
        "--cmd", "npm test",
        "--error", "ERR_UNKNOWN_FILE_EXTENSION",
        "--files", "src/math.ts",
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    assert.equal(de.status, 0, de.stderr);
    assert.ok(de.stdout.includes("OK [handoff-dead-end]"));

    const jsonCapsule = exportHandoffCapsule(srcRepo, "json");
    const mdCapsule = exportHandoffCapsule(srcRepo, "md");
    assert.ok(mdCapsule.includes("# GraphFlow Cross-Agent Handoff Capsule"));
    assert.ok(mdCapsule.includes("Migrate parser"));
    // Privacy check: raw function body must NOT leak into capsule
    assert.ok(!jsonCapsule.includes("return a + b"), "capsule must never leak raw source code");

    const imp = importHandoffCapsule(dstRepo, jsonCapsule);
    assert.equal(imp.ok, true);
    if (imp.ok) {
      assert.equal(imp.importedDecisions, 1);
      assert.equal(imp.importedDeadEnds, 1);
      assert.equal(imp.state.goal, "Migrate parser");
      assert.equal(imp.state.nextAction, "Verify PR in CI");
    }

    // Fingerprint stability check: line numbers & timestamps normalize to identical fingerprint
    const fp1 = computeDeadEndFingerprint("npm test", "2026-12-07T10:00:00Z Error at /tmp/a/x.ts:12:4");
    const fp2 = computeDeadEndFingerprint("npm test", "2026-12-07T11:30:00Z Error at /Users/dev/x.ts:99:1");
    assert.equal(fp1, fp2, "normalized dead-end fingerprints must match across machines/lines");
  } finally {
    rmSync(srcRepo, { recursive: true, force: true });
    rmSync(dstRepo, { recursive: true, force: true });
  }
});

// 7. Semantic Blast-Radius Cross-File Collision (different files: callee vs caller!)
test("multi-worktree detects semantic blast-radius collision across DIFFERENT files (callee vs caller)", () => {
  const mainRepo = makeGitRepo("gf-sb-sem-main-");
  const wtParent = mkdtempSync(join(tmpdir(), "gf-sb-sem-wt-"));
  const wtDir = join(wtParent, "wt-caller");
  try {
    git(mainRepo, ["worktree", "add", "-q", "-b", "feature/caller-work", wtDir]);

    // Agent A edits callee src/math.ts in main worktree
    recordSessionEdit(mainRepo, {
      sessionId: "agent-callee",
      agentId: "claude-code",
      source: "native-hook",
      files: ["src/math.ts"],
      symbols: ["add"],
    });

    // Agent B edits a DIFFERENT file src/caller.ts (which calls add) in sibling worktree
    const pre = interceptPreToolUse(
      {
        tool_name: "Edit",
        tool_input: { file_path: join(wtDir, "src", "caller.ts") },
        session_id: "agent-caller",
      },
      { rootDir: wtDir, sessionId: "agent-caller" }
    );
    assert.equal(pre.action, "peer-conflict-warn");
    assert.ok(pre.reason?.includes("SEMANTIC BLAST-RADIUS OVERLAP"), `got: ${pre.reason}`);
    assert.ok(pre.reason?.includes("src/math.ts#add"), `got: ${pre.reason}`);
  } finally {
    try { git(mainRepo, ["worktree", "remove", "--force", wtDir]); } catch { /* ignore */ }
    rmSync(mainRepo, { recursive: true, force: true });
    rmSync(wtParent, { recursive: true, force: true });
  }
});

// 8. Reverse Semantic Collision (peer edits caller.ts, current agent edits math.ts)
test("multi-worktree detects reverse semantic collision when current agent edits callee of peer's caller", () => {
  const mainRepo = makeGitRepo("gf-sb-rev-main-");
  const wtParent = mkdtempSync(join(tmpdir(), "gf-sb-rev-wt-"));
  const wtDir = join(wtParent, "wt-math");
  try {
    git(mainRepo, ["worktree", "add", "-q", "-b", "feature/math-work", wtDir]);

    // Agent A edits src/caller.ts in main worktree
    recordSessionEdit(mainRepo, {
      sessionId: "agent-caller",
      agentId: "cursor",
      source: "native-hook",
      files: ["src/caller.ts"],
    });

    // Agent B prepares to edit src/math.ts (whose proven caller is src/caller.ts)
    const pre = interceptPreToolUse(
      {
        tool_name: "Edit",
        tool_input: { file_path: join(wtDir, "src", "math.ts") },
        session_id: "agent-math",
      },
      { rootDir: wtDir, sessionId: "agent-math" }
    );
    assert.equal(pre.action, "peer-conflict-warn");
    assert.ok(pre.reason?.includes("SEMANTIC BLAST-RADIUS OVERLAP"), `got: ${pre.reason}`);
    assert.ok(pre.reason?.includes("src/caller.ts"), `got: ${pre.reason}`);
  } finally {
    try { git(mainRepo, ["worktree", "remove", "--force", wtDir]); } catch { /* ignore */ }
    rmSync(mainRepo, { recursive: true, force: true });
    rmSync(wtParent, { recursive: true, force: true });
  }
});

// 9. Host without session_id still auto-wakes on Turn 1 and stays silent on Turn 2
test("host omitting session_id still auto-wakes via fallback fingerprint on turn 1 and silences turn 2", () => {
  const dir = makeGitRepo("gf-sb-nosess-");
  try {
    recordSessionCheckpoint(dir, {
      sessionId: "claude-sess-1",
      agentId: "claude-code",
      goal: "Refactor auth middleware",
    });

    // Host B sends NO session_id at all
    const turn1 = interceptUserPromptSubmit(
      { prompt: "continue the auth refactor" },
      { rootDir: dir }
    );
    assert.equal(turn1.action, "hint");
    assert.ok(turn1.hint?.includes("Refactor auth middleware"));

    // Turn 2 on same fallback host -> silent!
    const turn2 = interceptUserPromptSubmit(
      { prompt: "check tests now" },
      { rootDir: dir }
    );
    assert.equal(turn2.action, "allow");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 10. Zero-manual intent extraction + secret scrubbing + SessionEnd transcript harvesting
test("zero-manual prompt intent extraction scrubs secrets and SessionEnd harvests JSONL transcript", () => {
  const dir = makeGitRepo("gf-sb-intent-");
  try {
    // Agent A receives a user prompt with constraints and an accidental secret — NO manual checkpoint!
    const p1 = interceptUserPromptSubmit(
      {
        prompt: "重构支付路由模块，不要引入外部依赖，必须保持向后兼容。测试key sk-1234567890abcdefghijklmnop",
        session_id: "sess-a",
      },
      { rootDir: dir, sessionId: "sess-a" }
    );
    // Brand-new clean repo must NOT self-wake on turn 1
    assert.equal(p1.action, "allow");

    const afterA = loadBranchSessionState(dir);
    assert.ok(afterA.goal?.includes("重构支付路由模块"), `expected auto-extracted goal, got: ${afterA.goal}`);
    assert.ok(!afterA.goal?.includes("sk-1234567890"), "secret must be scrubbed from goal");
    assert.ok(afterA.goal?.includes("[REDACTED]"), "secret should be replaced with [REDACTED]");
    assert.ok(
      afterA.decisions.some((d) => d.summary.includes("不要引入外部依赖")),
      `expected auto-extracted constraint decision, got: ${JSON.stringify(afterA.decisions)}`
    );

    // Agent B joins -> immediately inherits auto-extracted goal & decisions without any manual checkpoint!
    const p2 = interceptUserPromptSubmit(
      { prompt: "继续推进", session_id: "sess-b" },
      { rootDir: dir, sessionId: "sess-b" }
    );
    assert.equal(p2.action, "hint");
    assert.ok(p2.hint?.includes("不要引入外部依赖"));

    // Simulate SessionEnd hook with a Claude-style JSONL transcript
    const transcriptPath = join(dir, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ role: "user", content: "Never mutate system prompt prefix during hooks." }),
        JSON.stringify({ role: "assistant", content: "Understood." }),
      ].join("\n") + "\n",
      "utf8"
    );
    const hookRes = spawnSync(
      process.execPath,
      ["--import", tsxLoader, cliScript, "hook", "session-end"],
      {
        cwd: dir,
        input: JSON.stringify({ cwd: dir, session_id: "sess-b", transcript_path: transcriptPath }),
        encoding: "utf8",
        timeout: 30_000,
      }
    );
    assert.equal(hookRes.status, 0, hookRes.stderr);
    const afterHarvest = loadBranchSessionState(dir);
    assert.ok(
      afterHarvest.decisions.some((d) => d.summary.toLowerCase().includes("never mutate system prompt")),
      `expected harvested transcript decision, got: ${JSON.stringify(afterHarvest.decisions)}`
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 11. A session is never handed off what it wrote itself
test("the session that last wrote the state is not woken with its own stored goal", () => {
  const dir = makeGitRepo("gf-sb-self-wake-");
  try {
    // Turn 1: the user states a task. The hook stores it as the goal of the branch on behalf of
    // this session; the branch had nothing to hand off before, so the prompt passes through.
    const p1 = interceptUserPromptSubmit(
      {
        prompt: "请帮我启动项目然后把 gateway 的日志发给我看看，顺便检查健康状态",
        session_id: "sess-self",
      },
      { rootDir: dir, sessionId: "sess-self" }
    );
    assert.equal(p1.action, "allow");
    assert.ok(loadBranchSessionState(dir).goal?.includes("gateway"), "turn 1 stores the goal");

    // Turn 2: an unrelated prompt in the SAME session. Its own goal is not a handoff.
    const p2 = interceptUserPromptSubmit(
      { prompt: "今天天气怎么样", session_id: "sess-self" },
      { rootDir: dir, sessionId: "sess-self" }
    );
    assert.equal(p2.action, "allow", "a session must not be woken with state it wrote itself");
    assert.equal(p2.hint, undefined);

    // The handoff is for peers: another session still inherits the goal.
    const peer = interceptUserPromptSubmit(
      { prompt: "pick this up", session_id: "sess-peer" },
      { rootDir: dir, sessionId: "sess-peer" }
    );
    assert.equal(peer.action, "hint");
    assert.ok(peer.hint?.includes("gateway"), "the peer is handed the goal");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

console.log(`\nALL ${passed} SESSION-BUS TESTS PASSED.`);

