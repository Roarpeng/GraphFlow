/**
 * GraphFlow 4.1 — Deterministic Cross-Agent Session Bus (`src/session-bus.ts`)
 *
 * Solves cross-agent amnesia (Claude Code <-> Cursor <-> Codex <-> Gemini CLI <-> CI)
 * without polluting the host's KV-cache prefix (ADR-002):
 *
 *  1. Branch-Scoped Dual-Layer State (`.graphflow/branches/<key>/session-bus.json`):
 *     - Persisted Intent & Dead-End Layer: goal, decisions, nextAction, and normalized
 *       failure fingerprints (`deadEnds`) inherited across agents so Agent B never
 *       repeats a path Agent A already proved broken.
 *     - Deterministic Live Facts Layer (computed fresh on demand, zero hallucination):
 *       live `git status` modified files, AST symbols + `proven` blast-radius counts,
 *       affected-test coverage (PASSED / FAILED / UNRUN-OR-STALE), repository policy
 *       invariant status, and crashed edit-transaction recovery detection.
 *
 *  2. Zero-KV-Cache-Break Auto-Wakeup (`consumeSessionHandoffHint`):
 *     - Fires ONLY on the first turn of a new/switched `sessionId` (or when another
 *       agent mutated branch state since this session was last woken) and ONLY when
 *       real working signal exists. Turn 2+ is completely silent.
 *
 *  3. Multi-Worktree / Parallel Agent Coordination (`<git-common-dir>/graphflow-active-agents.json`):
 *     - Maintains TTL-pruned symbol/file leases across sibling git worktrees and
 *       parallel agent sessions, surfacing conflict warnings in `PreToolUse` before
 *       two agents overwrite or semantically collide on the same files.
 *
 *  4. Portable Privacy-Preserving Handoff Capsule (`exportHandoffCapsule` / `importHandoffCapsule`):
 *     - Zero raw source code or secrets: exports/imports structured Markdown or JSON
 *       capsules across machines, worktrees, PR descriptions, and CI agents.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { SUPPORTED_SOURCE_EXTS } from "./ast-engine.js";
import { computeBlastRadius } from "./blast-radius.js";
import {
  describeBranchScope,
  graphCachePath,
  resolveGitLocation,
} from "./branch-scope.js";
import { resolveAffectedTests } from "./dehydrator.js";
import { LEDGER_FILE_NAME } from "./evidence-ledger.js";
import { ensureGraphflowDir } from "./graphflow-dir.js";
import { evaluateWorkspaceInvariants } from "./invariants.js";
import { loadPolicy } from "./policy-engine.js";
import { getWorkspaceAstIndex } from "./slicer.js";

export const SESSION_BUS_FILE = "session-bus.json";
export const SESSION_EVENTS_FILE = "session-events.jsonl";
export const ACTIVE_AGENTS_FILE = "graphflow-active-agents.json";
export const HANDOFF_CAPSULE_SCHEMA_VERSION = 1;

const MAX_DECISIONS = 20;
const MAX_DEAD_ENDS = 20;
const MAX_RECENT_EVENTS = 30;
const MAX_WOKEN_SESSIONS = 40;
const DEFAULT_LEASE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_HANDOFF_TOKENS = 380;

export interface SessionDecision {
  id: string;
  summary: string;
  rationale?: string;
  files?: string[];
  agentId: string;
  ts: string;
}

export interface SessionDeadEnd {
  id: string;
  fingerprint: string;
  command?: string;
  summary: string;
  errorSnippet: string;
  files: string[];
  attempts: number;
  agentId: string;
  lastAgentId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  resolved: boolean;
  resolvedAt?: string;
}

export interface SessionTestRun {
  command: string;
  status: "PASS" | "FAIL" | "TIMEOUT";
  exitCode: number;
  summary: string;
  agentId: string;
  sessionId: string;
  ranAt: string;
  /** Becomes true when any workspace file is edited after a passing run. */
  staleAfterEdit?: boolean;
}

export interface TouchedFileRecord {
  lastEditedAt: string;
  agentId: string;
  sessionId: string;
  editCount: number;
  symbols?: string[];
}

export interface SessionEventRecord {
  ts: string;
  agentId: string;
  sessionId: string;
  source: "native-hook" | "mcp" | "cli";
  kind: "edit" | "exec" | "checkpoint" | "dead-end" | "import";
  summary: string;
  files: string[];
  ok: boolean;
}

export interface WokenSessionRecord {
  agentId: string;
  wokenAt: string;
  stateVersion: number;
}

export interface BranchSessionState {
  version: 1;
  branch: string;
  updatedAt: string;
  stateVersion: number;
  lastAgent?: {
    agentId: string;
    sessionId: string;
    seenAt: string;
    worktree: string;
  };
  goal?: string;
  acceptanceCriteria?: string[];
  nextAction?: string;
  decisions: SessionDecision[];
  deadEnds: SessionDeadEnd[];
  testRuns: Record<string, SessionTestRun>;
  touchedFiles: Record<string, TouchedFileRecord>;
  recentEvents: SessionEventRecord[];
  wokenSessions: Record<string, WokenSessionRecord>;
}

export interface SemanticImpactEdge {
  sourceFile: string;
  symbol: string;
  callerFile: string;
  tier: "proven" | "typed";
}

export interface ActiveAgentLease {
  agentId: string;
  sessionId: string;
  worktree: string;
  branch: string;
  files: string[];
  symbols: string[];
  /** Downstream caller files linked via proven/typed blast-radius edges. */
  impactedFiles?: string[];
  /** Detailed semantic caller edges for explainable cross-file collision warnings. */
  semanticEdges?: SemanticImpactEdge[];
  updatedAt: string;
  expiresAt: string;
}

export interface SemanticOverlapDetail {
  targetFile: string;
  peerFile: string;
  symbol: string;
  direction: "peer-modifies-callee" | "peer-modifies-caller";
}

export interface PeerAgentConflict {
  peer: ActiveAgentLease;
  overlappingFiles: string[];
  overlappingSymbols: string[];
  semanticOverlaps: SemanticOverlapDetail[];
}

export interface LiveChangedSymbol {
  file: string;
  symbol: string;
  provenCallSites: number;
  totalCallSites: number;
}

export interface LiveSessionFacts {
  branch: string;
  modifiedFiles: string[];
  changedSymbols: LiveChangedSymbol[];
  affectedTests: {
    all: string[];
    passed: string[];
    failed: string[];
    unrunOrStale: string[];
  };
  invariantViolations: Array<{ ruleId: string; file: string; line: number; message: string }>;
  pendingRecovery: boolean;
  ledgerHeadHash?: string;
  activePeers: ActiveAgentLease[];
}

export interface GraphFlowHandoffCapsule {
  schemaVersion: 1;
  exportedAt: string;
  branch: string;
  stateVersion: number;
  lastAgent?: BranchSessionState["lastAgent"];
  goal?: string;
  acceptanceCriteria?: string[];
  nextAction?: string;
  decisions: SessionDecision[];
  unresolvedDeadEnds: SessionDeadEnd[];
  testRuns: SessionTestRun[];
  facts: LiveSessionFacts;
}

// ─────────────────────────── Helpers ───────────────────────────

function shortHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

function normalizeRelFile(rootDir: string, rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.startsWith("@")) return undefined;
  const withoutFrag = trimmed.split("#")[0]!.replace(/:\d+(?:-\d+)?$/, "");
  const rel = isAbsolute(withoutFrag)
    ? relative(rootDir, withoutFrag)
    : withoutFrag;
  const norm = rel.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm || norm === "." || norm === ".." || norm.startsWith("../") || norm.includes("/../")) {
    return undefined;
  }
  return norm;
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  try {
    renameSync(tmp, filePath);
  } catch {
    // Fallback on Windows when destination is briefly locked
    writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
  }
}

export function detectAgentHint(explicit?: string): string {
  if (explicit && explicit.trim()) return explicit.trim();
  if (process.env.GRAPHFLOW_AGENT_ID?.trim()) return process.env.GRAPHFLOW_AGENT_ID.trim();
  if (process.env.CLAUDE_CODE || process.env.CLAUDE_PROJECT_DIR) return "claude-code";
  if (process.env.CURSOR_TRACE_ID || process.env.CURSOR_AGENT) return "cursor";
  if (process.env.CODEX_SANDBOX || process.env.CODEX_THREAD_ID) return "codex";
  if (process.env.GEMINI_CLI || process.env.GEMINI_SESSION_ID) return "gemini-cli";
  if (process.env.WINDSURF_SESSION) return "windsurf";
  if (process.env.TRAE_SESSION) return "trae";
  return "agent";
}

/**
 * Normalizes a failure output into a stable cross-agent fingerprint by stripping
 * ANSI escapes, timestamps, memory addresses, line numbers, and absolute paths.
 */
export function computeDeadEndFingerprint(command: string | undefined, errorText: string): string {
  const cleaned = errorText
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<ts>")
    .replace(/0x[0-9a-fA-F]+/g, "<hex>")
    .replace(/:\d+:\d+/g, ":<loc>")
    .replace(/\bline \d+\b/gi, "line <n>")
    .replace(/[A-Za-z]:\\[^\s)'"]+|\/(?:Users|home|tmp|var|working_dir)\/[^\s)'"]+/g, "<path>")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, 8)
    .join("\n")
    .toLowerCase();
  const key = `${(command ?? "").trim().toLowerCase()}|${cleaned}`;
  return shortHash(key);
}

function trimErrorSnippet(raw: string, maxLines = 5, maxChars = 420): string {
  const lines = raw
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  const errorFocused = lines.filter((l) =>
    /error|fail|exception|assert|expected|cannot|undefined|syntax|traceback|panic/i.test(l)
  );
  const picked = (errorFocused.length > 0 ? errorFocused : lines).slice(0, maxLines).join("\n");
  return picked.length > maxChars ? `${picked.slice(0, maxChars - 3)}...` : picked;
}

// ─────────────────────────── Branch-Scoped State IO ───────────────────────────

export function sessionBusFilePath(rootDir: string): string {
  return graphCachePath(rootDir, SESSION_BUS_FILE);
}

export function sessionEventsFilePath(rootDir: string): string {
  return graphCachePath(rootDir, SESSION_EVENTS_FILE);
}

function emptySessionState(rootDir: string): BranchSessionState {
  return {
    version: 1,
    branch: describeBranchScope(rootDir),
    updatedAt: new Date().toISOString(),
    stateVersion: 0,
    decisions: [],
    deadEnds: [],
    testRuns: {},
    touchedFiles: {},
    recentEvents: [],
    wokenSessions: {},
  };
}

export function loadBranchSessionState(rootDir: string): BranchSessionState {
  const filePath = sessionBusFilePath(rootDir);
  if (!existsSync(filePath)) return emptySessionState(rootDir);
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Partial<BranchSessionState>;
    return {
      version: 1,
      branch: typeof parsed.branch === "string" ? parsed.branch : describeBranchScope(rootDir),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString(),
      stateVersion: typeof parsed.stateVersion === "number" ? parsed.stateVersion : 0,
      ...(parsed.lastAgent ? { lastAgent: parsed.lastAgent } : {}),
      ...(typeof parsed.goal === "string" ? { goal: parsed.goal } : {}),
      ...(Array.isArray(parsed.acceptanceCriteria) ? { acceptanceCriteria: parsed.acceptanceCriteria } : {}),
      ...(typeof parsed.nextAction === "string" ? { nextAction: parsed.nextAction } : {}),
      decisions: Array.isArray(parsed.decisions) ? parsed.decisions : [],
      deadEnds: Array.isArray(parsed.deadEnds) ? parsed.deadEnds : [],
      testRuns: parsed.testRuns && typeof parsed.testRuns === "object" ? parsed.testRuns : {},
      touchedFiles: parsed.touchedFiles && typeof parsed.touchedFiles === "object" ? parsed.touchedFiles : {},
      recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents : [],
      wokenSessions: parsed.wokenSessions && typeof parsed.wokenSessions === "object" ? parsed.wokenSessions : {},
    };
  } catch {
    return emptySessionState(rootDir);
  }
}

export function saveBranchSessionState(rootDir: string, state: BranchSessionState): void {
  state.branch = describeBranchScope(rootDir);
  state.updatedAt = new Date().toISOString();
  // Prune wokenSessions to avoid unbounded growth
  const wokenKeys = Object.keys(state.wokenSessions);
  if (wokenKeys.length > MAX_WOKEN_SESSIONS) {
    const sorted = wokenKeys.sort(
      (a, b) =>
        Date.parse(state.wokenSessions[b]!.wokenAt) - Date.parse(state.wokenSessions[a]!.wokenAt)
    );
    const keep = new Set(sorted.slice(0, MAX_WOKEN_SESSIONS));
    for (const k of wokenKeys) {
      if (!keep.has(k)) delete state.wokenSessions[k];
    }
  }
  atomicWriteJson(sessionBusFilePath(rootDir), state);
}

function appendSessionEvent(rootDir: string, event: SessionEventRecord): void {
  const filePath = sessionEventsFilePath(rootDir);
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(event)}\n`, "utf8");
}

export function clearBranchSessionState(rootDir: string): void {
  const statePath = sessionBusFilePath(rootDir);
  const eventsPath = sessionEventsFilePath(rootDir);
  try { rmSync(statePath, { force: true }); } catch { /* ignore */ }
  try { rmSync(eventsPath, { force: true }); } catch { /* ignore */ }
}

// ─────────────────────────── Multi-Worktree Lease Coordination ───────────────────────────

export function activeAgentsFilePath(rootDir: string): string {
  const gitLoc = resolveGitLocation(rootDir);
  if (gitLoc) {
    return join(gitLoc.commonDir, ACTIVE_AGENTS_FILE);
  }
  return join(ensureGraphflowDir(rootDir), ACTIVE_AGENTS_FILE);
}

export function listActiveAgentLeases(
  rootDir: string,
  options: { includeSelfSessionId?: string; nowMs?: number } = {}
): ActiveAgentLease[] {
  const filePath = activeAgentsFilePath(rootDir);
  if (!existsSync(filePath)) return [];
  const now = options.nowMs ?? Date.now();
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as { leases?: ActiveAgentLease[] };
    const leases = Array.isArray(parsed.leases) ? parsed.leases : [];
    return leases.filter((lease) => {
      if (!lease || typeof lease.sessionId !== "string") return false;
      const exp = Date.parse(lease.expiresAt);
      if (!Number.isFinite(exp) || exp <= now) return false;
      if (options.includeSelfSessionId && lease.sessionId === options.includeSelfSessionId) {
        return true;
      }
      return true;
    });
  } catch {
    return [];
  }
}

export function touchActiveAgentLease(
  rootDir: string,
  input: {
    sessionId: string;
    agentId?: string;
    files?: string[];
    symbols?: string[];
    ttlMs?: number;
  }
): ActiveAgentLease {
  const now = Date.now();
  const ttlMs = input.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  const agentId = detectAgentHint(input.agentId);
  const worktree = resolve(rootDir);
  const branch = describeBranchScope(rootDir);
  const existing = listActiveAgentLeases(rootDir, { nowMs: now });
  const prev = existing.find((l) => l.sessionId === input.sessionId && l.worktree === worktree);

  const normFiles = (input.files ?? [])
    .map((f) => normalizeRelFile(rootDir, f))
    .filter((f): f is string => Boolean(f));
  const mergedFiles = Array.from(new Set([...(prev?.files ?? []), ...normFiles])).slice(-25);
  const mergedSymbols = Array.from(
    new Set([...(prev?.symbols ?? []), ...(input.symbols ?? [])])
  ).slice(-25);

  // Compute proven/typed cross-file blast-radius edges so sibling worktrees catch
  // semantic collisions even when two agents touch DIFFERENT files (e.g. callee vs caller).
  const semanticEdges: SemanticImpactEdge[] = [...(prev?.semanticEdges ?? [])];
  const edgeKeys = new Set(semanticEdges.map((e) => `${e.sourceFile}#${e.symbol}->${e.callerFile}`));
  try {
    const sourceFiles = normFiles.filter((f) => {
      const dot = f.lastIndexOf(".");
      return dot >= 0 && SUPPORTED_SOURCE_EXTS.has(f.slice(dot).toLowerCase());
    });
    if (sourceFiles.length > 0) {
      const index = getWorkspaceAstIndex(rootDir);
      for (const relPath of sourceFiles.slice(0, 4)) {
        const analysis = index.getFileAnalysis(relPath);
        if (!analysis) continue;
        const targetSyms =
          input.symbols && input.symbols.length > 0
            ? input.symbols.slice(0, 4)
            : analysis.ast.symbols.filter((s) => s.exported).slice(0, 4).map((s) => s.name);
        for (const symName of targetSyms) {
          const blast = computeBlastRadius(index, relPath, symName, 2);
          for (const cs of blast.callSites) {
            if (cs.resolution !== "proven" && cs.resolution !== "typed") continue;
            if (cs.file === relPath) continue;
            const k = `${relPath}#${symName}->${cs.file}`;
            if (!edgeKeys.has(k)) {
              edgeKeys.add(k);
              semanticEdges.push({
                sourceFile: relPath,
                symbol: symName,
                callerFile: cs.file,
                tier: cs.resolution,
              });
            }
          }
        }
      }
    }
  } catch {
    // Best-effort semantic edge enrichment
  }
  const boundedEdges = semanticEdges.slice(-40);
  const impactedFiles = Array.from(new Set(boundedEdges.map((e) => e.callerFile))).slice(-25);

  const updated: ActiveAgentLease = {
    agentId,
    sessionId: input.sessionId,
    worktree,
    branch,
    files: mergedFiles,
    symbols: mergedSymbols,
    ...(impactedFiles.length > 0 ? { impactedFiles } : {}),
    ...(boundedEdges.length > 0 ? { semanticEdges: boundedEdges } : {}),
    updatedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
  };

  const next = [
    ...existing.filter((l) => !(l.sessionId === input.sessionId && l.worktree === worktree)),
    updated,
  ];
  try {
    atomicWriteJson(activeAgentsFilePath(rootDir), { version: 1, leases: next });
  } catch {
    // Non-fatal if git commonDir is read-only
  }
  return updated;
}

/**
 * Detects whether another active agent session (in the same or sibling git worktree)
 * holds an active lease overlapping the candidate `files` or `symbols`.
 */
export function detectPeerAgentConflicts(
  rootDir: string,
  sessionId: string,
  files: string[],
  symbols: string[] = []
): PeerAgentConflict[] {
  const worktree = resolve(rootDir);
  const targetFiles = new Set(
    files.map((f) => normalizeRelFile(rootDir, f)).filter((f): f is string => Boolean(f))
  );
  const targetSymbols = new Set(symbols);
  if (targetFiles.size === 0 && targetSymbols.size === 0) return [];

  const peers = listActiveAgentLeases(rootDir).filter(
    (l) => l.sessionId !== sessionId || l.worktree !== worktree
  );
  // Also compute outgoing proven/typed callers of the candidate files being edited right now,
  // so we catch reverse semantic overlap (current agent edits callee while peer edits caller).
  const targetCallers = new Map<string, Array<{ callerFile: string; symbol: string }>>();
  try {
    const sourceTargets = Array.from(targetFiles).filter((f) => {
      const dot = f.lastIndexOf(".");
      return dot >= 0 && SUPPORTED_SOURCE_EXTS.has(f.slice(dot).toLowerCase());
    });
    if (sourceTargets.length > 0 && peers.length > 0) {
      const index = getWorkspaceAstIndex(rootDir);
      for (const relPath of sourceTargets.slice(0, 3)) {
        const analysis = index.getFileAnalysis(relPath);
        if (!analysis) continue;
        const syms = analysis.ast.symbols.filter((s) => s.exported).slice(0, 4);
        const list: Array<{ callerFile: string; symbol: string }> = [];
        for (const sym of syms) {
          const blast = computeBlastRadius(index, relPath, sym.name, 2);
          for (const cs of blast.callSites) {
            if ((cs.resolution === "proven" || cs.resolution === "typed") && cs.file !== relPath) {
              list.push({ callerFile: cs.file, symbol: sym.name });
            }
          }
        }
        if (list.length > 0) targetCallers.set(relPath, list);
      }
    }
  } catch {
    // Best-effort
  }

  const conflicts: PeerAgentConflict[] = [];
  for (const peer of peers) {
    const overlappingFiles = peer.files.filter((f) => targetFiles.has(f));
    const overlappingSymbols = peer.symbols.filter((s) => targetSymbols.has(s));
    const semanticOverlaps: SemanticOverlapDetail[] = [];
    const seenSem = new Set<string>();

    // Direction 1: peer modified a callee whose proven/typed caller is our targetFile
    for (const edge of peer.semanticEdges ?? []) {
      if (targetFiles.has(edge.callerFile) && !overlappingFiles.includes(edge.callerFile)) {
        const k = `1:${edge.callerFile}:${edge.sourceFile}:${edge.symbol}`;
        if (!seenSem.has(k)) {
          seenSem.add(k);
          semanticOverlaps.push({
            targetFile: edge.callerFile,
            peerFile: edge.sourceFile,
            symbol: edge.symbol,
            direction: "peer-modifies-callee",
          });
        }
      }
    }

    // Direction 2: we are editing a callee whose proven/typed caller is currently edited by peer
    const peerFileSet = new Set(peer.files);
    for (const [targetFile, callers] of targetCallers.entries()) {
      for (const c of callers) {
        if (peerFileSet.has(c.callerFile) && !overlappingFiles.includes(targetFile)) {
          const k = `2:${targetFile}:${c.callerFile}:${c.symbol}`;
          if (!seenSem.has(k)) {
            seenSem.add(k);
            semanticOverlaps.push({
              targetFile,
              peerFile: c.callerFile,
              symbol: c.symbol,
              direction: "peer-modifies-caller",
            });
          }
        }
      }
    }

    if (overlappingFiles.length > 0 || overlappingSymbols.length > 0 || semanticOverlaps.length > 0) {
      conflicts.push({ peer, overlappingFiles, overlappingSymbols, semanticOverlaps });
    }
  }
  return conflicts;
}

export function formatPeerConflictWarning(conflicts: PeerAgentConflict[]): string {
  if (conflicts.length === 0) return "";
  const lines = conflicts.map((c) => {
    const where = c.peer.branch ? `${c.peer.agentId}@${c.peer.branch}` : c.peer.agentId;
    const scopeParts: string[] = [];
    if (c.overlappingFiles.length > 0) {
      scopeParts.push(`DIRECT files=[${c.overlappingFiles.join(", ")}]`);
    }
    if (c.overlappingSymbols.length > 0) {
      scopeParts.push(`symbols=[${c.overlappingSymbols.join(", ")}]`);
    }
    if (c.semanticOverlaps.length > 0) {
      const semDesc = c.semanticOverlaps
        .slice(0, 3)
        .map((s) =>
          s.direction === "peer-modifies-callee"
            ? `${s.targetFile} calls ${s.peerFile}#${s.symbol} (edited by peer)`
            : `${s.targetFile}#${s.symbol} is called by ${s.peerFile} (edited by peer)`
        )
        .join("; ");
      scopeParts.push(`SEMANTIC BLAST-RADIUS OVERLAP: ${semDesc}`);
    }
    return `- ${where} (session=${c.peer.sessionId}, worktree=${c.peer.worktree}): ${scopeParts.join(" | ")}`;
  });
  return `[GraphFlow Multi-Agent Conflict] Another active agent has overlapping or semantically coupled edits:\n${lines.join("\n")}`;
}

// ─────────────────────────── Event Recording APIs ───────────────────────────

export function recordSessionEdit(
  rootDir: string,
  input: {
    sessionId: string;
    agentId?: string;
    source: "native-hook" | "mcp" | "cli";
    files: string[];
    symbols?: string[];
    summary?: string;
    ok?: boolean;
  }
): BranchSessionState {
  const state = loadBranchSessionState(rootDir);
  const agentId = detectAgentHint(input.agentId);
  const now = new Date().toISOString();
  const normFiles = input.files
    .map((f) => normalizeRelFile(rootDir, f))
    .filter((f): f is string => Boolean(f));

  for (const file of normFiles) {
    const prev = state.touchedFiles[file];
    const mergedSymbols = Array.from(
      new Set([...(prev?.symbols ?? []), ...(input.symbols ?? [])])
    ).slice(0, 12);
    state.touchedFiles[file] = {
      lastEditedAt: now,
      agentId,
      sessionId: input.sessionId,
      editCount: (prev?.editCount ?? 0) + 1,
      ...(mergedSymbols.length > 0 ? { symbols: mergedSymbols } : {}),
    };
  }

  // Any edit invalidates previously passing test runs so the next agent knows they are stale
  if (normFiles.length > 0) {
    for (const run of Object.values(state.testRuns)) {
      if (run.status === "PASS") {
        run.staleAfterEdit = true;
      }
    }
  }

  state.stateVersion += 1;
  state.lastAgent = {
    agentId,
    sessionId: input.sessionId,
    seenAt: now,
    worktree: resolve(rootDir),
  };

  const event: SessionEventRecord = {
    ts: now,
    agentId,
    sessionId: input.sessionId,
    source: input.source,
    kind: "edit",
    summary: input.summary ?? `edited ${normFiles.join(", ") || "workspace"}`,
    files: normFiles,
    ok: input.ok ?? true,
  };
  state.recentEvents = [...state.recentEvents.slice(-(MAX_RECENT_EVENTS - 1)), event];
  saveBranchSessionState(rootDir, state);
  appendSessionEvent(rootDir, event);
  touchActiveAgentLease(rootDir, {
    sessionId: input.sessionId,
    agentId,
    files: normFiles,
    ...(input.symbols ? { symbols: input.symbols } : {}),
  });
  return state;
}

export function recordSessionExec(
  rootDir: string,
  input: {
    sessionId: string;
    agentId?: string;
    source: "native-hook" | "mcp" | "cli";
    command: string;
    exitCode: number;
    status?: "PASS" | "FAIL" | "TIMEOUT";
    outputSummary: string;
    errorOutput?: string;
    files?: string[];
  }
): { state: BranchSessionState; deadEnd?: SessionDeadEnd } {
  const state = loadBranchSessionState(rootDir);
  const agentId = detectAgentHint(input.agentId);
  const now = new Date().toISOString();
  const status: "PASS" | "FAIL" | "TIMEOUT" =
    input.status ?? (input.exitCode === 0 ? "PASS" : input.exitCode === 124 ? "TIMEOUT" : "FAIL");

  const cmdKey = input.command.trim();
  state.testRuns[cmdKey] = {
    command: cmdKey,
    status,
    exitCode: input.exitCode,
    summary: input.outputSummary.slice(0, 240),
    agentId,
    sessionId: input.sessionId,
    ranAt: now,
    staleAfterEdit: false,
  };

  let recordedDeadEnd: SessionDeadEnd | undefined;
  const recentFiles =
    input.files && input.files.length > 0
      ? input.files.map((f) => normalizeRelFile(rootDir, f)).filter((f): f is string => Boolean(f))
      : Object.keys(state.touchedFiles).slice(-5);

  if (status === "PASS") {
    // Automatically mark matching dead-ends on this command as resolved
    for (const de of state.deadEnds) {
      if (!de.resolved && de.command === cmdKey) {
        de.resolved = true;
        de.resolvedAt = now;
      }
    }
  } else {
    const rawErr = input.errorOutput?.trim() || input.outputSummary;
    const snippet = trimErrorSnippet(rawErr);
    const fingerprint = computeDeadEndFingerprint(cmdKey, snippet);
    const existing = state.deadEnds.find((d) => d.fingerprint === fingerprint && !d.resolved);
    if (existing) {
      existing.attempts += 1;
      existing.lastAgentId = agentId;
      existing.lastSeenAt = now;
      existing.errorSnippet = snippet;
      existing.files = Array.from(new Set([...existing.files, ...recentFiles])).slice(0, 8);
      recordedDeadEnd = existing;
    } else {
      recordedDeadEnd = {
        id: `de:${fingerprint.slice(0, 8)}`,
        fingerprint,
        command: cmdKey,
        summary: `Command failed (${status}): ${cmdKey}`,
        errorSnippet: snippet,
        files: recentFiles,
        attempts: 1,
        agentId,
        lastAgentId: agentId,
        firstSeenAt: now,
        lastSeenAt: now,
        resolved: false,
      };
      state.deadEnds = [...state.deadEnds.slice(-(MAX_DEAD_ENDS - 1)), recordedDeadEnd];
    }
  }

  state.stateVersion += 1;
  state.lastAgent = {
    agentId,
    sessionId: input.sessionId,
    seenAt: now,
    worktree: resolve(rootDir),
  };

  const event: SessionEventRecord = {
    ts: now,
    agentId,
    sessionId: input.sessionId,
    source: input.source,
    kind: "exec",
    summary: `${status}: ${cmdKey}`,
    files: recentFiles,
    ok: status === "PASS",
  };
  state.recentEvents = [...state.recentEvents.slice(-(MAX_RECENT_EVENTS - 1)), event];
  saveBranchSessionState(rootDir, state);
  appendSessionEvent(rootDir, event);
  touchActiveAgentLease(rootDir, {
    sessionId: input.sessionId,
    agentId,
    files: recentFiles,
  });

  return recordedDeadEnd ? { state, deadEnd: recordedDeadEnd } : { state };
}

export function recordSessionCheckpoint(
  rootDir: string,
  input: {
    sessionId?: string;
    agentId?: string;
    goal?: string;
    acceptanceCriteria?: string[];
    decision?: string;
    rationale?: string;
    nextAction?: string;
    files?: string[];
  }
): BranchSessionState {
  const state = loadBranchSessionState(rootDir);
  const agentId = detectAgentHint(input.agentId);
  const sessionId = input.sessionId ?? `cli-${process.pid}`;
  const now = new Date().toISOString();
  const normFiles = (input.files ?? [])
    .map((f) => normalizeRelFile(rootDir, f))
    .filter((f): f is string => Boolean(f));

  if (input.goal !== undefined && input.goal.trim()) {
    state.goal = input.goal.trim();
  }
  if (input.acceptanceCriteria && input.acceptanceCriteria.length > 0) {
    state.acceptanceCriteria = input.acceptanceCriteria.map((s) => s.trim()).filter(Boolean);
  }
  if (input.nextAction !== undefined && input.nextAction.trim()) {
    state.nextAction = input.nextAction.trim();
  }
  if (input.decision && input.decision.trim()) {
    const decisionText = input.decision.trim();
    const id = `dec:${shortHash(decisionText).slice(0, 8)}`;
    const existingIdx = state.decisions.findIndex((d) => d.id === id);
    const entry: SessionDecision = {
      id,
      summary: decisionText,
      ...(input.rationale?.trim() ? { rationale: input.rationale.trim() } : {}),
      ...(normFiles.length > 0 ? { files: normFiles } : {}),
      agentId,
      ts: now,
    };
    if (existingIdx >= 0) {
      state.decisions[existingIdx] = entry;
    } else {
      state.decisions = [...state.decisions.slice(-(MAX_DECISIONS - 1)), entry];
    }
  }

  state.stateVersion += 1;
  state.lastAgent = {
    agentId,
    sessionId,
    seenAt: now,
    worktree: resolve(rootDir),
  };

  const parts = [
    input.goal ? `goal="${input.goal.trim()}"` : "",
    input.decision ? `decision="${input.decision.trim()}"` : "",
    input.nextAction ? `next="${input.nextAction.trim()}"` : "",
  ].filter(Boolean);

  const event: SessionEventRecord = {
    ts: now,
    agentId,
    sessionId,
    source: "cli",
    kind: "checkpoint",
    summary: parts.join("; ") || "checkpoint updated",
    files: normFiles,
    ok: true,
  };
  state.recentEvents = [...state.recentEvents.slice(-(MAX_RECENT_EVENTS - 1)), event];
  saveBranchSessionState(rootDir, state);
  appendSessionEvent(rootDir, event);
  return state;
}

export function recordSessionDeadEnd(
  rootDir: string,
  input: {
    sessionId?: string;
    agentId?: string;
    summary: string;
    errorSnippet?: string;
    command?: string;
    files?: string[];
  }
): { state: BranchSessionState; deadEnd: SessionDeadEnd } {
  const state = loadBranchSessionState(rootDir);
  const agentId = detectAgentHint(input.agentId);
  const sessionId = input.sessionId ?? `cli-${process.pid}`;
  const now = new Date().toISOString();
  const normFiles = (input.files ?? [])
    .map((f) => normalizeRelFile(rootDir, f))
    .filter((f): f is string => Boolean(f));
  const snippet = trimErrorSnippet(input.errorSnippet?.trim() || input.summary);
  const fingerprint = computeDeadEndFingerprint(input.command, `${input.summary}\n${snippet}`);

  let deadEnd = state.deadEnds.find((d) => d.fingerprint === fingerprint && !d.resolved);
  if (deadEnd) {
    deadEnd.attempts += 1;
    deadEnd.lastAgentId = agentId;
    deadEnd.lastSeenAt = now;
    deadEnd.errorSnippet = snippet;
    deadEnd.files = Array.from(new Set([...deadEnd.files, ...normFiles])).slice(0, 8);
  } else {
    deadEnd = {
      id: `de:${fingerprint.slice(0, 8)}`,
      fingerprint,
      ...(input.command?.trim() ? { command: input.command.trim() } : {}),
      summary: input.summary.trim(),
      errorSnippet: snippet,
      files: normFiles,
      attempts: 1,
      agentId,
      lastAgentId: agentId,
      firstSeenAt: now,
      lastSeenAt: now,
      resolved: false,
    };
    state.deadEnds = [...state.deadEnds.slice(-(MAX_DEAD_ENDS - 1)), deadEnd];
  }

  state.stateVersion += 1;
  state.lastAgent = {
    agentId,
    sessionId,
    seenAt: now,
    worktree: resolve(rootDir),
  };
  const event: SessionEventRecord = {
    ts: now,
    agentId,
    sessionId,
    source: "cli",
    kind: "dead-end",
    summary: deadEnd.summary,
    files: deadEnd.files,
    ok: false,
  };
  state.recentEvents = [...state.recentEvents.slice(-(MAX_RECENT_EVENTS - 1)), event];
  saveBranchSessionState(rootDir, state);
  appendSessionEvent(rootDir, event);
  return { state, deadEnd };
}

/**
 * Checks if the agent is about to re-run a command that already has an unresolved
 * cross-agent dead-end with no workspace edits since the last failure.
 */
export function findInheritedDeadEndWarning(
  rootDir: string,
  command: string,
  currentSessionId: string
): SessionDeadEnd | undefined {
  const state = loadBranchSessionState(rootDir);
  const cmdKey = command.trim();
  const match = state.deadEnds.find(
    (d) => !d.resolved && d.command === cmdKey && d.attempts >= 1
  );
  if (!match) return undefined;
  // Only warn when either another agent failed it OR it already failed >= 2 times,
  // and no file edit occurred after the last failure.
  const lastFailMs = Date.parse(match.lastSeenAt);
  const editedSinceFail = Object.values(state.touchedFiles).some(
    (t) => Date.parse(t.lastEditedAt) > lastFailMs
  );
  if (editedSinceFail) return undefined;
  const fromDifferentAgent =
    state.lastAgent !== undefined && state.lastAgent.sessionId !== currentSessionId;
  if (fromDifferentAgent || match.attempts >= 2) {
    return match;
  }
  return undefined;
}

// ─────────────────────────── Deterministic Live Facts Layer ───────────────────────────

function listGitModifiedFiles(rootDir: string): string[] {
  try {
    const out = execFileSync("git", ["status", "--porcelain=v1", "-uall"], {
      cwd: rootDir,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files: string[] = [];
    for (const rawLine of out.split(/\r?\n/)) {
      if (rawLine.length < 4) continue;
      let pathPart = rawLine.slice(3).trim();
      const arrowIdx = pathPart.indexOf(" -> ");
      if (arrowIdx >= 0) pathPart = pathPart.slice(arrowIdx + 4).trim();
      if (pathPart.startsWith('"') && pathPart.endsWith('"')) {
        pathPart = pathPart.slice(1, -1);
      }
      const norm = normalizeRelFile(rootDir, pathPart);
      if (norm && !norm.startsWith(".graphflow/")) {
        files.push(norm);
      }
    }
    return Array.from(new Set(files));
  } catch {
    return [];
  }
}

function hasPendingEditRecovery(rootDir: string): boolean {
  const journalPath = join(rootDir, ".graphflow", "edit-transactions", "journal.json");
  if (!existsSync(journalPath)) return false;
  try {
    const raw = JSON.parse(readFileSync(journalPath, "utf8")) as { status?: string };
    return raw.status === "writing" || raw.status === "rolling-back";
  } catch {
    return false;
  }
}

export function computeLiveSessionFacts(
  rootDir: string,
  state: BranchSessionState,
  options: { currentSessionId?: string; includeBlastRadius?: boolean } = {}
): LiveSessionFacts {
  const branch = describeBranchScope(rootDir);
  const gitModified = listGitModifiedFiles(rootDir);
  const trackedTouched = Object.keys(state.touchedFiles).filter((f) =>
    existsSync(join(rootDir, f))
  );
  const modifiedFiles = Array.from(new Set([...gitModified, ...trackedTouched])).slice(0, 20);

  // 1. AST symbols & proven blast radius on top modified source files (bounded for speed)
  const changedSymbols: LiveChangedSymbol[] = [];
  if (options.includeBlastRadius !== false && modifiedFiles.length > 0) {
    try {
      const sourceModified = modifiedFiles.filter((f) => {
        const dot = f.lastIndexOf(".");
        return dot >= 0 && SUPPORTED_SOURCE_EXTS.has(f.slice(dot).toLowerCase());
      });
      if (sourceModified.length > 0) {
        const index = getWorkspaceAstIndex(rootDir);
        for (const relPath of sourceModified.slice(0, 4)) {
          index.invalidateFile(relPath);
          const analysis = index.getFileAnalysis(relPath);
          if (!analysis) continue;
          const exported = analysis.ast.symbols.filter((s) => s.exported).slice(0, 2);
          for (const sym of exported) {
            const blast = computeBlastRadius(index, relPath, sym.name, 2);
            changedSymbols.push({
              file: relPath,
              symbol: sym.name,
              provenCallSites: blast.provenCallSites,
              totalCallSites: blast.totalCallSites,
            });
          }
        }
      }
    } catch {
      // Best-effort; never fail handoff generation
    }
  }

  // 2. Affected test routing cross-referenced with recorded test runs
  const affected = { all: [] as string[], passed: [] as string[], failed: [] as string[], unrunOrStale: [] as string[] };
  try {
    const routed = resolveAffectedTests(rootDir);
    affected.all = routed.affectedTests.slice(0, 12);
    const runList = Object.values(state.testRuns);
    for (const testFile of affected.all) {
      const matchingRuns = runList
        .filter((r) => r.command.includes(testFile) || /^(npm\s+test|vitest|pytest|go\s+test|cargo\s+test)/i.test(r.command))
        .sort((a, b) => Date.parse(b.ranAt) - Date.parse(a.ranAt));
      const latest = matchingRuns[0];
      if (!latest) {
        affected.unrunOrStale.push(testFile);
      } else if (latest.status === "PASS" && !latest.staleAfterEdit) {
        affected.passed.push(testFile);
      } else if (latest.status === "FAIL" || latest.status === "TIMEOUT") {
        affected.failed.push(testFile);
      } else {
        affected.unrunOrStale.push(testFile);
      }
    }
  } catch {
    // ignore
  }

  // 3. Policy architecture invariants on workspace (fast when rules exist)
  const invariantViolations: LiveSessionFacts["invariantViolations"] = [];
  try {
    const policyState = loadPolicy(rootDir);
    if (policyState.status === "loaded" && (policyState.policy.invariants?.length ?? 0) > 0) {
      const modifiedSet = new Set(modifiedFiles);
      const res = evaluateWorkspaceInvariants(rootDir, policyState.policy.invariants ?? []);
      for (const v of res.violations) {
        if (modifiedSet.size === 0 || modifiedSet.has(v.file)) {
          invariantViolations.push({
            ruleId: v.ruleId,
            file: v.file,
            line: v.line ?? 0,
            message: v.message,
          });
        }
      }
    }
  } catch {
    // ignore
  }

  // 4. Ledger head anchor + pending crash recovery + active peer worktrees
  let ledgerHeadHash: string | undefined;
  try {
    const ledgerPath = join(rootDir, ".graphflow", LEDGER_FILE_NAME);
    if (existsSync(ledgerPath)) {
      const lines = readFileSync(ledgerPath, "utf8").trim().split(/\r?\n/);
      const lastLine = lines[lines.length - 1];
      if (lastLine) {
        const parsed = JSON.parse(lastLine) as { hash?: string };
        if (typeof parsed.hash === "string" && parsed.hash.length >= 8) {
          ledgerHeadHash = parsed.hash.slice(0, 12);
        }
      }
    }
  } catch {
    // ignore
  }

  const worktree = resolve(rootDir);
  const activePeers = listActiveAgentLeases(rootDir).filter(
    (l) => !options.currentSessionId || l.sessionId !== options.currentSessionId || l.worktree !== worktree
  );

  return {
    branch,
    modifiedFiles,
    changedSymbols,
    affectedTests: affected,
    invariantViolations: invariantViolations.slice(0, 8),
    pendingRecovery: hasPendingEditRecovery(rootDir),
    ...(ledgerHeadHash ? { ledgerHeadHash } : {}),
    activePeers,
  };
}

// ─────────────────────────── Handoff Capsule Rendering ───────────────────────────

export function buildHandoffCapsule(
  rootDir: string,
  options: { currentSessionId?: string; includeBlastRadius?: boolean } = {}
): GraphFlowHandoffCapsule {
  const state = loadBranchSessionState(rootDir);
  const facts = computeLiveSessionFacts(rootDir, state, options);
  const unresolvedDeadEnds = state.deadEnds.filter((d) => !d.resolved);
  const testRuns = Object.values(state.testRuns)
    .sort((a, b) => Date.parse(b.ranAt) - Date.parse(a.ranAt))
    .slice(0, 8);

  return {
    schemaVersion: HANDOFF_CAPSULE_SCHEMA_VERSION,
    exportedAt: new Date().toISOString(),
    branch: facts.branch,
    stateVersion: state.stateVersion,
    ...(state.lastAgent ? { lastAgent: state.lastAgent } : {}),
    ...(state.goal ? { goal: state.goal } : {}),
    ...(state.acceptanceCriteria ? { acceptanceCriteria: state.acceptanceCriteria } : {}),
    ...(state.nextAction ? { nextAction: state.nextAction } : {}),
    decisions: state.decisions.slice(-6),
    unresolvedDeadEnds: unresolvedDeadEnds.slice(-5),
    testRuns,
    facts,
  };
}

export function hasActionableHandoffSignal(capsule: GraphFlowHandoffCapsule): boolean {
  return Boolean(
    capsule.goal ||
      capsule.nextAction ||
      capsule.decisions.length > 0 ||
      capsule.unresolvedDeadEnds.length > 0 ||
      capsule.facts.modifiedFiles.length > 0 ||
      capsule.facts.invariantViolations.length > 0 ||
      capsule.facts.pendingRecovery ||
      capsule.facts.activePeers.length > 0 ||
      capsule.testRuns.length > 0
  );
}

/**
 * Formats a compact, ultra-high-SNR handoff block bounded by `maxTokens`.
 * Designed to fit cleanly in ~180–380 tokens at the tail of turn 1.
 */
export function formatHandoffCapsuleText(
  capsule: GraphFlowHandoffCapsule,
  options: { maxTokens?: number; wrapTag?: boolean } = {}
): string {
  const maxChars = Math.max(240, (options.maxTokens ?? DEFAULT_MAX_HANDOFF_TOKENS) * 4);
  const lines: string[] = [];

  const prevAgent = capsule.lastAgent
    ? `last=${capsule.lastAgent.agentId} (${capsule.lastAgent.sessionId})`
    : "last=none";
  const ledger = capsule.facts.ledgerHeadHash ? ` ledger=${capsule.facts.ledgerHeadHash}` : "";
  lines.push(
    `[GraphFlow Cross-Agent Handoff] branch=${capsule.branch} rev=${capsule.stateVersion} ${prevAgent}${ledger}`
  );

  if (capsule.facts.pendingRecovery) {
    lines.push("RECOVERY NEEDED: Unfinished edit transaction found. Run `graphflow recover` first.");
  }

  if (capsule.goal) {
    lines.push(`Goal: ${capsule.goal}`);
  }
  if (capsule.nextAction) {
    lines.push(`Next: ${capsule.nextAction}`);
  }

  // Highest-ROI section: Dead-Ends so Agent B never repeats Agent A's failed path
  if (capsule.unresolvedDeadEnds.length > 0) {
    lines.push("Dead-Ends (DO NOT REPEAT without changing root cause):");
    for (const de of capsule.unresolvedDeadEnds.slice(-3)) {
      const filesPart = de.files.length > 0 ? ` files=[${de.files.slice(0, 3).join(", ")}]` : "";
      const firstErrLine = de.errorSnippet.split(/\r?\n/)[0] ?? "";
      lines.push(
        `  - [${de.id}] (${de.attempts}x by ${de.lastAgentId}) ${de.summary}${filesPart} :: ${firstErrLine.slice(0, 120)}`
      );
    }
  }

  if (capsule.decisions.length > 0) {
    lines.push("Decisions:");
    for (const d of capsule.decisions.slice(-4)) {
      const why = d.rationale ? ` (${d.rationale})` : "";
      lines.push(`  - ${d.summary}${why}`);
    }
  }

  if (capsule.facts.invariantViolations.length > 0) {
    lines.push("Invariant Violations:");
    for (const v of capsule.facts.invariantViolations.slice(0, 3)) {
      lines.push(`  - [${v.ruleId}] ${v.file}:${v.line} ${v.message}`);
    }
  }

  if (capsule.facts.modifiedFiles.length > 0) {
    const syms = capsule.facts.changedSymbols
      .slice(0, 4)
      .map((s) => `${s.file}#${s.symbol}(proven=${s.provenCallSites})`)
      .join(", ");
    lines.push(
      `Modified (${capsule.facts.modifiedFiles.length}): ${capsule.facts.modifiedFiles.slice(0, 6).join(", ")}${syms ? ` | Symbols: ${syms}` : ""}`
    );
  }

  if (capsule.facts.affectedTests.all.length > 0) {
    const parts: string[] = [];
    if (capsule.facts.affectedTests.failed.length > 0) {
      parts.push(`FAIL=[${capsule.facts.affectedTests.failed.join(", ")}]`);
    }
    if (capsule.facts.affectedTests.unrunOrStale.length > 0) {
      parts.push(`UNRUN/STALE=[${capsule.facts.affectedTests.unrunOrStale.join(", ")}]`);
    }
    if (capsule.facts.affectedTests.passed.length > 0) {
      parts.push(`PASS=[${capsule.facts.affectedTests.passed.join(", ")}]`);
    }
    lines.push(`Affected Tests: ${parts.join(" | ")}`);
  } else if (capsule.testRuns.length > 0) {
    const latest = capsule.testRuns[0]!;
    const stale = latest.staleAfterEdit ? " (stale: edited after pass)" : "";
    lines.push(`Last Test: ${latest.status}${stale} \`${latest.command}\` by ${latest.agentId}`);
  }

  if (capsule.facts.activePeers.length > 0) {
    const peerDesc = capsule.facts.activePeers
      .slice(0, 3)
      .map((p) => `${p.agentId}@${p.branch}(${p.files.slice(0, 3).join(",") || "idle"})`)
      .join("; ");
    lines.push(`Active Parallel Agents: ${peerDesc}`);
  }

  let body = lines.join("\n");
  if (body.length > maxChars) {
    body = `${body.slice(0, maxChars - 18)}\n... [truncated]`;
  }
  return options.wrapTag ? `<graphflow-handoff>\n${body}\n</graphflow-handoff>` : body;
}

export function exportHandoffCapsule(
  rootDir: string,
  format: "md" | "json" = "md",
  options: { maxTokens?: number } = {}
): string {
  const capsule = buildHandoffCapsule(rootDir);
  if (format === "json") {
    return `${JSON.stringify(capsule, null, 2)}\n`;
  }
  const md: string[] = [
    `# GraphFlow Cross-Agent Handoff Capsule`,
    ``,
    `- **Branch:** \`${capsule.branch}\``,
    `- **State Revision:** \`${capsule.stateVersion}\``,
    `- **Exported At:** \`${capsule.exportedAt}\``,
    ...(capsule.lastAgent
      ? [`- **Last Agent:** \`${capsule.lastAgent.agentId}\` (session \`${capsule.lastAgent.sessionId}\`)`]
      : []),
    ...(capsule.facts.ledgerHeadHash
      ? [`- **Ledger Head:** \`${capsule.facts.ledgerHeadHash}\``]
      : []),
    ``,
  ];
  if (capsule.goal) {
    md.push(`## Goal`, ``, capsule.goal, ``);
  }
  if (capsule.nextAction) {
    md.push(`## Next Action`, ``, capsule.nextAction, ``);
  }
  if (capsule.unresolvedDeadEnds.length > 0) {
    md.push(`## Unresolved Dead-Ends (Do Not Repeat)`, ``);
    for (const de of capsule.unresolvedDeadEnds) {
      md.push(`- **${de.id}** (${de.attempts}x, last by \`${de.lastAgentId}\`): ${de.summary}`);
      if (de.errorSnippet) {
        md.push(`  > ${de.errorSnippet.replace(/\r?\n/g, " | ")}`);
      }
    }
    md.push(``);
  }
  if (capsule.decisions.length > 0) {
    md.push(`## Decisions`, ``);
    for (const d of capsule.decisions) {
      md.push(`- **${d.summary}**${d.rationale ? ` — ${d.rationale}` : ""} _(${d.agentId})_`);
    }
    md.push(``);
  }
  if (capsule.facts.modifiedFiles.length > 0) {
    md.push(`## Modified Files & Proven Blast Radius`, ``);
    md.push(`- Files: ${capsule.facts.modifiedFiles.map((f) => `\`${f}\``).join(", ")}`);
    for (const s of capsule.facts.changedSymbols) {
      md.push(`- \`${s.file}#${s.symbol}\`: proven=${s.provenCallSites}, total=${s.totalCallSites}`);
    }
    md.push(``);
  }
  if (capsule.facts.affectedTests.all.length > 0) {
    md.push(`## Affected Tests`, ``);
    if (capsule.facts.affectedTests.failed.length > 0) {
      md.push(`- **FAIL:** ${capsule.facts.affectedTests.failed.join(", ")}`);
    }
    if (capsule.facts.affectedTests.unrunOrStale.length > 0) {
      md.push(`- **UNRUN / STALE:** ${capsule.facts.affectedTests.unrunOrStale.join(", ")}`);
    }
    if (capsule.facts.affectedTests.passed.length > 0) {
      md.push(`- **PASS:** ${capsule.facts.affectedTests.passed.join(", ")}`);
    }
    md.push(``);
  }
  if (capsule.facts.invariantViolations.length > 0) {
    md.push(`## Architecture Invariant Violations`, ``);
    for (const v of capsule.facts.invariantViolations) {
      md.push(`- \`[${v.ruleId}]\` \`${v.file}:${v.line}\` — ${v.message}`);
    }
    md.push(``);
  }
  const out = md.join("\n");
  if (options.maxTokens !== undefined) {
    const limit = Math.max(240, options.maxTokens * 4);
    return out.length > limit ? `${out.slice(0, limit - 16)}\n... [truncated]\n` : out;
  }
  return out;
}

export function importHandoffCapsule(
  rootDir: string,
  rawJson: string,
  options: { agentId?: string; sessionId?: string } = {}
): { ok: true; state: BranchSessionState; importedDecisions: number; importedDeadEnds: number } | { ok: false; error: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    return { ok: false, error: `Invalid JSON capsule: ${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || (parsed as { schemaVersion?: unknown }).schemaVersion !== 1) {
    return { ok: false, error: "Unsupported or invalid GraphFlow handoff capsule (expected schemaVersion: 1)." };
  }
  const capsule = parsed as Partial<GraphFlowHandoffCapsule>;
  const state = loadBranchSessionState(rootDir);
  const now = new Date().toISOString();
  const agentId = detectAgentHint(options.agentId ?? "import");
  const sessionId = options.sessionId ?? `import-${Date.now()}`;

  if (typeof capsule.goal === "string" && capsule.goal.trim()) state.goal = capsule.goal.trim();
  if (Array.isArray(capsule.acceptanceCriteria)) {
    state.acceptanceCriteria = capsule.acceptanceCriteria.filter((s): s is string => typeof s === "string");
  }
  if (typeof capsule.nextAction === "string" && capsule.nextAction.trim()) {
    state.nextAction = capsule.nextAction.trim();
  }

  let importedDecisions = 0;
  if (Array.isArray(capsule.decisions)) {
    const existingIds = new Set(state.decisions.map((d) => d.id));
    for (const d of capsule.decisions) {
      if (d && typeof d.summary === "string" && !existingIds.has(d.id)) {
        state.decisions.push(d);
        existingIds.add(d.id);
        importedDecisions += 1;
      }
    }
    state.decisions = state.decisions.slice(-MAX_DECISIONS);
  }

  let importedDeadEnds = 0;
  if (Array.isArray(capsule.unresolvedDeadEnds)) {
    const existingFp = new Set(state.deadEnds.filter((d) => !d.resolved).map((d) => d.fingerprint));
    for (const de of capsule.unresolvedDeadEnds) {
      if (de && typeof de.fingerprint === "string" && !existingFp.has(de.fingerprint)) {
        state.deadEnds.push({ ...de, resolved: false });
        existingFp.add(de.fingerprint);
        importedDeadEnds += 1;
      }
    }
    state.deadEnds = state.deadEnds.slice(-MAX_DEAD_ENDS);
  }

  state.stateVersion += 1;
  state.lastAgent = { agentId, sessionId, seenAt: now, worktree: resolve(rootDir) };
  const event: SessionEventRecord = {
    ts: now,
    agentId,
    sessionId,
    source: "cli",
    kind: "import",
    summary: `imported capsule from branch=${capsule.branch ?? "unknown"} (decisions+${importedDecisions}, deadEnds+${importedDeadEnds})`,
    files: [],
    ok: true,
  };
  state.recentEvents = [...state.recentEvents.slice(-(MAX_RECENT_EVENTS - 1)), event];
  saveBranchSessionState(rootDir, state);
  appendSessionEvent(rootDir, event);
  return { ok: true, state, importedDecisions, importedDeadEnds };
}

// ─────────────────────────── First-Turn Auto-Wakeup (ADR-002 Safe) ───────────────────────────

/**
 * Evaluates whether the current `UserPromptSubmit` belongs to a new or switched agent
 * session that needs a one-shot `<graphflow-handoff>` capsule appended at the tail.
 *
 * Guarantees:
 * - Never mutates conversation prefix / system prompt (ADR-002).
 * - Fires at most once per `(sessionId, stateVersion)` when another agent or external
 *   action mutated the branch state, and stays completely silent on clean repos or
 *   subsequent turns of the same session.
 */
// ─────────────────────────── Host Session-ID Resolution & Zero-Manual Intent Extraction ───────────────────────────

const SECRET_SCRUB_RE =
  /(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,}|(?:api[_-]?key|token|secret|password)\s*[:=]\s*['"]?[^\s'"]{8,}['"]?)/gi;

function scrubSensitiveText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(SECRET_SCRUB_RE, "[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Resolves a stable session identifier across heterogeneous coding-agent hosts
 * (Claude Code, Cursor, Codex, Gemini CLI, Windsurf, Trae, Cline) even when a host
 * omits `session_id` from its hook stdin payload.
 */
export function resolveEffectiveSessionId(
  payload: Record<string, unknown> = {},
  options: { sessionId?: string; agentId?: string } = {}
): { sessionId: string; agentId: string; isFallback: boolean } {
  const agentId = detectAgentHint(
    options.agentId ??
      (typeof payload.agent_id === "string" ? payload.agent_id : undefined) ??
      (typeof payload.host === "string" ? payload.host : undefined)
  );
  const directCandidates = [
    options.sessionId,
    payload.session_id,
    payload.conversation_id,
    payload.thread_id,
    payload.chat_id,
    process.env.CLAUDE_SESSION_ID,
    process.env.CODEX_THREAD_ID,
    process.env.GEMINI_SESSION_ID,
    process.env.CURSOR_TRACE_ID,
    process.env.WINDSURF_SESSION,
    process.env.TRAE_SESSION,
  ];
  for (const cand of directCandidates) {
    if (typeof cand === "string" && cand.trim().length > 0) {
      return { sessionId: cand.trim(), agentId, isFallback: false };
    }
  }
  if (typeof payload.transcript_path === "string" && payload.transcript_path.trim().length > 0) {
    return {
      sessionId: `${agentId}:tr-${shortHash(payload.transcript_path.trim()).slice(0, 8)}`,
      agentId,
      isFallback: false,
    };
  }
  // Host omitted all session identifiers: synthesize a deterministic host-level fallback
  return { sessionId: `${agentId}:host-default`, agentId, isFallback: true };
}

const CONSTRAINT_DECISION_PATTERNS: readonly RegExp[] = [
  /(?:不要|别|禁止|切勿|不得|不能|避免)[^。！？\n]{4,80}/g,
  /(?:必须|务必|强制|只用|一律用|保持|确保|统一用)[^。！？\n]{4,80}/g,
  /\b(?:must not|do not|don't|never|avoid|always use|must keep|keep backward compatibility|zero dependencies|without adding)[^.!?\n]{4,90}/gi,
];

const NON_TASK_CHAT_RE =
  /^(?:hi|hello|hey|ok|okay|thanks|thank you|yes|no|continue|go on|你好|好的|继续|谢谢|嗯|行|开始|今天天气怎么样)[!.?。！？\s]*$/i;

/**
 * Zero-manual deterministic intent & decision extractor from a user prompt.
 * Never persists raw code blocks or secrets; only captures a concise goal (when none
 * is set yet) and explicit hard constraints ("不要...", "必须...", "never...", "must...").
 */
export function autoExtractIntentFromPrompt(
  rootDir: string,
  prompt: string,
  options: { sessionId: string; agentId?: string }
): { updatedGoal: boolean; addedDecisions: number } {
  const cleaned = scrubSensitiveText(prompt);
  if (cleaned.length < 8 || NON_TASK_CHAT_RE.test(cleaned)) {
    return { updatedGoal: false, addedDecisions: 0 };
  }

  const state = loadBranchSessionState(rootDir);
  const agentId = detectAgentHint(options.agentId);
  const now = new Date().toISOString();
  let updatedGoal = false;
  let addedDecisions = 0;

  // Capture goal automatically when none exists yet on this branch
  if (!state.goal && cleaned.length >= 10) {
    state.goal = cleaned.length > 140 ? `${cleaned.slice(0, 137)}...` : cleaned;
    updatedGoal = true;
  }

  // Extract explicit architectural/behavioral constraints as durable decisions
  const existingSummaries = new Set(state.decisions.map((d) => d.summary.toLowerCase()));
  for (const re of CONSTRAINT_DECISION_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cleaned)) !== null) {
      const phrase = m[0].trim().replace(/[,，;；]+$/, "");
      if (phrase.length < 6 || existingSummaries.has(phrase.toLowerCase())) continue;
      existingSummaries.add(phrase.toLowerCase());
      state.decisions.push({
        id: `dec:${shortHash(phrase).slice(0, 8)}`,
        summary: phrase.slice(0, 140),
        rationale: "auto-extracted from user constraint",
        agentId: `${agentId}:prompt`,
        ts: now,
      });
      addedDecisions += 1;
      if (addedDecisions >= 3) break;
    }
    if (addedDecisions >= 3) break;
  }

  if (updatedGoal || addedDecisions > 0) {
    state.decisions = state.decisions.slice(-MAX_DECISIONS);
    state.stateVersion += 1;
    state.lastAgent = {
      agentId,
      sessionId: options.sessionId,
      seenAt: now,
      worktree: resolve(rootDir),
    };
    saveBranchSessionState(rootDir, state);
  }
  return { updatedGoal, addedDecisions };
}

/**
 * Harvests user goal & explicit constraint decisions from a host's local JSONL
 * session transcript (Claude Code `transcript_path`, Codex, or generic `{role, content}` JSONL)
 * without persisting raw code blocks or secrets.
 */
export function harvestTranscriptIntent(
  rootDir: string,
  transcriptPath: string,
  options: { sessionId?: string; agentId?: string } = {}
): { ok: true; messagesScanned: number; updatedGoal: boolean; addedDecisions: number } | { ok: false; error: string } {
  if (!existsSync(transcriptPath)) {
    return { ok: false, error: `Transcript not found: ${transcriptPath}` };
  }
  let raw: string;
  try {
    raw = readFileSync(transcriptPath, "utf8");
  } catch (err) {
    return { ok: false, error: `Failed to read transcript: ${(err as Error).message}` };
  }

  const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0).slice(-80);
  const userTexts: string[] = [];
  for (const line of lines) {
    try {
      const rec = JSON.parse(line) as Record<string, unknown>;
      const role =
        (typeof rec.role === "string" && rec.role) ||
        (typeof rec.type === "string" && rec.type) ||
        (typeof (rec.message as Record<string, unknown> | undefined)?.role === "string"
          ? ((rec.message as Record<string, unknown>).role as string)
          : "");
      if (!/^(user|human)$/i.test(role)) continue;

      const content = rec.content ?? (rec.message as Record<string, unknown> | undefined)?.content ?? rec.text;
      if (typeof content === "string") {
        userTexts.push(content);
      } else if (Array.isArray(content)) {
        const joined = content
          .map((block) =>
            typeof block === "string"
              ? block
              : typeof (block as Record<string, unknown>)?.text === "string"
                ? ((block as Record<string, unknown>).text as string)
                : ""
          )
          .filter(Boolean)
          .join(" ");
        if (joined) userTexts.push(joined);
      }
    } catch {
      // Skip non-JSON lines safely
    }
  }

  const resolved = resolveEffectiveSessionId({ transcript_path: transcriptPath }, options);
  let updatedGoal = false;
  let addedDecisions = 0;
  for (const text of userTexts) {
    const res = autoExtractIntentFromPrompt(rootDir, text, {
      sessionId: resolved.sessionId,
      agentId: resolved.agentId,
    });
    if (res.updatedGoal) updatedGoal = true;
    addedDecisions += res.addedDecisions;
  }
  return { ok: true, messagesScanned: userTexts.length, updatedGoal, addedDecisions };
}

export function consumeSessionHandoffHint(
  rootDir: string,
  options: { sessionId?: string; agentId?: string; maxTokens?: number; payload?: Record<string, unknown> } = {}
): { hint?: string; stateVersion: number; woken: boolean } {
  if (process.env.GRAPHFLOW_SESSION_HANDOFF === "0") {
    return { stateVersion: 0, woken: false };
  }
  const resolved = resolveEffectiveSessionId(options.payload ?? {}, {
    ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    ...(options.agentId ? { agentId: options.agentId } : {}),
  });
  const sessionId = resolved.sessionId;
  const agentId = resolved.agentId;

  const state = loadBranchSessionState(rootDir);
  const prevWoken = state.wokenSessions[sessionId];

  // Already woken at the current stateVersion (or this exact session/agent was the last mutator): stay silent!
  if (prevWoken && prevWoken.stateVersion >= state.stateVersion) {
    return { stateVersion: state.stateVersion, woken: false };
  }
  if (state.lastAgent?.sessionId === sessionId) {
    // This session is the last writer, so there is nothing to hand over: not on a later
    // turn, and not on the first one either. Gated on `prevWoken`, the first long prompt
    // of a session, stored as the goal of the branch, came back to that same session as
    // a handoff hint on its next prompt.
    state.wokenSessions[sessionId] = {
      agentId,
      wokenAt: new Date().toISOString(),
      stateVersion: state.stateVersion,
    };
    saveBranchSessionState(rootDir, state);
    return { stateVersion: state.stateVersion, woken: false };
  }
  // If host omitted session_id (fallback) AND no other agent ever wrote to this branch,
  // do not spuriously self-wake on an untouched clean repo.
  if (resolved.isFallback && state.stateVersion === 0) {
    return { stateVersion: 0, woken: false };
  }

  const capsule = buildHandoffCapsule(rootDir, {
    currentSessionId: sessionId,
    includeBlastRadius: true,
  });

  if (!hasActionableHandoffSignal(capsule)) {
    return { stateVersion: state.stateVersion, woken: false };
  }

  // Mark this session as woken at the current stateVersion so turn 2+ stays 100% silent
  state.wokenSessions[sessionId] = {
    agentId: detectAgentHint(options.agentId),
    wokenAt: new Date().toISOString(),
    stateVersion: state.stateVersion,
  };
  saveBranchSessionState(rootDir, state);

  return {
    hint: formatHandoffCapsuleText(capsule, {
      maxTokens: options.maxTokens ?? DEFAULT_MAX_HANDOFF_TOKENS,
      wrapTag: true,
    }),
    stateVersion: state.stateVersion,
    woken: true,
  };
}
