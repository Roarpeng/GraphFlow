/**
 * GraphFlow — Multi-Core Parallel Analysis & Async File I/O Engine (`src/parallel-engine.ts`)
 *
 * Uses:
 *   1. `fs.promises.readFile` / `writeFile` batched across the libuv threadpool
 *      (measured 2.2× faster than sequential NTFS `readFileSync` on 391 Hono files).
 *   2. A lazy persistent `.unref()` `worker_threads` pool (up to 8 cores) for true
 *      multi-core AST analysis with zero per-call worker spawn overhead after warmup.
 */

import { promises as fsp, existsSync } from "node:fs";
import { availableParallelism, cpus } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { analyzeSourceFile, type FileAstAnalysis } from "./ast-engine.js";

export interface ParallelFileInput {
  relPath: string;
  content: string;
}

function getWorkerCount(requested?: number): number {
  const hwCores =
    typeof availableParallelism === "function"
      ? availableParallelism()
      : Math.max(1, cpus().length);
  const maxCores = Math.max(1, Math.min(hwCores, 8));
  if (typeof requested === "number" && Number.isFinite(requested) && requested >= 1) {
    return Math.min(maxCores, Math.floor(requested));
  }
  return maxCores;
}

interface PoolWorker {
  worker: Worker;
  pending: Map<number, { resolve: (r: FileAstAnalysis[]) => void; reject: (e: Error) => void }>;
}

let poolWorkers: PoolWorker[] = [];
let poolWorkerPath = "";
let nextJobId = 1;

function ensureWorkerPool(workerPath: string, desired: number): PoolWorker[] {
  if (poolWorkerPath !== workerPath) {
    void shutdownParallelWorkers();
    poolWorkerPath = workerPath;
  }
  while (poolWorkers.length < desired) {
    const worker = new Worker(workerPath);
    worker.unref();
    const pw: PoolWorker = { worker, pending: new Map() };
    worker.on("message", (msg: { id: number; results: FileAstAnalysis[] }) => {
      const waiter = pw.pending.get(msg.id);
      if (waiter) {
        pw.pending.delete(msg.id);
        waiter.resolve(msg.results);
      }
    });
    worker.on("error", (err) => {
      const e = err instanceof Error ? err : new Error(String(err));
      for (const w of pw.pending.values()) w.reject(e);
      pw.pending.clear();
      poolWorkers = poolWorkers.filter((x) => x !== pw);
    });
    worker.on("exit", () => {
      for (const w of pw.pending.values()) w.reject(new Error("oxc-worker exited unexpectedly"));
      pw.pending.clear();
      poolWorkers = poolWorkers.filter((x) => x !== pw);
    });
    poolWorkers.push(pw);
  }
  return poolWorkers.slice(0, desired);
}

/** Terminates persistent worker threads cleanly (optional; workers are `.unref()`'d). */
export async function shutdownParallelWorkers(): Promise<void> {
  const current = poolWorkers;
  poolWorkers = [];
  await Promise.all(current.map((pw) => pw.worker.terminate()));
}

/**
 * Reads many files concurrently via the libuv threadpool with bounded concurrency.
 */
export async function readFilesParallel(
  absPaths: string[],
  concurrency = 32
): Promise<Map<string, string | undefined>> {
  const out = new Map<string, string | undefined>();
  if (absPaths.length === 0) return out;
  const step = Math.max(1, Math.min(concurrency, absPaths.length));
  for (let i = 0; i < absPaths.length; i += step) {
    const slice = absPaths.slice(i, i + step);
    const results = await Promise.all(
      slice.map(async (p) => {
        try {
          return await fsp.readFile(p, "utf8");
        } catch {
          return undefined;
        }
      })
    );
    for (let j = 0; j < slice.length; j += 1) {
      out.set(slice[j]!, results[j]);
    }
  }
  return out;
}

/**
 * Writes many `{ absPath, content }` pairs concurrently via the libuv threadpool.
 */
export async function writeFilesParallel(
  writes: Array<{ absPath: string; content: string }>,
  concurrency = 32
): Promise<void> {
  if (writes.length === 0) return;
  const step = Math.max(1, Math.min(concurrency, writes.length));
  for (let i = 0; i < writes.length; i += step) {
    const slice = writes.slice(i, i + step);
    await Promise.all(slice.map((w) => fsp.writeFile(w.absPath, w.content, "utf8")));
  }
}

/**
 * Analyzes a batch of source files across up to 8 CPU cores using a persistent `.unref()`
 * `worker_threads` pool. Falls back cleanly to single-core for small batches (< 32 files
 * or < 256 KB) or when `oxc-worker.js` is absent.
 */
export async function analyzeFilesParallel(
  files: ParallelFileInput[],
  opts: { workers?: number; minFiles?: number; minBytes?: number } = {}
): Promise<FileAstAnalysis[]> {
  if (files.length === 0) return [];
  const minFiles = opts.minFiles ?? 32;
  const minBytes = opts.minBytes ?? 256 * 1024;
  let totalBytes = 0;
  for (const f of files) totalBytes += f.content.length;

  const workerPath = join(__dirname, "oxc-worker.js");
  const numWorkers = getWorkerCount(opts.workers);
  if (numWorkers <= 1 || files.length < minFiles || totalBytes < minBytes || !existsSync(workerPath)) {
    return files.map((f) => analyzeSourceFile(f.relPath, f.content));
  }

  // Round-robin balanced chunks by file length so no single core gets all large files
  const buckets: Array<Array<{ origIdx: number; item: ParallelFileInput }>> = Array.from(
    { length: numWorkers },
    () => []
  );
  const bucketSizes = new Float64Array(numWorkers);
  const sortedIdx = files
    .map((f, i) => ({ i, len: f.content.length }))
    .sort((a, b) => b.len - a.len);
  for (const { i, len } of sortedIdx) {
    let best = 0;
    for (let w = 1; w < numWorkers; w += 1) {
      if (bucketSizes[w]! < bucketSizes[best]!) best = w;
    }
    buckets[best]!.push({ origIdx: i, item: files[i]! });
    bucketSizes[best]! += len + 1;
  }

  const activeBuckets = buckets.filter((b) => b.length > 0);
  const workers = ensureWorkerPool(workerPath, activeBuckets.length);
  const out = new Array<FileAstAnalysis>(files.length);

  await Promise.all(
    activeBuckets.map((bucket, idx) => {
      const pw = workers[idx]!;
      const id = nextJobId++;
      return new Promise<void>((resolvePromise, rejectPromise) => {
        pw.pending.set(id, {
          resolve: (results) => {
            for (let k = 0; k < bucket.length; k += 1) {
              out[bucket[k]!.origIdx] = results[k]!;
            }
            resolvePromise();
          },
          reject: rejectPromise,
        });
        pw.worker.ref();
        pw.worker.postMessage({ id, batch: bucket.map((b) => b.item) });
      }).finally(() => {
        if (pw.pending.size === 0) pw.worker.unref();
      });
    })
  );

  return out;
}
