/**
 * GraphFlow v5 — SARIF 2.1.0 export (`src/sarif-exporter.ts`)
 *
 * Turns a PR verification report into the Static Analysis Results Interchange Format, so
 * the gate's findings appear in GitHub Code Scanning at the exact call site, next to the
 * repository's other analyzers. Pure formatting: no I/O, no index.
 *
 * This module is also the single table of gate rules (id, title, level); the verifier
 * refers to kinds, the SARIF file and the PR card refer to ids.
 */
import { POLICY_FILE_NAME, type InvariantRule } from "./policy-engine.js";
import { isTestFilePath } from "./dehydrator.js";
import { policyFileAtHead, type PrFinding, type PrVerificationReport } from "./pr-verifier.js";
import { PACKAGE_VERSION } from "./version.js";

export type GateRuleKind =
  | "configuration-error"
  | "call-site-arity-mismatch"
  | "blast-radius-threshold"
  | "policy-protected-path"
  | "affected-tests-not-run"
  | "affected-tests-failed"
  | "test-coverage-blind-spot"
  | "policy-changed-in-pr"
  | "policy-missing"
  | "invariant-violation"
  | "extension-finding";

export interface GateRule {
  /** Stable id, as shown by Code Scanning. Never renumber; append new rules at the end. */
  id: string;
  title: string;
  description: string;
  /** Level of a finding when the base policy is advisory, i.e. what it is worth knowing. */
  level: "error" | "warning" | "note";
}

export const GATE_RULES: Record<GateRuleKind, GateRule> = {
  "configuration-error": {
    id: "GF1000",
    title: "PR verification could not run",
    description: "The base ref, the diff or the base-branch policy could not be read, so nothing was verified.",
    level: "error",
  },
  "call-site-arity-mismatch": {
    id: "GF1001",
    title: "Call site does not match the changed signature",
    description: "A call that the semantic index resolved to the changed function passes another number of arguments than the function declares. The caller breaks at compile time or at run time.",
    level: "error",
  },
  "blast-radius-threshold": {
    id: "GF1002",
    title: "Change reaches a blast-radius threshold",
    description: "An exported symbol in the diff has more call sites than the base-branch policy allows for this verdict.",
    level: "warning",
  },
  "policy-protected-path": {
    id: "GF1003",
    title: "Protected path changed",
    description: "The diff touches a path the base-branch policy protects.",
    level: "warning",
  },
  "affected-tests-not-run": {
    id: "GF1004",
    title: "Affected tests were not run",
    description: "The policy requires the affected tests to run in the PR check; no run was recorded.",
    level: "error",
  },
  "affected-tests-failed": {
    id: "GF1005",
    title: "Affected tests failed",
    description: "The affected tests ran in this check and exited non-zero.",
    level: "error",
  },
  "test-coverage-blind-spot": {
    id: "GF1006",
    title: "Changed source has no test",
    description: "No test file imports the changed source within the routing depth, so tests cannot verify this change.",
    level: "warning",
  },
  "policy-changed-in-pr": {
    id: "GF1007",
    title: "Repository policy changed in this pull request",
    description: "This pull request edits graphflow.policy.json. It is still judged by the base-branch policy; the change needs a code owner's review.",
    level: "warning",
  },
  "policy-missing": {
    id: "GF1008",
    title: "No repository policy on the base branch",
    description: "The base branch has no graphflow.policy.json, so PR verification runs on advisory defaults: it reports, it never blocks.",
    level: "note",
  },
  // GF1009/GF1010 are the umbrella kinds. A finding names the one rule behind it
  // (`finding.rule`), and that rule is exported with its own id: one SARIF rule per
  // policy invariant, one per registered extension.
  "invariant-violation": {
    id: "GF1009",
    title: "Architecture invariant violated",
    description: "Code this pull request introduces breaks a rule of policy.invariants. A violation the base branch already had is reported as a note and never blocks.",
    level: "error",
  },
  "extension-finding": {
    id: "GF1010",
    title: "Gate extension reported a finding",
    description: "An extension registered in code (GraphFlowGateExtension) added this finding to the verification.",
    level: "warning",
  },
};

const SARIF_KIND: Record<PrFinding["severity"], "fail" | "review" | "informational"> = {
  error: "fail",
  warning: "review",
  note: "informational",
};

const RULE_ORDER = Object.keys(GATE_RULES) as GateRuleKind[];

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  defaultConfiguration: { level: "error" | "warning" | "note" };
  properties: Record<string, unknown>;
}

/** The rule in words, for the reader of a Code Scanning alert who has not opened the policy. */
export function describeInvariant(rule: InvariantRule): string {
  switch (rule.kind) {
    case "forbidImport": return `Files matching "${rule.in}" do not import "${rule.from}".`;
    case "forbidCallInPath": return `Files matching "${rule.in}" do not call "${rule.receiverType ? `${rule.receiverType}.${rule.call}` : rule.call}"${rule.from ? ` from "${rule.from}"` : ""}.`;
    case "requireWrapper": return `In files matching "${rule.in}", "${rule.call}" is only called through "${rule.wrapper}".`;
    case "signatureFreeze": return `"${rule.symbol}", declared in files matching "${rule.in}", keeps its parameter names.` + (rule.params ? ` Frozen: (${rule.params.join(", ")}).` : " The base branch's declaration is the reference.");
    case "forbidExport": return `Files matching "${rule.in}" do not export ${rule.symbol ? `"${rule.symbol}"` : `symbols matching /${rule.pattern}/`}.`;
  }
}

/** The fixed gate rules, then one rule per policy invariant, then one per extension that reported. */
function sarifRules(report: PrVerificationReport): SarifRule[] {
  const fixed: SarifRule[] = RULE_ORDER.map((kind) => {
    const rule = GATE_RULES[kind];
    return {
      id: rule.id, name: kind,
      shortDescription: { text: rule.title }, fullDescription: { text: rule.description },
      defaultConfiguration: { level: rule.level }, properties: { gateKind: kind },
    };
  });
  const invariants: SarifRule[] = ((report.invariants?.rules ?? []) as InvariantRule[]).map((rule) => ({
    id: rule.id, name: `invariant.${rule.kind}`,
    shortDescription: { text: rule.message ?? describeInvariant(rule) },
    fullDescription: { text: rule.message ? `${describeInvariant(rule)} ${rule.message.replace(/[.\s]+$/, "")}.` : describeInvariant(rule) },
    defaultConfiguration: { level: "error" },
    properties: { gateKind: "invariant-violation", kind: rule.kind, in: rule.in },
  }));
  const reported = [...new Set(report.findings.filter((finding) => finding.kind === "extension-finding").map((finding) => finding.rule ?? ""))]
    .filter((id) => id.length > 0);
  const extensions: SarifRule[] = reported.map((id) => ({
    id, name: id.replace(/^ext:/, ""),
    shortDescription: { text: `Finding of gate extension "${id.slice(4)}"` },
    fullDescription: { text: GATE_RULES["extension-finding"].description },
    defaultConfiguration: { level: GATE_RULES["extension-finding"].level },
    properties: { gateKind: "extension-finding" },
  }));
  return [...fixed, ...invariants, ...extensions];
}

/** The four edges Code Scanning requires of every region: a finding names a line, or its file as a whole. */
function regionOf(line: number | undefined): { startLine: number; startColumn: number; endLine: number; endColumn: number } {
  const at = line !== undefined && line > 0 ? line : 1;
  return { startLine: at, startColumn: 1, endLine: at, endColumn: 1 };
}

/**
 * The file a finding is about. Code Scanning refuses the whole SARIF file when one result
 * has no location, so a finding about the repository stands on the file it concerns.
 * `undefined` when there is no such file: the result then stays out of Code Scanning and
 * remains in the text report, the card and the attestation.
 */
function fileOf(report: PrVerificationReport, finding: PrFinding): string | undefined {
  if (finding.file) return finding.file;
  if (finding.kind === "test-coverage-blind-spot") return report.sourceFiles.find((file) => !isTestFilePath(file));
  if (finding.kind === "affected-tests-failed" || finding.kind === "affected-tests-not-run") return report.tests.affectedTests[0];
  return policyFileAtHead(report) ? POLICY_FILE_NAME : undefined;
}

/** SARIF 2.1.0 log file of one verification run. Relative paths resolve against the repository root. */
export function toSarif(report: PrVerificationReport): Record<string, unknown> {
  const rules = sarifRules(report);
  const ruleIdOf = (finding: PrFinding): string => finding.rule ?? GATE_RULES[finding.kind].id;
  const ruleIndexOf = (finding: PrFinding): number => {
    const own = finding.rule ? rules.findIndex((rule) => rule.id === finding.rule) : -1;
    return own >= 0 ? own : RULE_ORDER.indexOf(finding.kind);
  };
  const located = report.findings.map((finding) => ({ finding, file: fileOf(report, finding) }));
  return {
    $schema: "https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "GraphFlow",
            version: PACKAGE_VERSION,
            semanticVersion: PACKAGE_VERSION,
            informationUri: "https://github.com/Roarpeng/GraphFlow",
            rules,
          },
        },
        invocations: [
          {
            executionSuccessful: report.status !== "CONFIG_ERROR",
            properties: { exitCode: report.exitCode, status: report.status },
          },
        ],
        columnKind: "utf16CodeUnits",
        originalUriBaseIds: { "%SRCROOT%": { uri: "file:///" } },
        results: located.flatMap(({ finding, file }) => (file === undefined ? [] : [{
          ruleId: ruleIdOf(finding),
          ruleIndex: ruleIndexOf(finding),
          kind: SARIF_KIND[finding.severity],
          level: finding.severity,
          message: { text: finding.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: file, uriBaseId: "%SRCROOT%" },
                region: regionOf(finding.line),
              },
            },
          ],
          properties: { blocks: finding.blocks },
        }])),
        properties: {
          base: report.base,
          head: report.head,
          mergeBase: report.mergeBase,
          headTree: report.headTree,
          enforcement: report.enforcement,
          policyHash: report.policyHash,
          policySource: report.policySource,
          changedFiles: report.changedFiles.length,
          affectedTests: report.tests.affectedTests.length,
          testExitCode: report.tests.exitCode ?? null,
          invariantRules: (report.invariants?.rules.length ?? 0) as number,
          invariantViolationsIntroduced: (report.invariants?.introduced ?? 0) as number,
          extensions: (report.extensions ?? []) as string[],
          /** Findings with no file to stand on: reported elsewhere, and said here rather than dropped in silence. */
          resultsNotLocated: located.filter((entry) => entry.file === undefined).length,
          contentDigest: report.contentDigest,
        },
      },
    ],
  };
}
