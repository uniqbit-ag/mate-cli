import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { runtimePiExtensionEntry } from "../../runtime/runtime-directory";
import { copies, readManifest } from "../../runtime/runtime-document-manifest";
import { projectionEntries } from "./projection-entries";
import { runtimeDocumentDeps } from "./projection-runtime-documents";
import { firstFailure } from "./projection-types";
import type { LinkedRepository } from "./types";
import {
  describe as describeProjection,
  project,
  unproject,
  unwrapWorkingRuntimeDocuments,
} from "./working-repo-projection";

const SHIM_PATH = ".pi/extensions/mate.ts";
const tempRoots: string[] = [];
const originalHomeDir = runtimeDocumentDeps.homeDir;

beforeEach(async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acme-pi-home-"));
  tempRoots.push(home);
  runtimeDocumentDeps.homeDir = () => home;
});

afterEach(async () => {
  runtimeDocumentDeps.homeDir = originalHomeDir;
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-pi-projection-"));
  tempRoots.push(root);
  const repoPath = path.join(root, "working");
  const companionPath = path.join(root, "companion");
  await fs.mkdir(repoPath, { recursive: true });
  await fs.mkdir(companionPath, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const repository: LinkedRepository = { id: "acme", path: repoPath };
  return { repoPath, companionPath, repository };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function wrap(f: Fixture, allowedAgents: string[], runtimes?: ("claude" | "opencode" | "pi")[]) {
  return project("wrap", {
    repoPath: f.repoPath,
    companionPath: f.companionPath,
    repository: f.repository,
    config: { allowedAgents, capabilities: [] } as never,
    ...(runtimes ? { runtimes } : {}),
  });
}

const shimOf = (f: Fixture) => path.join(f.repoPath, ...SHIM_PATH.split("/"));

async function exists(candidate: string): Promise<boolean> {
  return fs.lstat(candidate).then(
    () => true,
    () => false,
  );
}

async function exclude(f: Fixture): Promise<string> {
  return fs.readFile(path.join(f.repoPath, ".git", "info", "exclude"), "utf8").catch(() => "");
}

function gitStatus(f: Fixture): string {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd: f.repoPath,
    encoding: "utf8",
  });
}

describe("the pi extension shim entry", () => {
  test("is a wrap-scope entry for pi that unwrap withdraws, placed before the OpenCode copies", () => {
    const entries = projectionEntries();
    const shim = entries.find((entry) => entry.id === ("pi-extension-shim" as never));

    expect(shim).toMatchObject({
      kind: "owned",
      path: path.join(".pi", "extensions", "mate.ts"),
      scopes: ["wrap"],
      runtime: "pi",
      removeOnUnwrap: true,
    });
    const ids = entries.map((entry) => entry.id as string);
    expect(ids.indexOf("pi-extension-shim")).toBeLessThan(ids.indexOf("opencode-companion-copies"));
    expect(ids.indexOf("pi-extension-shim")).toBeGreaterThan(
      ids.indexOf("opencode-runtime-document"),
    );
  });
});

describe("a wrap pass for pi", () => {
  test("writes the shim, hides it from Git and records it for pi", async () => {
    const f = await fixture();

    const result = await wrap(f, ["pi"], ["pi"]);

    expect(firstFailure(result.outcomes)).toBeFalsy();
    expect(await fs.readFile(shimOf(f), "utf8")).toBe(
      `export { default } from ${JSON.stringify(runtimePiExtensionEntry())};\n`,
    );
    expect(await exclude(f)).toContain("/.pi/extensions/mate.ts\n");
    expect(gitStatus(f)).not.toContain(".pi");
    expect(Object.keys(copies(await readManifest(f.repoPath), "pi"))).toEqual([SHIM_PATH]);
    const entry = result.outcomes.find((outcome) => outcome.id === ("pi-extension-shim" as never));
    expect(entry?.state).toBe("written");
    expect(entry?.runtime).toBe("pi");
  });

  test("is idempotent: the second pass reports the entry current and rewrites nothing", async () => {
    const f = await fixture();
    await wrap(f, ["pi"], ["pi"]);
    const before = await fs.stat(shimOf(f));
    const excludeBefore = await exclude(f);

    const result = await wrap(f, ["pi"], ["pi"]);

    const entry = result.outcomes.find((outcome) => outcome.id === ("pi-extension-shim" as never));
    expect(entry?.state).toBe("current");
    expect((await fs.stat(shimOf(f))).mtimeMs).toBe(before.mtimeMs);
    expect(await exclude(f)).toBe(excludeBefore);
  });

  test("a pass restricted to other runtimes leaves pi alone", async () => {
    const f = await fixture();

    await wrap(f, ["claude", "opencode", "pi"], ["claude", "opencode"]);

    expect(await exists(path.join(f.repoPath, ".pi"))).toBe(false);
  });

  test("a companion that does not allow pi gets no shim", async () => {
    const f = await fixture();

    await wrap(f, ["claude", "opencode"]);

    expect(await exists(path.join(f.repoPath, ".pi"))).toBe(false);
  });

  test("withdraws the shim once pi leaves the allowed agents", async () => {
    const f = await fixture();
    await wrap(f, ["claude", "pi"]);
    expect(await exists(shimOf(f))).toBe(true);

    await wrap(f, ["claude"]);

    expect(await exists(shimOf(f))).toBe(false);
    expect(copies(await readManifest(f.repoPath), "pi")).toEqual({});
  });

  test("leaves a shim path it did not write untouched and warns", async () => {
    const f = await fixture();
    await fs.mkdir(path.dirname(shimOf(f)), { recursive: true });
    await fs.writeFile(shimOf(f), "export default () => {};\n");

    const result = await wrap(f, ["pi"], ["pi"]);

    expect(await fs.readFile(shimOf(f), "utf8")).toBe("export default () => {};\n");
    const entry = result.outcomes.find((outcome) => outcome.id === ("pi-extension-shim" as never));
    expect(entry?.warnings?.join("\n")).toContain(SHIM_PATH);
    expect(copies(await readManifest(f.repoPath), "pi")).toEqual({});
  });

  test("describe reports the shim present after a wrap and absent after an unwrap", async () => {
    const f = await fixture();
    const presence = async () =>
      (await describeProjection(f.repoPath)).entries.find(
        (entry) => entry.id === ("pi-extension-shim" as never),
      )?.present;
    await wrap(f, ["pi"], ["pi"]);
    expect(await presence()).toBe(true);

    await unwrapWorkingRuntimeDocuments(f.repoPath);

    expect(await presence()).toBe(false);
  });
});

describe("unwrapping and cleaning up a pi-wrapped repository", () => {
  async function wrappedWithOwnPiFiles() {
    const f = await fixture();
    await fs.mkdir(path.join(f.repoPath, ".pi", "extensions"), { recursive: true });
    await fs.writeFile(path.join(f.repoPath, ".pi", "settings.json"), '{"theme":"dark"}\n');
    await fs.writeFile(path.join(f.repoPath, ".pi", "extensions", "own.ts"), "// own\n");
    await wrap(f, ["pi"], ["pi"]);
    return f;
  }

  async function ownFilesIntact(f: Fixture) {
    expect(await fs.readFile(path.join(f.repoPath, ".pi", "settings.json"), "utf8")).toBe(
      '{"theme":"dark"}\n',
    );
    expect(await fs.readFile(path.join(f.repoPath, ".pi", "extensions", "own.ts"), "utf8")).toBe(
      "// own\n",
    );
  }

  test("unwrap removes the shim and nothing else under .pi", async () => {
    const f = await wrappedWithOwnPiFiles();

    const result = await unwrapWorkingRuntimeDocuments(f.repoPath);

    expect(result.kind).toBe("unwrapped");
    expect(await exists(shimOf(f))).toBe(false);
    expect(copies(await readManifest(f.repoPath), "pi")).toEqual({});
    await ownFilesIntact(f);
  });

  test("unwrap keeps a shim the user edited", async () => {
    const f = await wrappedWithOwnPiFiles();
    await fs.writeFile(shimOf(f), "// my own extension\n");

    await unwrapWorkingRuntimeDocuments(f.repoPath);

    expect(await fs.readFile(shimOf(f), "utf8")).toBe("// my own extension\n");
    await ownFilesIntact(f);
  });

  test("working cleanup removes the shim and its exclude line, and nothing else under .pi", async () => {
    const f = await wrappedWithOwnPiFiles();

    await unproject({ repoPath: f.repoPath });

    expect(await exists(shimOf(f))).toBe(false);
    expect(await exclude(f)).not.toContain("/.pi/extensions/mate.ts");
    await ownFilesIntact(f);
  });

  test("working cleanup keeps a shim the user edited", async () => {
    const f = await wrappedWithOwnPiFiles();
    await fs.writeFile(shimOf(f), "// my own extension\n");

    await unproject({ repoPath: f.repoPath });

    expect(await fs.readFile(shimOf(f), "utf8")).toBe("// my own extension\n");
  });

  test("a repository wrapped only for pi leaves no .pi folder behind after unwrap", async () => {
    const f = await fixture();
    await wrap(f, ["pi"], ["pi"]);

    await unwrapWorkingRuntimeDocuments(f.repoPath);

    expect(await exists(path.join(f.repoPath, ".pi"))).toBe(false);
  });
});
