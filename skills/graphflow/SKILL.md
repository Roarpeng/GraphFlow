---
name: graphflow
version: 5.1.0
display_name: GraphFlow v5.1 Code Change Compiler
author: roarpeng
description: Code Change Compiler with 0-token routing, self-sufficient packets, escape-free DSL, 1-to-N fanout, and atomic gf_transform.
---

# GraphFlow v5.1

- **Existing-repo 2-call path**: Step 1 calls ONLY `gf_packet({ task, target: "file#symbol" })` (returns code, `testAnchor`, `verifyCmdHint`, `opSchemas`). Do NOT call `read`, `grep`, or `skill` beforehand. Step 2 calls `gf_transform({ dsl, verifyCmd })` using **escape-free DSL** (no JSON escaping): `<<<PATCH file=path [fanout=<glob>]` / `===OLD` / `===NEW` / `<<<END`, `<<<FILE file=path`, `<<<REPLACE file=path symbol=name`, `<<<TEST file=path name="..." afterLine=N`.
- **1-to-N isomorphic edits**: Emit ONE `<<<PATCH` with `fanout=<glob>` on the seed file; the engine adapts sibling symbols and verifies all files atomically.
- **Empty/new project (0→1) 1-call path**: Call `gf_transform({ dsl: "<<<FILE ...<<<END", verifyCmd })` directly in Step 1.
- Native shell only for pure read-only inspection (`git status/diff/log`, `ls`).
