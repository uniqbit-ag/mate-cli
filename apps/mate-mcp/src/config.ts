import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";
import { z } from "zod";

import {
  companionFrameworkConfigPath,
  isLoopbackHostname,
  mateHome,
  normalizeAuthority,
  normalizeOrigin,
} from "@uniqbit/mate-core/mcp-host";

export const DEFAULT_REFRESH_MINUTES = 15;

const COMPANION_ID = /^[a-z0-9][a-z0-9-]*$/;
const REPOSITORY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;
const TOKEN_ENV = /^[A-Z_][A-Z0-9_]*$/;
/** A branch or tag name Git cannot read as an option, a refspec or a revision expression. */
const REF = /^[A-Za-z0-9_][A-Za-z0-9._/-]*$/;
const GRAPH_FOLDER = /^[A-Za-z0-9._-]+$/;

export function isGraphFolder(value: string): boolean {
  return GRAPH_FOLDER.test(value) && value !== "." && value !== "..";
}

function isCanonicalRepository(value: string): boolean {
  return (
    REPOSITORY.test(value) &&
    value
      .split("/")
      .every((part) => part !== "." && part !== ".." && !part.toLowerCase().endsWith(".git"))
  );
}

function forgeUrlProblem(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "must be an https URL";
  }
  if (url.protocol !== "https:") return "must be an https URL";
  if (url.username || url.password) return "must not hold credentials";
  if (url.search || value.includes("?")) return "must not hold a query";
  if (url.hash || value.includes("#")) return "must not hold a fragment";
  return null;
}

function isRelativeArea(value: string): boolean {
  if (value === "" || value.startsWith("/") || value.includes("\\") || /^[a-z]:/i.test(value)) {
    return false;
  }
  return value
    .replace(/\/+$/, "")
    .split("/")
    .every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

const idSchema = z.string().regex(COMPANION_ID, "must match ^[a-z0-9][a-z0-9-]*$");
const repositorySchema = z
  .string()
  .refine(isCanonicalRepository, "must be a canonical org/repository");

const forgeSchema = z
  .object({
    id: idSchema,
    kind: z.enum(["github", "gitlab"], "must be github or gitlab"),
    url: z.string().superRefine((value, ctx) => {
      const problem = forgeUrlProblem(value);
      if (problem) ctx.addIssue({ code: "custom", message: problem });
    }),
    tokenEnv: z.string().regex(TOKEN_ENV, "must match ^[A-Z_][A-Z0-9_]*$"),
    caFile: z.string().min(1).optional(),
    refreshMinutes: z
      .number("must be a whole number of minutes")
      .int("must be a whole number of minutes")
      .min(0, "must be 0 to 1440")
      .max(1440, "must be 0 to 1440")
      .default(DEFAULT_REFRESH_MINUTES),
  })
  .strict();

const companionSchema = z
  .object({
    id: idSchema,
    path: z.string().min(1).optional(),
    forge: idSchema.optional(),
    repository: repositorySchema.optional(),
  })
  .strict();

const workingSchema = z
  .object({
    repository: repositorySchema,
    path: z.string().min(1).optional(),
    forge: idSchema.optional(),
    ref: z
      .string()
      .refine((value) => REF.test(value) && !value.includes(".."), "must be a branch or tag name")
      .optional(),
    areas: z
      .array(
        z.string().refine(isRelativeArea, "must be a repository-relative path without . or .."),
      )
      .min(1)
      .optional(),
    graph: z
      .string()
      .refine(isGraphFolder, "must match ^[A-Za-z0-9._-]+$ and not be . or ..")
      .optional(),
  })
  .strict();

export const DEFAULT_HTTP_HOST = "127.0.0.1";
export const DEFAULT_HTTP_PORT = 7420;
const CLIENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isBindHost(value: string): boolean {
  const bracketed = value.includes(":") && !value.startsWith("[") ? `[${value}]` : value;
  return normalizeAuthority(bracketed) !== null;
}

const stdioServerSchema = z.object({ transport: z.literal("stdio") }).strict();

const httpServerSchema = z
  .object({
    transport: z.literal("http"),
    host: z
      .string()
      .refine(isBindHost, "must be a hostname or IP address")
      .default(DEFAULT_HTTP_HOST),
    port: z
      .number("must be a port number")
      .int("must be a port number")
      .min(0, "must be a port number")
      .max(65535, "must be a port number")
      .default(DEFAULT_HTTP_PORT),
    allowedHosts: z
      .array(
        z.string().refine((value) => normalizeAuthority(value) !== null, "must be host[:port]"),
      )
      .default([]),
    allowedOrigins: z
      .array(
        z
          .string()
          .refine(
            (value) => normalizeOrigin(value) !== null,
            "must be an exact http(s)://host[:port] origin",
          ),
      )
      .default([]),
    behindTlsProxy: z.boolean("must be true or false").default(false),
  })
  .strict();

const serverSchema = z.discriminatedUnion(
  "transport",
  [stdioServerSchema, httpServerSchema],
  "must be stdio or http",
);

const clientSchema = z
  .object({
    name: z.string().regex(CLIENT_NAME, "must match ^[A-Za-z0-9][A-Za-z0-9._-]*$"),
    tokenEnv: z.string().regex(TOKEN_ENV, "must match ^[A-Z_][A-Z0-9_]*$"),
    companions: z.array(idSchema).default([]),
    repositories: z.array(repositorySchema).default([]),
  })
  .strict();

const accessSchema = z.object({ clients: z.array(clientSchema).default([]) }).strict();

const configSchema = z
  .object({
    version: z.literal(1, "must be 1"),
    server: z
      .unknown()
      .transform((value) =>
        value && typeof value === "object" && !("transport" in value)
          ? { ...value, transport: "stdio" }
          : value,
      )
      .pipe(serverSchema)
      .default({ transport: "stdio" }),
    access: accessSchema.optional(),
    forges: z.array(forgeSchema).default([]),
    companions: z.array(companionSchema).min(1, "must name at least one companion"),
    working: z.array(workingSchema).default([]),
  })
  .strict();

export type ForgeKind = "github" | "gitlab";

export interface McpForgeConfig {
  id: string;
  kind: ForgeKind;
  /** The base URL without a trailing `/`; a self-hosted instance keeps its sub-path. */
  url: string;
  tokenEnv: string;
  /** Absolute path of a PEM file, when the entry names one. */
  caFile?: string;
  /** Minutes between fetches while the server runs; 0 fetches only at start. */
  refreshMinutes: number;
}

export type McpCompanionConfig =
  | {
      id: string;
      /** Absolute. */
      path: string;
    }
  | {
      id: string;
      forge: string;
      repository: string;
    };

export interface McpWorkingConfig {
  repository: string;
  /** Absolute, when the entry names one. */
  path?: string;
  forge?: string;
  /** Branch or tag of the clone; the remote's default branch when absent. */
  ref?: string;
  /** Repository-relative, without a trailing `/`. */
  areas?: string[];
  /** The `.graphify/<graph>/` folder of the owning companion holding this repository's graphs. */
  graph?: string;
}

export interface McpHttpServerConfig {
  transport: "http";
  host: string;
  port: number;
  /** Normalized `host[:port]` authorities accepted besides the bound one. */
  allowedHosts: string[];
  /** Normalized origins a request may carry. */
  allowedOrigins: string[];
  /** Allows a non-loopback `host`: a TLS proxy reaches the server there. */
  behindTlsProxy: boolean;
}

export type McpServerConfig = { transport: "stdio" } | McpHttpServerConfig;

export interface McpClientConfig {
  name: string;
  tokenEnv: string;
  companions: string[];
  /** Configured canonical `org/repository` identities, as the `working` entries spell them. */
  repositories: string[];
}

export interface McpConfig {
  version: 1;
  server: McpServerConfig;
  /** Present with the `http` transport only. */
  access?: { clients: McpClientConfig[] };
  forges: McpForgeConfig[];
  companions: McpCompanionConfig[];
  working: McpWorkingConfig[];
}

export type McpConfigResult = { ok: true; config: McpConfig } | { ok: false; error: string };

export function defaultMcpConfigPath(): string {
  return path.join(mateHome(), "mcp.yaml");
}

/** `working[1].branch`: indexes in brackets, keys joined by dots. */
export function keyPath(segments: readonly PropertyKey[]): string {
  let out = "";
  for (const segment of segments) {
    if (typeof segment === "number") out += `[${segment}]`;
    else out += out === "" ? String(segment) : `.${String(segment)}`;
  }
  return out;
}

function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") {
    return issue.keys.map((key) => `${keyPath([...issue.path, key])}: unknown key`).join("; ");
  }
  const at = keyPath(issue.path);
  if (issue.code === "invalid_type" && issue.input === undefined) {
    return `${at}: required`;
  }
  return `${at || "(root)"}: ${issue.message}`;
}

function resolveConfiguredPath(value: string, configPath: string): string {
  const home = process.env.HOME || os.homedir();
  if (value === "~") return home;
  if (value.startsWith("~/")) return path.join(home, value.slice(2));
  return path.resolve(path.dirname(configPath), value);
}

export async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await fs.stat(candidate)).isFile();
  } catch {
    return false;
  }
}

export async function loadMcpConfig(configPath: string): Promise<McpConfigResult> {
  const fail = (message: string): McpConfigResult => ({
    ok: false,
    error: `${configPath}: ${message}`,
  });

  let raw: string;
  try {
    raw = await fs.readFile(configPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return fail(code === "ENOENT" ? "config file not found" : `cannot read config (${code})`);
  }

  let document: unknown;
  try {
    document = parse(raw);
  } catch (error) {
    return fail(`not valid YAML: ${(error as Error).message.split("\n")[0]}`);
  }

  const parsed = configSchema.safeParse(document, { reportInput: true });
  if (!parsed.success) return fail(parsed.error.issues.map(describeIssue).join("; "));

  const forges: McpForgeConfig[] = [];
  const forgeIds = new Set<string>();
  for (const [index, entry] of parsed.data.forges.entries()) {
    if (forgeIds.has(entry.id)) {
      return fail(`forges[${index}].id: duplicate id "${entry.id}"`);
    }
    forgeIds.add(entry.id);
    forges.push({
      id: entry.id,
      kind: entry.kind,
      url: entry.url.replace(/\/+$/, ""),
      tokenEnv: entry.tokenEnv,
      ...(entry.caFile ? { caFile: resolveConfiguredPath(entry.caFile, configPath) } : {}),
      refreshMinutes: entry.refreshMinutes,
    });
  }
  const unknownForge = (at: string, forge: string) =>
    fail(`${at}.forge: unknown forge "${forge}"; declare it under forges`);

  const companions: McpCompanionConfig[] = [];
  const seenIds = new Set<string>();
  for (const [index, entry] of parsed.data.companions.entries()) {
    const at = `companions[${index}]`;
    if (seenIds.has(entry.id)) {
      return fail(`${at}.id: duplicate id "${entry.id}"`);
    }
    seenIds.add(entry.id);
    const fromForge = entry.forge !== undefined || entry.repository !== undefined;
    if (entry.path !== undefined && fromForge) {
      return fail(`${at}: set either path or forge with repository, not both`);
    }
    if (fromForge) {
      if (entry.forge === undefined || entry.repository === undefined) {
        return fail(`${at}: forge and repository go together`);
      }
      if (!forgeIds.has(entry.forge)) return unknownForge(at, entry.forge);
      companions.push({ id: entry.id, forge: entry.forge, repository: entry.repository });
      continue;
    }
    if (entry.path === undefined) {
      return fail(`${at}: set path, or forge with repository`);
    }
    const companionPath = resolveConfiguredPath(entry.path, configPath);
    if (!(await isFile(companionFrameworkConfigPath(companionPath)))) {
      return fail(
        `companions[${index}].path: ${companionPath} is not a Companion Repository root (no .mate/config/framework.yaml)`,
      );
    }
    companions.push({ id: entry.id, path: companionPath });
  }

  const working: McpWorkingConfig[] = [];
  const seenRepositories = new Set<string>();
  for (const [index, entry] of parsed.data.working.entries()) {
    const at = `working[${index}]`;
    const identity = entry.repository.toLowerCase();
    if (seenRepositories.has(identity)) {
      return fail(`${at}.repository: duplicate repository "${entry.repository}"`);
    }
    seenRepositories.add(identity);
    if (entry.forge !== undefined && entry.path !== undefined) {
      return fail(`${at}: set either path or forge, not both`);
    }
    if (entry.ref !== undefined && entry.forge === undefined) {
      return fail(`${at}.ref: needs forge`);
    }
    if (entry.forge !== undefined && !forgeIds.has(entry.forge)) {
      return unknownForge(at, entry.forge);
    }
    working.push({
      repository: entry.repository,
      ...(entry.path ? { path: resolveConfiguredPath(entry.path, configPath) } : {}),
      ...(entry.forge ? { forge: entry.forge } : {}),
      ...(entry.ref ? { ref: entry.ref } : {}),
      ...(entry.areas ? { areas: entry.areas.map((area) => area.replace(/\/+$/, "")) } : {}),
      ...(entry.graph ? { graph: entry.graph } : {}),
    });
  }

  const server = parsed.data.server;
  if (server.transport === "stdio") {
    if (parsed.data.access !== undefined) {
      return fail("access: only allowed with server.transport: http");
    }
    return { ok: true, config: { version: 1, server, forges, companions, working } };
  }

  if (!isLoopbackHostname(server.host) && !server.behindTlsProxy) {
    return fail(
      `server.host: ${server.host} is not a loopback address, so tokens and content would cross the network as plain HTTP; bind 127.0.0.1 behind a TLS reverse proxy, or set server.behindTlsProxy: true when a TLS proxy reaches this address`,
    );
  }
  const clients = parsed.data.access?.clients ?? [];
  if (clients.length === 0) {
    return fail("access.clients: server.transport http needs at least one client");
  }
  const repositoryByIdentity = new Map(
    working.map((entry) => [entry.repository.toLowerCase(), entry.repository]),
  );
  const forgeVariables = new Set(forges.map((forge) => forge.tokenEnv));
  const seenNames = new Set<string>();
  const accessClients: McpClientConfig[] = [];
  for (const [index, client] of clients.entries()) {
    const at = `access.clients[${index}] (${client.name})`;
    if (seenNames.has(client.name)) return fail(`${at}.name: duplicate name "${client.name}"`);
    seenNames.add(client.name);
    if (forgeVariables.has(client.tokenEnv)) {
      return fail(`${at}.tokenEnv: ${client.tokenEnv} is a forge token variable; use its own`);
    }
    if (client.companions.length === 0 && client.repositories.length === 0) {
      return fail(`${at}: name at least one of companions or repositories`);
    }
    for (const [position, id] of client.companions.entries()) {
      if (!seenIds.has(id)) {
        return fail(`${at}.companions[${position}]: unknown companion "${id}"`);
      }
    }
    const repositories: string[] = [];
    for (const [position, repository] of client.repositories.entries()) {
      const configured = repositoryByIdentity.get(repository.toLowerCase());
      if (!configured) {
        return fail(`${at}.repositories[${position}]: unknown repository "${repository}"`);
      }
      repositories.push(configured);
    }
    accessClients.push({
      name: client.name,
      tokenEnv: client.tokenEnv,
      companions: [...new Set(client.companions)],
      repositories: [...new Set(repositories)],
    });
  }

  return {
    ok: true,
    config: {
      version: 1,
      server: {
        transport: "http",
        host: server.host,
        port: server.port,
        allowedHosts: [...new Set(server.allowedHosts.map((host) => normalizeAuthority(host)!))],
        allowedOrigins: [
          ...new Set(server.allowedOrigins.map((origin) => normalizeOrigin(origin)!)),
        ],
        behindTlsProxy: server.behindTlsProxy,
      },
      access: { clients: accessClients },
      forges,
      companions,
      working,
    },
  };
}
