# ADR-004: TypeScript first; promise precision per resolution tier, not "zero false positives"

- **Status:** accepted (revised 2026-12-05)

## Context

`computeBlastRadius` already decides every call site at one of three evidence
strengths:

1. **proven** — the semantic index resolved the call target (`resolveCall`,
   confidence at or above `SEMANTIC_CONFIDENCE_MIN`);
2. **typed** — the receiver's inferred static type matched (inheritance aware);
3. **heuristic** — fallback rules: import match, namespace import, implicit package
   scope, duck-typed receiver.

The third tier is where over-approximation comes from (barrel re-exports, same-named
methods on unrelated receivers, same-package non-method calls).

## Decision

Expose the tier on every reported call site (`resolution`) and add
`provenCallSites` next to `totalCallSites`. The public promise becomes measurable:

- proven tier: zero false positives by construction;
- heuristic tier: the measured false-positive rate, published in
  `benchmarks/precision.md`;
- affected-test routing: recall is the promise (no missed test); the over-selection
  rate is published as a cost.

Policies can count proven call sites only (`blastRadius.countTier: "proven"`); the
default stays `"all"` so existing thresholds do not drift.

## Consequences

The earlier blanket statement "zero false positives for TypeScript repositories" is
withdrawn: it contradicted the guide's own truthfulness clause. Other languages stay
community-level and are not covered by these numbers.
