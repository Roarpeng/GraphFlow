/**
 * GraphFlow 3.7.0 — Pure Token-First Surgical Engine Public Entrypoint (`src/index.ts`)
 */

export {
  SUPPORTED_SOURCE_EXTS,
  analyzeSourceFile,
  extractStructFields,
  inferReceiverTypeIndex,
  inferReceiverTypes,
  isSubclassOf,
  parseCCpp,
  parseCSharp,
  parseClassParents,
  parseGo,
  parsePython,
  parseRust,
  parseWithStructuralScanner,
  resolveReceiverType,
  resolveRelativeImportPath,
  sourceLanguageFamily,
  splitQualifiedSymbolName,
  type AstBackend,
  type AstCallSite,
  type AstEngine,
  type AstImport,
  type AstSymbol,
  type FileAstAnalysis,
  type ReceiverTypeAssignment,
  type ReceiverTypeIndex,
  type SourceLanguageFamily,
  type SymbolKind,
} from "./ast-engine.js";

export {
  analyzeWithTreeSitter,
  isTreeSitterAvailable,
  parseTreeSitterFile,
  treeSitterFamilyForPath,
  type TreeSitterFamily,
} from "./tree-sitter-engine.js";

export {
  CHINESE_TYPO_NORMALIZATION,
  CJK_ENGINEERING_GLOSSARY,
  CJK_SYNONYM_CLUSTERS,
  discoverCandidateWorkspaces,
  executeSurgicalRead,
  findMatchingSymbolsInAst,
  findNearestProjectRoot,
  isExplicitRootDirValid,
  isFuzzyTokenMatch,
  normalizeWorkspaceRelPath,
  readActiveWorkspaceLease,
  recordActiveWorkspace,
  resetSessionStickyWorkspaceRoot,
  resolveSafeWorkspaceRoot,
  resolveSmartWorkspaceRoot,
  setSessionStickyWorkspaceRoot,
  normalizeChineseTypos,
  toPinyin,
  foldFileSkeleton,
  segmentChinese,
  stemEnglishWord,
  tokenizeBilingualQuery,
  tokenizeEnglish,
  tokenizeQuery,
  type BilingualQueryPlan,
  formatNumberedLines,
  getWorkspaceAstIndex,
  type ReadOptions,
  type ResolvedWorkspaceRoot,
  type SliceResult,
  type SmartWorkspaceResolveOptions,
  type WorkspaceRootResolutionSource,
} from "./slicer.js";

export {
  expandUncoveredChinese,
  filterEcdictTranslations,
  getZhRecallBundle,
  isGlossaryCovered,
  mineZhIdentifierMap,
  registerZhEnModel,
  resetZhRecallCache,
  type ZhEnModelTranslator,
  type ZhRecallBundle,
} from "./zh-recall.js";

export {
  computeBlastRadius,
  createWorkspaceTypeHierarchy,
  formatBlastRadiusText,
  type CallSiteSnippet,
  type ImporterSite,
  type SymbolBlastRadius,
  type WorkspaceTypeHierarchy,
} from "./blast-radius.js";

export {
  executeSurgicalEdit,
  type SingleEditSpec,
  type StaticGuardDiagnostic,
  type SurgicalEditInput,
  type SurgicalEditResult,
} from "./surgical-edit.js";

export {
  commitEditTransaction,
  listCommittedTransactions,
  prepareEditTransaction,
  recoverEditTransactions,
  rollbackEditTransaction,
  undoableTransactions,
  type CommittedTransaction,
  type ProposedWrite,
  type TransactionOutcome,
} from "./edit-transaction.js";

export {
  appendToolEvidence,
  canonicalJson,
  ledgerEntryHash,
  verifyEvidenceLedger,
  LEDGER_FILE_NAME,
  type LedgerEntry,
  type LedgerVerification,
  type ToolEvidence,
  type ToolEvidenceInput,
} from "./evidence-ledger.js";

export {
  DEFAULT_POLICY,
  enforcedKind,
  evaluatePolicy,
  loadPolicy,
  parsePolicyText,
  policyDigest,
  POLICY_FILE_NAME,
  type InvariantKind,
  type InvariantRule,
  type PolicyDecision,
  type PolicyFile,
  type PolicyLoadState,
} from "./policy-engine.js";
export {
  evaluateCommandGate,
  evaluateEditGate,
  evaluateMacroGate,
  evaluateNativeToolGate,
  governanceOf,
  type GateVerdict,
} from "./policy-gate.js";
export { GATE_COMMANDS, runGateCli } from "./gate-cli.js";
export {
  formatPrCard,
  formatPrSummary,
  parseArity,
  readAttestation,
  verifyPullRequest,
  type PrFinding,
  type PrInvariants,
  type PrVerificationReport,
  type VerifyPrOptions,
} from "./pr-verifier.js";
export { describeInvariant, GATE_RULES, toSarif, type GateRule, type GateRuleKind } from "./sarif-exporter.js";
export {
  auditRepository,
  formatAuditHtml,
  formatAuditMarkdown,
  mineRuleCandidates,
  type AuditBlindSpot,
  type AuditOptions,
  type AuditSymbolRisk,
  type RepoAudit,
  type RuleCandidate,
  type RuleMiningOptions,
} from "./audit-repo.js";
// Architecture invariants (M6): the rule engine behind `policy.invariants`.
export {
  checkProposedWrites,
  evaluateInvariants,
  evaluateWorkspaceInvariants,
  hasApplicableRule,
  paramNames,
  type InvariantCheck,
  type InvariantEvaluateOptions,
  type InvariantTarget,
  type InvariantViolation,
  type WorkspaceInvariantResult,
} from "./invariants.js";
/**
 * The public gate extension point (M6). Registered in code only; nothing in a policy file
 * can name an extension. @experimental until external feedback settles the interface.
 */
export {
  extensionRuleId,
  registerGateExtension,
  registeredGateExtensions,
  type GateExtensionContext,
  type GateExtensionFinding,
  type GraphFlowGateExtension,
} from "./gate-extension.js";
export { createReadReceipt, continueReadReceipt } from "./read-receipt.js";
export { changedContentHash, failureFingerprint } from "./test-evidence.js";
export { escalateReadReferences } from "./lsp-escalation.js";

export {
  buildAffectedTestCommand,
  dehydrateCommandOutput,
  execAndDehydrate,
  recallArchivedOutput,
  resolveAffectedTests,
  stripAnsi,
  type DehydratedExecResult,
} from "./dehydrator.js";

export {
  evaluatePostEditHabits,
  executeMacro,
  extractCommandTemplate,
  findMatchingMacroHint,
  loadMacroStore,
  loadMacros,
  loadTrajectoryEvents,
  loadUserHabits,
  mineAndCompileMacros,
  recordEditPatternAndMine,
  recordTrajectoryAndMine,
  registerCustomMacro,
  saveMacros,
  setMacroTrust,
  verifyMacroRecipe,
  runVerifiedRecipe,
  syncGitCoChangeHabits,
  type CoEditHabit,
  type CompiledMacro,
  type DirectoryVerifyHabit,
  type MacroKind,
  type TrajectoryActionKind,
  type TrajectoryEvent,
  type UserHabitProfile,
} from "./macro-engine.js";

export {
  V3_TOOL_DEFINITIONS,
  executeV3ToolCall,
  type V3ToolCallResponse,
  type V3ToolDefinition,
} from "./mcp-tools.js";

export {
  PACKAGE_VERSION,
  createMcpServer,
  executeToolCall,
  getToolDefinitions,
  getV3ToolDefinitions,
  resolvePackageVersion,
  type GraphFlowToolCapability,
  type GraphFlowToolRisk,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpServer,
  type ToolAnnotations,
  type ToolCall,
  type ToolCallResponse,
  type ToolDefinition,
  type ToolGovernanceMeta,
} from "./mcp-server.js";

export {
  interceptPostToolUse,
  interceptPreToolUse,
  interceptUserPromptSubmit,
  type HostPromptPayload,
  type HostToolUsePayload,
  type PostToolInterceptResult,
  type PreToolInterceptOptions,
  type PreToolInterceptResult,
  type PromptReflexResult,
} from "./host-interceptor.js";

export {
  computeTemporalCouplingFromCommits,
  getRecentFileGitDiff,
  mineGitCoChangeHistory,
  parseGitLogCommitFiles,
  type GitCoChangePair,
  type GitHotspot,
  type GitMineOptions,
  type GitMiningResult,
} from "./git-miner.js";

export {
  checkAndRecordSessionRead,
  computeContentSha256,
  loadSessionGuardState,
  markSessionFilesEdited,
  recordTestAndCheckCircuitBreaker,
  saveSessionGuardState,
  type SessionGuardState,
  type SessionReadRecord,
} from "./circuit-breaker.js";

export {
  CURSOR_RULE_MDC_CONTENT,
  GRAPHFLOW_BLOCK_BEGIN,
  GRAPHFLOW_BLOCK_END,
  GRAPHFLOW_DSH_BEGIN,
  GRAPHFLOW_DSH_END,
  MANAGED_INSTRUCTION_BLOCK,
  getSkillMdContent,
  buildAgentProfiles,
  detectInstalledAgents,
  getAgentRegistrationStatus,
  installAllAgents,
  pruneLegacyRegistrations,
  removeHostHook,
  uninstallAllAgents,
  type AgentInstallItemResult,
  type AgentMcpTarget,
  type AgentProfile,
  type AgentRegistrationPaths,
  type AgentRegistrationStatus,
  type HookKind,
  type InstallAllAgentsOptions,
  type InstallAllAgentsReport,
  type McpConfigFormat,
  type McpServersKey,
  type UninstallAllAgentsOptions,
} from "./agent-installer.js";

export {
  createTsSemanticProvider,
  disposeAllTsSemanticProviders,
  disposeTsSemanticProvider,
  getTsSemanticProvider,
  getTypeScriptVersion,
  isTypeScriptAvailable,
  type TsCallTargetResolution,
  type TsSemanticLocation,
  type TsSemanticProvider,
  type TsSemanticProviderOptions,
} from "./ts-semantic.js";

export {
  LSP_COMMAND_PRESETS,
  createLspBridge,
  findAvailableLspPreset,
  getLspCommandPresets,
  isCommandAvailable,
  type LspBridge,
  type LspBridgeOptions,
  type LspCommandPreset,
  type LspHover,
  type LspLocation,
  type LspPosition,
  type LspRange,
} from "./lsp-bridge.js";

export {
  SEMANTIC_CONFIDENCE_MIN,
  clearSemanticIndexCache,
  getSemanticIndex,
  semanticBaseType,
  stripJsonComments,
  type SemanticImportEdge,
  type SemanticIndex,
  type SemanticIndexStats,
  type SemanticModuleNode,
  type SemanticResolutionReason,
  type SemanticResolvedCall,
  type SemanticSymbolDecl,
  type SemanticWorkspaceSource,
} from "./semantic-index.js";

export {
  TASK_NEAR_MATCH_THRESHOLD,
  TASK_LOG_REL_PATH,
  TASK_PROMOTION_USES,
  TASK_SCRIPT_DIR,
  TASK_STORE_VERSION,
  appendInstructionLogEntry,
  autoLogExecutedCommand,
  bestTaskSimilarity,
  compileTask,
  findTask,
  formatHarvestReport,
  formatTaskDetails,
  formatTaskSummary,
  harvestInstructionLog,
  harvestTaskInstruction,
  instructionLogFilePath,
  jaccardSimilarity,
  listTasks,
  loadTasks,
  normalizeInstructionKey,
  normalizeTaskSteps,
  recordTaskUse,
  runTask,
  taskScriptFilePath,
  taskStoreFilePath,
  tokenizeInstruction,
  type AppendInstructionLogOptions,
  type FindTaskOptions,
  type HarvestInstructionLogOptions,
  type HarvestReport,
  type HarvestTaskResult,
  type InstructionLogEntry,
  type RecordTaskOptions,
  type ReflectedTask,
  type RunTaskResult,
  type TaskMatch,
  type TaskStep,
  type TaskStepCommand,
  type TaskStoreFile,
} from "./task-reflector.js";

export {
  SUPPORTED_DOC_EXTS,
  buildDocCodeLinks,
  buildKnowledgeGraphData,
  describeOmittedEdges,
  docCodeLinkId,
  extractDocxText,
  extractPdfText,
  findLinkedDocsForSymbol,
  generateCrossAgentBrief,
  generateKnowledgeGraphHtml,
  loadCrossAgentBriefState,
  loadDocLinkFeedback,
  parseProjectDocument,
  recordCrossAgentActivity,
  recordDocLinkFeedback,
  scanWorkspaceDocuments,
  type CrossAgentActivityEntry,
  type CrossAgentBriefState,
  type DocCodeLink,
  type DocLinkFeedback,
  type DocSection,
  type KnowledgeGraphData,
  type KnowledgeGraphEdge,
  type KnowledgeGraphEdgeKind,
  type KnowledgeGraphNode,
  type OmittedKnowledgeGraphEdges,
} from "./doc-graph.js";
