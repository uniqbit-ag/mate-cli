import path from "node:path";

import { mateHome } from "../../runtime/runtime-directory";
import {
  type AgentCredential,
  AgentCredentialError,
  type CredentialStatus,
  CredentialStore,
} from "../agent-credential";
import { CHAT_NO_CREDENTIAL } from "./agent";

const STARTUP_NAMES = ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"] as const;
/**
 * The appliance takes an Anthropic API key only: Anthropic's terms keep subscription credentials
 * out of a hosted agent product.
 */
const APPLIANCE_NAMES = ["ANTHROPIC_API_KEY"] as const;

export const NO_CHAT_CREDENTIAL = `${CHAT_NO_CREDENTIAL}. Set one under Credential in the session panel, or supply ANTHROPIC_API_KEY through credentials:.`;

export type ChatAuth = AgentCredential | "login" | null;

export interface ChatCredentials {
  auth(): ChatAuth;
  status(): CredentialStatus;
  set(credential: AgentCredential): Promise<void>;
  clear(): void;
}

export function chatCredentialFile(home: string = mateHome()): string {
  return path.join(home, "studio-chat", "credential.env");
}

function startupCredential(
  env: NodeJS.ProcessEnv,
  names: readonly AgentCredential["name"][],
): AgentCredential | null {
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return { name, value };
  }
  return null;
}

export function createChatCredentials(
  options: {
    appliance?: boolean;
    file?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): ChatCredentials {
  const appliance = options.appliance === true;
  const startup = startupCredential(
    options.env ?? process.env,
    appliance ? APPLIANCE_NAMES : STARTUP_NAMES,
  );
  const store = new CredentialStore(options.file ?? chatCredentialFile(), startup);
  const studio = store.studio();
  if (appliance && studio && studio.name !== "ANTHROPIC_API_KEY") store.clear();
  return {
    auth() {
      return store.current() ?? (appliance ? null : "login");
    },
    status() {
      const status = store.status();
      if (status.source === null && !appliance) return { ...status, source: "login" };
      return status;
    },
    async set(credential) {
      if (appliance && credential.name !== "ANTHROPIC_API_KEY") {
        throw new AgentCredentialError(
          "the appliance takes an Anthropic API key only; nothing was stored",
        );
      }
      await store.set(credential);
    },
    clear: () => store.clear(),
  };
}
