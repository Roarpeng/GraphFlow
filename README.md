# GraphFlow

**English** | [简体中文](./README.zh.md)

[![npm](https://img.shields.io/npm/v/@roarpeng/graphflow)](https://www.npmjs.com/package/@roarpeng/graphflow)
[![CI](https://github.com/Roarpeng/GraphFlow/actions/workflows/ci.yml/badge.svg)](./.github/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](./LICENSE)
[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code-roarpeng.graphflow-blue)](https://marketplace.visualstudio.com/items?itemName=roarpeng.graphflow)

**Deterministic change gate and cross-agent session bus for the AI coding era.** The package is v4.0.0. It still exposes four deterministic MCP tools, all running locally; 4.0 adds the local safety upgrade and the change gate on top of the 3.x engine.

## What's new in 4.0.0

- **Cross-Agent Session Bus.** Each branch keeps what an agent leaving it would need: the goal, the decisions, the dead-ends and the live facts. The host hooks fill it in by themselves, the first prompt of a new session gets a handoff hint at the tail of the prompt, and agents in sibling worktrees are warned before they edit the same symbols. `graphflow handoff` shows, checkpoints, exports and imports it.
- **Repository immune system.** `graphflow init` writes the policy from the AST and the fix commits; `graphflow immunize` adds rules as the repository teaches them. A candidate rule runs on the working tree first, and one it violates is left out.
- **Change gate.** A tracked policy file turns every `gf_edit`, `gf_exec` and `gf_macro` call into one verdict: `ALLOW`, `WARN`, `ELICIT` (a human confirms) or `BLOCK`.
- **Architecture invariants as data.** `forbidImport`, `forbidCallInPath` (optionally bound to a `receiverType`), `requireWrapper`, `signatureFreeze` and `forbidExport`, checked against the AST. Only what a change introduces counts.
- **PR verification.** `graphflow verify-pr` rebuilds the change from the diff and judges it with the base-branch policy; it writes a SARIF report and an attestation for CI. [`action.yml`](./action.yml) runs it as a GitHub Actions composite action.
- **Evidence ledger.** Every tool call is appended as a hash-chained entry; `graphflow verify-ledger` recomputes the chain.
- **Recoverable edits.** Prepare and commit proposals, `graphflow recover` after a crash, `graphflow rollback` to undo.
- **Call-site precision.** Each blast-radius call site carries its evidence tier: `proven`, `typed` or `heuristic`.
- **Repository audit.** `graphflow audit-repo` reports change risk and suggests invariant rules (`--mine-rules`).

Details follow below; [the development guide](./docs/graphflow-v4-dev-guide.html) is the plan the 4.0 gate was built from.

## The Four Surgical Tools

| Tool | Capability |
| :--- | :--- |
| `gf_read` | Slice exact symbols (`file.ts#fn`) with cross-file type closure + blast-radius call sites; bilingual keyword search (`q: "启动 / launch"`); AST skeleton fold (−93% tokens). |
| `gf_edit` | Symbol/line edits and cross-repo rename with write-before checks, optional prepare/commit proposals, SHA conflict checks and recoverable multi-file commits. |
| `gf_exec` | `affected-tests` routing (up to 6 reverse-import hops) or any command with dehydrated output: 1-line `PASS` receipt, 5-line failure source window, 3-strike circuit breaker. `run:true` executes; otherwise preview. |
| `gf_macro` | Local habit macros and verified recipes. Effectful macros require propose → approve → activate; command templates use argv execution and codemods use the edit transaction. |

## Prompt Reflex

A prompt matching a command macro receives a hint until that macro is explicitly authorized. Command and file-writing macros do not auto-run from the prompt hook. Kill switch: `GRAPHFLOW_PROMPT_REFLEX=0`.

- **Tier 1 — prompt hook** (auto-registered): ZCode, Claude Code, Codex CLI, Gemini CLI, Cursor, Windsurf, Trae, Qoder, Kimi Code, Continue CLI.
- **Tier 2 — inject/rewrite**: OpenCode, Kilo Code, Cline (Unix), DeepSeek Harness.
- **Tier 3 — fallback** (`gf_macro` MCP): VS Code Copilot, Zed, Claude Desktop, PearAI, Antigravity, Roo Code (archived).

## Quick Start

```bash
npm install -g @roarpeng/graphflow   # Node 18+
graphflow install                     # register MCP + Skill + Rules + Hooks into detected agents
graphflow status                      # per-agent registration state
graphflow-mcp                         # stdio MCP server
```

Skill-only entry: `npx skills add Roarpeng/GraphFlow`. Manual MCP block for hosts that read `mcpServers` JSON: `{ "mcpServers": { "graphflow": { "command": "graphflow-mcp" } } }`.

## Supported Languages

| Language | Backend |
| :--- | :--- |
| TypeScript / JavaScript | True AST (`@babel/parser`) |
| Python / Go / Rust / C / C++ / C# | True AST via optional `tree-sitter-*` grammars (structural fallback when absent; `GRAPHFLOW_TREE_SITTER=0` disables) |

Runtime deps: `@babel/parser`, `@modelcontextprotocol/sdk`, `tree-sitter` + optional grammars. tree-sitter is syntax-only; cross-file type inference stays heuristic with documented limits.

## 22-Agent Auto-Installer

`graphflow install` detects agents and registers MCP + Skill + Rules + Hooks — hook merges are idempotent and preserve user entries; `graphflow uninstall` removes only GraphFlow-owned registrations. Scope with `--agents <id1,id2>` / `--all` / `--workspace`.

Covers: Cursor, VS Code, Windsurf, Trae, Zed, Claude Code, Codex, Gemini CLI, Antigravity, Kimi Code, DeepSeek Harness, OpenCode, ZCode, Cline, Roo Code, Kilo Code, Continue, PearAI, Qoder, Claude Desktop, Amazon Q, WorkBuddy.

## DeepSeek Harness (DSH)

DSH reads Cordis patches, not `mcp.json`. `graphflow install` writes a managed block (`# GRAPHFLOW-DSH-BEGIN/END`) into `~/.dsh/cordis.patch.yml` with `cwd` pinned to your workspace — run it **from the workspace** so relative targets resolve. Alternative: the configuration-only `@roarpeng/graphflow-dsh` bundle (use one or the other; both = duplicate row).

## VS Code Extension

Marketplace / Open VSX: search "GraphFlow" (`roarpeng.graphflow`) — prebuilt launcher with Install / Mine-git / Status commands. Manual VSIX steps: [VSIX-INSTALL.md](./VSIX-INSTALL.md).

## CLI Reference

| Command | Purpose |
| :--- | :--- |
| `graphflow install [--workspace] [--agents <id1,id2>]` | Register MCP + Skill + Rules + Hooks in detected agents (merges host hooks; user hooks preserved) |
| `graphflow uninstall [--agents <id1,id2>] [--all]` | Remove GraphFlow registrations (owned entries only); default detected agents, `--all` cleans every profile |
| `graphflow status [--agents <id1,id2>] [--all]` | Per-agent registration state (`[MCP ✓] [Skill ✓] [Rule -] [Hook ✓]`) |
| `graphflow read [targets...] [-q <query>] [--detail locate\|summary\|code\|closure] [--max-output-tokens N]` | Surgical read, receipt and cursor pagination |
| `graphflow edit <file> [--symbol <sym>] [--new <code>] [--prepare]` / `graphflow edit --proposal-id <id>` | Prepare or commit a guarded edit; add `--policy warn` only for a deliberate compatibility override |
| `graphflow exec [cmd] [--run] [--plan-only] [--verify-level fast\|safe\|full]` | Affected-test plan or command with structured test evidence |
| `graphflow macro <list\|propose\|approve\|activate\|revoke\|run\|verify\|recipe-run> [id]` | Macro trust and verified recipes |
| `graphflow task <list\|show\|record\|run\|log\|harvest>` | Local task reflection: record, promote repeated instructions, replay offline |
| `graphflow reflect "<instruction>" [args...]` | Run the recorded/near-match task for an instruction locally (MISS when unknown) |
| `graphflow flywheel [--prune] [--ttl-days N]` | Session-journal health check: pending-episode backlog, status split, oldest age, over-TTL count; `--prune` removes pending episodes older than TTL days (default 30), other kinds kept |
| `graphflow policy [check\|explain\|invariants]` | The repository policy (`graphflow.policy.json`, JSONC): inspect it, explain the verdict for a file or command, or run its architecture invariants on the working tree |
| `graphflow init [--strict] [--ci] [--git-hook] [--all] [--dry-run] [--days N]` | Write the repository policy from the AST and the fix commits (advisory unless `--strict`); `--ci` writes the gate workflow, `--git-hook` a pre-push hook, `--all` both, `--dry-run` writes nothing |
| `graphflow immunize [--apply] [--days N] [--min-evidence N]` | Turn fix commits into policy rules and report the dead-ends of the session bus; a preview until `--apply` |
| `graphflow verify-ledger [--json]` | Recompute the local evidence-ledger hash chain (exit 1 = broken) |
| `graphflow verify-pr --base <ref> [--head <ref>] [--run-tests] [--format text\|md\|json\|sarif]` | Independent PR verification judged by the base-branch policy: protected paths, blast radius, call-site arity, architecture invariants, affected tests. Exit 0 pass, 1 strict gate failure, 2 could not verify |
| `graphflow audit-repo [--days N] [--mine-rules]` | Offline change-risk report (hotspots, files that change together, untested files); `--mine-rules` suggests candidate invariants from fix commits and co-change pairs — advice only, nothing is written |
| `graphflow recover` / `graphflow rollback --last \| <transaction-id>` | Finish an edit transaction a crash interrupted / undo a committed one |
| `graphflow handoff <show\|checkpoint\|dead-end\|agents\|export\|import\|harvest\|clear>` | The session bus of the branch: see the goal, decisions and dead-ends; record a checkpoint or a dead-end; list the agents editing this repository; export or import a handoff capsule |
| `graphflow hook <pre-tool\|post-tool\|user-prompt\|session-end\|pre-compact> [--protocol generic\|cursor\|gemini]` | Host hook interceptor entry (internal) |
| `graphflow graph` / `graphflow brief` | Knowledge-graph HTML export / cross-agent handoff brief (starts with the session-bus capsule) |
| `graphflow doctor parsers [--strict]` / `graphflow parsers` | Tree-sitter engine diagnostics (`--strict` exits non-zero without true AST) |
| `graphflow version \| help` | Version / usage |

## Change gate

A tracked policy file, `graphflow.policy.json` at the repository root (JSON with comments), turns into one verdict for every `gf_edit`, `gf_exec` and `gf_macro` call: `ALLOW`, `WARN`, `ELICIT` (a human confirms) or `BLOCK`. The default is `advisory`, where a `BLOCK` is reported as a warning; `enforcement: "strict"` enforces it. A missing file means no rules.

**Architecture invariants** are team rules written as data and compiled into AST assertions — no LLM, the same answer locally and in CI:

| Kind | Rule | Example |
| :--- | :--- | :--- |
| `forbidImport` | files matching `in` do not import `from` | controllers never import `@prisma/client` |
| `forbidCallInPath` | files matching `in` do not call `call` (optionally only a binding imported from `from`, or only on a receiver of type `receiverType`) | no `execSync` from `node:child_process` in the verifier |
| `requireWrapper` | in files matching `in`, `call` is only the binding imported from `wrapper` | verdicts only come from `policy-engine.ts` |
| `signatureFreeze` | `symbol`, declared in `in`, keeps its parameter names | a public library function keeps its parameters |
| `forbidExport` | files matching `in` do not export `symbol`, or any name that matches the regular expression `pattern` | the public entrypoint exports no `_`-prefixed helper |

A rule reports only what a change **introduces**: the baseline is the merge base in `verify-pr` and the file's current content in `gf_edit`. Code that violated a rule before the rule existed never blocks a pull request. `gf_edit` warns by default and rejects the edit under `strict`. Each rule is one SARIF rule with its own id. `graphflow audit-repo --mine-rules` suggests candidates; `graphflow policy invariants` shows what the working tree violates — a rule may block in CI only after it reads `OK` there on the main branch. Rules see names, not types: `service.fetch()` is not `fetch`, which is why `receiver.name` and `from` exist. `receiverType` goes one step further — `x.save()` counts only when `x` is declared with that type or the semantic index resolves the call to that class — and with `from`, a call that reaches the module through a barrel file is resolved the same way. Decisions: [ADR-006](./docs/adr/0006-policy-in-repository-root.md), [ADR-007](./docs/adr/0007-architecture-invariants-are-data.md).

Measured on this repository (`tests/invariants.test.ts`, Windows): 6 rules over the 42 files of `src/` in **36–60 ms** once the process is warm, **100–210 ms** in a fresh `graphflow policy invariants` process (ten runs).

**Evidence ledger.** Every tool call is appended to `.graphflow/evidence-ledger.jsonl` as a hash-chained entry (schema 2); `graphflow verify-ledger` recomputes the chain. A call whose entry could not be written says `UNRECORDED` in its response instead of implying a record exists. Measured on this Windows machine: an append costs 3–5 ms per tool call and stays there from 100 to 10,000 entries (the first one in a process asks git, 23–42 ms); verifying 10,000 entries takes 70–150 ms. Six processes appending at once stay on one chain (`tests/evidence-ledger.test.ts`). A modified, deleted, reordered or forged line breaks the chain; deleting whole entries from the end, or rewriting the tail with recomputed hashes, does not — a hash chain has no secret, so the head hash has to be anchored elsewhere (CI's attestation) for that.

**PR verification.** `graphflow verify-pr --base origin/main` rebuilds the change from `git diff base...head`, routes the affected tests itself and judges everything with the **base-branch** policy, so a pull request cannot loosen the gate it is measured by. Advisory enforcement never fails the command. Library users can add findings from code with `registerGateExtension()` (experimental); nothing in the policy file can cause code to run.

**Call-site precision.** A call site carries its evidence tier — `proven` (resolved by the semantic index), `typed` (the receiver's declared type) or `heuristic` (a name match) — and `blastRadius.countTier: "proven"` counts only the first. On the hand-labelled fixtures of `npm run bench -- --precision` ([baseline](./benchmarks/precision.md)): recall 100% of 12 labelled call sites; `proven` 11 true positives, 0 false positives; `heuristic` 1 true positive, 5 false positives. Those fixtures measure this repository's cases; they are not a bound for other code.

**GitHub Action.** [`action.yml`](./action.yml) runs `verify-pr` as a composite action; `graphflow init --ci` writes the workflow for you.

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

The action writes `verdict`, `blast-radius` and `invariant-violations` to its outputs, adds the PR card to the step summary and to a sticky comment, uploads the SARIF to Code Scanning, and fails the job with the gate's exit code when that is not 0.

## Repository immune system

The change gate starts empty. Two commands fill the policy from what the repository already shows, and neither writes a rule that the current tree violates.

- **`graphflow init`** writes `graphflow.policy.json`, advisory unless `--strict`. It proposes rules from the layout (`src/` never imports `tests/` when both trees exist; the public entrypoint exports no `_`-prefixed or `Internal` name) and from fix commits of the last `--days` days (365 by default), runs every candidate on the working tree, and keeps only the ones with no violation. `--ci` also writes `.github/workflows/graphflow-gate.yml`, `--git-hook` adds a managed block to the git `pre-push` hook that runs `graphflow policy invariants`, `--all` does both. `--dry-run` reports and writes nothing.
- **`graphflow immunize`** does the same later, from the fix commits of the last `--days` days (180 by default) that at least `--min-evidence` commits support (2 by default); rules already in the policy are skipped. Dead-ends of the session bus that failed twice or more are reported as hints, not turned into rules. It is a preview until `--apply`, and a second run adds nothing.

The pre-push hook keeps a user hook that is already there; the block GraphFlow owns sits between `# GRAPHFLOW-IMMUNE-BEGIN` and `# GRAPHFLOW-IMMUNE-END`.

## Cross-agent session bus

Every branch keeps one record of the work on it, in `.graphflow/session-bus.json` and `session-events.jsonl`. `.graphflow/` is ignored by git, so the record stays on the machine unless it is exported. It has two layers: **live facts**, recomputed from the repository (modified files, the changed symbols with their proven call sites, invariant violations, an interrupted edit that waits for `graphflow recover`), and what only agents know — the **goal**, the **decisions**, the next action and the **dead-ends**, the commands that failed and how.

- **Filled in by the hooks.** `PostToolUse` records native edits and commands; `gf_edit` and `gf_exec` record their own. A failing command becomes a dead-end keyed by a fingerprint of the command and the normalized error, so it is recognized again on another machine and at other line numbers. The warning is dropped once a file was edited, and the dead-end is closed when the command passes.
- **First-turn handoff.** When the branch has something to hand off, the first prompt of a new session gets a capsule at the tail of the prompt — goal, last decisions, unresolved dead-ends, modified files — capped at 380 tokens (`graphflow handoff show --max-tokens N`). The next turn, and every later one until another agent writes, stays silent, and a session is never handed off what it wrote itself. `gf_macro` with `action: "brief"` starts with the same capsule.
- **Warned before the edit.** Before a native edit, `PreToolUse` compares the file with the leases of the other agents active on the repository — 15 minutes, kept in the git common directory so sibling worktrees see each other — and warns on the same file, the same symbol, or a proven caller or callee of it. Before a command, it warns when that command is an open dead-end that another agent hit, or that failed twice, and no file was edited since. Both warnings let the tool run.
- **Intent without a checkpoint.** Given a session id by the host, GraphFlow stores the first prompt of ten characters or more as the goal of the branch, and a sentence that states a constraint as a decision; code blocks are dropped and secrets replaced with `[REDACTED]`. The `session-end` and `pre-compact` hooks take the same from the transcript. `graphflow handoff checkpoint` and `graphflow handoff dead-end` record it by hand.
- **Portable capsule.** `graphflow handoff export --format md` (or `json`) writes a capsule that carries names and summaries but no function body; `graphflow handoff import <file>` merges one into another branch or clone. `graphflow verify-pr` puts the goal, the last decisions and the open dead-ends on the PR card.

`GRAPHFLOW_SESSION_HANDOFF=0` switches off the first-turn hint and the automatic intent capture; the hooks keep recording and the warnings stay. `graphflow handoff clear` empties the record of the branch. Decisions: [ADR-008](./docs/adr/0008-cross-agent-session-bus.md), [ADR-009](./docs/adr/0009-repository-immune-system.md).

## Environment & Tuning

| Variable | Default | Effect |
| :--- | :--- | :--- |
| `GRAPHFLOW_EXEC_TIMEOUT_MS` | `600000` | Wall-clock budget for one `gf_exec` command. A run stopped by it returns `TIMEOUT` (exit 124) with the last output lines and a handle — never a plain `FAIL`. |
| `GRAPHFLOW_MAX_FILES` | `20000` | Workspace scan cap. Earlier builds hard-coded 5 000 and silently truncated larger trees. |
| `GRAPHFLOW_SEMANTIC_CACHE` | on | Persist the L0 semantic index (`semantic-index.json` plus a `semantic-index-delta.json` overlay). `=0` disables. |
| `GRAPHFLOW_SEMANTIC_FRESH_MS` | `50` | Staleness re-check window for the semantic index; `0` re-checks on every query. |
| `GRAPHFLOW_NAME_INDEX` | on | Persisted per-file identifier set used to pre-filter blast-radius candidates without reading sources. `=0` falls back to byte scans. |
| `GRAPHFLOW_AST_CACHE` | on | AST shard persistence under `.graphflow/ast-cache/`. |
| `GRAPHFLOW_GRAPH_DEBUG` | off | Print per-stage timings for the knowledge-graph build. |
| `GRAPHFLOW_GRAPH_MAX_EDGES` | `5000` | Edge cap of one knowledge graph. Doc links go in first and co-edits ahead of `calls` edges; the HTML, the JSON and the `visualize` answer say what was left out. |
| `GRAPHFLOW_SESSION_HANDOFF` | on | `=0` switches off the two prompt-time parts of the session bus: the first-turn handoff hint and the automatic capture of the goal and constraints. The hooks keep recording, and the PreToolUse warnings stay. |

Measured on a synthetic 9 902-file workspace: single-symbol read with blast radius **0.62–0.69 s**, knowledge graph rebuild with no changes **0.17–0.28 s**, with one file changed **~1.7 s**, full cold build **~30 s**.

## Development

```bash
npm install && npm test        # full test suite (incl. MCP stdio e2e)
npm run build                  # tsc → dist/
npm run bench                  # local benchmark → benchmarks/latest.md
npm run bench -- --precision   # call-site precision on the labelled fixtures → benchmarks/precision.md
npm run verify:parsers         # true-AST vs structural matrix
npm run preflight              # static release checks
node scripts/v4-ab-report.mjs --check-corpus  # validate the 30-task v4 A/B corpus
```

## Docs

- [GraphFlow v5 evolution development guide](./docs/graphflow-v4-dev-guide.html) — the plan behind the 4.0 change gate
- [Architecture decision records](./docs/adr/)
- [VSIX install](./VSIX-INSTALL.md)
