import type { ChatHarness } from "./agent";

export const CHAT_TOOLS: Readonly<Record<ChatHarness, readonly string[]>> = {
  "claude-code": ["read", "grep", "glob", "Skill"],
  opencode: ["read", "grep", "glob"],
};

export interface ChatSession {
  mcpServers: string[];
  plugins: string[];
}

export function chatSession(): ChatSession {
  return { mcpServers: [], plugins: [] };
}
