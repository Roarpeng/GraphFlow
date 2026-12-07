# ADR-002: Keep the host prefix cache intact; hooks only intercept at tool boundaries

- **Status:** accepted (2026-12-05)

## Context

Rewriting the system prompt or earlier turns of a conversation from a plugin defeats
the host's prefix cache and raises the bill. GraphFlow must never be the cause of
that.

## Decision

`host-interceptor.ts` never injects into or rewrites the conversation prefix.
Governance happens in `PreToolUse` (deny or exit code 2) and `PostToolUse`
(validate and record). `UserPromptSubmit` may only append a hint at the tail.

The exact `tools/list` wire definitions are part of that prefix. Their SHA-256 is
pinned by `tests/tool-schema-hash.test.ts`; any change to a tool description or
schema must update the pin deliberately.

## Consequences

- `interceptUserPromptSubmit` returns `allow` or `hint` only, fails open on internal
  errors, and `GRAPHFLOW_PROMPT_REFLEX=0` disables it entirely.
- The wire schema stays lean (under 460 tokens for all four tools). New optional
  arguments that only matter in rare flows are accepted by the tool implementation
  without being added to the wire schema; the tool's response text names them when
  they are needed (for example `policyAck`).
- Policy rejections travel through the existing per-call protocol message
  (`permissionDecision: "deny"`), never through the conversation prefix.
