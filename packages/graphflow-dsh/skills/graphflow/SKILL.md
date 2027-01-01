---
name: graphflow
version: 5.0.2
display_name: GraphFlow v5.0 Code Change Compiler
author: roarpeng
description: Code Change Compiler with 0-token routing, PRIMITIVE_AST body+testAnchor packets, and atomic gf_transform.
---

# GraphFlow v5.0

- **2-call fast path**: Call `gf_packet({ task, target? })` → includes target body + `testAnchor` + `primitiveSchema`. Do NOT `sed` source/test files or re-call `gf_packet`.
- Call `gf_transform({ ops: [ADD_OPT_PARAM(+bodyPatch), ADD_TEST_CASE], verifyCmd })` once to apply, guard, verify (auto-rollback on fail), and finish on `PASS`.
- Native shell (`NATIVE_FAST`): `git status/diff/log`, `ls`, `rg`, greenfield scaffolds.
