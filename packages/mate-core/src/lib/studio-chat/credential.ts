import path from "node:path";

import { mateHome } from "../../runtime/runtime-directory";
import { type AgentCredential, type CredentialStatus, CredentialStore } from "../agent-credential";

const STARTUP_NAMES = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
export type ChatAuth = AgentCredential | "login";

export interface ChatCredentials {
  auth(): ChatAuth;
  status(): CredentialStatus;
  set(credential: AgentCredential): Promise<void>;
  clear(): void;
}

export function chatCredentialFile(home: string = mateHome()): string {
  return path.join(home, "studio-chat", "credential.env");
}

function startupCredential(env: NodeJS.ProcessEnv): AgentCredential | null {
  for (const name of STARTUP_NAMES) {
    const value = env[name]?.trim();
    if (value) return { name, value };
  }
  return null;
}

export function createChatCredentials(
  options: { file?: string; env?: NodeJS.ProcessEnv } = {},
): ChatCredentials {
  const startup = startupCredential(options.env ?? process.env);
  const store = new CredentialStore(options.file ?? chatCredentialFile(), startup);
  return {
    auth: () => store.current() ?? "login",
    status() {
      const status = store.status();
      return status.source === null ? { ...status, source: "login" } : status;
    },
    set: (credential) => store.set(credential),
    clear: () => store.clear(),
  };
}
