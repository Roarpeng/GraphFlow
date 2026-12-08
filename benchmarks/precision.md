# GraphFlow call-site precision

_GraphFlow 4.0.0 · 7 hand-labelled fixtures · 8 targets · 12 labelled call sites · 1 routing case · measured by `npm run bench -- --precision`_

The labels are written by hand (`tests/fixtures/.precision/`) and are the ground truth. A *false positive* is a call site the engine counts that the labels do not list.

## Call-site recall

| Metric | Value |
|---|---:|
| Labelled call sites | 12 |
| Missed (false negatives) | 0 |
| Recall | 100% |

## False positives by evidence tier

| Tier | How a call site is tied to the target | True positives | False positives | False-positive rate |
|---|---|---:|---:|---:|
| `proven` | the semantic index resolved the call target | 11 | 0 | 0% |
| `typed` | the receiver's declared type names the method's class | 0 | 0 | — |
| `heuristic` | a name match backed by an import, a package scope or the same file | 1 | 5 | 83.3% |

A policy with `blastRadius.countTier: "proven"` counts only the first tier: on these fixtures that tier has 0 false positive(s) in 11 counted call sites. The heuristic tier's rate is what the fixtures measure, not a bound for other repositories.

## Known false-positive classes

| Fixture | Target | What the engine reports |
|---|---|---|
| barrel-shadow | `src/hub.ts#greet` | nothing (correctly excluded) |
| duck-receiver | `src/a.ts#A.cancel` | `src/duck.ts:5 (heuristic)` |
| local-shadow | `src/hub.ts#greet` | `src/shadow.ts:4 (heuristic)`, `src/shadow.ts:9 (heuristic)`, `src/shadow.ts:13 (heuristic)` |
| package-scope | `go/p/helper.go#helper` | `go/p/other.go:5 (heuristic)` |

## Affected-test routing

| Metric | Value |
|---|---:|
| Recall of the labelled tests | 100% |
| Routed tests that were not needed | 0% |

## Timing (this machine, average per query)

| Step | Average |
|---|---|
| Index build per fixture | 10–99 ms |
| Blast-radius query, warm index | 1–9 ms |
| Affected-test routing | 1–9 ms |

<sub>Reproduce with `npm run build && npm run bench -- --precision`. To measure another repository: `npm run bench -- --precision --repo <path> --labels <labels.json>`.</sub>

