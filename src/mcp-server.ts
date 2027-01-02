#!/usr/bin/env node
/**
 * GraphFlow 3.1 — Ultra-Lean MCP Server (`src/mcp-server.ts`)
 *
 * Exposes the 2 default v5 Code Change Compiler tools (`gf_packet`, `gf_transform`);
 * set `GRAPHFLOW_MCP_PROFILE=v3` (or `v4`/`legacy`) to fall back to the 4 legacy surgical tools.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fileURLToPath } from "node:url";
import {
  CallToolRequestSchema,
  ErrorCode,
  LATEST_PROTOCOL_VERSION,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import type { ElicitRequestParams, ElicitResult } from "@modelcontextprotocol/sdk/types.js";
import { contentSha256, discardEditProposal } from "./edit-transaction.js";
import { appendToolEvidence, type HumanConfirmation } from "./evidence-ledger.js";
import { getActiveToolDefinitions, executeToolCallWithEscalation, toolSchemaHash, type V3ToolCallResponse } from "./mcp-tools.js";
import { loadPolicy } from "./policy-engine.js";
import { resolveSmartWorkspaceRoot, type SmartWorkspaceResolveOptions } from "./slicer.js";

import { PACKAGE_VERSION } from "./version.js";
// Version lives in its own module so the CLI never has to import this file (and with it
// the whole MCP SDK) just to print a version string.
export { PACKAGE_VERSION, resolvePackageVersion } from "./version.js";

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export type GraphFlowToolRisk = "R0" | "R1" | "R2" | "R3" | "R4" | "R5";

export type GraphFlowToolCapability =
  | "filesystem.read"
  | "filesystem.write"
  | "process.exec"
  | "network.connect"
  | "git.write"
  | "package.install"
  | "secret.read"
  | "agent.spawn";

export interface ToolGovernanceMeta {
  "graphflow/risk": GraphFlowToolRisk;
  "graphflow/capabilities": GraphFlowToolCapability[];
  "graphflow/writeScope": "none" | "graphflow-state" | "caller-path";
}

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  $schema?: string;
  inputSchema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations?: ToolAnnotations;
  _meta?: ToolGovernanceMeta;
}

const TOOL_GOVERNANCE: Record<string, { annotations: ToolAnnotations; _meta: ToolGovernanceMeta }> = {
  gf_packet: {
    annotations: {
      title: "GraphFlow v5 Task Compiler (Budgeted IR Packet)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      "graphflow/risk": "R0",
      "graphflow/capabilities": ["filesystem.read"],
      "graphflow/writeScope": "none",
    },
  },
  gf_transform: {
    annotations: {
      title: "GraphFlow v5 Atomic Transform (AST Ops + Guard + Verify)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    _meta: {
      "graphflow/risk": "R1",
      "graphflow/capabilities": ["filesystem.read", "filesystem.write", "process.exec"],
      "graphflow/writeScope": "caller-path",
    },
  },
  gf_read: {
    annotations: {
      title: "GraphFlow Surgical Read (AST Skeleton & Symbol Slice)",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      "graphflow/risk": "R0",
      "graphflow/capabilities": ["filesystem.read"],
      "graphflow/writeScope": "none",
    },
  },
  gf_edit: {
    annotations: {
      title: "GraphFlow Surgical Edit (In-Place Symbol/Line Edit & Rename)",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      "graphflow/risk": "R1",
      "graphflow/capabilities": ["filesystem.read", "filesystem.write"],
      "graphflow/writeScope": "caller-path",
    },
  },
  gf_exec: {
    annotations: {
      title: "GraphFlow Dehydrated Command & Affected-Test Runner",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    _meta: {
      "graphflow/risk": "R1",
      "graphflow/capabilities": ["filesystem.read", "process.exec"],
      "graphflow/writeScope": "graphflow-state",
    },
  },
  gf_macro: {
    annotations: {
      title: "GraphFlow Habit Macro & Git Co-Change Engine",
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      "graphflow/risk": "R1",
      "graphflow/capabilities": ["filesystem.read", "filesystem.write", "process.exec"],
      "graphflow/writeScope": "graphflow-state",
    },
  },
};

export function getV3ToolDefinitions(): ToolDefinition[] {
  return getActiveToolDefinitions().map((t) => {
    const governance = TOOL_GOVERNANCE[t.name];
    return {
      ...t,
      $schema: "https://json-schema.org/draft/2020-12/schema",
      ...(governance
        ? {
            title: governance.annotations.title,
            annotations: { ...governance.annotations },
            _meta: {
              ...governance._meta,
              "graphflow/capabilities": [...governance._meta["graphflow/capabilities"]],
            },
          }
        : {}),
    };
  });
}

/**
 * Wire-optimal definitions sent on `tools/list` (default v5: 2 tools, ~240 tokens).
 * Legacy profile (`GRAPHFLOW_MCP_PROFILE=v3|v4`) exposes the 4 surgical tools (~459 tokens).
 * The richer `getV3ToolDefinitions()` keeps titles/annotations/`_meta` for API
 * consumers that need governance metadata; MCP clients do not, and the extra
 * fields nearly double the per-turn schema tax.
 */
export function getToolDefinitions(): ToolDefinition[] {
  return getActiveToolDefinitions().map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
}

export interface ToolCall {
  name: string;
  arguments?: Record<string, unknown>;
  progressToken?: string | number;
}

export interface ToolCallResponse {
  content: Array<{
    type: "text";
    text: string;
  }>;
  structuredContent?: Record<string, unknown>;
}

export interface ExecuteToolCallOptions {
  /** Present only when the connected client declared the elicitation capability. */
  elicit?: ElicitFn;
  /** Overrides `ELICIT_TIMEOUT_MS`. */
  elicitTimeoutMs?: number;
  /** Workspace root discovered via MCP `roots/list` when the tool call omits `rootDir`. */
  defaultRootDir?: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function executeToolCall(
  call: ToolCall,
  options: ExecuteToolCallOptions = {}
): Promise<ToolCallResponse & { structuredContent: Record<string, unknown> }> {
  const args = call.arguments ?? {};
  const envRoot = process.env.GRAPHFLOW_WORKSPACE_ROOT?.trim();
  const fallbackRoot = envRoot || options.defaultRootDir || process.cwd();
  const resolveOpts: SmartWorkspaceResolveOptions = { preferActiveLease: !envRoot && !options.defaultRootDir };

  let response = await executeToolCallWithEscalation(call.name, args, fallbackRoot, resolveOpts);
  // A change the policy will not write without a human (ELICIT) is on disk as a proposal
  // only. Ask now; a yes commits it, anything else discards it.
  const prepared = response.structuredContent;
  const verdict = isRecord(prepared?.policyDecision) ? prepared.policyDecision : undefined;
  const proposalId = prepared?.proposalId;
  if (call.name === "gf_edit" && prepared?.status === "PREPARED" && verdict?.decision === "ELICIT" &&
      typeof verdict.ruleId === "string" && typeof proposalId === "string") {
    const rootDir = resolveSmartWorkspaceRoot(args, fallbackRoot, resolveOpts).rootDir;
    const files = isRecord(prepared.baseHashes) ? Object.keys(prepared.baseHashes) : [];
    const callSites = Number(String(verdict.reason ?? "").match(/(\d+) (?:proven )?call site/)?.[1]);
    response = await confirmProtectedEdit(response, {
      rootDir, args, ruleId: verdict.ruleId,
      policyHash: typeof verdict.policyHash === "string" ? verdict.policyHash : "sha256:invalid",
      files, callSites: Number.isFinite(callSites) ? callSites : undefined, proposalId, fallbackRoot, resolveOpts, options,
    });
  }
  const text = response.content[0]?.text ?? "";
  const ok = !text.startsWith("ERR ") && !text.startsWith("FAIL ") && !text.startsWith("REJECTED ");
  return {
    ...response,
    structuredContent: {
      tool: call.name,
      ok,
      ...(response.structuredContent ?? {}),
    },
  };
}

// ── Human confirmation (MCP Elicitation) ─────────────────────────────────────────

/** How long a confirmation dialog may stay open. A silent client is a decline, never a hang. */
export const ELICIT_TIMEOUT_MS = 120_000;

export type ElicitFn = (params: ElicitRequestParams) => Promise<ElicitResult>;

/** What a human is asked to approve. */
export interface ConfirmationSummary {
  ruleId: string;
  files: string[];
  callSites?: number;
}

export type ConfirmationOutcome =
  /** The host cannot show a dialog: the change waits as a proposal, which works on every host. */
  | { kind: "unsupported" }
  | { kind: "confirmed"; confirmation: HumanConfirmation }
  | { kind: "refused"; confirmation: HumanConfirmation };

/**
 * Ask a human whether a protected change may be written. `elicit` is `undefined` when the
 * client did not declare the elicitation capability: nothing is waited for then. A dialog
 * that is declined, cancelled or left unanswered past `timeoutMs` is a refusal.
 */
export async function requestHumanConfirmation(
  elicit: ElicitFn | undefined,
  summary: ConfirmationSummary,
  timeoutMs: number = ELICIT_TIMEOUT_MS
): Promise<ConfirmationOutcome> {
  if (!elicit) return { kind: "unsupported" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reach = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? timeoutMs : ELICIT_TIMEOUT_MS;
  const answer = await Promise.race([
    elicit({
      message: `[GraphFlow Policy ${summary.ruleId}] This change writes ${summary.files.length} protected file(s)` +
        `${summary.callSites === undefined ? "" : ` and reaches ${summary.callSites} call site(s)`}: ${summary.files.join(", ")}. Approve writing it?`,
      requestedSchema: {
        type: "object",
        properties: {
          approve: { type: "boolean", title: "Approve this change" },
          reason: { type: "string", title: "Review note (stored as a hash in the evidence ledger)", maxLength: 200 },
        },
        required: ["approve"],
      },
    }),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), reach);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  if (answer === undefined) return { kind: "refused", confirmation: { via: "elicitation", action: "timeout" } };
  const content = isRecord(answer.content) ? answer.content : undefined;
  if (answer.action === "accept" && content?.approve === true) {
    const note = typeof content.reason === "string" ? content.reason.trim().slice(0, 200) : "";
    return {
      kind: "confirmed",
      confirmation: { via: "elicitation", action: "accept", ...(note ? { noteHash: contentSha256(note) } : {}) },
    };
  }
  return { kind: "refused", confirmation: { via: "elicitation", action: answer.action === "decline" ? "decline" : "cancel" } };
}

interface ProtectedEditContext {
  rootDir: string;
  args: Record<string, unknown>;
  ruleId: string;
  policyHash: string;
  files: string[];
  callSites: number | undefined;
  proposalId: string;
  fallbackRoot: string;
  resolveOpts: SmartWorkspaceResolveOptions;
  options: ExecuteToolCallOptions;
}

const UNRECORDED = "\n// [GraphFlow Evidence UNRECORDED] The decision could not be written to the local evidence ledger.";

/** One entry for a decision the tool itself did not record (a refused change writes nothing). */
function recordDecision(context: ProtectedEditContext, output: string, confirmation: HumanConfirmation | undefined): boolean {
  try {
    appendToolEvidence(context.rootDir, {
      tool: "gf_edit", output, durationMs: 0,
      policyDecision: { decision: "ELICIT", ruleId: context.ruleId, policyHash: context.policyHash },
      ...(confirmation ? { humanConfirmation: confirmation } : {}),
      toolSchemaHash: toolSchemaHash(),
    });
    return true;
  } catch {
    return false;
  }
}

const withNote = (response: V3ToolCallResponse, note: string): V3ToolCallResponse => ({
  ...response,
  content: response.content.length > 0
    ? [{ type: "text", text: `${response.content[0]!.text}${note}` }, ...response.content.slice(1)]
    : [{ type: "text", text: note }],
});

/** Resolve a prepared, protected change: commit it on a human's yes, discard it otherwise. */
async function confirmProtectedEdit(
  prepared: V3ToolCallResponse,
  context: ProtectedEditContext
): Promise<V3ToolCallResponse> {
  const { rootDir, args, ruleId, files, proposalId, fallbackRoot, resolveOpts, options } = context;
  // One dialog is one approval. A rule that asks for more approvers needs a review, not a dialog.
  const rule = loadPolicy(rootDir);
  const approvers = rule.status === "loaded"
    ? rule.policy.protectedPaths.find((candidate) => `protected-path:${candidate.pattern}` === ruleId)?.minApprovers
    : undefined;
  const outcome: ConfirmationOutcome = approvers !== undefined && approvers > 1
    ? { kind: "unsupported" }
    : await requestHumanConfirmation(options.elicit, { ruleId, files, ...(context.callSites !== undefined ? { callSites: context.callSites } : {}) }, options.elicitTimeoutMs);

  if (outcome.kind === "confirmed") {
    // The commit quotes the rule on the human's behalf; the ledger entry carries the answer.
    return executeToolCallWithEscalation("gf_edit", {
      ...args, mode: "commit", proposalId, policyAck: ruleId, humanConfirmation: outcome.confirmation,
    }, fallbackRoot, resolveOpts);
  }
  if (outcome.kind === "unsupported") {
    const how = approvers !== undefined && approvers > 1
      ? `the rule needs ${approvers} approvers, so it is settled by a pull request review`
      : 'this host cannot show a confirmation dialog, so a human approves the commit itself';
    return withNote(prepared, `\n// [GraphFlow Policy ${ruleId}] Nothing is written yet: ${how}. ` +
      `Commit with mode="commit", proposalId="${proposalId}", policyAck="${ruleId}" once approved.`);
  }

  // Refused: the proposal must not stay committable by the agent on its own.
  discardEditProposal(rootDir, proposalId);
  const { confirmation } = outcome;
  const verb = confirmation.action === "timeout" ? "did not answer in time" : confirmation.action === "cancel" ? "dismissed the dialog" : "declined";
  const structured: Record<string, unknown> = { ...(prepared.structuredContent ?? {}), status: "ABORTED" };
  delete structured.proposalId;
  const recorded = recordDecision(context, `ELICIT ${confirmation.action} ${ruleId} ${files.join(",")}`, confirmation);
  const aborted: V3ToolCallResponse = { ...prepared, structuredContent: structured };
  return withNote(aborted, `\n// [GraphFlow Policy ${ruleId}] The human ${verb}: nothing was written and the proposal was discarded.${recorded ? "" : UNRECORDED}`);
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: number | string;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
  };
}

export interface McpServer {
  handleRequest: (request: JsonRpcRequest) => Promise<JsonRpcResponse | undefined>;
  sdkServer: Server;
}

export interface McpServerOptions {
  /** Overrides `ELICIT_TIMEOUT_MS` for the confirmation dialog. */
  elicitTimeoutMs?: number;
}

export function createMcpServer(options: McpServerOptions = {}): McpServer {
  const tools = getToolDefinitions();

  const sdkServer = new Server(
    {
      name: "graphflow",
      version: PACKAGE_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

  // Cache first file:// workspace root reported by the MCP client via standard `roots/list`
  let cachedMcpRoot: string | undefined;
  let rootsChecked = false;
  const resolveClientRoot = async (args: Record<string, unknown>): Promise<string | undefined> => {
    if (typeof args.rootDir === "string" && args.rootDir.trim().length > 0) return undefined;
    if (cachedMcpRoot) return cachedMcpRoot;
    if (rootsChecked) return undefined;
    rootsChecked = true;
    if (sdkServer.getClientCapabilities()?.roots === undefined) return undefined;
    try {
      const res = await Promise.race([
        sdkServer.listRoots(),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1000)),
      ]);
      const firstUri = res?.roots?.find((r) => typeof r.uri === "string" && r.uri.startsWith("file://"))?.uri;
      if (firstUri) {
        cachedMcpRoot = fileURLToPath(firstUri);
        return cachedMcpRoot;
      }
    } catch {
      // Client does not answer roots/list — fall back silently
    }
    return undefined;
  };

  // A confirmation dialog needs a server-to-client request, which only a real transport can
  // carry, and a client that declared the capability in its initialization handshake.
  const callOptions = (defaultRootDir?: string): ExecuteToolCallOptions => ({
    ...(sdkServer.getClientCapabilities()?.elicitation !== undefined
      ? { elicit: (params: ElicitRequestParams) => sdkServer.elicitInput(params) }
      : {}),
    ...(options.elicitTimeoutMs !== undefined ? { elicitTimeoutMs: options.elicitTimeoutMs } : {}),
    ...(defaultRootDir ? { defaultRootDir } : {}),
  });

  sdkServer.setRequestHandler(ListToolsRequestSchema, () => ({ tools }));
  sdkServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const params = (request.params ?? {}) as Record<string, unknown>;
    const name = typeof params.name === "string" ? params.name : "";
    const args =
      params.arguments && typeof params.arguments === "object"
        ? (params.arguments as Record<string, unknown>)
        : {};
    if (!name) {
      throw new McpError(ErrorCode.InvalidParams, "Missing tool name");
    }
    const defaultRootDir = await resolveClientRoot(args);
    // Newer SDK CallToolRequest handler signatures type the result against the
    // full ServerResult union (tasks et al.); our shape satisfies the wire
    // contract, so assert through it.
    const result = await executeToolCall({ name, arguments: args }, callOptions(defaultRootDir));
    return result as unknown as import("@modelcontextprotocol/sdk/types.js").CallToolResult;
  });

  const handleRequest = async (request: JsonRpcRequest): Promise<JsonRpcResponse | undefined> => {
    const id = request.id ?? null;
    if (request.method === "notifications/initialized" || request.id === undefined) {
      return undefined;
    }
    if (request.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: "graphflow", version: PACKAGE_VERSION },
        },
      };
    }
    if (request.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools },
      };
    }
    if (request.method === "tools/call") {
      const params = (request.params ?? {}) as Record<string, unknown>;
      const name = typeof params.name === "string" ? params.name : "";
      const args =
        params.arguments && typeof params.arguments === "object"
          ? (params.arguments as Record<string, unknown>)
          : {};
      try {
        const res = await executeToolCall({ name, arguments: args });
        return { jsonrpc: "2.0", id, result: res };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          error: {
            code: ErrorCode.InternalError,
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: ErrorCode.MethodNotFound,
        message: `Method not found: ${request.method}`,
      },
    };
  };

  return { handleRequest, sdkServer };
}

async function runStdioServer(): Promise<void> {
  const { sdkServer } = createMcpServer();
  const transport = new StdioServerTransport();
  await sdkServer.connect(transport);
}

if (require.main === module) {
  runStdioServer().catch((err) => {
    console.error("[GraphFlow MCP] Fatal error:", err);
    process.exit(1);
  });
}
