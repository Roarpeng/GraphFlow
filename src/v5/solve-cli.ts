/**
 * GraphFlow v5.0 — Layer 5: Firecrawl-style CLI & Stateless BYOK Solver (`src/v5/solve-cli.ts`)
 *
 * Subcommands under `graphflow v5`:
 *   - `graphflow v5 route "<task>" [--target <file#sym>] [--root <dir>]`
 *   - `graphflow v5 dict [--build] [--root <dir>]`
 *   - `graphflow v5 packet "<task>" [--target <file#sym>] [--max-tokens 2000] [--root <dir>]`
 *   - `graphflow v5 transform '<dsl-or-json>' [--verify "<cmd>"] [--root <dir>]`
 *   - `graphflow v5 fanout --op '<dsl-or-json>' --glob '<pattern>' [--verify "<cmd>"] [--root <dir>] [--json]`
 *   - `graphflow v5 macro [--list] [--root <dir>]`
 *   - `graphflow v5 macro run <kindOrFingerprint> --bindings '<json>' [--verify "<cmd>"] [--root <dir>] [--json]`
 *   - `graphflow v5 solve "<task>" [--target <file#sym>] [--verify "<cmd>"] [--model <m>] [--base-url <u>] [--max-retries <n>] [--json] [--root <dir>]`
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { getAgentRegistrationStatus, resolveMcpLauncherCommand } from "../agent-installer.js";
import { getActiveToolDefinitions } from "../mcp-tools.js";
import { isTreeSitterAvailable } from "../tree-sitter-engine.js";
import { loadOrBuildDictionary } from "./dictionary.js";
import { buildPacket, runTransform } from "./engine.js";
import { parseMicroOps } from "./ir-codec.js";
import { exportRecipePack, importRecipePack, listMacros, listRecipes, matchMacro, matchVerifiedRecipe, recordVerifiedRecipe } from "./macro-cache.js";
import { routeTask } from "./router.js";
import { trySynthesizeDeterministicOps } from "./synthesizer.js";

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

interface LlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens: number;
  prompt_cache_hit_tokens: number;
  prompt_cache_miss_tokens: number;
  total_tokens: number;
}

function emptyUsage(): LlmUsage {
  return {
    prompt_tokens: 0,
    completion_tokens: 0,
    reasoning_tokens: 0,
    prompt_cache_hit_tokens: 0,
    prompt_cache_miss_tokens: 0,
    total_tokens: 0,
  };
}

function addUsage(acc: LlmUsage, next: LlmUsage): LlmUsage {
  return {
    prompt_tokens: acc.prompt_tokens + next.prompt_tokens,
    completion_tokens: acc.completion_tokens + next.completion_tokens,
    reasoning_tokens: acc.reasoning_tokens + next.reasoning_tokens,
    prompt_cache_hit_tokens: acc.prompt_cache_hit_tokens + next.prompt_cache_hit_tokens,
    prompt_cache_miss_tokens: acc.prompt_cache_miss_tokens + next.prompt_cache_miss_tokens,
    total_tokens: acc.total_tokens + next.total_tokens,
  };
}

function extractUsage(raw: Record<string, any> | undefined): LlmUsage {
  if (!raw || typeof raw !== "object") return emptyUsage();
  const prompt = Number(raw.prompt_tokens ?? 0);
  const completion = Number(raw.completion_tokens ?? 0);
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens ?? 0);
  const hit = Number(raw.prompt_cache_hit_tokens ?? raw.prompt_tokens_details?.cached_tokens ?? 0);
  const miss = Number(raw.prompt_cache_miss_tokens ?? Math.max(0, prompt - hit));
  const total = Number(raw.total_tokens ?? prompt + completion);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    reasoning_tokens: reasoning,
    prompt_cache_hit_tokens: hit,
    prompt_cache_miss_tokens: miss,
    total_tokens: total,
  };
}

export function extractJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  // 1. Parse raw JSON first so markdown fences inside string values (e.g. README.md) are untouched
  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    try {
      JSON.parse(trimmed);
      return trimmed;
    } catch {
      // fall through
    }
  }

  // 2. Strip ONLY the outermost markdown code fence when the response itself starts with one
  let body = trimmed;
  if (trimmed.startsWith("```")) {
    const stripped = trimmed
      .replace(/^```(?:json)?[ \t]*\r?\n?/i, "")
      .replace(/\r?\n?```[ \t]*$/, "")
      .trim();
    body = stripped;
    if (body.startsWith("[") || body.startsWith("{")) {
      try {
        JSON.parse(body);
        return body;
      } catch {
        // fall through to bracket scanning
      }
    }
  }

  // 3. Fallback: scan outermost JSON array or object
  const firstArr = body.indexOf("[");
  const lastArr = body.lastIndexOf("]");
  if (firstArr >= 0 && lastArr > firstArr) {
    const candidate = body.slice(firstArr, lastArr + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // fall through
    }
  }
  const firstObj = body.indexOf("{");
  const lastObj = body.lastIndexOf("}");
  if (firstObj >= 0 && lastObj > firstObj) {
    const candidate = body.slice(firstObj, lastObj + 1);
    try {
      JSON.parse(candidate);
      return candidate;
    } catch {
      // fall through
    }
  }
  return body;
}

export function extractDslOrJsonPayload(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const norm = trimmed.replace(/\r\n/g, "\n");
  if (/^<<<(?:PATCH|FILE|REPLACE|TEST|INSERT)\b/m.test(norm)) {
    const startMatch = norm.match(/^<<<(?:PATCH|FILE|REPLACE|TEST|INSERT)\b/m);
    const startIdx = startMatch?.index ?? 0;
    const endIdx = norm.lastIndexOf("<<<END");
    if (endIdx > startIdx) {
      return norm.slice(startIdx, endIdx + "<<<END".length).trim();
    }
    return norm.slice(startIdx).trim();
  }
  return extractJsonPayload(trimmed);
}

const COMPILER_SYSTEM_PROMPT =
  "You are a universal code-change compiler. Output ONLY GraphFlow escape-free DSL blocks (NO prose, NO outer markdown fences, NO JSON escaping needed!):\n" +
  "1) Edit existing file (optional fanout=<glob> applies the same change across all matching sibling files automatically):\n" +
  "<<<PATCH file=path/to/file.ts fanout=src/handlers/*.ts\n" +
  "===OLD\n" +
  "exact old lines\n" +
  "===NEW\n" +
  "exact new lines\n" +
  "<<<END\n" +
  "2) Create or overwrite full file (verbatim content, embedded ``` fences allowed):\n" +
  "<<<FILE file=path/to/new.ts\n" +
  "full verbatim file content\n" +
  "<<<END\n" +
  "3) Replace function/class declaration:\n" +
  "<<<REPLACE file=path/to/file.ts symbol=funcName\n" +
  "full declaration\n" +
  "<<<END\n" +
  "4) Add test case:\n" +
  '<<<TEST file=path/to/file.test.ts name="test title" afterLine=10\n' +
  "test code verbatim\n" +
  "<<<END\n" +
  "For repeated identical edits across multiple files, output ONE <<<PATCH with fanout=<glob> on the first file instead of repeating blocks. Never omit required files or tests.";

async function callStatelessLlmForOps(
  baseUrl: string,
  apiKey: string,
  model: string,
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>
): Promise<{ content: string; rawContent: string; usage: LlmUsage }> {
  const url = `${baseUrl.replace(/\/$/, "")}/chat/completions`;
  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0,
      messages,
    }),
  });
  if (!resp.ok) {
    throw new Error(`LLM HTTP ${resp.status}: ${await resp.text()}`);
  }
  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: Record<string, any>;
  };
  const rawContent = data.choices?.[0]?.message?.content?.trim() ?? "";
  return {
    content: extractDslOrJsonPayload(rawContent),
    rawContent,
    usage: extractUsage(data.usage),
  };
}

export async function runV5Cli(args: string[]): Promise<number> {
  const sub = args[0] ?? "help";
  const rest = args.slice(1);
  const rootDir = resolve(flagValue(rest, "--root") ?? process.cwd());

  switch (sub) {
    case "route": {
      const task = rest.find((a) => !a.startsWith("--")) ?? "";
      const target = flagValue(rest, "--target");
      const decision = routeTask(rootDir, task, target);
      console.log(JSON.stringify(decision, null, 2));
      return 0;
    }

    case "dict": {
      const force = hasFlag(rest, "--build");
      const dict = loadOrBuildDictionary(rootDir, force);
      console.log(
        JSON.stringify(
          {
            version: dict.version,
            entries: Object.keys(dict.decodeMap).length,
            builtAt: dict.builtAt,
            sample: Object.fromEntries(Object.entries(dict.decodeMap).slice(0, 10)),
          },
          null,
          2
        )
      );
      return 0;
    }

    case "packet": {
      const task = rest.find((a) => !a.startsWith("--")) ?? "";
      const target = flagValue(rest, "--target");
      const maxTokens = Number(flagValue(rest, "--max-tokens") ?? 2000);
      const packet = buildPacket(rootDir, task, { ...(target ? { target } : {}), maxTokens });
      console.log(JSON.stringify(packet, null, 2));
      return 0;
    }

    case "transform": {
      const payloadRaw = rest.find((a) => !a.startsWith("--"));
      if (!payloadRaw) {
        console.error("Usage: graphflow v5 transform '<dsl-or-json>' [--verify '<cmd>'] [--root <dir>]");
        return 1;
      }
      const verifyCmd = flagValue(rest, "--verify");
      const res = await runTransform(rootDir, payloadRaw, verifyCmd);
      console.log(res.summaryLine);
      if (!res.ok && res.errorSlice) console.error(res.errorSlice);
      return res.ok ? 0 : 1;
    }

    case "fanout": {
      const opRaw = flagValue(rest, "--op");
      const glob = flagValue(rest, "--glob");
      const verifyCmd = flagValue(rest, "--verify");
      const asJson = hasFlag(rest, "--json");
      if (!opRaw || !glob) {
        console.error("Usage: graphflow v5 fanout --op '<dsl-or-json>' --glob '<pattern>' [--verify '<cmd>'] [--root <dir>] [--json]");
        return 1;
      }
      let ops;
      try {
        ops = parseMicroOps(opRaw).map((op) => ({ ...op, fanoutGlob: glob }));
      } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
      }
      const res = await runTransform(rootDir, ops, verifyCmd);
      if (asJson) {
        console.log(
          JSON.stringify({
            ok: res.ok,
            mode: "fanout-deterministic",
            llmTokens: 0,
            opsCount: res.opsCount,
            addedLines: res.addedLines,
            removedLines: res.removedLines,
            verifyStatus: res.verifyStatus,
            summaryLine: res.summaryLine,
            elapsedMs: res.elapsedMs,
            ...(res.errorSlice ? { errorSlice: res.errorSlice } : {}),
          })
        );
      } else {
        console.log(res.summaryLine);
        if (!res.ok && res.errorSlice) console.error(res.errorSlice);
      }
      return res.ok ? 0 : 1;
    }

    case "macro": {
      if (rest[0] === "run") {
        const kindOrFp = rest[1];
        const bindingsRaw = flagValue(rest, "--bindings");
        const verifyCmd = flagValue(rest, "--verify");
        const asJson = hasFlag(rest, "--json");
        if (!kindOrFp || !bindingsRaw) {
          console.error(
            "Usage: graphflow v5 macro run <kindOrFingerprint> --bindings '<json>' [--verify '<cmd>'] [--root <dir>] [--json]"
          );
          return 1;
        }
        let bindings: Record<string, unknown>;
        try {
          bindings = JSON.parse(bindingsRaw) as Record<string, unknown>;
        } catch (err) {
          console.error(`Invalid --bindings JSON: ${err instanceof Error ? err.message : String(err)}`);
          return 1;
        }
        const matched = matchMacro(rootDir, kindOrFp, bindings);
        if (!matched) {
          const msg = `FAIL (route=MACRO_MISS, key=${kindOrFp})`;
          if (asJson) console.log(JSON.stringify({ ok: false, mode: "macro-replay", summaryLine: msg, llmTokens: 0 }));
          else console.error(msg);
          return 1;
        }
        const res = await runTransform(rootDir, matched.op, verifyCmd, { recordMacros: false });
        if (asJson) {
          console.log(
            JSON.stringify({
              ok: res.ok,
              mode: "macro-replay",
              fingerprint: matched.matched.fingerprint,
              hitCount: matched.matched.hitCount,
              llmTokens: 0,
              summaryLine: res.summaryLine,
              elapsedMs: res.elapsedMs,
              verifyStatus: res.verifyStatus,
              ...(res.errorSlice ? { errorSlice: res.errorSlice } : {}),
            })
          );
        } else {
          console.log(res.summaryLine);
          if (!res.ok && res.errorSlice) console.error(res.errorSlice);
        }
        return res.ok ? 0 : 1;
      }
      const macros = listMacros(rootDir);
      console.log(JSON.stringify({ count: macros.length, macros }, null, 2));
      return 0;
    }

    case "recipe": {
      const action = rest[0] ?? "list";
      if (action === "export") {
        const outFile = rest[1];
        if (!outFile) {
          console.error("Usage: graphflow v5 recipe export <file> [--root <dir>]");
          return 1;
        }
        const pack = exportRecipePack(rootDir, resolve(outFile));
        console.log(JSON.stringify({ ok: true, outFile: resolve(outFile), count: pack.count, checksum: pack.checksum }));
        return 0;
      }
      if (action === "import") {
        const inFile = rest[1];
        if (!inFile) {
          console.error("Usage: graphflow v5 recipe import <file> [--global] [--root <dir>]");
          return 1;
        }
        const res = importRecipePack(rootDir, resolve(inFile), { global: hasFlag(rest, "--global") });
        console.log(JSON.stringify(res));
        return res.ok ? 0 : 1;
      }
      const recipes = listRecipes(rootDir);
      console.log(JSON.stringify({ count: recipes.length, recipes }, null, 2));
      return 0;
    }

    case "doctor": {
      const probe = (cmd: string, args: string[]) => {
        try {
          const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000, windowsHide: true });
          const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split(/\r?\n/)[0] ?? "";
          return r.status === 0 ? { available: true, version: out } : { available: false, version: "" };
        } catch {
          return { available: false, version: "" };
        }
      };
      const toolchains = {
        node: { available: true, version: process.version },
        python: probe("python", ["--version"]),
        go: probe("go", ["version"]),
        rustc: probe("rustc", ["--version"]),
        cargo: probe("cargo", ["--version"]),
        gcc: probe("gcc", ["--version"]),
        gpp: probe("g++", ["--version"]),
        dotnet: probe("dotnet", ["--version"]),
        javac: probe("javac", ["-version"]),
        kotlinc: probe("kotlinc", ["-version"]),
        swiftc: probe("swiftc", ["--version"]),
      };
      const activeDefs = getActiveToolDefinitions();
      const wireBytes = Buffer.byteLength(JSON.stringify(activeDefs), "utf8");
      const agents = getAgentRegistrationStatus({});
      const report = {
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        treeSitter: isTreeSitterAvailable(),
        mcpProfile: activeDefs.length === 2 ? "v5" : "legacy",
        mcpWireBytes: wireBytes,
        estWireTokens: Math.ceil(wireBytes / 4),
        launcher: resolveMcpLauncherCommand(),
        toolchains,
        detectedAgents: agents.length,
        mcpRegisteredCount: agents.filter((a) => a.mcp).length,
      };
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }

    case "solve": {
      const t0 = performance.now();
      const task = rest.find((a) => !a.startsWith("--")) ?? "";
      const target = flagValue(rest, "--target");
      const verifyCmd = flagValue(rest, "--verify");
      const asJson = hasFlag(rest, "--json");
      const maxRetriesRaw = Number(flagValue(rest, "--max-retries") ?? 1);
      const maxRetries = Number.isFinite(maxRetriesRaw) && maxRetriesRaw >= 0 ? Math.floor(maxRetriesRaw) : 1;

      const packet = buildPacket(rootDir, task, { ...(target ? { target } : {}) });

      // L0 deterministic zero-LLM fast path before any API call
      if (packet.route !== "NATIVE_FAST") {
        // L0a: Verified recipe auto-replay (0 LLM tokens, guarded by verifyCmd + atomic rollback)
        const recipeHit = matchVerifiedRecipe(rootDir, task);
        if (recipeHit && recipeHit.ops.length > 0) {
          const recRes = await runTransform(rootDir, recipeHit.ops, verifyCmd, { recordMacros: false });
          if (recRes.ok) {
            const wallMs = Number((performance.now() - t0).toFixed(1));
            if (asJson) {
              console.log(
                JSON.stringify({
                  ok: true,
                  mode: "recipe-replay",
                  recipeId: recipeHit.recipe.id,
                  route: packet.route,
                  attempts: 0,
                  wallMs,
                  usage: emptyUsage(),
                  summaryLine: recRes.summaryLine,
                  opsCount: recRes.opsCount,
                  addedLines: recRes.addedLines,
                  removedLines: recRes.removedLines,
                  verifyStatus: recRes.verifyStatus,
                  macroRecorded: [],
                })
              );
            } else {
              console.log(recRes.summaryLine);
            }
            return 0;
          }
        }

        // L0b: Unambiguous deterministic AST synthesis
        const detOps = trySynthesizeDeterministicOps(rootDir, task, packet);
        if (detOps && detOps.length > 0) {
          const detRes = await runTransform(rootDir, detOps, verifyCmd);
          if (detRes.ok) {
            if (detRes.verifyStatus === "ok") {
              recordVerifiedRecipe(rootDir, task, detOps);
            }
            const wallMs = Number((performance.now() - t0).toFixed(1));
            if (asJson) {
              console.log(
                JSON.stringify({
                  ok: true,
                  mode: "l0-deterministic",
                  route: packet.route,
                  attempts: 0,
                  wallMs,
                  usage: emptyUsage(),
                  summaryLine: detRes.summaryLine,
                  opsCount: detRes.opsCount,
                  addedLines: detRes.addedLines,
                  removedLines: detRes.removedLines,
                  verifyStatus: detRes.verifyStatus,
                  macroRecorded: detRes.macroRecorded,
                })
              );
            } else {
              console.log(detRes.summaryLine);
            }
            return 0;
          }
        }
      }

      const usingDeepSeekFallback = !process.env.LLM_API_KEY && Boolean(process.env.DEEPSEEK_API_KEY);
      const apiKey = process.env.LLM_API_KEY || process.env.DEEPSEEK_API_KEY;
      const baseUrl =
        flagValue(rest, "--base-url") ??
        process.env.LLM_BASE_URL ??
        (usingDeepSeekFallback ? "https://api.deepseek.com/v1" : "https://api.openai.com/v1");
      const model =
        flagValue(rest, "--model") ??
        process.env.LLM_MODEL ??
        (usingDeepSeekFallback ? "deepseek-flash" : "gpt-4o-mini");

      // Zero-key mode: emit deterministic route + compact packet / primitive schema
      if (!apiKey) {
        console.log(
          JSON.stringify(
            {
              mode: "zero-key-deterministic",
              route: packet.route,
              confidence: packet.confidence,
              matchedPrimitive: packet.matchedPrimitive,
              primitiveSchema: packet.primitiveSchema,
              estPacketTokens: packet.estPacketTokens,
              nextStep:
                packet.route === "NATIVE_FAST"
                  ? "Use native shell directly (0 GraphFlow overhead)."
                  : "Fill the DSL/micro-op payload and run `graphflow v5 transform '<dsl>'` or set LLM_API_KEY / DEEPSEEK_API_KEY for one-shot BYOK solving.",
              packet,
            },
            null,
            2
          )
        );
        return 0;
      }

      const solverPacket =
        packet.route === "NATIVE_FAST"
          ? { route: "NATIVE_FAST", emptyWorkspace: true, dslExample: "<<<FILE file=path.ts\n...\n<<<END" }
          : packet;

      const messages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
        { role: "system", content: COMPILER_SYSTEM_PROMPT },
        { role: "user", content: `Task: ${task}\nContext:\n${JSON.stringify(solverPacket)}` },
      ];

      let totalUsage = emptyUsage();
      let attempts = 0;
      let lastOpsPayload = "";
      let res = await (async () => {
        const first = await callStatelessLlmForOps(baseUrl, apiKey, model, messages);
        attempts = 1;
        lastOpsPayload = first.content;
        totalUsage = addUsage(totalUsage, first.usage);
        messages.push({ role: "assistant", content: first.content });
        return runTransform(rootDir, first.content, verifyCmd);
      })();

      while (!res.ok && attempts <= maxRetries) {
        const errBrief = `${res.summaryLine}\n${(res.errorSlice ?? "").slice(0, 1200)}`.trim();
        messages.push({
          role: "user",
          content: `Previous DSL/ops failed:\n${errBrief}\nAll previous edits and newly created files were rolled back cleanly; re-emit complete <<<FILE blocks for any new files (do not <<<PATCH non-existent files). Output ONLY corrected DSL blocks.`,
        });
        const retry = await callStatelessLlmForOps(baseUrl, apiKey, model, messages);
        attempts += 1;
        lastOpsPayload = retry.content;
        totalUsage = addUsage(totalUsage, retry.usage);
        messages.push({ role: "assistant", content: retry.content });
        res = await runTransform(rootDir, retry.content, verifyCmd);
      }

      if (res.ok && res.verifyStatus === "ok" && lastOpsPayload) {
        try {
          const minedOps = parseMicroOps(lastOpsPayload);
          recordVerifiedRecipe(rootDir, task, minedOps);
        } catch {
          // non-fatal
        }
      }

      const wallMs = Number((performance.now() - t0).toFixed(1));
      if (asJson) {
        console.log(
          JSON.stringify({
            ok: res.ok,
            mode: "stateless-byok",
            model,
            route: packet.route,
            attempts,
            wallMs,
            usage: totalUsage,
            summaryLine: res.summaryLine,
            opsCount: res.opsCount,
            addedLines: res.addedLines,
            removedLines: res.removedLines,
            verifyStatus: res.verifyStatus,
            macroRecorded: res.macroRecorded,
            ...(res.errorSlice ? { errorSlice: res.errorSlice } : {}),
          })
        );
      } else {
        console.log(res.summaryLine);
        if (!res.ok && res.errorSlice) console.error(res.errorSlice);
      }
      return res.ok ? 0 : 1;
    }

    default:
      console.log(
        [
          "GraphFlow v5.0 — Code Change Compiler CLI",
          "Usage:",
          '  graphflow v5 route "<task>" [--target file#sym] [--root dir]',
          "  graphflow v5 dict [--build] [--root dir]",
          '  graphflow v5 packet "<task>" [--target file#sym] [--max-tokens 2000] [--root dir]',
          "  graphflow v5 transform '<dsl-or-json>' [--verify '<cmd>'] [--root dir]",
          "  graphflow v5 fanout --op '<dsl-or-json>' --glob '<pattern>' [--verify '<cmd>'] [--root dir] [--json]",
          "  graphflow v5 macro [--list] [--root dir]",
          "  graphflow v5 macro run <kindOrFp> --bindings '<json>' [--verify '<cmd>'] [--root dir] [--json]",
          '  graphflow v5 solve "<task>" [--target file#sym] [--verify "<cmd>"] [--model <m>] [--max-retries 1] [--json] [--root dir]',
        ].join("\n")
      );
      return sub === "help" ? 0 : 1;
  }
}
