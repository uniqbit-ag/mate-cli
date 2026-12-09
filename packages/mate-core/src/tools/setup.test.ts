import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { parse as parseYaml } from "yaml";

import { FRAMEWORK_NAME } from "../framework";
import { ConfigStore } from "../lib/orchestrator/config-store";
import { GlobalConfigStore } from "../lib/orchestrator/global-config-store";
import { writeRepoLocalRegistryEntry } from "../lib/orchestrator/repository-link";
import { project } from "../lib/orchestrator/working-repo-projection";
import { openSpecCliDeps } from "../lib/openspec-cli";
import { toolVersion } from "../lib/tool-manifest";
import { MATE_SPECS_RULE, OPENSPEC_SKILLS } from "./setup/capabilities/openspec";
import { MATE_CORE_SKILLS, MATE_OPENSPEC_SKILLS, MATE_SKILLS } from "./setup/mate";
import { TOKENSAVE_STORE_DIR, tokensaveDeps } from "./setup/capabilities/tokensave";
import {
  applySetupCompatibilities,
  createUvPluginForTest,
  executeSetup,
  mateManagedSkillNames,
  syncCompanionFiles,
  updateProjectGitignore,
  type SetupProgress,
} from "./setup";
import type { CapabilityPlugin, Plugin, SetupContext } from "./setup/plugin";

const tempRoots: string[] = [];

// Guard stubs: executeSetup runs apply or teardown for every capability, and the
// rtk/tokensave handlers shell out to whatever binary is on PATH (`rtk init -g`
// edits the developer's real global agent config).
// Shadow both binaries for the whole file so no test can reach the real ones.
// Restored in afterAll: Bun runs every test file in one process, so a leaked
// stub `tokensave` breaks later files that start a real `tokensave serve`.
const pathBeforeGuard = process.env.PATH;
const prefetchBeforeFile = process.env.MATE_DISABLE_OPENCODE_PLUGIN_PREFETCH;
const guardBinDir = mkdtempSync(path.join(os.tmpdir(), "mate-setup-guard-bin-"));
mkdirSync(guardBinDir, { recursive: true });
for (const name of ["rtk", "tokensave"]) {
  const stubPath = path.join(guardBinDir, name);
  writeFileSync(stubPath, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(stubPath, 0o755);
}
process.env.PATH = `${guardBinDir}${path.delimiter}${process.env.PATH ?? ""}`;

const originalPath = process.env.PATH;

// Setup would otherwise pre-fetch the pinned OpenCode plugin package into the
// developer's real OpenCode cache via npm.
process.env.MATE_DISABLE_OPENCODE_PLUGIN_PREFETCH = "1";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function makeExecutable(dir: string, name: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, "#!/bin/sh\nexit 0\n", "utf8");
  await fs.chmod(filePath, 0o755);
  return filePath;
}

async function installOpenSpecStub(root: string): Promise<void> {
  const binDir = path.join(root, "bin");
  const stubPath = path.join(binDir, "openspec");
  const source = [
    "#!/usr/bin/env bun",
    'import fs from "node:fs";',
    'import path from "node:path";',
    "const args = process.argv.slice(2);",
    "const skills = ['openspec-explore', 'openspec-propose', 'openspec-apply-change', 'openspec-archive-change'];",
    "const runtimeDirs = { claude: '.claude', agents: '.agents', opencode: '.opencode' };",
    "const command = args[0];",
    "const targetPath = args[args.length - 1];",
    "if (command === 'init') {",
    "  const toolsArg = args[args.indexOf('--tools') + 1] ?? '';",
    "  for (const tool of toolsArg.split(',').filter(Boolean)) {",
    "    const runtimeDir = runtimeDirs[tool];",
    "    if (!runtimeDir) continue;",
    "    for (const skill of skills) {",
    "      const skillDir = path.join(targetPath, runtimeDir, 'skills', skill);",
    "      fs.mkdirSync(skillDir, { recursive: true });",
    "      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), `${tool}:${skill}\\n`);",
    "    }",
    "    if (tool === 'agents') fs.writeFileSync(path.join(targetPath, '.agents', 'skills', '.openspec-target'), 'agents\\n');",
    "    if (tool === 'opencode') {",
    "      fs.mkdirSync(path.join(targetPath, '.opencode', 'commands'), { recursive: true });",
    "      fs.writeFileSync(path.join(targetPath, '.opencode', 'commands', 'opsx-propose.md'), 'opsx\\n');",
    "    }",
    "  }",
    "  process.exit(0);",
    "}",
    "if (command === 'update') { process.exit(0); }",
    "process.exit(1);",
    "",
  ].join("\n");

  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(stubPath, source, "utf8");
  await fs.chmod(stubPath, 0o755);
  openSpecCliDeps.locate = () => ({ bin: stubPath });
  // Sibling stubs (graphify, rtk) placed in the same directory are found on PATH.
  process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
}

const originalOpenSpecCliDeps = { ...openSpecCliDeps };

afterEach(async () => {
  process.env.PATH = originalPath;
  Object.assign(openSpecCliDeps, originalOpenSpecCliDeps);
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

afterAll(async () => {
  process.env.PATH = pathBeforeGuard;
  if (prefetchBeforeFile === undefined) delete process.env.MATE_DISABLE_OPENCODE_PLUGIN_PREFETCH;
  else process.env.MATE_DISABLE_OPENCODE_PLUGIN_PREFETCH = prefetchBeforeFile;
  await fs.rm(guardBinDir, { recursive: true, force: true });
});

describe("executeSetup", () => {
  test("refuses linked working repositories before creating local config", async () => {
    const root = await makeTempDir("mate-setup-refusal-");
    const companionPath = path.join(root, "companion");
    const repositoryPath = path.join(root, "working");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );

    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repositoryPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repositoryPath,
      companionPath,
      { id: "app", path: repositoryPath },
      "git",
    );
    await globalConfigStore.register(companionPath);

    await expect(executeSetup({}, { cwd: repositoryPath, globalConfigStore })).rejects.toThrow(
      /linked working repo `app`/,
    );

    await expect(
      fs.readFile(
        path.join(repositoryPath, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
        "utf8",
      ),
    ).resolves.toContain("type: working");
    await expect(fs.access(path.join(repositoryPath, ".claude"))).rejects.toThrow();
  });

  test("sets up a hub root with providers only, writing no guidance", async () => {
    const root = await makeTempDir("mate-setup-hub-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    const configDir = path.join(root, `.${FRAMEWORK_NAME}`, "config");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, "framework.yaml"),
      [
        "type: hub",
        "allowedAgents: [claude, opencode]",
        "packageManagers: []",
        "capabilities: []",
        "migrations: [rtk-capability-split-v1]",
        "hub:",
        "  companions: []",
        "",
      ].join("\n"),
    );

    const { config } = await executeSetup(
      { allowedAgents: ["claude", "opencode"] },
      { cwd: root, globalConfigStore },
    );

    expect(config.type).toBe("hub");
    await fs.access(path.join(root, ".claude", "settings.local.json"));
    await expect(fs.access(path.join(root, "AGENTS.md"))).rejects.toThrow();
    await expect(fs.access(path.join(root, "CLAUDE.md"))).rejects.toThrow();
    await expect(fs.access(path.join(root, `.${FRAMEWORK_NAME}`, "README.md"))).rejects.toThrow();
  });

  test("a companion nested below a hub root still sets up", async () => {
    const root = await makeTempDir("mate-setup-hub-member-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    const hubConfigDir = path.join(root, `.${FRAMEWORK_NAME}`, "config");
    await fs.mkdir(hubConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(hubConfigDir, "framework.yaml"),
      ["type: hub", "hub:", "  companions: []", ""].join("\n"),
    );
    const memberPath = path.join(root, "companions", "app");
    const memberConfigDir = path.join(memberPath, `.${FRAMEWORK_NAME}`, "config");
    await fs.mkdir(memberConfigDir, { recursive: true });
    await fs.writeFile(
      path.join(memberConfigDir, "framework.yaml"),
      [
        "type: companion",
        "allowedAgents: []",
        "packageManagers: [bun]",
        "capabilities: []",
        "migrations: [rtk-capability-split-v1]",
        "",
      ].join("\n"),
    );

    const { config } = await executeSetup({}, { cwd: memberPath, globalConfigStore });

    expect(config.type).toBe("companion");
    await expect(
      fs.readFile(path.join(memberConfigDir, "framework.yaml"), "utf8"),
    ).resolves.toContain("type: companion");
  });

  test("reports its phases through the progress reporter", async () => {
    const root = await makeTempDir("mate-setup-progress-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    const configDir = path.join(root, `.${FRAMEWORK_NAME}`, "config");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(
      path.join(configDir, "framework.yaml"),
      [
        "type: companion",
        "allowedAgents: []",
        "packageManagers: [bun]",
        "capabilities: []",
        "migrations: [rtk-capability-split-v1]",
        "",
      ].join("\n"),
    );
    const phases: string[] = [];
    const progress: SetupProgress = {
      async step(_id, label, fn) {
        phases.push(label);
        return fn();
      },
    };

    await executeSetup({}, { cwd: root, globalConfigStore, progress });

    // No plugins are declared, so there is no install phase.
    expect(phases).toEqual(["Applying capabilities", "Registering companion"]);
  });

  test("removes the global RTK integration only when setup ends its use", async () => {
    const root = await makeTempDir("mate-setup-rtk-transition-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);
    const log = path.join(root, "rtk.log");
    await fs.writeFile(path.join(root, "bin", "rtk"), `#!/bin/sh\necho "$*" >> "${log}"\n`, {
      mode: 0o755,
    });
    const uninstalls = async () =>
      (await fs.readFile(log, "utf8")).split("\n").filter((line) => line.includes("--uninstall"));
    const setup = (capabilities: { name: string }[]) =>
      executeSetup({ allowedAgents: ["claude"], capabilities }, { cwd: root, globalConfigStore });

    await setup([{ name: "rtk" }]);
    expect(await uninstalls()).toEqual([]);

    await syncCompanionFiles(root, {
      allowedAgents: ["claude"],
      packageManagers: ["bun"],
      capabilities: [],
    });
    expect(await uninstalls()).toEqual([]);

    await setup([]);
    expect(await uninstalls()).toEqual(["init -g --uninstall"]);
  });

  test("replaces saved providers and capabilities with the selected set", async () => {
    const root = await makeTempDir("mate-setup-replace-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    await executeSetup(
      {
        allowedAgents: ["claude", "opencode"],
        capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
      },
      { cwd: root, globalConfigStore },
    );

    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
        git: "default",
      },
      { cwd: root, globalConfigStore },
    );

    const config = await fs.readFile(
      path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
      "utf8",
    );
    expect(config).toContain("allowedAgents:");
    expect(config).not.toContain("- opencode");
    expect(config).not.toContain("react-doctor");
  });

  test("installs the tokensave binary at setup without indexing linked repos", async () => {
    const companionRoot = await makeTempDir("mate-setup-tokensave-linked-companion-");
    const workingRepoRoot = await makeTempDir("mate-setup-tokensave-linked-working-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(companionRoot, "home", ".mate", "config.yaml"),
    );
    await writeRepoLocalRegistryEntry(
      workingRepoRoot,
      companionRoot,
      { id: "app", path: workingRepoRoot },
      "git",
    );

    const originalRun = tokensaveDeps.run;
    const originalRunCommand = tokensaveDeps.runCommand;
    const originalIsCommandOnPath = tokensaveDeps.isCommandOnPath;
    const originalPathValue = tokensaveDeps.pathValue;
    const originalPlatform = tokensaveDeps.platform;
    const versionChecks: string[] = [];
    const installCalls: Array<{ command: string; args: string[] }> = [];

    const runMock = mock((args: string[], _cwd: string) => {
      if (args[0] === "--version") {
        versionChecks.push(args[0]);
        return { ok: versionChecks.length > 1, stderr: "", stdout: "" };
      }
      return { ok: true, stderr: "", stdout: "" };
    });
    const runCommandMock = mock(async (command: string, args: string[]) => {
      installCalls.push({ command, args });
    });
    tokensaveDeps.run = runMock;
    tokensaveDeps.runCommand = runCommandMock;
    tokensaveDeps.isCommandOnPath = (command) => command === "brew";
    tokensaveDeps.pathValue = () => "/opt/homebrew/bin";
    tokensaveDeps.platform = () => "darwin";

    try {
      await executeSetup(
        {
          allowedAgents: ["claude"],
          capabilities: [{ name: "tokensave" }],
        },
        { cwd: companionRoot, globalConfigStore },
      );

      // Setup installs the binary once, companion-scoped. It does NOT fan out to linked
      // repos or build any graph — indexing is deferred to `mate cap index`.
      expect(installCalls).toEqual([
        {
          command: "brew",
          args: ["install", "aovestdipaperino/tap/tokensave"],
        },
      ]);
      expect(runMock.mock.calls.map((call) => [call[0][0], call[1]])).toEqual([
        ["--version", companionRoot],
        ["--version", companionRoot],
        ["install", companionRoot],
      ]);
      await expect(fs.access(path.join(workingRepoRoot, TOKENSAVE_STORE_DIR))).rejects.toThrow();
    } finally {
      tokensaveDeps.run = originalRun;
      tokensaveDeps.runCommand = originalRunCommand;
      tokensaveDeps.isCommandOnPath = originalIsCommandOnPath;
      tokensaveDeps.pathValue = originalPathValue;
      tokensaveDeps.platform = originalPlatform;
    }
  });

  test(
    "rerun setup removes deselected framework-managed artifacts",
    async () => {
      const root = await makeTempDir("mate-setup-teardown-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);

      await executeSetup(
        {
          allowedAgents: ["claude", "opencode"],
          capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await fs.access(path.join(root, ".claude", "skills", "mate-react-doctor", "SKILL.md"));
      await expect(fs.access(path.join(root, ".mate", "bin", "openspec"))).rejects.toThrow();

      await executeSetup(
        {
          allowedAgents: ["claude"],
          capabilities: [{ name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await expect(fs.access(path.join(root, ".mate", "bin", "openspec"))).rejects.toThrow();
      await expect(fs.access(path.join(root, ".opencode", "bin", "openspec"))).rejects.toThrow();
      await expect(fs.access(path.join(root, ".claude", "bin", "openspec"))).rejects.toThrow();
      await expect(fs.access(path.join(root, ".opencode"))).rejects.toThrow();
      await expect(fs.access(path.join(root, ".agents"))).rejects.toThrow();
    },
    { timeout: 20000 },
  );

  test(
    "setup deploys mate-react-doctor skill to .claude and the shared .agents root",
    async () => {
      const root = await makeTempDir("mate-setup-skill-dirs-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );

      await executeSetup(
        {
          allowedAgents: ["claude", "opencode"],
          capabilities: [{ name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await fs.access(path.join(root, ".claude", "skills", "mate-react-doctor", "SKILL.md"));
      await fs.access(path.join(root, ".agents", "skills", "mate-react-doctor", "SKILL.md"));
      await expect(fs.access(path.join(root, ".opencode", "skills"))).rejects.toThrow();
    },
    { timeout: 30000 },
  );

  test("setup deploys Mate skills with their OpenSpec references and no OpenSpec output", async () => {
    const root = await makeTempDir("mate-setup-openspec-skill-dirs-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    await executeSetup(
      {
        allowedAgents: ["claude", "opencode"],
        capabilities: [{ name: "openspec" }],
      },
      { cwd: root, globalConfigStore },
    );

    for (const runtimeDir of [".claude", ".agents"]) {
      const skills = path.join(root, runtimeDir, "skills");
      await fs.access(
        path.join(skills, "mate-explore-change", "references", "openspec-explore.md"),
      );
      await fs.access(
        path.join(skills, "mate-propose-change", "references", "openspec-update-change.md"),
      );
      await fs.access(path.join(skills, "mate-propose-change", "references", "mate-revise.md"));
      await fs.access(
        path.join(skills, "mate-apply-change", "references", "mate-compact-apply.md"),
      );
      for (const skill of ["mate-grill-me", "mate-domain-modeling"]) {
        await fs.access(path.join(skills, skill, "SKILL.md"));
      }
      await expect(fs.access(path.join(skills, "mate-update-change"))).rejects.toThrow();
      expect((await fs.readdir(skills)).filter((name) => name.includes("openspec"))).toEqual([]);
    }
    await expect(fs.access(path.join(root, ".claude", "commands", "opsx"))).rejects.toThrow();
    await expect(fs.access(path.join(root, ".opencode", "commands"))).rejects.toThrow();
    await expect(fs.access(path.join(root, ".opencode", "skills"))).rejects.toThrow();
  });

  test("Mate stage skills not deployed to agent dir when that agent is not in allowedAgents", async () => {
    const root = await makeTempDir("mate-setup-openspec-skip-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
        git: "default",
      },
      { cwd: root, globalConfigStore },
    );

    await fs.access(path.join(root, ".claude", "skills", "mate-explore-change", "SKILL.md"));
    await expect(fs.access(path.join(root, ".agents"))).rejects.toThrow();
    await expect(fs.access(path.join(root, ".opencode", "skills"))).rejects.toThrow();
  });

  test(
    "rerun setup removes openspec skills from all tool dirs when capability removed",
    async () => {
      const root = await makeTempDir("mate-setup-openspec-teardown-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);

      await executeSetup(
        {
          allowedAgents: ["claude", "opencode"],
          capabilities: [{ name: "openspec" }],
        },
        { cwd: root, globalConfigStore },
      );

      await executeSetup(
        { allowedAgents: ["claude", "opencode"], capabilities: [] },
        { cwd: root, globalConfigStore },
      );

      for (const skill of [
        "openspec-explore",
        "openspec-propose",
        "openspec-apply-change",
        "openspec-archive-change",
      ]) {
        await expect(fs.access(path.join(root, ".claude", "skills", skill))).rejects.toThrow();
        await expect(fs.access(path.join(root, ".agents", "skills", skill))).rejects.toThrow();
        await expect(fs.access(path.join(root, ".opencode", "skills", skill))).rejects.toThrow();
      }
    },
    { timeout: 10000 },
  );

  test(
    "rerun setup removes react-doctor skills and hook from all tool dirs when capability removed",
    async () => {
      const root = await makeTempDir("mate-setup-reactdoctor-teardown-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );

      await executeSetup(
        {
          allowedAgents: ["claude", "opencode"],
          capabilities: [{ name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await executeSetup(
        { allowedAgents: ["claude", "opencode"], capabilities: [] },
        { cwd: root, globalConfigStore },
      );

      await expect(
        fs.access(path.join(root, ".claude", "skills", "mate-react-doctor")),
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(root, ".agents", "skills", "mate-react-doctor")),
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(root, ".claude", "hooks", "react-doctor.sh")),
      ).rejects.toThrow();

      try {
        const settings = JSON.parse(
          await fs.readFile(path.join(root, ".claude", "settings.local.json"), "utf8"),
        ) as Record<string, unknown>;
        expect((settings.hooks as Record<string, unknown>)?.Stop).toBeUndefined();
      } catch (error) {
        expect((error as NodeJS.ErrnoException).code).toBe("ENOENT");
      }
    },
    { timeout: 10000 },
  );

  test("removing the last capability leaves only Mate's general skills", async () => {
    const root = await makeTempDir("mate-setup-prune-skills-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
      },
      { cwd: root, globalConfigStore },
    );

    await executeSetup(
      { allowedAgents: ["claude"], capabilities: [] },
      { cwd: root, globalConfigStore },
    );

    expect((await fs.readdir(path.join(root, ".claude", "skills"))).toSorted()).toEqual(
      [...MATE_CORE_SKILLS].toSorted(),
    );
  });

  test(
    "setup with claude then without claude leaves no .claude directory",
    async () => {
      const root = await makeTempDir("mate-teardown-claude-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);

      await executeSetup(
        {
          allowedAgents: ["claude"],
          capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await fs.access(path.join(root, ".claude", "skills", "mate-react-doctor", "SKILL.md"));
      await fs.access(path.join(root, ".claude", "skills", "mate-explore-change", "SKILL.md"));

      await executeSetup(
        {
          allowedAgents: [],
          capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await expect(fs.access(path.join(root, ".claude"))).rejects.toThrow();
    },
    { timeout: 10000 },
  );

  test(
    "setup with opencode then without opencode removes managed skills from every root",
    async () => {
      const root = await makeTempDir("mate-teardown-opencode-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);

      await executeSetup(
        {
          allowedAgents: ["opencode"],
          capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await fs.access(path.join(root, ".agents", "skills", "mate-react-doctor", "SKILL.md"));
      await fs.access(path.join(root, ".agents", "skills", "mate-explore-change", "SKILL.md"));
      await expect(fs.access(path.join(root, ".opencode", "skills"))).rejects.toThrow();
      const setupConfig = await fs.readFile(path.join(root, ".opencode", "opencode.json"), "utf8");
      /** Committed config: the plugin root reaches OpenCode through the launch overlay instead. */
      expect(setupConfig).not.toContain("mate-opencode-plugin");
      await expect(fs.access(path.join(root, ".opencode", "tui.json"))).rejects.toThrow();
      // Guidance is delivered via the launch environment; setup writes no
      // guidance file and copies no plugin sources.
      await expect(
        fs.access(path.join(root, ".opencode", ".mate-guidance.json")),
      ).rejects.toThrow();
      await expect(fs.access(path.join(root, ".opencode", "plugins"))).rejects.toThrow();

      await executeSetup(
        {
          allowedAgents: [],
          capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
        },
        { cwd: root, globalConfigStore },
      );

      await expect(
        fs.access(path.join(root, ".agents", "skills", "mate-react-doctor")),
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(root, ".agents", "skills", "mate-explore-change")),
      ).rejects.toThrow();
      await expect(
        fs.access(path.join(root, ".agents", "skills", "mate-grill-me")),
      ).rejects.toThrow();
      await expect(fs.access(path.join(root, ".opencode", "skills"))).rejects.toThrow();
    },
    { timeout: 10000 },
  );

  test(
    "sync and teardown strip legacy Mate plugin references and keep user plugins",
    async () => {
      const root = await makeTempDir("mate-opencode-legacy-refs-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);
      const configPath = path.join(root, ".opencode", "opencode.json");
      const legacy = [
        "@uniqbit/mate-opencode-plugin@0.18.0",
        "@uniqbit/mate-opencode-plugin",
        "/opt/acme/.mate/plugins/.local/node_modules/@uniqbit/mate-opencode-plugin",
      ];
      const writeLegacyConfig = async () => {
        await fs.mkdir(path.dirname(configPath), { recursive: true });
        await fs.writeFile(
          configPath,
          JSON.stringify({ plugins: [...legacy, "opencode-acme-plugin"], theme: "acme" }) + "\n",
          "utf8",
        );
      };

      await writeLegacyConfig();
      await executeSetup(
        { allowedAgents: ["opencode"], capabilities: [{ name: "openspec" }] },
        { cwd: root, globalConfigStore },
      );
      expect(JSON.parse(await fs.readFile(configPath, "utf8")).plugins).toEqual([
        "opencode-acme-plugin",
      ]);

      await writeLegacyConfig();
      await executeSetup(
        { allowedAgents: [], capabilities: [{ name: "openspec" }] },
        { cwd: root, globalConfigStore },
      );
      const tornDown = JSON.parse(await fs.readFile(configPath, "utf8"));
      expect(tornDown.plugins).toEqual(["opencode-acme-plugin"]);
      expect(tornDown.theme).toBe("acme");
    },
    { timeout: 10000 },
  );

  test(
    "setup migrates earlier-layout .opencode/skills to the shared root and keeps unmanaged trees",
    async () => {
      const root = await makeTempDir("mate-setup-legacy-migrate-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);

      const legacyRoot = path.join(root, ".opencode", "skills");
      for (const skill of ["openspec-explore", "mate-grill-me", "react-doctor", "acme-local"]) {
        await fs.mkdir(path.join(legacyRoot, skill), { recursive: true });
        await fs.writeFile(path.join(legacyRoot, skill, "SKILL.md"), "legacy", "utf8");
      }
      const thirdParty = path.join(root, ".agents", "skills", "acme-skill", "SKILL.md");
      await fs.mkdir(path.dirname(thirdParty), { recursive: true });
      await fs.writeFile(thirdParty, "acme", "utf8");

      const config = {
        allowedAgents: ["opencode"],
        capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
      };
      await executeSetup(config, { cwd: root, globalConfigStore });

      expect((await fs.readdir(legacyRoot)).toSorted()).toEqual(["acme-local"]);
      for (const skill of ["mate-explore-change", "mate-grill-me", "mate-react-doctor"]) {
        await fs.access(path.join(root, ".agents", "skills", skill, "SKILL.md"));
      }
      await expect(fs.readFile(thirdParty, "utf8")).resolves.toBe("acme");

      const snapshot = async () =>
        Promise.all(
          (await fs.readdir(path.join(root, ".agents", "skills"), { recursive: true }))
            .toSorted()
            .map(async (entry) => {
              const full = path.join(root, ".agents", "skills", entry);
              const stat = await fs.stat(full);
              return stat.isFile() ? `${entry}:${await fs.readFile(full, "utf8")}` : entry;
            }),
        );
      const first = await snapshot();
      await executeSetup(config, { cwd: root, globalConfigStore });
      expect(await snapshot()).toEqual(first);
    },
    { timeout: 20000 },
  );

  test(
    "launch-time sync restores OpenCode package references without removing unrelated files",
    { timeout: 10000 },
    async () => {
      const root = await makeTempDir("mate-opencode-sync-");
      const globalConfigStore = new GlobalConfigStore(
        path.join(root, "home", ".mate", "config.yaml"),
      );
      await installOpenSpecStub(root);

      const { config } = await executeSetup(
        {
          allowedAgents: ["opencode"],
          capabilities: [{ name: "openspec" }],
        },
        { cwd: root, globalConfigStore },
      );

      const legacyPluginPath = path.join(root, ".opencode", "plugins", "mate-companion.ts");
      const legacySessionBannerPluginPath = path.join(
        root,
        ".opencode",
        "plugins",
        "mate-session-banner.tsx",
      );
      const userPluginPath = path.join(root, ".opencode", "plugins", "custom.ts");
      const configPath = path.join(root, ".opencode", "opencode.json");
      const tuiConfigPath = path.join(root, ".opencode", "tui.json");
      const guidancePath = path.join(root, ".opencode", ".mate-guidance.json");
      const packagePath = path.join(root, ".opencode", "package.json");
      const userFilePath = path.join(root, ".opencode", "user-notes.txt");
      const dependencyDir = path.join(root, ".opencode", "node_modules", "left-alone");

      // Simulate a companion from the copied-plugin era plus user content.
      await fs.mkdir(path.dirname(legacyPluginPath), { recursive: true });
      await fs.writeFile(legacyPluginPath, "legacy copied plugin\n", "utf8");
      await fs.writeFile(legacySessionBannerPluginPath, "legacy\n", "utf8");
      await fs.writeFile(userPluginPath, "user plugin\n", "utf8");
      await fs.writeFile(guidancePath, '{"version":1}\n', "utf8");
      await fs.writeFile(
        path.join(root, ".opencode", ".mate-runtime.json"),
        '{"version":5}\n',
        "utf8",
      );
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            instructions: ["./custom.md"],
            compaction: { preserve_recent_tokens: 999, reserved: 20000, prune: true },
            tool_output: { max_lines: 10 },
            plugin: ["./plugins/custom.ts", "@uniqbit/mate-opencode-plugin@0.0.1"],
            mcp: {
              custom: {
                type: "local",
                command: ["tokensave", "serve"],
                enabled: true,
                timeout: 30000,
              },
            },
            permission: { bash: { "git status *": "allow" } },
            tools: { websearch: false },
            skills: { paths: ["../team-skills"] },
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      await fs.writeFile(
        tuiConfigPath,
        JSON.stringify(
          {
            $schema: "https://opencode.ai/tui.json",
            plugin: ["./plugins/mate-companion-tui.tsx", "user-tui-plugin"],
            theme: "user-theme",
          },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      await fs.writeFile(
        packagePath,
        JSON.stringify(
          { dependencies: { "@opentui/solid": "^0.3.4", "user-dep": "^1.0.0" } },
          null,
          2,
        ) + "\n",
        "utf8",
      );
      await fs.writeFile(userFilePath, "keep me\n", "utf8");
      await fs.mkdir(dependencyDir, { recursive: true });

      await syncCompanionFiles(root, config);

      // Legacy copied Mate plugin files are removed, user plugins preserved.
      await expect(fs.access(legacyPluginPath)).rejects.toThrow();
      await expect(fs.access(legacySessionBannerPluginPath)).rejects.toThrow();
      await expect(fs.readFile(userPluginPath, "utf8")).resolves.toBe("user plugin\n");

      const mergedConfig = JSON.parse(await fs.readFile(configPath, "utf8"));
      expect(mergedConfig.plugins).toContain("./plugins/custom.ts");
      expect(
        mergedConfig.plugins.filter((entry: string) => entry.includes("mate-opencode-plugin")),
      ).toEqual([]);
      await expect(fs.readFile(configPath, "utf8")).resolves.toContain('"./custom.md"');
      expect(mergedConfig.compaction).toEqual({
        auto: true,
        keep: { tokens: 999 },
        buffer: 20000,
      });
      expect(mergedConfig.mcp.servers.custom).toEqual({
        type: "local",
        command: ["tokensave", "serve"],
        disabled: false,
        timeout: { catalog: 30000, execution: 30000 },
      });
      expect(mergedConfig.permissions).toContainEqual({
        action: "shell",
        resource: "git status *",
        effect: "allow",
      });
      expect(mergedConfig.permissions).toContainEqual({
        action: "websearch",
        resource: "*",
        effect: "deny",
      });
      expect(mergedConfig.skills).toContain("../team-skills");
      expect(mergedConfig.permission).toBeUndefined();
      expect(mergedConfig.tools).toBeUndefined();
      expect(mergedConfig.plugin).toBeUndefined();
      expect(mergedConfig.compaction.prune).toBeUndefined();
      await expect(fs.readFile(configPath, "utf8")).resolves.toContain('"max_lines": 10');
      await expect(fs.readFile(configPath, "utf8")).resolves.toContain('"max_bytes": 40000');
      await expect(fs.readFile(configPath, "utf8")).resolves.toContain('"mate": ".."');

      const migratedTuiConfig = JSON.parse(await fs.readFile(tuiConfigPath, "utf8"));
      expect(migratedTuiConfig).toEqual({ plugin: ["user-tui-plugin"], theme: "user-theme" });

      // Legacy guidance and manifest files are removed; guidance is delivered
      // through the launch environment now.
      await expect(fs.access(guidancePath)).rejects.toThrow();
      await expect(fs.access(path.join(root, ".opencode", ".mate-runtime.json"))).rejects.toThrow();

      // Legacy Mate-injected TUI dependencies are removed, user metadata kept.
      const packageJson = JSON.parse(await fs.readFile(packagePath, "utf8"));
      expect(packageJson.dependencies["@opentui/solid"]).toBeUndefined();
      expect(packageJson.dependencies["user-dep"]).toBe("^1.0.0");

      await expect(fs.readFile(userFilePath, "utf8")).resolves.toBe("keep me\n");
      await expect(fs.access(dependencyDir)).resolves.toBeNull();
    },
  );

  test("launch-time sync migrates claude guidance from .claude/CLAUDE.md to root CLAUDE.md", async () => {
    const root = await makeTempDir("mate-claude-sync-guidance-migration-");
    await fs.mkdir(path.join(root, ".claude"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".claude", "CLAUDE.md"),
      [
        "<!-- MATE:COMPANION:GUIDANCE:START -->",
        "legacy guidance",
        "<!-- MATE:COMPANION:GUIDANCE:END -->",
        "",
      ].join("\n"),
      "utf8",
    );

    await syncCompanionFiles(root, {
      allowedAgents: ["claude"],
    });

    const rootClaudeMd = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    expect(rootClaudeMd).toContain("@AGENTS.md");
    expect(rootClaudeMd).not.toContain("legacy guidance");
    await expect(fs.access(path.join(root, ".claude", "CLAUDE.md"))).rejects.toThrow();
  });

  test("setup persists selected package managers", async () => {
    const root = await makeTempDir("mate-setup-package-managers-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    const { config } = await executeSetup(
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
        capabilities: [{ name: "openspec" }],
      },
      { cwd: root, globalConfigStore },
    );

    expect(config.packageManagers).toEqual(["bun"]);
  });

  test("setup with the openspec capability activates mate-full in companion-local openspec config", async () => {
    const root = await makeTempDir("mate-setup-openspec-mate-full-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    const { config } = await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
      },
      { cwd: root, globalConfigStore },
    );

    expect(config.capabilities).toContainEqual({ name: "openspec" });
    expect(
      parseYaml(await fs.readFile(path.join(root, "openspec", "config.yaml"), "utf8")),
    ).toEqual({ schema: "mate-full", rules: { specs: [MATE_SPECS_RULE] } });
    for (const name of ["mate-full", "mate-v1"]) {
      await expect(
        fs.access(path.join(root, "openspec", "schemas", name, "schema.yaml")),
      ).resolves.toBeNull();
    }

    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
      },
      { cwd: root, globalConfigStore },
    );

    expect(
      parseYaml(await fs.readFile(path.join(root, "openspec", "config.yaml"), "utf8")),
    ).toEqual({ schema: "mate-full", rules: { specs: [MATE_SPECS_RULE] } });
    await expect(
      fs.access(path.join(root, "openspec", "schemas", "mate-full", "schema.yaml")),
    ).resolves.toBeNull();
    await expect(
      fs.access(path.join(root, "openspec", "schemas", "mate-minimal", "schema.yaml")),
    ).resolves.toBeNull();
  });

  test("setup persists git auto mode selection", async () => {
    const root = await makeTempDir("mate-setup-git-mode-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);

    const { config } = await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
        git: "auto",
      },
      { cwd: root, globalConfigStore },
    );

    expect(config.git).toBe("auto");

    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "openspec" }],
        git: "default",
      },
      { cwd: root, globalConfigStore },
    );

    const persisted = await new ConfigStore(
      path.join(root, ".mate", "config", "framework.yaml"),
    ).load();
    expect(persisted.capabilities).toContainEqual({ name: "openspec" });
    expect(persisted.git).toBeUndefined();
  });

  test("setup writes no uv ignore block for a legacy uv entry without graphify", async () => {
    const root = await makeTempDir("mate-setup-uv-gitignore-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await executeSetup(
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun", "uv"],
        capabilities: [{ name: "openspec" }],
      },
      { cwd: root, globalConfigStore },
    );

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain(`# ${FRAMEWORK_NAME} managed: start`);
    expect(gitignore).not.toContain(".venv/");
    expect(gitignore).not.toContain("__pycache__/");
  });

  test("setup and sync leave the workflow declaration alone and tracked", async () => {
    const root = await makeTempDir("mate-setup-workflow-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );
    await installOpenSpecStub(root);
    const declaration = path.join(root, ".mate", "config", "workflow.yaml");
    // Written by the owner, with a comment and spacing no rewrite would keep.
    const source =
      "version: 1\n\n# acme's path\nstages:\n  - id: submit\n    artifact: openspec\n    steps: [ { skill: mate-submit-change } ]\n  - id: publish\n    steps: [ { skill: mate-publish-artifact } ]\n";
    await fs.mkdir(path.dirname(declaration), { recursive: true });
    await fs.writeFile(declaration, source, "utf8");
    const config = { allowedAgents: ["claude" as const], capabilities: [{ name: "openspec" }] };

    await executeSetup(config, { cwd: root, globalConfigStore });
    expect(await fs.readFile(declaration, "utf8")).toBe(source);

    // `mate companion update` synchronizes through the same call.
    await syncCompanionFiles(root, config);
    expect(await fs.readFile(declaration, "utf8")).toBe(source);

    execFileSync("git", ["init", "-q"], { cwd: root });
    expect(() =>
      execFileSync("git", ["check-ignore", "-q", ".mate/config/workflow.yaml"], { cwd: root }),
    ).toThrow();
    expect(await fs.readFile(path.join(root, ".gitignore"), "utf8")).not.toContain("workflow");
  });

  test("setup writes the rtk capability to config when the rtk binary is present", async () => {
    const root = await makeTempDir("mate-setup-rtk-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", ".mate", "config.yaml"),
    );

    /** rtk stub on PATH so apply() skips the install prompt */
    const binDir = path.join(root, "bin");
    await fs.mkdir(binDir, { recursive: true });
    await fs.writeFile(path.join(binDir, "rtk"), "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(path.join(binDir, "rtk"), 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "rtk" }],
      },
      { cwd: root, globalConfigStore },
    );

    const config = await fs.readFile(
      path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
      "utf8",
    );
    expect(config).toContain("name: rtk");
    expect(config).not.toContain("memory: true");

    /** teardown is a no-op: re-running setup without rtk just removes it from config */
    await executeSetup(
      {
        allowedAgents: ["claude"],
        capabilities: [],
      },
      { cwd: root, globalConfigStore },
    );

    const updatedConfig = await fs.readFile(
      path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
      "utf8",
    );
    expect(updatedConfig).not.toContain("name: rtk");
  });
});

describe("uv plugin (createUvPluginForTest)", () => {
  function makeCtx(companionPath: string): SetupContext {
    return {
      companionPath,
      config: { allowedAgents: [] },
      mode: "setup",
      activeProviders: [],
    };
  }

  test("uv apply skips install when uv is already on PATH", async () => {
    const runCommandMock = mock(async () => {});
    const runShellCommandMock = mock(async () => {});
    const uvPlugin = createUvPluginForTest({
      isCommandOnPath: (command) => command === "uv",
      runCommand: runCommandMock,
      runShellCommand: runShellCommandMock,
    });

    await uvPlugin.apply(makeCtx("/tmp/companion"));

    expect(runShellCommandMock).not.toHaveBeenCalled();
    expect(runCommandMock).not.toHaveBeenCalled();
  });

  test("uv apply installs via brew on macOS when brew is present", async () => {
    const runCommandMock = mock(async () => {});
    const uvPlugin = createUvPluginForTest({
      platform: "darwin",
      isCommandOnPath: (command) => command === "brew",
      runCommand: runCommandMock,
      runShellCommand: mock(async () => {}),
    });

    await uvPlugin.apply(makeCtx("/tmp/companion"));

    expect(runCommandMock).toHaveBeenCalledWith("brew", ["install", "uv"]);
    expect(runCommandMock).toHaveBeenCalledWith("uv", ["tool", "update-shell"]);
  });

  test("uv apply installs via curl on macOS when brew is absent", async () => {
    const runCommandMock = mock(async () => {});
    const runShellCommandMock = mock(async () => {});
    const uvPlugin = createUvPluginForTest({
      platform: "darwin",
      isCommandOnPath: () => false,
      runCommand: runCommandMock,
      runShellCommand: runShellCommandMock,
    });

    await uvPlugin.apply(makeCtx("/tmp/companion"));

    expect(runShellCommandMock).toHaveBeenCalledWith(
      "curl -LsSf https://astral.sh/uv/install.sh | sh",
    );
    expect(runCommandMock).toHaveBeenCalledWith("uv", ["tool", "update-shell"]);
  });

  test("uv apply installs via curl on Linux when uv is absent", async () => {
    const runCommandMock = mock(async () => {});
    const runShellCommandMock = mock(async () => {});
    const uvPlugin = createUvPluginForTest({
      platform: "linux",
      isCommandOnPath: () => false,
      runCommand: runCommandMock,
      runShellCommand: runShellCommandMock,
    });

    await uvPlugin.apply(makeCtx("/tmp/companion"));

    expect(runShellCommandMock).toHaveBeenCalledWith(
      "curl -LsSf https://astral.sh/uv/install.sh | sh",
    );
    expect(runCommandMock).toHaveBeenCalledWith("uv", ["tool", "update-shell"]);
  });

  test("uv apply installs via PowerShell on Windows when uv is absent", async () => {
    const runCommandMock = mock(async () => {});
    const uvPlugin = createUvPluginForTest({
      platform: "win32",
      isCommandOnPath: () => false,
      runCommand: runCommandMock,
      runShellCommand: mock(async () => {}),
    });

    await uvPlugin.apply(makeCtx("/tmp/companion"));

    expect(runCommandMock).toHaveBeenCalledWith("powershell", [
      "-ExecutionPolicy",
      "ByPass",
      "-c",
      "irm https://astral.sh/uv/install.ps1 | iex",
    ]);
    expect(runCommandMock).toHaveBeenCalledWith("uv", ["tool", "update-shell"]);
  });

  test("uv apply rejects unsupported platforms when uv is absent", async () => {
    const uvPlugin = createUvPluginForTest({
      platform: "aix",
      isCommandOnPath: () => false,
      runCommand: mock(async () => {}),
      runShellCommand: mock(async () => {}),
    });

    await expect(uvPlugin.apply(makeCtx("/tmp/companion"))).rejects.toThrow(
      "Unsupported platform for uv setup: aix",
    );
  });

  test("uv teardown is a no-op", async () => {
    const uvPlugin = createUvPluginForTest({});
    await expect(uvPlugin.teardown(makeCtx("/tmp/companion"))).resolves.toBeUndefined();
  });
});

async function installGraphifyStub(root: string): Promise<void> {
  const binDir = path.join(root, "bin");
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(path.join(binDir, "graphify"), "#!/bin/sh\nexit 0\n", "utf8");
  await fs.chmod(path.join(binDir, "graphify"), 0o755);
}

describe("applySetupCompatibilities — graphify", () => {
  test("graphify capability does not write graphify guidance to CLAUDE.md or AGENTS.md", async () => {
    const root = await makeTempDir("mate-setup-graphify-guidance-");
    await installOpenSpecStub(root);
    await installGraphifyStub(root);

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude", "opencode"],
        packageManagers: ["bun"],
        capabilities: [{ name: "graphify" }],
      },
      "setup",
    );

    const claudeContent = await fs.readFile(path.join(root, "CLAUDE.md"), "utf8");
    const agentsContent = await fs.readFile(path.join(root, "AGENTS.md"), "utf8");
    expect(claudeContent).not.toContain("## graphify");
    expect(agentsContent).not.toContain("## graphify");
  });

  test("graphify capability does not create companion-owned wrappers", async () => {
    const root = await makeTempDir("mate-setup-graphify-enabled-");
    await installOpenSpecStub(root);
    await installGraphifyStub(root);

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude", "opencode"],
        packageManagers: ["bun"],
        capabilities: [{ name: "graphify" }],
      },
      "setup",
    );

    await expect(fs.access(path.join(root, ".mate", "bin", "graphify"))).rejects.toThrow();
  });

  test("graphify capability removes wrappers when capability is disabled", async () => {
    const root = await makeTempDir("mate-setup-graphify-disabled-");
    await installOpenSpecStub(root);
    await installGraphifyStub(root);

    // Enable graphify first
    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
        capabilities: [{ name: "graphify" }],
      },
      "setup",
    );
    // Now disable graphify
    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
        capabilities: [],
      },
      "setup",
    );
    await expect(fs.access(path.join(root, ".mate", "bin", "graphify"))).rejects.toThrow();
  });

  test("graphify capability leaves wrapper packaging unchanged during launch-time sync", async () => {
    const root = await makeTempDir("mate-setup-graphify-sync-");
    await installOpenSpecStub(root);
    await installGraphifyStub(root);

    // Initial setup
    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
        capabilities: [{ name: "graphify" }],
      },
      "setup",
    );

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
        capabilities: [{ name: "graphify" }],
      },
      "sync",
    );
    await expect(fs.access(path.join(root, ".mate", "bin", "graphify"))).rejects.toThrow();
  });

  test("graphify capability adds graphify cache entries to .gitignore", async () => {
    const root = await makeTempDir("mate-setup-graphify-gitignore-");
    await installOpenSpecStub(root);
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: [],
        packageManagers: ["bun"],
        capabilities: [{ name: "graphify" }],
      },
      "setup",
    );

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain(".graphify/*/graphify-out/cache/");
    expect(gitignore).toContain(".graphify/*/graphify-out/graph.html");
    expect(gitignore).toContain(".graphify/*/graphify-out/.graphify_root");
    expect(gitignore).toContain(".graphify/*/graphify-out/.graphify_python");
    expect(gitignore).toContain(".graphify/*/graphify-out/obsidian/");
    expect(gitignore).toContain(".graphify/*/graphify-out/cost.json");
    expect(gitignore).toContain(".graphify/*/graphify-out/.graphify_labels.json");
    expect(gitignore).toContain(".graphify/*/graphify-out/manifest.json");
    expect(gitignore).toContain(".obsidian/");
  });

  test("setup ignores the deployed Mate skill copies by exact name", async () => {
    const root = await makeTempDir("mate-setup-skill-gitignore-");
    await installOpenSpecStub(root);
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
        capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
      },
      "setup",
    );

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain(".claude/skills/mate-propose-change/\n");
    expect(gitignore).toContain(".agents/skills/mate-propose-change/\n");
    expect(gitignore).toContain(".claude/skills/mate-react-doctor/\n");
    expect(gitignore).toContain(".agents/skills/mate-react-doctor/\n");
    expect(gitignore).not.toContain("mate-*");
  });

  test("setup untracks committed Mate skill copies and keeps them on disk; sync leaves the index alone", async () => {
    const root = await makeTempDir("mate-setup-skill-untrack-");
    const globalConfigStore = new GlobalConfigStore(
      path.join(root, "home", `.${FRAMEWORK_NAME}`, "config.yaml"),
    );
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=acme@example.test", "-c", "user.name=acme", ...args], {
        cwd: root,
        encoding: "utf8",
      }).trim();
    const copy = ".claude/skills/mate-propose-change/SKILL.md";
    const team = ".claude/skills/mate-acme/SKILL.md";
    const config = {
      allowedAgents: ["claude"],
      packageManagers: ["bun"],
      capabilities: [{ name: "openspec" }],
    };
    await fs.mkdir(path.join(root, `.${FRAMEWORK_NAME}`, "config"), { recursive: true });
    await fs.writeFile(
      path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
      [
        "type: companion",
        "allowedAgents: [claude]",
        "packageManagers: [bun]",
        "capabilities: [{ name: openspec }]",
        "migrations: [rtk-capability-split-v1]",
        "",
      ].join("\n"),
    );
    for (const file of [copy, team]) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), "committed\n");
    }
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    await installOpenSpecStub(root);

    await applySetupCompatibilities(root, config, "sync");
    expect(git("diff", "--cached", "--name-only")).toBe("");

    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await executeSetup({}, { cwd: root, globalConfigStore });
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join("")).toContain(
        "1 Mate skill copies are staged as deletions",
      );
    } finally {
      stderr.mockRestore();
    }
    expect(git("diff", "--cached", "--name-status", "--", ".claude/skills").split("\n")).toEqual([
      `D\t${copy}`,
    ]);
    expect(git("ls-files", "--", ".claude/skills")).toBe(team);
    await fs.access(path.join(root, copy));
  });

  test("graphify gitignore entries remain managed even when graphify is disabled", async () => {
    const root = await makeTempDir("mate-setup-graphify-gitignore-persist-");
    await installOpenSpecStub(root);
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: [],
        packageManagers: ["bun"],
        capabilities: [],
      },
      "setup",
    );

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain(".graphify/*/graphify-out/cache/");
  });
});

describe("applySetupCompatibilities — openspec", () => {
  const missingBundledCli = () => ({
    missing: "bundled OpenSpec CLI is missing. Reinstall Mate to restore it.",
  });

  test("setup fails naming a reinstall when the bundled OpenSpec CLI is missing", async () => {
    const root = await makeTempDir("mate-setup-openspec-missing-setup-");
    openSpecCliDeps.locate = missingBundledCli;

    await expect(
      applySetupCompatibilities(
        root,
        {
          allowedAgents: ["claude"],
          packageManagers: ["bun"],
          capabilities: [{ name: "openspec" }],
        },
        "setup",
      ),
    ).rejects.toThrow(/Reinstall Mate/);
    await expect(
      fs.access(path.join(root, ".claude", "skills", "openspec-explore")),
    ).rejects.toThrow();
  });

  test("launch-time sync warns naming a reinstall when the bundled OpenSpec CLI is missing", async () => {
    const root = await makeTempDir("mate-setup-openspec-missing-sync-");
    openSpecCliDeps.locate = missingBundledCli;

    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderrChunks.push(chunk);
      return true;
    }) as typeof process.stderr.write;

    try {
      await applySetupCompatibilities(
        root,
        {
          allowedAgents: ["claude"],
          packageManagers: ["bun"],
          capabilities: [{ name: "openspec" }],
        },
        "sync",
      );
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderrChunks.join("")).toContain("Reinstall Mate");
    await expect(
      fs.access(path.join(root, ".claude", "skills", "openspec-explore")),
    ).rejects.toThrow();
  });
});

describe("applySetupCompatibilities — tokensave", () => {
  test("tokensave capability writes claude MCP wiring into companion settings", async () => {
    const root = await makeTempDir("mate-setup-tokensave-enabled-");
    await installOpenSpecStub(root);

    const originalRun = tokensaveDeps.run;
    tokensaveDeps.run = mock((args: string[]) => {
      if (args[0] === "--version") {
        return { ok: true, stderr: "", stdout: `tokensave ${toolVersion("tokensave")}` };
      }
      return { ok: true, stderr: "", stdout: "" };
    });

    try {
      await applySetupCompatibilities(
        root,
        {
          allowedAgents: ["claude"],
          packageManagers: ["bun"],
          capabilities: [{ name: "tokensave" }],
        },
        "setup",
      );

      const settings = JSON.parse(
        await fs.readFile(path.join(root, ".claude", "settings.local.json"), "utf8"),
      );
      // MCP server is written to the companion .mcp.json, not inline in
      // settings.local.json, though the mcp permission entry is still pre-seeded.
      expect(settings.mcpServers?.tokensave).toBeUndefined();
      expect(settings.permissions?.allow ?? []).toContain("mcp__tokensave__*");
      expect(settings.hooks?.PreToolUse).toContainEqual(
        expect.objectContaining({ matcher: "Agent|Grep|Bash" }),
      );
      expect(settings.hooks?.UserPromptSubmit).toBeDefined();
      expect(settings.hooks?.Stop).toBeDefined();

      const mcpConfig = JSON.parse(await fs.readFile(path.join(root, ".mcp.json"), "utf8"));
      expect(mcpConfig.mcpServers?.tokensave?.args).toEqual(["serve"]);
    } finally {
      tokensaveDeps.run = originalRun;
    }
  });

  test("launch-time sync with opencode keeps repo-root tokensave files absent and writes companion MCP config", async () => {
    const companionRoot = await makeTempDir("mate-setup-tokensave-opencode-companion-");
    const workingRepoRoot = await makeTempDir("mate-setup-tokensave-opencode-working-");
    await installOpenSpecStub(companionRoot);
    const globalConfigStore = new GlobalConfigStore(
      path.join(companionRoot, "home", ".mate", "config.yaml"),
    );

    const originalRun = tokensaveDeps.run;
    tokensaveDeps.run = mock((args: string[]) => {
      if (args[0] === "--version") {
        return { ok: true, stderr: "", stdout: `tokensave ${toolVersion("tokensave")}` };
      }
      return { ok: true, stderr: "", stdout: "" };
    });

    try {
      const { config } = await executeSetup(
        {
          allowedAgents: ["opencode"],
          capabilities: [{ name: "tokensave" }],
        },
        { cwd: companionRoot, globalConfigStore },
      );

      await syncCompanionFiles(companionRoot, config, workingRepoRoot);

      const companionConfig = JSON.parse(
        await fs.readFile(path.join(companionRoot, ".opencode", "opencode.json"), "utf8"),
      );
      // The command resolves to the tokensave binary on PATH (absolute when
      // available, bare name otherwise) — same source as the Claude entry.
      expect(companionConfig.mcp?.servers?.tokensave).toEqual({
        type: "local",
        command: [expect.stringContaining("tokensave"), "serve"],
        disabled: false,
      });

      await expect(fs.access(path.join(workingRepoRoot, "AGENTS.md"))).rejects.toThrow();
      await expect(fs.access(path.join(workingRepoRoot, "CLAUDE.md"))).rejects.toThrow();
      await expect(fs.access(path.join(workingRepoRoot, "opencode.json"))).rejects.toThrow();
      await expect(fs.access(path.join(workingRepoRoot, ".mcp.json"))).rejects.toThrow();
      await expect(fs.access(path.join(workingRepoRoot, "opencode.json.bak"))).rejects.toThrow();
      await expect(fs.access(path.join(workingRepoRoot, ".mcp.json.bak"))).rejects.toThrow();
    } finally {
      tokensaveDeps.run = originalRun;
    }
  });

  test("launch-time sync with claude installs tokensave wiring into companion settings", async () => {
    const companionRoot = await makeTempDir("mate-setup-tokensave-claude-companion-");
    const workingRepoRoot = await makeTempDir("mate-setup-tokensave-claude-working-");
    const binDir = await makeTempDir("mate-setup-tokensave-bin-");
    await installOpenSpecStub(companionRoot);
    const globalConfigStore = new GlobalConfigStore(
      path.join(companionRoot, "home", ".mate", "config.yaml"),
    );
    const originalPath = process.env.PATH;
    const tokensavePath = await makeExecutable(binDir, "tokensave");

    const originalRun = tokensaveDeps.run;
    tokensaveDeps.run = mock((args: string[]) => {
      if (args[0] === "--version") {
        return { ok: true, stderr: "", stdout: `tokensave ${toolVersion("tokensave")}` };
      }

      return { ok: true, stderr: "", stdout: "" };
    });

    try {
      process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;
      const { config } = await executeSetup(
        {
          allowedAgents: ["claude"],
          capabilities: [{ name: "tokensave" }],
        },
        { cwd: companionRoot, globalConfigStore },
      );

      await syncCompanionFiles(companionRoot, config, workingRepoRoot);
      await project("launch", {
        repoPath: workingRepoRoot,
        companionPath: companionRoot,
        config,
      });

      const companionSettings = JSON.parse(
        await fs.readFile(path.join(companionRoot, ".claude", "settings.local.json"), "utf8"),
      );
      /** MCP server in companion .mcp.json, not settings.local.json; its permission is still pre-seeded. */
      expect(companionSettings.mcpServers?.tokensave).toBeUndefined();
      expect(companionSettings.permissions?.allow ?? []).toContain("mcp__tokensave__*");

      const companionMcpConfig = JSON.parse(
        await fs.readFile(path.join(companionRoot, ".mcp.json"), "utf8"),
      );
      // The MCP registration keeps the bare command name — it's resolved
      // against PATH at spawn time by the hosting agent, not pinned here.
      expect(companionMcpConfig.mcpServers?.tokensave).toEqual({
        command: "tokensave",
        args: ["serve"],
      });
      expect(companionSettings.hooks?.PreToolUse).toContainEqual({
        matcher: "Agent|Grep|Bash",
        hooks: [
          {
            type: "command",
            command: tokensavePath,
            args: ["hook-pre-tool-use"],
          },
        ],
      });
      expect(companionSettings.hooks?.UserPromptSubmit).toContainEqual({
        hooks: [{ type: "command", command: tokensavePath, args: ["hook-prompt-submit"] }],
      });
      expect(companionSettings.hooks?.Stop).toContainEqual({
        hooks: [{ type: "command", command: tokensavePath, args: ["hook-stop"] }],
      });

      // The working repo receives only the Claude additional directory pointer.
      await expect(fs.access(path.join(workingRepoRoot, ".mcp.json"))).rejects.toThrow();
      await expect(fs.access(path.join(workingRepoRoot, "CLAUDE.md"))).rejects.toThrow();
      const workingRepoSettings = JSON.parse(
        await fs.readFile(path.join(workingRepoRoot, ".claude", "settings.local.json"), "utf8"),
      );
      expect(workingRepoSettings).toEqual({
        permissions: { additionalDirectories: [companionRoot] },
      });
    } finally {
      tokensaveDeps.run = originalRun;
      process.env.PATH = originalPath;
    }
  });
});

describe("applySetupCompatibilities", () => {
  test("rtk capability applies without uv since it requires no package manager", async () => {
    const root = await makeTempDir("mate-setup-rtk-no-uv-");
    await installOpenSpecStub(root);

    /** rtk stub on PATH so apply() skips the install prompt */
    const binDir = path.join(root, "bin");
    await fs.writeFile(path.join(binDir, "rtk"), "#!/bin/sh\nexit 0\n", "utf8");
    await fs.chmod(path.join(binDir, "rtk"), 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ""}`;

    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string) => {
      stderrChunks.push(chunk);
      return true;
    }) as typeof process.stderr.write;

    try {
      await applySetupCompatibilities(
        root,
        {
          allowedAgents: [],
          packageManagers: ["bun"],
          capabilities: [{ name: "rtk" }],
        },
        "setup",
      );
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderrChunks.join("")).not.toContain("rtk capability disabled");
  });

  test("removes legacy settings.json and generates managed settings.local.json during setup", async () => {
    const root = await makeTempDir("mate-setup-claude-settings-migrate-");
    await fs.mkdir(path.join(root, ".claude"), { recursive: true });
    await fs.writeFile(
      path.join(root, ".claude", "settings.json"),
      JSON.stringify({ hooks: { PreToolUse: [] } }, null, 2) + "\n",
      "utf8",
    );

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        packageManagers: ["bun"],
      },
      "setup",
    );

    // Unmanaged legacy settings.json is removed so it cannot shadow companion config.
    await expect(fs.access(path.join(root, ".claude", "settings.json"))).rejects.toThrow();

    // Mate-managed settings.local.json is generated without mate hook groups;
    // those ship in the bundled Claude plugin loaded at launch.
    const settings = JSON.parse(
      await fs.readFile(path.join(root, ".claude", "settings.local.json"), "utf8"),
    );
    expect(settings.hooks?.PreToolUse ?? []).toEqual([]);
    expect(settings.autoMemoryEnabled).toBe(false);
  });
});

describe("updateProjectGitignore", () => {
  test("writes a unified managed block for uv without removing user entries", async () => {
    const root = await makeTempDir("mate-sync-uv-gitignore-");
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\ncustom.log\n", "utf8");

    await updateProjectGitignore(root, {
      allowedAgents: [],
      packageManagers: ["bun"],
      capabilities: [{ name: "graphify" }],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain("custom.log");
    expect(gitignore.match(new RegExp(`# ${FRAMEWORK_NAME} managed: start`, "g"))?.length).toBe(1);
    expect(gitignore).toContain(".venv/");
  });

  test("adds companion-local Claude settings to the managed gitignore block when claude is enabled", async () => {
    const root = await makeTempDir("mate-sync-claude-settings-gitignore-");
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await updateProjectGitignore(root, {
      allowedAgents: ["claude"],
      packageManagers: ["bun"],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain(".claude/settings.local.json");
    expect(gitignore).toContain(".claude/settings.local.json.bak");
    expect(gitignore).toContain(".claude/state/");
  });

  test("adds OpenCode service state to the managed gitignore block when opencode is enabled", async () => {
    const root = await makeTempDir("mate-sync-opencode-service-gitignore-");
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await updateProjectGitignore(root, {
      allowedAgents: ["opencode"],
      packageManagers: ["bun"],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain(".opencode/service.json");
  });

  test("keeps sticky managed entries when no features are enabled", async () => {
    const root = await makeTempDir("mate-sync-uv-gitignore-remove-");
    await fs.writeFile(
      path.join(root, ".gitignore"),
      [
        "node_modules/",
        "",
        `# ${FRAMEWORK_NAME} managed: start`,
        "# python / uv",
        ".venv/",
        ".uv/",
        "__pycache__/",
        "*.py[cod]",
        "*.egg-info/",
        "build/",
        "dist/",
        `# ${FRAMEWORK_NAME} managed: end`,
        "",
      ].join("\n"),
      "utf8",
    );

    await updateProjectGitignore(root, {
      allowedAgents: [],
      packageManagers: ["bun"],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain(".graphify/*/graphify-out/cache/");
    expect(gitignore).not.toContain(".venv/");
  });

  test("migrates legacy per-feature blocks to the unified block", async () => {
    const root = await makeTempDir("mate-sync-legacy-gitignore-");
    await fs.writeFile(
      path.join(root, ".gitignore"),
      [
        "node_modules/",
        "",
        `# ${FRAMEWORK_NAME} managed: uv start`,
        "# python / uv",
        ".venv/",
        `# ${FRAMEWORK_NAME} managed: uv end`,
        "",
      ].join("\n"),
      "utf8",
    );

    await updateProjectGitignore(root, {
      allowedAgents: [],
      packageManagers: ["bun"],
      capabilities: [{ name: "graphify" }],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).not.toContain("managed: uv start");
    expect(gitignore.match(new RegExp(`# ${FRAMEWORK_NAME} managed: start`, "g"))?.length).toBe(1);
    expect(gitignore).toContain(".venv/");
  });

  test("sync lists Mate skill copies without an active runtime and drops them once disabled", async () => {
    const root = await makeTempDir("mate-sync-skill-gitignore-");
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");
    const gitignore = () => fs.readFile(path.join(root, ".gitignore"), "utf8");

    await updateProjectGitignore(root, {
      allowedAgents: [],
      capabilities: [{ name: "openspec" }, { name: "react-doctor" }],
    });
    expect(await gitignore()).toContain(".claude/skills/mate-propose-change/\n");
    expect(await gitignore()).toContain(".agents/skills/mate-react-doctor/\n");

    await updateProjectGitignore(root, { allowedAgents: [], capabilities: [] });
    for (const skill of [...MATE_OPENSPEC_SKILLS, "mate-react-doctor"]) {
      expect(await gitignore()).not.toContain(`skills/${skill}/`);
    }
    // Mate's general skills are deployed for every companion.
    expect(await gitignore()).toContain(".claude/skills/mate-grill-me/\n");
    expect(await gitignore()).toContain(".openspec-store/");
  });

  test("adds capability entries to the unified managed block", async () => {
    const root = await makeTempDir("mate-sync-capability-gitignore-");
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await updateProjectGitignore(root, {
      allowedAgents: [],
      packageManagers: ["bun"],
      capabilities: [{ name: "graphify" }],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore.match(new RegExp(`# ${FRAMEWORK_NAME} managed: start`, "g"))?.length).toBe(1);
    expect(gitignore).toContain(".graphify/*/graphify-out/cache/");
  });

  test("rebuilding the managed block drops stale entries but keeps sticky managed entries", async () => {
    const root = await makeTempDir("mate-sync-stale-gitignore-remove-");
    await fs.writeFile(
      path.join(root, ".gitignore"),
      [
        "node_modules/",
        "",
        `# ${FRAMEWORK_NAME} managed: start`,
        "# retired capability",
        ".retired-capability/",
        `# ${FRAMEWORK_NAME} managed: end`,
        "",
      ].join("\n"),
      "utf8",
    );

    await updateProjectGitignore(root, {
      allowedAgents: [],
      packageManagers: ["bun"],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore).toContain("node_modules/");
    expect(gitignore).toContain(".graphify/*/graphify-out/cache/");
    expect(gitignore).not.toContain(".retired-capability/");
  });

  test("combines uv and capability entries in one managed block", async () => {
    const root = await makeTempDir("mate-sync-uv-capability-gitignore-");
    await fs.writeFile(path.join(root, ".gitignore"), "node_modules/\n", "utf8");

    await updateProjectGitignore(root, {
      allowedAgents: [],
      packageManagers: ["bun", "uv"],
      capabilities: [{ name: "graphify" }],
    });

    const gitignore = await fs.readFile(path.join(root, ".gitignore"), "utf8");
    expect(gitignore.match(new RegExp(`# ${FRAMEWORK_NAME} managed: start`, "g"))?.length).toBe(1);
    expect(gitignore.match(new RegExp(`# ${FRAMEWORK_NAME} managed: end`, "g"))?.length).toBe(1);
    expect(gitignore).toContain(".venv/");
    expect(gitignore).toContain(".graphify/*/graphify-out/cache/");
    expect(gitignore).toContain("node_modules/");
  });
});

describe("applySetupCompatibilities — managed-output report", () => {
  function recordingPlugin(record: (ctx: SetupContext) => void): Plugin {
    return {
      id: "acme-recorder",
      kind: "root",
      label: "acme",
      description: "acme",
      defaultSelected: true,
      isEnabled: () => true,
      async apply(ctx) {
        record(ctx);
      },
      async teardown() {},
    };
  }

  test("returns recorded entries as companion-relative POSIX paths", async () => {
    const root = await makeTempDir("mate-setup-managed-output-");
    const plugin = recordingPlugin((ctx) => {
      const skill = path.join(ctx.companionPath, ".claude", "skills", "mate-acme");
      ctx.managedOutput?.record({ path: skill, change: "written", owner: "mate" });
      ctx.managedOutput?.record({ path: skill, change: "written", owner: "mate" });
      ctx.managedOutput?.record({
        path: path.join(ctx.companionPath, ".agents", "skills", "openspec-acme"),
        change: "removed",
        owner: "openspec",
      });
      ctx.managedOutput?.record({
        path: path.join(os.tmpdir(), "outside-acme"),
        change: "removed",
        owner: "openspec",
      });
    });

    const outcome = await applySetupCompatibilities(root, { allowedAgents: [] }, "sync", [plugin]);

    expect(outcome.managedOutput).toEqual([
      { path: ".claude/skills/mate-acme", change: "written", owner: "mate" },
      { path: ".agents/skills/openspec-acme", change: "removed", owner: "openspec" },
    ]);
  });

  test("the earlier selection counts only the providers it saved", async () => {
    const root = await makeTempDir("mate-setup-previous-providers-");
    const seen: SetupContext["previousSetup"][] = [];
    const requiredProvider: Plugin = {
      ...recordingPlugin(() => {}),
      id: "acme-provider",
      kind: "provider",
      isEnabled: () => false,
    };

    await applySetupCompatibilities(
      root,
      { allowedAgents: [] },
      "setup",
      [
        { plugin: requiredProvider, policy: "required" },
        recordingPlugin((ctx) => seen.push(ctx.previousSetup)),
      ],
      undefined,
      undefined,
      { previousConfig: { allowedAgents: [] } },
    );

    expect(seen[0]?.activeProviders).toEqual([]);
  });

  test("returns an empty report when nothing is recorded", async () => {
    const root = await makeTempDir("mate-setup-managed-output-empty-");
    const outcome = await applySetupCompatibilities(root, { allowedAgents: [] }, "sync", [
      recordingPlugin(() => {}),
    ]);
    expect(outcome.managedOutput).toEqual([]);
  });
});

describe("mateManagedSkillNames", () => {
  function capability(
    id: string,
    getRuntimeContributions: CapabilityPlugin["getRuntimeContributions"],
  ): CapabilityPlugin {
    return {
      id,
      kind: "capability",
      label: id,
      description: "",
      defaultSelected: false,
      isEnabled: () => false,
      async apply() {},
      async teardown() {},
      getRuntimeContributions,
    };
  }

  test("names the fixed lists and a disabled Capability's skill tree, skipping one that throws", async () => {
    const root = await makeTempDir("mate-managed-skill-names-");
    const names = await mateManagedSkillNames(root, [
      capability("acme-capability", async () => ({
        opencode: { skillTrees: [{ name: "acme-capability-skill", sourceDir: root }] },
      })),
      capability("acme-broken", async () => {
        throw new Error("no state");
      }),
    ]);

    expect(names).toContain("acme-capability-skill");
    for (const name of [...MATE_SKILLS, ...OPENSPEC_SKILLS, ".openspec-target"]) {
      expect(names).toContain(name);
    }
  });
});
