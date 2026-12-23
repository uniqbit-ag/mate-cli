/**
 * Core runtime a host application without a terminal builds on: one catalog of a companion's
 * workspace workflows and Delivery Paths, their work items, a check for writes inside the
 * companion, the secret check and the Claude connection.
 *
 * Not a stable API. Its user pins mate-core exactly. Nothing here imports a terminal or React
 * package, and nothing here runs a command from a workflow file or gives its text.
 */
export {
  checkWorkflowText,
  loadWorkflowCatalog,
  type WorkflowCatalog,
  type WorkflowTextVerdict,
} from "./lib/workspace/catalog";
export type { WorkflowEntry, WorkflowLayout, WorkflowMode } from "./lib/workspace/entry";
export { WORKSPACE_STARTERS, type WorkspaceStarterId } from "./lib/workspace/starters";
export {
  createWorkItem,
  openWorkItems,
  type CreatedWorkItem,
  type FindWorkItemOptions,
  type WorkItemProgress,
  type WorkItems,
  type WorkspaceWorkItem,
} from "./lib/workspace/work-items";
export type { WorkProblem } from "./lib/workflow/work";
export { builtinWorkflowText } from "./runtime/workflow/declaration";
export {
  WORKFLOWS_DIR,
  type InvalidWorkflowFile,
  type WorkflowProblem,
  type WorkflowReview,
  type WorkflowStage,
} from "./runtime/workflow/workflow";
export {
  evaluateCompanionWrite,
  resolveWritePolicy,
  type CompanionWriteVerdict,
  type WritePolicy,
} from "./lib/workspace/write-check";
export { companionHasOpenSpec } from "./runtime/policy";
export { secretRefusal, type SecretRefusal, type SecretToolCall } from "./runtime/secret-guard";
export type { ChatAgent } from "./lib/studio-chat/agent";
export {
  createHarnessChatAgent,
  type HarnessChatAgentOptions,
} from "./lib/studio-chat/harness-chat-agent";
export {
  ClaudeExecutableError,
  resolveClaudeExecutable,
  type ClaudeExecutable,
} from "./lib/studio-chat/claude-executable";
