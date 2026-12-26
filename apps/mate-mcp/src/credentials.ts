import { MIN_TOKEN_LENGTH, tokensEqual } from "@uniqbit/mate-core/mcp-host";
import type { McpClient } from "./clients";
import { isFile, type McpConfig } from "./config";
import { basicCredentials, referencedForges } from "./forge-auth";
import { createRedactor, type Redactor } from "./redact";

export type ForgeProblem =
  | { forge: string; problem: "unset" | "whitespace"; variable: string }
  | { forge: string; problem: "caFile-missing"; caFile: string };

export type ClientProblem =
  | { client: string; variable: string; problem: "unset" | "too-short" | "whitespace" }
  | { client: string; variable: string; problem: "duplicate"; sameAs: string };

export type CredentialProblem = ForgeProblem | ClientProblem;

export type Credentials =
  | {
      status: "ready";
      forgeTokens: Map<string, string>;
      /** Empty unless `server.transport` is `http`. */
      clients: McpClient[];
      redact: Redactor;
    }
  | { status: "refused"; problems: CredentialProblem[] };

async function forgeProblems(
  config: McpConfig,
  env: Record<string, string | undefined>,
): Promise<ForgeProblem[]> {
  const problems: ForgeProblem[] = [];
  for (const forge of referencedForges(config)) {
    const token = env[forge.tokenEnv];
    if (!token || /\s/.test(token)) {
      problems.push({
        forge: forge.id,
        problem: token ? "whitespace" : "unset",
        variable: forge.tokenEnv,
      });
    }
    if (forge.caFile && !(await isFile(forge.caFile))) {
      problems.push({ forge: forge.id, problem: "caFile-missing", caFile: forge.caFile });
    }
  }
  return problems;
}

function readClients(
  config: McpConfig,
  env: Record<string, string | undefined>,
): { clients: McpClient[]; problems: ClientProblem[] } {
  const clients: McpClient[] = [];
  const problems: ClientProblem[] = [];
  if (config.server.transport !== "http") return { clients, problems };
  for (const client of config.access?.clients ?? []) {
    const at = { client: client.name, variable: client.tokenEnv };
    const token = env[client.tokenEnv];
    if (!token) {
      problems.push({ ...at, problem: "unset" });
      continue;
    }
    if (token.length < MIN_TOKEN_LENGTH) {
      problems.push({ ...at, problem: "too-short" });
      continue;
    }
    if (/\s/.test(token)) {
      problems.push({ ...at, problem: "whitespace" });
      continue;
    }
    const twin = clients.find((entry) => tokensEqual(entry.token, token));
    if (twin) {
      problems.push({ ...at, problem: "duplicate", sameAs: twin.name });
      continue;
    }
    clients.push({
      name: client.name,
      token,
      scope: { companions: client.companions, repositories: client.repositories },
    });
  }
  return { clients, problems };
}

export async function readCredentials(
  config: McpConfig,
  env: Record<string, string | undefined>,
): Promise<Credentials> {
  const read = readClients(config, env);
  const problems: CredentialProblem[] = [...(await forgeProblems(config, env)), ...read.problems];
  if (problems.length > 0) return { status: "refused", problems };

  const forgeTokens = new Map<string, string>();
  const secrets: string[] = [];
  for (const forge of referencedForges(config)) {
    const token = env[forge.tokenEnv]!;
    forgeTokens.set(forge.id, token);
    secrets.push(token, basicCredentials(forge.kind, token));
  }
  return { status: "ready", forgeTokens, clients: read.clients, redact: createRedactor(secrets) };
}

export function describeProblem(problem: CredentialProblem): string {
  if ("forge" in problem) {
    switch (problem.problem) {
      case "unset":
        return `forge ${problem.forge}: environment variable ${problem.variable} is not set`;
      case "whitespace":
        return `forge ${problem.forge}: environment variable ${problem.variable} must not contain whitespace`;
      case "caFile-missing":
        return `forge ${problem.forge}: caFile ${problem.caFile} does not exist`;
    }
  }
  const label = `client ${problem.client}: environment variable ${problem.variable}`;
  switch (problem.problem) {
    case "unset":
      return `${label} is not set`;
    case "too-short":
      return `${label} must hold at least ${MIN_TOKEN_LENGTH} characters`;
    case "whitespace":
      return `${label} must not contain whitespace`;
    case "duplicate":
      return `${label} holds the same token as client ${problem.sameAs}`;
  }
}
