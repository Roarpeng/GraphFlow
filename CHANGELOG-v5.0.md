# GraphFlow v5.0.0 Changelog (Code Change Compiler Edition)

## Added
- **Layer 0** (`src/v5/features.ts`, `src/v5/dictionary.ts`): 18-dimensional deterministic structural feature extractor and lossless repository short-code dictionary (`@0`, `@1`, ... with `@@` escape) persisted to `.graphflow/v5_dict.json`.
- **Layer 1** (`src/v5/router.ts`, `scripts/train-v5-router.mjs`): `< 4 KB` linear softmax classifier with confidence gating across `NATIVE_FAST`, `PRIMITIVE_AST`, `PACKET_ONE_SHOT`, and `OPEN_AGENT`, plus offline SGD weight trainer.
- **Layer 2** (`src/v5/ir-codec.ts`): Babel-backed ultra-compact Code IR encoder and 7 validated AST micro-instruction op-codes (`ADD_OPT_PARAM`, `FORWARD_EXPORT`, `RENAME_SYMBOL`, `ADD_GUARD_CLAUSE`, `REPLACE_BODY`, `INSERT_LINES`, `ADD_TEST_CASE`).
- **Layer 3** (`src/v5/primitives.ts`, `src/v5/macro-cache.ts`): 4 real AST skill primitives guarded by `contract-guard`, plus content-addressed isomorphic macro caching (`.graphflow/v5_macros.json`) for 0-token reuse.
- **Layer 4** (`src/v5/speculative.ts`, `src/v5/engine.ts`): Isolated-overlay speculative candidate evaluator with automatic rollback; `buildPacket` (<= 2,000 est. tokens) and `runTransform` (1-line `PASS` or minimal error slice).
- **Layer 5** (`src/v5/solve-cli.ts`, `src/mcp-tools.ts`, `src/mcp-server.ts`, `src/cli.ts`):
  - CLI `graphflow v5 {route,dict,packet,transform,macro,solve}` (zero-key deterministic mode + optional stateless BYOK single-shot mode via `LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`).
  - `GRAPHFLOW_MCP_PROFILE=v5` exposes only `gf_packet` and `gf_transform` for minimal常驻 schema overhead.
- **Tests** (`tests/v5-compiler.test.ts`): End-to-end test suite covering all v5.0 layers.

## Inherited from v4.1.1
- Includes `caller-arity-mismatch` optional parameter & untouched-sibling fix, `affected-tests` `< 1 KB` truncation, short-output inline return (`<= 4 KB && <= 80 lines`), `50,000`-edge graph cap with `imports` priority, and improved skeleton folding.
