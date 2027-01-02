import { parentPort } from "node:worker_threads";
import { analyzeSourceFile } from "./ast-engine.js";

if (parentPort) {
  parentPort.on(
    "message",
    (msg: { id: number; batch: Array<{ relPath: string; content: string }> }) => {
      const { id, batch } = msg;
      const out = new Array(batch.length);
      for (let i = 0; i < batch.length; i += 1) {
        const item = batch[i]!;
        out[i] = analyzeSourceFile(item.relPath, item.content);
      }
      parentPort!.postMessage({ id, results: out });
    }
  );
}
