# GraphFlow

**English** | [简体中文](./README.zh.md)

[![npm](https://img.shields.io/npm/v/@roarpeng/graphflow)](https://www.npmjs.com/package/@roarpeng/graphflow)
[![CI](https://github.com/Roarpeng/GraphFlow/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-roarpeng.graphflow-blue)](https://marketplace.visualstudio.com/items?itemName=roarpeng.graphflow)

**The local Code-Change Compiler for AI coding agents — v5.1.0.** Zero code egress, **226 wire tokens** default MCP surface, native Rust `oxc-parser` + 8-core parallel engine, **11 languages**, and a deterministic change gate across **22 hosts**.

> **TL;DR for reviewers & engineers:** Instead of paying an LLM to read whole files, guess line numbers, JSON-escape patches, and repeat identical edits across 30 files, GraphFlow turns routine edits into **0-token deterministic AST ops (`−100%`)**, packs complex edits into **1-shot self-sufficient IR packets (`−90%` to `−97%` tokens, `−36%` to `−71%` cost)**, and executes **500-file atomic batch transforms in `484 ms` (`0.97 ms/file`)** on a laptop CPU — without touching LLM thinking settings or adding host-specific hacks.

- **−90% to −100% tokens on held-out A/B benchmarks** across real repositories (`honojs/hono`, `unjs/ufo`), greenfield 0→1 tasks, and 15–50 file refactors — full native reasoning intact (`deepseek-flash`).
- **55.9× faster batch AST engine** via native Rust `oxc-parser@0.165.1` (`rawTransfer: true`), an 8-core persistent `.unref()` worker pool (**`42.7 MB/s`** warm — **4.45× faster than bare `ts.createSourceFile`**), and single-transaction atomic commits.
- **11 languages:** TypeScript/JavaScript (`oxc` Rust + Babel fallback), Python/Go/Rust/C/C++/C# (`tree-sitter` + structural fallback), Android (Java/Kotlin), and Apple (Swift/Objective-C) — **7 ecosystems live-compiled** in our benchmark suite.
- **Enterprise-grade local safety:** `graphflow.policy.json` change gate, AST architecture invariants, hash-chained evidence ledger, crash-recoverable transactions, cross-agent session bus, and 22-agent atomic installer (66 `agent × OS` combinations verified).

---

## Why GraphFlow v5.1?

Most MCP code tools only *read* files slightly smaller. The real token, latency, and error tax happens in the **edit loop**: repeated tool round-trips, broken JSON escaping, unverified multi-file drift, and re-running entire test suites.

GraphFlow v5.1 replaces that loop with a **4-layer local Code-Change Compiler**:

```mermaid
flowchart LR
  Task["User Intent / Agent Task"] --> L0{"L0: Deterministic Synthesizer\n& SHA-256 Recipe Replay"}
  L0 -- "Unambiguous op\nor verified recipe" --> Zero["0 LLM Tokens (-100%)\n1-to-N Fanout"]
  L0 -- "Needs reasoning" --> L1["L1/L2: gf_packet\nSelf-sufficient IR + Local Closure\n+ Test Anchor + Verify Hint"]
  L1 --> LLM["Any LLM / Any Host\n(Full native thinking intact)"]
  LLM --> L3["L3: gf_transform\nEscape-free DSL + 1-to-N Fanout\n(No JSON escaping)"]
  Zero --> L4["L4: Single-Tx Batch Commit\nSyntax + Contract Guard\n+ Atomic Rollback"]
  L3 --> L4
  L4 --> Verify["Dehydrated Verify Receipt\n1-line PASS or minimal error slice"]
```

---

## Reproducible Held-Out A/B Benchmarks

Every number below comes from isolated A/B runs with **strict fairness rules** — built to survive skeptical review:

- **Zero host-specific optimization:** Same generic MCP server and CLI across all hosts.
- **Zero LLM config tampering:** `deepseek-flash` ran with its **full native reasoning chain enabled** (no thinking disabled, no temperature/prompt tricks).
- **Held-out task rotation:** Real third-party repos (`honojs/hono`, `unjs/ufo`), greenfield 0→1 libraries, cross-file refactors, and 15–50 file migrations across **TS, Python, Go, Rust, C#, C++, and Java**.
- **Independent hidden graders & live compilers:** Node `v24.12.0`, Python `3.14.6`, Go `1.27.5`, Rust GNU `1.101.0`, `.NET SDK 8.0.423`, MinGW-W64 `g++ 16.2.0`, and OpenJDK `21.0.13.1`.
- **Three arms measured against Baseline (B = vanilla coding agent without GraphFlow):**
  - **A1 (v5 MCP inside heavy host):** Same agent loop with GraphFlow's 2 default MCP tools (`gf_packet`, `gf_transform`).
  - **A2 (Stateless `v5 solve`):** Direct single-envelope compiler loop using GraphFlow's escape-free DSL.
  - **A3 (L0 Deterministic / Team Recipe Replay):** Zero-LLM AST synthesis or SHA-256 recipe pack replay (`0` tokens, `\$0.00`).

### Verified Results (All Rows Passed Base + Hidden Tests)

| Task (Ecosystem / Live Compiler) | B Baseline | A1 v5 MCP (in host) | A2 `v5 solve` (DSL) | A3 L0 / Recipe |
| :--- | ---: | ---: | ---: | ---: |
| **`honojs/hono`** `url.ts#mergePath` (TS · Node 24) | 100,377 tok · \$0.0039 | **35,609 (−64.5%)** · −7.2% cost | **4,848 (−95.2%)** · **−44.6% cost** | — |
| **`honojs/hono`** `buffer.ts` (TS · Node 24) | *(baseline)* | **−30.5% tok** · **−17.2% cost** (0 native tools) | **−94.4% tok** · **−60.1% cost** (\$0.0008) | — |
| **`honojs/hono`** `headers.ts` (TS · Node 24) | 101,630 tok · \$0.0040 | **55,529 (−45.4%)** · **−43.0% cost** | **9,787 (−90.4%)** · **−28.7% cost** | — |
| **`unjs/ufo`** `src/utils.ts` 775L (TS · Node 24) | *(baseline)* | **29,078 (−50.7%)** · **−37.9% cost** (0 native tools) | **4,175 (−92.9%)** · **−36.0% cost** | — |
| **Greenfield 0→1** `retry-backoff` (TS · Node 24) | 277,335 tok · 76.9s | **271,411 (−2.1%)** · **−11.3% cost** | **9,914 (−96.4%)** · **−56.4% cost** · **31.6s (−58.9%)** | — |
| **Cross-file 6-file refactor** (TS · Node 24) | *(baseline)* | — | **−96.0% tok** · **−65.3% cost** | — |
| **Greenfield 0→1** `go-envparse` (Go `1.27.5`) | *(baseline)* | — | **−95.0% tok** · **−49.4% cost** | — |
| **Greenfield 0→1** `glob_lite.rs` (Rust `1.101.0`) | *(baseline)* | **−23.2% tok** · **−15.6% cost** · **−26.7% time** | **−88.5% tok** · **−15.4% cost** | — |
| **Feature edit** `TextHelper.cs` (`.NET 8.0.423`) | 56,485 tok · \$0.0021 | 72,913 (+29.1%) | **1,611 (−97.1%)** · **−70.9% cost** · **5.24s (−59.3%)** | — |
| **Feature edit** `math_util.hpp/.cpp` (`g++ 16.2`) | 57,074 tok · \$0.0022 | **52,445 (−8.1%)** (0 native tools) | **2,397 (−95.8%)** · **−51.3% cost** · **6.50s (−40.6%)** | — |
| **Feature edit** `StringUtil.java` (OpenJDK 21) | 56,513 tok · \$0.0022 | 89,289 (+58.0%) | **2,068 (−96.3%)** · **−60.3% cost** · **5.80s (−28.2%)** | — |
| **15-file C# migration** (`.NET 8.0.423`) | 75,103 tok · 9.71s | — | — | **0 tok (−100%)** · **2.03s (−79.1%)** |
| **15-file C++ migration** (`g++ 16.2`) | 74,285 tok · 15.52s | — | — | **0 tok (−100%)** · **5.01s (−67.7%)** |
| **15-file Java migration** (OpenJDK 21) | 60,933 tok · 8.82s | — | — | **0 tok (−100%)** · **1.48s (−83.2%)** |
| **30-file Go migration** (`go 1.27.5`) | 86,743 tok · 12.04s | — | — | **0 tok (−100%)** · **2.50s (−79.2%)** |
| **40-file Go migration** (`go 1.27.5`) | *(baseline)* | **−62.3% tok** (0 native tools) | **−94.6% tok** · **−9.6% cost** | **0 tok (−100%)** · **2.81s** |
| **4-lang Team Recipe Pack** (TS+Py+Go+Rust live) | *(baseline)* | — | — | **0 tok (−100%)** · **2.94s** (4/4 live pass) |

> **Honest Trade-Offs & Boundaries (No Cherry-Picking):**
> - **Why A1 sometimes uses more tokens on tiny single-file fixtures (`TextHelper.cs`, `StringUtil.java`):** Heavy coding hosts carry a fixed per-turn system prompt. When the agent finishes a tiny file in 1 extra turn or falls back to native `read`, that host tax outweighs the slice savings. A1 shines on **large files (`honojs/hono`, `unjs/ufo`) and multi-file batches (40-file Go `−62.3%`)**; **A2 (`v5 solve`) and A3 (L0/Recipe)** eliminate the host loop tax and deliver consistent **`−88%` to `−100%` tokens** and **`−28%` to `−100%` cost** even on small tasks.
> - **Platform honesty:** TS/JS, Python, Go, Rust, C/C++, C#, and Java are live-compiled in our Windows benchmark suite. **Kotlin, Swift, and Objective-C** are verified end-to-end at the AST / IR / L0 / fanout layer (`ast-only`); iOS/Xcode compilation requires macOS.
> - **Note on `deepseek-flash` pricing:** Output + reasoning tokens cost more per million than cached input tokens, which is why **token reduction** (`−95%`) is higher than **dollar cost reduction** (`−45%` to `−71%`) — we always report both.

---

## Hardware-Limit Engine Performance (v5.1.0)

Measured on the same machine (`13th Gen Intel Core i7-13700H`, 8 logical cores @ 2.92 GHz, 17.18 GB RAM, Node `v24.12.0`, NVMe) before and after our v5.1 root-cause engineering pass — **no arbitrary truncation caps, no crutch timeouts, every speedup verified**:

| Hot Path | Before (v5.0.x baseline) | After (v5.1.0) | Speedup | What Changed |
| :--- | ---: | ---: | ---: | :--- |
| **500-file TS `runTransform`** | 27,086.6 ms (`54.17 ms/file`) | **484.4 ms (`0.97 ms/file`)** | **55.9×** | Single-tx RAM batch + `recordVerifiedMacrosBatch` + `oxc` multi-core syntax check |
| **200-file TS `runTransform`** | 10,910.0 ms (`54.55 ms/file`) | **198.9 ms (`0.99 ms/file`)** | **54.9×** | Same — sub-millisecond per file incl. syntax guard & atomic commit |
| **200-file C++ `runTransform`** | 10,791.5 ms (`53.96 ms/file`) | **236.9 ms (`1.18 ms/file`)** | **45.6×** | Same + tree-sitter `rootNode.hasError` syntax-only guard |
| **50 separate atomic commits** (50 pre-existing records) | 2,452.2 ms (`49.04 ms/commit`) | **331.4 ms (`6.63 ms/commit`)** | **7.4×** | O(1) `committed-index.json`, zero `.proposal.json` round-trip, cached `realpathSync` |
| **8-core `analyzeFilesParallel`** (158 files / 3.03 MB, warm pool) | 503.7 ms (`5.8 MB/s`, 1-core) | **71.0 ms (`42.7 MB/s`)** | **7.1×** | Persistent `.unref()` `worker_threads` pool (**4.45× faster than bare `ts.createSourceFile` `316.2 ms`**) |
| **Hono cold `buildPacket`** (391 files, no session cache) | 389.5 ms | **83.5 ms** | **4.7×** | Eliminated redundant full-repo AST scan in `features.ts` on explicit targets |
| **50-file single-tx batch commit** | 139.2 ms | **38.0 ms** | **3.7×** | Parallel libuv I/O + O(1) transaction index |
| **Hono warm `resolveAffectedTests`** (391 files) | 98.9 ms | **34.7 ms** | **2.8×** | 1-pass `O(V + E)` reverse import graph BFS + language-dispatched regexes (`affected=124` exact) |
| **Single-core `analyzeSourceFile`** (158 files / 3.03 MB) | 503.7 ms (`5.8 MB/s`) | **202.0 ms (`15.0 MB/s`)** | **2.5×** | Native Rust `oxc-parser@0.165.1` (`rawTransfer: true`); pure TS warm = **`93.1 ms / 32.5 MB/s`** |
| **IR codec** (`ast-engine.ts`, 133 KB) | 11.2 ms (`11.8 MB/s`) | **5.0 ms (`26.7 MB/s`)** | **2.3×** | Zero-copy `oxcParseRaw` AST folding (peak `4.2 ms / 31.6 MB/s`) |

*Cold note:* First-ever spawn of the 8-worker pool takes `229.1 ms` (still 2.2× faster than the old single-core baseline `503.7 ms`); workers are `.unref()`'d so CLI exits never hang.

---

## 60-Second Quick Start (Try It Yourself)

```bash
npm install -g @roarpeng/graphflow   # Node 18+ (precompiled Rust oxc-parser included)
graphflow install                     # Register MCP + Skill + Rules + Hooks across detected agents
graphflow v5 doctor                   # Verify native oxc, tree-sitter, toolchains & wire tokens (226)
graphflow status                      # Per-agent registration matrix ([MCP ✓] [Skill ✓] [Rule ✓] [Hook ✓])
```

Run a **0-LLM deterministic 1-to-N transform** right from your terminal (no API key needed):

```bash
graphflow v5 solve 'add guard clause if (!req) return "" across all src/services/*.ts' \
  --target src/services/s01.ts#serve01 \
  --verify "npm test"
```

Share verified 0-token structural recipes across your team:

```bash
graphflow v5 recipe list
graphflow v5 recipe export team-recipes.json   # SHA-256 checksummed pack
graphflow v5 recipe import team-recipes.json
```

Skill-only entry: `npx skills add Roarpeng/GraphFlow`. Manual MCP block for JSON hosts: `{ "mcpServers": { "graphflow": { "command": "graphflow-mcp" } } }`.

---

## Default v5 Two-Tool MCP Surface (`226 wire tokens`)

By default, `graphflow-mcp` exposes **exactly 2 tools** (`901 bytes / 226 wire tokens` pinned by `tests/tool-schema-hash.test.ts`), cutting prompt tool-definition overhead to the floor:

| Tool | Purpose |
| :--- | :--- |
| `gf_packet` | Routes the task (`L0` / `PRIMITIVE_AST` / `PACKET_ONE_SHOT` / `NATIVE_FAST`), returns a budgeted self-sufficient IR slice, local type closure, `testAnchor`, `verifyCmdHint`, `fanoutHint`, and `opSchemas`. Session-deduped on repeat calls. |
| `gf_transform` | Executes **escape-free DSL** or JSON micro-ops (`PATCH`, `ADD_GUARD_CLAUSE`, `ADD_OPT_PARAM`, `FORWARD_EXPORT`, `RENAME_SYMBOL`, `ADD_TEST_CASE`, `WRITE_FILE`) with 1-to-N `fanout`, single-tx atomic commit, syntax/contract guards, macro mining, and dehydrated verify receipt. |

**Escape-Free DSL Example** (zero JSON escaping, automatic sibling symbol adaptation):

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

Set `GRAPHFLOW_MCP_PROFILE=legacy` to expose the classic 4-tool surgical surface instead:

| Legacy Tool | Capability |
| :--- | :--- |
| `gf_read` | Exact symbol slicing (`file.ts#fn`), cross-file type closure, blast-radius call sites, bilingual search (`q: "启动 / launch"`), AST skeleton fold. |
| `gf_edit` | Symbol/line edits and receiver-aware cross-repo rename with prepare/commit proposals, SHA conflict checks, and recoverable multi-file commits. |
| `gf_exec` | `O(V + E)` `affected-tests` routing (up to 6 reverse-import hops) or any command with dehydrated output and 3-strike circuit breaker. |
| `gf_macro` | Local habit macros, `mine-git` temporal coupling, verified recipes, and cross-agent handoff brief. |

---

## 11-Language Support Matrix

| Language / Ecosystem | AST Backend | IR Fold & v5 Primitives | Fanout & Test Exclusion | Verification Status |
| :--- | :--- | :---: | :---: | :---: |
| **TypeScript / JavaScript** | Native Rust `oxc-parser` (`rawTransfer`) + Babel fallback | ✅ | ✅ (`*.test.*`, `*.spec.*`) | Live-compiled (Node 24) |
| **Python** | `tree-sitter-python` + structural fallback | ✅ | ✅ (`test_*.py`, `*_test.py`) | Live-compiled (Python 3.14) |
| **Go** | `tree-sitter-go` + structural fallback | ✅ | ✅ (`*_test.go`) | Live-compiled (Go 1.27.5) |
| **Rust** | `tree-sitter-rust` + structural fallback | ✅ | ✅ (`*_test.rs`) | Live-compiled (Rust 1.101.0) |
| **C** | `tree-sitter-c` + structural fallback | ✅ | ✅ (`*_test.c`) | Live-compiled (`gcc 16.2`) |
| **C++** | `tree-sitter-cpp` + structural fallback | ✅ | ✅ (`*_test.cpp`) | Live-compiled (`g++ 16.2`) |
| **C#** | `tree-sitter-c-sharp` + structural fallback | ✅ | ✅ (`*Test{s}.cs`) | Live-compiled (`.NET 8.0.423`) |
| **Android: Java** | Zero-dep `java-ast` structural analyzer | ✅ | ✅ (`*Test{s}.java`) | Live-compiled (OpenJDK 21) |
| **Android: Kotlin** | Zero-dep `kotlin-ast` structural analyzer | ✅ | ✅ (`*Test{s}.kt`) | AST / IR / L0 verified (`ast-only`) |
| **Apple: Swift** | Zero-dep `swift-ast` structural analyzer | ✅ | ✅ (`*Test{s}.swift`) | AST / IR / L0 verified (`ast-only`) |
| **Apple: Objective-C** | Zero-dep `objc-ast` structural analyzer | ✅ | ✅ (`*Test{s}.m`, `*.mm`) | AST / IR / L0 verified (`ast-only`) |

Set `GRAPHFLOW_OXC=0` to force `@babel/parser` for TS/JS, or `GRAPHFLOW_TREE_SITTER=0` to force structural analyzers. Prebuilt `oxc-parser` binaries cover 19 OS/arch targets with zero compile step.

---

## 22-Agent Auto-Installer & Cross-Platform Matrix

`graphflow install` detects agents and merges MCP + Skill + Rules + Hooks idempotently (preserving all user config, atomic temp-file writes, corrupt-JSON backup recovery). Verified across **66 `(agent × OS)` combinations** (`win32`, `darwin`, `linux` × 22 agents, including spaced paths and UTF-8 BOM).

Covers: **Cursor, VS Code, Windsurf, Trae, Zed, Claude Code, Codex, Gemini CLI, Antigravity, Kimi Code, DeepSeek Harness, OpenCode, ZCode, Cline, Roo Code, Kilo Code, Continue, PearAI, Qoder, Claude Desktop, Amazon Q, WorkBuddy.**

### Prompt Reflex
- **Tier 1 — prompt hook:** ZCode, Claude Code, Codex CLI, Gemini CLI, Cursor, Windsurf, Trae, Qoder, Kimi Code, Continue CLI.
- **Tier 2 — inject/rewrite:** OpenCode, Kilo Code, Cline (Unix), DeepSeek Harness.
- **Tier 3 — fallback (`gf_macro` MCP):** VS Code Copilot, Zed, Claude Desktop, PearAI, Antigravity, Roo Code (archived).
Kill switch: `GRAPHFLOW_PROMPT_REFLEX=0`.

### DeepSeek Harness (DSH)
DSH reads Cordis patches, not `mcp.json`. Run `graphflow install` **from your workspace** to write the managed block (`# GRAPHFLOW-DSH-BEGIN/END`) into `~/.dsh/cordis.patch.yml`. Alternative: install the config-only `@roarpeng/graphflow-dsh` bundle (use one or the other, not both).

### VS Code Extension
Marketplace / Open VSX: search "GraphFlow" (`roarpeng.graphflow`). Manual VSIX instructions: [VSIX-INSTALL.md](./VSIX-INSTALL.md).

---

## Enterprise Safety: Change Gate, Immune System & Session Bus

All v4 governance guarantees remain built in and run 100% locally:

- **Change gate (`graphflow.policy.json`):** Tracked JSONC policy evaluates every `gf_edit`, `gf_exec`, and `gf_macro` call into `ALLOW`, `WARN`, `ELICIT`, or `BLOCK` (default `advisory`; set `enforcement: "strict"` to reject). Decisions: [ADR-006](./docs/adr/0006-policy-in-repository-root.md), [ADR-007](./docs/adr/0007-architecture-invariants-are-data.md).
- **Architecture invariants as data:** `forbidImport`, `forbidCallInPath` (optional `receiverType` / `from`), `requireWrapper`, `signatureFreeze`, `forbidExport` — compiled into AST checks, flagging only **newly introduced** violations.
- **PR verification & GitHub Action:** `graphflow verify-pr --base origin/main` judges diffs against the **base-branch** policy and emits SARIF + attestation. Ready-to-use composite action: [`action.yml`](./action.yml) (`Roarpeng/GraphFlow@v5` or `@v4`).
- **Evidence ledger:** Hash-chained `.graphflow/evidence-ledger.jsonl` (3–5 ms append, verified by `graphflow verify-ledger`).
- **Call-site precision:** Every blast-radius site carries `proven`, `typed`, or `heuristic` evidence tier ([precision baseline](./benchmarks/precision.md): 100% recall on 12 labelled fixtures; `proven` 11 TP / 0 FP).
- **Repository immune system:** `graphflow init` / `graphflow immunize` mine AST + fix commits into policy rules, keeping only rules the current tree passes ([ADR-009](./docs/adr/0009-repository-immune-system.md)).
- **Cross-agent session bus:** Per-branch goal, decisions, dead-ends, and sibling-worktree edit leases — handed off in a ≤380-token capsule on a new agent's first turn ([ADR-008](./docs/adr/0008-cross-agent-session-bus.md)).
- **Crash-recoverable transactions:** Atomic journals, stale-baseline SHA checks, `graphflow recover`, and `graphflow rollback --last`.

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

## CLI Reference

| Command | Purpose |
| :--- | :--- |
| `graphflow v5 doctor` | Check native `oxc-parser`, `tree-sitter`, installed compilers (`node`/`python`/`go`/`rustc`/`gcc`/`g++`/`dotnet`/`javac`/`kotlinc`/`swiftc`), MCP profile, and wire tokens |
| `graphflow v5 solve "<task>" [--target file#sym] [--verify "<cmd>"] [--model M]` | Run the stateless v5 compiler (tries L0 deterministic & recipe replay first at 0 tokens, then BYOK) |
| `graphflow v5 recipe <list\|export\|import> [file]` | List, export, or import SHA-256 checksummed 0-token structural recipe packs |
| `graphflow install [--workspace] [--agents <id1,id2>]` | Register MCP + Skill + Rules + Hooks idempotently into detected agents |
| `graphflow uninstall [--agents <id1,id2>] [--all]` | Remove only GraphFlow-owned registrations |
| `graphflow status [--agents <id1,id2>] [--all]` | Per-agent registration status |
| `graphflow read / edit / exec / macro` | Direct CLI equivalents for the 4 surgical tools |
| `graphflow policy [check\|explain\|invariants]` | Inspect policy, explain verdicts, or run AST invariants on working tree |
| `graphflow init [--strict] [--ci] [--git-hook] [--all]` | Bootstrap `graphflow.policy.json`, CI workflow, and pre-push hook |
| `graphflow immunize [--apply] [--days N] [--min-evidence N]` | Mine fix commits into new zero-violation policy rules |
| `graphflow verify-pr --base <ref> [--run-tests] [--format sarif]` | Independent PR verification judged by base-branch policy |
| `graphflow verify-ledger [--json]` | Recompute local evidence-ledger hash chain |
| `graphflow recover` / `graphflow rollback --last \| <id>` | Finish an interrupted transaction or undo a committed edit |
| `graphflow handoff <show\|checkpoint\|dead-end\|agents\|export\|import\|clear>` | Manage the per-branch cross-agent session bus |
| `graphflow audit-repo [--days N] [--mine-rules]` | Offline change-risk report and candidate invariant suggestions |
| `graphflow task` / `graphflow reflect` / `graphflow flywheel` | Local offline task reflection and session-journal health |
| `graphflow graph` / `graphflow brief` / `graphflow doctor parsers` | HTML knowledge graph / handoff brief / tree-sitter diagnostics |

---

## Environment Variables

| Variable | Default | Effect |
| :--- | :--- | :--- |
| `GRAPHFLOW_MCP_PROFILE` | `v5` | `v5` exposes 2 tools (`gf_packet`, `gf_transform`, `226 wire tokens`); `legacy` exposes 4 tools (`gf_read`, `gf_edit`, `gf_exec`, `gf_macro`). |
| `GRAPHFLOW_OXC` | on | `=0` disables native Rust `oxc-parser` and falls back to `@babel/parser`. |
| `GRAPHFLOW_TREE_SITTER` | on | `=0` disables optional tree-sitter grammars and uses structural analyzers. |
| `GRAPHFLOW_EXEC_TIMEOUT_MS` | `600000` | Wall-clock budget for one `gf_exec` command (`TIMEOUT`, exit 124). |
| `GRAPHFLOW_MAX_FILES` | `20000` | Workspace scan cap (raised from legacy 5,000; fanout globs have no truncation cap). |
| `GRAPHFLOW_SEMANTIC_CACHE` / `GRAPHFLOW_NAME_INDEX` / `GRAPHFLOW_AST_CACHE` | on | Persist derived local indexes under `.graphflow/`; `=0` disables. |
| `GRAPHFLOW_SESSION_HANDOFF` | on | `=0` disables prompt-time handoff capsule & auto intent capture (hooks/warnings stay). |
| `GRAPHFLOW_GRAPH_MAX_EDGES` | `5000` | Edge cap for one knowledge graph (doc links kept first). |

---

## Development

```bash
npm install && npm test                  # Full test suite (incl. MCP stdio e2e)
npm run build                            # tsc → dist/
npm run verify:parsers                   # True-AST vs structural parser matrix
npm run preflight:release                # Static checks + tests + tarball audit
npm run bench -- --precision             # Call-site precision baseline
```

## Docs

- [Architecture Decision Records](./docs/adr/)
- [VSIX Install Guide](./VSIX-INSTALL.md)
- [Call-Site Precision Baseline](./benchmarks/precision.md)
- [License (Apache-2.0)](./LICENSE)
