/**
 * GraphFlow v5 — Gate extension registry (`src/gate-extension.ts`)
 *
 * The one public extension point of the library (M6): a library user registers, in code,
 * a hook that adds findings to `verify-pr` and sees every attestation. There is deliberately
 * no way to name an extension in `graphflow.policy.json`: a policy file is data that a pull
 * request can change, and it must never cause code to run.
 *
 * @experimental The interface is minimal on purpose. Registering is a compatibility
 * commitment, so this may still change before it is declared stable.
 */
import type { PrInvariants, PrVerificationReport } from "./pr-verifier.js";

/** What a verification looked at, for a hook that wants to add a rule of its own. */
export interface GateExtensionContext {
  rootDir: string;
  base: string;
  head: string;
  baseCommit: string;
  headCommit: string;
  mergeBase: string;
  /** Workspace-relative paths, deleted ones included. */
  changedFiles: string[];
  sourceFiles: string[];
  /** What the policy's own invariants found. */
  invariants: PrInvariants;
}

export interface GateExtensionFinding {
  severity: "error" | "warning" | "note";
  message: string;
  /** Workspace-relative path, when the finding has a location. */
  file?: string;
  line?: number;
}

/** @experimental */
export interface GraphFlowGateExtension {
  /**
   * Stable name, letters/digits/`_`/`-`, starting with a letter. Findings of this extension
   * appear under the SARIF rule `ext:<name>`.
   */
  name: string;
  /**
   * Adds findings to a verification. Called once per `verify-pr` run, after the built-in
   * checks. Synchronous on purpose: the gate must finish in bounded time.
   */
  evaluateInvariants?: (context: GateExtensionContext) => GateExtensionFinding[];
  /**
   * Observes the finished attestation before `verify-pr` writes it anywhere. It cannot
   * change the report.
   */
  onAttestation?: (attestation: { report: PrVerificationReport; contentDigest: string }) => void;
}

const EXTENSION_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const registry: GraphFlowGateExtension[] = [];

/**
 * Register an extension for this process. Returns the function that removes it again.
 * Names are unique: registering the same name twice replaces the earlier extension.
 */
export function registerGateExtension(extension: GraphFlowGateExtension): () => void {
  if (!extension || !EXTENSION_NAME.test(extension.name)) {
    throw new Error(`a gate extension needs a name of letters, digits, "_" or "-", starting with a letter: ${String(extension?.name)}`);
  }
  const at = registry.findIndex((known) => known.name === extension.name);
  if (at >= 0) registry.splice(at, 1);
  registry.push(extension);
  return () => {
    const index = registry.indexOf(extension);
    if (index >= 0) registry.splice(index, 1);
  };
}

/** The registered extensions, in registration order. */
export function registeredGateExtensions(): readonly GraphFlowGateExtension[] {
  return registry;
}

/** `ext:<name>`: the SARIF rule id of an extension's findings. */
export const extensionRuleId = (name: string): string => `ext:${name}`;
