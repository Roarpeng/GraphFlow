---
name: graphflow
version: 5.0.1
display_name: GraphFlow v5.0 代码变更编译器
display_name_en: GraphFlow v5.0 Code Change Compiler
author: roarpeng
description: Code Change Compiler with 0-token routing, minimal PRIMITIVE_AST packets, session dedup, executable AST primitives, and 1-line PASS transforms.
description_zh: 具备 0-token 路由、极简 PRIMITIVE_AST 数据包、会话级去重、可执行 AST 原语与单行 PASS 验证的代码变更编译器。
description_en: Code Change Compiler with 0-token routing, minimal PRIMITIVE_AST packets, session dedup, executable AST primitives, and 1-line PASS transforms.
---

# GraphFlow v5.0.1 Routing Policy

- **When `gf_packet` returns `PRIMITIVE_AST`, call `gf_transform` directly. Once tests pass, finish immediately — do NOT re-call `gf_packet` on the same target or probe global `graphflow --help`.**
- **Native shell (`NATIVE_FAST`)**: short read-only commands (`git diff/status/log`, `ls`, `rg`, `sed`, `cat`), small known edits, and greenfield repositories.
- **v5.0.1 Dual-Entry MCP (`GRAPHFLOW_MCP_PROFILE=v5`)**:
  - `gf_packet({ task, target?, maxTokens?, fullIr?, force? })` → minimal `PRIMITIVE_AST` packet (`<= 1,500 B`) or `<= 2,000 est. tok` IR packet; repeat calls return 1-line `UNCHANGED` (`< 120 B`).
  - `gf_transform({ op | ops | candidates, verifyCmd? })` → applies AST micro-op(s) with `contract-guard` and returns 1-line `PASS`.
