# GraphFlow v4.1.0 Changelog

Fixed from real 36-round Codex CLI A/B benchmark (`colinhacks/zod` @ `43ef1883` + `taskdag`) and raw JSONL forensic trace:

1. **`gf_exec` short-output inline & execute-by-default** (`src/dehydrator.ts`, `src/mcp-tools.ts`):
   - Raised inline passing output threshold from 240 chars to `<= 4,096 B && <= 80 lines` (eliminating forced `gfo:` handle re-fetches).
   - Default `gf_exec` behavior is now execute (`run: true`); pass `preview: true` or `run: false` to preview.
2. **Compact `affected-tests` in both default and `planOnly: true` modes** (`src/mcp-tools.ts`):
   - Caps default output at top 10 test paths with `totalTests`, `routedCount`, `reductionPct`, and concise `suggestedCmd` (`full: true` expands all paths).
3. **`contract-guard` TS declaration-merging fix** (`src/surgical-edit.ts`):
   - Matches symbols by `name::kind` first so `export const $ZodError` no longer overwrites `export interface $ZodError` and falsely triggers `removed-struct-field-still-referenced`.
4. **Graph cap & edge priority** (`src/doc-graph.ts`):
   - Raised `DEFAULT_MAX_KNOWLEDGE_GRAPH_EDGES` from `5,000` to `50,000` and inserted `imports` ahead of `defines`.
5. **Skeleton folding for TS types/interfaces & multi-line JSDoc** (`src/slicer.ts`):
   - Lowered `interface`/`type`/`enum`/`struct` fold threshold from `> 20` lines to `> 4` lines and folded multi-line JSDoc (`> 3` lines).
6. **Barrel / workspace-alias namespace call tracking** (`src/blast-radius.ts`):
   - Added monorepo bare package specifier fallback (e.g. `zod/v4` -> `packages/zod/src/v4/index.ts`) and increased re-export traversal depth from 3 to 5.
7. **ROI-based `SKILL.md` routing** (`skills/graphflow/SKILL.md` & DSH mirror):
   - Explicitly directs short read-only shell commands (`git diff/status`, `ls`, `sed`, `cat`, `rg`) to native host shell instead of `gf_exec`.
   - **Upgrade note**: After building/installing v4.1.0, overwrite `~/.agents/skills/graphflow/SKILL.md` (or run `graphflow install`) so your host picks up the v4.1 routing rules.
