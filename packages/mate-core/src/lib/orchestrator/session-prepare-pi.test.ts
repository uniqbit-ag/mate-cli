import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { runtimePiExtensionEntry } from "../../runtime/runtime-directory";
import { copies, readManifest } from "../../runtime/runtime-document-manifest";
import { runtimeDocumentDeps } from "./projection-runtime-documents";
import { prepareSession, sessionPrepareDeps } from "./session-prepare";
import type { FrameworkConfig, LinkedRepository } from "./types";
import { writePiExtensionShim } from "./projection-pi-extension";

/**
 * The real wrap pass and projection catalogue; only what talks to the network,
 * the companion's file sync and the capability preflight are stubbed.
 */
const original = { ...sessionPrepareDeps };
const originalHomeDir = runtimeDocumentDeps.homeDir;
const tempRoots: string[] = [];

beforeEach(async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acme-prepare-home-"));
  tempRoots.push(home);
  runtimeDocumentDeps.homeDir = () => home;
  sessionPrepareDeps.syncCompanionFiles = mock(async () => ({
    launch: [],
    loadWarnings: [],
    published: [],
    report: [],
  })) as never;
  sessionPrepareDeps.runCapabilityPreflight = mock(async () => {});
  sessionPrepareDeps.isInteractiveTerminal = () => false;
});

afterEach(async () => {
  Object.assign(sessionPrepareDeps, original);
  runtimeDocumentDeps.homeDir = originalHomeDir;
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function workingRepository() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-prepare-pi-"));
  tempRoots.push(root);
  const repoPath = path.join(root, "working");
  const companionPath = path.join(root, "companion");
  await fs.mkdir(repoPath, { recursive: true });
  await fs.mkdir(companionPath, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const repository: LinkedRepository = { id: "acme", path: repoPath };
  const config = { allowedAgents: ["pi"], capabilities: [] } as unknown as FrameworkConfig;
  return { repoPath, companionPath, repository, config };
}

const shimOf = (repoPath: string) => path.join(repoPath, ".pi", "extensions", "mate.ts");

describe("an attended pi prepare in a Working Repository", () => {
  test("creates the extension shim before pi starts", async () => {
    const { repoPath, companionPath, repository, config } = await workingRepository();
    expect(await fs.stat(shimOf(repoPath)).catch(() => null)).toBeNull();

    const result = await prepareSession({
      runtime: "pi",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe(
      `export { default } from ${JSON.stringify(runtimePiExtensionEntry())};\n`,
    );
    expect(Object.keys(copies(await readManifest(repoPath), "pi"))).toEqual([
      ".pi/extensions/mate.ts",
    ]);
    expect(result.steps.find((step) => step.step === "working-target")).toMatchObject({
      outcome: "ok",
      detail: expect.stringContaining(".pi/extensions/mate.ts"),
      runtimes: ["pi"],
    });
    expect(result.wrapState?.runtimes.has("pi")).toBe(true);
  });

  test("reconciles a shim an earlier wrap wrote for another install, then leaves it alone", async () => {
    const { repoPath, companionPath, repository, config } = await workingRepository();
    await writePiExtensionShim(repoPath, "/old/home/.mate/runtime/pi-extension/index.ts");

    const first = await prepareSession({
      runtime: "pi",
      companionPath,
      repository,
      mode: "attended",
      config,
    });
    const settled = await fs.stat(shimOf(repoPath));
    const second = await prepareSession({
      runtime: "pi",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(first.ok).toBe(true);
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toContain(runtimePiExtensionEntry());
    expect(second.steps.find((step) => step.step === "working-target")?.detail).toBe("current");
    expect((await fs.stat(shimOf(repoPath))).mtimeMs).toBe(settled.mtimeMs);
  });

  test("does not touch a shim path the user owns, and still prepares", async () => {
    const { repoPath, companionPath, repository, config } = await workingRepository();
    await fs.mkdir(path.dirname(shimOf(repoPath)), { recursive: true });
    await fs.writeFile(shimOf(repoPath), "export default () => {};\n");

    const result = await prepareSession({
      runtime: "pi",
      companionPath,
      repository,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe("export default () => {};\n");
    expect(result.warnings.join("\n")).toContain(".pi/extensions/mate.ts");
  });

  test("a companion-scope launch has no repository and writes no shim", async () => {
    const { repoPath, companionPath, config } = await workingRepository();

    const result = await prepareSession({
      runtime: "pi",
      companionPath,
      mode: "attended",
      config,
    });

    expect(result.ok).toBe(true);
    expect(await fs.stat(path.join(repoPath, ".pi")).catch(() => null)).toBeNull();
  });
});

describe("a pi prepare that is not attended", () => {
  test("a local prepare for a pi-wrapped repository reconciles the shim through the same pass", async () => {
    const { repoPath, companionPath, repository, config } = await workingRepository();
    await writePiExtensionShim(repoPath, "/old/home/.mate/runtime/pi-extension/index.ts");

    const result = await prepareSession({
      runtime: "pi",
      runtimes: ["pi"],
      companionPath,
      repository,
      mode: "local",
      config,
    });

    expect(result.ok).toBe(true);
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toContain(runtimePiExtensionEntry());
  });
});
