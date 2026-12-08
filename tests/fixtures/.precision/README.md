# Precision fixtures

Hand-labelled mini-projects for the call-site precision benchmark (ADR-004).

- `node scripts/benchmark.mjs --precision` (after `npm run build`) measures them and rewrites
  `benchmarks/precision.md`.
- `tests/blast-radius-precision.test.ts` measures the same fixtures against the sources and
  fails on any missed call site or on any false positive outside the heuristic tier.

## Layout

Each directory is one fixture: the project files, plus `labels.json` with the truth.

```json
{
  "name": "direct",
  "purpose": "what the fixture stands for",
  "targets": [{ "file": "src/hub.ts", "symbol": "greet", "callers": ["src/a.ts:3"] }],
  "routing": [{ "changed": ["src/hub.ts"], "affected": ["tests/a.test.ts"] }]
}
```

`callers` lists **every** real call site of the target as `file:line`; a call site the engine
counts but the labels do not list is a false positive. `routing` states which test files a
change to `changed` must route to.

## Rules

- The labels are the ground truth. Never adjust them to what the engine reports; when the
  engine and the labels disagree, either the engine is wrong or the label is — find out which.
- Every known false-positive class gets its own fixture, and its `purpose` says which call
  site must never be labelled `proven` or `typed`.
- Line numbers are part of the labels: re-label after editing a fixture file.

The directory is dot-prefixed on purpose: the workspace index skips dot-directories, so these
mini-projects never enter the call graph of GraphFlow itself.
