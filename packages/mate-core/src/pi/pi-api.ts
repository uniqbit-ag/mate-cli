/**
 * The slice of pi's extension API this extension uses, spelled structurally so
 * mate-core carries no dependency on pi's packages. Written against pi 1.4.
 */
export interface PiContextFile {
  path: string;
  content: string;
}

export interface PiSystemPromptOptions {
  /** Custom XML-wrapped prompt sections, keyed by tag name. */
  sections: Record<string, string>;
  contextFiles: PiContextFile[];
  cwd: string;
}

export interface PiEventContext {
  cwd: string;
  hasUI?: boolean;
  /** `tui` is the only mode with a footer; print, rpc, json and sub-agent sessions are the others. */
  mode?: string;
  ui: {
    notify(message: string, level?: "info" | "warning" | "error"): void;
    /** Sets the footer entry for `key`; `undefined` clears it. */
    setStatus(key: string, text: string | undefined): void;
  };
}

/** The context of the events the turn hook listens to; `getSessionId` names the session's state file. */
export interface PiHookContext extends PiEventContext {
  sessionManager: { getSessionId(): string };
}

export interface PiInputEvent {
  text: string;
  /** `extension` is a message an extension sent, such as the hook's own send-back. */
  source: "interactive" | "rpc" | "extension";
  /** Set when the message is queued into a run that is still streaming, not a new prompt. */
  streamingBehavior?: "steer" | "followUp";
}

export interface PiToolResultEvent {
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
}

/** A message of the model's context as the settle boundary previews it; text parts are all the hook reads. */
export interface PiLlmMessage {
  role: string;
  content?: unknown;
}

/** An entry a boundary handler appends to the session. */
export interface PiBoundaryEntry {
  type: string;
  [field: string]: unknown;
}

export interface PiBeforeSettleEvent {
  outcome: "completed" | "aborted" | "error";
  entries: PiBoundaryEntry[];
  context: { llmMessages: PiLlmMessage[] };
}

export interface PiBoundaryResult {
  entries?: PiBoundaryEntry[];
  continue?: boolean;
}

export interface PiToolCallEvent {
  toolName: string;
  toolCallId?: string;
  input: unknown;
}

export interface PiBeforeAgentStartEvent {
  systemPromptOptions: PiSystemPromptOptions;
}

export interface PiResourcesDiscoverResult {
  skillPaths?: string[];
}

export interface PiToolCallResult {
  block: true;
  reason?: string;
}

export interface ExtensionAPI {
  on(
    event: "session_start",
    handler: (event: { reason?: string }, ctx: PiEventContext) => void | Promise<void>,
  ): void;
  on(
    event: "session_shutdown",
    handler: (event: { reason?: string }, ctx: PiEventContext) => void | Promise<void>,
  ): void;
  on(
    event: "resources_discover",
    handler: (
      event: { cwd: string; reason?: string },
      ctx: PiEventContext,
    ) => PiResourcesDiscoverResult | void | Promise<PiResourcesDiscoverResult | void>,
  ): void;
  on(
    event: "before_agent_start",
    handler: (event: PiBeforeAgentStartEvent, ctx: PiEventContext) => void | Promise<void>,
  ): void;
  on(
    event: "tool_call",
    handler: (
      event: PiToolCallEvent,
      ctx: PiEventContext,
    ) => PiToolCallResult | void | Promise<PiToolCallResult | void>,
  ): void;
  on(
    event: "input",
    handler: (event: PiInputEvent, ctx: PiHookContext) => void | Promise<void>,
  ): void;
  on(
    event: "tool_result",
    handler: (event: PiToolResultEvent, ctx: PiHookContext) => void | Promise<void>,
  ): void;
  on(
    event: "agent_before_settle",
    handler: (
      event: PiBeforeSettleEvent,
      ctx: PiHookContext,
    ) => PiBoundaryResult | void | Promise<PiBoundaryResult | void>,
  ): void;
  /** The session's event bus, shared by every extension loaded in that session. */
  events: {
    emit(channel: string, data: unknown): void;
    on(channel: string, handler: (data: unknown) => void | Promise<void>): () => void;
  };
}
