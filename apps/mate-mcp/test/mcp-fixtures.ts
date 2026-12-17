import fs from "node:fs/promises";
import path from "node:path";

import { stringify } from "yaml";

import { git, initRepo } from "../../../packages/mate-core/test/git-checkouts";

/** Fixtures for `mate-mcp serve`: acme companions, acme checkouts and their config files. */

/** A Companion Repository root: a folder with `.mate/config/framework.yaml`. */
export async function makeCompanion(root: string, framework = "capabilities: [openspec]\n") {
  await fs.mkdir(path.join(root, ".mate", "config"), { recursive: true });
  await fs.writeFile(path.join(root, ".mate", "config", "framework.yaml"), framework);
  return root;
}

/** Links checkouts in the companion's `registry.yaml`. */
export async function linkRepos(companion: string, repos: Array<{ id: string; path: string }>) {
  await fs.writeFile(
    path.join(companion, ".mate", "config", "registry.yaml"),
    stringify({ repos }),
  );
}

/** A Git checkout with one commit and the given `origin`. */
export function makeCheckout(checkout: string, origin: string): string {
  initRepo(checkout);
  git(checkout, "remote", "add", "origin", origin);
  return checkout;
}

/** Writes files under `root`, creating folders. */
export async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
}

/** Writes and commits files in a checkout. */
export async function commitFiles(checkout: string, files: Record<string, string>): Promise<void> {
  await writeFiles(checkout, files);
  git(checkout, "add", "--", ...Object.keys(files));
  git(checkout, "commit", "-q", "-m", "acme files");
}

export async function writeConfig(file: string, config: unknown): Promise<string> {
  await fs.writeFile(file, typeof config === "string" ? config : stringify(config));
  return file;
}

/**
 * A private key block the secret scan reports, assembled at run time so no
 * scanner flags this file itself. Not a real key.
 */
export function privateKeyFixture(): string {
  const marker = ["PRIVATE", "KEY"].join(" ");
  const body = Array.from({ length: 8 }, (_, index) =>
    `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC${index}acmeAcmeAcmeAcme`.slice(0, 64),
  ).join("\n");
  return `-----BEGIN RSA ${marker}-----\n${body}\n-----END RSA ${marker}-----\n`;
}

/**
 * A forge repository: a bare `<forgeRoot>/<repository>.git` with one commit of
 * `files`, readable over `file://` and `serveForge`. `push`
 * commits more files to it.
 */
export async function makeForgeRepository(
  forgeRoot: string,
  repository: string,
  files: Record<string, string>,
): Promise<{ bare: string; push: (more: Record<string, string>) => Promise<void> }> {
  const source = path.join(forgeRoot, ".sources", repository);
  await fs.mkdir(path.dirname(source), { recursive: true });
  initRepo(source);
  await commitFiles(source, files);
  const bare = path.join(forgeRoot, `${repository}.git`);
  await fs.mkdir(path.dirname(bare), { recursive: true });
  git(forgeRoot, "clone", "-q", "--bare", source, bare);
  return {
    bare,
    push: async (more) => {
      await commitFiles(source, more);
      git(bare, "fetch", "-q", source, "+main:main");
    },
  };
}

/** Runs `git http-backend` as a CGI program for one request. */
async function gitHttpBackend(forgeRoot: string, request: Request): Promise<Response> {
  const url = new URL(request.url);
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
  const child = Bun.spawn(["git", "http-backend"], {
    env: {
      ...inherited,
      GIT_PROJECT_ROOT: forgeRoot,
      GIT_HTTP_EXPORT_ALL: "1",
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "uploadpack.allowFilter",
      GIT_CONFIG_VALUE_0: "true",
      GIT_CONFIG_KEY_1: "uploadpack.allowAnySHA1InWant",
      GIT_CONFIG_VALUE_1: "true",
      REQUEST_METHOD: request.method,
      PATH_INFO: decodeURIComponent(url.pathname),
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
      GIT_PROTOCOL: request.headers.get("git-protocol") ?? "",
      REMOTE_ADDR: "127.0.0.1",
    },
    stdin: new Uint8Array(await request.arrayBuffer()),
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = Buffer.from(await new Response(child.stdout).arrayBuffer());
  await child.exited;
  const split = output.indexOf("\r\n\r\n");
  const head = output.subarray(0, Math.max(split, 0)).toString("utf8");
  const headers = new Headers();
  let status = 200;
  for (const line of head.split("\r\n").filter(Boolean)) {
    const [name, ...rest] = line.split(":");
    const value = rest.join(":").trim();
    if (name!.toLowerCase() === "status") status = Number.parseInt(value, 10);
    else headers.set(name!, value);
  }
  return new Response(output.subarray(split + 4), { status, headers });
}

/**
 * Serves the bare repositories under `forgeRoot` over Git's smart HTTP
 * protocol on 127.0.0.1, filters allowed. A request whose `Authorization`
 * header is not `authorization` gets 401. Every request's header is kept.
 */
export function serveForge(
  forgeRoot: string,
  authorization: string,
): { url: string; headers: Array<string | null>; stop: () => void } {
  const headers: Array<string | null> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const header = request.headers.get("authorization");
      headers.push(header);
      if (header !== authorization) {
        return new Response("unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="acme"' },
        });
      }
      return gitHttpBackend(forgeRoot, request);
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, headers, stop: () => server.stop(true) };
}

const GRAPH_FIXTURES = path.join(import.meta.dir, "..", "src", "graph", "__fixtures__");

/** A hand-written acme graph: `scip` in the `scip-out` format, `ast` in the `graphify-out` one. */
export async function graphFixture(kind: "scip" | "ast"): Promise<Record<string, unknown>> {
  const file = path.join(GRAPH_FIXTURES, kind === "scip" ? "scip-graph.json" : "ast-graph.json");
  return JSON.parse(await fs.readFile(file, "utf8")) as Record<string, unknown>;
}

const graphText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));

/**
 * Writes a Published Graph Store `.graphify/<folder>/` in a test companion:
 * `scip` to `scip-out/graph.json`, `ast` to `graphify-out/graph.json`. A
 * string is written as is, anything else as JSON.
 */
export async function writeGraphStore(
  companion: string,
  folder: string,
  graphs: { scip?: unknown; ast?: unknown },
): Promise<string> {
  const store = path.join(companion, ".graphify", folder);
  await writeFiles(store, {
    ...(graphs.scip !== undefined ? { "scip-out/graph.json": graphText(graphs.scip) } : {}),
    ...(graphs.ast !== undefined ? { "graphify-out/graph.json": graphText(graphs.ast) } : {}),
  });
  return store;
}
