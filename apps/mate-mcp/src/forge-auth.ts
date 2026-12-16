import os from "node:os";

import { gitEnvironment, withGitConfig, withoutAskPass } from "@uniqbit/mate-core/mcp-host";
import type { ForgeKind, McpConfig, McpForgeConfig } from "./config";

const TOKEN_USER: Record<ForgeKind, string> = {
  github: "x-access-token",
  gitlab: "oauth2",
};

export function basicCredentials(kind: ForgeKind, token: string): string {
  return Buffer.from(`${TOKEN_USER[kind]}:${token}`, "utf8").toString("base64");
}

export function referencedForges(config: McpConfig): McpForgeConfig[] {
  const named = new Set<string>();
  for (const companion of config.companions) {
    if ("forge" in companion) named.add(companion.forge);
  }
  for (const entry of config.working) {
    if (entry.forge) named.add(entry.forge);
  }
  return config.forges.filter((forge) => named.has(forge.id));
}

const DROPPED_VARIABLE =
  /^(?:GIT_TRACE.*|GIT_CURL_VERBOSE|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_SSL_NO_VERIFY)$/;

export function forgeGitEnv(
  forge: McpForgeConfig,
  token: string,
  baseEnv: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const env = Object.fromEntries(
    Object.entries(gitEnvironment(baseEnv)).filter(([name]) => !DROPPED_VARIABLE.test(name)),
  );
  const scope = `http.${forge.url}/`;
  return withGitConfig(
    withoutAskPass({
      ...env,
      GIT_TERMINAL_PROMPT: "0",
      GCM_INTERACTIVE: "never",
      // A user's url.<base>.insteadOf or credential helper must not redirect or answer for the forge.
      GIT_CONFIG_GLOBAL: os.devNull,
      GIT_CONFIG_NOSYSTEM: "1",
      // Failures are told apart by Git's English messages.
      LC_ALL: "C",
    }),
    {
      [`${scope}.extraHeader`]: `Authorization: Basic ${basicCredentials(forge.kind, token)}`,
      "credential.helper": "",
      "http.followRedirects": "false",
      // A stalled connection aborts instead of holding the clone lock forever.
      "http.lowSpeedLimit": "1",
      "http.lowSpeedTime": "60",
      ...(forge.caFile ? { [`${scope}.sslCAInfo`]: forge.caFile } : {}),
      "protocol.ssh.allow": "never",
      "protocol.git.allow": "never",
      "protocol.ext.allow": "never",
    },
  );
}
