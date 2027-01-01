/**
 * GraphFlow v5.0 — Layer 1: Tiny Linear Softmax Router with Confidence Gating (`src/v5/router.ts`)
 *
 * Classifies a coding task into one of 4 deterministic execution routes using the 18-D feature
 * vector from `src/v5/features.ts` — 0 LLM tokens, < 4 KB weights, sub-millisecond inference.
 * Optional calibrated weights can be loaded from `.graphflow/v5_router_weights.json`.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { extractFeatures, type FeatureExtractionResult } from "./features.js";

export type RouteKind = "NATIVE_FAST" | "PRIMITIVE_AST" | "PACKET_ONE_SHOT" | "OPEN_AGENT";

export type AstPrimitiveName =
  | "add_optional_param"
  | "forward_barrel_export"
  | "rename_symbol"
  | "add_guard_clause";

export interface RouterWeights {
  version: 1;
  routes: RouteKind[];
  weights: number[][]; // 4 x 18
  biases: number[]; // 4
}

export interface RouteDecision {
  route: RouteKind;
  confidence: number;
  probabilities: Record<RouteKind, number>;
  matchedPrimitive?: AstPrimitiveName | undefined;
  reasons: string[];
  features: FeatureExtractionResult;
  weightsSource: "embedded" | "workspace";
}

export const ROUTER_WEIGHTS_FILE = "v5_router_weights.json";

/**
 * Compact embedded linear weights (4 classes x 18 features) aligned with `FEATURE_NAMES`:
 * [0] explicitPathCount  [1] targetLineCount   [2] symbolKindCode   [3] inDegree
 * [4] outDegree          [5] callSitesCount    [6] isBarrelReexport [7] isTypeDense
 * [8] isReadOnlyShortCmd [9] hasErrorStack     [10] isIncrementalR2 [11] isGreenfieldCreate
 * [12] hitAddOptParam    [13] hitBarrelExport  [14] hitRenameSymbol [15] hitGuardClause
 * [16] bm25Top1Margin    [17] crossFileSpanScore
 */
export const DEFAULT_ROUTER_WEIGHTS: RouterWeights = {
  version: 1,
  routes: ["NATIVE_FAST", "PRIMITIVE_AST", "PACKET_ONE_SHOT", "OPEN_AGENT"],
  weights: [
    // NATIVE_FAST: read-only short commands & greenfield new repos
    [-0.5, -1.2, -0.4, -1.0, -0.6, -1.0, -0.4, -0.3, 5.2, -0.8, -0.8, 5.0, -2.5, -2.2, -2.2, -2.2, -0.5, -3.0],
    // PRIMITIVE_AST: exact AST primitive keyword hits & focused symbol edits
    [0.6, -0.1, 0.8, 0.2, 0.1, 0.3, 0.8, -0.1, -3.0, -0.6, 1.4, -3.2, 4.8, 4.6, 4.6, 4.5, 0.6, -0.3],
    // PACKET_ONE_SHOT: cross-file feature/bugfix tasks & large existing repos
    [1.1, 1.2, 0.7, 1.2, 0.9, 1.2, 0.2, 0.4, -2.8, 1.6, 0.4, -2.6, -0.4, -0.4, -0.4, -0.4, 0.9, 3.6],
    // OPEN_AGENT: fallback when confidence across specialized routes is low
    [-0.2, 0.1, -0.1, 0.1, 0.1, 0.1, 0.0, 0.2, -1.5, 0.4, 0.0, -1.2, -1.0, -1.0, -1.0, -1.0, -0.6, 0.2],
  ],
  biases: [-0.2, -1.4, -0.4, 0.5],
};

function softmax(logits: number[]): number[] {
  const maxL = Math.max(...logits);
  const exps = logits.map((l) => Math.exp(l - maxL));
  const sum = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((e) => e / sum);
}

export function loadRouterWeights(rootDir: string): { weights: RouterWeights; source: "embedded" | "workspace" } {
  const fp = join(rootDir, ".graphflow", ROUTER_WEIGHTS_FILE);
  if (!existsSync(fp)) return { weights: DEFAULT_ROUTER_WEIGHTS, source: "embedded" };
  try {
    const parsed = JSON.parse(readFileSync(fp, "utf8")) as RouterWeights;
    if (
      parsed?.version === 1 &&
      Array.isArray(parsed.routes) &&
      parsed.routes.length === 4 &&
      Array.isArray(parsed.weights) &&
      parsed.weights.length === 4 &&
      Array.isArray(parsed.biases) &&
      parsed.biases.length === 4
    ) {
      return { weights: parsed, source: "workspace" };
    }
  } catch {
    // Fallback to embedded weights
  }
  return { weights: DEFAULT_ROUTER_WEIGHTS, source: "embedded" };
}

function detectPrimitive(named: FeatureExtractionResult["named"]): AstPrimitiveName | undefined {
  if (named.hitAddOptParam >= 0.5) return "add_optional_param";
  if (named.hitBarrelExport >= 0.5) return "forward_barrel_export";
  if (named.hitRenameSymbol >= 0.5) return "rename_symbol";
  if (named.hitGuardClause >= 0.5) return "add_guard_clause";
  return undefined;
}

export function routeTask(
  repoRoot: string,
  taskText: string,
  optionalTarget?: string,
  confidenceThreshold = 0.42
): RouteDecision {
  const features = extractFeatures(repoRoot, taskText, optionalTarget);
  const { weights: model, source } = loadRouterWeights(repoRoot);
  const logits = model.routes.map((_, rIdx) => {
    const row = model.weights[rIdx]!;
    let dot = model.biases[rIdx] ?? 0;
    for (let i = 0; i < features.vector.length; i += 1) {
      dot += (row[i] ?? 0) * (features.vector[i] ?? 0);
    }
    return dot;
  });

  const probs = softmax(logits);
  const probabilities = {} as Record<RouteKind, number>;
  let bestIdx = 0;
  for (let i = 0; i < model.routes.length; i += 1) {
    const r = model.routes[i]!;
    probabilities[r] = Number((probs[i] ?? 0).toFixed(4));
    if ((probs[i] ?? 0) > (probs[bestIdx] ?? 0)) bestIdx = i;
  }

  let route = model.routes[bestIdx]!;
  let confidence = probabilities[route];
  const matchedPrimitive = detectPrimitive(features.named);
  const reasons: string[] = [];

  if (features.named.isReadOnlyShortCmd >= 0.5) {
    reasons.push("read-only short shell command detected");
  }
  if (features.named.isGreenfieldCreate >= 0.5) {
    reasons.push("greenfield / new repository creation detected");
  }
  if (matchedPrimitive) {
    reasons.push(`matched AST primitive '${matchedPrimitive}'`);
  }
  if (features.named.isIncrementalR2 >= 0.5) {
    reasons.push("incremental / follow-up task");
  }
  if (features.named.crossFileSpanScore >= 0.45) {
    reasons.push(`high cross-file span score (${features.named.crossFileSpanScore})`);
  }
  if (features.named.hasErrorStack >= 0.5) {
    reasons.push("contains error stack or failure signal");
  }

  // Confidence gating: fall back to OPEN_AGENT if specialized confidence is too low
  if (route !== "OPEN_AGENT" && confidence < confidenceThreshold) {
    reasons.push(`confidence ${confidence} < gate ${confidenceThreshold}, falling back to OPEN_AGENT`);
    route = "OPEN_AGENT";
  }

  if (reasons.length === 0) {
    reasons.push(`linear classifier selected ${route} (p=${confidence})`);
  }

  return {
    route,
    confidence,
    probabilities,
    matchedPrimitive: route === "PRIMITIVE_AST" ? matchedPrimitive : undefined,
    reasons,
    features,
    weightsSource: source,
  };
}
