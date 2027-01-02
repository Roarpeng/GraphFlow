# GraphFlow Code-Change Compiler & Surgical Engine (v5.1.0)

Local **Code-Change Compiler** for AI coding agents across **11 languages** — TypeScript/JS (native Rust `oxc-parser` with Babel fallback), Python, Go, Rust, C/C++, C# (optional tree-sitter grammars with structural fallback), Android (Java/Kotlin), and Apple (Swift/Objective-C). Default MCP surface exposes **2 tools (`226 wire tokens`)**: `gf_packet` and `gf_transform` (set `GRAPHFLOW_MCP_PROFILE=legacy` for `gf_read`, `gf_edit`, `gf_exec`, `gf_macro`).

**What's new in v5.1.0:**
- **−90% to −100% tokens** verified on held-out A/B runs (`honojs/hono`, `unjs/ufo`, greenfield 0→1, and 15–50 file migrations across Node 24, Python 3.14, Go 1.27.5, Rust 1.101.0, `.NET 8`, `g++ 16.2`, and OpenJDK 21) with full native reasoning preserved.
- **Native Rust `oxc-parser` + 8-core parallel engine:** 500-file TS batch transform **`27,087 ms → 484 ms` (`55.9×`, `0.97 ms/file`)**, 8-core warm AST pool **`42.7 MB/s`** (**4.45× faster than bare `ts.createSourceFile`**), Hono cold `buildPacket` **`390 ms → 84 ms`**.
- **22-agent atomic installer** (66 `agent × OS` combinations verified), SHA-256 team recipe packs (`graphflow v5 recipe`), `graphflow v5 doctor`, plus the full v4 change gate, architecture invariants, evidence ledger, and cross-agent session bus.

This extension only launches the engine and the installer — the engine itself lives in the `@roarpeng/graphflow` npm package. Check parser/compiler health with `graphflow v5 doctor` or `graphflow doctor parsers`, and run `npm run preflight` for static release checks. For **DeepSeek Harness (DSH)**, run `graphflow install` from your workspace to write `~/.dsh/cordis.patch.yml` (or use the `@roarpeng/graphflow-dsh` bundle — not both).

## Commands

- **GraphFlow: Install MCP, Skills & Hooks to Agents** (`graphflow.installMcp`)
- **GraphFlow: Mine Git Co-Change History** (`graphflow.mineGit`)
- **GraphFlow: Show Detected Agents Status** (`graphflow.status`)
