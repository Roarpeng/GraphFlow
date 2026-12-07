# ADR-001: Freeze the token-saving feature line; gate + ledger become the main axis

- **Status:** accepted (revised 2026-12-05)
- **Supersedes:** the freeze list in the first revision of the v5 development guide

## Context

The token-saving feature line (slicing, document graph, output dehydration, Chinese
recall, task reflection) is 9 files / 404 KB — 36% of `src/` — while the evidence
ledger is 0.3%. Larger context windows and prefix-cache discounts keep reducing the
marginal value of context compression (external figures; cite sources before quoting
them publicly).

A first freeze list named whole files (`slicer.ts`, `semantic-index.ts`, ...). That was
wrong at file granularity: `computeBlastRadius` imports `semantic-index.ts`,
`name-index.ts` and `identifier-regex.ts` (`src/blast-radius.ts:53-60`), and
`dehydrator.ts` hosts the affected-test router.

## Decision

Freeze new features on the token-saving line; keep bug fixes and backward
compatibility. The freeze is per feature, not per file:

- Frozen: slice budgets, dehydration ratios, document graph, Chinese recall, prompt
  reflex, task reflection.
- Not frozen (core infrastructure inside the same files): the workspace AST index and
  root resolution in `slicer.ts`, `resolveAffectedTests` in `dehydrator.ts`, the
  semantic index, the name index and identifier regex helpers.

New engineering time goes to the policy engine, the hash-chained ledger, CI PR
verification, the precision benchmark and architecture invariants.

## Consequences

Existing saving numbers stay in the README as measured results from
`benchmarks/latest.md`, not as a promise. Nothing in the frozen line may grow a new
user-facing feature without a new ADR.
