/**
 * KV-cache guard (ADR-002): the exact `tools/list` wire definitions are part of the
 * host's cached prefix. A budget-only assertion (< 460 tokens) cannot see drift that
 * stays under the budget, so the digest is pinned outright: any change to a tool
 * description or schema must update PINNED_TOOL_SCHEMA_SHA256 on purpose.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { getToolDefinitions, getV3ToolDefinitions } from "../src/mcp-server.js";
import { toolSchemaHash } from "../src/mcp-tools.js";

/**
 * sha256 of JSON.stringify(getToolDefinitions()).
 * Update it together with the changelog entry that explains the wire change.
 */
const PINNED_TOOL_SCHEMA_SHA256 = "sha256:dc453562b5d497f0d76898915500a2b2e114567f3f38dd6566f1659750eea1bb";

const wire = JSON.stringify(getToolDefinitions());
assert.equal(toolSchemaHash(), PINNED_TOOL_SCHEMA_SHA256,
  "tools/list wire definitions changed; update the pin deliberately (ADR-002)");
assert.equal(toolSchemaHash(), `sha256:${createHash("sha256").update(wire, "utf8").digest("hex")}`,
  "toolSchemaHash() must hash the same bytes getToolDefinitions() sends");
assert.equal(JSON.stringify(getToolDefinitions()), wire, "two tools/list calls must be byte-identical");
assert.deepEqual(getToolDefinitions().map((tool) => tool.name), ["gf_packet", "gf_transform"],
  "default v5 profile exposes exactly gf_packet and gf_transform on the wire");
const wireTokens = Math.ceil(Buffer.byteLength(wire, "utf8") / 4);
assert.ok(wireTokens < 460, `tools/list wire tax ${wireTokens} tokens must stay < 460`);

// Governance metadata stays off the wire (it would nearly double the per-turn schema tax)
// but every tool still declares it for API consumers and the policy engine.
for (const tool of getV3ToolDefinitions()) {
  assert.ok(tool._meta?.["graphflow/risk"], `${tool.name} must declare graphflow/risk`);
  assert.ok(Array.isArray(tool._meta?.["graphflow/capabilities"]) && tool._meta["graphflow/capabilities"].length > 0,
    `${tool.name} must declare graphflow/capabilities`);
  assert.ok(tool._meta?.["graphflow/writeScope"], `${tool.name} must declare graphflow/writeScope`);
}
assert.ok(getToolDefinitions().every((tool) => tool._meta === undefined), "wire definitions carry no _meta");

console.log(`PASS tool schema hash is pinned (${wireTokens} wire tokens, governance meta off the wire)`);
