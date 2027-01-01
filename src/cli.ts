#!/usr/bin/env node
import { runV5Cli } from "./v5/solve-cli.js";
/**
 * GraphFlow 3.1 — Pure Token-First Surgical CLI (`src/cli.ts`)
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  detectInstalledAgents,
  getAgentRegistrationStatus,
  installAllAgents,
  uninstallAllAgents,
  type AgentRegistrationStatus,
} from "./agent-installer.js";
import {
  interceptPostToolUse,
  interceptPreToolUse,
  interceptUserPromptSubmit,
} from "./host-interceptor.js";
import { DEFAULT_FLYWHEEL_TTL_DAYS, inspectFlywheel, pruneFlywheel } from "./flywheel.js";
import { PACKAGE_VERSION } from "./version.js";
import { executeToolCallWithEscalation, executeV3ToolCall } from "./mcp-tools.js";
import { recordActiveWorkspace } from "./slicer.js";
import {
  TASK_PROMOTION_USES,
  appendInstructionLogEntry,
  findTask,
  formatHarvestReport,
  formatTaskDetails,
  formatTaskHelp,
  formatTaskSummary,
  harvestInstructionLog,
  listTasks,
  recordTaskUse,
  runTask,
} from "./task-reflector.js";
import { isTreeSitterAvailable } from "./tree-sitter-engine.js";
import {
  bootstrapRepositoryImmuneSystem,
  immunizeRepository,
} from "./immune-system.js";
import {
  buildHandoffCapsule,
  clearBranchSessionState,
  exportHandoffCapsule,
  formatHandoffCapsuleText,
  harvestTranscriptIntent,
  importHandoffCapsule,
  listActiveAgentLeases,
  recordSessionCheckpoint,
  recordSessionDeadEnd,
} from "./session-bus.js";

const requireFromCli = createRequire(__filename);

/** v5 change-gate commands, handled by `gate-cli.ts` (imported lazily in `main()`). */
const GATE_COMMANDS: ReadonlySet<string> = new Set([
  "policy",
  "verify-ledger",
  "verify-pr",
  "audit-repo",
  "recover",
  "rollback",
]);

function readFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

interface ParsedFlagArgs {
  positionals: string[];
  values: Map<string, string>;
  multiValues: Map<string, string[]>;
  flags: Set<string>;
}

/**
 * Small deterministic argv tokenizer shared by `read`, `exec`, `uninstall`, and
 * `task`. Value flags consume their next token (`--root <dir>` as well as
 * `--root=<dir>`), a bare `--` terminates flag parsing, and any other
 * `-`-prefixed token is treated as a flag. Repeated value flags are preserved
 * in `multiValues` (e.g. `--step a --step b`). Only real positionals are
 * returned, so a flag value can never leak into the command/targets list.
 */
function parseFlagArgs(args: string[], valueFlags: readonly string[]): ParsedFlagArgs {
  const valueFlagSet = new Set(valueFlags);
  const positionals: string[] = [];
  const values = new Map<string, string>();
  const multiValues = new Map<string, string[]>();
  const flags = new Set<string>();

  const recordValue = (name: string, value: string): void => {
    values.set(name, value);
    const existing = multiValues.get(name);
    if (existing) existing.push(value);
    else multiValues.set(name, [value]);
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (valueFlagSet.has(arg)) {
      const value = args[i + 1];
      if (value !== undefined) {
        recordValue(arg, value);
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 2) {
        const name = arg.slice(0, eq);
        if (valueFlagSet.has(name)) {
          recordValue(name, arg.slice(eq + 1));
          continue;
        }
      }
      flags.add(arg);
      continue;
    }
    if (arg.startsWith("-") && arg !== "-") {
      flags.add(arg);
      continue;
    }
    positionals.push(arg);
  }

  return { positionals, values, multiValues, flags };
}

export interface ParsedExecArgs {
  cmd: string;
  run: boolean;
  rootDir?: string;
  planOnly?: boolean;
  verifyLevel?: string;
  overrideFailureStop?: boolean;
  overrideReason?: string;
}

/**
 * Parse `graphflow exec [cmd...] [--run] [--root <dir>] [-- <cmd...>]`.
 * Defaults to the impacted-test router (`affected-tests`) when no positional
 * command is supplied. Use `--` to forward flags to the wrapped command.
 */
export function parseExecArgs(args: string[], defaultCmd = "affected-tests"): ParsedExecArgs {
  const parsed = parseFlagArgs(args, ["--root", "--verify-level", "--override-reason"]);
  const rootDir = parsed.values.get("--root");
  return {
    cmd: parsed.positionals.length > 0 ? parsed.positionals.join(" ") : defaultCmd,
    run: parsed.flags.has("--run"),
    ...(parsed.flags.has("--plan-only") ? { planOnly: true } : {}),
    ...(parsed.values.get("--verify-level") ? { verifyLevel: parsed.values.get("--verify-level")! } : {}),
    ...(parsed.flags.has("--override-failure-stop") ? { overrideFailureStop: true } : {}),
    ...(parsed.values.get("--override-reason") ? { overrideReason: parsed.values.get("--override-reason")! } : {}),
    ...(rootDir !== undefined ? { rootDir } : {}),
  };
}

export interface ParsedUninstallArgs {
  agentIds?: string[];
  all: boolean;
  rootDir?: string;
}

function splitCsv(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Parse `graphflow uninstall [--agents <id1,id2>] [--all] [--root <dir>]`.
 * With neither `--agents` nor `--all` the CLI uninstalls detected agents only.
 */
export function parseUninstallArgs(args: string[]): ParsedUninstallArgs {
  const parsed = parseFlagArgs(args, ["--agents", "--root"]);
  const agentsCsv = parsed.values.get("--agents");
  const agentIds = agentsCsv === undefined ? [] : splitCsv(agentsCsv);
  const rootDir = parsed.values.get("--root");
  return {
    ...(agentIds.length > 0 ? { agentIds } : {}),
    all: parsed.flags.has("--all"),
    ...(rootDir !== undefined ? { rootDir } : {}),
  };
}

export interface ParsedReadArgs {
  targets: string[];
  q?: string;
  skeleton: boolean;
  dedup: boolean;
  rootDir?: string;
  detail?: string;
  maxOutputTokens?: number;
  sinceReceipt?: string;
  cursor?: string;
}

/** Parse `graphflow read [targets...] [-q <query>] [--skeleton] [--dedup]`. */
export function parseReadArgs(args: string[]): ParsedReadArgs {
  const parsed = parseFlagArgs(args, ["-q", "--query", "--root", "--detail", "--max-output-tokens", "--since-receipt", "--cursor"]);
  const q = parsed.values.get("-q") ?? parsed.values.get("--query");
  const rootDir = parsed.values.get("--root");
  return {
    targets: parsed.positionals,
    ...(q !== undefined ? { q } : {}),
    skeleton: parsed.flags.has("--skeleton"),
    dedup: parsed.flags.has("--dedup"),
    ...(parsed.values.get("--detail") ? { detail: parsed.values.get("--detail")! } : {}),
    ...(parsed.values.get("--max-output-tokens") ? { maxOutputTokens: Number(parsed.values.get("--max-output-tokens")) } : {}),
    ...(parsed.values.get("--since-receipt") ? { sinceReceipt: parsed.values.get("--since-receipt")! } : {}),
    ...(parsed.values.get("--cursor") ? { cursor: parsed.values.get("--cursor")! } : {}),
    ...(rootDir !== undefined ? { rootDir } : {}),
  };
}

export interface ParsedTaskArgs {
  subcommand: string;
  target?: string;
  instruction?: string;
  steps: string[];
  args: string[];
  json: boolean;
  rootDir?: string;
  logPath?: string;
}

/**
 * Parse `graphflow task <list|show|record|run|log|harvest> ...`:
 *   task list [--json]
 *   task show <id|instruction> [--json]
 *   task record "<instruction>" --step "<cmd>" [--step ...] [--steps ...] [--args ...] [--json]
 *   task run <id|instruction> [args...] [--args ...] [--json]
 *   task log "<instruction>" --step "<cmd>" [--log <path>]   (append to JSONL only)
 *   task harvest [--log <path>] [--json]                     (promote repeated log entries)
 * `--root <dir>` is honored by every subcommand; `--steps` is an alias for
 * another `--step` value; `--log` overrides `.graphflow/instruction-log.jsonl`
 * (must stay inside the workspace).
 */
export function parseTaskArgs(args: string[]): ParsedTaskArgs {
  const parsed = parseFlagArgs(args, ["--root", "--step", "--steps", "--args", "--log"]);
  const subcommand = (parsed.positionals[0] ?? "list").trim().toLowerCase();
  const positionals = parsed.positionals.slice(1);
  const rootDir = parsed.values.get("--root");
  const logPath = parsed.values.get("--log");
  const steps = [
    ...(parsed.multiValues.get("--step") ?? []),
    ...(parsed.multiValues.get("--steps") ?? []),
  ];
  const extraArgs = parsed.multiValues.get("--args") ?? [];
  const json = parsed.flags.has("--json");
  const common = {
    subcommand,
    json,
    ...(rootDir !== undefined ? { rootDir } : {}),
    ...(logPath !== undefined ? { logPath } : {}),
  };

  if (subcommand === "record" || subcommand === "log") {
    return { ...common, instruction: positionals.join(" ").trim(), steps, args: extraArgs };
  }
  if (subcommand === "run") {
    return {
      ...common,
      target: (positionals[0] ?? "").trim(),
      steps: [],
      args: [...positionals.slice(1), ...extraArgs],
    };
  }
  if (subcommand === "show") {
    return { ...common, target: positionals.join(" ").trim(), steps: [], args: [] };
  }
  return { ...common, steps: [], args: [] };
}

export interface ParsedReflectArgs {
  instruction: string;
  args: string[];
  json: boolean;
  rootDir?: string;
}

export interface ParsedFlywheelArgs {
  prune: boolean;
  /** TTL in days; `NaN` signals an invalid `--ttl-days` value (main rejects it). */
  ttlDays: number;
  rootDir?: string;
}

/**
 * Parse `graphflow flywheel [--prune] [--ttl-days N] [--root <dir>]`.
 * `ttlDays` defaults to 30 and is `NaN` when `--ttl-days` is not a positive
 * finite number, so the caller can fail with a usage error instead of
 * silently pruning everything (or nothing).
 */
export function parseFlywheelArgs(args: string[]): ParsedFlywheelArgs {
  const parsed = parseFlagArgs(args, ["--root", "--ttl-days"]);
  const rootDir = parsed.values.get("--root");
  const ttlRaw = parsed.values.get("--ttl-days");
  const ttlParsed = ttlRaw === undefined ? undefined : Number(ttlRaw);
  const ttlDays =
    ttlParsed === undefined
      ? DEFAULT_FLYWHEEL_TTL_DAYS
      : Number.isFinite(ttlParsed) && ttlParsed > 0
        ? ttlParsed
        : Number.NaN;
  return {
    prune: parsed.flags.has("--prune"),
    ttlDays,
    ...(rootDir !== undefined ? { rootDir } : {}),
  };
}

/** Parse `graphflow reflect "<instruction>" [args...] [--root <dir>] [--json]`. */
export function parseReflectArgs(args: string[]): ParsedReflectArgs {
  const parsed = parseFlagArgs(args, ["--root"]);
  const instruction = (parsed.positionals[0] ?? "").trim();
  const rootDir = parsed.values.get("--root");
  return {
    instruction,
    args: parsed.positionals.slice(1),
    json: parsed.flags.has("--json"),
    ...(rootDir !== undefined ? { rootDir } : {}),
  };
}

/**
 * One-line `graphflow status` entry, e.g.
 * `[MCP ✓] [Skill ✓] [Rule -] [Hook ✓] Cursor (cursor)`.
 * `-` means "not registered" or "this host has no such surface".
 */
export function formatRegistrationStatusLine(status: AgentRegistrationStatus): string {
  const mark = (value: boolean | undefined): string => (value ? "✓" : "-");
  return (
    `[MCP ${mark(status.mcp)}] [Skill ${mark(status.skill)}] ` +
    `[Rule ${mark(status.rule)}] [Hook ${mark(status.hook)}] ` +
    `${status.name} (${status.id})`
  );
}

function printUsage(): void {
  console.log(
    [
      `GraphFlow v${PACKAGE_VERSION} — Token-First Surgical Code Engine`,
      "",
      "Usage:",
      "  graphflow install [--workspace] [--agents <id1,id2>] [--no-prune]",
      "  graphflow uninstall [--agents <id1,id2>] [--all] [--root <dir>]",
      "  graphflow status [--agents <id1,id2>] [--all]",
      "  graphflow doctor parsers [--strict] | graphflow parsers",
      "  graphflow read [targets...] [-q <query>] [--skeleton] [--dedup]",
      "  graphflow edit <file> [--symbol <sym>] [--new <code>] [--rename <newName>]",
      "  graphflow exec [cmd] [--run] [--root <dir>] [-- <cmd...>]",
      "  graphflow macro <list|run|mine|mine-git|save> [id] [args...]",
      "  graphflow task <list|show|record|run|log|harvest> [--step <cmd>] [--log <path>] [--json] [--root <dir>]",
      '  graphflow reflect "<instruction>" [args...] [--json] [--root <dir>]',
      "  graphflow flywheel [--prune] [--ttl-days N] [--root <dir>]",
      "  graphflow hook <pre-tool|post-tool|user-prompt|session-end|pre-compact> [--protocol generic|cursor|gemini] [--deny-exit]",
      "  graphflow policy [check|explain|invariants] [--file <path>] [--symbol <sym>] [--command <cmd>] [--root <dir>]",
      "  graphflow init [--strict] [--ci] [--git-hook] [--all] [--dry-run] [--days <n>] [--json] [--root <dir>]",
      "  graphflow immunize [--apply] [--days <n>] [--min-evidence <n>] [--json] [--root <dir>]",
      "  graphflow handoff <show|checkpoint|dead-end|agents|export|import|harvest|clear> [options] [--root <dir>]",
      "  graphflow recover [--root <dir>]",
      "  graphflow rollback --last | <transaction-id> [--force] [--root <dir>]",
      "  graphflow verify-ledger [--json] [--root <dir>]",
      "  graphflow verify-pr --base <ref> [--head <ref>] [--run-tests] [--no-cache]",
      "                      [--format text|md|json|sarif] [--out-md <file>] [--out-sarif <file>] [--out-json <file>]",
      "  graphflow audit-repo [--days <n>] [--json] [--out <file.md>] [--out-html <file>] [--root <dir>]",
      "  graphflow audit-repo --mine-rules [--days <n>] [--json] [--root <dir>]",
      "  graphflow version | help",
      "",
      "Notes:",
      "  uninstall without flags removes detected agents only; --all removes every profile.",
      "  exec defaults to affected-tests and forwards everything after `--` to the command.",
      "  task/reflect: recording the same instruction twice compiles a local .mjs runner;",
      "  the 3rd use runs it with no LLM/network. Use `--step` once per shell step to record.",
      "  task log/harvest: append to .graphflow/instruction-log.jsonl (e.g. from a shell wrapper or",
      "  DSH skill) then harvest to promote repeated instructions; `task harvest` is incremental.",
      "  flywheel: session-journal health check; --prune removes pending-episode entries older",
      "  than --ttl-days (default 30). Other kinds and unparsable lines are always kept.",
      "  hook pre-tool --deny-exit: report a repository-policy denial as exit code 2 + stderr",
      "  (hosts that read exit codes) instead of the JSON permissionDecision on stdout.",
      "  policy: the repository policy is graphflow.policy.json at the repo root (JSONC);",
      "  missing file = advisory defaults, strict + unparseable = fail closed.",
      "  verify-ledger: recompute the local evidence-ledger hash chain (exit 1 = broken).",
      "  verify-pr: the CI trust anchor; judges a pull request with the BASE-branch policy.",
      "  exit 0 pass, 1 strict gate failure, 2 could not verify. Advisory never returns 1.",
      "  audit-repo: offline report of where a change lands hardest and what has no test.",
      "  audit-repo --mine-rules: candidate invariants from fix commits and co-change pairs;",
      "  advice only, nothing is written (stdout stays empty when there is no candidate).",
      "  policy invariants: run the policy's invariant rules on the working tree, rule by rule",
      "  (exit 1 = a violation on this tree); a rule may block in CI only after it reads OK on main.",
      "  init: write graphflow.policy.json from the AST and the fix commits, advisory unless --strict;",
      "  a candidate rule runs on the working tree first and one it violates is left out.",
      "  --ci adds .github/workflows/graphflow-gate.yml, --git-hook a pre-push hook, --all both.",
      "  immunize: turn fix commits into rules and report the dead-ends of the session bus;",
      "  a preview until --apply.",
      "  handoff: the session bus of this branch (goal, decisions, dead-ends, agents editing it);",
      "  the host hooks record to it themselves. GRAPHFLOW_SESSION_HANDOFF=0 switches it off.",
    ].join("\n")
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0]?.trim() ?? "help";
  const rest = argv.slice(1);
  const rootDir = readFlag(rest, "--root") ?? process.cwd();

  if (cmd === "v5") {
    const code = await runV5Cli(argv.slice(1));
    process.exitCode = code;
    return;
  }

  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    console.log(PACKAGE_VERSION);
    return;
  }

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    printUsage();
    return;
  }

  // v5 change-gate commands live in gate-cli.ts and are imported lazily, so every other
  // command keeps its cold start.
  if (GATE_COMMANDS.has(cmd)) {
    const { runGateCli } = await import("./gate-cli.js");
    process.exitCode = await runGateCli(cmd, rest, rootDir);
    return;
  }

  // `init` is the repository immune system (further down), not a second name for the installer.
  if (cmd === "install") {
    recordActiveWorkspace(rootDir);
    const includeWorkspace = rest.includes("--workspace") || rest.includes("--all");
    const agentsCsv = readFlag(rest, "--agents");
    const agentIds = agentsCsv
      ? agentsCsv
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const report = installAllAgents({
      workspaceRoot: rootDir,
      includeWorkspace,
      ...(agentIds ? { agentIds } : {}),
      ...(rest.includes("--no-prune") ? { pruneLegacy: false } : {}),
    });
    // An unknown --agents id must not look like a successful install.
    if (agentIds && report.results.length === 0) {
      console.error(
        `ERR [unknown-agent] none of --agents ${agentIds.join(",")} matched a known profile.`
      );
      process.exitCode = 1;
      return;
    }
    const mcpCount = report.results.filter((r) => r.category === "mcp" && r.status !== "error").length;    const skillCount = report.results.filter((r) => r.category === "skill" && r.status !== "error").length;
    const ruleCount = report.results.filter((r) => r.category === "rule" && r.status !== "error").length;
    const hookCount = report.results.filter((r) => r.category === "hook" && r.status !== "error").length;
    console.log(
      `GraphFlow v${PACKAGE_VERSION} installed across ${report.detectedAgents.length} detected agent(s): ` +
        `MCP=${mcpCount}, Skills=${skillCount}, Rules=${ruleCount}, Hooks=${hookCount}`
    );
    for (const item of report.results) {
      const suffix = item.message ? ` — ${item.message}` : "";
      console.log(
        `  [${item.status.toUpperCase()}] (${item.category}) ${item.agentName} -> ${item.targetPath}${suffix}`
      );
    }
    if (report.results.some((r) => r.status === "error")) process.exitCode = 1;
    return;
  }

  if (cmd === "uninstall") {
    const parsed = parseUninstallArgs(rest);
    const removed = uninstallAllAgents({
      workspaceRoot: parsed.rootDir ?? rootDir,
      ...(parsed.agentIds ? { agentIds: parsed.agentIds } : {}),
      ...(parsed.all ? { all: true } : {}),
    });
    console.log(`GraphFlow v${PACKAGE_VERSION} uninstalled (${removed.length} item(s) removed).`);
    for (const item of removed) {
      const suffix = item.message ? ` — ${item.message}` : "";
      console.log(
        `  [${item.status.toUpperCase()}] (${item.category}) ${item.agentName} -> ${item.targetPath}${suffix}`
      );
    }
    if (removed.some((r) => r.status === "error")) process.exitCode = 1;
    return;
  }

  if ((cmd === "doctor" && rest[0] === "parsers") || cmd === "parsers") {
    const grammarPackages: Array<[string, string]> = [
      ["python", "tree-sitter-python"],
      ["go", "tree-sitter-go"],
      ["rust", "tree-sitter-rust"],
      ["c", "tree-sitter-c"],
      ["cpp", "tree-sitter-cpp"],
      ["csharp", "tree-sitter-c-sharp"],
    ];
    const packageVersion = (name: string): string | undefined => {
      try {
        const pkgPath = requireFromCli.resolve(`${name}/package.json`);
        const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string };
        return pkg.version;
      } catch {
        return undefined;
      }
    };
    const available = isTreeSitterAvailable();
    const envValue = process.env.GRAPHFLOW_TREE_SITTER;
    console.log(`GraphFlow v${PACKAGE_VERSION} — parser backends`);
    console.log(`  TS/JS: @babel/parser (engine "babel")`);
    console.log(`  tree-sitter core: ${packageVersion("tree-sitter") ?? "NOT INSTALLED"}`);
    for (const [family, pkg] of grammarPackages) {
      const version = packageVersion(pkg);
      console.log(`  ${family.padEnd(7)} ${pkg}: ${version ?? "NOT INSTALLED"}`);
    }
    console.log(
      `  default engine: ${
        envValue === "0"
          ? "structural (GRAPHFLOW_TREE_SITTER=0)"
          : available
            ? "tree-sitter"
            : "structural (tree-sitter unavailable)"
      }`
    );
    if (!available) {
      console.log(
        "  hint: install the optional native grammars (`npm install`) or keep using the structural fallback."
      );
      if (rest.includes("--strict")) process.exitCode = 1;
    }
    return;
  }

  if (cmd === "status" || cmd === "doctor") {
    recordActiveWorkspace(rootDir);
    const agentsCsv = readFlag(rest, "--agents");
    const agentIds = agentsCsv
      ? agentsCsv
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const all = rest.includes("--all");
    const detected = detectInstalledAgents();
    const statuses = getAgentRegistrationStatus({
      ...(agentIds?.length ? { agentIds } : {}),
      ...(all ? { all: true } : {}),
    });
    console.log(
      `GraphFlow v${PACKAGE_VERSION} — Detected ${detected.length} coding agent(s): ` +
        (detected.map((d) => `${d.name} (${d.id})`).join(", ") || "none")
    );
    if (statuses.length === 0) {
      console.log("  No agent registrations in scope.");
    } else {
      for (const status of statuses) {
        console.log(`  ${formatRegistrationStatusLine(status)}`);
      }
    }
    return;
  }

  if (cmd === "hook") {
    const sub = rest[0]?.trim() ?? "pre-tool";
    let rawStdin = "";
    try {
      rawStdin = readFileSync(0, "utf8");
    } catch {
      rawStdin = "{}";
    }
    let payload: Record<string, unknown> = {};
    try {
      // `JSON.parse("null")` succeeds and yields `null`, and `"[]"`/`"1"` yield
      // non-objects: every later `payload.x` read then throws or silently reads
      // garbage. Hook payloads come from an external tool over a pipe, so only a
      // real object is treated as a payload.
      const parsed: unknown = JSON.parse(rawStdin || "{}");
      payload =
        typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : {};
    } catch {
      payload = {};
    }
    // The hook payload's cwd may be any subdirectory of the workspace; walk up
    // to the nearest ancestor that already owns a `.graphflow` store so events
    // land in the workspace root instead of spawning scattered stores.
    const resolveHookRoot = (startDir: string): string => {
      let dir = startDir;
      for (let i = 0; i < 6; i++) {
        if (existsSync(join(dir, ".graphflow"))) return dir;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
      return startDir;
    };
    const payloadWorkspaceRoot =
      Array.isArray(payload.workspace_roots) &&
      typeof payload.workspace_roots[0] === "string" &&
      payload.workspace_roots[0].trim()
        ? payload.workspace_roots[0].trim()
        : typeof payload.cwd === "string" && payload.cwd.trim()
          ? payload.cwd.trim()
          : rootDir;
    const hookRoot = resolveHookRoot(payloadWorkspaceRoot);
    recordActiveWorkspace(hookRoot);
    if (sub === "pre-tool" || sub === "PreToolUse" || sub === "preToolUse") {
      const res = interceptPreToolUse(
        payload as unknown as Parameters<typeof interceptPreToolUse>[0],
        { rootDir: hookRoot }
      );
      // Exit-code dialect for hosts that block on a non-zero status: a policy denial then
      // goes to stderr with exit code 2 instead of the JSON decision on stdout.
      if (res.action === "policy-deny" && rest.includes("--deny-exit")) {
        process.stderr.write(`${res.reason ?? "Blocked by the repository policy."}\n`);
        process.exitCode = 2;
        return;
      }
      process.stdout.write(`${JSON.stringify(res.hookProtocolOutput)}\n`);
      return;
    }
    if (sub === "post-tool" || sub === "PostToolUse" || sub === "postToolUse") {
      const res = interceptPostToolUse(
        payload as unknown as Parameters<typeof interceptPostToolUse>[0],
        { rootDir: hookRoot }
      );
      process.stdout.write(`${JSON.stringify(res.hookProtocolOutput)}\n`);
      return;
    }
    if (sub === "session-end" || sub === "SessionEnd" || sub === "pre-compact" || sub === "PreCompact") {
      const transcriptPath =
        typeof payload.transcript_path === "string" ? payload.transcript_path.trim() : "";
      const sessionId = typeof payload.session_id === "string" ? payload.session_id : undefined;
      if (transcriptPath) {
        harvestTranscriptIntent(hookRoot, transcriptPath, {
          ...(sessionId ? { sessionId } : {}),
        });
      }
      process.stdout.write(`${JSON.stringify({ decision: "allow" })}\n`);
      return;
    }
    if (sub === "user-prompt" || sub === "UserPromptSubmit" || sub === "prompt" || sub === "BeforeAgent") {
      // Prompt Reflex: hosts spell the prompt field differently (prompt /
      // user_prompt / input); --protocol picks the host's stdout dialect.
      const protocolRaw = readFlag(rest, "--protocol");
      const protocol = protocolRaw === "cursor" || protocolRaw === "gemini" ? protocolRaw : "generic";
      const rawPrompt = payload.prompt ?? payload.user_prompt ?? payload.input;
      const sessionId = typeof payload.session_id === "string" ? payload.session_id : undefined;
      const res = interceptUserPromptSubmit(
        {
          hook_event_name: "UserPromptSubmit",
          ...(typeof rawPrompt === "string" ? { prompt: rawPrompt } : {}),
          ...(typeof payload.cwd === "string" ? { cwd: payload.cwd } : {}),
          ...(sessionId !== undefined ? { session_id: sessionId } : {}),
        },
        { rootDir: hookRoot, ...(sessionId !== undefined ? { sessionId } : {}) }
      );
      if (res.action === "blocked") {
        if (protocol === "cursor") {
          process.stdout.write(
            `${JSON.stringify({ continue: false, user_message: res.summary ?? "" })}\n`
          );
        } else if (protocol === "gemini") {
          process.stdout.write(
            `${JSON.stringify({ decision: "deny", reason: res.summary ?? "" })}\n`
          );
        } else {
          // Generic dialect: stderr carries the summary, stdout stays empty, and
          // a non-zero exit code tells the host the prompt was consumed.
          process.stderr.write(`${res.summary ?? ""}\n`);
          process.exitCode = 2;
        }
        return;
      }
      if (res.action === "hint") {
        if (protocol === "cursor") {
          process.stdout.write("{}\n");
        } else if (protocol === "gemini") {
          process.stdout.write(
            `${JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "BeforeAgent",
                additionalContext: res.hint ?? "",
              },
            })}\n`
          );
        } else {
          process.stdout.write(
            `${JSON.stringify({
              hookSpecificOutput: {
                hookEventName: "UserPromptSubmit",
                additionalContext: res.hint ?? "",
              },
            })}\n`
          );
        }
        return;
      }
      // allow: print nothing in the generic dialect; JSON-speaking hosts get {}.
      if (protocol === "cursor" || protocol === "gemini") {
        process.stdout.write("{}\n");
      }
      return;
    }
    process.stdout.write("{}\n");
    return;
  }

  if (cmd === "read" || cmd === "gf-read") {
    const parsed = parseReadArgs(rest);
    const effectiveRoot = parsed.rootDir ?? rootDir;
    const res = await executeToolCallWithEscalation(
      "gf_read",
      {
        ...(parsed.targets.length > 0 ? { targets: parsed.targets } : {}),
        ...(parsed.q ? { q: parsed.q } : {}),
        skeleton: parsed.skeleton,
        dedup: parsed.dedup,
        ...(parsed.detail ? { detail: parsed.detail } : {}),
        ...(parsed.maxOutputTokens !== undefined ? { maxOutputTokens: parsed.maxOutputTokens } : {}),
        ...(parsed.sinceReceipt ? { sinceReceipt: parsed.sinceReceipt } : {}),
        ...(parsed.cursor ? { cursor: parsed.cursor } : {}),
        rootDir: effectiveRoot,
      },
      effectiveRoot
    );
    console.log(res.content[0]?.text ?? "");
    return;
  }

  if (cmd === "edit" || cmd === "gf-edit") {
    const file = rest[0] ?? "";
    const symbol = readFlag(rest, "--symbol");
    const newCode = readFlag(rest, "--new");
    const oldCode = readFlag(rest, "--old");
    const renameTo = readFlag(rest, "--rename");
    const mode = rest.includes("--prepare") ? "prepare" : readFlag(rest, "--proposal-id") ? "commit" : undefined;
    const proposalId = readFlag(rest, "--proposal-id");
    const expectedSha256 = readFlag(rest, "--expected-sha256");
    const policy = readFlag(rest, "--policy");
    const res = executeV3ToolCall(
      "gf_edit",
      {
        file,
        ...(symbol ? { symbol } : {}),
        ...(newCode !== undefined ? { newCode } : {}),
        ...(oldCode !== undefined ? { oldCode } : {}),
        ...(renameTo ? { renameTo } : {}),
        ...(mode ? { mode } : {}),
        ...(proposalId ? { proposalId } : {}),
        ...(expectedSha256 ? { expectedSha256 } : {}),
        ...(policy ? { policy } : {}),
        rootDir,
      },
      rootDir
    );
    console.log(res.content[0]?.text ?? "");
    return;
  }

  if (cmd === "exec" || cmd === "gf-exec") {
    const parsed = parseExecArgs(rest);
    const effectiveRoot = parsed.rootDir ?? rootDir;
    const res = executeV3ToolCall(
      "gf_exec",
      { cmd: parsed.cmd, run: parsed.run, rootDir: effectiveRoot,
        ...(parsed.planOnly ? { planOnly: true } : {}),
        ...(parsed.verifyLevel ? { verifyLevel: parsed.verifyLevel } : {}),
        ...(parsed.overrideFailureStop ? { overrideFailureStop: true } : {}),
        ...(parsed.overrideReason ? { overrideReason: parsed.overrideReason } : {}) },
      effectiveRoot
    );
    console.log(res.content[0]?.text ?? "");
    // A failed command must fail the CLI too, or CI reads a red run as green.
    const execExit = res.structuredContent?.exitCode;
    if (typeof execExit === "number" && execExit !== 0) process.exitCode = execExit;
    return;
  }

  if (cmd === "task" || cmd === "gf-task") {
    if (rest.includes("--help") || rest.includes("-h")) {
      console.log(formatTaskHelp());
      return;
    }
    const parsed = parseTaskArgs(rest);
    const effectiveRoot = parsed.rootDir ?? rootDir;
    const json = parsed.json;

    if (parsed.subcommand === "list") {
      const tasks = listTasks(effectiveRoot);
      if (json) {
        console.log(JSON.stringify({ rootDir: effectiveRoot, tasks }, null, 2));
        return;
      }
      if (tasks.length === 0) {
        console.log(
          "# Reflected Tasks (0 recorded yet — record the same instruction twice with --step to compile a local runner)"
        );
        return;
      }
      console.log(`# Reflected Tasks (${tasks.length}):`);
      for (const task of tasks) console.log(formatTaskSummary(task));
      return;
    }

    if (parsed.subcommand === "show") {
      const target = parsed.target ?? "";
      const tasks = listTasks(effectiveRoot);
      const byId = tasks.find((task) => task.id === target);
      const found = byId ?? (target ? findTask(effectiveRoot, target)?.record : undefined);
      if (!found) {
        console.error(`MISS [task-not-found] ${JSON.stringify(target)}`);
        process.exitCode = 1;
        return;
      }
      console.log(json ? JSON.stringify(found, null, 2) : formatTaskDetails(found));
      return;
    }

    if (parsed.subcommand === "record") {
      const instruction = parsed.instruction ?? "";
      if (!instruction) {
        console.error('ERR [task-record] Provide an instruction string: graphflow task record "<instruction>" --step "<cmd>"');
        process.exitCode = 1;
        return;
      }
      if (parsed.steps.length === 0) {
        console.error("ERR [task-record] Provide at least one --step \"<shell command>\" to record.");
        process.exitCode = 1;
        return;
      }
      try {
        const record = recordTaskUse(effectiveRoot, instruction, parsed.steps, {
          ...(parsed.args.length > 0 ? { args: parsed.args } : {}),
        });
        if (json) {
          console.log(JSON.stringify(record, null, 2));
          return;
        }
        console.log(
          `OK [task-recorded] id=${record.id} uses=${record.count}/${TASK_PROMOTION_USES} ` +
            `${record.scriptPath ? `compiled=${record.scriptPath}` : "not-compiled-yet"} ` +
            `instruction=${JSON.stringify(record.instructionRaw)}`
        );
      } catch (error) {
        console.error(`ERR [task-record] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
      return;
    }

    if (parsed.subcommand === "log") {
      const instruction = parsed.instruction ?? "";
      if (!instruction) {
        console.error('ERR [task-log] Provide an instruction string: graphflow task log "<instruction>" --step "<cmd>"');
        process.exitCode = 1;
        return;
      }
      if (parsed.steps.length === 0) {
        console.error('ERR [task-log] Provide at least one --step "<shell command>" to log.');
        process.exitCode = 1;
        return;
      }
      try {
        const entry = appendInstructionLogEntry(
          effectiveRoot,
          instruction,
          parsed.steps,
          parsed.logPath !== undefined ? { logPath: parsed.logPath } : {}
        );
        if (json) {
          console.log(JSON.stringify(entry, null, 2));
          return;
        }
        console.log(
          `OK [instruction-logged] at=${entry.at} log=${parsed.logPath ?? ".graphflow/instruction-log.jsonl"} ` +
            `(run \`graphflow task harvest\` to promote repeated instructions)`
        );
      } catch (error) {
        console.error(`ERR [task-log] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
      return;
    }

    if (parsed.subcommand === "harvest") {
      try {
        const report = harvestInstructionLog(
          effectiveRoot,
          parsed.logPath !== undefined ? { logPath: parsed.logPath } : {}
        );
        console.log(json ? JSON.stringify(report, null, 2) : formatHarvestReport(report));
      } catch (error) {
        console.error(`ERR [task-harvest] ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
      return;
    }

    if (parsed.subcommand === "run") {
      const target = parsed.target ?? "";
      if (!target) {
        console.error('ERR [task-run] Provide a reflected task id or instruction: graphflow task run "<id|instruction>" [args...]');
        process.exitCode = 1;
        return;
      }
      const result = runTask(effectiveRoot, target, parsed.args);
      console.log(json ? JSON.stringify(result, null, 2) : result.text);
      if (!result.hit || result.exitCode !== 0) process.exitCode = result.exitCode || 1;
      return;
    }

    console.error(
      `ERR [unknown-task-command] '${parsed.subcommand}'. Use list|show|record|run|log|harvest.`
    );
    process.exitCode = 1;
    return;
  }

  if (cmd === "reflect") {
    const parsed = parseReflectArgs(rest);
    const effectiveRoot = parsed.rootDir ?? rootDir;
    if (!parsed.instruction) {
      console.error('usage: graphflow reflect "<instruction>" [args...] [--json] [--root <dir>]');
      process.exitCode = 1;
      return;
    }
    const result = runTask(effectiveRoot, parsed.instruction, parsed.args);
    console.log(parsed.json ? JSON.stringify(result, null, 2) : result.text);
    if (!result.hit || result.exitCode !== 0) process.exitCode = result.exitCode || 1;
    return;
  }

  if (cmd === "flywheel") {
    const parsed = parseFlywheelArgs(rest);
    const effectiveRoot = parsed.rootDir ?? rootDir;
    if (!Number.isFinite(parsed.ttlDays) || parsed.ttlDays <= 0) {
      console.error(
        `ERR [flywheel] --ttl-days must be a positive number of days (got ${JSON.stringify(
          readFlag(rest, "--ttl-days") ?? "?"
        )}).`
      );
      process.exitCode = 1;
      return;
    }
    const report = inspectFlywheel(effectiveRoot, parsed.ttlDays);
    console.log(`GraphFlow v${PACKAGE_VERSION} — flywheel journal ${report.journalPath}`);
    if (!report.exists) {
      console.log("  journal: missing (nothing to inspect or prune)");
      return;
    }
    const statusDist = Object.keys(report.statusCounts)
      .sort()
      .map((status) => `${status}=${report.statusCounts[status]}`)
      .join(", ");
    console.log(
      `  pending episodes: ${report.pendingTotal}${statusDist ? ` (${statusDist})` : ""}`
    );
    console.log(
      `  oldest pending age: ${
        report.oldestPendingAgeDays === null
          ? "-"
          : `${report.oldestPendingAgeDays.toFixed(1)} days`
      }`
    );
    console.log(`  over TTL (${report.ttlDays} days): ${report.overTtl}`);
    if (report.parseErrors > 0) console.log(`  parse errors (kept as-is): ${report.parseErrors}`);
    if (!parsed.prune) {
      console.log(
        `  (dry run — pass --prune to remove pending episodes older than ${report.ttlDays} days)`
      );
      return;
    }
    const result = pruneFlywheel(effectiveRoot, parsed.ttlDays);
    console.log(
      `OK [flywheel-pruned] pruned=${result.pruned} kept=${result.kept} ` +
        `parseErrors=${result.parseErrors} ttlDays=${result.ttlDays}`
    );
    return;
  }

  if (cmd === "graph" || cmd === "visualize") {
    const res = executeV3ToolCall("gf_macro", { action: "visualize", rootDir }, rootDir);
    console.log(res.content[0]?.text ?? "");
    return;
  }

  if (cmd === "brief") {
    const res = executeV3ToolCall("gf_macro", { action: "brief", rootDir }, rootDir);
    console.log(res.content[0]?.text ?? "");
    return;
  }

  if (cmd === "init") {
    const effectiveRoot = readFlag(rest, "--root") ?? rootDir;
    const strict = rest.includes("--strict");
    const withCi = rest.includes("--ci") || rest.includes("--all");
    const withGitHook = rest.includes("--git-hook") || rest.includes("--all");
    const dryRun = rest.includes("--dry-run");
    const daysRaw = readFlag(rest, "--days");
    const days = daysRaw ? Number.parseInt(daysRaw, 10) : undefined;
    const report = bootstrapRepositoryImmuneSystem(effectiveRoot, {
      strict,
      withCi,
      withGitHook,
      dryRun,
      ...(days !== undefined && Number.isFinite(days) ? { days } : {}),
    });
    if (rest.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(
      `${dryRun ? "DRY-RUN" : "OK"} [immune-init] policy=${report.policyPath} ` +
        `enforcement=${report.policy.enforcement} antibodies=${report.acceptedAntibodies.length} ` +
        `skippedDirty=${report.skippedAntibodies.length}` +
        (report.ciWorkflowPath ? ` ci=${report.ciWorkflowPath}` : "") +
        (report.gitHookPath ? ` gitHook=${report.gitHookPath}` : "")
    );
    for (const ab of report.acceptedAntibodies) {
      console.log(`  + [${ab.rule.id}] (${ab.rule.kind}, ${ab.source}) — ${ab.reason}`);
    }
    for (const ab of report.skippedAntibodies) {
      console.log(`  ~ SKIPPED [${ab.rule.id}] (${ab.existingViolations} existing violation(s)) — ${ab.reason}`);
    }
    return;
  }

  if (cmd === "immunize") {
    const effectiveRoot = readFlag(rest, "--root") ?? rootDir;
    const apply = rest.includes("--apply");
    const daysRaw = readFlag(rest, "--days");
    const days = daysRaw ? Number.parseInt(daysRaw, 10) : undefined;
    const minRaw = readFlag(rest, "--min-evidence");
    const minEvidence = minRaw ? Number.parseInt(minRaw, 10) : undefined;
    const report = immunizeRepository(effectiveRoot, {
      apply,
      ...(days !== undefined && Number.isFinite(days) ? { days } : {}),
      ...(minEvidence !== undefined && Number.isFinite(minEvidence) ? { minEvidence } : {}),
    });
    if (rest.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(
      `${report.applied ? "APPLIED" : "PREVIEW"} [immunize] newAntibodies=${report.addedAntibodies.length} ` +
        `skippedExisting=${report.skippedExisting} skippedDirty=${report.skippedDirty.length} ` +
        `deadEndHints=${report.deadEndHints.length}`
    );
    for (const ab of report.addedAntibodies) {
      console.log(`  + [${ab.rule.id}] (${ab.rule.kind}) — ${ab.reason}`);
    }
    for (const hint of report.deadEndHints) {
      console.log(`  ! DEAD-END HINT: ${hint}`);
    }
    return;
  }

  if (cmd === "handoff") {
    const sub = rest[0] && !rest[0].startsWith("-") ? rest[0] : "show";
    const subArgs = rest[0] && !rest[0].startsWith("-") ? rest.slice(1) : rest;
    const effectiveRoot = readFlag(subArgs, "--root") ?? rootDir;

    if (sub === "show") {
      const asJson = subArgs.includes("--json");
      const maxTokensRaw = readFlag(subArgs, "--max-tokens");
      const maxTokens = maxTokensRaw ? Number.parseInt(maxTokensRaw, 10) : undefined;
      const capsule = buildHandoffCapsule(effectiveRoot);
      if (asJson) {
        console.log(JSON.stringify(capsule, null, 2));
      } else {
        console.log(
          formatHandoffCapsuleText(capsule, {
            ...(maxTokens !== undefined && Number.isFinite(maxTokens) ? { maxTokens } : {}),
            wrapTag: subArgs.includes("--xml"),
          })
        );
      }
      return;
    }

    if (sub === "checkpoint") {
      const goal = readFlag(subArgs, "--goal");
      const decision = readFlag(subArgs, "--decision");
      const rationale = readFlag(subArgs, "--rationale");
      const nextAction = readFlag(subArgs, "--next");
      const agentId = readFlag(subArgs, "--agent");
      const filesRaw = readFlag(subArgs, "--files");
      const files = filesRaw ? filesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const state = recordSessionCheckpoint(effectiveRoot, {
        ...(goal ? { goal } : {}),
        ...(decision ? { decision } : {}),
        ...(rationale ? { rationale } : {}),
        ...(nextAction ? { nextAction } : {}),
        ...(agentId ? { agentId } : {}),
        ...(files ? { files } : {}),
      });
      console.log(
        `OK [handoff-checkpoint] branch=${state.branch} rev=${state.stateVersion} ` +
          `decisions=${state.decisions.length} deadEnds=${state.deadEnds.filter((d) => !d.resolved).length}`
      );
      return;
    }

    if (sub === "dead-end") {
      const summary = readFlag(subArgs, "--summary");
      if (!summary) {
        console.error("ERR [missing-summary] Usage: graphflow handoff dead-end --summary \"...\" [--cmd \"...\"] [--error \"...\"] [--files a.ts,b.ts]");
        process.exitCode = 1;
        return;
      }
      const command = readFlag(subArgs, "--cmd");
      const errorSnippet = readFlag(subArgs, "--error");
      const agentId = readFlag(subArgs, "--agent");
      const filesRaw = readFlag(subArgs, "--files");
      const files = filesRaw ? filesRaw.split(",").map((s) => s.trim()).filter(Boolean) : undefined;
      const { deadEnd, state } = recordSessionDeadEnd(effectiveRoot, {
        summary,
        ...(command ? { command } : {}),
        ...(errorSnippet ? { errorSnippet } : {}),
        ...(agentId ? { agentId } : {}),
        ...(files ? { files } : {}),
      });
      console.log(
        `OK [handoff-dead-end] id=${deadEnd.id} attempts=${deadEnd.attempts} branch=${state.branch} rev=${state.stateVersion}`
      );
      return;
    }

    if (sub === "agents") {
      const leases = listActiveAgentLeases(effectiveRoot);
      if (subArgs.includes("--json")) {
        console.log(JSON.stringify(leases, null, 2));
        return;
      }
      if (leases.length === 0) {
        console.log("No active agent leases on this repository.");
        return;
      }
      for (const lease of leases) {
        console.log(
          `- ${lease.agentId}@${lease.branch} (session=${lease.sessionId}, worktree=${lease.worktree}) ` +
            `files=[${lease.files.join(", ")}] expires=${lease.expiresAt}`
        );
      }
      return;
    }

    if (sub === "export") {
      const fmtRaw = readFlag(subArgs, "--format");
      const format = fmtRaw === "json" ? "json" : "md";
      const outPath = readFlag(subArgs, "--out");
      const output = exportHandoffCapsule(effectiveRoot, format);
      if (outPath) {
        writeFileSync(outPath, output, "utf8");
        console.log(`OK [handoff-exported] format=${format} -> ${outPath}`);
      } else {
        process.stdout.write(output);
      }
      return;
    }

    if (sub === "import") {
      const sourcePath = subArgs.find((a) => !a.startsWith("-"));
      if (!sourcePath) {
        console.error("ERR [missing-file] Usage: graphflow handoff import <capsule.json | ->");
        process.exitCode = 1;
        return;
      }
      const raw = sourcePath === "-" ? readFileSync(0, "utf8") : readFileSync(sourcePath, "utf8");
      const res = importHandoffCapsule(effectiveRoot, raw);
      if (!res.ok) {
        console.error(`ERR [handoff-import] ${res.error}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        `OK [handoff-imported] branch=${res.state.branch} rev=${res.state.stateVersion} ` +
          `decisions+${res.importedDecisions} deadEnds+${res.importedDeadEnds}`
      );
      return;
    }

    if (sub === "harvest") {
      const transcriptPath = subArgs.find((a) => !a.startsWith("-"));
      if (!transcriptPath) {
        console.error("ERR [missing-transcript] Usage: graphflow handoff harvest <transcript.jsonl> [--agent <id>]");
        process.exitCode = 1;
        return;
      }
      const agentId = readFlag(subArgs, "--agent");
      const res = harvestTranscriptIntent(effectiveRoot, transcriptPath, {
        ...(agentId ? { agentId } : {}),
      });
      if (!res.ok) {
        console.error(`ERR [handoff-harvest] ${res.error}`);
        process.exitCode = 1;
        return;
      }
      console.log(
        `OK [handoff-harvested] messages=${res.messagesScanned} updatedGoal=${res.updatedGoal} decisions+${res.addedDecisions}`
      );
      return;
    }

    if (sub === "clear") {
      clearBranchSessionState(effectiveRoot);
      console.log("OK [handoff-cleared] Current branch session bus state cleared.");
      return;
    }

    console.error(`ERR [unknown-handoff-subcommand] ${sub}. Expected: show | checkpoint | dead-end | agents | export | import | clear`);
    process.exitCode = 1;
    return;
  }

  if (cmd === "macro" || cmd === "gf-macro") {
    const action = rest[0] ?? "list";
    const id = rest[1];
    const macroArgs = rest.slice(2).filter((a) => !a.startsWith("-"));
    const res = executeV3ToolCall(
      "gf_macro",
      {
        action,
        ...(id ? { id } : {}),
        ...(macroArgs.length > 0 ? { args: macroArgs } : {}),
        rootDir,
      },
      rootDir
    );
    console.log(res.content[0]?.text ?? "");
    return;
  }

  console.error(`Unknown command: ${cmd}`);
  printUsage();
  process.exitCode = 1;
}

// Only auto-run when executed as the CLI entry point. Importing this module
// (e.g. from tests that exercise the pure arg parsers) must stay side-effect free.
const isCliEntryPoint =
  typeof require !== "undefined" && typeof module !== "undefined" && require.main === module;

if (isCliEntryPoint) {
  main().catch((err) => {
    console.error("GraphFlow CLI error:", err);
    process.exitCode = 1;
  });
}
