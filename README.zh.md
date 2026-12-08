# GraphFlow

[English](./README.md) | **简体中文**

[![npm](https://img.shields.io/npm/v/@roarpeng/graphflow)](https://www.npmjs.com/package/@roarpeng/graphflow)
[![CI](https://github.com/Roarpeng/GraphFlow/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-roarpeng.graphflow-blue)](https://marketplace.visualstudio.com/items?itemName=roarpeng.graphflow)

**面向 AI 编码时代的确定性变更门禁与跨 Agent 会话总线。** 当前 package 版本为 v4.0.0。仍只提供四个确定性 MCP 工具，全部本地运行；4.0 在 3.x 引擎之上加入了本地安全升级与变更门禁。

## 4.0.0 的新内容

- **跨 Agent 会话总线（Session Bus）。** 每个分支保存接手的 agent 需要的一切：目标、决策、避坑死胡同和实时事实。宿主钩子自动填写；新会话的第一条提示词会在末尾收到一条交接提示；兄弟 worktree 里的 agent 在改到相同符号之前会先收到预警。`graphflow handoff` 负责查看、记录、导出和导入。
- **仓库免疫系统。** `graphflow init` 从 AST 和修复提交生成策略；`graphflow immunize` 随着仓库“吃一堑”不断补规则。候选规则先在工作区上跑一遍，现有代码违反的一律不写入。
- **变更门禁。** 一个受版本管理的策略文件，把每次 `gf_edit`、`gf_exec`、`gf_macro` 调用变成唯一裁决：`ALLOW`、`WARN`、`ELICIT`（由人确认）或 `BLOCK`。
- **架构不变量即数据。** `forbidImport`、`forbidCallInPath`（可选绑定 `receiverType`）、`requireWrapper`、`signatureFreeze` 和 `forbidExport`，对照 AST 检查，只计一次改动引入的东西。
- **PR 验证。** `graphflow verify-pr` 从 diff 重建这次改动，并用基分支的策略裁决；为 CI 输出 SARIF 报告和一份证明。[`action.yml`](./action.yml) 把它封装成 GitHub Actions composite action。
- **证据账本。** 每次工具调用都以哈希链条目追加；`graphflow verify-ledger` 重算这条链。
- **可恢复的编辑。** prepare/commit 提案、崩溃后 `graphflow recover`、撤销用 `graphflow rollback`。
- **调用点精度。** 爆炸半径里的每个调用点带证据层级：`proven`、`typed` 或 `heuristic`。
- **仓库审计。** `graphflow audit-repo` 报告变更风险，并用 `--mine-rules` 给出候选不变量。

细节见下文；[演进开发指南](./docs/graphflow-v4-dev-guide.html)是 4.0 门禁所依据的方案。

## 四个外科手术工具

| 工具 | 能力 |
| :--- | :--- |
| `gf_read` | 精确切片符号（`file.ts#fn`），跨文件类型闭合 + 爆炸半径调用点；中英双语关键词检索（`q: "启动 / launch"`）；AST 骨架折叠（−93% token）。 |
| `gf_edit` | 符号/行级编辑与跨仓重命名，带写前检查、可选的 prepare/commit 提案、SHA 冲突检查和可恢复的多文件提交。 |
| `gf_exec` | `affected-tests` 路由（最多六跳反向导入），或任意命令的脱水输出：一行 `PASS` 回执、5 行失败源码窗口、三次罢工熔断。`run:true` 执行，否则预览。 |
| `gf_macro` | 本地习惯宏与可验证配方。有副作用的宏需 propose → approve → activate；命令模板以 argv 执行，codemod 走编辑事务。 |

## Prompt Reflex

输入命中命令宏时，未获授权的宏只会给出提示。命令和写文件宏不会被 prompt hook 默认自动执行。总闸：`GRAPHFLOW_PROMPT_REFLEX=0`。

- **第一档 —— 提示词钩子**（自动注册）：ZCode、Claude Code、Codex CLI、Gemini CLI、Cursor、Windsurf、Trae、Qoder、Kimi Code、Continue CLI。
- **第二档 —— 注入/改写**：OpenCode、Kilo Code、Cline（Unix）、DeepSeek Harness。
- **第三档 —— 回退**（`gf_macro` MCP）：VS Code Copilot、Zed、Claude Desktop、PearAI、Antigravity、Roo Code（已归档）。

## 快速开始

```bash
npm install -g @roarpeng/graphflow   # Node 18+
graphflow install                     # 一键注册 MCP + Skill + Rules + Hooks 到检测到的 agent
graphflow status                      # 各 agent 注册状态
graphflow-mcp                         # stdio MCP 服务器
```

仅装技能：`npx skills add Roarpeng/GraphFlow`。读 `mcpServers` JSON 的宿主手动注册：`{ "mcpServers": { "graphflow": { "command": "graphflow-mcp" } } }`。

## 支持语言

| 语言 | 后端 |
| :--- | :--- |
| TypeScript / JavaScript | 真 AST（`@babel/parser`） |
| Python / Go / Rust / C / C++ / C# | 可选 `tree-sitter-*` 语法的真 AST（缺失时结构化兜底；`GRAPHFLOW_TREE_SITTER=0` 关闭） |

运行时依赖：`@babel/parser`、`@modelcontextprotocol/sdk`、`tree-sitter` + 可选语法包。tree-sitter 仅做语法；跨文件类型推断保持启发式（有已记录的边界）。

## 22-agent 自动安装器

`graphflow install` 检测已装 agent 并注册 MCP + Skill + Rules + Hooks——钩子合并幂等且保留用户条目；`graphflow uninstall` 只移除 GraphFlow 拥有的注册。用 `--agents <id1,id2>` / `--all` / `--workspace` 收窄范围。

覆盖：Cursor、VS Code、Windsurf、Trae、Zed、Claude Code、Codex、Gemini CLI、Antigravity、Kimi Code、DeepSeek Harness、OpenCode、ZCode、Cline、Roo Code、Kilo Code、Continue、PearAI、Qoder、Claude Desktop、Amazon Q、WorkBuddy。

## DeepSeek Harness（DSH）

DSH 读 Cordis patch 而非 `mcp.json`。`graphflow install` 在 `~/.dsh/cordis.patch.yml` 写入托管块（`# GRAPHFLOW-DSH-BEGIN/END`）并把 `cwd` 钉到你的工作区——请**在工作区里运行**以保证相对目标可解析。替代方案：纯配置 bundle `@roarpeng/graphflow-dsh`（二选一，同时用会产生重复行）。

## VS Code 扩展

Marketplace / Open VSX 搜索 "GraphFlow"（`roarpeng.graphflow`）——预构建启动器：安装 / 挖掘 git / 查看状态三个命令。手动 VSIX：[VSIX-INSTALL.md](./VSIX-INSTALL.md)。

## CLI 参考

| 命令 | 用途 |
| :--- | :--- |
| `graphflow install [--workspace] [--agents <id1,id2>]` | 在检测到的 agent 里注册 MCP + Skill + Rules + Hooks（合并宿主钩子，保留用户条目） |
| `graphflow uninstall [--agents <id1,id2>] [--all]` | 移除 GraphFlow 注册（仅自有条目）；默认为检测到的 agent，`--all` 清理全部配置 |
| `graphflow status [--agents <id1,id2>] [--all]` | 各 agent 注册状态（`[MCP ✓] [Skill ✓] [Rule -] [Hook ✓]`） |
| `graphflow read [targets...] [-q <query>] [--detail locate\|summary\|code\|closure] [--max-output-tokens N]` | 外科读取、回执与游标分页 |
| `graphflow edit <file> [--symbol <sym>] [--new <code>] [--prepare]` / `graphflow edit --proposal-id <id>` | 准备或提交一次受保护的编辑；只有在有意做兼容覆盖时才加 `--policy warn` |
| `graphflow exec [cmd] [--run] [--plan-only] [--verify-level fast\|safe\|full]` | 受影响测试计划，或带结构化测试证据的命令 |
| `graphflow macro <list\|propose\|approve\|activate\|revoke\|run\|verify\|recipe-run> [id]` | 宏信任与可验证配方 |
| `graphflow task <list\|show\|record\|run\|log\|harvest>` | 本地任务反射：记录、提升重复指令、离线回放 |
| `graphflow reflect "<instruction>" [args...]` | 在本地运行与该指令对应的已记录或近似任务（未知返回 MISS） |
| `graphflow flywheel [--prune] [--ttl-days N]` | 会话日志健康检查：待处理片段积压、状态分布、最旧条目年龄、超过 TTL 的数量；`--prune` 删除超过 TTL 天数（默认 30）的待处理片段，其他种类保留 |
| `graphflow policy [check\|explain\|invariants]` | 仓库策略（`graphflow.policy.json`，JSONC）：查看它、解释某个文件或命令的裁决，或在工作区上运行它的架构不变量 |
| `graphflow init [--strict] [--ci] [--git-hook] [--all] [--dry-run] [--days N]` | 从 AST 和修复提交生成仓库策略（除非 `--strict`，否则为 advisory）；`--ci` 写入门禁工作流，`--git-hook` 写入 pre-push 钩子，`--all` 两者都写，`--dry-run` 只报告不写 |
| `graphflow immunize [--apply] [--days N] [--min-evidence N]` | 把修复提交变成策略规则，并报告会话总线里的死胡同；加 `--apply` 之前只是预览 |
| `graphflow verify-ledger [--json]` | 重算本地证据账本的哈希链（exit 1 = 链已断） |
| `graphflow verify-pr --base <ref> [--head <ref>] [--run-tests] [--format text\|md\|json\|sarif]` | 由基分支策略裁决的独立 PR 验证：受保护路径、爆炸半径、调用点参数个数、架构不变量、受影响的测试。退出码 0 通过、1 严格门禁失败、2 无法验证 |
| `graphflow audit-repo [--days N] [--mine-rules]` | 离线变更风险报告（热点、经常一起改的文件、没有测试的文件）；`--mine-rules` 从修复提交和共变对里给出候选不变量——只是建议，不写任何东西 |
| `graphflow recover` / `graphflow rollback --last \| <transaction-id>` | 完成一次被崩溃打断的编辑事务 / 撤销一次已提交的 |
| `graphflow handoff <show\|checkpoint\|dead-end\|agents\|export\|import\|harvest\|clear>` | 当前分支的会话总线：查看目标、决策与死胡同；记录检查点或死胡同；列出正在改这个仓库的 agent；导出或导入交接胶囊 |
| `graphflow hook <pre-tool\|post-tool\|user-prompt\|session-end\|pre-compact> [--protocol generic\|cursor\|gemini]` | 宿主钩子拦截入口（内部） |
| `graphflow graph` / `graphflow brief` | 知识图谱 HTML 导出 / 跨 agent 交接简报（以会话总线胶囊开头） |
| `graphflow doctor parsers [--strict]` / `graphflow parsers` | tree-sitter 引擎诊断（`--strict` 无真 AST 时非零退出） |
| `graphflow version \| help` | 版本 / 用法 |

## 变更门禁

仓库根目录下一个受版本管理的策略文件 `graphflow.policy.json`（带注释的 JSON），会变成每次 `gf_edit`、`gf_exec`、`gf_macro` 调用的唯一裁决：`ALLOW`、`WARN`、`ELICIT`（由人确认）或 `BLOCK`。默认是 `advisory`，此时 `BLOCK` 以警告形式报告；`enforcement: "strict"` 才真正拦截。没有这个文件就是没有规则。

**架构不变量**是把团队规则写成数据、再编译成 AST 断言——不用 LLM，本地和 CI 得到同一个答案：

| 种类 | 规则 | 示例 |
| :--- | :--- | :--- |
| `forbidImport` | 匹配 `in` 的文件不得导入 `from` | controller 永远不导入 `@prisma/client` |
| `forbidCallInPath` | 匹配 `in` 的文件不得调用 `call`（可选：仅限从 `from` 导入的绑定，或仅限 `receiverType` 类型的接收者） | verifier 里不得出现来自 `node:child_process` 的 `execSync` |
| `requireWrapper` | 在匹配 `in` 的文件里，`call` 只能是从 `wrapper` 导入的那个绑定 | 裁决只来自 `policy-engine.ts` |
| `signatureFreeze` | 声明在 `in` 里的 `symbol` 保持参数名不变 | 公开库函数保持它的参数 |
| `forbidExport` | 匹配 `in` 的文件不得导出 `symbol`，或任何匹配正则 `pattern` 的名字 | 公开入口不导出 `_` 前缀的内部函数 |

一条规则只报告一次改动**引入**的东西：基线在 `verify-pr` 里是 merge base，在 `gf_edit` 里是文件的当前内容。在规则存在之前就违反规则的代码永远不会阻塞 pull request。`gf_edit` 默认只警告，在 `strict` 下拒绝编辑。每条规则对应一个有独立 id 的 SARIF 规则。`graphflow audit-repo --mine-rules` 给出候选；`graphflow policy invariants` 显示工作区当前违反了什么——一条规则只有在主分支上读作 `OK` 之后，才可以在 CI 里拦截。规则看的是名字而不是类型：`service.fetch()` 不是 `fetch`，所以才有 `receiver.name` 和 `from`。`receiverType` 再进一步——只有当 `x` 声明为该类型，或语义索引把调用解析到该类时，`x.save()` 才算数；配合 `from`，经 barrel 文件转到达该模块的调用也按同样方式解析。决策记录：[ADR-006](./docs/adr/0006-policy-in-repository-root.md)、[ADR-007](./docs/adr/0007-architecture-invariants-are-data.md)。

在本仓库实测（`tests/invariants.test.ts`，Windows）：6 条规则覆盖 `src/` 的 42 个文件，进程热起来后 **36–60 ms**，新起的 `graphflow policy invariants` 进程里 **100–210 ms**（十次运行）。

**证据账本。** 每次工具调用都以哈希链条目（schema 2）的形式追加到 `.graphflow/evidence-ledger.jsonl`；`graphflow verify-ledger` 重算这条链。条目写不进去的调用会在响应里说明 `UNRECORDED`，而不是暗示记录存在。在这台 Windows 机器上实测：每次工具调用的追加耗时 3–5 ms，从 100 条到 1 万条都如此（进程内第一次要问 git，23–42 ms）；校验 1 万条需要 70–150 ms。六个进程同时追加仍在同一条链上（`tests/evidence-ledger.test.ts`）。被修改、删除、重排或伪造的行会打断链；从末尾整条删除、或重算哈希改写尾部则不会——哈希链没有密钥，所以要把链头哈希锚定在别处（CI 的证明）才能发现这类改动。

**PR 验证。** `graphflow verify-pr --base origin/main` 从 `git diff base...head` 重建这次改动，自己路由受影响的测试，并用**基分支**的策略裁决所有事项，所以 pull request 无法放宽衡量它的那道门禁。advisory 模式永远不会让命令失败。库使用者可以用 `registerGateExtension()`（实验性）从代码里追加发现；策略文件里没有任何东西能触发代码执行。

**调用点精度。** 每个调用点带有它的证据层级——`proven`（由语义索引解析）、`typed`（接收者的声明类型）或 `heuristic`（名字匹配）——`blastRadius.countTier: "proven"` 只计第一种。在 `npm run bench -- --precision` 的人工标注夹具上（[基线](./benchmarks/precision.md)）：12 个标注调用点召回 100%；`proven` 11 真、0 假；`heuristic` 1 真、5 假。这些夹具量的是本仓库的情形，不是对其他代码的保证。

**GitHub Action。** [`action.yml`](./action.yml) 把 `verify-pr` 封装成 composite action；`graphflow init --ci` 会替你写出这份工作流。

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
      - uses: Roarpeng/GraphFlow@v4
        with:
          run-tests: true
          upload-sarif: true
          comment-pr: true
```

action 把 `verdict`、`blast-radius` 和 `invariant-violations` 写入输出，把 PR 卡片加到步骤摘要和一条置顶评论里，把 SARIF 上传到 Code Scanning；门禁退出码不为 0 时让 job 失败。

## 仓库免疫系统

变更门禁一开始是空的。下面两个命令从仓库已有的表现里生成策略，而且都不会写入当前代码已经违反的规则。

- **`graphflow init`** 写入 `graphflow.policy.json`，除非加 `--strict`，否则是 advisory。它从目录结构（同时存在 `src/` 和 `tests/` 时，`src/` 不导入 `tests/`；公开入口不导出 `_` 前缀或以 `Internal` 结尾的名字）和最近 `--days` 天（默认 365）的修复提交里提出候选规则，把每条候选在工作区上跑一遍，只保留零违反的。`--ci` 另外写入 `.github/workflows/graphflow-gate.yml`，`--git-hook` 在 git 的 `pre-push` 钩子里加一段托管代码来运行 `graphflow policy invariants`，`--all` 两者都做。`--dry-run` 只报告，不写任何东西。
- **`graphflow immunize`** 做的是之后的事：从最近 `--days` 天（默认 180）里至少有 `--min-evidence` 个提交支持（默认 2）的修复提交生成规则，策略里已有的规则跳过。会话总线里失败两次及以上的死胡同只作为提示报告，不会变成规则。加 `--apply` 之前只是预览；再跑一次不会新增任何东西。

pre-push 钩子保留用户已有的钩子；GraphFlow 自己的那一段位于 `# GRAPHFLOW-IMMUNE-BEGIN` 和 `# GRAPHFLOW-IMMUNE-END` 之间。

## 跨 Agent 会话总线

每个分支保存一份关于这条分支上工作的记录，位于 `.graphflow/session-bus.json` 和 `session-events.jsonl`。`.graphflow/` 被 git 忽略，所以除非导出，记录只留在本机。记录分两层：**实时事实**，从仓库重新计算得出（改动的文件、改动的符号及其 proven 调用点、不变量违反、等待 `graphflow recover` 的中断编辑）；以及只有 agent 知道的部分——**目标**、**决策**、下一步动作和**死胡同**（失败过的命令及其原因）。

- **由钩子自动填写。** `PostToolUse` 记录原生编辑和命令；`gf_edit` 和 `gf_exec` 记录自己的调用。失败的命令会成为一条死胡同，以命令和归一化错误构成的指纹为键，因此在另一台机器、另一些行号上也能重新认出。有文件被编辑后预警即解除；命令通过后死胡同关闭。
- **首轮交接。** 当分支上有可交接的内容时，新会话的第一条提示词会在末尾收到一个胶囊——目标、最近的决策、未解决的死胡同、改动的文件——上限 380 token（`graphflow handoff show --max-tokens N`）。下一轮以及之后每一轮（直到另一个 agent 写入）保持静默；会话永远不会被交接它自己写下的东西。`gf_macro` 的 `action: "brief"` 以同一个胶囊开头。
- **编辑之前的预警。** 原生编辑之前，`PreToolUse` 把该文件与这个仓库上其他活跃 agent 的租约（15 分钟，保存在 git 公共目录里，因此兄弟 worktree 互相可见）比较，同一文件、同一符号或它的 proven 调用方/被调用方重叠时预警。命令之前，如果这条命令是一条仍未解决的死胡同——另一个 agent 踩过，或已失败两次——且其后没有编辑过任何文件，则预警。两种预警都放行工具。
- **不需要检查点的意图。** 宿主提供 session id 时，GraphFlow 把分支上第一条十个字符以上的提示词存为目标，把陈述约束的句子存为决策；代码块被丢弃，密钥替换为 `[REDACTED]`。`session-end` 和 `pre-compact` 钩子从对话记录里提取同样的内容。`graphflow handoff checkpoint` 和 `graphflow handoff dead-end` 用于手工记录。
- **可移植的胶囊。** `graphflow handoff export --format md`（或 `json`）写出的胶囊只有名字和摘要，没有函数体；`graphflow handoff import <file>` 把胶囊合并进另一个分支或克隆。`graphflow verify-pr` 把目标、最近的决策和未解决的死胡同放到 PR 卡片上。

`GRAPHFLOW_SESSION_HANDOFF=0` 关闭首轮交接提示和自动意图提取；钩子照常记录，预警也保留。`graphflow handoff clear` 清空当前分支的记录。决策记录：[ADR-008](./docs/adr/0008-cross-agent-session-bus.md)、[ADR-009](./docs/adr/0009-repository-immune-system.md)。

## 环境变量与调优

| 变量 | 默认 | 作用 |
| :--- | :--- | :--- |
| `GRAPHFLOW_EXEC_TIMEOUT_MS` | `600000` | 单条 `gf_exec` 命令的墙钟预算。被预算截断时返回 `TIMEOUT`（exit 124）并附最后输出与 handle，不会伪装成普通 `FAIL`。 |
| `GRAPHFLOW_MAX_FILES` | `20000` | 工作区扫描上限。旧版硬编码 5000，会静默截断更大的仓库。 |
| `GRAPHFLOW_SEMANTIC_CACHE` | 开 | 持久化 L0 语义索引（`semantic-index.json` 及其 `semantic-index-delta.json` 覆盖层）。`=0` 关闭。 |
| `GRAPHFLOW_SEMANTIC_FRESH_MS` | `50` | 语义索引的新鲜度复检窗口；`0` 表示每次查询都复检。 |
| `GRAPHFLOW_NAME_INDEX` | 开 | 逐文件标识符集合，用于在不读源码的情况下预过滤爆炸半径候选。`=0` 回退为原文扫描。 |
| `GRAPHFLOW_AST_CACHE` | 开 | `.graphflow/ast-cache/` 下的 AST 分片持久化。 |
| `GRAPHFLOW_GRAPH_DEBUG` | 关 | 打印知识图谱构建的分阶段耗时。 |
| `GRAPHFLOW_GRAPH_MAX_EDGES` | `5000` | 单个知识图谱的边数上限。文档链接边最先入图，共变边优先于 `calls` 边；HTML、JSON 和 `visualize` 的返回都会写明省略了什么。 |
| `GRAPHFLOW_SESSION_HANDOFF` | 开 | `=0` 关闭会话总线在提示词阶段的两部分：首轮交接提示和目标/约束的自动提取。钩子照常记录，PreToolUse 预警保留。 |

在 9 902 文件的合成工作区实测：单符号读取（含爆炸半径）**0.62–0.69 s**，知识图谱无改动重建 **0.17–0.28 s**、改 1 个文件 **约 1.7 s**、全冷建 **约 30 s**。

## 开发

```bash
npm install && npm test        # 全量测试（含 MCP stdio e2e）
npm run build                  # tsc → dist/
npm run bench                  # 本地基准 → benchmarks/latest.md
npm run bench -- --precision   # 标注夹具上的调用点精度 → benchmarks/precision.md
npm run verify:parsers         # 真 AST vs 结构化矩阵
npm run preflight              # 发布前静态检查
node scripts/v4-ab-report.mjs --check-corpus  # 校验 30 个任务的 v4 A/B 语料
```

## 文档

- [GraphFlow v5 演进开发指南](./docs/graphflow-v4-dev-guide.html) —— 4.0 变更门禁所依据的方案
- [架构决策记录](./docs/adr/)
- [VSIX 安装](./VSIX-INSTALL.md)
