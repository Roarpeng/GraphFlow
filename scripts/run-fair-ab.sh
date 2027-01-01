#!/usr/bin/env bash
set -euo pipefail

# Zero-leak fair A/B harness for GraphFlow v5.0.0.
# Usage:
#   ./scripts/run-fair-ab.sh           # Runs R2E1 only (default)
#   ./scripts/run-fair-ab.sh --all     # Runs all 5 tasks: E1, E2, R2E1, N1, R2N1

RUN_ALL=0
if [[ "${1:-}" == "--all" ]]; then
  RUN_ALL=1
fi

BENCH_ROOT="${BENCH_ROOT:-$(pwd)}"
WS_A="${WS_A:-$BENCH_ROOT/workspaces/workspace_A_baseline}"
WS_B="${WS_B:-$BENCH_ROOT/workspaces/workspace_B_graphflow}"
OUT_DIR="${OUT_DIR:-$BENCH_ROOT/ab_fair_out}"

mkdir -p "$OUT_DIR"

# 1. Detect & prepend `nub` + nvm node into PATH for both arms
detect_nub_dir() {
  for cand in "$HOME/.nub/bin" "$HOME/.local/bin" /tmp/zod-path.*/bin; do
    if [[ -x "$cand/nub" ]]; then
      echo "$cand"
      return 0
    fi
  done
  if command -v nub >/dev/null 2>&1; then
    dirname "$(command -v nub)"
    return 0
  fi
  return 1
}

NUB_DIR="$(detect_nub_dir || true)"
if [[ -n "$NUB_DIR" ]]; then
  export PATH="$NUB_DIR:$PATH"
fi
if [[ -d "$HOME/.nvm/versions/node/v24.12.0/bin" ]]; then
  export PATH="$HOME/.nvm/versions/node/v24.12.0/bin:$PATH"
fi
if [[ -n "$NUB_DIR" && -d "$(dirname "$NUB_DIR")/cache" ]]; then
  export XDG_CACHE_HOME="$(dirname "$NUB_DIR")/cache"
fi

echo "[fair-ab] nub=$(command -v nub || echo MISSING) node=$(command -v node || echo MISSING) ($(node -v 2>/dev/null || true))"

# 2. Backup/restore list for Arm A zero-leak isolation
BAK_DIR=""
declare -a MOVED_PAIRS=()

restore_isolated() {
  if [[ ${#MOVED_PAIRS[@]} -gt 0 ]]; then
    for pair in "${MOVED_PAIRS[@]}"; do
      local src="${pair%%::*}"
      local dst="${pair##*::}"
      if [[ -e "$dst" || -L "$dst" ]]; then
        mkdir -p "$(dirname "$src")"
        mv -f "$dst" "$src"
      fi
    done
    MOVED_PAIRS=()
    echo "[fair-ab] restored isolated GraphFlow skills/configs"
  fi
  if [[ -n "$BAK_DIR" && -d "$BAK_DIR" ]]; then
    rmdir "$BAK_DIR" 2>/dev/null || true
    BAK_DIR=""
  fi
}
trap restore_isolated EXIT INT TERM

hide_for_arm_a() {
  local ws="$1"
  BAK_DIR="$(mktemp -d /tmp/gf-fair-isolate.XXXXXX)"
  local idx=0
  for target in \
    "$HOME/.agents/skills/graphflow" \
    "$HOME/.codex/skills/graphflow" \
    "$ws/.mcp.json" \
    "$ws/.graphflow"; do
    if [[ -e "$target" || -L "$target" ]]; then
      idx=$((idx + 1))
      local dst="$BAK_DIR/item_$idx"
      mv -f "$target" "$dst"
      MOVED_PAIRS+=("$target::$dst")
    fi
  done
  echo "[fair-ab] isolated ${#MOVED_PAIRS[@]} GraphFlow path(s) for Arm A"
}

reset_zod_ws() {
  local ws="$1"
  if [[ ! -d "$ws/.git" ]]; then
    return 0
  fi
  git -C "$ws" checkout -- \
    packages/zod/src/v4/core/errors.ts \
    packages/zod/src/v4/classic/tests/error-utils.test.ts \
    packages/zod/src/v4/classic/external.ts \
    packages/zod/src/v4/mini/external.ts 2>/dev/null || true
}

run_pair() {
  local task_id="$1"
  local prompt="$2"
  local ws_a="$3"
  local ws_b="$4"

  reset_zod_ws "$ws_a"
  reset_zod_ws "$ws_b"

  local out_a="$OUT_DIR/${task_id}_arm_a.jsonl"
  local out_b="$OUT_DIR/${task_id}_arm_b.jsonl"

  hide_for_arm_a "$ws_a"
  echo "[fair-ab] [$task_id] Arm A -> $out_a"
  (
    cd "$ws_a"
    codex exec --json -c 'mcp_servers.graphflow.enabled=false' "$prompt" > "$out_a"
  )
  restore_isolated

  echo "[fair-ab] [$task_id] Arm B -> $out_b"
  (
    cd "$ws_b"
    GRAPHFLOW_MCP_PROFILE=v5 codex exec --json "$prompt" > "$out_b"
  )
}

PROMPT_R2E1="Add optional parameter opts?: { maxIssues?: number } to prettifyError in packages/zod/src/v4/core/errors.ts. When exceeded, show the first N issues in the existing sort order and append a truncation line '... and K more issues'. When omitted or not exceeded, preserve existing output. Add unit tests in packages/zod/src/v4/classic/tests/error-utils.test.ts and run the affected vitest file. Do not run performance benchmarks."
PROMPT_E1="Fix the empty-path formatting bug in prettifyError in packages/zod/src/v4/core/errors.ts so empty paths do not emit '→ at', while keeping nested paths and depth sorting stable. Add regression tests and run the affected vitest file. Do not run performance benchmarks."
PROMPT_E2="Implement summarizeError(error) in packages/zod/src/v4/core/errors.ts returning { count, paths, firstMessage } and re-export it from core, classic, and mini. Add unit tests and run the affected vitest file. Do not run performance benchmarks."
PROMPT_N1="Create a lightweight zero-dependency TypeScript library taskdag in this directory with TaskDAG (addTask, topoSort, cycle detection, concurrent run), unit tests, npm run build, and npm test passing. Do not run performance benchmarks."
PROMPT_R2N1="Extend TaskDAG.run(handlers, options?) to accept optional { concurrency?: number, retries?: number } with backwards compatibility. Add unit tests and verify build + tests pass. Do not run performance benchmarks."

if [[ "$RUN_ALL" -eq 1 ]]; then
  TASKS=("E1" "E2" "R2E1" "N1" "R2N1")
  run_pair "E1" "$PROMPT_E1" "$WS_A" "$WS_B"
  run_pair "E2" "$PROMPT_E2" "$WS_A" "$WS_B"
  run_pair "R2E1" "$PROMPT_R2E1" "$WS_A" "$WS_B"
  WS_N1_A="${WS_N1_A:-$BENCH_ROOT/workspaces/taskdag_A}"
  WS_N1_B="${WS_N1_B:-$BENCH_ROOT/workspaces/taskdag_B}"
  mkdir -p "$WS_N1_A" "$WS_N1_B"
  run_pair "N1" "$PROMPT_N1" "$WS_N1_A" "$WS_N1_B"
  run_pair "R2N1" "$PROMPT_R2N1" "$WS_N1_A" "$WS_N1_B"
else
  TASKS=("R2E1")
  run_pair "R2E1" "$PROMPT_R2E1" "$WS_A" "$WS_B"
fi

# 3. Built-in Python summary & Arm A zero-leak assertion
python3 - "$OUT_DIR" "${TASKS[@]}" << 'PY'
import json, sys
from pathlib import Path

out_dir = Path(sys.argv[1])
tasks = sys.argv[2:]
leak_found = False

print("\n=== FAIR A/B SUMMARY & ZERO-LEAK CHECK ===")
for t in tasks:
    for arm in ("a", "b"):
        p = out_dir / f"{t}_arm_{arm}.jsonl"
        if not p.exists():
            print(f"  {t} arm_{arm}: MISSING")
            continue
        raw = p.read_text("utf-8", errors="replace")
        usage = {}
        mcp_n = 0
        for line in raw.splitlines():
            line = line.strip()
            if not line:
                continue
            e = json.loads(line)
            if e.get("type") == "turn.completed":
                usage = e.get("usage", {})
            elif e.get("type") == "item.completed" and e.get("item", {}).get("type") == "mcp_tool_call":
                mcp_n += 1
        in_tok = usage.get("input_tokens", 0)
        nc = in_tok - usage.get("cached_input_tokens", 0)
        out_tok = usage.get("output_tokens", 0)
        status = ""
        if arm == "a":
            leaks = []
            for kw in ("SKILL.md", "gf_packet", "gf_transform", "mcp_tool_call", "GRAPHFLOW_MCP_STDIO"):
                if kw in raw:
                    leaks.append(kw)
            if leaks or mcp_n > 0:
                leak_found = True
                status = f" | \033[31mLEAK_DETECTED ({','.join(leaks)}, mcp={mcp_n})\033[0m"
            else:
                status = " | \033[32mCLEAN\033[0m"
        print(f"  {t:4s} arm_{arm}: in={in_tok:>7,} nc={nc:>6,} out={out_tok:>5,} mcp={mcp_n}{status}")

if leak_found:
    sys.exit(2)
PY
