import { ignoreProgramsInCurrentFolder } from "@uniqbit/mate-core/mcp-host";

import { defaultMcpConfigPath, loadMcpConfig } from "./config";
import { describeProblem, readCredentials } from "./credentials";
import { runDoctor } from "./doctor";
import { bindFailure, serveHttp, type McpHttpOptions } from "./http";
import type { Redactor } from "./redact";
import { startForgeRefresh } from "./forge-source";
import { serveStdio } from "./server";
import { resolveMcpSources, type McpSources, type ResolveOptions } from "./sources";

export const USAGE = [
  "Usage:",
  "  mate-mcp serve [--config <path>]            a read-only MCP server over stdio or HTTP",
  "  mate-mcp doctor [--config <path>] [--json]  credential problems that stop serve",
  "Default config: ~/.mate/mcp.yaml",
].join("\n");

export interface McpCommandDeps {
  serve?: (sources: McpSources, redact: Redactor) => Promise<void>;
  /** Serves the `http` transport; `serveHttp` by default. */
  serveHttp?: (sources: McpSources, options: McpHttpOptions) => Promise<void>;
  /** Environment the token variables are read from; the process environment by default. */
  env?: Record<string, string | undefined>;
  /** Folder of the forge clone cache; `~/.mate/cache/mcp-serve` by default. */
  cacheRoot?: string;
}

type ServeArgs = { configPath: string } | { error: string };

export function parseServeArgs(args: readonly string[], flags: readonly string[] = []): ServeArgs {
  let configPath: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (flags.includes(arg)) continue;
    if (arg === "--config") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) return { error: "--config needs a path" };
      configPath = value;
      index++;
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length);
      if (!configPath) return { error: "--config needs a path" };
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  return { configPath: configPath ?? defaultMcpConfigPath() };
}

function refuse(message: string, redact: Redactor = (text) => text): void {
  process.stderr.write(redact(`mate-mcp serve: ${message}\n`));
  process.exitCode = 1;
}

const isHelp = (arg?: string) => arg === "--help" || arg === "-h";

export async function runMcpCommand(args: string[], deps: McpCommandDeps = {}): Promise<void> {
  ignoreProgramsInCurrentFolder();
  const [subcommand, ...rest] = args;
  if (isHelp(subcommand) || subcommand === "help" || rest.some(isHelp)) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (subcommand === "doctor") {
    const parsed = parseServeArgs(rest, ["--json"]);
    if ("error" in parsed) {
      process.stderr.write(`mate-mcp doctor: ${parsed.error}\n${USAGE}\n`);
      process.exitCode = 1;
      return;
    }
    await runDoctor(parsed.configPath, {
      json: rest.includes("--json"),
      env: deps.env ?? process.env,
    });
    return;
  }
  if (subcommand !== "serve") {
    process.stderr.write(`${subcommand ? `Unknown subcommand: ${subcommand}\n` : ""}${USAGE}\n`);
    process.exitCode = 1;
    return;
  }

  const parsed = parseServeArgs(rest);
  if ("error" in parsed) {
    refuse(`${parsed.error}\n${USAGE}`);
    return;
  }

  const loaded = await loadMcpConfig(parsed.configPath);
  if (!loaded.ok) {
    refuse(loaded.error);
    return;
  }

  const credentials = await readCredentials(loaded.config, deps.env ?? process.env);
  if (credentials.status === "refused") {
    refuse(`${parsed.configPath}: ${credentials.problems.map(describeProblem).join("; ")}`);
    return;
  }
  const { clients, redact } = credentials;
  const options: ResolveOptions = {
    forgeTokens: credentials.forgeTokens,
    redact,
    ...(deps.cacheRoot ? { cacheRoot: deps.cacheRoot } : {}),
  };
  let sources;
  try {
    sources = await resolveMcpSources(loaded.config, options);
  } catch (error) {
    refuse(
      `${parsed.configPath}: ${error instanceof Error ? error.message : String(error)}`,
      redact,
    );
    return;
  }
  if (!sources.ok) {
    refuse(`${parsed.configPath}: ${sources.error}`, redact);
    return;
  }

  const warn = (line: string) => process.stderr.write(redact(`mate-mcp serve: ${line}\n`));
  for (const warning of sources.warnings) warn(warning);
  const served: McpSources = { companions: sources.companions, repositories: sources.repositories };
  const stopRefresh = startForgeRefresh(sources.forgeSources, warn);
  const server = loaded.config.server;
  try {
    if (server.transport === "http") {
      try {
        await (deps.serveHttp ?? serveHttp)(served, { server, clients, redact });
      } catch (error) {
        refuse(bindFailure(server, error), redact);
      }
      return;
    }
    await (deps.serve ?? serveStdio)(served, redact);
  } finally {
    stopRefresh();
  }
}
