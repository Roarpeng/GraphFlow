/**
 * End-to-end test suite for the Self-Evolving Repository Immune System (`src/immune-system.ts`):
 *  1. Zero-config `graphflow init --all`: clean-on-main policy + CI workflow + idempotent Git pre-push hook
 *  2. Zero-false-block pre-verification: dirty candidates with existing violations are skipped
 *  3. Self-evolving `graphflow immunize --apply`: mines Git fix-commit antibodies + Session Bus dead-end hints idempotently
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  bootstrapRepositoryImmuneSystem,
  immunizeRepository,
  installGitPrePushHook,
} from "../src/immune-system.js";
import { evaluateWorkspaceInvariants } from "../src/invariants.js";
import { loadPolicy } from "../src/policy-engine.js";
import { recordSessionDeadEnd } from "../src/session-bus.js";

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

let passed = 0;
function test(name: string, fn: () => void): void {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

// 1. Zero-config `graphflow init --all` produces 0-violation policy, CI workflow, and idempotent Git pre-push hook
test("bootstrapRepositoryImmuneSystem generates clean policy, CI workflow, and idempotent Git pre-push hook", () => {
  const dir = mkdtempSync(join(tmpdir(), "gf-immune-init-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@graphflow.local"]);
    git(dir, ["config", "user.name", "GraphFlow Test"]);
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "LICENSE"), "Apache-2.0\n", "utf8");
    writeFileSync(join(dir, "src", "index.ts"), `export function runApp(): number { return 1; }\n`, "utf8");
    writeFileSync(join(dir, "tests", "app.test.ts"), `import { runApp } from "../src/index.js";\nvoid runApp();\n`, "utf8");
    // Pre-existing user pre-push hook must be preserved!
    mkdirSync(join(dir, ".git", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".git", "hooks", "pre-push"), "#!/usr/bin/env sh\necho user-hook\n", "utf8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "initial"]);

    const report = bootstrapRepositoryImmuneSystem(dir, { withCi: true, withGitHook: true });
    assert.equal(report.policyWritten, true);
    assert.equal(report.ciWorkflowWritten, true);
    assert.equal(report.gitHookWritten, true);
    assert.ok(report.acceptedAntibodies.some((a) => a.rule.id === "no-test-imports-in-src"));
    assert.ok(report.acceptedAntibodies.some((a) => a.rule.id === "no-internal-export-leak"));

    // Guarantee: generated policy has 0 existing violations on the current workspace!
    const loaded = loadPolicy(dir);
    assert.equal(loaded.status, "loaded");
    if (loaded.status === "loaded") {
      const check = evaluateWorkspaceInvariants(dir, loaded.policy.invariants);
      assert.equal(check.violations.length, 0, "bootstrapped policy must have zero violations on main");
    }

    assert.ok(existsSync(join(dir, ".github", "workflows", "graphflow-gate.yml")));
    const hookContent1 = readFileSync(join(dir, ".git", "hooks", "pre-push"), "utf8");
    assert.ok(hookContent1.includes("echo user-hook"), "existing user hook line must be preserved");
    assert.ok(hookContent1.includes("# GRAPHFLOW-IMMUNE-BEGIN"));

    // Idempotency check: running installGitPrePushHook twice does not duplicate the managed block
    installGitPrePushHook(dir, false);
    const hookContent2 = readFileSync(join(dir, ".git", "hooks", "pre-push"), "utf8");
    assert.equal(hookContent2.split("# GRAPHFLOW-IMMUNE-BEGIN").length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 2. Dirty candidates with existing violations are automatically skipped to guarantee zero Day-1 false blocks
test("bootstrapRepositoryImmuneSystem skips dirty candidates with pre-existing violations", () => {
  const dir = mkdtempSync(join(tmpdir(), "gf-immune-dirty-"));
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(
      join(dir, "src", "index.ts"),
      `export function _legacyInternal() { return 1; }\nexport function ok() { return 2; }\n`,
      "utf8"
    );

    const report = bootstrapRepositoryImmuneSystem(dir, { dryRun: true });
    assert.ok(
      report.skippedAntibodies.some((a) => a.rule.id === "no-internal-export-leak" && a.existingViolations === 1),
      `expected dirty candidate to be skipped, got ${JSON.stringify(report.skippedAntibodies)}`
    );
    assert.ok(!report.acceptedAntibodies.some((a) => a.rule.id === "no-internal-export-leak"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 3. Self-evolving `immunizeRepository` mines Git fix commits + Session Bus dead-ends idempotently
test("immunizeRepository compiles Git fix commits and Session Bus dead-ends into verified antibodies", () => {
  const dir = mkdtempSync(join(tmpdir(), "gf-immune-evolve-"));
  try {
    git(dir, ["init", "-q"]);
    git(dir, ["config", "user.email", "test@graphflow.local"]);
    git(dir, ["config", "user.name", "GraphFlow Test"]);
    mkdirSync(join(dir, "src", "routes"), { recursive: true });

    // Commit 1: two route files accidentally import node:child_process
    writeFileSync(join(dir, "src", "routes", "a.ts"), `import { execSync } from "node:child_process";\nexport function a() { return String(execSync); }\n`, "utf8");
    writeFileSync(join(dir, "src", "routes", "b.ts"), `import { execSync } from "node:child_process";\nexport function b() { return String(execSync); }\n`, "utf8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "feat: add routes"]);

    // Fix commit 1: remove forbidden import from a.ts
    writeFileSync(join(dir, "src", "routes", "a.ts"), `export function a() { return "safe"; }\n`, "utf8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "fix: remove child_process from route a"]);

    // Fix commit 2: remove forbidden import from b.ts
    writeFileSync(join(dir, "src", "routes", "b.ts"), `export function b() { return "safe"; }\n`, "utf8");
    git(dir, ["add", "-A"]);
    git(dir, ["commit", "-q", "-m", "fix: remove child_process from route b"]);

    // Record a repeated cross-agent dead-end (2 attempts)
    recordSessionDeadEnd(dir, {
      sessionId: "sess-a",
      agentId: "claude-code",
      summary: "Route handler timed out calling shell",
      command: "npm test",
      files: ["src/routes/a.ts"],
    });
    recordSessionDeadEnd(dir, {
      sessionId: "sess-b",
      agentId: "cursor",
      summary: "Route handler timed out calling shell",
      command: "npm test",
      files: ["src/routes/a.ts"],
    });

    // CLI dry-run first
    const cliPreview = spawnSync(
      process.execPath,
      ["--import", tsxLoader, cliScript, "immunize", "--root", dir],
      { encoding: "utf8", timeout: 30_000 }
    );
    assert.equal(cliPreview.status, 0, cliPreview.stderr);
    assert.ok(cliPreview.stdout.includes("PREVIEW [immunize]"));

    // Apply antibodies
    const first = immunizeRepository(dir, { apply: true, minEvidence: 2 });
    assert.equal(first.applied, true);
    assert.ok(
      first.addedAntibodies.some((a) => a.rule.kind === "forbidImport" && a.rule.from === "node:child_process"),
      `expected mined forbidImport antibody, got ${JSON.stringify(first.addedAntibodies)}`
    );
    assert.ok(first.deadEndHints.length >= 1, "expected dead-end hint from session bus");

    // Second run must be 100% idempotent
    const second = immunizeRepository(dir, { apply: true, minEvidence: 2 });
    assert.equal(second.applied, false);
    assert.equal(second.addedAntibodies.length, 0);
    assert.ok(second.skippedExisting >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 4. `graphflow init` is the immune bootstrap. It used to be a second name of the agent installer,
//    whose handler comes first and always returns, so the bootstrap could not be reached.
test("graphflow init runs the immune bootstrap from the command line, not the agent installer", () => {
  const dir = mkdtempSync(join(tmpdir(), "gf-immune-cli-init-"));
  // A sandbox home. Should this command ever reach the installer again, it writes here, not into
  // the agent profiles of whoever runs the tests.
  const home = mkdtempSync(join(tmpdir(), "gf-immune-cli-home-"));
  try {
    git(dir, ["init", "-q"]);
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "tests"), { recursive: true });
    writeFileSync(join(dir, "src", "index.ts"), `export function runApp(): number { return 1; }\n`, "utf8");
    writeFileSync(join(dir, "tests", "app.test.ts"), `import { runApp } from "../src/index.js";\nvoid runApp();\n`, "utf8");

    // Node runs the CLI entry point from an argument vector: no shell, and the home directories
    // the installer reads point into the sandbox.
    const cliArgs = ["--import", tsxLoader, cliScript, "init", "--dry-run", "--json", "--root", dir];
    const cliEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      APPDATA: join(home, "AppData", "Roaming"),
      LOCALAPPDATA: join(home, "AppData", "Local"),
      DSH_HOME: join(home, ".dsh"),
      KIMI_CODE_HOME: join(home, "kimi-home"),
    };
    const stdout = execFileSync("node", cliArgs, {
      cwd: dir,
      encoding: "utf8",
      timeout: 30_000,
      shell: false,
      env: cliEnv,
    });
    assert.ok(!stdout.includes("detected agent"), "the installer ran instead:\n" + stdout);
    const report = JSON.parse(stdout.slice(stdout.indexOf("{")));
    assert.equal(report.policyWritten, false, "--dry-run writes nothing");
    assert.equal(report.policy.enforcement, "advisory");
    assert.ok(
      report.acceptedAntibodies.some((a: { rule: { id: string } }) => a.rule.id === "no-test-imports-in-src"),
      "expected the structural antibody, got " + JSON.stringify(report.acceptedAntibodies)
    );
    assert.ok(!existsSync(join(dir, "graphflow.policy.json")), "the dry run leaves no policy file");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

console.log(`\nALL ${passed} IMMUNE-SYSTEM TESTS PASSED.`);
