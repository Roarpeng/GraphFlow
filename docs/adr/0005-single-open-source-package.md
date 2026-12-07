# ADR-005: One open-source package, no commercialization for now

- **Status:** accepted (replaces the previous ADR-005 of 2026-11-30)

## Context

The first revision of the v5 guide split the product into an Apache-2.0 core and a
commercial `@graphflow-ee/*` layer with an offline licence key. Charging is off the
table for now.

## Decision

Every v5 capability ships in `@roarpeng/graphflow` under Apache-2.0: policy engine,
hash-chained ledger and `verify-ledger`, CI `verify-pr` with SARIF, precision
benchmark and `audit-repo`, elicitation with graceful degradation, edit-path circuit
breaker, `recover` / `rollback`, architecture invariants. There is no licence key, no
signed policy, no separate package and no rule-count limit.

`src/index.ts` exposes one minimal, experimental extension interface
(`GraphFlowGateExtension`) for programmatic registration by library consumers. It
never loads code from configuration files.

## Consequences

No revenue path. In exchange: a single package, no key management, and identical
behaviour locally and in CI. Commercialization is re-evaluated only after the
precision benchmark is published and `verify-pr` has run on external repositories;
the development guide deliberately sets no pricing.
