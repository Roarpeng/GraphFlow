# GraphFlow v5.0 — Code Change Compiler Architecture

GraphFlow v5.0 shifts from a multi-tool code search/edit proxy to a **Code Change Compiler** with 0-token routing, ultra-compact IR packets, executable AST skill primitives, isomorphic macro caching, and speculative parallel evaluation.

## Layers

| Layer | Module | Role | LLM Token Cost |
| --- | --- | --- | --- |
| 0 | `src/v5/features.ts` | 18-D deterministic structural feature extractor | 0 |
| 0 | `src/v5/dictionary.ts` | Lossless repository short-code dictionary (`@0`, `@1`, ...) persisted in `.graphflow/v5_dict.json` | 0 |
| 1 | `src/v5/router.ts` | Tiny 4×18 linear softmax router with confidence gating (`NATIVE_FAST` / `PRIMITIVE_AST` / `PACKET_ONE_SHOT` / `OPEN_AGENT`) | 0 |
| 2 | `src/v5/ir-codec.ts` | Babel-backed Code IR compressor + 7 typed AST micro-instruction op-codes | Minimal |
| 3 | `src/v5/primitives.ts` | 4 executable AST primitives (`add_optional_param`, `forward_barrel_export`, `rename_symbol`, `add_guard_clause`) guarded by `contract-guard` | 0 |
| 3 | `src/v5/macro-cache.ts` | Content-addressed isomorphic macro template store (`.graphflow/v5_macros.json`) | 0 |
| 4 | `src/v5/speculative.ts` | Isolated overlay speculative candidate evaluator with rollback | 0 |
| 4 | `src/v5/engine.ts` | `buildPacket` (<= 2,000 est. tokens) & `runTransform` (1-line `PASS`) | Minimal |
| 5 | `src/v5/solve-cli.ts` | CLI `graphflow v5 {route,dict,packet,transform,macro,solve}` (zero-key or BYOK single-shot) | 0 / 1-shot |

## Dual-Profile MCP Exposure

- **Default (backward-compatible)**: exposes v4.1 `gf_read`, `gf_edit`, `gf_exec`, `gf_macro` (plus routes `gf_packet` and `gf_transform` calls).
- **`GRAPHFLOW_MCP_PROFILE=v5`**: exposes **only** `gf_packet` and `gf_transform`, cutting permanent MCP schema overhead dramatically.
