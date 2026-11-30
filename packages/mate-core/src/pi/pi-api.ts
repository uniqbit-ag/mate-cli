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
  ui: { notify(message: string, level?: "info" | "warning" | "error"): void };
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
    handler: (event: { reason?: string }) => void | Promise<void>,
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
}
