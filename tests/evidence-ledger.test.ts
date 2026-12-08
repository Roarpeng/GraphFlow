/**
 * v5 M2: hash-chained local evidence ledger — chain integrity, tamper detection, legacy
 * lines, torn-tail repair, the writer lock, what tools record, and explicit `UNRECORDED`.
 *
 * Standalone: `npx tsx tests/evidence-ledger.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  appendToolEvidence,
  canonicalJson,
  ledgerEntryHash,
  LEDGER_FILE_NAME,
  LEDGER_GENESIS,
  resetLedgerIdentityCache,
  verifyEvidenceLedger,
  type LedgerEntry,
} from "../src/evidence-ledger.js";
import { runGateCli } from "../src/gate-cli.js";
import { executeV3ToolCall, toolSchemaHash } from "../src/mcp-tools.js";

const LEDGER = join(".graphflow", LEDGER_FILE_NAME);
const LOCK = join(".graphflow", "evidence-ledger.lock");
const TSX_LOADER = pathToFileURL(join(__dirname, "..", "node_modules", "tsx", "dist", "loader.mjs")).href;

const workspace = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));
const ledgerText = (root: string): string => readFileSync(join(root, LEDGER), "utf8");
const entriesOf = (root: string): LedgerEntry[] =>
  ledgerText(root).split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as LedgerEntry);
const rewrite = (root: string, entries: LedgerEntry[]): void => {
  writeFileSync(join(root, LEDGER), entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
};
const append = (root: string, tool = "gf_read", output = "ok"): LedgerEntry =>
  appendToolEvidence(root, { tool, output, durationMs: 1 });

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

// ── 1. Canonical JSON and the hash format ─────────────────────────────────────────
assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: "x" }, u: undefined }), '{"a":{"c":"x","d":[2,{"y":2,"z":1}]},"b":1}');
assert.equal(canonicalJson("é\n"), JSON.stringify("é\n"));
{
  const root = workspace("gf-ledger-chain-");
  try {
    const secret = "const SECRET_TOKEN = 's3cr3t-value'";
    const first = append(root, "gf_read", secret);
    const second = append(root, "gf_exec", "PASS");
    const third = append(root, "gf_edit", "COMMITTED [edit:11111111-1111-1111-1111-111111111111]");
    assert.equal(first.seq, 1);
    assert.equal(first.prevHash, LEDGER_GENESIS);
    assert.equal(second.seq, 2);
    assert.equal(second.prevHash, first.hash);
    assert.equal(third.seq, 3);
    assert.equal(third.prevHash, second.hash);
    assert.equal(first.schemaVersion, 2);

    // Recomputed independently with node:crypto: sha256(prevHash + "|" + canonicalJson(entry without hash)).
    const { hash, ...body } = third;
    assert.equal(hash, `sha256:${createHash("sha256").update(`${third.prevHash}|${canonicalJson(body)}`).digest("hex")}`);
    assert.equal(ledgerEntryHash(third.prevHash, body), hash);

    // The line on disk is the canonical form, and nothing of the output text is stored.
    const lines = ledgerText(root).split("\n");
    assert.equal(lines.length, 4, "three entries, each terminated by a newline");
    assert.equal(lines[2], canonicalJson(third));
    const text = ledgerText(root);
    assert.ok(!text.includes("SECRET_TOKEN") && !text.includes("s3cr3t"), "output text is never persisted");
    assert.match(text, /estimatedOutputTokens/);

    const verification = verifyEvidenceLedger(root);
    assert.equal(verification.status, "OK");
    assert.equal(verification.entries, 3);
    assert.equal(verification.chained, 3);
    assert.equal(verification.legacy, 0);
    assert.equal(verification.headSeq, 3);
    assert.equal(verification.headHash, third.hash);

    // ── 2. Tamper detection ────────────────────────────────────────────────────────
    const original = entriesOf(root);
    const brokenLine = (line: number, reason: RegExp, mutate: () => void): void => {
      mutate();
      const verdict = verifyEvidenceLedger(root);
      assert.equal(verdict.status, "BROKEN");
      assert.equal(verdict.problem?.line, line);
      assert.match(verdict.problem?.reason ?? "", reason);
      rewrite(root, original);
    };
    brokenLine(2, /hash mismatch/, () => rewrite(root, [original[0]!, { ...original[1]!, durationMs: 999 }, original[2]!]));
    // A deleted entry: the next one no longer chains.
    brokenLine(2, /does not chain/, () => rewrite(root, [original[0]!, original[2]!]));
    // Reordered entries.
    brokenLine(1, /does not chain/, () => rewrite(root, [original[1]!, original[0]!, original[2]!]));
    // A renumbered entry is caught even where the hashes still line up.
    brokenLine(2, /seq 5 follows seq 1/, () => rewrite(root, [original[0]!, { ...original[1]!, seq: 5 }, original[2]!]));
    // Garbage in the middle of the ledger.
    brokenLine(2, /not a valid ledger entry/, () => {
      writeFileSync(join(root, LEDGER), `${JSON.stringify(original[0])}\nnot json\n${JSON.stringify(original[2])}\n`);
    });
    assert.equal(verifyEvidenceLedger(root).status, "OK", "the restored ledger verifies again");
    assert.equal(verifyEvidenceLedger(root, { raw: "" }).status, "EMPTY", "raw text can be verified without a file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 3. Legacy lines from schema 1 ─────────────────────────────────────────────────
{
  const root = workspace("gf-ledger-legacy-");
  try {
    const legacy = { tool: "gf_read", workspaceHash: "w", artifactHash: "a", estimatedOutputTokens: 1, durationMs: 1,
      testStatus: "UNKNOWN", verifiedOutcome: "UNKNOWN", at: "2026-01-01T00:00:00.000Z" };
    mkdirSync(join(root, ".graphflow"));
    writeFileSync(join(root, LEDGER), `${JSON.stringify(legacy)}\n`);
    assert.equal(verifyEvidenceLedger(root).status, "LEGACY");
    assert.equal(verifyEvidenceLedger(root).legacy, 1);

    // New entries chain from GENESIS behind the unverifiable ones.
    const entry = append(root);
    assert.equal(entry.seq, 1);
    assert.equal(entry.prevHash, LEDGER_GENESIS);
    const verification = verifyEvidenceLedger(root);
    assert.equal(verification.status, "OK");
    assert.equal(verification.legacy, 1);
    assert.equal(verification.chained, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 4. A crash in the middle of an append ─────────────────────────────────────────
{
  const root = workspace("gf-ledger-torn-");
  try {
    append(root);
    append(root);
    writeFileSync(join(root, LEDGER), `${ledgerText(root)}{"schemaVersion":2,"seq":3,"prevH`);
    const torn = verifyEvidenceLedger(root);
    assert.equal(torn.status, "BROKEN");
    assert.match(torn.problem?.reason ?? "", /torn tail/);
    assert.equal(torn.chained, 2);

    // The next append removes the unacknowledged tail and continues the chain.
    const repaired = append(root);
    assert.equal(repaired.seq, 3);
    assert.equal(ledgerText(root).split("\n").filter((line) => line !== "").length, 3);
    assert.equal(verifyEvidenceLedger(root).status, "OK");

    // A complete last line that lost its newline gets one before the next entry.
    const lines = entriesOf(root);
    writeFileSync(join(root, LEDGER), `${JSON.stringify(lines[0])}`);
    const after = append(root);
    assert.equal(after.seq, 2);
    assert.equal(verifyEvidenceLedger(root).chained, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 5. The writer lock ────────────────────────────────────────────────────────────
{
  const root = workspace("gf-ledger-lock-");
  try {
    append(root);
    // A lock held by a live process: the append gives up and says so instead of breaking the chain.
    writeFileSync(join(root, LOCK), "other-process\n");
    const started = Date.now();
    assert.throws(() => append(root), /lock is held by another process/);
    assert.ok(Date.now() - started >= 1_900, "it waited for the holder before giving up");
    assert.equal(entriesOf(root).length, 1, "nothing was written");
    assert.equal(readFileSync(join(root, LOCK), "utf8"), "other-process\n", "and the foreign lock was left alone");

    // A lock older than the staleness bound belongs to a dead process: it is taken over.
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(root, LOCK), past, past);
    const taken = append(root);
    assert.equal(taken.seq, 2);
    assert.equal(verifyEvidenceLedger(root).status, "OK");
    assert.equal(existsSync(join(root, LOCK)), false, "an append releases the lock it took over");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 6. What the tools record ──────────────────────────────────────────────────────
{
  const work = workspace("gf-ledger-tools-");
  try {
    mkdirSync(join(work, "src"));
    writeFileSync(join(work, "src", "a.ts"), "export const a = 1;\n");
    const edit = (code: string): ReturnType<typeof executeV3ToolCall> =>
      executeV3ToolCall("gf_edit", { file: "src/a.ts", startLine: 1, endLine: 1, newCode: code, rootDir: work }, work);
    const first = edit("export const a = 2;");
    assert.equal(first.structuredContent?.status, "COMMITTED");
    assert.equal(first.structuredContent?.evidenceStatus, "RECORDED");
    assert.equal(first.structuredContent?.ledgerSeq, 1);
    const [entry] = entriesOf(work);
    assert.equal(entry.toolSchemaHash, toolSchemaHash());
    assert.deepEqual(entry.fileDigests, { "src/a.ts": createHash("sha256").update("export const a = 2;\n").digest("hex") });
    assert.match(entry.editTransactionId ?? "", /^edit:[0-9a-f-]{36}$/);
    assert.doesNotMatch(ledgerText(work), /export const/, "file content is never persisted");

    // A policy verdict travels into the ledger as it was evaluated.
    writeFileSync(join(work, "graphflow.policy.json"), JSON.stringify({
      version: 1, enforcement: "advisory", protectedPaths: [{ pattern: "src/a.ts", action: "block" }],
    }));
    assert.equal(edit("export const a = 3;").structuredContent?.status, "COMMITTED");
    const second = entriesOf(work)[1]!;
    assert.equal(second.policyDecision?.decision, "BLOCK");
    assert.equal(second.policyDecision?.ruleId, "protected-path:src/a.ts");
    assert.match(second.policyDecision?.policyHash ?? "", /^sha256:/);
    const verification = verifyEvidenceLedger(work);
    assert.equal(verification.status, "OK");
    assert.equal(verification.chained, 2);
    assert.equal(verification.policyEntries, 1);
    assert.deepEqual(verification.toolSchemaHashes, [toolSchemaHash()]);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ── 7. An entry that cannot be written is reported, never dropped ─────────────────
{
  const work = workspace("gf-ledger-unrecorded-");
  try {
    // The ledger path exists but is not a file: every append fails.
    mkdirSync(join(work, LEDGER), { recursive: true });
    const result = executeV3ToolCall("gf_read", { targets: ["package.json"], rootDir: work }, work);
    assert.equal(result.structuredContent?.evidenceStatus, "UNRECORDED");
    assert.match(result.content[0]!.text, /\[GraphFlow Evidence UNRECORDED\]/);
    // The tool itself still answered.
    assert.equal(typeof result.content[0]!.text, "string");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** `count` processes that all start appending to `root` when the file `go` appears. */
function writersStartingTogether(root: string, go: string, count: number, entries: number): Promise<number[]> {
  const script = join(root, "writer.mjs");
  writeFileSync(script, [
    `import { appendToolEvidence } from ${JSON.stringify(pathToFileURL(join(__dirname, "..", "src", "evidence-ledger.ts")).href)};`,
    "import { existsSync } from 'node:fs';",
    "const [root, go, entries] = process.argv.slice(2);",
    "// Held back until the signal, so that every writer reaches the lock at the same time.",
    "while (!existsSync(go)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);",
    "for (let i = 0; i < Number(entries); i += 1) appendToolEvidence(root, { tool: 'gf_read', output: `entry ${i}`, durationMs: 0 });",
    "",
  ].join("\n"));
  const exits = Array.from({ length: count }, (_, writer) =>
    new Promise<number | null>((resolve) => {
      const errors: string[] = [];
      const child = spawn("node", ["--import", TSX_LOADER, script, root, go, String(entries)], { stdio: ["ignore", "ignore", "pipe"] });
      child.stderr.on("data", (chunk: Buffer) => errors.push(chunk.toString("utf8")));
      child.on("exit", (code) => {
        if (code !== 0) process.stderr.write(`writer ${writer} exited with ${code}:\n${errors.join("")}`);
        resolve(code);
      });
    }));
  // tsx needs about a second to load the writer; the slowest one is waiting when the signal comes.
  const signal = new Promise<void>((resolve) =>
    setTimeout(() => {
      writeFileSync(go, "");
      resolve();
    }, 1_500));
  return Promise.all([signal, ...exits]).then((results) => results.slice(1) as number[]);
}

async function concurrentWriters(): Promise<void> {
  // ── 8. Six processes append at once: the chain stays intact ─────────────────────
  // The lock is handed over by removal and re-creation. A waiter that removed what it
  // found at the path deleted the next waiter's new lock, and two writers chained to the
  // same head; that failed one run in four before the waiter stopped removing.
  const root = workspace("gf-ledger-concurrent-");
  try {
    const exitCodes = await writersStartingTogether(root, join(root, "go"), 6, 25);
    assert.deepEqual(exitCodes, [0, 0, 0, 0, 0, 0], "every writer finished");
    const verification = verifyEvidenceLedger(root);
    assert.equal(verification.status, "OK", `${verification.status} at line ${verification.problem?.line}: ${verification.problem?.reason}`);
    assert.equal(verification.chained, 150);
    const seqs = entriesOf(root).map((entry) => entry.seq);
    assert.deepEqual(seqs, Array.from({ length: 150 }, (_, index) => index + 1), "every writer chained to the previous entry");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // ── 8b. An abandoned lock taken over by three waiters at once ───────────────────
  const abandoned = workspace("gf-ledger-abandoned-");
  try {
    append(abandoned);
    writeFileSync(join(abandoned, LOCK), "dead-process\n");
    const past = new Date(Date.now() - 60_000);
    utimesSync(join(abandoned, LOCK), past, past);
    const exitCodes = await writersStartingTogether(abandoned, join(abandoned, "go"), 3, 20);
    assert.deepEqual(exitCodes, [0, 0, 0], "one waiter took the lock over and the others waited for it");
    const verification = verifyEvidenceLedger(abandoned);
    assert.equal(verification.status, "OK", `${verification.status} at line ${verification.problem?.line}: ${verification.problem?.reason}`);
    assert.equal(verification.chained, 61);
    assert.deepEqual(
      entriesOf(abandoned).map((entry) => entry.seq),
      Array.from({ length: 61 }, (_, index) => index + 1),
      "every writer chained to the previous entry",
    );
    assert.deepEqual(
      readdirSync(join(abandoned, ".graphflow")).filter((name) => name.startsWith("evidence-ledger.lock")),
      [],
      "no lock, and no lock moved aside, is left behind",
    );
  } finally {
    rmSync(abandoned, { recursive: true, force: true });
  }

  // ── 9. Gate CLI ─────────────────────────────────────────────────────────────────
  const work = workspace("gf-ledger-cli-");
  try {
    appendToolEvidence(work, { tool: "gf_read", output: "ok", durationMs: 1, toolSchemaHash: toolSchemaHash() });
    appendToolEvidence(work, { tool: "gf_exec", output: "PASS", durationMs: 1, toolSchemaHash: toolSchemaHash(), testStatus: "PASS" });
    const ok = await gateCli("verify-ledger", [], work);
    assert.equal(ok.code, 0, ok.err);
    assert.match(ok.out, /LEDGER \[OK\].*2 chained entries; head seq 2 sha256:/);
    assert.ok(ok.out.includes(`toolSchemaHash ${toolSchemaHash()}`), ok.out);

    const json = await gateCli("verify-ledger", ["--json"], work);
    assert.equal(json.code, 0);
    assert.equal((JSON.parse(json.out) as { status: string }).status, "OK");

    const entries = entriesOf(work);
    rewrite(work, [{ ...entries[0]!, artifactHash: "tampered" }, entries[1]!]);
    const broken = await gateCli("verify-ledger", [], work);
    assert.equal(broken.code, 1, "a broken chain fails the command");
    assert.match(broken.err, /LEDGER \[BROKEN\].*line 1: hash mismatch/);

    const empty = workspace("gf-ledger-cli-empty-");
    try {
      const verdict = await gateCli("verify-ledger", [], empty);
      assert.equal(verdict.code, 0);
      assert.match(verdict.out, /LEDGER \[EMPTY\]/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A committed repository: the ledger reads the revision it attributes evidence to from git. */
function gitWorkspace(prefix: string): string {
  const root = workspace(prefix);
  const git = (args: string[]): void => {
    const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  };
  git(["init", "-q"]);
  git(["config", "user.email", "ledger@example.com"]);
  git(["config", "user.name", "GraphFlow ledger test"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(root, "a.ts"), "export const a = 1;\n");
  git(["add", "-A"]);
  git(["commit", "-q", "-m", "base"]);
  return root;
}

// ── 8. The revision is asked for once a second, not once per append ───────────────
// Asking git is a process (about 35 ms on Windows); the append itself is under 4 ms. A
// session's calls are attributed to the revision read at most a second ago.
function workspaceIdentity(): void {
  const root = gitWorkspace("gf-ledger-identity-");
  try {
    const firstAt = Date.now();
    const first = append(root).workspaceHash;
    const commit = spawnSync("git", ["commit", "--allow-empty", "-q", "-m", "HEAD moves"], { cwd: root, encoding: "utf8" });
    assert.equal(commit.status, 0, commit.stderr);
    // The identity is reused for one second. A commit that took longer than that, on a slow or
    // busy machine, has outlived the window: reading the new revision is then the designed answer.
    if (Date.now() - firstAt < 800) {
      assert.equal(append(root).workspaceHash, first, "within a second the revision last read is reused");
    }
    resetLedgerIdentityCache();
    assert.notEqual(append(root).workspaceHash, first, "a fresh process, or a second later, records the new revision");
    assert.equal(verifyEvidenceLedger(root).status, "OK", "both revisions chain in one ledger");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  workspaceIdentity();
  await concurrentWriters();
  console.log("PASS v5 hash-chained evidence ledger, tamper detection, lock, UNRECORDED, identity cache and verify-ledger CLI");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
