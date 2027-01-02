/**
 * GraphFlow v5 — Policy gate (`src/policy-gate.ts`)
 *
 * Wires the pure policy engine into the three tools that write or execute and into the
 * host hooks. It is the only place that combines policy with the AST index (call-site
 * counts), the session guard (circuit breaker) and the edit-transaction store, so
 * `policy-engine.ts` stays dependency-free and deterministically testable.
 *
 * What a verdict means at the call site (ADR-006):
 *   BLOCK   strict → the call is rejected before any write or exec; advisory → WARN note.
 *   ELICIT  an edit is forced through the two-phase prepare/commit flow and the commit
 *           must quote the rule id (`policyAck`), so a confirmation happened outside the
 *           agent's own judgement. Commands and macros only carry the note.
 *   WARN    the call proceeds with a trailing note.
 *
 * Nothing here changes the `tools/list` wire schema (ADR-002): `policyAck` and the
 * override flags are accepted by the implementation and named in the response text.
 */
import { computeBlastRadius } from "./blast-radius.js";
import { loadSessionGuardState } from "./circuit-breaker.js";
import { readEditProposal } from "./edit-transaction.js";
import { loadMacroStore } from "./macro-engine.js";
import type { GraphFlowToolCapability, GraphFlowToolRisk } from "./mcp-server.js";
import {
  effectiveMaxFailures,
  effectiveOnTrip,
  enforcedKind,
  evaluatePolicy,
  loadPolicy,
  normalizePolicyPath,
  type PolicyDecision,
  type PolicyFile,
  type PolicyLoadState,
  type ToolWriteScope,
} from "./policy-engine.js";
import { loadTasks } from "./task-reflector.js";
import { getWorkspaceAstIndex } from "./slicer.js";

export type GateKind = "allow" | "warn" | "elicit" | "block";

export interface GateVerdict {
  kind: GateKind;
  decision: PolicyDecision;
  /** Trailing note for warn / elicit; empty otherwise. */
  note: string;
  /** Rejection line for block; empty otherwise. */
  message: string;
}

// Mirrors the `_meta` governance block in `src/mcp-server.ts`; tests/policy-engine.test.ts
// keeps the two in sync. Importing mcp-server here would form a runtime cycle
// (mcp-tools → policy-gate → mcp-server → mcp-tools).
type ToolName = "gf_edit" | "gf_exec" | "gf_macro" | "gf_transform";
const GOVERNANCE = {
  gf_edit: { risk: "R1", capabilities: ["filesystem.read", "filesystem.write"], writeScope: "caller-path" },
  gf_exec: { risk: "R1", capabilities: ["filesystem.read", "process.exec"], writeScope: "graphflow-state" },
  gf_macro: { risk: "R1", capabilities: ["filesystem.read", "filesystem.write", "process.exec"], writeScope: "graphflow-state" },
  gf_transform: { risk: "R1", capabilities: ["filesystem.read", "filesystem.write", "process.exec"], writeScope: "caller-path" },
} as const satisfies Record<ToolName, { risk: GraphFlowToolRisk; capabilities: readonly GraphFlowToolCapability[]; writeScope: ToolWriteScope }>;

/** Governance input for `evaluatePolicy`, copied from the mirror above. */
export function governanceOf(tool: ToolName): { risk: GraphFlowToolRisk; capabilities: GraphFlowToolCapability[]; writeScope: ToolWriteScope } {
  return { risk: GOVERNANCE[tool].risk, capabilities: [...GOVERNANCE[tool].capabilities], writeScope: GOVERNANCE[tool].writeScope };
}

const noteLine = (decision: PolicyDecision, extra: string): string =>
  `\n// [GraphFlow Policy ${decision.decision} ${decision.ruleId}] ${decision.reason}${extra}`;

const allowVerdict = (decision: PolicyDecision): GateVerdict => ({ kind: "allow", decision, note: "", message: "" });
const warnVerdict = (decision: PolicyDecision, reason = decision.reason): GateVerdict =>
  ({ kind: "warn", decision, note: `\n// [GraphFlow Policy WARN ${decision.ruleId}] ${reason}`, message: "" });
const blockVerdict = (decision: PolicyDecision): GateVerdict => ({
  kind: "block",
  decision,
  note: "",
  message: `REJECTED [policy:${decision.ruleId}] ${decision.reason}`,
});

/** Map a policy decision to what the caller must do; `advisory` softens BLOCK to WARN. */
function fromDecision(decision: PolicyDecision, options: { override?: boolean; elicitNote?: string } = {}): GateVerdict {
  const kind = enforcedKind(decision);
  if (kind === "BLOCK") {
    return options.override && decision.ruleId === "circuit-breaker"
      ? warnVerdict(decision, `${decision.reason} (override recorded)`)
      : blockVerdict(decision);
  }
  if (kind === "ELICIT") {
    return { kind: "elicit", decision, note: noteLine(decision, options.elicitNote ?? ""), message: "" };
  }
  // The note names what happened while `decision` keeps the verdict as evaluated (the
  // evidence ledger records that the policy said BLOCK). A BLOCK that advisory enforcement
  // let through is a warning: the header must not claim the change was blocked afterwards.
  return kind === "WARN"
    ? warnVerdict(decision, decision.decision === "BLOCK"
      ? `BLOCK verdict downgraded by enforcement "${decision.enforcement}": ${decision.reason}`
      : decision.reason)
    : allowVerdict(decision);
}

interface OverrideInput {
  overrideFailureStop?: boolean;
  overrideReason?: string;
}

const hasOverride = (input: OverrideInput): boolean =>
  input.overrideFailureStop === true && typeof input.overrideReason === "string" && input.overrideReason.trim().length > 0;

const sourceOf = (state: PolicyLoadState): "file" | "default" => (state.status === "loaded" ? "file" : "default");

/** Decision for the edit-path breaker, phrased against the policy that asked for it. */
function breakerDecision(state: PolicyLoadState & { policy: PolicyFile }, files: readonly string[]): PolicyDecision {
  const max = effectiveMaxFailures(state.policy);
  return {
    decision: "BLOCK",
    ruleId: "circuit-breaker",
    reason: `the session already failed ${max}+ time(s) and keeps editing ${files.slice(0, 3).join(", ")}${files.length > 3 ? ", …" : ""}; inspect diagnostics or override with a reason`,
    policyHash: state.policyHash,
    policySource: sourceOf(state),
    enforcement: state.policy.enforcement,
    requiredAction: "override_with_reason",
  };
}

/**
 * Edit-test thrashing on the write path (ADR-003 of the v4 work left this to the rescue
 * packet): the session reached the failure limit and this edit targets a file it just
 * edited. Only armed when the policy says `circuitBreaker.onTrip: "block"`.
 */
function editBreakerTripped(rootDir: string, policy: PolicyFile, sessionId: string, files: readonly string[]): boolean {
  if (files.length === 0 || effectiveOnTrip(policy) !== "block") return false;
  const state = loadSessionGuardState(rootDir, sessionId);
  if (state.consecutiveFailures < effectiveMaxFailures(policy)) return false;
  const recent = new Set(state.recentEditedFiles.map((file) => file.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()));
  return files.some((file) => recent.has(file.toLowerCase()));
}

interface SymbolTarget {
  file: string;
  symbol: string;
}

/** Real call-site count of the edited symbols; `undefined` when nothing symbol-scoped is targeted. */
/** Real call-site count of the edited symbols; `undefined` when nothing symbol-scoped is targeted. */
function countCallSites(rootDir: string, targets: readonly SymbolTarget[]): { total: number; proven: number } | undefined {
  if (targets.length === 0) return undefined;
  let total = 0;
  let proven = 0;
  try {
    const index = getWorkspaceAstIndex(rootDir);
    for (const target of targets) {
      const blast = computeBlastRadius(index, target.file, target.symbol, 1);
      total += blast.totalCallSites;
      proven += blast.provenCallSites;
    }
  } catch {
    return undefined;
  }
  return { total, proven };
}

export interface EditGateInput extends OverrideInput {
  file?: string;
  symbol?: string;
  edits?: ReadonlyArray<{ file?: string; symbol?: string }>;
  mode?: "prepare" | "commit";
  proposalId?: string;
  /** Must equal the ELICIT rule id of the prepared proposal. */
  policyAck?: string;
  sessionId: string;
}

function normalizeTargets(rootDir: string, input: EditGateInput): string[] {
  const raw = [input.file, ...(input.edits ?? []).map((edit) => edit.file)]
    .filter((file): file is string => typeof file === "string" && file.trim().length > 0);
  return [...new Set(raw.map((file) => normalizePolicyPath(rootDir, file)))];
}

/**
 * Policy verdict for one `gf_edit` call. Evaluated before the edit engine reads anything
 * for writing. A rejected call changes no file.
 */
export function evaluateEditGate(rootDir: string, input: EditGateInput): GateVerdict {
  const state = loadPolicy(rootDir);
  if (state.status === "invalid") return fromDecision(evaluatePolicy(rootDir, { tool: "gf_edit", ...governanceOf("gf_edit") }, state));
  const policy = state.policy;
  const override = hasOverride(input);

  if (input.mode === "commit") {
    const proposal = input.proposalId ? readEditProposal(rootDir, input.proposalId) : undefined;
    // No proposal-scoped rule applies; this still carries an invalid-policy verdict.
    const passthrough = fromDecision(evaluatePolicy(rootDir, { tool: "gf_edit", ...governanceOf("gf_edit") }, state));
    if (!proposal) return passthrough;
    // The verdict made at prepare time travels with the proposal: loosening the policy
    // file afterwards cannot upgrade a prepared change.
    const breaker = editBreakerTripped(rootDir, policy, input.sessionId, proposal.files)
      ? fromDecision(breakerDecision(state, proposal.files), { override })
      : undefined;
    if (breaker?.kind === "block") return breaker;
    const stored = proposal.policy;
    if (!stored) return breaker?.kind === "warn" && passthrough.kind === "allow" ? breaker : passthrough;
    const kind = enforcedKind(stored);
    if (kind === "BLOCK") return blockVerdict(stored);
    if (kind === "ELICIT") {
      if (input.policyAck !== stored.ruleId) {
        return {
          kind: "block",
          decision: stored,
          note: "",
          message: `REJECTED [policy-elicit-required] ${stored.reason}. Obtain human confirmation, then commit with policyAck="${stored.ruleId}".`,
        };
      }
      // Acknowledged: the commit goes through, and the response carries the verdict it
      // answers, so the evidence ledger ties the confirmation to its rule.
      return { kind: "elicit", decision: stored, note: "", message: "" };
    }
    const base = kind === "WARN" ? warnVerdict(stored) : passthrough;
    return breaker?.kind === "warn" && base.kind === "allow" ? breaker : base;
  }

  const targets = normalizeTargets(rootDir, input);
  if (editBreakerTripped(rootDir, policy, input.sessionId, targets)) {
    return fromDecision(breakerDecision(state, targets), { override });
  }
  const symbolTargets: SymbolTarget[] = [];
  if (input.file && input.symbol) symbolTargets.push({ file: input.file, symbol: input.symbol });
  for (const edit of input.edits ?? []) {
    if (edit.file && edit.symbol) symbolTargets.push({ file: edit.file, symbol: edit.symbol });
  }
  const counts = countCallSites(rootDir, symbolTargets);
  const decision = evaluatePolicy(rootDir, {
    tool: "gf_edit",
    ...governanceOf("gf_edit"),
    ...(targets.length > 0 ? { targetFiles: targets } : {}),
    ...(counts ? { blastRadiusCallSites: counts.total, provenCallSites: counts.proven } : {}),
  }, state);
  return fromDecision(decision, {
    elicitNote: " Prepared only — nothing is written; commit with policyAck after a human confirms.",
  });
}

export interface CommandGateInput extends OverrideInput {
  command: string;
  sessionId: string;
}

/** Policy verdict for a command about to execute (`gf_exec` with `run: true`, native shell tools). */
export function evaluateCommandGate(rootDir: string, input: CommandGateInput): GateVerdict {
  const state = loadPolicy(rootDir);
  const failures = loadSessionGuardState(rootDir, input.sessionId).consecutiveFailures;
  const decision = evaluatePolicy(rootDir, {
    tool: "gf_exec",
    ...governanceOf("gf_exec"),
    command: input.command,
    consecutiveFailures: failures,
  }, state);
  return fromDecision(decision, { override: hasOverride(input) });
}

/**
 * Policy verdict for a macro / task about to run. Every step it will execute is checked
 * against the denied command patterns (case-insensitive).
 */
export function evaluateMacroGate(
  rootDir: string,
  input: CommandGateInput & { action: string; id?: string; instruction?: string }
): GateVerdict {
  const state = loadPolicy(rootDir);
  if (state.status === "invalid") return fromDecision(evaluatePolicy(rootDir, { tool: "gf_macro", ...governanceOf("gf_macro") }, state));
  const failures = loadSessionGuardState(rootDir, input.sessionId).consecutiveFailures;
  const verdict = fromDecision(evaluatePolicy(rootDir, {
    tool: "gf_macro", ...governanceOf("gf_macro"), consecutiveFailures: failures,
  }, state), { override: hasOverride(input) });
  if (verdict.kind === "block") return verdict;
  for (const command of commandsOf(rootDir, input.action, input.id, input.instruction)) {
    const step = evaluatePolicy(rootDir, { tool: "gf_macro", ...governanceOf("gf_macro"), command }, state);
    if (step.decision === "BLOCK" && step.ruleId.startsWith("deny-command")) return blockVerdict(step);
  }
  return verdict;
}

function commandsOf(rootDir: string, action: string, id: string | undefined, instruction?: string): string[] {
  if (action === "task-run") {
    const target = [instruction, id].find((value) => typeof value === "string" && value.trim().length > 0);
    if (!target) return [];
    try {
      const record = loadTasks(rootDir).find((task) => task.id === target || task.instructionRaw === target);
      return (record?.steps ?? []).map((step) => (typeof step === "string" ? step : step.cmd));
    } catch {
      return [];
    }
  }
  if (!id) return [];
  try {
    return loadMacroStore(rootDir).macros.find((macro) => macro.id === id)?.steps ?? [];
  } catch {
    return [];
  }
}

const NATIVE_WRITE_TOOL = /^(Edit|Write|MultiEdit|Replace|NotebookEdit|write_to_file|replace_file_content|create_file|str_replace_based_edit_tool)$/i;
const NATIVE_SHELL_TOOL = /^(Bash|RunCommand|execute_command|shell|powershell)$/i;

export interface NativeGateInput {
  toolName: string;
  input: Record<string, unknown>;
  sessionId: string;
}

export interface NativeGateResult {
  action: "deny" | "allow";
  /** Deny reason, or the advisory note to surface to the agent. */
  reason: string;
  decision: PolicyDecision;
}

/**
 * Policy verdict for a native (non-`gf_*`) tool call. `undefined` means "nothing to say":
 * the hook must not alter its usual output. Native writes have no confirmation flow, so
 * ELICIT denies under `strict` and only notes under `advisory`.
 */
export function evaluateNativeToolGate(rootDir: string, input: NativeGateInput): NativeGateResult | undefined {
  const toolName = input.toolName.trim();
  const rawPath = [input.input.file_path, input.input.path, input.input.target_file, input.input.notebook_path]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0);

  let verdict: GateVerdict | undefined;
  if (rawPath !== undefined && NATIVE_WRITE_TOOL.test(toolName)) {
    verdict = evaluateEditGate(rootDir, { file: rawPath, sessionId: input.sessionId });
  } else if (NATIVE_SHELL_TOOL.test(toolName)) {
    const command = input.input.command;
    if (typeof command !== "string" || !command.trim()) return undefined;
    verdict = evaluateCommandGate(rootDir, { command, sessionId: input.sessionId });
  }
  if (!verdict) return undefined;
  if (verdict.kind === "block") {
    return { action: "deny", reason: verdict.message, decision: verdict.decision };
  }
  if (verdict.kind === "elicit") {
    return verdict.decision.enforcement === "strict"
      ? { action: "deny", reason: `REJECTED [policy:${verdict.decision.ruleId}] ${verdict.decision.reason}. Use gf_edit to prepare the change and confirm it with policyAck.`, decision: verdict.decision }
      : { action: "allow", reason: `${verdict.decision.reason}. Use gf_edit (prepare, then commit with policyAck) so a human confirms the change.`, decision: verdict.decision };
  }
  return verdict.kind === "warn"
    ? { action: "allow", reason: verdict.decision.reason, decision: verdict.decision }
    : undefined;
}

/**
 * Verdict for a write that already happened through a native tool (PostToolUse). The bytes
 * are on disk, so only the edit-path breaker applies: it tells the session to stop editing
 * a file it keeps failing on, the same judgement `gf_edit` gets before it writes.
 */
export function evaluatePostEditGate(rootDir: string, input: { file: string; sessionId: string }): GateVerdict | undefined {
  const state = loadPolicy(rootDir);
  if (state.status === "invalid") return undefined;
  const targets = [normalizePolicyPath(rootDir, input.file)];
  if (!editBreakerTripped(rootDir, state.policy, input.sessionId, targets)) return undefined;
  const decision = breakerDecision(state, targets);
  const text = `${targets.join(", ")} was edited again after ${effectiveMaxFailures(state.policy)} consecutive failed run(s) in this session, ` +
    "without a new diagnosis: stop editing it, inspect the diagnostics, or continue through gf_edit with overrideFailureStop and overrideReason";
  return enforcedKind(decision) === "BLOCK"
    ? { kind: "block", decision, note: "", message: `STOP [policy:${decision.ruleId}] ${text}` }
    : { kind: "warn", decision, note: text, message: "" };
}
