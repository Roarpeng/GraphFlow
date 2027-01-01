/**
 * GraphFlow v5.0 — Layer 4: Speculative Parallel Candidate Evaluator (`src/v5/speculative.ts`)
 *
 * Evaluates 1..N candidate AST micro-instruction plans in isolated temporary overlays (with
 * concurrency cap and timeout), applies the first candidate that passes AST + contract-guard +
 * optional verification command cleanly to `rootDir`, and guarantees rollback on failure.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { MicroOp } from "./ir-codec.js";
import { applyMicroOp, type PrimitiveResult } from "./primitives.js";

export interface CandidateOutcome {
  index: number;
  ok: boolean;
  results: PrimitiveResult[];
  verifyExitCode?: number;
  verifyOutput?: string;
  elapsedMs: number;
  error?: string;
}

export interface SpeculativeResult {
  winnerIndex: number | null;
  outcomes: CandidateOutcome[];
  appliedToWorkspace: boolean;
  elapsedMs: number;
}

function createOverlayCopy(rootDir: string, touchedFiles: string[]): string {
  const overlay = mkdtempSync(join(tmpdir(), "gf-v5-spec-"));
  const touchedTopLevels = new Set(touchedFiles.map((f) => f.split("/")[0]).filter(Boolean));

  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.name === ".graphflow" || entry.name === ".git") continue;
    const src = join(rootDir, entry.name);
    const dst = join(overlay, entry.name);
    if (touchedTopLevels.has(entry.name) && entry.isDirectory()) {
      cpSync(src, dst, { recursive: true });
    } else if (touchedTopLevels.has(entry.name) && entry.isFile()) {
      cpSync(src, dst);
    } else {
      try {
        symlinkSync(src, dst);
      } catch {
        // Ignore entries that cannot be symlinked
      }
    }
  }

  for (const rel of touchedFiles) {
    const src = join(rootDir, rel);
    const dst = join(overlay, rel);
    if (existsSync(src)) {
      mkdirSync(dirname(dst), { recursive: true });
      cpSync(src, dst);
    }
  }
  return overlay;
}

function runVerifyCommand(cwd: string, verifyCmd: string, timeoutMs: number): { exitCode: number; output: string } {
  const proc = spawnSync(verifyCmd, {
    cwd,
    shell: true,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  const combined = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`.trim();
  const exitCode = proc.status ?? (proc.error ? 1 : 0);
  return { exitCode, output: combined.slice(0, 1500) };
}

function snapshotFiles(rootDir: string, relFiles: string[]): Map<string, string | null> {
  const snap = new Map<string, string | null>();
  for (const rel of relFiles) {
    const abs = join(rootDir, rel);
    snap.set(rel, existsSync(abs) ? readFileSync(abs, "utf8") : null);
  }
  return snap;
}

function restoreFiles(rootDir: string, snap: Map<string, string | null>): void {
  for (const [rel, content] of snap.entries()) {
    const abs = join(rootDir, rel);
    if (content === null) {
      if (existsSync(abs)) rmSync(abs, { force: true });
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf8");
    }
  }
}

export async function evaluateCandidatesSpeculatively(
  rootDir: string,
  candidates: MicroOp[][],
  verifyCmd?: string,
  opts: { concurrency?: number; timeoutMs?: number; applyWinner?: boolean } = {}
): Promise<SpeculativeResult> {
  const t0 = performance.now();
  const { concurrency = 2, timeoutMs = 30000, applyWinner = true } = opts;
  const outcomes: CandidateOutcome[] = [];
  let winnerIndex: number | null = null;

  async function evalOne(index: number, ops: MicroOp[]): Promise<CandidateOutcome> {
    const tc0 = performance.now();
    const touchedFiles = [...new Set(ops.map((o) => o.file))];
    const overlay = createOverlayCopy(rootDir, touchedFiles);
    try {
      const results: PrimitiveResult[] = [];
      for (const op of ops) {
        const res = applyMicroOp(overlay, op);
        results.push(res);
        if (!res.ok) {
          return {
            index,
            ok: false,
            results,
            error: res.message,
            elapsedMs: Number((performance.now() - tc0).toFixed(1)),
          };
        }
      }
      if (verifyCmd) {
        const vr = runVerifyCommand(overlay, verifyCmd, timeoutMs);
        if (vr.exitCode !== 0) {
          return {
            index,
            ok: false,
            results,
            verifyExitCode: vr.exitCode,
            verifyOutput: vr.output,
            error: `verify command exited ${vr.exitCode}`,
            elapsedMs: Number((performance.now() - tc0).toFixed(1)),
          };
        }
        return {
          index,
          ok: true,
          results,
          verifyExitCode: 0,
          verifyOutput: vr.output,
          elapsedMs: Number((performance.now() - tc0).toFixed(1)),
        };
      }
      return {
        index,
        ok: true,
        results,
        elapsedMs: Number((performance.now() - tc0).toFixed(1)),
      };
    } catch (err) {
      return {
        index,
        ok: false,
        results: [],
        error: err instanceof Error ? err.message : String(err),
        elapsedMs: Number((performance.now() - tc0).toFixed(1)),
      };
    } finally {
      rmSync(overlay, { recursive: true, force: true });
    }
  }

  // Batched concurrency with early stop once a winner is found
  const safeConc = Math.max(1, Math.min(8, concurrency));
  for (let i = 0; i < candidates.length && winnerIndex === null; i += safeConc) {
    const batch = candidates.slice(i, i + safeConc);
    const batchOutcomes = await Promise.all(batch.map((ops, offset) => evalOne(i + offset, ops)));
    for (const out of batchOutcomes) {
      outcomes.push(out);
      if (out.ok && winnerIndex === null) {
        winnerIndex = out.index;
      }
    }
  }

  let appliedToWorkspace = false;
  if (applyWinner && winnerIndex !== null) {
    const winnerOps = candidates[winnerIndex]!;
    const touchedFiles = [...new Set(winnerOps.map((o) => o.file))];
    const snap = snapshotFiles(rootDir, touchedFiles);
    try {
      let allOk = true;
      for (const op of winnerOps) {
        const res = applyMicroOp(rootDir, op);
        if (!res.ok) {
          allOk = false;
          break;
        }
      }
      if (!allOk) {
        restoreFiles(rootDir, snap);
      } else {
        appliedToWorkspace = true;
      }
    } catch {
      restoreFiles(rootDir, snap);
    }
  }

  return {
    winnerIndex,
    outcomes,
    appliedToWorkspace,
    elapsedMs: Number((performance.now() - t0).toFixed(1)),
  };
}
