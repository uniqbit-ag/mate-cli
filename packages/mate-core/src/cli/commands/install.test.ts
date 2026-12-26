import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { InstallPlan } from "../../lib/install";
import { GlobalConfigStore } from "../../lib/orchestrator/global-config-store";
import {
  userPluginsFilePath,
  userPluginsWorkspaceRoot,
  workspacePackageRoot,
} from "../../tools/setup/dynamic-plugins/paths";
import { runInstallCommand } from "./install";

describe("runInstallCommand", () => {
  const originalHome = process.env.HOME;
  const originalPath = process.env.PATH;
  const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
  let home: string;
  let stderr: string[];
  let originalWrite: typeof process.stderr.write;

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-install-command-"));
    process.env.HOME = home;
    process.env.PATH = path.join(home, "empty-bin");
    process.env.MATE_ARTIFACT_PATH = "";
    stderr = [];
    originalWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write;
  });

  afterEach(async () => {
    process.stderr.write = originalWrite;
    await fs.rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
    else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  });

  test("refuses a non-TTY install without --yes before running installers", async () => {
    await runInstallCommand([], home);
    expect(process.exitCode).toBe(1);
    expect(stderr.join(" ")).toContain("mate install --yes");
    await expect(fs.access(path.join(home, ".mate", "install-state.yaml"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  async function companionWithPlugin(): Promise<string> {
    const companion = path.join(home, "companion");
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      JSON.stringify({ plugins: [{ package: "@acme/reader", version: "^1.0.0" }] }),
    );
    process.env.MATE_ARTIFACT_PATH = companion;
    return companion;
  }

  test("a companion without framework.yaml fails the command and stays unchanged", async () => {
    const companion = path.join(home, "companion");
    await fs.mkdir(companion);
    process.env.MATE_ARTIFACT_PATH = companion;

    expect(await runInstallCommand(["--yes"])).toBe(false);

    expect(process.exitCode).toBe(1);
    expect(stderr.join("")).toContain("mate companion setup");
    expect(await fs.readdir(companion)).toEqual([]);
  });

  test("a declared plugin that fails to install fails the command before state is recorded", async () => {
    await companionWithPlugin();
    expect(await runInstallCommand(["--yes"])).toBe(false);
    expect(process.exitCode).toBe(1);
    const output = stderr.join("");
    expect(output).toContain("Install incomplete · 1 failed");
    expect(output).toContain("✗ plugin @acme/reader");
    expect(output).toContain("Then re-run: mate install");
    await expect(fs.access(path.join(home, ".mate", "install-state"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  test("a companion that declares no plugin keeps a user plugin's hook group", async () => {
    const companion = path.join(home, "companion");
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      JSON.stringify({ allowedAgents: ["claude"], packageManagers: [], capabilities: [] }),
    );
    process.env.MATE_ARTIFACT_PATH = companion;
    await new GlobalConfigStore(path.join(home, ".mate", "config.yaml")).register(companion);
    await fs.mkdir(path.dirname(userPluginsFilePath()), { recursive: true });
    await fs.writeFile(
      userPluginsFilePath(),
      'plugins:\n  - package: "@acme/notes"\n    version: "1.0.0"\n',
    );
    const root = workspacePackageRoot(userPluginsWorkspaceRoot(), "@acme/notes");
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, "package.json"),
      JSON.stringify({ name: "@acme/notes", version: "1.0.0", type: "module", main: "index.js" }),
    );
    await fs.writeFile(
      path.join(root, "index.js"),
      `export default () => ({ id: "acme-notes", kind: "capability", label: "Acme Notes",
  description: "fixture", defaultSelected: false, isEnabled: () => false,
  apply: async () => {}, teardown: async () => {},
  getRuntimeContributions: () => ({ claude: { hookGroups: [{ event: "PreToolUse",
    marker: "acme-notes-hook.sh",
    group: { matcher: "Bash", hooks: [{ type: "command", command: "acme-notes-hook.sh" }] } }] } }) });`,
    );

    const ok = await runInstallCommand(["--yes"], companion, {
      inspectPlan: async (plan: InstallPlan) => ({ ...plan, requirements: [], deferred: [] }),
      runPlan: async () => ({ ok: true, results: [] }),
    });

    expect(ok).toBe(true);
    expect(
      await fs.readFile(path.join(companion, ".claude", "settings.local.json"), "utf8"),
    ).toContain("acme-notes-hook.sh");
  });

  test("frozen mode refuses an absent lockfile before npm runs", async () => {
    await companionWithPlugin();
    expect(await runInstallCommand(["--yes", "--frozen-plugins"])).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(stderr.join(" ")).toContain("frozen plugin install refused");
  });
});
