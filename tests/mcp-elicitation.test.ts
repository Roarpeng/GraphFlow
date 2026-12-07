/**
 * v5 M5: human confirmation over MCP Elicitation, end to end through a real transport.
 *
 * A protected change (policy verdict ELICIT) is written only after a human says yes. Hosts
 * differ in whether they can show that dialog, so both paths are driven here against the
 * real server: a client that declares the elicitation capability and one that does not,
 * including a dialog nobody answers. (The stdio wire itself is covered by
 * `tests/mcp-e2e.test.ts`.)
 *
 * Standalone: `npx tsx tests/mcp-elicitation.test.ts`. Also auto-discovered by `tests/run-all.ts`.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema, type ElicitRequestParams, type ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { loadSessionGuardState, saveSessionGuardState } from "../src/circuit-breaker.js";
import { verifyEvidenceLedger } from "../src/evidence-ledger.js";
import { interceptPostToolUse, interceptPreToolUse } from "../src/host-interceptor.js";
import { createMcpServer } from "../src/mcp-server.js";
import { toolSchemaHash } from "../src/mcp-tools.js";

const RULE = "protected-path:src/auth/**";
const ORIGINAL = "export function verifySession(token: string): boolean {\n  return token.length > 3;\n}\n";
const REPLACEMENT = "export function verifySession(token: string): boolean {\n  return token.length > 4;\n}\n";

const policyWith = (extra: Record<string, unknown> = {}): string => JSON.stringify({
  version: 1, enforcement: "strict", protectedPaths: [{ pattern: "src/auth/**", action: "elicit" }], ...extra,
});

function workspace(prefix: string, policy: string = policyWith()): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  writeFileSync(join(root, "graphflow.policy.json"), policy);
  mkdirSync(join(root, "src", "auth"), { recursive: true });
  writeFileSync(join(root, "src", "auth", "session.ts"), ORIGINAL);
  return root;
}

const sessionFile = (root: string): string => readFileSync(join(root, "src", "auth", "session.ts"), "utf8");
/** A symbol replacement keeps the file's own trailing blank line, so only code is compared. */
const assertWritten = (root: string, expected: string): void => assert.equal(sessionFile(root).trimEnd(), expected.trimEnd());
const editArgs = (root: string): Record<string, unknown> =>
  ({ file: "src/auth/session.ts", symbol: "verifySession", newCode: REPLACEMENT, rootDir: root });
const lockPath = (root: string): string => join(root, ".graphflow", "edit-transactions", "commit.lock");
const ledgerPath = (root: string): string => join(root, ".graphflow", "evidence-ledger.jsonl");
const transactionNames = (root: string): string[] => {
  const dir = join(root, ".graphflow", "edit-transactions");
  return existsSync(dir) ? readdirSync(dir) : [];
};
const ledgerEntries = (root: string): Array<Record<string, unknown>> =>
  existsSync(ledgerPath(root))
    ? readFileSync(ledgerPath(root), "utf8").split("\n").filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as Record<string, unknown>)
    : [];
const confirmationOf = (root: string): Record<string, unknown> =>
  (ledgerEntries(root).at(-1)?.humanConfirmation ?? {}) as Record<string, unknown>;

interface ToolResult {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

const textOf = (result: ToolResult): string => (result.content ?? []).map((item) => item.text ?? "").join("\n");
const statusOf = (result: ToolResult): string => String(result.structuredContent?.status ?? "");

interface Session {
  client: Client;
  root: string;
  dialogs: ElicitRequestParams[];
}

/** A client connected to a real server over an in-memory transport. */
async function connect(
  prefix: string,
  options: { policy?: string; elicitTimeoutMs?: number; answer?: (dialog: ElicitRequestParams) => Promise<unknown> } = {}
): Promise<Session> {
  const root = workspace(prefix, options.policy);
  const server = createMcpServer({ ...(options.elicitTimeoutMs !== undefined ? { elicitTimeoutMs: options.elicitTimeoutMs } : {}) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.sdkServer.connect(serverTransport);
  // The capability is declared in the initialization handshake; without it the server never asks.
  const client = new Client({ name: "graphflow-elicitation", version: "0.0.0" }, { capabilities: options.answer ? { elicitation: {} } : {} });
  const dialogs: ElicitRequestParams[] = [];
  if (options.answer) {
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      // The handler receives the whole request; the dialog itself is its `params`.
      const dialog = ((request as { params?: ElicitRequestParams }).params ?? request) as ElicitRequestParams;
      dialogs.push(dialog);
      return (await options.answer?.(dialog)) as ElicitResult;
    });
  }
  await client.connect(clientTransport);
  return { client, root, dialogs };
}

async function close(session: Session): Promise<void> {
  await session.client.close();
  rmSync(session.root, { recursive: true, force: true });
}

async function run(): Promise<void> {
// ── 1. The host can ask, and the human approves ──────────────────────────────────
{
  const session = await connect("gf-elicit-accept-", {
    answer: async () => ({ action: "accept", content: { approve: true, reason: "reviewed the token rule" } }),
  });
  try {
    const result = (await session.client.callTool({ name: "gf_edit", arguments: editArgs(session.root) })) as ToolResult;
    assert.equal(statusOf(result), "COMMITTED", textOf(result));
    assertWritten(session.root, REPLACEMENT);
    assert.equal(session.dialogs.length, 1, "one dialog for the one protected change");
    assert.equal(String(session.dialogs[0]?.message),
      `[GraphFlow Policy ${RULE}] This change writes 1 protected file(s): src/auth/session.ts. Approve writing it?`);
    assert.deepEqual((session.dialogs[0]?.requestedSchema as { required?: string[] }).required, ["approve"]);

    // The answer is in the evidence ledger: as a decision and a hash, never as prose.
    const entry = ledgerEntries(session.root).at(-1)!;
    assert.equal(entry.tool, "gf_edit");
    assert.equal(confirmationOf(session.root).via, "elicitation");
    assert.equal(confirmationOf(session.root).action, "accept");
    assert.match(String(confirmationOf(session.root).noteHash), /^[0-9a-f]{64}$/);
    assert.equal((entry.policyDecision as Record<string, unknown>).ruleId, RULE);
    assert.equal(entry.toolSchemaHash, toolSchemaHash());
    assert.deepEqual(Object.keys(entry.fileDigests as object), ["src/auth/session.ts"]);
    assert.ok(!JSON.stringify(entry).includes("reviewed the token rule"), "the review note is stored as a hash only");
    assert.equal(verifyEvidenceLedger(session.root).status, "OK");
    assert.equal(existsSync(lockPath(session.root)), false, "no commit.lock is left behind");
  } finally {
    await close(session);
  }
}

// ── 2. The human declines: nothing is written and the proposal dies ──────────────
{
  const session = await connect("gf-elicit-decline-", { answer: async () => ({ action: "decline" }) });
  try {
    const result = (await session.client.callTool({ name: "gf_edit", arguments: editArgs(session.root) })) as ToolResult;
    assert.equal(statusOf(result), "ABORTED", textOf(result));
    assertWritten(session.root, ORIGINAL);
    assert.match(textOf(result), /The human declined: nothing was written and the proposal was discarded\./);
    assert.equal(session.dialogs.length, 1);
    assert.equal(result.structuredContent?.proposalId, undefined, "a discarded proposal has no id left to commit");

    const entry = ledgerEntries(session.root).at(-1)!;
    assert.equal(confirmationOf(session.root).action, "decline");
    assert.equal(entry.fileDigests, undefined, "nothing was written, so nothing is digested");
    assert.equal(verifyEvidenceLedger(session.root).status, "OK");

    // A discarded proposal cannot be committed afterwards, not even by quoting the rule.
    const proposalId = textOf(result).match(/PREPARED \[(edit:[0-9a-f-]{36})\]/)?.[1];
    assert.ok(proposalId, "the prepared id is named in the response");
    const retry = (await session.client.callTool({
      name: "gf_edit", arguments: { mode: "commit", proposalId, policyAck: RULE, rootDir: session.root },
    })) as ToolResult;
    assert.equal(statusOf(retry), "REJECTED");
    assert.match(textOf(retry), /proposal-not-found/);
    assertWritten(session.root, ORIGINAL);
    assert.equal(existsSync(lockPath(session.root)), false);
  } finally {
    await close(session);
  }
}

// ── 3. The dialog is dismissed, or nobody answers ────────────────────────────────
{
  const cancelled = await connect("gf-elicit-cancel-", { answer: async () => ({ action: "cancel" }) });
  try {
    const result = (await cancelled.client.callTool({ name: "gf_edit", arguments: editArgs(cancelled.root) })) as ToolResult;
    assert.equal(statusOf(result), "ABORTED");
    assert.match(textOf(result), /The human dismissed the dialog/);
    assert.equal(confirmationOf(cancelled.root).action, "cancel");
    assertWritten(cancelled.root, ORIGINAL);
  } finally {
    await close(cancelled);
  }

  // A client that never answers is a refusal after the timeout, never a hang.
  const silent = await connect("gf-elicit-silent-", { elicitTimeoutMs: 150, answer: () => new Promise<never>(() => {}) });
  try {
    const started = Date.now();
    const result = (await silent.client.callTool({ name: "gf_edit", arguments: editArgs(silent.root) })) as ToolResult;
    const elapsed = Date.now() - started;
    assert.equal(statusOf(result), "ABORTED", textOf(result));
    assert.ok(elapsed >= 140 && elapsed < 10_000, `resolved after ${elapsed} ms`);
    assert.match(textOf(result), /The human did not answer in time/);
    assert.equal(confirmationOf(silent.root).action, "timeout");
    assertWritten(silent.root, ORIGINAL);
    assert.equal(existsSync(lockPath(silent.root)), false, "a timeout must not hold commit.lock");
    // The proposal is gone as well: nothing stays behind that could be committed later.
    assert.equal(transactionNames(silent.root).some((name) => name.endsWith(".proposal.json")), false);
  } finally {
    await close(silent);
  }
}

// ── 4. The host cannot ask: the proposal flow every host supports ────────────────
{
  const session = await connect("gf-elicit-plain-");
  try {
    const result = (await session.client.callTool({ name: "gf_edit", arguments: editArgs(session.root) })) as ToolResult;
    assert.equal(statusOf(result), "PREPARED", textOf(result));
    assert.equal(sessionFile(session.root), ORIGINAL, "nothing is written without a human");
    assert.match(textOf(result), /this host cannot show a confirmation dialog, so a human approves the commit itself/);
    assert.ok(textOf(result).includes(`policyAck="${RULE}"`), "the response names what the commit must quote");
    assert.equal(session.dialogs.length, 0, "no dialog was attempted");
    assert.equal(existsSync(lockPath(session.root)), false);

    // The degraded path: the commit is its own tool call, which the host's approval flow sees.
    const proposalId = result.structuredContent?.proposalId;
    assert.equal(typeof proposalId, "string");
    const committed = (await session.client.callTool({
      name: "gf_edit", arguments: { mode: "commit", proposalId, policyAck: RULE, rootDir: session.root },
    })) as ToolResult;
    assert.equal(statusOf(committed), "COMMITTED", textOf(committed));
    assertWritten(session.root, REPLACEMENT);
  } finally {
    await close(session);
  }

  // One dialog is one approval: a rule that needs two approvers is not settled by a dialog.
  const twoApprovers = await connect("gf-elicit-approvers-", {
    policy: policyWith({ protectedPaths: [{ pattern: "src/auth/**", action: "elicit", minApprovers: 2 }] }),
    answer: async () => ({ action: "accept", content: { approve: true } }),
  });
  try {
    const result = (await twoApprovers.client.callTool({ name: "gf_edit", arguments: editArgs(twoApprovers.root) })) as ToolResult;
    assert.equal(statusOf(result), "PREPARED", textOf(result));
    assert.match(textOf(result), /the rule needs 2 approvers, so it is settled by a pull request review/);
    assert.equal(twoApprovers.dialogs.length, 0);
    assertWritten(twoApprovers.root, ORIGINAL);
  } finally {
    await close(twoApprovers);
  }

  // The hand-written JSON-RPC path has no transport for a server-to-client request.
  const root = workspace("gf-elicit-jsonrpc-");
  try {
    const server = createMcpServer();
    const initialized = await server.handleRequest({
      jsonrpc: "2.0", id: 1, method: "initialize", params: { capabilities: { elicitation: {} } },
    });
    assert.ok(initialized?.result);
    const called = await server.handleRequest({
      jsonrpc: "2.0", id: 2, method: "tools/call",
      params: { name: "gf_edit", arguments: editArgs(root) },
    });
    const body = called?.result as ToolResult;
    assert.equal(body.structuredContent?.status, "PREPARED");
    assert.match(textOf(body), /cannot show a confirmation dialog/);
    assertWritten(root, ORIGINAL);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ── 5. The edit-path circuit breaker on native writes ───────────────────────────
{
  const breaker = (enforcement: string): string => JSON.stringify({
    version: 1, enforcement, circuitBreaker: { maxConsecutiveFailures: 3, onTrip: "block" },
  });
  const root = workspace("gf-elicit-breaker-", breaker("strict"));
  try {
    writeFileSync(join(root, "src", "other.ts"), "export const other = 1;\n");
    // Three failed test runs in a row, after an edit of session.ts.
    const state = loadSessionGuardState(root, "main");
    saveSessionGuardState(root, { ...state, consecutiveFailures: 3, recentEditedFiles: ["src/auth/session.ts"] });
    const nativeEdit = (relPath: string): Parameters<typeof interceptPostToolUse>[0] => ({
      tool_name: "Edit", tool_input: { file_path: join(root, relPath) }, tool_response: {},
    });
    const protocolOf = (result: { hookProtocolOutput: Record<string, unknown> }): Record<string, unknown> =>
      result.hookProtocolOutput.hookSpecificOutput as Record<string, unknown>;

    // Before and after the write, the native path gets the judgement `gf_edit` gets.
    const before = interceptPreToolUse(
      { tool_name: "Edit", tool_input: { file_path: join(root, "src", "auth", "session.ts") } }, { rootDir: root, sessionId: "main" });
    assert.equal(before.action, "policy-deny", "the native write is refused before it happens");
    const after = interceptPostToolUse(nativeEdit("src/auth/session.ts"), { rootDir: root, sessionId: "main" });
    assert.equal(after.action, "policy-deny");
    assert.match(String(after.reason), /STOP \[policy:circuit-breaker\] src\/auth\/session\.ts was edited again after 3 consecutive failed run\(s\)/);
    assert.equal(protocolOf(after).hookEventName, "PostToolUse");
    assert.equal(protocolOf(after).decision, "block");

    // Another file, and a session that is not failing, get the usual post-edit guard.
    assert.notEqual(interceptPostToolUse(nativeEdit("src/other.ts"), { rootDir: root, sessionId: "main" }).action, "policy-deny");
    assert.notEqual(interceptPostToolUse(nativeEdit("src/auth/session.ts"), { rootDir: root, sessionId: "fresh" }).action, "policy-deny");

    // Advisory only warns. (The session store is one file per workspace, so the state the
    // "fresh" session wrote above is replaced first.)
    saveSessionGuardState(root, { ...loadSessionGuardState(root, "main"), sessionId: "main", consecutiveFailures: 3, recentEditedFiles: ["src/auth/session.ts"] });
    writeFileSync(join(root, "graphflow.policy.json"), breaker("advisory"));
    const warned = interceptPostToolUse(nativeEdit("src/auth/session.ts"), { rootDir: root, sessionId: "main" });
    assert.equal(warned.action, "policy-warn");
    // PostToolUse has no "allow" decision of its own: the note travels as additional context.
    assert.equal(warned.hookProtocolOutput.decision, "allow");
    assert.equal(protocolOf(warned).decision, undefined);
    assert.match(String(protocolOf(warned).additionalContext), /was edited again after 3/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
}

async function main(): Promise<void> {
  await run();
  console.log("PASS v5 MCP elicitation end to end: approve / decline / dismiss / timeout, prepare fallback, edit-path breaker");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
