# ADR-006: The repository policy lives in `graphflow.policy.json` at the repo root; CI reads the base branch

- **Status:** accepted (new, 2026-12-05)

## Context

`src/graphflow-dir.ts` writes a `.gitignore` containing `*` into `.graphflow/` of
every workspace. Anything stored there — a policy, a rule set — is never committed,
so CODEOWNERS cannot protect it and CI cannot read it. An earlier plan placed the
policy at `.graphflow/policy.yaml` and would have silently never shipped.

## Decision

- Policy file: `graphflow.policy.json` at the repository root, tracked in git. It is
  separate from `graphflow.config.json` (personal workspace binding, not tracked).
- Format: JSON with comments (JSONC), parsed by the existing `stripJsonComments`
  plus `JSON.parse`. No new dependency, no hand-written YAML parser.
- Missing file: the engine runs on inert defaults (advisory, no rules) so the
  personal, frictionless experience is unchanged.
- Unparseable file: advisory falls back to defaults with a warning; `strict`
  fails closed.
- CI always evaluates with the policy from the base branch. A PR that changes the
  policy is reported as its own finding and goes through the host's native Code
  Owner review.

## Consequences

No YAML support. The host's branch protection and CODEOWNERS are the trust source
for the policy, so no signing mechanism is needed. `scripts/release-preflight.mjs`
fails when the policy file is ignored by git, and (in extended mode) when it is not
tracked.
