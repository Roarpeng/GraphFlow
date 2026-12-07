/**
 * GraphFlow 3.1 — Strategic Pillar 1: Zero-Cold-Start Git History &
 * Cross-Language Temporal Coupling Miner (`src/git-miner.ts`)
 *
 * Solves the cold-start problem on existing repositories and discovers implicit
 * cross-language couplings that static AST imports cannot see (e.g. `.proto` <-> `.go`,
 * `.sql` <-> `.py`, `.cpp` <-> `.cs`, config <-> implementation, source <-> test).
 *
 * Scans `git log` commit history in <150ms, filters out bulk formatting mega-commits,
 * and computes pairwise Temporal Coupling confidence:
 *   P(B | A) = Commits(A ∩ B) / Commits(A)
 *
 * v5 adds the git half of candidate rule mining (`audit-repo --mine-rules`): the fix
 * commits of a window, and the lines they removed and added. Reading the history is all
 * that happens here; judging the lines is `audit-repo.ts`.
 */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export interface GitCoChangePair {
  fileA: string;
  fileB: string;
  coCommitCount: number;
  commitsA: number;
  commitsB: number;
  /** Max directional conditional probability max(P(B|A), P(A|B)), 0..1 */
  confidence: number;
}

export interface GitHotspot {
  file: string;
  commitCount: number;
}

export interface GitMiningResult {
  commitsScanned: number;
  coChangePairs: GitCoChangePair[];
  hotspots: GitHotspot[];
  /** Commits per file for every file seen, not only the hotspots. */
  fileCommits: Record<string, number>;
}

export interface GitMineOptions {
  maxCommits?: number;
  maxFilesPerCommit?: number;
  minCoCommits?: number;
  minConfidence?: number;
  /** Only commits from the last `days` days are mined (`git log --since`). */
  days?: number;
}

const IGNORED_PATH_PREFIXES = [
  "node_modules/",
  "dist/",
  "build/",
  ".git/",
  ".graphflow/",
  "coverage/",
];

const IGNORED_FILENAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "go.sum",
  "poetry.lock",
]);

function isTrackableRepoFile(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").trim();
  if (!norm) return false;
  for (const prefix of IGNORED_PATH_PREFIXES) {
    if (norm.startsWith(prefix)) return false;
  }
  const base = norm.split("/").pop() ?? "";
  if (IGNORED_FILENAMES.has(base)) return false;
  return true;
}

/**
 * Parse raw `git log --name-only --pretty=format:COMMIT:%H` output into commit file sets.
 * Exported for deterministic unit testing as well as live git execution.
 */
export function parseGitLogCommitFiles(
  rawLog: string,
  maxFilesPerCommit = 20
): string[][] {
  const commits: string[][] = [];
  let current: Set<string> | null = null;

  for (const rawLine of rawLog.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("COMMIT:")) {
      if (current && current.size >= 1 && current.size <= maxFilesPerCommit) {
        commits.push(Array.from(current).sort());
      }
      current = new Set<string>();
      continue;
    }
    if (current && isTrackableRepoFile(line)) {
      current.add(line.replace(/\\/g, "/"));
    }
  }
  if (current && current.size >= 1 && current.size <= maxFilesPerCommit) {
    commits.push(Array.from(current).sort());
  }
  return commits;
}

/**
 * Compute temporal coupling pairs and hotspots from a list of commit file sets.
 */
export function computeTemporalCouplingFromCommits(
  commits: string[][],
  options: GitMineOptions = {}
): GitMiningResult {
  const minCoCommits = options.minCoCommits ?? 2;
  const minConfidence = options.minConfidence ?? 0.5;

  const fileCounts = new Map<string, number>();
  const pairCounts = new Map<string, { fileA: string; fileB: string; count: number }>();

  for (const files of commits) {
    for (const f of files) {
      fileCounts.set(f, (fileCounts.get(f) ?? 0) + 1);
    }
    if (files.length < 2) continue;
    for (let i = 0; i < files.length; i++) {
      for (let j = i + 1; j < files.length; j++) {
        const a = files[i]!;
        const b = files[j]!;
        const key = `${a}||${b}`;
        const entry = pairCounts.get(key) ?? { fileA: a, fileB: b, count: 0 };
        entry.count += 1;
        pairCounts.set(key, entry);
      }
    }
  }

  const coChangePairs: GitCoChangePair[] = [];
  for (const [, pair] of pairCounts) {
    if (pair.count < minCoCommits) continue;
    const commitsA = fileCounts.get(pair.fileA) ?? pair.count;
    const commitsB = fileCounts.get(pair.fileB) ?? pair.count;
    const confAB = pair.count / Math.max(1, commitsA);
    const confBA = pair.count / Math.max(1, commitsB);
    const confidence = Number(Math.max(confAB, confBA).toFixed(2));
    if (confidence < minConfidence) continue;
    coChangePairs.push({
      fileA: pair.fileA,
      fileB: pair.fileB,
      coCommitCount: pair.count,
      commitsA,
      commitsB,
      confidence,
    });
  }

  coChangePairs.sort(
    (x, y) => y.coCommitCount - x.coCommitCount || y.confidence - x.confidence
  );

  const hotspots: GitHotspot[] = Array.from(fileCounts.entries())
    .map(([file, commitCount]) => ({ file, commitCount }))
    .sort((a, b) => b.commitCount - a.commitCount)
    .slice(0, 15);

  return {
    commitsScanned: commits.length,
    coChangePairs: coChangePairs.slice(0, 50),
    hotspots,
    fileCommits: Object.fromEntries([...fileCounts.entries()].sort((a, b) => b[1] - a[1])),
  };
}

/**
 * Scan repository `git log` history to extract Zero-Cold-Start Temporal Coupling pairs and hotspots.
 */
export function mineGitCoChangeHistory(
  rootDir: string,
  options: GitMineOptions = {}
): GitMiningResult {
  if (!existsSync(join(rootDir, ".git"))) {
    return { commitsScanned: 0, coChangePairs: [], hotspots: [], fileCommits: {} };
  }
  const maxCommits = options.maxCommits ?? 300;
  const maxFilesPerCommit = options.maxFilesPerCommit ?? 20;
  const days = options.days !== undefined && Number.isFinite(options.days) && options.days > 0 ? Math.trunc(options.days) : undefined;
  try {
    // argv-array spawn (no shell): interpolated values can never become
    // command syntax.
    const rawLog = execFileSync(
      "git",
      [
        "log",
        "-n",
        String(maxCommits),
        ...(days !== undefined ? [`--since=${days} days ago`] : []),
        "--name-only",
        "--pretty=format:COMMIT:%H",
      ],
      {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      }
    ) as string;
    const commits = parseGitLogCommitFiles(rawLog, maxFilesPerCommit);
    return computeTemporalCouplingFromCommits(commits, options);
  } catch {
    return { commitsScanned: 0, coChangePairs: [], hotspots: [], fileCommits: {} };
  }
}

/**
 * Fetch a compact summary of recent human commits touching `relPath` (for Circuit Breaker rescue packets).
 */
export function getRecentFileGitDiff(
  rootDir: string,
  relPath: string,
  maxCommits = 2
): string {
  if (!existsSync(join(rootDir, ".git"))) return "";
  try {
    // argv-array spawn (no shell): the path is one argv element, immune to
    // quote-escape and shell metacharacter injection.
    const raw = execFileSync(
      "git",
      ["log", "-n", String(maxCommits), "--oneline", "-p", "--", relPath],
      {
        cwd: rootDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3_000,
      }
    ) as string;
    const lines = raw
      .split(/\r?\n/)
      .filter(
        (l) =>
          /^[0-9a-f]{7,}\s/.test(l) ||
          l.startsWith("@@") ||
          (l.startsWith("+") && !l.startsWith("+++")) ||
          (l.startsWith("-") && !l.startsWith("---"))
      )
      .slice(0, 30);
    return lines.length > 0
      ? `// [Recent Git History for ${relPath}]\n` + lines.map((l) => `//   ${l}`).join("\n")
      : "";
  } catch {
    return "";
  }
}

// ── Fix commits (candidate rule mining) ───────────────────────────────────────────

/** One changed source file of one fix commit: the lines it took out and the lines it put in. */
export interface FixPatch {
  hash: string;
  file: string;
  removed: string[];
  added: string[];
}

/** Mirrors `SUPPORTED_SOURCE_EXTS` in `ast-engine.ts`; this module stays free of the AST. */
const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".pyi", ".go", ".rs", ".c", ".h", ".cc", ".cpp", ".hpp", ".cxx", ".hxx", ".cs",
]);

const isSourceFile = (relPath: string): boolean => SOURCE_EXTENSIONS.has((relPath.match(/\.[^.\\/]+$/) ?? [""])[0]!.toLowerCase());

/**
 * A subject that announces a repair: conventional `fix:` / `fix(scope):`, a `[fix]` tag,
 * a leading "Fix/Fixed/Fixes/Bugfix/Hotfix/Patch", or 中文「修复」「修正」「热修」.
 */
export function isFixSubject(subject: string): boolean {
  return /^(?:fix(?:es|ed)?|bugfix|hotfix|patch)\b/i.test(subject) || /^\[(?:fix|bug|hotfix|patch)\]/i.test(subject) || /修复|修正|热修/.test(subject);
}

/**
 * Parse `git show --patch -U0` output into per-file removed/added lines. A commit that
 * touched more than `maxFilesPerCommit` source files is not a repair of one thing: its
 * files beyond that limit are not read.
 */
export function parseFixPatches(rawLog: string, maxFilesPerCommit = 10): FixPatch[] {
  const patches: FixPatch[] = [];
  let hash = "";
  let isFix = false;
  let filesInCommit = 0;
  let current: FixPatch | undefined;
  for (const rawLine of rawLog.split(/\r?\n/)) {
    if (rawLine.startsWith("COMMIT:")) {
      current = undefined;
      const tab = rawLine.indexOf("\t");
      hash = rawLine.slice(7, tab < 0 ? undefined : tab);
      isFix = /^[0-9a-f]{40}$/.test(hash) && isFixSubject(tab < 0 ? "" : rawLine.slice(tab + 1));
      filesInCommit = 0;
      continue;
    }
    if (!isFix) continue;
    if (rawLine.startsWith("diff --git ")) {
      current = undefined;
      const file = rawLine.match(/^diff --git a\/(\S+) b\/(\S+)$/)?.[2]?.replace(/\\/g, "/");
      if (!file || !isTrackableRepoFile(file) || !isSourceFile(file)) continue;
      filesInCommit += 1;
      if (filesInCommit > maxFilesPerCommit) continue;
      current = { hash, file, removed: [], added: [] };
      patches.push(current);
      continue;
    }
    if (!current) continue;
    if (rawLine.startsWith("+++") || rawLine.startsWith("---")) continue;
    if (rawLine.startsWith("-")) current.removed.push(rawLine.slice(1));
    else if (rawLine.startsWith("+")) current.added.push(rawLine.slice(1));
  }
  return patches;
}

/**
 * Fix commits with the lines they removed and added, per source file. Merge commits are
 * left out on purpose: their diff is a whole branch, not one repair. A repository without
 * history, or with merge commits only, yields nothing.
 *
 * Two reads: the subjects of the recent non-merge commits, then the patches of exactly
 * the commits `isFixSubject` keeps (passed by full hash, so no history beyond them is read).
 */
export function readFixCommitPatches(
  rootDir: string,
  options: GitMineOptions & { maxFilesPerCommit?: number } = {}
): FixPatch[] {
  if (!existsSync(join(rootDir, ".git"))) return [];
  const maxCommits = options.maxCommits ?? 120;
  const days = options.days !== undefined && Number.isFinite(options.days) && options.days > 0 ? Math.trunc(options.days) : undefined;
  const since = days !== undefined ? [`--since=${days} days ago`] : [];
  // argv-array spawn (no shell): interpolated values can never become command syntax.
  const run = (args: string[]): string =>
    execFileSync("git", args, {
      cwd: rootDir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 20_000, maxBuffer: 64 * 1024 * 1024,
    }) as string;
  try {
    const subjects = run(["log", "--no-merges", "-n", String(maxCommits * 6), ...since, "--pretty=format:COMMIT:%H%x09%s"]);
    const hashes = subjects.split(/\r?\n/)
      .filter((line) => line.startsWith("COMMIT:"))
      .map((line) => line.slice(7).split("\t", 2))
      .filter(([hash, subject]) => /^[0-9a-f]{40}$/.test(hash ?? "") && isFixSubject(subject ?? ""))
      .map(([hash]) => hash!)
      .slice(0, maxCommits);
    if (hashes.length === 0) return [];
    return parseFixPatches(
      run(["show", "--patch", "-U0", "--no-color", "--no-ext-diff", "--pretty=format:COMMIT:%H%x09%s", ...hashes]),
      options.maxFilesPerCommit ?? 10,
    );
  } catch {
    return [];
  }
}
