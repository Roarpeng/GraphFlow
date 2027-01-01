---
name: graphflow
version: 4.1.0
display_name: GraphFlow 外科手术级代码引擎
display_name_en: GraphFlow Surgical Code Engine
author: roarpeng
description: High-ROI local AST slicing, cross-file blast radius, affected-test routing, and dehydrated test/build execution for coding agents.
description_zh: 面向高收益场景的本地 AST 切片、跨文件爆炸半径、受影响测试路由与长输出脱水工具。
description_en: High-ROI local AST slicing, cross-file blast radius, affected-test routing, and dehydrated test/build execution for coding agents.
allowed-tools:
  - "gf_read"
  - "gf_edit"
  - "gf_exec"
  - "gf_macro"
examples_zh:
  - "折叠大文件骨架并切片目标符号"
  - "评估跨文件未知影响面"
  - "路由并运行受影响的测试"
examples_en:
  - "Fold a large file skeleton and slice target symbols"
  - "Check unknown cross-file blast radius"
  - "Route and run affected tests"
---

# GraphFlow v4.1

Use GraphFlow **only where it beats native tools** — do NOT wrap every shell command or tiny edit in MCP round-trips.

## Use Native Host Tools Directly
- Ordinary short read-only shell commands: `git diff`, `git status`, `git log`, `ls`, `sed`, `cat`, `rg`, `uptime`, `head`, `tail`.
- Small files or known line-range edits (single-file incremental changes where you already know the exact location).
- Greenfield small modules created from scratch.

## Use GraphFlow MCP Tools
- `gf_read`: large-file skeletons (`skeleton: true`), exact `file#symbol` slicing with cross-file type closure, or unknown bilingual/keyword search (`q`). Pass the absolute workspace path as `rootDir` when uncertain.
- `gf_edit`: direct single-step commit by default for safe small edits; reserve `mode: "prepare"` → `mode: "commit"` strictly for risky multi-file refactors or renames. Contract errors block by default; `policy: "warn"` overrides intentionally.
- `gf_exec`: use for `cmd: "affected-tests"` (returns top 10 + counts, `< 2.5 KB`; pass `full: true` to expand) and noisy test/build suites. Executes by default (`preview: true` or `run: false` to preview). Passing outputs `≤ 4 KB && ≤ 80 lines` return inline with no `gfo:` handle; larger outputs are dehydrated with a handle.
- `gf_macro`: inspect, approve, and activate effectful macros before running. `action: "brief"` returns the branch handoff capsule.

Remember: when upgrading from v4.0.0 to v4.1.0, re-run `graphflow install` (or copy this `SKILL.md` to `~/.agents/skills/graphflow/SKILL.md`) so the host agent picks up the new routing rules.
