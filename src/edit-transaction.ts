/** Local, recoverable application-level edit transaction. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureGraphflowDir } from "./graphflow-dir.js";
import type { PolicyDecision } from "./policy-engine.js";

export const contentSha256 = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex");

export interface ProposedWrite {
  file: string;
  before: string;
  after: string;
}

interface Proposal {
  id: string;
  createdAt: number;
  writes: ProposedWrite[];
  /** Policy verdict made when the proposal was prepared; the commit re-checks it (v5). */
  policy?: PolicyDecision;
  /**
   * The committed transaction these writes undo. Such a record is the bookkeeping of a
   * rollback, not an edit of its own: `rollback --last` skips it, so undoing twice walks
   * back two edits instead of undoing the undo.
   */
  restores?: string;
}

/** A committed transaction, kept so `graphflow rollback` can restore what it wrote. */
export interface CommittedTransaction extends Proposal {
  committedAt: number;
  rolledBack?: boolean;
  rolledBackAt?: number;
}

export interface TransactionOutcome {
  status: "PREPARED" | "COMMITTED" | "STALE_BASELINE" | "RECOVERABLE_FAILURE" | "REJECTED";
  proposalId?: string;
  recoveryId?: string;
  changedFiles: string[];
  baseHashes?: Record<string, string>;
  diff?: string;
  message: string;
}

const TTL_MS = 30 * 60_000;

function safeTarget(rootDir: string, file: string): string | undefined {
  if (!file || isAbsolute(file)) return undefined;
  const root = realpathSync(rootDir);
  const target = resolve(root, file);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !existsSync(target)) return undefined;
  const realTarget = realpathSync(target);
  const realRel = relative(root, realTarget);
  if (!realRel || realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return undefined;
  return target;
}

function transactionDir(rootDir: string): string {
  return join(ensureGraphflowDir(rootDir), "edit-transactions");
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), "utf8");
  renameSync(tmp, path);
}

function proposalPath(rootDir: string, id: string): string {
  if (!/^edit:[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid proposal ID");
  return join(transactionDir(rootDir), `${id.slice(5)}.proposal.json`);
}

function journalPath(rootDir: string, id: string): string {
  return join(transactionDir(rootDir), `${id.slice(5)}.journal.json`);
}

function committedPath(rootDir: string, id: string): string {
  return join(transactionDir(rootDir), `${id.slice(5)}.committed.json`);
}

export interface EditProposalSummary {
  id: string;
  createdAt: number;
  files: string[];
  policy?: PolicyDecision;
}

/** Prepared, not yet committed proposal — lets the commit re-check its policy verdict. */
export function readEditProposal(rootDir: string, id: string): EditProposalSummary | undefined {
  if (!/^edit:[a-f0-9-]{36}$/.test(id)) return undefined;
  const path = proposalPath(rootDir, id);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Proposal>;
    if (!Array.isArray(parsed.writes)) return undefined;
    return {
      id: typeof parsed.id === "string" ? parsed.id : id,
      createdAt: typeof parsed.createdAt === "number" ? parsed.createdAt : 0,
      files: parsed.writes.map((write) => write?.file).filter((file): file is string => typeof file === "string"),
      ...(parsed.policy ? { policy: parsed.policy } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * The writes a prepared proposal will make, for a check that has to see them before the
 * commit does (the architecture invariants). `undefined` when there is no such proposal.
 */
export function readEditProposalWrites(rootDir: string, id: string): ProposedWrite[] | undefined {
  if (!/^edit:[a-f0-9-]{36}$/.test(id)) return undefined;
  const path = proposalPath(rootDir, id);
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<Proposal>;
    return Array.isArray(parsed.writes) && parsed.writes.length > 0 ? parsed.writes : undefined;
  } catch {
    return undefined;
  }
}

function currentHash(rootDir: string, file: string): string | undefined {
  const path = safeTarget(rootDir, file);
  return path ? contentSha256(readFileSync(path, "utf8")) : undefined;
}

/**
 * Drop a prepared proposal nobody committed, because a human declined it. Nothing was ever
 * written for it, so there is nothing to undo; it only must not stay committable.
 */
export function discardEditProposal(rootDir: string, id: string): boolean {
  if (!/^edit:[a-f0-9-]{36}$/.test(id)) return false;
  const path = proposalPath(rootDir, id);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/** Recover interrupted commits only when the file still equals our proposed bytes. */
export function recoverEditTransactions(rootDir: string, ownsLock = false): string[] {
  const dir = transactionDir(rootDir);
  if (!existsSync(dir)) return [];
  if (!ownsLock && existsSync(join(dir, "commit.lock"))) return [];
  const unresolved: string[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".journal.json"))) {
    const path = join(dir, name);
    let journal: Proposal;
    try { journal = JSON.parse(readFileSync(path, "utf8")) as Proposal; }
    catch { unresolved.push(name); continue; }
    if (!Array.isArray(journal.writes) || !journal.writes.every((w) => safeTarget(rootDir, w.file))) {
      unresolved.push(journal.id ?? name);
      continue;
    }
    let safe = true;
    for (const write of journal.writes) {
      const hash = currentHash(rootDir, write.file);
      if (hash !== contentSha256(write.before) && hash !== contentSha256(write.after)) safe = false;
    }
    if (!safe) {
      unresolved.push(journal.id);
      continue;
    }
    let restored = true;
    for (const write of journal.writes) {
      if (currentHash(rootDir, write.file) === contentSha256(write.after)) {
        try { writeFileSync(safeTarget(rootDir, write.file)!, write.before, "utf8"); }
        catch { restored = false; }
      }
    }
    if (restored) rmSync(path);
    else unresolved.push(journal.id);
  }
  return unresolved;
}

export function prepareEditTransaction(
  rootDir: string,
  writes: ProposedWrite[],
  policy?: PolicyDecision,
  restores?: string,
): TransactionOutcome {
  if (writes.length === 0 || new Set(writes.map((w) => w.file)).size !== writes.length ||
      writes.some((w) => !safeTarget(rootDir, w.file))) {
    return { status: "REJECTED", changedFiles: [], message: "REJECTED [unsafe-write-set] files must be unique existing workspace files." };
  }
  const id = `edit:${randomUUID()}`;
  const proposal: Proposal = { id, createdAt: Date.now(), writes,
    ...(policy ? { policy } : {}), ...(restores ? { restores } : {}) };
  const baseHashes = Object.fromEntries(writes.map((w) => [w.file, contentSha256(w.before)]));
  const diff = writes.map((write) => {
    const before = write.before.split(/\r?\n/);
    const after = write.after.split(/\r?\n/);
    let first = 0;
    while (first < before.length && first < after.length && before[first] === after[first]) first++;
    let tail = 0;
    while (tail < before.length - first && tail < after.length - first &&
      before[before.length - tail - 1] === after[after.length - tail - 1]) tail++;
    const removed = before.slice(first, before.length - tail);
    const added = after.slice(first, after.length - tail);
    const show = (lines: string[], mark: string) => lines.slice(0, 40).map((line) => `${mark}${line}`).concat(lines.length > 40 ? [`${mark}... ${lines.length - 40} more line(s)`] : []);
    return [`--- ${write.file}`, `+++ ${write.file}`, `@@ L${first + 1} @@`, ...show(removed, "-"), ...show(added, "+")].join("\n");
  }).join("\n");
  writeJsonAtomic(proposalPath(rootDir, id), proposal);
  return { status: "PREPARED", proposalId: id, changedFiles: writes.map((w) => w.file), baseHashes, diff,
    message: `PREPARED [${id}] ${writes.length} file(s); commit with proposalId before expiry.` };
}

export function commitEditTransaction(rootDir: string, id: string, hooks?: { beforeWrite?: (file: string, index: number) => void }): TransactionOutcome {
  const path = proposalPath(rootDir, id);
  if (!existsSync(path)) return { status: "REJECTED", changedFiles: [], message: `REJECTED [proposal-not-found] ${id}` };
  const proposal = JSON.parse(readFileSync(path, "utf8")) as Proposal;
  if (!Array.isArray(proposal.writes) || proposal.writes.length === 0 ||
      new Set(proposal.writes.map((w) => w.file)).size !== proposal.writes.length ||
      proposal.writes.some((w) => !safeTarget(rootDir, w.file))) {
    return { status: "REJECTED", changedFiles: [], message: `REJECTED [unsafe-proposal] ${id}` };
  }
  if (Date.now() - proposal.createdAt > TTL_MS) {
    rmSync(path);
    return { status: "REJECTED", changedFiles: [], message: `REJECTED [proposal-expired] ${id}` };
  }
  const lock = join(transactionDir(rootDir), "commit.lock");
  try { mkdirSync(lock); } catch {
    try {
      if (Date.now() - statSync(lock).mtimeMs > 60_000) {
        rmSync(lock, { recursive: true, force: true });
        mkdirSync(lock);
      } else return { status: "REJECTED", changedFiles: [], message: "REJECTED [concurrent-commit] another edit is committing." };
    } catch { return { status: "REJECTED", changedFiles: [], message: "REJECTED [concurrent-commit] another edit is committing." }; }
  }
  try {
    const unresolved = recoverEditTransactions(rootDir, true);
    if (unresolved.length > 0) return { status: "RECOVERABLE_FAILURE", recoveryId: unresolved[0]!, changedFiles: [], message: `RECOVERABLE_FAILURE [${unresolved.join(", ")}] manual recovery needed.` };
    const stale = proposal.writes.filter((w) => currentHash(rootDir, w.file) !== contentSha256(w.before));
    if (stale.length > 0) return { status: "STALE_BASELINE", changedFiles: [], message: `STALE_BASELINE [${stale.map((w) => w.file).join(", ")}] proposal did not overwrite changed files.` };
    const journal = journalPath(rootDir, id);
    writeJsonAtomic(journal, proposal);
    try {
      for (const [index, write] of proposal.writes.entries()) {
        if (currentHash(rootDir, write.file) !== contentSha256(write.before)) throw new Error(`STALE_BASELINE ${write.file}`);
        hooks?.beforeWrite?.(write.file, index);
        writeFileSync(safeTarget(rootDir, write.file)!, write.after, "utf8");
      }
      // Keep the snapshot `graphflow rollback` needs. The journal is only for crash
      // recovery and must still disappear so `recoverEditTransactions` ignores it.
      // Two commits can land in the same millisecond; `rollback --last` must still order them.
      writeJsonAtomic(committedPath(rootDir, id), { ...proposal,
        committedAt: Math.max(Date.now(), ...listCommittedTransactions(rootDir).map((record) => record.committedAt + 1)) });
      rmSync(journal);
      rmSync(path);
      pruneCommittedTransactions(rootDir);
      return { status: "COMMITTED", changedFiles: proposal.writes.map((w) => w.file), message: `COMMITTED [${id}] ${proposal.writes.length} file(s).` };
    } catch (error) {
      const pending = recoverEditTransactions(rootDir, true);
      return { status: "RECOVERABLE_FAILURE", recoveryId: id, changedFiles: [],
        message: `RECOVERABLE_FAILURE [${id}] ${String(error)}${pending.length ? "; recovery journal retained" : "; rolled back"}` };
    }
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

export function commitDirectEditTransaction(rootDir: string, writes: ProposedWrite[], restores?: string): TransactionOutcome {
  const prepared = prepareEditTransaction(rootDir, writes, undefined, restores);
  return prepared.proposalId ? commitEditTransaction(rootDir, prepared.proposalId) : prepared;
}

/** Committed snapshots kept for rollback; the oldest beyond this are pruned after each commit. */
export const MAX_COMMITTED_RECORDS = 50;

export function listCommittedTransactions(rootDir: string): CommittedTransaction[] {
  const dir = transactionDir(rootDir);
  if (!existsSync(dir)) return [];
  const records: CommittedTransaction[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".committed.json"))) {
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<CommittedTransaction>;
    if (typeof parsed.id === "string" && Array.isArray(parsed.writes)) {
      const { restores, committedAt, ...rest } = parsed;
      records.push({ ...rest, committedAt: typeof committedAt === "number" ? committedAt : 0,
        ...(typeof restores === "string" && restores ? { restores } : {}) } as CommittedTransaction);
    }
  } catch { /* a corrupt snapshot must never block listing or committing */ }
  }
  return records.sort((a, b) => b.committedAt - a.committedAt);
}

/** Edits that `graphflow rollback --last` may still undo, newest first. */
export function undoableTransactions(rootDir: string): CommittedTransaction[] {
  return listCommittedTransactions(rootDir).filter((record) => !record.rolledBack && !record.restores);
}

function pruneCommittedTransactions(rootDir: string): void {
  for (const record of listCommittedTransactions(rootDir).slice(MAX_COMMITTED_RECORDS)) {
    rmSync(committedPath(rootDir, record.id), { force: true });
  }
}

/**
 * Undo a committed transaction while every file it wrote still holds the bytes it
 * wrote. The restoring writes go through a normal transaction, so locking and crash
 * recovery apply to the rollback itself. Files changed since need `force`.
 */
export function rollbackEditTransaction(rootDir: string, id: string, options: { force?: boolean } = {}): TransactionOutcome {
  const record = listCommittedTransactions(rootDir).find((entry) => entry.id === id);
  if (record?.restores) {
    return { status: "REJECTED", changedFiles: [], message: `REJECTED [rollback-record] ${id} only undid ${record.restores}; it holds no edit to roll back. Apply that change again to redo it.` };
  }
  if (!record || record.rolledBack) {
    return { status: "REJECTED", changedFiles: [], message: `REJECTED [transaction-not-found] ${id} is not a committed transaction that can be rolled back.` };
  }
  const writes: ProposedWrite[] = [];
  const stale: string[] = [];
  for (const write of record.writes) {
    const target = safeTarget(rootDir, write.file);
    const current = target ? readFileSync(target, "utf8") : undefined;
    if (current === undefined || current !== write.after) stale.push(write.file);
    if (current !== undefined && current !== write.before) writes.push({ file: write.file, before: current, after: write.before });
  }
  if (stale.length > 0 && options.force !== true) {
    return { status: "STALE_BASELINE", changedFiles: [], message: `STALE_BASELINE [${stale.join(", ")}] changed after the transaction; re-run with --force to overwrite.` };
  }
  const done = (changedFiles: string[], message: string): TransactionOutcome => {
    if (changedFiles.length > 0) writeJsonAtomic(committedPath(rootDir, id), { ...record, rolledBack: true, rolledBackAt: Date.now() });
    return { status: "COMMITTED", changedFiles, message };
  };
  if (writes.length === 0) return done([], `ROLLED_BACK [${id}] nothing to restore.`);
  const tx = commitDirectEditTransaction(rootDir, writes, id);
  return tx.status === "COMMITTED"
    ? done(tx.changedFiles, `ROLLED_BACK [${id}] restored ${tx.changedFiles.length} file(s) to their pre-transaction content.`)
    : tx;
}
