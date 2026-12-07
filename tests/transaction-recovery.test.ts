/**
 * v5 M5: recovering and rolling back edit transactions that a crash interrupted.
 *
 * A commit takes a lock, writes its journal, writes the files, then cleans up. A process
 * killed in between leaves all three behind. `graphflow recover` is the explicit way out
 * that `tests/v4-transaction.test.ts` never had: it restores the half-written files once the
 * lock is provably stale, and it says so when it cannot. `rollback` goes through the same
 * transactions, so an interrupted one recovers the same way.
 *
 * Standalone: `npx tsx tests/transaction-recovery.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitEditTransaction, listCommittedTransactions, prepareEditTransaction, type ProposedWrite } from "../src/edit-transaction.js";
import { runGateCli } from "../src/gate-cli.js";

const A = "export const a = 1;\n";
const A2 = "export const a = 2;\n";
const B = "export const b = 1;\n";
const B2 = "export const b = 2;\n";

function workspace(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "a.ts"), A);
  writeFileSync(join(root, "src", "b.ts"), B);
  return root;
}

const txDir = (root: string): string => join(root, ".graphflow", "edit-transactions");
const lockPath = (root: string): string => join(txDir(root), "commit.lock");
const contentOf = (root: string, file: string): string => readFileSync(join(root, file), "utf8");
const journals = (root: string): string[] =>
  existsSync(txDir(root)) ? readdirSync(txDir(root)).filter((name) => name.endsWith(".journal.json")) : [];

/**
 * The state a killed process leaves behind: the commit had taken its lock and written its
 * journal, and had already written `written` when it died before the cleanup.
 */
function crashDuringCommit(root: string, proposalId: string, written: Array<[file: string, content: string]>): string {
  mkdirSync(txDir(root), { recursive: true });
  mkdirSync(lockPath(root));
  const stem = proposalId.slice(5);
  writeFileSync(join(txDir(root), `${stem}.journal.json`), readFileSync(join(txDir(root), `${stem}.proposal.json`)));
  for (const [file, content] of written) writeFileSync(join(root, file), content);
  return `${stem}.journal.json`;
}

/** Make the lock provably stale: no live commit holds it for this long. */
function ageLock(root: string, seconds: number): void {
  const past = new Date(Date.now() - seconds * 1000);
  utimesSync(lockPath(root), past, past);
}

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

const twoFiles: ProposedWrite[] = [
  { file: "src/a.ts", before: A, after: A2 },
  { file: "src/b.ts", before: B, after: B2 },
];

// ── 1. A commit that died after its first file ───────────────────────────────────
async function crashedCommit(): Promise<void> {
  const root = workspace("gf-recover-");
  try {
    const proposalId = prepareEditTransaction(root, twoFiles).proposalId!;
    const journal = crashDuringCommit(root, proposalId, [["src/a.ts", A2]]);
    assert.equal(contentOf(root, "src/a.ts"), A2, "the first file was written before the crash");
    assert.equal(contentOf(root, "src/b.ts"), B, "the second was not");

    // While the lock is young, another commit may not run: its owner may still be alive.
    const other = prepareEditTransaction(root, twoFiles).proposalId!;
    assert.match(commitEditTransaction(root, other).message, /REJECTED \[concurrent-commit\]/);
    const held = await gateCli("recover", [], root);
    assert.equal(held.code, 0, held.err);
    assert.match(held.out, /RECOVER-SKIPPED \[lock-held\]/);
    assert.equal(contentOf(root, "src/a.ts"), A2, "nothing is touched while the lock could be live");

    // Once it is provably stale, the half-written commit is rolled back from its journal.
    ageLock(root, 120);
    const recovered = await gateCli("recover", [], root);
    assert.equal(recovered.code, 0, recovered.err);
    assert.match(recovered.out, /RECOVERED removed stale commit\.lock/);
    assert.equal(contentOf(root, "src/a.ts"), A, "the written file is restored");
    assert.equal(contentOf(root, "src/b.ts"), B);
    assert.equal(existsSync(lockPath(root)), false);
    assert.deepEqual(journals(root), [], `${journal} is consumed`);
    // The proposal itself survived, so the change can simply be committed again.
    assert.equal(commitEditTransaction(root, proposalId).status, "COMMITTED");
    assert.equal(contentOf(root, "src/a.ts"), A2);
    assert.equal(contentOf(root, "src/b.ts"), B2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 2. A file changed after the crash: recovery says so and keeps the journal ─────
async function conflictingFile(): Promise<void> {
  const root = workspace("gf-recover-conflict-");
  try {
    const proposalId = prepareEditTransaction(root, twoFiles).proposalId!;
    const journal = crashDuringCommit(root, proposalId, [["src/a.ts", A2]]);
    const thirdParty = "export const a = 99;\n";
    writeFileSync(join(root, "src", "a.ts"), thirdParty);
    ageLock(root, 120);

    const stuck = await gateCli("recover", [], root);
    assert.equal(stuck.code, 1, "a transaction that needs a human fails the command");
    assert.match(stuck.err, /RECOVERABLE_FAILURE \[/);
    assert.equal(contentOf(root, "src/a.ts"), thirdParty, "a file somebody else changed is never overwritten");
    assert.deepEqual(journals(root), [journal], "the journal stays for the next attempt");
    assert.equal(existsSync(lockPath(root)), false, "the stale lock is gone either way");

    // Once the conflict is resolved by hand, the same command finishes the job.
    writeFileSync(join(root, "src", "a.ts"), A2);
    const done = await gateCli("recover", [], root);
    assert.equal(done.code, 0, done.err);
    assert.equal(contentOf(root, "src/a.ts"), A);
    assert.deepEqual(journals(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 3. A rollback that died halfway ───────────────────────────────────────────────
async function crashedRollback(): Promise<void> {
  const root = workspace("gf-rollback-crash-");
  try {
    const committed = prepareEditTransaction(root, twoFiles).proposalId!;
    assert.equal(commitEditTransaction(root, committed).status, "COMMITTED");
    const record = listCommittedTransactions(root)[0]!;

    // `graphflow rollback` restores through a normal transaction; crash it after its first write.
    const rollbackTx = prepareEditTransaction(root, [
      { file: "src/a.ts", before: A2, after: A },
      { file: "src/b.ts", before: B2, after: B },
    ]).proposalId!;
    crashDuringCommit(root, rollbackTx, [["src/a.ts", A]]);
    assert.equal(contentOf(root, "src/a.ts"), A, "one file already restored, the other not");
    assert.equal(contentOf(root, "src/b.ts"), B2);
    // The record was not marked rolled back: the rollback never completed.
    assert.equal(listCommittedTransactions(root).some((entry) => entry.rolledBack), false);

    ageLock(root, 120);
    const recovered = await gateCli("recover", [], root);
    assert.equal(recovered.code, 0, recovered.err);
    assert.equal(contentOf(root, "src/a.ts"), A2, "the half rollback is undone: both files hold the committed content again");
    assert.equal(contentOf(root, "src/b.ts"), B2);

    const rolled = await gateCli("rollback", ["--last"], root);
    assert.equal(rolled.code, 0, rolled.err);
    assert.match(rolled.out, /ROLLED_BACK/);
    assert.equal(contentOf(root, "src/a.ts"), A);
    assert.equal(contentOf(root, "src/b.ts"), B);
    assert.equal(listCommittedTransactions(root).find((entry) => entry.id === record.id)?.rolledBack, true);

    // The restoring writes are recorded as the undo of `record`, and are not an edit themselves.
    const undoRecord = listCommittedTransactions(root).find((entry) => entry.restores === record.id)!;
    assert.ok(undoRecord, "the rollback left a record naming the transaction it undid");
    const redo = await gateCli("rollback", [undoRecord.id], root);
    assert.equal(redo.code, 1);
    assert.match(redo.out, /REJECTED \[rollback-record\]/);
    assert.equal(contentOf(root, "src/a.ts"), A, "undoing the undo is refused, not silently performed");

    // Undoing again finds nothing: the rollback does not count as the next edit to undo.
    const nothing = await gateCli("rollback", ["--last"], root);
    assert.equal(nothing.code, 0);
    assert.match(nothing.out, /nothing to undo/);
    assert.equal(contentOf(root, "src/a.ts"), A);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 4. Nothing to do is not an error ──────────────────────────────────────────────
async function nothingToRecover(): Promise<void> {
  const root = workspace("gf-recover-empty-");
  try {
    const clean = await gateCli("recover", [], root);
    assert.equal(clean.code, 0, clean.err);
    assert.match(clean.out, /RECOVERED no interrupted edit transaction is pending\./);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 5. Two undos walk back two edits, as a whole each ─────────────────────────────
async function undoStack(): Promise<void> {
  const root = workspace("gf-rollback-stack-");
  try {
    const A3 = "export const a = 3;\n";
    const commit = (writes: ProposedWrite[]): void => {
      assert.equal(commitEditTransaction(root, prepareEditTransaction(root, writes).proposalId!).status, "COMMITTED");
    };
    commit([{ file: "src/a.ts", before: A, after: A2 }]);
    commit([{ file: "src/a.ts", before: A2, after: A3 }, { file: "src/b.ts", before: B, after: B2 }]);
    const [newer, older] = listCommittedTransactions(root);
    assert.ok(newer!.committedAt > older!.committedAt, "back-to-back commits are still ordered");

    const first = await gateCli("rollback", ["--last"], root);
    assert.equal(first.code, 0, first.err);
    assert.equal(contentOf(root, "src/a.ts"), A2, "the newest edit goes first");
    assert.equal(contentOf(root, "src/b.ts"), B, "every file of it");

    const second = await gateCli("rollback", ["--last"], root);
    assert.equal(second.code, 0, second.err);
    assert.equal(contentOf(root, "src/a.ts"), A, "and then the one before it");

    const third = await gateCli("rollback", ["--last"], root);
    assert.equal(third.code, 0);
    assert.match(third.out, /nothing to undo/);
    assert.equal(listCommittedTransactions(root).filter((entry) => entry.restores).length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  await crashedCommit();
  await conflictingFile();
  await crashedRollback();
  await nothingToRecover();
  await undoStack();
  console.log("PASS v5 transaction recovery: stale lock, half-written commit, conflicting file, interrupted rollback, undo stack");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
