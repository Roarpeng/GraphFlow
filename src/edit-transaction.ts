/** Local, recoverable application-level edit transaction. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ensureGraphflowDir } from "./graphflow-dir.js";
import { readFilesParallel, writeFilesParallel } from "./parallel-engine.js";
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

function safeTargetWithRoot(realRoot: string, file: string): string | undefined {
  if (!file || isAbsolute(file)) return undefined;
  const target = resolve(realRoot, file);
  const rel = relative(realRoot, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) || !existsSync(target)) return undefined;
  const realTarget = realpathSync(target);
  const realRel = relative(realRoot, realTarget);
  if (!realRel || realRel === ".." || realRel.startsWith(`..${sep}`) || isAbsolute(realRel)) return undefined;
  return target;
}

function safeTarget(rootDir: string, file: string): string | undefined {
  if (!file || isAbsolute(file)) return undefined;
  return safeTargetWithRoot(realpathSync(rootDir), file);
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

function committedIndexPath(rootDir: string): string {
  return join(transactionDir(rootDir), "committed-index.json");
}

interface CommittedIndexEntry {
  id: string;
  committedAt: number;
  rolledBack?: boolean;
  restores?: string;
}

interface CommittedIndex {
  version: 1;
  lastCommittedAt: number;
  entries: CommittedIndexEntry[];
}

function rebuildCommittedIndex(dir: string): CommittedIndex {
  const entries: CommittedIndexEntry[] = [];
  let lastCommittedAt = 0;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".committed.json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as Partial<CommittedTransaction>;
      if (typeof parsed.id === "string" && Array.isArray(parsed.writes)) {
        const committedAt = typeof parsed.committedAt === "number" ? parsed.committedAt : 0;
        if (committedAt > lastCommittedAt) lastCommittedAt = committedAt;
        entries.push({
          id: parsed.id,
          committedAt,
          ...(parsed.rolledBack ? { rolledBack: true } : {}),
          ...(typeof parsed.restores === "string" && parsed.restores ? { restores: parsed.restores } : {}),
        });
      }
    } catch {
      /* ignore corrupt snapshot */
    }
  }
  entries.sort((a, b) => b.committedAt - a.committedAt);
  return { version: 1, lastCommittedAt, entries };
}

function loadCommittedIndex(dir: string): CommittedIndex {
  const idxPath = join(dir, "committed-index.json");
  let committedCount = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (name.endsWith(".committed.json")) committedCount += 1;
    }
  } catch {
    return { version: 1, lastCommittedAt: 0, entries: [] };
  }
  if (existsSync(idxPath)) {
    try {
      const parsed = JSON.parse(readFileSync(idxPath, "utf8")) as Partial<CommittedIndex>;
      if (
        parsed?.version === 1 &&
        typeof parsed.lastCommittedAt === "number" &&
        Array.isArray(parsed.entries) &&
        parsed.entries.length === committedCount
      ) {
        return { version: 1, lastCommittedAt: parsed.lastCommittedAt, entries: parsed.entries };
      }
    } catch {
      /* fall through to rebuild */
    }
  }
  const rebuilt = rebuildCommittedIndex(dir);
  try {
    writeJsonAtomic(idxPath, rebuilt);
  } catch {
    /* non-fatal */
  }
  return rebuilt;
}

function markIndexRolledBack(rootDir: string, id: string): void {
  const dir = transactionDir(rootDir);
  if (!existsSync(dir)) return;
  const idx = loadCommittedIndex(dir);
  let changed = false;
  for (const entry of idx.entries) {
    if (entry.id === id) {
      entry.rolledBack = true;
      changed = true;
      break;
    }
  }
  if (changed) {
    try {
      writeJsonAtomic(committedIndexPath(rootDir), idx);
    } catch {
      /* non-fatal */
    }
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

function commitProposalCore(
  rootDir: string,
  proposal: Proposal,
  proposalFileToDelete?: string,
  hooks?: { beforeWrite?: (file: string, index: number) => void }
): TransactionOutcome {
  const id = proposal.id;
  if (!Array.isArray(proposal.writes) || proposal.writes.length === 0) {
    return { status: "REJECTED", changedFiles: [], message: `REJECTED [unsafe-proposal] ${id}` };
  }
  const realRoot = realpathSync(rootDir);
  const seenFiles = new Set<string>();
  const resolvedTargets = new Map<string, string>();
  for (const w of proposal.writes) {
    if (seenFiles.has(w.file)) {
      return { status: "REJECTED", changedFiles: [], message: `REJECTED [unsafe-proposal] ${id}` };
    }
    const target = safeTargetWithRoot(realRoot, w.file);
    if (!target) {
      return { status: "REJECTED", changedFiles: [], message: `REJECTED [unsafe-proposal] ${id}` };
    }
    seenFiles.add(w.file);
    resolvedTargets.set(w.file, target);
  }
  const txDir = transactionDir(rootDir);
  mkdirSync(txDir, { recursive: true });
  const lock = join(txDir, "commit.lock");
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
    const beforeHashes = new Map<string, string>();
    const stale: string[] = [];
    for (const w of proposal.writes) {
      const target = resolvedTargets.get(w.file)!;
      const expected = contentSha256(w.before);
      beforeHashes.set(w.file, expected);
      const diskHash = contentSha256(readFileSync(target, "utf8"));
      if (diskHash !== expected) stale.push(w.file);
    }
    if (stale.length > 0) return { status: "STALE_BASELINE", changedFiles: [], message: `STALE_BASELINE [${stale.map((f) => f).join(", ")}] proposal did not overwrite changed files.` };
    const journal = journalPath(rootDir, id);
    writeJsonAtomic(journal, proposal);
    try {
      for (const [index, write] of proposal.writes.entries()) {
        const target = resolvedTargets.get(write.file)!;
        if (hooks?.beforeWrite) {
          if (contentSha256(readFileSync(target, "utf8")) !== beforeHashes.get(write.file)) {
            throw new Error(`STALE_BASELINE ${write.file}`);
          }
          hooks.beforeWrite(write.file, index);
        }
        writeFileSync(target, write.after, "utf8");
      }
      // O(1) monotonic timestamp & retention pruning via lightweight committed-index.json
      const idx = loadCommittedIndex(txDir);
      const committedAt = Math.max(Date.now(), idx.lastCommittedAt + 1);
      writeJsonAtomic(committedPath(rootDir, id), { ...proposal, committedAt });
      idx.lastCommittedAt = committedAt;
      idx.entries.unshift({
        id,
        committedAt,
        ...(proposal.restores ? { restores: proposal.restores } : {}),
      });
      while (idx.entries.length > MAX_COMMITTED_RECORDS) {
        const removed = idx.entries.pop();
        if (removed) rmSync(committedPath(rootDir, removed.id), { force: true });
      }
      writeJsonAtomic(join(txDir, "committed-index.json"), idx);
      rmSync(journal);
      if (proposalFileToDelete) rmSync(proposalFileToDelete, { force: true });
      return { status: "COMMITTED", changedFiles: proposal.writes.map((w) => w.file), message: `COMMITTED [${id}] ${proposal.writes.length} file(s).` };
    } catch (error) {
      const pending = recoverEditTransactions(rootDir, true);
      return { status: "RECOVERABLE_FAILURE", recoveryId: id, changedFiles: [],
        message: `RECOVERABLE_FAILURE [${id}] ${String(error)}${pending.length ? "; recovery journal retained" : "; rolled back"}` };
    }
  } finally { rmSync(lock, { recursive: true, force: true }); }
}

export function commitEditTransaction(rootDir: string, id: string, hooks?: { beforeWrite?: (file: string, index: number) => void }): TransactionOutcome {
  const path = proposalPath(rootDir, id);
  if (!existsSync(path)) return { status: "REJECTED", changedFiles: [], message: `REJECTED [proposal-not-found] ${id}` };
  const proposal = JSON.parse(readFileSync(path, "utf8")) as Proposal;
  if (Date.now() - proposal.createdAt > TTL_MS) {
    rmSync(path);
    return { status: "REJECTED", changedFiles: [], message: `REJECTED [proposal-expired] ${id}` };
  }
  return commitProposalCore(rootDir, proposal, path, hooks);
}

export function commitDirectEditTransaction(rootDir: string, writes: ProposedWrite[], restores?: string): TransactionOutcome {
  if (writes.length === 0) {
    return { status: "REJECTED", changedFiles: [], message: "REJECTED [unsafe-write-set] files must be unique existing workspace files." };
  }
  const proposal: Proposal = {
    id: `edit:${randomUUID()}`,
    createdAt: Date.now(),
    writes,
    ...(restores ? { restores } : {}),
  };
  return commitProposalCore(rootDir, proposal);
}

/**
 * Async parallel variant of `commitDirectEditTransaction` for large multi-file batches.
 * Uses libuv threadpool parallel reads/writes when `writes.length >= 16` while preserving
 * identical locking, crash-recovery journal, and O(1) `committed-index.json` invariants.
 */
export async function commitDirectEditTransactionAsync(
  rootDir: string,
  writes: ProposedWrite[],
  restores?: string
): Promise<TransactionOutcome> {
  if (writes.length < 16) return commitDirectEditTransaction(rootDir, writes, restores);
  const id = `edit:${randomUUID()}`;
  const proposal: Proposal = {
    id,
    createdAt: Date.now(),
    writes,
    ...(restores ? { restores } : {}),
  };
  const realRoot = realpathSync(rootDir);
  const seenFiles = new Set<string>();
  const resolvedTargets = new Map<string, string>();
  for (const w of writes) {
    if (seenFiles.has(w.file)) {
      return { status: "REJECTED", changedFiles: [], message: `REJECTED [unsafe-proposal] ${id}` };
    }
    const target = safeTargetWithRoot(realRoot, w.file);
    if (!target) {
      return { status: "REJECTED", changedFiles: [], message: `REJECTED [unsafe-proposal] ${id}` };
    }
    seenFiles.add(w.file);
    resolvedTargets.set(w.file, target);
  }
  const txDir = transactionDir(rootDir);
  mkdirSync(txDir, { recursive: true });
  const lock = join(txDir, "commit.lock");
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
    if (unresolved.length > 0) {
      return { status: "RECOVERABLE_FAILURE", recoveryId: unresolved[0]!, changedFiles: [], message: `RECOVERABLE_FAILURE [${unresolved.join(", ")}] manual recovery needed.` };
    }
    const absPaths = writes.map((w) => resolvedTargets.get(w.file)!);
    const diskContents = await readFilesParallel(absPaths, 32);
    const stale: string[] = [];
    for (const w of writes) {
      const target = resolvedTargets.get(w.file)!;
      const disk = diskContents.get(target);
      if (disk === undefined || contentSha256(disk) !== contentSha256(w.before)) {
        stale.push(w.file);
      }
    }
    if (stale.length > 0) {
      return { status: "STALE_BASELINE", changedFiles: [], message: `STALE_BASELINE [${stale.join(", ")}] proposal did not overwrite changed files.` };
    }
    const journal = journalPath(rootDir, id);
    writeJsonAtomic(journal, proposal);
    try {
      await writeFilesParallel(
        writes.map((w) => ({ absPath: resolvedTargets.get(w.file)!, content: w.after })),
        32
      );
      const idx = loadCommittedIndex(txDir);
      const committedAt = Math.max(Date.now(), idx.lastCommittedAt + 1);
      writeJsonAtomic(committedPath(rootDir, id), { ...proposal, committedAt });
      idx.lastCommittedAt = committedAt;
      idx.entries.unshift({
        id,
        committedAt,
        ...(proposal.restores ? { restores: proposal.restores } : {}),
      });
      while (idx.entries.length > MAX_COMMITTED_RECORDS) {
        const removed = idx.entries.pop();
        if (removed) rmSync(committedPath(rootDir, removed.id), { force: true });
      }
      writeJsonAtomic(join(txDir, "committed-index.json"), idx);
      rmSync(journal);
      return { status: "COMMITTED", changedFiles: writes.map((w) => w.file), message: `COMMITTED [${id}] ${writes.length} file(s).` };
    } catch (error) {
      const pending = recoverEditTransactions(rootDir, true);
      return {
        status: "RECOVERABLE_FAILURE",
        recoveryId: id,
        changedFiles: [],
        message: `RECOVERABLE_FAILURE [${id}] ${String(error)}${pending.length ? "; recovery journal retained" : "; rolled back"}`,
      };
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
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
    if (changedFiles.length > 0) {
      writeJsonAtomic(committedPath(rootDir, id), { ...record, rolledBack: true, rolledBackAt: Date.now() });
      markIndexRolledBack(rootDir, id);
    }
    return { status: "COMMITTED", changedFiles, message };
  };
  if (writes.length === 0) return done([], `ROLLED_BACK [${id}] nothing to restore.`);
  const tx = commitDirectEditTransaction(rootDir, writes, id);
  return tx.status === "COMMITTED"
    ? done(tx.changedFiles, `ROLLED_BACK [${id}] restored ${tx.changedFiles.length} file(s) to their pre-transaction content.`)
    : tx;
}
