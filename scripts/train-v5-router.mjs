#!/usr/bin/env node
/**
 * GraphFlow v5.0 — Offline Softmax Linear Router Trainer (`scripts/train-v5-router.mjs`)
 *
 * Usage:
 *   node scripts/train-v5-router.mjs --samples labeled.json --out .graphflow/v5_router_weights.json
 *
 * Sample format (JSON array):
 *   [{ "vector": [18 numbers in 0..1], "route": "NATIVE_FAST" | "PRIMITIVE_AST" | "PACKET_ONE_SHOT" | "OPEN_AGENT" }]
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const ROUTES = ["NATIVE_FAST", "PRIMITIVE_AST", "PACKET_ONE_SHOT", "OPEN_AGENT"];
const DIM = 18;

function parseFlag(args, flag, fallback) {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

function softmax(logits) {
  const m = Math.max(...logits);
  const exps = logits.map((x) => Math.exp(x - m));
  const s = exps.reduce((a, b) => a + b, 0) || 1;
  return exps.map((e) => e / s);
}

function train(samples, epochs = 250, lr = 0.25, l2 = 0.005) {
  const weights = ROUTES.map(() => new Array(DIM).fill(0));
  const biases = new Array(ROUTES.length).fill(0);

  for (let epoch = 0; epoch < epochs; epoch += 1) {
    for (const s of samples) {
      const y = ROUTES.indexOf(s.route);
      if (y < 0 || !Array.isArray(s.vector) || s.vector.length !== DIM) continue;
      const logits = ROUTES.map((_, c) => {
        let z = biases[c];
        for (let j = 0; j < DIM; j += 1) z += weights[c][j] * s.vector[j];
        return z;
      });
      const probs = softmax(logits);
      for (let c = 0; c < ROUTES.length; c += 1) {
        const grad = probs[c] - (c === y ? 1 : 0);
        biases[c] -= lr * grad;
        for (let j = 0; j < DIM; j += 1) {
          weights[c][j] -= lr * (grad * s.vector[j] + l2 * weights[c][j]);
        }
      }
    }
  }

  let correct = 0;
  for (const s of samples) {
    const y = ROUTES.indexOf(s.route);
    if (y < 0) continue;
    const logits = ROUTES.map((_, c) => biases[c] + weights[c].reduce((acc, w, j) => acc + w * s.vector[j], 0));
    const pred = logits.indexOf(Math.max(...logits));
    if (pred === y) correct += 1;
  }

  return {
    accuracy: samples.length > 0 ? Number((correct / samples.length).toFixed(4)) : 0,
    model: {
      version: 1,
      routes: ROUTES,
      weights: weights.map((row) => row.map((v) => Number(v.toFixed(4)))),
      biases: biases.map((b) => Number(b.toFixed(4))),
    },
  };
}

const args = process.argv.slice(2);
const samplesPath = parseFlag(args, "--samples");
const outPath = resolve(parseFlag(args, "--out", ".graphflow/v5_router_weights.json"));
const epochs = Number(parseFlag(args, "--epochs", "250"));

if (!samplesPath) {
  console.log("Usage: node scripts/train-v5-router.mjs --samples labeled.json [--out .graphflow/v5_router_weights.json] [--epochs 250]");
  process.exit(0);
}

const samples = JSON.parse(readFileSync(resolve(samplesPath), "utf8"));
const { accuracy, model } = train(samples, epochs);
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(model, null, 2) + "\n", "utf8");
console.log(`Trained v5 router on ${samples.length} sample(s) -> accuracy=${(accuracy * 100).toFixed(1)}%, saved ${outPath}`);
