import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { git } from "../../../packages/mate-core/test/git-checkouts";
import { linkRepos, makeCheckout, makeCompanion, makeForgeRepository } from "../test/mcp-fixtures";
import type { McpConfig, McpForgeConfig } from "./config";
import { createRedactor } from "./redact";
import { resolveMcpSources } from "./sources";

let root: string;
let companion: string;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-sources-");
  companion = await makeCompanion(path.join(root, "acme-companion"));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function config(working: McpConfig["working"], companions = [companion]): McpConfig {
  return {
    version: 1,
    server: { transport: "stdio" },
    forges: [],
    companions: companions.map((entry, index) => ({ id: `acme-companion-${index}`, path: entry })),
    working,
  };
}

test("resolves a repository through a companion registry", async () => {
  const app = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await linkRepos(companion, [{ id: "acme-app", path: app }]);

  const result = await resolveMcpSources(config([{ repository: "acme/app", areas: ["src"] }]));

  expect(result).toEqual({
    ok: true,
    companions: [{ id: "acme-companion-0", root: companion }],
    repositories: [
      {
        repository: "acme/app",
        root: app,
        areas: ["src"],
        companionId: "acme-companion-0",
        resolvedBy: "registry",
        registryId: "acme-app",
      },
    ],
    forgeSources: [],
    warnings: [],
  });
});

test("an Umbrella child gets no registry id: the id names the Umbrella", async () => {
  const umbrella = path.join(root, "acme-umbrella");
  await fs.mkdir(umbrella);
  const child = makeCheckout(path.join(umbrella, "app"), "git@github.com:acme/app.git");
  await linkRepos(companion, [{ id: "acme-umbrella", path: umbrella }]);

  const result = await resolveMcpSources(config([{ repository: "acme/app" }]));

  expect(result.ok && result.repositories).toEqual([
    {
      repository: "acme/app",
      root: child,
      companionId: "acme-companion-0",
      resolvedBy: "registry",
    },
  ]);
});

test("resolves an explicit path whose origin matches, owned by the first companion", async () => {
  const api = makeCheckout(
    path.join(root, "acme-api"),
    "https://gitlab.example.com/acme/platform/api.git",
  );

  const result = await resolveMcpSources(
    config([{ repository: "acme/platform/api", path: api, graph: "acme-api" }]),
  );

  expect(result.ok && result.repositories).toEqual([
    {
      repository: "acme/platform/api",
      root: api,
      companionId: "acme-companion-0",
      resolvedBy: "path",
      graph: "acme-api",
    },
  ]);
});

test("refuses an explicit path whose origin names another repository", async () => {
  const other = makeCheckout(path.join(root, "acme-other"), "git@github.com:acme/other.git");

  const result = await resolveMcpSources(config([{ repository: "acme/app", path: other }]));

  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("working[0] (acme/app)");
  expect(!result.ok && result.error).toContain("names acme/other, not acme/app");
});

test("refuses an identity two checkouts share", async () => {
  const first = makeCheckout(path.join(root, "acme-app-1"), "git@github.com:acme/app.git");
  const second = makeCheckout(path.join(root, "acme-app-2"), "https://github.com/acme/app.git");
  const otherCompanion = await makeCompanion(path.join(root, "acme-companion-b"));
  await linkRepos(companion, [{ id: "acme-app", path: first }]);
  await linkRepos(otherCompanion, [{ id: "acme-app", path: second }]);

  const result = await resolveMcpSources(
    config([{ repository: "acme/app" }], [companion, otherCompanion]),
  );

  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("working[0] (acme/app): ambiguous");
});

test("refuses an identity no configured companion links", async () => {
  const app = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await linkRepos(companion, [{ id: "acme-app", path: app }]);

  const result = await resolveMcpSources(
    config([{ repository: "acme/app" }, { repository: "acme/missing" }]),
  );

  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain(
    "working[1] (acme/missing): no configured companion",
  );
});

const TOKEN = "acme-fake-token-0004";

function fileForge(forgeRoot: string): McpForgeConfig {
  return {
    id: "acme-gitlab",
    kind: "gitlab",
    url: pathToFileURL(forgeRoot).href,
    tokenEnv: "ACME_GITLAB_TOKEN",
    refreshMinutes: 15,
  };
}

function forgeOptions() {
  return {
    forgeTokens: new Map([["acme-gitlab", TOKEN]]),
    redact: createRedactor([TOKEN]),
    cacheRoot: path.join(root, "cache"),
  };
}

test("a forge entry serves its clone while a registry also links a local checkout", async () => {
  const forgeRoot = path.join(root, "forge");
  await makeForgeRepository(forgeRoot, "acme/app", { "README.md": "# Acme App\n" });
  const local = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await linkRepos(companion, [{ id: "acme-app", path: local }]);

  const result = await resolveMcpSources(
    {
      ...config([{ repository: "acme/app", forge: "acme-gitlab" }]),
      forges: [fileForge(forgeRoot)],
    },
    forgeOptions(),
  );

  expect(result.ok).toBe(true);
  const [repository] = result.ok ? result.repositories : [];
  expect(repository).toMatchObject({
    repository: "acme/app",
    companionId: "acme-companion-0",
    resolvedBy: "forge",
    bare: true,
  });
  expect(repository!.root.startsWith(await fs.realpath(path.join(root, "cache")))).toBe(true);
  expect(git(repository!.root, "show", "HEAD:README.md")).toBe("# Acme App\n");
});

test("a companion from a forge is served from its clone", async () => {
  const forgeRoot = path.join(root, "forge");
  await makeForgeRepository(forgeRoot, "acme/acme-companion", {
    ".mate/config/framework.yaml": "capabilities: [openspec]\n",
  });

  const result = await resolveMcpSources(
    {
      ...config([]),
      forges: [fileForge(forgeRoot)],
      companions: [{ id: "acme-remote", forge: "acme-gitlab", repository: "acme/acme-companion" }],
    },
    forgeOptions(),
  );

  expect(result.ok && result.companions.map((entry) => entry.id)).toEqual(["acme-remote"]);
});

test("a cloned companion without framework.yaml is refused, naming the entry", async () => {
  const forgeRoot = path.join(root, "forge");
  await makeForgeRepository(forgeRoot, "acme/acme-plain", { "README.md": "# Acme\n" });

  const result = await resolveMcpSources(
    {
      ...config([]),
      forges: [fileForge(forgeRoot)],
      companions: [{ id: "acme-plain", forge: "acme-gitlab", repository: "acme/acme-plain" }],
    },
    forgeOptions(),
  );

  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("companions[0] (acme-plain)");
  expect(!result.ok && result.error).toContain("not a Companion Repository");
});

test("a failed clone names the entry and never shows the token", async () => {
  const result = await resolveMcpSources(
    {
      ...config([{ repository: `acme/${TOKEN}`, forge: "acme-gitlab" }]),
      forges: [fileForge(path.join(root, "forge"))],
    },
    forgeOptions(),
  );

  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("working[0]");
  expect(!result.ok && result.error).not.toContain(TOKEN);
});
