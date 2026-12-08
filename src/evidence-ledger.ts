/**
 * GraphFlow v5 — Local evidence ledger (`src/evidence-ledger.ts`)
 *
 * One JSON line per tool call in `.graphflow/evidence-ledger.jsonl`. Since schema 2 the
 * entries are hash-chained: each one carries the hash of the previous entry, so a later
 * edit, deletion or reordering is detected by `graphflow verify-ledger`. Lines written by
 * schema 1 (no chain fields) stay readable and are reported as legacy.
 *
 * The ledger is forensic evidence for the machine owner, not a trust anchor: whoever owns
 * the machine can delete the whole file. CI is the trust anchor (ADR-003); a broken chain
 * is worth reporting, an intact one proves only internal consistency.
 *
 * Privacy contract (unchanged since v4): no prompts, source text, command text or secrets
 * are persisted — only hashes, counts, verdicts and workspace-relative paths.
 */
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  appendFileSync, closeSync, existsSync, linkSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync,
  truncateSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { describeBranchScope } from "./branch-scope.js";
import { contentSha256 } from "./edit-transaction.js";
import { ensureGraphflowDir } from "./graphflow-dir.js";
import type { PolicyDecisionKind } from "./policy-engine.js";

export const LEDGER_FILE_NAME = "evidence-ledger.jsonl";
/** `prevHash` of the first chained entry. */
export const LEDGER_GENESIS = "GENESIS";

/** A lock older than this belongs to a dead process (the critical section is a few ms). */
const LOCK_STALE_MS = 5_000;
/** How long an append waits for the lock before it gives up (the caller then reports the entry as unrecorded). */
const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 10;
const LOCK_NAME = "evidence-ledger.lock";
/** The head of the chain is all an append needs; this covers roughly 700 entries. */
const TAIL_BYTES = 256 * 1024;

/**
 * Outcome of a structured confirmation dialog (MCP Elicitation) that a human answered
 * before a protected change was written.
 */
export interface HumanConfirmation {
  via: "elicitation";
  action: "accept" | "decline" | "cancel" | "timeout";
  /** The review note as a SHA-256: the ledger stores no prose. */
  noteHash?: string;
}

export interface ToolEvidence {
  taskId?: string;
  tool: string;
  workspaceHash: string;
  artifactHash: string;
  estimatedOutputTokens: number;
  durationMs: number;
  testStatus: "PASS" | "FAIL" | "NO_TESTS" | "UNKNOWN" | "TIMEOUT";
  verifiedOutcome: "UNKNOWN" | "VERIFIED" | "FAILED";
  observedModelUsage?: { inputTokens?: number; outputTokens?: number };
  /** Workspace-relative path → content hash of each file this call wrote (edits only). */
  fileDigests?: Record<string, string>;
  /** The repository-policy verdict this call carried, when the policy spoke. */
  policyDecision?: { decision: PolicyDecisionKind; ruleId: string; policyHash: string };
  /** How a human answered the confirmation a protected change needed. */
  humanConfirmation?: HumanConfirmation;
  /** Id of the edit transaction that wrote the files (`edit:<uuid>`). */
  editTransactionId?: string;
  /** Hash of the tool definitions in effect, so evidence can be tied to the wire schema (ADR-002). */
  toolSchemaHash?: string;
  at: string;
}

export interface LedgerEntry extends ToolEvidence {
  schemaVersion: 2;
  /** 1-based position among the chained entries of this ledger. */
  seq: number;
  /** `hash` of the previous chained entry, `GENESIS` for the first one. */
  prevHash: string;
  /** sha256(prevHash + "|" + canonicalJson(entry without `hash`)). */
  hash: string;
}

export interface ToolEvidenceInput {
  taskId?: string;
  tool: string;
  output: string;
  durationMs: number;
  testStatus?: ToolEvidence["testStatus"];
  verifiedOutcome?: ToolEvidence["verifiedOutcome"];
  observedModelUsage?: ToolEvidence["observedModelUsage"];
  fileDigests?: Record<string, string>;
  policyDecision?: ToolEvidence["policyDecision"];
  humanConfirmation?: HumanConfirmation;
  editTransactionId?: string;
  toolSchemaHash?: string;
}

export interface LedgerVerification {
  /** `LEGACY`: entries exist but none is chained yet. */
  status: "OK" | "BROKEN" | "EMPTY" | "LEGACY";
  /** Parseable entries of both schemas. */
  entries: number;
  /** Chained entries that verified, up to the first problem. */
  chained: number;
  /** Schema-1 entries, written before the chain existed. */
  legacy: number;
  /** Entries that carry a policy verdict. */
  policyEntries: number;
  headSeq: number;
  headHash: string;
  /** Distinct tool-definition hashes seen; more than one means the wire schema changed mid-ledger. */
  toolSchemaHashes: string[];
  problem?: { line: number; reason: string };
}

type UnknownRecord = Record<string, unknown>;

const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with sorted object keys, so a hash never depends on property order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  const scalar = JSON.stringify(value);
  return scalar === undefined ? "null" : scalar;
}

/** Hash of one entry. `body` is the entry without its `hash` field. */
export function ledgerEntryHash(prevHash: string, body: UnknownRecord): string {
  return `sha256:${contentSha256(`${prevHash}|${canonicalJson(body)}`)}`;
}

type ParsedLine =
  | { kind: "chained"; entry: LedgerEntry }
  | { kind: "legacy" }
  | { kind: "corrupt" };

function parseLedgerLine(text: string): ParsedLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: "corrupt" };
  }
  if (!isRecord(parsed)) return { kind: "corrupt" };
  if (parsed.schemaVersion === undefined && parsed.hash === undefined) {
    return typeof parsed.tool === "string" ? { kind: "legacy" } : { kind: "corrupt" };
  }
  return parsed.schemaVersion === 2 && typeof parsed.tool === "string" && typeof parsed.seq === "number" &&
    Number.isSafeInteger(parsed.seq) && typeof parsed.prevHash === "string" && typeof parsed.hash === "string"
    ? { kind: "chained", entry: parsed as unknown as LedgerEntry }
    : { kind: "corrupt" };
}

interface LedgerLine {
  /** 1-based line number. */
  line: number;
  text: string;
}

function ledgerLines(text: string): LedgerLine[] {
  const lines: LedgerLine[] = [];
  text.split("\n").forEach((lineText, index) => {
    if (lineText.trim() !== "") lines.push({ line: index + 1, text: lineText });
  });
  return lines;
}

// ── Locking ───────────────────────────────────────────────────────────────────────

/** Synchronous wait: `appendToolEvidence` is called from synchronous tool handlers. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function ledgerPath(rootDir: string): string {
  return join(ensureGraphflowDir(rootDir), LEDGER_FILE_NAME);
}

/** What a waiter sees of the lock: its token and its age, or nothing while the path cannot be read. */
function readLock(lockPath: string): { contents: string; mtimeMs: number } | undefined {
  try {
    // Token first, age last: a lock replaced between the two reads then looks fresh, never stale.
    const contents = readFileSync(lockPath, "utf8").trim();
    return { contents, mtimeMs: statSync(lockPath).mtimeMs };
  } catch {
    return undefined;
  }
}

/**
 * Remove the abandoned lock a waiter read as `expected`. `rename` is atomic: of the waiters
 * that found the same abandoned lock exactly one moves the file, and the others find
 * nothing to move and try the next open. What was moved is read back: a lock that was
 * released and taken again in between belongs to a live holder and is linked back.
 */
function takeOverLock(lockPath: string, expected: { contents: string; mtimeMs: number }): void {
  const movedPath = `${lockPath}.${process.pid}.moved`;
  try {
    renameSync(lockPath, movedPath);
  } catch (error) {
    // Not there any more: released, or another waiter took it over. Anything else is retried by the caller.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") sleepSync(LOCK_POLL_MS);
    return;
  }
  const moved = readLock(movedPath);
  if (moved?.contents === expected.contents && moved.mtimeMs === expected.mtimeMs) {
    rmSync(movedPath, { force: true, maxRetries: 5, retryDelay: 20 });
    return;
  }
  if (moved !== undefined) {
    try {
      linkSync(movedPath, lockPath);
    } catch (error) {
      // `EEXIST` means a waiter took the free path; the holder that was displaced is told
      // by `stillHeld` before it writes. A file system without hard links gets the rename.
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        try {
          renameSync(movedPath, lockPath);
        } catch {
          /* the path was taken meanwhile */
        }
      }
    }
  }
  rmSync(movedPath, { force: true, maxRetries: 5, retryDelay: 20 });
}

/**
 * Run `critical` as the only writer. Two processes appending at once would both chain to
 * the same head, so the chain is serialized with a lock file; `critical` receives
 * `stillHeld` to consult before the step it cannot take back.
 *
 * Handover is removal and re-creation, two steps. A waiter that finds nothing at the path,
 * or a file it cannot open, tries again and removes nothing: by the time it acted, the
 * path could hold another waiter's new lock (two writers then chained to one head, one
 * run in four with three writers). A lock is taken over only when it is older than
 * `LOCK_STALE_MS`.
 */
function withLedgerLock<T>(rootDir: string, critical: (stillHeld: () => boolean) => T): T {
  const lockPath = join(ensureGraphflowDir(rootDir), LOCK_NAME);
  const token = `${process.pid}:${randomBytes(6).toString("hex")}`;
  const stillHeld = (): boolean => {
    try {
      return readFileSync(lockPath, "utf8").trim() === token;
    } catch {
      return false;
    }
  };
  const deadline = Date.now() + LOCK_WAIT_MS;
  let blocked = 0;
  for (;;) {
    let fd: number;
    try {
      fd = openSync(lockPath, "wx");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // `EPERM` and `EBUSY` are a lock that is there for the moment: on Windows a lock being
      // released stays unopenable until its last handle is gone, and a scanner may hold one.
      if (code !== "EEXIST" && code !== "EPERM" && code !== "EBUSY") throw error;
      const held = readLock(lockPath);
      if (Date.now() >= deadline) throw new Error(`evidence ledger lock is held by another process: ${lockPath}`);
      if (held === undefined) {
        // Released just now, or not openable yet. Only the next open can tell the two apart.
        blocked += 1;
        if (blocked > 1) sleepSync(LOCK_POLL_MS);
        continue;
      }
      blocked = 0;
      if (Date.now() - held.mtimeMs > LOCK_STALE_MS) {
        takeOverLock(lockPath, held);
        continue;
      }
      sleepSync(LOCK_POLL_MS);
      continue;
    }
    try {
      try {
        writeSync(fd, `${token}\n`);
      } catch {
        /* the token only guards the release */
      }
      return critical(stillHeld);
    } finally {
      closeSync(fd);
      try {
        if (stillHeld()) rmSync(lockPath, { force: true, maxRetries: 5, retryDelay: 20 });
      } catch {
        /* already replaced by another process */
      }
    }
  }
}

// ── Appending ─────────────────────────────────────────────────────────────────────

/** Last `TAIL_BYTES` of the ledger, split into lines. */
function readTail(path: string): { lines: string[]; endsWithNewline: boolean; size: number } | undefined {
  const size = statSync(path).size;
  if (size === 0) return undefined;
  const length = Math.min(size, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, "r");
  try {
    readSync(fd, buffer, 0, length, size - length);
  } finally {
    closeSync(fd);
  }
  const text = buffer.toString("utf8");
  return { lines: text.split("\n").filter((line) => line.trim() !== ""), endsWithNewline: text.endsWith("\n"), size };
}

interface ChainHead {
  seq: number;
  hash: string;
}

/**
 * Head of the chain as it is on disk, and whether the next entry needs a newline first.
 * A torn tail (a crash in the middle of an append) is removed: that entry was never
 * acknowledged to a caller. Legacy lines are skipped; verification reports them.
 */
function prepareLedgerTail(path: string): { head: ChainHead | undefined; needsNewline: boolean } {
  if (!existsSync(path)) return { head: undefined, needsNewline: false };
  if (!statSync(path).isFile()) throw new Error(`${path} is not a regular file`);
  const tail = readTail(path);
  if (!tail) return { head: undefined, needsNewline: false };
  let lines = tail.lines;
  let needsNewline = !tail.endsWithNewline;
  const last = lines[lines.length - 1];
  if (last !== undefined && needsNewline && parseLedgerLine(last).kind === "corrupt") {
    truncateSync(path, tail.size - Buffer.byteLength(last, "utf8"));
    lines = lines.slice(0, -1);
    needsNewline = false;
  }
  const headOf = (candidates: string[]): ChainHead | undefined => {
    for (let index = candidates.length - 1; index >= 0; index -= 1) {
      const parsed = parseLedgerLine(candidates[index] ?? "");
      if (parsed.kind === "chained") return { seq: parsed.entry.seq, hash: parsed.entry.hash };
    }
    return undefined;
  };
  const head = headOf(lines);
  if (head || tail.size <= TAIL_BYTES) return { head, needsNewline };
  // The tail holds no chained entry: only legacy or corrupt lines were written recently.
  return { head: headOf(ledgerLines(readFileSync(path, "utf8")).map((line) => line.text)), needsNewline };
}

/**
 * Append one entry and return it. Throws when the entry could not be written (another
 * writer holds the lock, the ledger is not a regular file, the disk is full): callers must
 * then report the call as unrecorded instead of staying silent about it.
 */
/**
 * How long a workspace's identity is reused before git is asked again. Asking costs about
 * 35 ms (a process on Windows), the append itself under 1 ms, and between two calls of a
 * session the answer is the same. The revision only feeds `workspaceHash`; an entry's own
 * `at` is always exact.
 */
const IDENTITY_TTL_MS = 1_000;
const identityCache = new Map<string, { at: number; label: string }>();

/** What the evidence of a call is attributed to: the workspace, its branch, its revision and its package. */
function workspaceIdentity(rootDir: string): string {
  const cached = identityCache.get(rootDir);
  const now = Date.now();
  if (cached && now - cached.at < IDENTITY_TTL_MS) return cached.label;
  const packagePath = join(rootDir, "package.json");
  const packageHash = existsSync(packagePath) ? contentSha256(readFileSync(packagePath, "utf8")) : "none";
  let revision = "no-git";
  try { revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: rootDir, encoding: "utf8", timeout: 1000, stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { /* workspace without git */ }
  const label = `${rootDir}|${describeBranchScope(rootDir)}|${revision}|${packageHash}`;
  if (identityCache.size >= 64) identityCache.delete(identityCache.keys().next().value!);
  identityCache.set(rootDir, { at: now, label });
  return label;
}

/** Forgets the workspace identities read so far; the next append asks git again. */
export function resetLedgerIdentityCache(): void {
  identityCache.clear();
}

export function appendToolEvidence(rootDir: string, input: ToolEvidenceInput): LedgerEntry {
  const receipt: ToolEvidence = {
    ...(input.taskId ? { taskId: input.taskId.slice(0, 80) } : {}),
    tool: input.tool,
    workspaceHash: contentSha256(workspaceIdentity(rootDir)),
    artifactHash: contentSha256(input.output),
    estimatedOutputTokens: Math.ceil(input.output.length / 4),
    durationMs: input.durationMs,
    testStatus: input.testStatus ?? "UNKNOWN",
    verifiedOutcome: input.verifiedOutcome ?? "UNKNOWN",
    ...(input.observedModelUsage ? { observedModelUsage: input.observedModelUsage } : {}),
    ...(input.fileDigests && Object.keys(input.fileDigests).length > 0 ? { fileDigests: input.fileDigests } : {}),
    ...(input.policyDecision ? { policyDecision: input.policyDecision } : {}),
    ...(input.humanConfirmation ? { humanConfirmation: input.humanConfirmation } : {}),
    ...(input.editTransactionId ? { editTransactionId: input.editTransactionId } : {}),
    ...(input.toolSchemaHash ? { toolSchemaHash: input.toolSchemaHash } : {}),
    at: new Date().toISOString(),
  };
  return withLedgerLock(rootDir, (stillHeld) => {
    const path = ledgerPath(rootDir);
    const { head, needsNewline } = prepareLedgerTail(path);
    const body: Omit<LedgerEntry, "hash"> = {
      ...receipt, schemaVersion: 2, seq: (head?.seq ?? 0) + 1, prevHash: head?.hash ?? LEDGER_GENESIS,
    };
    const entry: LedgerEntry = { ...body, hash: ledgerEntryHash(body.prevHash, { ...body }) };
    // The step that cannot be taken back is taken only while the lock is still this process's.
    if (!stillHeld()) throw new Error("evidence ledger lock was taken over before the entry was written");
    appendFileSync(path, `${needsNewline ? "\n" : ""}${canonicalJson(entry)}\n`, "utf8");
    return entry;
  });
}

// ── Verification ──────────────────────────────────────────────────────────────────

/**
 * Recompute the whole chain. Every anomaly fails: a modified, missing, reordered or
 * unparsable line breaks the chain at the first place it shows. `options.raw` verifies a
 * given text instead of the ledger on disk.
 */
export function verifyEvidenceLedger(rootDir: string, options: { raw?: string } = {}): LedgerVerification {
  const path = join(rootDir, ".graphflow", LEDGER_FILE_NAME);
  const text = options.raw ?? (existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : "");
  const result: LedgerVerification = {
    status: "EMPTY", entries: 0, chained: 0, legacy: 0, policyEntries: 0, headSeq: 0, headHash: "", toolSchemaHashes: [],
  };
  const broken = (line: number, reason: string): LedgerVerification => ({ ...result, status: "BROKEN", problem: { line, reason } });
  const schemaHashes = new Set<string>();
  const lines = text.split("\n");
  let previousHash = LEDGER_GENESIS;
  let previousSeq = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index] ?? "";
    if (rawLine.trim() === "") continue;
    const lineNumber = index + 1;
    const parsed = parseLedgerLine(rawLine);
    if (parsed.kind === "corrupt") {
      const torn = lineNumber === lines.length && !text.endsWith("\n");
      return broken(lineNumber, torn
        ? "torn tail: an append was interrupted here (the next append removes it)"
        : "not a valid ledger entry");
    }
    result.entries += 1;
    if (parsed.kind === "legacy") {
      result.legacy += 1;
      continue;
    }
    const { entry } = parsed;
    if (entry.prevHash !== previousHash) {
      return broken(lineNumber, `does not chain: prevHash ${entry.prevHash}, but the previous chained entry is ${previousHash}`);
    }
    if (entry.seq !== previousSeq + 1) return broken(lineNumber, `seq ${entry.seq} follows seq ${previousSeq}`);
    const { hash, ...body } = entry;
    if (ledgerEntryHash(entry.prevHash, { ...body }) !== hash) {
      return broken(lineNumber, "hash mismatch: the entry changed after it was written");
    }
    previousHash = hash;
    previousSeq = entry.seq;
    result.chained += 1;
    if (entry.policyDecision) result.policyEntries += 1;
    if (typeof entry.toolSchemaHash === "string") schemaHashes.add(entry.toolSchemaHash);
  }
  result.headSeq = previousSeq;
  result.headHash = previousSeq === 0 ? "" : previousHash;
  result.toolSchemaHashes = [...schemaHashes].sort();
  result.status = result.chained > 0 ? "OK" : result.entries > 0 ? "LEGACY" : "EMPTY";
  return result;
}
