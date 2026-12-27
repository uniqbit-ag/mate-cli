import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import type { McpConfig } from "./config";
import { readCredentials, type CredentialProblem } from "./credentials";
import { runDoctor } from "./doctor";
import { basicCredentials } from "./forge-auth";
import { runMcpCommand } from "./index";
import { REDACTED } from "./redact";

const FORGE_TOKEN = "acme-fake-forge-token-0006";
const TOKEN_CI = "acme-fake-ci-token-0000000000000001";
const TOKEN_TEAM = "acme-fake-team-token-00000000000002";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const FORGE_CONFIG = [
  "version: 1",
  "forges:",
  "  - id: acme-gitlab",
  "    kind: gitlab",
  "    url: https://git.acme.example/gitlab",
  "    tokenEnv: ACME_GITLAB_TOKEN",
  "$CAFILE",
  "companions:",
  "  - id: acme-companion",
  "    path: $COMPANION",
  "working:",
  "  - repository: acme/app",
  "    forge: acme-gitlab",
  "",
];

const CLIENT_CONFIG = [
  "version: 1",
  "server:",
  "  transport: http",
  "access:",
  "  clients:",
  "    - name: ci-bot",
  "      tokenEnv: ACME_MCP_CI",
  "      companions: [acme-companion]",
  "    - name: acme-team",
  "      tokenEnv: ACME_MCP_TEAM",
  "      companions: [acme-companion]",
  "companions:",
  "  - id: acme-companion",
  "    path: $COMPANION",
  "",
];

interface Case {
  name: string;
  lines: string[];
  caFile?: boolean;
  env: Record<string, string>;
  problem: CredentialProblem;
  expectedText: string;
}

const CASES: Case[] = [
  {
    name: "unset forge token",
    lines: FORGE_CONFIG,
    env: {},
    problem: { forge: "acme-gitlab", problem: "unset", variable: "ACME_GITLAB_TOKEN" },
    expectedText: "forge acme-gitlab: environment variable ACME_GITLAB_TOKEN is not set",
  },
  {
    name: "forge token with whitespace",
    lines: FORGE_CONFIG,
    env: { ACME_GITLAB_TOKEN: `${FORGE_TOKEN}\r` },
    problem: { forge: "acme-gitlab", problem: "whitespace", variable: "ACME_GITLAB_TOKEN" },
    expectedText:
      "forge acme-gitlab: environment variable ACME_GITLAB_TOKEN must not contain whitespace",
  },
  {
    name: "missing caFile",
    lines: FORGE_CONFIG,
    caFile: true,
    env: { ACME_GITLAB_TOKEN: FORGE_TOKEN },
    problem: { forge: "acme-gitlab", problem: "caFile-missing", caFile: "$CA" },
    expectedText: "forge acme-gitlab: caFile $CA does not exist",
  },
  {
    name: "unset client token",
    lines: CLIENT_CONFIG,
    env: { ACME_MCP_TEAM: TOKEN_TEAM },
    problem: { client: "ci-bot", variable: "ACME_MCP_CI", problem: "unset" },
    expectedText: "client ci-bot: environment variable ACME_MCP_CI is not set",
  },
  {
    name: "short client token",
    lines: CLIENT_CONFIG,
    env: { ACME_MCP_CI: "acme-short12", ACME_MCP_TEAM: TOKEN_TEAM },
    problem: { client: "ci-bot", variable: "ACME_MCP_CI", problem: "too-short" },
    expectedText:
      "client ci-bot: environment variable ACME_MCP_CI must hold at least 32 characters",
  },
  {
    name: "client token with whitespace",
    lines: CLIENT_CONFIG,
    env: { ACME_MCP_CI: `${TOKEN_CI} x`, ACME_MCP_TEAM: TOKEN_TEAM },
    problem: { client: "ci-bot", variable: "ACME_MCP_CI", problem: "whitespace" },
    expectedText: "client ci-bot: environment variable ACME_MCP_CI must not contain whitespace",
  },
  {
    name: "repeated client token",
    lines: CLIENT_CONFIG,
    env: { ACME_MCP_CI: TOKEN_CI, ACME_MCP_TEAM: TOKEN_CI },
    problem: {
      client: "acme-team",
      variable: "ACME_MCP_TEAM",
      problem: "duplicate",
      sameAs: "ci-bot",
    },
    expectedText:
      "client acme-team: environment variable ACME_MCP_TEAM holds the same token as client ci-bot",
  },
];

async function writeConfig(
  lines: string[],
  caFile: boolean,
): Promise<{ path: string; ca: string }> {
  const root = await createTempDir("mate-mcp-credentials-");
  roots.push(root);
  const companion = path.join(root, "acme-companion");
  await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mate", "config", "framework.yaml"),
    "capabilities: [openspec]\n",
  );
  const ca = path.join(root, "acme-ca.pem");
  const configPath = path.join(root, "mcp.yaml");
  await fs.writeFile(
    configPath,
    lines
      .filter((line) => caFile || line !== "$CAFILE")
      .map((line) =>
        line
          .replace("$CAFILE", `    caFile: ${JSON.stringify(ca)}`)
          .replace("$COMPANION", JSON.stringify(companion)),
      )
      .join("\n"),
  );
  return { path: configPath, ca };
}

async function capture(
  stream: NodeJS.WriteStream,
  run: () => Promise<void>,
): Promise<{ output: string; exitCode: number }> {
  const chunks: string[] = [];
  const spy = spyOn(stream, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  process.exitCode = 0;
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  const exitCode = Number(process.exitCode ?? 0);
  process.exitCode = 0;
  return { output: chunks.join(""), exitCode };
}

const withCa = (text: string, ca: string) => text.replace("$CA", ca);
/** `$CA` inside JSON text: the path is escaped as JSON escapes a string, so a Windows path stays valid. */
const withCaInJson = (json: string, ca: string) =>
  json.replace("$CA", JSON.stringify(ca).slice(1, -1));

for (const entry of CASES) {
  test(`${entry.name}: doctor reports it and serve refuses to start`, async () => {
    const config = await writeConfig(entry.lines, entry.caFile ?? false);
    const problem = JSON.parse(withCaInJson(JSON.stringify(entry.problem), config.ca));
    const expectedText = withCa(entry.expectedText, config.ca);

    const json = await capture(process.stdout, () =>
      runDoctor(config.path, { json: true, env: entry.env }),
    );
    const report = JSON.parse(json.output);
    expect([...(report.forges ?? []), ...(report.clients ?? [])]).toEqual([problem]);
    expect(json.exitCode).toBe(1);

    const text = await capture(process.stdout, () =>
      runDoctor(config.path, { json: false, env: entry.env }),
    );
    expect(text.output).toContain(expectedText);
    expect(text.exitCode).toBe(1);

    let served = false;
    const serve = await capture(process.stderr, () =>
      runMcpCommand(["serve", "--config", config.path], {
        env: entry.env,
        serve: async () => {
          served = true;
        },
        serveHttp: async () => {
          served = true;
        },
        cacheRoot: path.join(path.dirname(config.path), "cache"),
      }),
    );
    expect(served).toBe(false);
    expect(serve.exitCode).toBe(1);
    expect(serve.output).toContain(expectedText);

    for (const value of Object.values(entry.env)) {
      expect(json.output + text.output + serve.output).not.toContain(value);
    }
  });
}

const forgeConfig: McpConfig = {
  version: 1,
  server: { transport: "stdio" },
  forges: [
    {
      id: "acme-gitlab",
      kind: "gitlab",
      url: "https://acme.example",
      tokenEnv: "ACME_TOKEN",
      refreshMinutes: 15,
    },
    {
      id: "acme-unused",
      kind: "github",
      url: "https://github.com",
      tokenEnv: "ACME_UNUSED",
      refreshMinutes: 15,
    },
  ],
  companions: [{ id: "acme-companion", path: "/acme/companion" }],
  working: [{ repository: "acme/app", forge: "acme-gitlab" }],
};

test("ready holds the referenced forges' tokens and a redactor over them and their header form", async () => {
  const credentials = await readCredentials(forgeConfig, { ACME_TOKEN: FORGE_TOKEN });
  if (credentials.status !== "ready") throw new Error("expected ready");
  expect(credentials.forgeTokens).toEqual(new Map([["acme-gitlab", FORGE_TOKEN]]));
  expect(credentials.clients).toEqual([]);
  expect(credentials.redact(`https://oauth2:${FORGE_TOKEN}@acme.example/`)).toBe(
    `https://oauth2:${REDACTED}@acme.example/`,
  );
  expect(
    credentials.redact(`Authorization: Basic ${basicCredentials("gitlab", FORGE_TOKEN)}`),
  ).toBe(`Authorization: Basic ${REDACTED}`);
});

test("doctor reports nothing and exits 0 when every credential is ready", async () => {
  const config = await writeConfig(CLIENT_CONFIG, false);
  const env = { ACME_MCP_CI: TOKEN_CI, ACME_MCP_TEAM: TOKEN_TEAM };
  const json = await capture(process.stdout, () => runDoctor(config.path, { json: true, env }));
  expect(JSON.parse(json.output)).toMatchObject({ forges: [], clients: [] });
  expect(json.exitCode).toBe(0);
});

test("a missing caFile of a forge no source uses does not refuse the start", async () => {
  const config: McpConfig = {
    ...forgeConfig,
    forges: [forgeConfig.forges[0]!, { ...forgeConfig.forges[1]!, caFile: "/acme/no-such-ca.pem" }],
  };
  expect((await readCredentials(config, { ACME_TOKEN: FORGE_TOKEN })).status).toBe("ready");
});
