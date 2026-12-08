# ADR-009: The policy is seeded from what the repository shows, and a rule the current tree violates is never written

- **Status:** accepted (new, 2026-12-08; amends [ADR-007](./0007-architecture-invariants-are-data.md))

## Context

ADR-007 makes a rule cheap to write and safe to add, but somebody still has to find
the rules. The repository already shows them: a fix commit that removes an import from
a route says the routes do not import it, and a layout with `src/` beside `tests/` says
production code does not import the tests. A gate that waits for rules nobody writes
down stays empty. The day-one problem then comes back in another form, as a generated
rule that blocks on the current tree. And what the layout says about a public
entrypoint needs a rule kind ADR-007 did not have.

## Decision

- `graphflow init` writes `graphflow.policy.json`, or extends the policy that is
  already there. `enforcement` is `advisory` unless `--strict` is given. The command
  used to be a second name of `graphflow install`; it is the bootstrap since
  2026-12-08.
- Candidates come from two places: the layout (`src/` beside `tests/` gives
  `no-test-imports-in-src`; a public entrypoint `src/index.ts`, `src/index.js` or
  `src/lib.rs` gives `no-internal-export-leak`) and the fix commits of the last
  `--days` days, 365 by default, mined as `graphflow audit-repo --mine-rules` mines
  them. A rule the policy already has is not proposed again.
- Every candidate runs on the working tree first. Only a rule with no violation is
  written; the others are reported as skipped, with the number of violations.
- The serialized policy goes through the canonical parser before it touches the disk.
- `--ci` also writes `.github/workflows/graphflow-gate.yml`, which runs the composite
  action `action.yml`. `--git-hook` adds a block to the git `pre-push` hook, between
  `# GRAPHFLOW-IMMUNE-BEGIN` and `# GRAPHFLOW-IMMUNE-END`, that runs
  `graphflow policy invariants`. A user hook that is already there is kept, and a
  second run does not duplicate the block. `--all` does both; `--dry-run` writes
  nothing.
- `graphflow immunize` does the same later, from the fix commits of the last `--days`
  days (180 by default) that at least `--min-evidence` commits support (2 by default).
  It is a preview until `--apply`, and a second run adds nothing. Dead-ends of the
  session bus ([ADR-008](./0008-cross-agent-session-bus.md)) that failed twice or more
  are printed as hints; they do not become rules.
- ADR-007 gets a fifth rule kind, `forbidExport`: files matching `in` do not export
  `symbol`, or a name that matches the regular expression `pattern`. An invalid
  expression is a configuration error.
- `forbidCallInPath` gets an optional `receiverType`. With it, a member call counts
  only when the semantic index resolves it to that class, or when the receiver is
  declared with that type in the same file. The index also resolves a call that
  reaches `from` through a barrel file.

## Consequences

A rule that would catch a real problem is left out whenever old code violates it.
That is the price of no false block on day one; `graphflow immunize` offers the rule
again once the code is fixed. Rules mined from commits are only as good as the commit
messages, which is why `immunize` asks for evidence from more than one. The clean
check reads the working tree, so it says what this checkout violates, not what the
main branch violates. A receiver whose type is declared in another file and is not
resolved by the index does not match `receiverType`. The pre-push hook runs whatever
`graphflow` is first on the path, or `./dist/cli.js` of the repository, so the rule it
enforces comes from that build.
