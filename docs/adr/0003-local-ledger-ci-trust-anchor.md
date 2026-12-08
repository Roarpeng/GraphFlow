# ADR-003: The local hash-chained ledger is forensic; CI verification is the trust anchor

- **Status:** accepted (revised 2026-12-05)

## Context

Evidence has two different jobs. On the developer's machine it answers "what did the
agent do here?" after the fact. In CI it answers "can this PR be trusted?" — and CI is
the only execution point the developer cannot edit away.

An unsigned hash chain detects partial edits, reordering and deleted lines. It does
not stop someone who can rewrite the whole file, and the machine owner can.

## Decision

- `.graphflow/evidence-ledger.jsonl` (self-ignored, local only) is a SHA-256 hash
  chain: `entryHash = sha256(prevHash + "|" + canonicalJson(body))`. It is forensic
  data and is described as such in the CLI help.
- `graphflow verify-pr` recomputes blast radius, affected tests and policy
  independently in the user's own CI runner and emits the attestation (JSON + SARIF).
  That output is the only externally trusted evidence.
- No signatures and no key management in this version. A failed ledger write is
  reported explicitly (`evidenceStatus: "UNRECORDED"`), never swallowed.

## Consequences

Whoever has write access to the base branch (threat level L3) is not defended
against; this is stated rather than papered over with the word "tamper-proof".
Signed policies and key management are on the deferred list in the development guide.
