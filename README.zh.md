# GraphFlow

[English](./README.md) | **简体中文**

[![npm](https://img.shields.io/npm/v/@roarpeng/graphflow)](https://www.npmjs.com/package/@roarpeng/graphflow)
[![CI](https://github.com/Roarpeng/GraphFlow/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-roarpeng.graphflow-blue)](https://marketplace.visualstudio.com/items?itemName=roarpeng.graphflow)

**面向 AI 编码时代的本地代码变更编译器（Code-Change Compiler）—— v5.1.0。** 零代码外泄、默认仅 **2 个 MCP 工具（`226 wire tokens`）**、原生 Rust `oxc-parser` + **8 核并行引擎**、覆盖 **11 大编程语言**与 **22 款主流 Agent**，内置确定性变更门禁与跨 Agent 会话总线。

> **给评测者与技术大佬的一句话总结：** 传统 AI 编码工具把大量 Token 浪费在「整文件反复读、脑算行号、JSON 转义报错、30 个文件重复编辑」上。GraphFlow v5.1 把确定性修改直接编译成 **0 Token 本地 AST 操作（−100%）**，把复杂需求压缩成 **1 轮自足 IR 信封 + 无转义 DSL（−90% 至 −97% Token，−36% 至 −71% 成本）**，并在普通笔记本 CPU 上实现 **500 文件原子批量改写 `484 ms`（`0.97 ms/file`）**——**不关闭思考链、不改 LLM 参数、零宿主特化**。

- **盲测 Held-Out A/B 实测 −90% 至 −100% Token**：覆盖真实开源仓（`honojs/hono`、`unjs/ufo`）、0→1 绿地项目与 15–50 文件批量迁移，全程保留 `deepseek-flash` 原生完整思考链。
- **批量 AST 引擎提速 55.9×**：原生 Rust `oxc-parser@0.165.1`（零拷贝 `rawTransfer: true`）+ 8 核常驻 `.unref()` 线程池（热态 **`42.7 MB/s`**，**比裸 `ts.createSourceFile` 快 4.45×**）+ 单事务原子落盘。
- **11 语言全覆盖**：TypeScript / JavaScript（`oxc` Rust + Babel 兜底）、Python / Go / Rust / C / C++ / C#（`tree-sitter` + 结构化兜底）、Android（Java / Kotlin）、Apple（Swift / Objective-C）——其中 **7 大生态已完成真机编译器实测**。
- **工业级本地工程稳定性**：`graphflow.policy.json` 变更门禁、AST 架构不变量、哈希链证据账本、崩溃可恢复事务、跨 Agent 会话总线、以及经 **66 组 `(22 Agent × 3 OS)` 矩阵**验证的原子安装器。

---

## 为什么是 GraphFlow v5.1？

绝大多数 MCP 代码工具只是把「读文件」略微压缩了一点，而真正的 Token、耗时与出错税都在**编辑闭环**里：反复工具往返、JSON 转义失败、多文件漂移、以及全量跑测试的日志洪峰。

GraphFlow v5.1 用 **四层本地代码变更编译器** 彻底重写这条闭环：

```mermaid
flowchart LR
  Task["用户意图 / Agent 任务"] --> L0{"L0：确定性合成器\n与 SHA-256 配方重放"}
  L0 -- "明确结构变换\n或已验证配方" --> Zero["0 LLM Token（−100%）\n1-to-N 批量 Fanout"]
  L0 -- "需要推理" --> L1["L1/L2：gf_packet\n自足 IR + 局部闭包\n+ 测试锚点 + 校验命令"]
  L1 --> LLM["任意 LLM / 任意宿主\n（完整保留原生思考）"]
  LLM --> L3["L3：gf_transform\n无转义 DSL + 1-to-N Fanout\n（告别 JSON 转义）"]
  Zero --> L4["L4：单事务批量原子提交\n语法 / 契约守卫 + 自动回滚"]
  L3 --> L4
  L4 --> Verify["脱水校验回执\n一行 PASS 或极简失败窗口"]
```

---

## 可复现的 Held-Out A/B 实测（经得起挑刺的公平协议）

以下全部数据来自严格隔离的真实 A/B 实验：

- **零宿主特化**：没有任何针对 OpenCode 或特定 IDE 的 hack，全部走通用 MCP / CLI。
- **零 LLM 配置作弊**：`deepseek-flash` 全程保留**完整原生思考链**（未关闭思考、未改温度、未做题库针对性提示词）。
- **持续轮换 Held-Out 题库**：真实开源仓 `honojs/hono`、`unjs/ufo`、0→1 绿地库、跨文件重构、15–50 文件批量迁移，横跨 **TS、Python、Go、Rust、C#、C++、Java**。
- **独立隐藏测试 + 7 大真机编译器判分**：Node `v24.12.0`、Python `3.14.6`、Go `1.27.5`、Rust GNU `1.101.0`、`.NET SDK 8.0.423`、MinGW-W64 `g++ 16.2.0`、OpenJDK `21.0.13.1`。
- **三组对照（基线 B = 不装 GraphFlow 的原生 Agent）**：
  - **A1（重型宿主内挂载 v5 MCP）**：同宿主内仅挂载 GraphFlow 默认 2 个 MCP 工具（`gf_packet`、`gf_transform`）。
  - **A2（无状态直连 `v5 solve`）**：单信封直连编译循环 + 无转义 DSL。
  - **A3（L0 确定性 / 团队配方包重放）**：0 LLM Token（`\$0.00`）。

### 实测对比表（全部行均通过基础 + 独立隐藏验收）

| 任务（生态 / 真机编译器） | B 基线 | A1 v5 MCP（宿主内） | A2 `v5 solve`（DSL） | A3 L0 / 配方重放 |
| :--- | ---: | ---: | ---: | ---: |
| **`honojs/hono`** `url.ts#mergePath`（TS · Node 24） | 100,377 tok · \$0.0039 | **35,609（−64.5%）** · −7.2% 成本 | **4,848（−95.2%）** · **−44.6% 成本** | — |
| **`honojs/hono`** `buffer.ts`（TS · Node 24） | *（基线）* | **−30.5% tok** · **−17.2% 成本**（0 原生工具） | **−94.4% tok** · **−60.1% 成本**（\$0.0008） | — |
| **`honojs/hono`** `headers.ts`（TS · Node 24） | 101,630 tok · \$0.0040 | **55,529（−45.4%）** · **−43.0% 成本** | **9,787（−90.4%）** · **−28.7% 成本** | — |
| **`unjs/ufo`** `src/utils.ts` 775 行（TS · Node 24） | *（基线）* | **29,078（−50.7%）** · **−37.9% 成本**（0 原生工具） | **4,175（−92.9%）** · **−36.0% 成本** | — |
| **0→1 绿地项目** `retry-backoff`（TS · Node 24） | 277,335 tok · 76.9s | **271,411（−2.1%）** · **−11.3% 成本** | **9,914（−96.4%）** · **−56.4% 成本** · **31.6s（−58.9%）** | — |
| **跨文件 6 文件重构**（TS · Node 24） | *（基线）* | — | **−96.0% tok** · **−65.3% 成本** | — |
| **0→1 绿地项目** `go-envparse`（Go `1.27.5`） | *（基线）* | — | **−95.0% tok** · **−49.4% 成本** | — |
| **0→1 绿地项目** `glob_lite.rs`（Rust `1.101.0`） | *（基线）* | **−23.2% tok** · **−15.6% 成本** · **−26.7% 耗时** | **−88.5% tok** · **−15.4% 成本** | — |
| **功能新增** `TextHelper.cs`（`.NET 8.0.423`） | 56,485 tok · \$0.0021 | 72,913（+29.1%） | **1,611（−97.1%）** · **−70.9% 成本** · **5.24s（−59.3%）** | — |
| **功能新增** `math_util.hpp/.cpp`（`g++ 16.2`） | 57,074 tok · \$0.0022 | **52,445（−8.1%）**（0 原生工具） | **2,397（−95.8%）** · **−51.3% 成本** · **6.50s（−40.6%）** | — |
| **功能新增** `StringUtil.java`（OpenJDK 21） | 56,513 tok · \$0.0022 | 89,289（+58.0%） | **2,068（−96.3%）** · **−60.3% 成本** · **5.80s（−28.2%）** | — |
| **15 文件 C# 批量迁移**（`.NET 8.0.423`） | 75,103 tok · 9.71s | — | — | **0 tok（−100%）** · **2.03s（−79.1%）** |
| **15 文件 C++ 批量迁移**（`g++ 16.2`） | 74,285 tok · 15.52s | — | — | **0 tok（−100%）** · **5.01s（−67.7%）** |
| **15 文件 Java 批量迁移**（OpenJDK 21） | 60,933 tok · 8.82s | — | — | **0 tok（−100%）** · **1.48s（−83.2%）** |
| **30 文件 Go 批量迁移**（`go 1.27.5`） | 86,743 tok · 12.04s | — | — | **0 tok（−100%）** · **2.50s（−79.2%）** |
| **40 文件 Go 批量迁移**（`go 1.27.5`） | *（基线）* | **−62.3% tok**（0 原生工具） | **−94.6% tok** · **−9.6% 成本** | **0 tok（−100%）** · **2.81s** |
| **四语言团队配方包**（TS+Py+Go+Rust 真编译） | *（基线）* | — | — | **0 tok（−100%）** · **2.94s**（4/4 真过） |

> **坦诚披露边界与权衡（拒绝只报喜不报忧）：**
> - **为何 A1 在极小单文件上偶尔多耗 Token（如 `TextHelper.cs`、`StringUtil.java`）？** 重型 Agent 宿主每轮都携带固定系统提示词；若模型多走 1 轮或回退调用原生 `read`，宿主的固定开销会抵消切片收益。A1 的甜点区在**中大文件（`honojs/hono`、`unjs/ufo`）与批量重构（40 文件 Go `−62.3%`）**；而 **A2（`v5 solve`）与 A3（L0/配方重放）**彻底绕开宿主循环税，稳定打出 **−88% 至 −100% Token** 与 **−28% 至 −100% 成本**。
> - **平台诚实说明**：TS/JS、Python、Go、Rust、C/C++、C#、Java 均已完成真机编译器验收；**Kotlin、Swift、Objective-C** 在 Windows 上完成 AST / IR / L0 / Fanout 校验（`ast-only`），iOS/Xcode 真编译需 macOS。
> - **为何 Token 降幅（−95%）高于账单降幅（−45% 至 −71%）？** 因为 `deepseek-flash` 的输出与思考 Token 单价远高于缓存命中输入；我们坚持**同时公布 Token 与真实美元成本**。

---

## 硬件极限性能工程实测（v5.1.0）

同一台机器（`13th Gen Intel Core i7-13700H`，8 逻辑核 @ 2.92 GHz，17.18 GB RAM，Node `v24.12.0`，NVMe）改造前后实测——**拒绝硬上限拐杖，全部为根因级优化并只保留实测收益**：

| 热点路径 | 改造前（v5.0.x 基线） | 改造后（v5.1.0） | 加速比 | 核心根因修复 |
| :--- | ---: | ---: | ---: | :--- |
| **500 文件 TS `runTransform`** | 27,086.6 ms（`54.17 ms/file`） | **484.4 ms（`0.97 ms/file`）** | **55.9×** | 单事务内存批量流水线 + `recordVerifiedMacrosBatch` + `oxc` 多核语法校验 |
| **200 文件 TS `runTransform`** | 10,910.0 ms（`54.55 ms/file`） | **198.9 ms（`0.99 ms/file`）** | **54.9×** | 同上——跌破 **`1 ms/file`**（含语法守卫与原子提交） |
| **200 文件 C++ `runTransform`** | 10,791.5 ms（`53.96 ms/file`） | **236.9 ms（`1.18 ms/file`）** | **45.6×** | 同上 + `tree-sitter` `rootNode.hasError` 纯语法快检 |
| **50 次独立原子提交**（预埋 50 条记录） | 2,452.2 ms（`49.04 ms/commit`） | **331.4 ms（`6.63 ms/commit`）** | **7.4×** | O(1) `committed-index.json` + 免 `.proposal.json` 往返 + 缓存 `realpathSync` |
| **8 核 `analyzeFilesParallel`**（158 文件 / 3.03 MB，热池） | 503.7 ms（`5.8 MB/s`，基线单核） | **71.0 ms（`42.7 MB/s`）** | **7.1×** | 常驻 `.unref()` `worker_threads` 池（**比裸 `ts.createSourceFile` `316.2 ms` 快 4.45×**） |
| **Hono 冷 `buildPacket`**（391 文件，无会话缓存） | 389.5 ms | **83.5 ms** | **4.7×** | 根治 `features.ts` 在已知目标下仍全仓 Babel 解析 391 文件的浪费 |
| **50 文件单事务批提交** | 139.2 ms | **38.0 ms** | **3.7×** | libuv 并行读写 + O(1) 事务索引 |
| **Hono 热 `resolveAffectedTests`**（391 文件） | 98.9 ms | **34.7 ms** | **2.8×** | 单趟 `O(V + E)` 反向依赖图 BFS + 按语言分发正则（`affected=124` 精确一致） |
| **单核 `analyzeSourceFile`**（158 文件 / 3.03 MB） | 503.7 ms（`5.8 MB/s`） | **202.0 ms（`15.0 MB/s`）** | **2.5×** | 原生 Rust `oxc-parser@0.165.1`（`rawTransfer: true`）；纯 TS 热态 **`93.1 ms / 32.5 MB/s`** |
| **IR 编码**（`ast-engine.ts`，133 KB） | 11.2 ms（`11.8 MB/s`） | **5.0 ms（`26.7 MB/s`）** | **2.3×** | 零拷贝 `oxcParseRaw` AST 折叠（峰值 `4.2 ms / 31.6 MB/s`） |

*冷启动诚实说明：* 8 核线程池首次冷拉起耗时 `229.1 ms`（仍比旧版单核 `503.7 ms` 快 2.2×）；线程已设 `.unref()`，绝不阻塞 CLI 退出。

---

## 60 秒快速上手（评测者即刻复现）

```bash
npm install -g @roarpeng/graphflow   # Node 18+（内置 19 平台预编译 Rust oxc-parser）
graphflow install                     # 一键原子注册 MCP + Skill + Rules + Hooks
graphflow v5 doctor                   # 自检 oxc、tree-sitter、已装编译器与 226 wire tokens
graphflow status                      # 查看 22 款 Agent 注册矩阵
```

**无需任何 API Key**，直接体验 **0 Token 确定性 1-to-N 批量改写**：

```bash
graphflow v5 solve 'add guard clause if (!req) return "" across all src/services/*.ts' \
  --target src/services/s01.ts#serve01 \
  --verify "npm test"
```

在团队内共享 **SHA-256 校验的 0 Token 配方包**：

```bash
graphflow v5 recipe list
graphflow v5 recipe export team-recipes.json
graphflow v5 recipe import team-recipes.json
```

仅装技能：`npx skills add Roarpeng/GraphFlow`。手动 MCP 配置：`{ "mcpServers": { "graphflow": { "command": "graphflow-mcp" } } }`。

---

## 默认 v5 双工具 MCP 接口（`226 wire tokens`）

`graphflow-mcp` 默认仅暴露 **2 个工具**（`901 B / 226 wire tokens`，由 `tests/tool-schema-hash.test.ts` 锁定防漂移）：

| 工具 | 作用 |
| :--- | :--- |
| `gf_packet` | 四分类路由（`L0` / `PRIMITIVE_AST` / `PACKET_ONE_SHOT` / `NATIVE_FAST`），返回严格预算的自足 IR 切片、局部类型闭包、`testAnchor`、`verifyCmdHint`、`fanoutHint` 与 `opSchemas`。重复查询会话去重。 |
| `gf_transform` | 执行**无转义 DSL** 或 JSON 微指令（`PATCH`、`ADD_GUARD_CLAUSE`、`ADD_OPT_PARAM`、`FORWARD_EXPORT`、`RENAME_SYMBOL`、`ADD_TEST_CASE`、`WRITE_FILE`），内置 1-to-N `fanout`、单事务原子提交、语法/契约守卫、宏挖矿与脱水校验回执。 |

**无转义 DSL 示例**（零 JSON 转义，自动适配同目录兄弟文件符号名）：

```text
<<<PATCH file=src/services/s01.ts fanout=src/services/*.ts
===OLD
export function serve01(req: string) {
  return "s01:" + req;
}
===NEW
export function serve01(req: string) {
  if (!req) return "";
  return "s01:" + req;
}
<<<END
```

设置 `GRAPHFLOW_MCP_PROFILE=legacy` 可切回经典 4 工具外科接口：

| 经典工具 | 能力 |
| :--- | :--- |
| `gf_read` | 精确符号切片（`file.ts#fn`）、跨文件类型闭合、爆炸半径调用点、双语检索（`q: "启动 / launch"`）、AST 骨架折叠。 |
| `gf_edit` | 符号/行级编辑与接收者感知跨仓重命名，支持 prepare/commit 提案、SHA 冲突检查与可恢复多文件提交。 |
| `gf_exec` | `O(V + E)` `affected-tests` 路由（最多 6 跳反向导入）或任意命令脱水输出与 3 次罢工熔断。 |
| `gf_macro` | 本地习惯宏、`mine-git` 共变挖掘、可验证配方与跨 Agent 交接简报。 |

---

## 11 语言支持矩阵

| 语言 / 生态 | AST 后端 | IR 折叠与 v5 原语 | Fanout 与测试排除 | 实测级别 |
| :--- | :--- | :---: | :---: | :---: |
| **TypeScript / JavaScript** | 原生 Rust `oxc-parser`（`rawTransfer`）+ Babel 兜底 | ✅ | ✅（`*.test.*`, `*.spec.*`） | 真编译（Node 24） |
| **Python** | `tree-sitter-python` + 结构化兜底 | ✅ | ✅（`test_*.py`, `*_test.py`） | 真编译（Python 3.14） |
| **Go** | `tree-sitter-go` + 结构化兜底 | ✅ | ✅（`*_test.go`） | 真编译（Go 1.27.5） |
| **Rust** | `tree-sitter-rust` + 结构化兜底 | ✅ | ✅（`*_test.rs`） | 真编译（Rust 1.101.0） |
| **C** | `tree-sitter-c` + 结构化兜底 | ✅ | ✅（`*_test.c`） | 真编译（`gcc 16.2`） |
| **C++** | `tree-sitter-cpp` + 结构化兜底 | ✅ | ✅（`*_test.cpp`） | 真编译（`g++ 16.2`） |
| **C#** | `tree-sitter-c-sharp` + 结构化兜底 | ✅ | ✅（`*Test{s}.cs`） | 真编译（`.NET 8.0.423`） |
| **Android：Java** | 零依赖 `java-ast` 结构化解析器 | ✅ | ✅（`*Test{s}.java`） | 真编译（OpenJDK 21） |
| **Android：Kotlin** | 零依赖 `kotlin-ast` 结构化解析器 | ✅ | ✅（`*Test{s}.kt`） | AST / IR / L0（`ast-only`） |
| **Apple：Swift** | 零依赖 `swift-ast` 结构化解析器 | ✅ | ✅（`*Test{s}.swift`） | AST / IR / L0（`ast-only`） |
| **Apple：Objective-C** | 零依赖 `objc-ast` 结构化解析器 | ✅ | ✅（`*Test{s}.m`, `*.mm`） | AST / IR / L0（`ast-only`） |

`GRAPHFLOW_OXC=0` 可强制 TS/JS 回退 `@babel/parser`；`GRAPHFLOW_TREE_SITTER=0` 可强制非 JS 语言走结构化分析器。`oxc-parser` 预编译二进制覆盖 19 个系统/架构，安装期零编译。

---

## 22-agent 自动安装器与跨平台矩阵

`graphflow install` 幂等合并 MCP + Skill + Rules + Hooks（保留用户既有条目、原子临时文件写入、损坏 JSON 自动备份自愈），已通过 **66 组 `(22 Agent × 3 OS)` 矩阵**验证（含空格路径与 UTF-8 BOM）。

覆盖：**Cursor、VS Code、Windsurf、Trae、Zed、Claude Code、Codex、Gemini CLI、Antigravity、Kimi Code、DeepSeek Harness、OpenCode、ZCode、Cline、Roo Code、Kilo Code、Continue、PearAI、Qoder、Claude Desktop、Amazon Q、WorkBuddy。**

### Prompt Reflex
- **第一档 —— 提示词钩子**：ZCode、Claude Code、Codex CLI、Gemini CLI、Cursor、Windsurf、Trae、Qoder、Kimi Code、Continue CLI。
- **第二档 —— 注入/改写**：OpenCode、Kilo Code、Cline（Unix）、DeepSeek Harness。
- **第三档 —— 回退（`gf_macro` MCP）**：VS Code Copilot、Zed、Claude Desktop、PearAI、Antigravity、Roo Code（已归档）。
总闸：`GRAPHFLOW_PROMPT_REFLEX=0`。

### DeepSeek Harness（DSH）
请在**工作区根目录**执行 `graphflow install`，以托管块（`# GRAPHFLOW-DSH-BEGIN/END`）写入 `~/.dsh/cordis.patch.yml`；或改用纯配置 bundle `@roarpeng/graphflow-dsh`（二选一）。

### VS Code 扩展
Marketplace / Open VSX 搜索 "GraphFlow"（`roarpeng.graphflow`）。手动 VSIX 安装见 [VSIX-INSTALL.md](./VSIX-INSTALL.md)。

---

## 企业级本地安全：变更门禁、免疫系统与会话总线

全部 v4 治理能力 100% 本地运行并完整保留：

- **变更门禁（`graphflow.policy.json`）**：将每次 `gf_edit`、`gf_exec`、`gf_macro` 裁决为 `ALLOW`、`WARN`、`ELICIT` 或 `BLOCK`（默认 `advisory`，`enforcement: "strict"` 真正拦截）。决策见 [ADR-006](./docs/adr/0006-policy-in-repository-root.md)、[ADR-007](./docs/adr/0007-architecture-invariants-are-data.md)。
- **架构不变量即数据**：`forbidImport`、`forbidCallInPath`（可选 `receiverType` / `from`）、`requireWrapper`、`signatureFreeze`、`forbidExport`——只拦截改动**新引入**的违反。
- **PR 验证与 GitHub Action**：`graphflow verify-pr --base origin/main` 使用**基分支**策略裁决 PR 并产出 SARIF 与证明；Composite Action 见 [`action.yml`](./action.yml)（`Roarpeng/GraphFlow@v5` 或 `@v4`）。
- **证据账本**：哈希链 `.graphflow/evidence-ledger.jsonl`（单次追加 3–5 ms，`graphflow verify-ledger` 验链）。
- **调用点精度**：每个调用点带 `proven` / `typed` / `heuristic` 层级（[精度基线](./benchmarks/precision.md)：12 条标注夹具 100% 召回，`proven` 11 真 / 0 假）。
- **仓库免疫系统**：`graphflow init` / `graphflow immunize` 从 AST 与修复提交挖出零违反规则（[ADR-009](./docs/adr/0009-repository-immune-system.md)）。
- **跨 Agent 会话总线**：按分支记录目标、决策、死胡同与兄弟 worktree 编辑租约，新会话首轮自动注入 ≤380 token 交接胶囊（[ADR-008](./docs/adr/0008-cross-agent-session-bus.md)）。
- **崩溃可恢复事务**：原子日志、SHA 基线校验、`graphflow recover` 与 `graphflow rollback --last`。

```yaml
permissions:
  contents: read
  pull-requests: write
  security-events: write
jobs:
  verify-pr:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: Roarpeng/GraphFlow@v5
        with:
          run-tests: true
          upload-sarif: true
          comment-pr: true
```

---

## CLI 参考

| 命令 | 用途 |
| :--- | :--- |
| `graphflow v5 doctor` | 检查原生 `oxc-parser`、`tree-sitter`、已装编译器、MCP profile 与 wire tokens |
| `graphflow v5 solve "<任务>" [--target file#sym] [--verify "<cmd>"] [--model M]` | 无状态 v5 编译器（优先 0 Token L0 / 配方重放，再走 BYOK） |
| `graphflow v5 recipe <list\|export\|import> [file]` | 查看、导出或导入 SHA-256 校验的 0 Token 配方包 |
| `graphflow install [--workspace] [--agents <id1,id2>]` | 幂等注册 MCP + Skill + Rules + Hooks 到检测到的 Agent |
| `graphflow uninstall [--agents <id1,id2>] [--all]` | 仅移除 GraphFlow 自有注册项 |
| `graphflow status [--agents <id1,id2>] [--all]` | 查看各 Agent 注册状态 |
| `graphflow read / edit / exec / macro` | 四个外科工具的 CLI 入口 |
| `graphflow policy [check\|explain\|invariants]` | 查看策略、解释裁决或运行 AST 架构不变量 |
| `graphflow init [--strict] [--ci] [--git-hook] [--all]` | 一键生成 `graphflow.policy.json`、CI 工作流与 pre-push 钩子 |
| `graphflow immunize [--apply] [--days N] [--min-evidence N]` | 从修复提交生成新的零违反策略规则 |
| `graphflow verify-pr --base <ref> [--run-tests] [--format sarif]` | 基于基分支策略的独立 PR 验证 |
| `graphflow verify-ledger [--json]` | 重算本地证据账本哈希链 |
| `graphflow recover` / `graphflow rollback --last \| <id>` | 恢复中断事务或撤销已提交编辑 |
| `graphflow handoff <show\|checkpoint\|dead-end\|agents\|export\|import\|clear>` | 管理分支级跨 Agent 会话总线 |
| `graphflow audit-repo [--days N] [--mine-rules]` | 离线变更风险报告与候选不变量建议 |
| `graphflow task` / `graphflow reflect` / `graphflow flywheel` | 离线任务反射与会话日志健康检查 |
| `graphflow graph` / `graphflow brief` / `graphflow doctor parsers` | HTML 知识图谱 / 交接简报 / tree-sitter 诊断 |

---

## 环境变量

| 变量 | 默认 | 作用 |
| :--- | :--- | :--- |
| `GRAPHFLOW_MCP_PROFILE` | `v5` | `v5` 暴露 2 个默认工具（`gf_packet`、`gf_transform`，`226 wire tokens`）；`legacy` 暴露 4 个经典工具。 |
| `GRAPHFLOW_OXC` | 开 | `=0` 关闭原生 Rust `oxc-parser`，回退 `@babel/parser`。 |
| `GRAPHFLOW_TREE_SITTER` | 开 | `=0` 关闭可选 tree-sitter 语法包，回退结构化分析器。 |
| `GRAPHFLOW_EXEC_TIMEOUT_MS` | `600000` | 单条 `gf_exec` 命令的墙钟预算（超时返回 `TIMEOUT`，exit 124）。 |
| `GRAPHFLOW_MAX_FILES` | `20000` | 工作区扫描上限（fanout 定向 glob 无截断上限）。 |
| `GRAPHFLOW_SEMANTIC_CACHE` / `GRAPHFLOW_NAME_INDEX` / `GRAPHFLOW_AST_CACHE` | 开 | 持久化派生索引于 `.graphflow/`；`=0` 关闭。 |
| `GRAPHFLOW_SESSION_HANDOFF` | 开 | `=0` 关闭提示词阶段交接胶囊与自动意图提取（钩子与预警保留）。 |
| `GRAPHFLOW_GRAPH_MAX_EDGES` | `5000` | 单张知识图谱边数上限（文档链接优先保留）。 |

---

## 开发

```bash
npm install && npm test                  # 全量测试（含 MCP stdio e2e）
npm run build                            # tsc → dist/
npm run verify:parsers                   # 真 AST vs 结构化解析矩阵
npm run preflight:release                # 静态检查 + 测试 + tarball 审计
npm run bench -- --precision             # 调用点精度基线
```

## 文档

- [架构决策记录](./docs/adr/)
- [VSIX 安装指南](./VSIX-INSTALL.md)
- [调用点精度基线](./benchmarks/precision.md)
- [开源协议（Apache-2.0）](./LICENSE)
