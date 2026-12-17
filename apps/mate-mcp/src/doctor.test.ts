import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, expect, spyOn, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { collectDoctorReport, runDoctor } from "./doctor";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function companion(root: string): Promise<string> {
  const companionPath = path.join(root, "acme-companion");
  await fs.mkdir(path.join(companionPath, ".mate", "config"), { recursive: true });
  await fs.writeFile(
    path.join(companionPath, ".mate", "config", "framework.yaml"),
    "capabilities: [openspec]\n",
  );
  return companionPath;
}

async function configFile(lines: string[] | null): Promise<string> {
  const root = await createTempDir("mate-mcp-doctor-");
  roots.push(root);
  const configPath = path.join(root, "mcp.yaml");
  if (lines) {
    const companionPath = await companion(root);
    await fs.writeFile(
      configPath,
      lines.map((line) => line.replace("$COMPANION", JSON.stringify(companionPath))).join("\n"),
    );
  }
  return configPath;
}

const FORGES = [
  "version: 1",
  "forges:",
  "  - id: acme-gitlab",
  "    kind: gitlab",
  "    url: https://git.acme.example/gitlab",
  "    tokenEnv: ACME_GITLAB_TOKEN",
  "  - id: acme-unused",
  "    kind: github",
  "    url: https://github.com",
  "    tokenEnv: ACME_UNUSED_TOKEN",
  "companions:",
  "  - id: acme-companion",
  "    forge: acme-gitlab",
  "    repository: acme/acme-companion",
  "",
];

const CLIENTS = [
  "version: 1",
  "server:",
  "  transport: http",
  "access:",
  "  clients:",
  "    - name: ci-bot",
  "      tokenEnv: ACME_MCP_CI",
  "      companions: [acme-companion]",
  "companions:",
  "  - id: acme-companion",
  "    path: $COMPANION",
  "",
];

async function captured(run: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return chunks.join("");
}

test("a referenced forge's missing token variable is reported; an unreferenced one is not", async () => {
  const report = await collectDoctorReport(await configFile(FORGES), {});
  expect(report.forges).toEqual([
    { forge: "acme-gitlab", problem: "unset", variable: "ACME_GITLAB_TOKEN" },
  ]);
});

test("a set variable is not reported and its value appears nowhere", async () => {
  const config = await configFile(FORGES);
  const env = { ACME_GITLAB_TOKEN: "acme-fake-token-0005" };
  const json = await captured(() => runDoctor(config, { json: true, env }));
  const text = await captured(() => runDoctor(config, { json: false, env }));
  expect(JSON.parse(json).forges).toEqual([]);
  expect(text).toContain("is ready");
  expect(json + text).not.toContain("acme-fake-token-0005");
  expect(process.exitCode).toBe(0);
});

test("without the config file no check is reported", async () => {
  const report = await collectDoctorReport(await configFile(null), {});
  expect(report.exists).toBe(false);
  expect(report.forges).toBeUndefined();
  expect(report.clients).toBeUndefined();
});

test("JSON lists a missing client variable for its client and exits non-zero", async () => {
  const json = await captured(async () =>
    runDoctor(await configFile(CLIENTS), { json: true, env: {} }),
  );
  expect(JSON.parse(json).clients).toEqual([
    { client: "ci-bot", variable: "ACME_MCP_CI", problem: "unset" },
  ]);
  expect(process.exitCode).toBe(1);
});

test("a set client variable is not reported", async () => {
  const report = await collectDoctorReport(await configFile(CLIENTS), {
    ACME_MCP_CI: "acme-fake-client-token-0123456789abcdef",
  });
  expect(report.clients).toEqual([]);
});
