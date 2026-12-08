# ADR-007: Architecture invariants are data in the policy; only an introduced violation blocks; extension hooks are registered in code

- **Status:** accepted (new, 2026-12-05; amended 2026-12-08 by [ADR-009](./0009-repository-immune-system.md): a fifth kind, `forbidExport`, and `receiverType` for `forbidCallInPath`)

## Context

A general model does not know a team's architecture rules ("controllers never import
the database client", "HTTP goes through `lib/http`", "this public function keeps its
parameters"). The rules exist, but only in review comments, and are enforced
inconsistently. A rule that blocks CI on day one also fails every pull request that
touches code written before the rule existed, which is how such gates get switched
off again. And a gate that can load code named in a configuration file would let a
pull request run arbitrary code in CI.

## Decision

- Five rule kinds live in `graphflow.policy.json` under `invariants`:
  `forbidImport`, `forbidCallInPath`, `requireWrapper`, `signatureFreeze` and, since
  2026-12-08, `forbidExport`. A rule is data; the number of rules is not limited.
- `src/invariants.ts` compiles them into assertions over the AST the index already
  holds. No LLM, no new engine, no type information: a rule sees names.
- A rule reports only what a change **introduces**. The baseline is the merge base in
  `verify-pr` and the file's current content in `gf_edit`. A violation the baseline
  already had is reported as a note and never blocks. So a rule can be added while
  old code still violates it.
- Locally (`gf_edit`) a violation is a warning; it rejects the edit only under
  `enforcement: "strict"`. In CI an introduced violation is an error, and blocks only
  under the base branch's strict enforcement, like every other gate finding.
- A rule may only block in CI once `graphflow policy invariants` reads `OK` for it on
  the merged main branch.
- The public extension point is `registerGateExtension()` in `src/index.ts`:
  `evaluateInvariants` adds findings, `onAttestation` observes the finished report.
  Registration is in code, for the current process. Nothing in a policy file can name
  an extension. Hooks are synchronous and marked `@experimental`.
- `graphflow audit-repo --mine-rules` suggests candidates from fix commits and
  co-change pairs. It prints advice and writes nothing.

## Consequences

Name-based rules can mistake a method that merely shares a name for the function meant
(`service.fetch()` is not `fetch`), which is why `receiver.name` and `from` exist and
why the clean-on-main gate is required before a rule blocks. CommonJS `require()` and
dynamic `import()` are found by a text scan of JS/TS files, not by the AST. Every
policy invariant becomes one SARIF rule with the rule's own id, so a rule id may use
letters, digits, `_` and `-` only. An extension that throws makes the verification a
configuration error (exit 2): the gate cannot vouch for what it could not check. The
sync-only hook interface may be widened later; that is the compatibility risk the
`@experimental` mark announces.
