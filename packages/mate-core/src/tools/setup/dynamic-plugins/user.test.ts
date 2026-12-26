import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { withPathLock } from "../../../runtime/companion-lock";
import type { NpmInstallRunner } from "./install";
import { userPluginsFilePath, userPluginsWorkspaceRoot, workspacePackageRoot } from "./paths";
import { installUserPlugins, readUserLoadableEntries, readUserPlugins } from "./user";

const NOTES = "@acme/notes";
const COMPANION = { allowedAgents: [] };

const roots: string[] = [];
let savedHome: string | undefined;

async function tempDir(prefix: string): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

beforeEach(async () => {
  savedHome = process.env.HOME;
  process.env.HOME = await tempDir("user-plugins-home-");
});

afterEach(async () => {
  process.env.HOME = savedHome;
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeUserFile(text: string): Promise<void> {
  await fs.mkdir(path.dirname(userPluginsFilePath()), { recursive: true });
  await fs.writeFile(userPluginsFilePath(), text);
}

const notesEntry = (extra = "") =>
  `plugins:\n  - package: "${NOTES}"\n    version: "1.0.0"\n${extra}`;

async function registeredCompanion(): Promise<string> {
  const dir = await tempDir("user-plugins-companion-");
  await new GlobalConfigStore(path.join(process.env.HOME!, ".mate", "config.yaml")).register(dir);
  return dir;
}

const packagesOf = (read: Awaited<ReturnType<typeof readUserLoadableEntries>>) =>
  read.entries.map(({ entry }) => (entry as { package: string }).package);

describe("readUserPlugins", () => {
  test("an unknown key yields no entry and one problem naming the file", async () => {
    await writeUserFile(`${notesEntry()}extra: true\n`);

    const read = await readUserPlugins();

    expect(read.entries).toEqual([]);
    expect(read.problems).toHaveLength(1);
    expect(read.problems[0]?.message).toContain(userPluginsFilePath());
    expect(read.problems[0]?.message).toContain("extra");
  });
});

describe("readUserLoadableEntries", () => {
  test("a registered companion loads the entry", async () => {
    await writeUserFile(notesEntry());
    const dir = await registeredCompanion();
    expect(packagesOf(await readUserLoadableEntries(dir, COMPANION, []))).toEqual([NOTES]);
  });

  test("an unregistered companion yields none", async () => {
    await writeUserFile(notesEntry());
    const dir = await tempDir("user-plugins-clone-");
    expect(packagesOf(await readUserLoadableEntries(dir, COMPANION, []))).toEqual([]);
  });

  test("a symbolic link in excludedCompanions excludes its registered target", async () => {
    const dir = await registeredCompanion();
    const link = path.join(await tempDir("user-plugins-links-"), "acme-other-companion");
    await fs.symlink(dir, link);
    await writeUserFile(notesEntry(`    excludedCompanions:\n      - "${link}"\n`));

    expect(packagesOf(await readUserLoadableEntries(dir, COMPANION, []))).toEqual([]);
  });

  test("a hub yields none", async () => {
    await writeUserFile(notesEntry());
    const dir = await registeredCompanion();
    expect(packagesOf(await readUserLoadableEntries(dir, { type: "hub" }, []))).toEqual([]);
  });

  test("a committed declaration of the same package drops the user entry with a problem", async () => {
    await writeUserFile(notesEntry());
    const dir = await registeredCompanion();

    const read = await readUserLoadableEntries(
      dir,
      { plugins: [{ package: NOTES, version: "2.0.0" }] },
      [],
    );

    expect(packagesOf(read)).toEqual([]);
    expect(read.problems.map((problem) => problem.message).join("\n")).toContain("framework.yaml");
  });

  test("a local declaration of the same package drops the user entry with a problem", async () => {
    await writeUserFile(notesEntry());
    const dir = await registeredCompanion();

    const read = await readUserLoadableEntries(dir, COMPANION, [NOTES]);

    expect(packagesOf(read)).toEqual([]);
    expect(read.problems.map((problem) => problem.message).join("\n")).toContain(
      "framework.local.yaml",
    );
  });
});

function fakeNpm(fail = false): NpmInstallRunner {
  return async (workspaceRoot) => {
    if (fail) {
      await fs.rm(path.join(workspaceRoot, "node_modules"), { recursive: true, force: true });
      return { ok: false, detail: "npm error 404 @acme/notes@9.9.9" };
    }
    const { dependencies } = JSON.parse(
      await fs.readFile(path.join(workspaceRoot, "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    await fs.rm(path.join(workspaceRoot, "node_modules"), { recursive: true, force: true });
    for (const [name, version] of Object.entries(dependencies)) {
      const root = workspacePackageRoot(workspaceRoot, name);
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ name, version }));
    }
    return { ok: true };
  };
}

const installedVersion = async (name: string) =>
  (
    JSON.parse(
      await fs.readFile(
        path.join(workspacePackageRoot(userPluginsWorkspaceRoot(), name), "package.json"),
        "utf8",
      ),
    ) as { version: string }
  ).version;

const exists = (file: string) =>
  fs.access(file).then(
    () => true,
    () => false,
  );

describe("installUserPlugins", () => {
  test("a failed npm run keeps the previous tree", async () => {
    await installUserPlugins({ package: NOTES, version: "1.0.0" }, { runNpmInstall: fakeNpm() });

    const outcome = await installUserPlugins(
      { package: NOTES, version: "9.9.9" },
      { runNpmInstall: fakeNpm(true) },
    );

    expect(outcome.status).toBe("done");
    expect(outcome.status === "done" && outcome.results[0]?.status).toBe("failed");
    expect(await installedVersion(NOTES)).toBe("1.0.0");
    const siblings = await fs.readdir(path.dirname(userPluginsWorkspaceRoot()));
    expect(siblings.filter((name) => name.startsWith("user-plugins."))).toEqual([]);
  });

  test("a held lock refuses without writing plugins.yaml", async () => {
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((resolve) => (held = resolve));
    const holder = withPathLock(
      "user-plugins",
      path.join(process.env.HOME!, ".mate"),
      {},
      async () => {
        held();
        await new Promise<void>((resolve) => (release = resolve));
      },
    );
    await holding;

    const outcome = await installUserPlugins(
      { package: NOTES, version: "1.0.0" },
      { runNpmInstall: fakeNpm() },
    );
    release();
    await holder;

    expect(outcome.status).toBe("busy");
    expect(await exists(userPluginsFilePath())).toBe(false);
  });

  test("a stale lock from a crashed run does not refuse the next one", async () => {
    const home = path.join(process.env.HOME!, ".mate");
    await fs.mkdir(home, { recursive: true });
    const key = createHash("sha256")
      .update(await fs.realpath(home))
      .digest("hex")
      .slice(0, 32);
    const lock = path.join(home, "locks", "user-plugins", `${key}.lock`);
    await fs.mkdir(path.dirname(lock), { recursive: true });
    await fs.writeFile(lock, "999999999 dead-run");

    const outcome = await installUserPlugins(
      { package: NOTES, version: "1.0.0" },
      { runNpmInstall: fakeNpm() },
    );

    expect(outcome.status).toBe("done");
  });

  test("a tree left by a run that died between its renames is put back", async () => {
    await installUserPlugins({ package: NOTES, version: "1.0.0" }, { runNpmInstall: fakeNpm() });
    await fs.rename(userPluginsWorkspaceRoot(), `${userPluginsWorkspaceRoot()}.old-424242`);

    const outcome = await installUserPlugins(null, { runNpmInstall: fakeNpm(true) });

    expect(outcome.status).toBe("done");
    expect(await installedVersion(NOTES)).toBe("1.0.0");
    const siblings = await fs.readdir(path.dirname(userPluginsWorkspaceRoot()));
    expect(siblings.filter((name) => name.startsWith("user-plugins."))).toEqual([]);
  });

  test("without a package, a removed entry is pruned", async () => {
    await installUserPlugins({ package: NOTES, version: "1.0.0" }, { runNpmInstall: fakeNpm() });
    await writeUserFile("plugins: []\n");

    const outcome = await installUserPlugins(null, { runNpmInstall: fakeNpm() });

    expect(outcome.status).toBe("done");
    expect(await exists(workspacePackageRoot(userPluginsWorkspaceRoot(), NOTES))).toBe(false);
  });
});
