import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import type { InstallPlan } from "../../lib/install";
import { GlobalConfigStore } from "../../lib/orchestrator/global-config-store";
import {
  userPluginsFilePath,
  userPluginsWorkspaceRoot,
  workspacePackageRoot,
} from "../../tools/setup/dynamic-plugins/paths";
import { runInstallCommand } from "./install";

const STUBBED_INSTALLERS = {
  inspectPlan: async (plan: InstallPlan) => ({ ...plan, requirements: [], deferred: [] }),
  runPlan: async () => ({ ok: true, results: [] }),
};

const originalHome = process.env.HOME;
const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
let home: string;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-install-frozen-"));
  process.env.HOME = home;
});

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true });
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
  else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
});

test("frozen mode writes the checkout's plugin-generated files and leaves the lockfile untouched", async () => {
  const companion = path.join(home, "companion");
  await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
  await fs.mkdir(path.join(companion, ".mate", "plugins"), { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mate", "config", "framework.yaml"),
    JSON.stringify({ packageManagers: [], capabilities: [] }),
  );
  const lockFile = path.join(companion, ".mate", "plugins", "package-lock.json");
  const lock = '{"lockfileVersion":3,"packages":{}}\n';
  await fs.writeFile(lockFile, lock);
  process.env.MATE_ARTIFACT_PATH = companion;
  const before = await fs.readdir(companion);

  expect(
    await runInstallCommand(["--yes", "--frozen-plugins"], companion, STUBBED_INSTALLERS),
  ).toBe(true);

  expect((await fs.readdir(companion)).length).toBeGreaterThan(before.length);
  expect(await fs.readFile(lockFile, "utf8")).toBe(lock);
});

test("frozen mode imports no user plugin while plugins.yaml declares an unavailable one", async () => {
  const companion = path.join(home, "companion");
  await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
  await fs.mkdir(path.join(companion, ".mate", "plugins"), { recursive: true });
  await fs.writeFile(
    path.join(companion, ".mate", "config", "framework.yaml"),
    JSON.stringify({ packageManagers: [], capabilities: [] }),
  );
  await fs.writeFile(
    path.join(companion, ".mate", "plugins", "package-lock.json"),
    '{"lockfileVersion":3,"packages":{}}\n',
  );
  process.env.MATE_ARTIFACT_PATH = companion;
  await new GlobalConfigStore(path.join(home, ".mate", "config.yaml")).register(companion);
  await fs.mkdir(path.dirname(userPluginsFilePath()), { recursive: true });
  await fs.writeFile(
    userPluginsFilePath(),
    [
      "plugins:",
      '  - package: "@acme/notes"',
      '    version: "1.0.0"',
      '  - package: "@acme/unavailable"',
      '    version: "1.0.0"',
      "",
    ].join("\n"),
  );
  const marker = path.join(home, "notes-imported");
  const root = workspacePackageRoot(userPluginsWorkspaceRoot(), "@acme/notes");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "@acme/notes", version: "1.0.0", type: "module", main: "index.js" }),
  );
  await fs.writeFile(
    path.join(root, "index.js"),
    `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");
export default () => ({ id: "acme-notes", kind: "capability", label: "n", description: "n",
  defaultSelected: false, isEnabled: () => true, apply: async () => {}, teardown: async () => {} });`,
  );

  expect(
    await runInstallCommand(["--yes", "--frozen-plugins"], companion, STUBBED_INSTALLERS),
  ).toBe(true);

  await expect(fs.access(marker)).rejects.toMatchObject({ code: "ENOENT" });
});
