/**
 * `@uniqbit/mate-core/workspace` — Headless domain entry point for non-TUI and programmatic
 * clients. Imports zero terminal/UI packages (`ink`, `@xterm/*`, `@wterm/*`, `@opentui/*`,
 * `react`).
 */

// ── Multi-Workflow & Workspace Artifact Packs ─────────────────────────────────
export {
  BUILTIN_ARTIFACT_TYPE,
  BUILTIN_STAGES,
  BUILTIN_WORKSPACE_ARTIFACTS,
  WORKFLOW_FILE,
  WORKFLOW_VERSION,
  WORKFLOWS_DIR,
  builtinWorkspaceArtifact,
  nextStage,
  reviewableArtifacts,
  reviewedArtifacts,
  submitType,
  workflowArtifactName,
  workflowId,
  workflowItemLabel,
  workflowLabel,
  workflowMode,
  type BuiltinStageId,
  type BuiltinWorkspaceArtifact,
  type BuiltinWorkspaceArtifactId,
  type DeclaredArtifactType,
  type Milestone,
  type NextStage,
  type Workflow,
  type WorkflowCatalog,
  type WorkflowHook,
  type WorkflowMode,
  type WorkflowProblem,
  type WorkflowReview,
  type WorkflowReviewStage,
  type WorkflowSkillStage,
  type WorkflowSource,
  type WorkflowStage,
  type WorkflowStep,
  type WorkflowVerdict,
} from "./runtime/workflow/workflow";
export {
  BUILTIN_WORKFLOW_FILE,
  builtinWorkflow,
  builtinWorkspaceWorkflowTemplate,
  loadWorkflow,
  loadWorkflows,
  parseWorkflow,
  readWorkflow,
  readWorkflows,
  type BuiltinWorkspaceTemplateId,
  type LoadWorkflowsOptions,
  type ParseOptions,
} from "./runtime/workflow/declaration";
export {
  OPENSPEC_CHANGE_FOLDERS,
  changeFolderNames,
  changeFolders,
  declaredChangeFolders,
  isChangeFolderName,
  type ChangeFolders,
} from "./runtime/workflow/change-folders";
export {
  createWorkItem,
  findChangeInLinkedCompanions,
  openWork,
  type CreateWorkItemResult,
  type Work,
  type WorkInput,
  type WorkInputOptions,
  type WorkItem,
  type WorkOptions,
} from "./lib/workflow/work";
export {
  builtinWorkspaceArtifactTypes,
  describeWorkflowProblems,
  loadSubmitWorkflow,
  submitArtifactType,
  submitsOpenSpec,
  workflowArtifactType,
} from "./lib/delivery/staging/registry";
export { workspaceArtifactType } from "./lib/delivery/staging/workspace-type";
export type { ArtifactType, ReviewFile } from "./lib/delivery/staging/artifact-type";

// ── Companion Policy, Sources, Write Policy & Secret Guardrails ──────────────
export {
  companionFrameworkConfigPath,
  companionHasOpenSpec,
  emptyCompanionPolicy,
  isCapabilityEnabled,
  policyDocument,
  readCompanionPolicy,
  resolveCompanionSources,
  resolveSecretPolicy,
  resolveWritePolicy,
  type CompanionPolicy,
} from "./runtime/policy";
export {
  DEFAULT_BINARY_EXPORTS_DIR,
  DEFAULT_BINARY_EXTENSIONS,
  DEFAULT_TEXT_EXTENSIONS,
  defaultWritePolicy,
  evaluateCompanionWrite,
  isAllowedByWritePolicy,
  parseCompanionSources,
  parseWritePolicy,
  type CompanionSourceConfig,
  type CompanionWritePolicy,
  type CompanionWriteVerdict,
  type SourceAccess,
  type SourceKind,
  type SourceSensitivity,
  type WritePolicy,
} from "./runtime/write-policy";
export {
  DEFAULT_SECRET_ALLOW_PATTERNS,
  DEFAULT_SECRET_DENY_PATTERNS,
  defaultSecretPolicy,
  isSecretFile,
  parseSecretsConfig,
  secretRule,
  secretRules,
  type SecretPolicy,
  type SecretRule,
  type SecretRules,
} from "./runtime/secret-patterns";
export { secretRefusal, type SecretToolCall } from "./runtime/secret-guard";
export {
  ARTIFACT_REFUSAL_HEADLINE,
  artifactRefusal,
  resolveArtifactTarget,
  type ArtifactRefusalInput,
} from "./runtime/artifact-refusal";

// ── Companion Git & Sync ──────────────────────────────────────────────────────
export {
  companionForkState,
  companionGit,
  describeGitFailure,
  gitEnvironment,
  isAuthenticationFailure,
  isTransientRemoteFailure,
  type CompanionForkState,
  type CompanionGit,
  type CompanionGitOptions,
  type GitResult,
  type NetworkGitResult,
  type UpstreamTarget,
} from "./runtime/companion-git";
export {
  cachedCompanionForkState,
  companionForkRefusal,
  syncCompanionUnattended,
  type UnattendedSyncOptions,
  type UnattendedSyncOutcome,
  type UnattendedSyncStatus,
} from "./runtime/companion-sync";

// ── Skills, MCP Registry & Claude Subscription Chat Harness ──────────────────
export {
  companionAgentsText,
  companionSkills,
  type CompanionSkill,
} from "./lib/studio-chat/companion-context";
export {
  CHAT_CREDENTIAL_REJECTED,
  CHAT_EFFORTS,
  CHAT_HARNESSES,
  CHAT_HARNESS_NAMES,
  CHAT_HISTORY_BUDGET,
  CHAT_MODELS,
  CHAT_NO_CREDENTIAL,
  CHAT_NO_LOGIN,
  chatModel,
  isCredentialFailure,
  messageText,
  renderPrompt,
  type ChatAgent,
  type ChatEffort,
  type ChatHarness,
  type ChatModel,
  type ChatModelChoice,
  type ChatTurnRequest,
} from "./lib/studio-chat/agent";
export {
  CHAT_INSTRUCTIONS,
  chatFailure,
  createHarnessChatAgent,
  type HarnessChatAgentOptions,
} from "./lib/studio-chat/harness-chat-agent";
export {
  ClaudeExecutableError,
  resolveClaudeExecutable,
  type ClaudeExecutable,
} from "./lib/studio-chat/claude-executable";
export {
  readMcpManager,
  writeMcpManager,
  McpManagerConflictError,
  type McpManagerPatch,
  type McpManagerSnapshot,
} from "./lib/mcp-manager/store";
export {
  missingMcpVariables,
  resolveMcpServers,
  serverVariables,
  type MissingMcpVariable,
} from "./lib/mcp-manager/resolve";
export type {
  McpManagerConfig,
  McpManagerRemoteServer,
  McpManagerServer,
  McpManagerStdioServer,
  ResolvedMcpServer,
} from "./lib/mcp-manager/types";
