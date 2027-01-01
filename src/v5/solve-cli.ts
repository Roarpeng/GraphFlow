/**
 * GraphFlow v5.0 — Layer 5: Firecrawl-style CLI & Stateless BYOK Solver (`src/v5/solve-cli.ts`)
 *
 * Subcommands under `graphflow v5`:
 *   - `graphflow v5 route "<task>" [--target <file#sym>] [--root <dir>]`
 *   - `graphflow v5 dict [--build] [--root <dir>]`
 *   - `graphflow v5 packet "<task>" [--target <file#sym>] [--max-tokens 2000] [--root <dir>]`
 *   - `graphflow v5 transform '<json>' [--verify "<cmd>"] [--root <dir>]`
 *   - `graphflow v5 macro [--list] [--root <dir>]`
 *   - `graphflow v5 solve "<task>" [--target <file#sym>] [--verify "<cmd>"] [--root <dir>]`
 */

import { resolve } from "node:path";
import { loadOrBuildDictionary } from "./dictionary.js";
import { buildPacket, runTransform } from "./engine.js";
import { listMacros } from "./macro-cache.js";
import { routeTask } from "./router.js";

function flagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

async function callStatelessLlmForOps(
  baseUrl: string,
  apiKey: string,
  model: string,
  packetJson: string,
  task: string
): Promise<string> {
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
      messages: [
        {
          role: "system",
          content:
            "You are a code-change compiler. Output ONLY valid JSON (one micro-op object or array of micro-op objects with op in ADD_OPT_PARAM|FORWARD_EXPORT|RENAME_SYMBOL|ADD_GUARD_CLAUSE|REPLACE_BODY|INSERT_LINES|ADD_TEST_CASE). No prose, no markdown fences.",
        },
        {
          role: "user",
          content: `Task: ${task}\nContext Packet:\n${packetJson}`,
        },
      ],
    }),
  });
  if (!resp.ok) {
    throw new Error(`LLM HTTP ${resp.status}: ${await resp.text()}`);
  }
  const data = (await resp.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return data.choices?.[0]?.message?.content?.trim() ?? "";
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
        console.error("Usage: graphflow v5 transform '<micro-op JSON>' [--verify '<cmd>'] [--root <dir>]");
        return 1;
      }
      const verifyCmd = flagValue(rest, "--verify");
      const res = await runTransform(rootDir, payloadRaw, verifyCmd);
      console.log(res.summaryLine);
      if (!res.ok && res.errorSlice) console.error(res.errorSlice);
      return res.ok ? 0 : 1;
    }

    case "macro": {
      const macros = listMacros(rootDir);
      console.log(JSON.stringify({ count: macros.length, macros }, null, 2));
      return 0;
    }

    case "solve": {
      const task = rest.find((a) => !a.startsWith("--")) ?? "";
      const target = flagValue(rest, "--target");
      const verifyCmd = flagValue(rest, "--verify");
      const packet = buildPacket(rootDir, task, { ...(target ? { target } : {}) });

      const baseUrl = process.env.LLM_BASE_URL ?? "https://api.openai.com/v1";
      const apiKey = process.env.LLM_API_KEY;
      const model = process.env.LLM_MODEL ?? "gpt-4o-mini";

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
                  : "Fill the micro-op JSON and run `graphflow v5 transform '<json>'` or set LLM_API_KEY for one-shot BYOK solving.",
              packet,
            },
            null,
            2
          )
        );
        return 0;
      }

      // Stateless single-shot BYOK solving mode
      const opsJson = await callStatelessLlmForOps(baseUrl, apiKey, model, JSON.stringify(packet), task);
      const res = await runTransform(rootDir, opsJson, verifyCmd);
      console.log(res.summaryLine);
      if (!res.ok && res.errorSlice) console.error(res.errorSlice);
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
          "  graphflow v5 transform '<micro-op JSON>' [--verify '<cmd>'] [--root dir]",
          "  graphflow v5 macro [--list] [--root dir]",
          '  graphflow v5 solve "<task>" [--target file#sym] [--verify "<cmd>"] [--root dir]',
        ].join("\n")
      );
      return sub === "help" ? 0 : 1;
  }
}
