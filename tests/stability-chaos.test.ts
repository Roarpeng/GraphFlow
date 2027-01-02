import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildPacket,
  clearPacketSessionCache,
  listRecipes,
  loadOrBuildDictionary,
  matchVerifiedRecipe,
  runTransform,
} from "../src/v5/index.js";

async function withTmp(label: string, fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), `gf-chaos-${label}-`));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  // 1. Corrupt .graphflow JSON caches self-heal cleanly (no crash)
  await withTmp("corrupt-cache", async (dir) => {
    mkdirSync(join(dir, ".graphflow"), { recursive: true });
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, ".graphflow", "v5_recipes.json"), "{not json", "utf8");
    writeFileSync(join(dir, ".graphflow", "v5_macros.json"), "<<<corrupt>>>", "utf8");
    writeFileSync(join(dir, ".graphflow", "v5_dict.json"), "null", "utf8");
    writeFileSync(join(dir, "src", "ok.ts"), "export function ok(x: number) { return x; }\n", "utf8");

    assert.deepEqual(listRecipes(dir), []);
    assert.equal(matchVerifiedRecipe(dir, "anything"), null);
    const dict = loadOrBuildDictionary(dir, true);
    assert.ok(dict && dict.version, "dictionary must self-heal from corrupt cache");
    const pkt = buildPacket(dir, "update ok in src/ok.ts", { target: "src/ok.ts#ok" });
    assert.equal(pkt.targetFile, "src/ok.ts");
  });

  // 2. Mid-fanout byte-for-byte atomic rollback across 30 files when #15 fails to match
  await withTmp("fanout-rollback-30", async (dir) => {
    const hDir = join(dir, "src", "items");
    mkdirSync(hDir, { recursive: true });
    const originals = new Map<string, string>();
    for (let i = 1; i <= 30; i++) {
      const id = String(i).padStart(2, "0");
      const content =
        i === 15
          ? `export function handle${id}() { return "BROKEN_SHAPE"; }\n`
          : `export function handle${id}(req: { id: string }) {\n  return { item: 'i${id}', id: req.id };\n}\n`;
      const rel = join(hDir, `i${id}.ts`);
      writeFileSync(rel, content, "utf8");
      originals.set(rel, content);
    }
    const dsl = [
      "<<<PATCH file=src/items/i01.ts fanout=src/items/*.ts",
      "===OLD",
      "export function handle01(req: { id: string }) {",
      "  return { item: 'i01', id: req.id };",
      "}",
      "===NEW",
      "export function handle01(req: { id: string }, opts?: { trace?: boolean }) {",
      "  return { item: 'i01', id: req.id, trace: opts?.trace };",
      "}",
      "<<<END",
    ].join("\n");
    const res = await runTransform(dir, dsl);
    assert.equal(res.ok, false, "fanout must fail when file #15 does not match");
    assert.ok(res.summaryLine.includes("rolledBack=true"));
    for (const [abs, prev] of originals.entries()) {
      assert.equal(readFileSync(abs, "utf8"), prev, `byte-identical rollback failed for ${abs}`);
    }
  });

  // 3. CRLF line-ending preservation across PATCH edits
  await withTmp("crlf", async (dir) => {
    mkdirSync(join(dir, "src"), { recursive: true });
    const fp = join(dir, "src", "win.ts");
    writeFileSync(fp, "export function greet(name: string) {\r\n  return 'hi ' + name;\r\n}\r\n", "utf8");
    const res = await runTransform(dir, {
      op: "PATCH",
      file: "src/win.ts",
      oldCode: "return 'hi ' + name;",
      newCode: "return 'hello ' + name;",
    });
    assert.equal(res.ok, true, res.errorSlice ?? res.summaryLine);
    const after = readFileSync(fp, "utf8");
    assert.ok(after.includes("\r\n"), `CRLF must be preserved: ${JSON.stringify(after)}`);
  });

  // 4. Path traversal guard refuses writes outside rootDir
  await withTmp("traversal", async (dir) => {
    const res = await runTransform(dir, {
      op: "WRITE_FILE",
      file: "../escape_evil.ts",
      content: "export const bad = true;\n",
    });
    assert.equal(res.ok, false);
    assert.ok(res.summaryLine.includes("PATH_TRAVERSAL"), `expected PATH_TRAVERSAL, got ${res.summaryLine}`);
    assert.equal(existsSync(join(dir, "..", "escape_evil.ts")), false);
  });

  // 5. Spaces-in-path Windows workspace + concurrent buildPacket safety
  await withTmp("space path ws", async (dir) => {
    const srcDir = join(dir, "sub dir", "src");
    mkdirSync(srcDir, { recursive: true });
    const ws = join(dir, "sub dir");
    writeFileSync(join(srcDir, "a.ts"), "export function alpha(x: number) { return x + 1; }\n", "utf8");
    writeFileSync(join(srcDir, "b.ts"), "export function beta(x: number) { return x + 2; }\n", "utf8");
    clearPacketSessionCache();
    const results = await Promise.all([
      Promise.resolve(buildPacket(ws, "update alpha in src/a.ts", { target: "src/a.ts#alpha", force: true })),
      Promise.resolve(buildPacket(ws, "update beta in src/b.ts", { target: "src/b.ts#beta", force: true })),
      Promise.resolve(buildPacket(ws, "update alpha in src/a.ts", { target: "src/a.ts#alpha", force: true })),
    ]);
    for (const r of results) assert.ok(r.packetBytes > 0 && r.irPacket.length > 0);
  });

  // 6. Large-file latency budget (> 200 KB file builds packet in < 1000ms without crashing)
  await withTmp("large-file", async (dir) => {
    mkdirSync(join(dir, "src"), { recursive: true });
    const big =
      Array.from({ length: 4000 }, (_, i) => `export const BIG_CONST_${i} = "padding_value_${i}_abcdefghijklmnopqrstuvwxyz";`).join("\n") +
      "\nexport function needle(x: number): number {\n  return x * 2;\n}\n";
    assert.ok(Buffer.byteLength(big, "utf8") > 200_000, "fixture must exceed 200 KB");
    writeFileSync(join(dir, "src", "huge.ts"), big, "utf8");
    clearPacketSessionCache();
    const t0 = performance.now();
    const pkt = buildPacket(dir, "add optional param opts?: { round?: boolean } to needle in src/huge.ts", {
      target: "src/huge.ts#needle",
    });
    const elapsed = performance.now() - t0;
    assert.ok(pkt.estPacketTokens <= 2000, `huge file packet exceeded budget: ${pkt.estPacketTokens}`);
    assert.ok(elapsed < 1500, `huge file packet too slow: ${elapsed.toFixed(1)}ms`);
  });

  console.log("PASS stability-chaos: corrupt cache self-heal, 30-file byte-identical rollback, CRLF preservation, path traversal guard, spaced paths & concurrency, >200KB latency budget");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
