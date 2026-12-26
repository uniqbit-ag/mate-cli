import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { parse, stringify } from "yaml";

import packageJson from "../../../package.json";
import { createTempDir, overrideEnv } from "../../../../../test/fixtures";
import { FRAMEWORK_NAME } from "../../framework";
import { getContextModePackageRoot } from "../../lib/context-mode-package";
import { ConfigStore } from "../../lib/orchestrator/config-store";
import { locateOpenSpec, openSpecCliDeps } from "../../lib/openspec-cli";
import { GlobalConfigStore } from "../../lib/orchestrator/global-config-store";
import { gitEnvironment } from "../../runtime/companion-git";
import { writeRepoLocalRegistryEntry } from "../../lib/orchestrator/repository-link";
import type { FrameworkConfig } from "../../lib/orchestrator/types";
import { getClaudePluginRoot, MATE_CLAUDE_PLUGIN_NAME } from "../../lib/package-paths";
import type {
  CapabilityPlugin,
  PluginRegistration,
  RuntimeContributionsByRuntime,
} from "../../tools/setup/plugin";
import { inspectClaudePluginDirectories } from "../../tools/setup";
import { createClaudePlugin } from "../../tools/setup/providers/claude";
import * as frictionLog from "../../runtime/friction-log";
import { appendEvent, frictionLogFile } from "../../runtime/friction-log";
import { escapeRegExp } from "../../runtime/escape-regexp";
import { writeFrictionSwitch } from "../../runtime/friction-switch";
import { markFriction } from "../../lib/friction/mark";
import { createStartupProgress } from "../../lib/components/startup-progress";
import { collectDoctorReport, doctorAgyDeps, runDoctorCommand, type DoctorReport } from "./doctor";

const tempRoots: string[] = [];
let restoreEnvironment: () => void;

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await createTempDir(prefix);
  tempRoots.push(dir);
  return dir;
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const logSpy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    chunks.push(args.length > 0 ? args.join(" ") : "");
  });
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    chunks.push(String(chunk).replace(/\n$/, ""));
    const callback = rest.find((argument) => typeof argument === "function");
    if (callback) (callback as (error?: Error | null) => void)(null);
    return true;
  }) as typeof process.stdout.write;

  try {
    await fn();
  } finally {
    process.stdout.write = originalWrite;
    logSpy.mockRestore();
  }

  return chunks.join("\n");
}

async function makeExecutable(dir: string, name: string): Promise<string> {
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, "#!/usr/bin/env sh\nexit 0\n", "utf8");
  await fs.chmod(filePath, 0o755);
  return filePath;
}

async function setupCompanion(
  root: string,
  repoPath: string,
  config: FrameworkConfig = {
    allowedAgents: ["claude"],
    packageManagers: ["bun"],
    capabilities: [{ name: "openspec" }],
  },
): Promise<string> {
  const companionPath = path.join(root, "companion");
  await fs.mkdir(companionPath, { recursive: true });

  const configDir = path.join(companionPath, `.${FRAMEWORK_NAME}`, "config");
  const configStore = new ConfigStore(path.join(configDir, "framework.yaml"));
  await configStore.save(config);
  await writeRepoLocalRegistryEntry(repoPath, companionPath, { id: "app", path: repoPath }, "git");

  return companionPath;
}

beforeEach(() => {
  restoreEnvironment = overrideEnv({ MATE_ARTIFACT_PATH: undefined, MATE_REPO_ID: undefined });
});

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  restoreEnvironment();
});

describe("runDoctorCommand", () => {
  test("reports linked working repository context, policy, and effective allowed agents", async () => {
    const root = await makeTempDir("doctor-linked-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect(output).toMatch(/^ {2}State {2,}working$/m);
    expect(output).toContain(companionPath);
    expect(output).toContain("app");
    expect(output).toContain("Allowed Agents");
    expect(output).toContain("claude");
    expect(output).toContain("openspec");
  });

  test("shows a Running checks step before the human report", async () => {
    const root = await makeTempDir("doctor-progress-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], {
        cwd: repoPath,
        globalConfigStore,
        createProgress: (title) => createStartupProgress(title, { interactive: false }),
      }),
    );

    expect(output.startsWith("mate · Checking setup\n  ✓ Running checks")).toBe(true);
    expect(output).toMatch(/^ {2}State {2,}working$/m);
  });

  test("checks installations for selected package managers and capabilities only", async () => {
    const root = await makeTempDir("doctor-installations-");
    const repoPath = path.join(root, "working");
    const binPath = path.join(root, "bin");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(binPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: ["bun"],
      capabilities: [{ name: "openspec" }],
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore, pathValue: binPath }),
    );

    expect(output).toContain("Tool Installations");
    expect(output).toContain("bun");
    const bundled = locateOpenSpec();
    if (!("bin" in bundled)) throw new Error(bundled.missing);
    expect(output).toContain(`openspec ${bundled.version}`);
    expect(output).toContain(bundled.bin);
    expect(output).not.toMatch(/\|\s*rtk\s*\|/);
    expect(output).toContain("ok");
    expect(output).toContain("missing");
    expect(output).not.toContain("tokensave");
    expect(output).not.toContain("graphify");
    expect(output).not.toMatch(/^\W*uv\b/m);
  });

  test("does not count Mate's wrapper directory as an installed tool", async () => {
    const root = await makeTempDir("doctor-wrapper-");
    const repoPath = path.join(root, "working");
    const wrapperBin = path.join(root, "wrappers", "bin");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(wrapperBin, { recursive: true });
    await makeExecutable(wrapperBin, "rtk");
    const restoreWrapperEnv = overrideEnv({ MATE_WRAPPER_BIN_PATH: wrapperBin });
    try {
      const companionPath = await setupCompanion(root, repoPath, {
        allowedAgents: ["claude"],
        capabilities: [{ name: "rtk" }],
      });
      const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
      await globalConfigStore.register(companionPath);

      const output = await captureStdout(() =>
        runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore, pathValue: wrapperBin }),
      );

      const report = JSON.parse(output) as {
        toolInstallations?: Array<{ tool: string; status: string }>;
      };
      expect(report.toolInstallations?.find((entry) => entry.tool === "rtk")?.status).toBe(
        "missing",
      );
    } finally {
      restoreWrapperEnv();
    }
  });

  test("does not check uv for a legacy uv entry", async () => {
    const root = await makeTempDir("doctor-legacy-uv-");
    const repoPath = path.join(root, "working");
    const binPath = path.join(root, "bin");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(binPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: ["bun", "uv"],
      capabilities: [{ name: "openspec" }],
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore, pathValue: binPath }),
    );

    expect(output).toContain("Tool Installations");
    expect(output).not.toMatch(/^\W*uv\b/m);
  });

  test("reports the bundled OpenSpec CLI as ok when only its version is unreadable", async () => {
    const root = await makeTempDir("doctor-openspec-version-");
    const repoPath = path.join(root, "working");
    const binPath = path.join(root, "bin");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(binPath, { recursive: true });
    const stub = await makeExecutable(binPath, "openspec-stub");
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: [],
      capabilities: [{ name: "openspec" }],
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const originalLocate = openSpecCliDeps.locate;
    openSpecCliDeps.locate = () => ({ bin: stub });
    try {
      const output = await captureStdout(() =>
        runDoctorCommand([], { cwd: repoPath, globalConfigStore, pathValue: binPath }),
      );
      expect(output).toMatch(
        /  openspec {2,}capability, bundled with mate {2,}ok {2,}.*openspec-stub/,
      );
    } finally {
      openSpecCliDeps.locate = originalLocate;
    }
  });

  test("checks RTK when it is the only selected capability", async () => {
    const root = await makeTempDir("doctor-rtk-only-");
    const repoPath = path.join(root, "working");
    const binPath = path.join(root, "bin");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(binPath, { recursive: true });
    await makeExecutable(binPath, "rtk");
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: [],
      capabilities: [{ name: "rtk" }],
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore, pathValue: binPath }),
    );

    expect(output).toContain("rtk");
    expect(output).not.toContain("openspec");
  });

  test("reports companion repository state for a local companion config", async () => {
    const root = await makeTempDir("doctor-companion-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "allowedAgents:\n  - claude\n", "utf8");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: root, globalConfigStore }),
    );

    expect(output).toMatch(/^ {2}State {2,}companion$/m);
    expect(output).toContain(root);
    expect(output).toContain("Repository ID");
    expect(output).toContain("none");
  });

  test("names declared plugins that fail verification and exits non-zero", async () => {
    const root = await makeTempDir("doctor-plugins-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "allowedAgents:\n  - claude\n", "utf8");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    const verified: string[] = [];
    const stderr: string[] = [];
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    try {
      const output = await captureStdout(() =>
        runDoctorCommand([], {
          cwd: root,
          globalConfigStore,
          inspectPlugins: async (companionPath) => {
            verified.push(companionPath);
            return {
              failures: [{ package: "@acme/reader", reason: "not installed" }],
              warnings: [],
              capabilities: [],
            };
          },
        }),
      );

      expect(verified).toEqual([root]);
      expect(output).toContain("Declared Plugins");
      expect(output).toContain("@acme/reader");
      expect(output).toMatch(/^1 problem\b/m);
      expect(output).not.toContain("plugin @acme/reader: not installed");
      expect(stderr.join("")).toContain(`${FRAMEWORK_NAME}: plugin @acme/reader: not installed`);
      expect(process.exitCode).toBe(1);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  test("--frozen-plugins leaves a missing local plugin out of the report", async () => {
    const root = await makeTempDir("doctor-local-plugins-");
    const configDir = path.join(root, `.${FRAMEWORK_NAME}`, "config");
    await fs.mkdir(configDir, { recursive: true });
    await fs.writeFile(path.join(configDir, "framework.yaml"), "allowedAgents:\n  - claude\n");
    await fs.writeFile(
      path.join(configDir, "framework.local.yaml"),
      'plugins:\n  - package: "@acme/gated"\n    version: "1.0.0"\n',
    );
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation(() => true);
    const failedPackages = async (argv: string[]) => {
      const output = await captureStdout(() =>
        runDoctorCommand(argv, { cwd: root, globalConfigStore }),
      );
      const { pluginFailures } = JSON.parse(output) as {
        pluginFailures: Array<{ package: string }>;
      };
      return pluginFailures.map((failure) => failure.package);
    };

    try {
      expect(await failedPackages(["--json"])).toEqual(["@acme/gated"]);
      expect(await failedPackages(["--json", "--frozen-plugins"])).toEqual([]);
    } finally {
      stderrSpy.mockRestore();
    }
  });

  test("omits the declared plugins section and keeps a zero exit when plugins verify", async () => {
    const root = await makeTempDir("doctor-plugins-ok-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "allowedAgents:\n  - claude\n", "utf8");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand([], {
        cwd: root,
        globalConfigStore,
        inspectPlugins: async () => ({ failures: [], warnings: [], capabilities: [] }),
      }),
    );

    expect(output).not.toContain("Declared Plugins");
    expect(process.exitCode).toBe(0);
  });

  test("reports required-plugin drift when a required capability is missing from the config", async () => {
    const { createMate } = await import("../../create-mate");
    const { resetActiveDistribution } = await import("../../distribution");
    const root = await makeTempDir("doctor-required-drift-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(
      localConfigPath,
      "allowedAgents:\n  - claude\ncapabilities:\n  - name: openspec\n",
      "utf8",
    );
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    createMate({
      config: {
        runtime: "bun",
        version: "1.0.0",
      },
      plugins: [
        {
          plugin: {
            id: "acme-mcp",
            kind: "capability",
            label: "Acme MCP",
            description: "",
            defaultSelected: false,
            isEnabled: () => false,
            async apply() {},
            async teardown() {},
          },
          policy: "required",
        },
      ],
    });

    try {
      const output = await captureStdout(() =>
        runDoctorCommand([], { cwd: root, globalConfigStore }),
      );
      expect(output).toContain("Required Plugin Drift");
      expect(output).toContain("acme-mcp");
    } finally {
      resetActiveDistribution();
    }
  });

  test("emits no required-plugin drift when required plugins are present", async () => {
    const { createMate } = await import("../../create-mate");
    const { resetActiveDistribution } = await import("../../distribution");
    const root = await makeTempDir("doctor-required-healthy-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(
      localConfigPath,
      "allowedAgents:\n  - claude\ncapabilities:\n  - name: acme-mcp\n",
      "utf8",
    );
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    createMate({
      config: {
        runtime: "bun",
        version: "1.0.0",
      },
      plugins: [
        {
          plugin: {
            id: "acme-mcp",
            kind: "capability",
            label: "Acme MCP",
            description: "",
            defaultSelected: false,
            isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme-mcp"),
            async apply() {},
            async teardown() {},
          },
          policy: "required",
        },
      ],
    });

    try {
      const output = await captureStdout(() =>
        runDoctorCommand([], { cwd: root, globalConfigStore }),
      );
      expect(output).not.toContain("Required Plugin Drift");
    } finally {
      resetActiveDistribution();
    }
  });

  test("reports core state without throwing", async () => {
    const root = await makeTempDir("doctor-unlinked-");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: root, globalConfigStore }),
    );

    expect(output).toMatch(/^ {2}State {2,}core$/m);
    expect(output).toContain("Companion Path");
    expect(output).toContain("none");
  });

  test("does not report unrelated companion issues when resolution is repo-local", async () => {
    const root = await makeTempDir("doctor-failure-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);

    const brokenCompanionPath = path.join(root, "broken-companion");
    await fs.mkdir(brokenCompanionPath, { recursive: true });

    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(brokenCompanionPath);
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect(output).toMatch(/^ {2}State {2,}working$/m);
    expect(output).toContain(companionPath);
    expect(output).toContain("Resolution Failures");
    expect(output).toContain("No companion resolution failures encountered.");
  });

  test("reports hub kind with member health and omits working-repo sections", async () => {
    const root = await makeTempDir("doctor-hub-");
    const memberPath = path.join(root, "members", "acme");
    await fs.mkdir(memberPath, { recursive: true });
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(
      localConfigPath,
      [
        'type: "hub"',
        "hub:",
        "  companions:",
        "    - id: acme",
        "      path: members/acme",
        "      source:",
        '        kind: "git"',
        "        url: git@acme.test:acme/companion.git",
        "      materializedCommit: aaaa1111",
        "    - id: ghost",
        "      path: members/ghost",
        "      source:",
        '        kind: "local"',
        "        path: /tmp/ghost",
        "allowedAgents:",
        "  - claude",
        "",
      ].join("\n"),
      "utf8",
    );
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: root, globalConfigStore, gitHead: () => "aaaa1111" }),
    );

    expect(output).toMatch(/^ {2}State {2,}hub$/m);
    expect(output).toContain("Hub Members");
    expect(output).toContain("acme");
    expect(output).toContain("ok");
    expect(output).toContain("ghost");
    expect(output).toContain("missing");
    expect(output).not.toContain("Policy");
    expect(output).not.toContain("Tool Installations");
  });

  test("marks a hub member drifted when its HEAD differs from materializedCommit", async () => {
    const root = await makeTempDir("doctor-hub-drift-");
    const memberPath = path.join(root, "members", "acme");
    await fs.mkdir(memberPath, { recursive: true });
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(
      localConfigPath,
      [
        'type: "hub"',
        "hub:",
        "  companions:",
        "    - id: acme",
        "      path: members/acme",
        "      source:",
        '        kind: "git"',
        "        url: git@acme.test:acme/companion.git",
        "      materializedCommit: aaaa1111",
        "allowedAgents:",
        "  - claude",
        "",
      ].join("\n"),
      "utf8",
    );
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: root, globalConfigStore, gitHead: () => "bbbb2222" }),
    );

    expect(output).toContain("drifted");
    expect(output).not.toContain("Policy");
  });

  test("opens with the verdict: none found, or the findings before the sections", async () => {
    const root = await makeTempDir("doctor-verdict-");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    const healthy = await captureStdout(() =>
      runDoctorCommand([], { cwd: root, globalConfigStore }),
    );
    expect(healthy).toContain("✓ No problems found\n\nContext\n  State ");

    const repoPath = path.join(root, "repo");
    await fs.mkdir(repoPath);
    await globalConfigStore.register(await setupCompanion(root, repoPath));
    const missing = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore, pathValue: "" }),
    );
    expect(missing).not.toContain("No problems found");
    expect(missing).toMatch(/\d+ warnings?\n(?: {2}.*warning.* is missing\n)+[^]*\nContext\n/);
  });

  test("resolves the companion root from a subdirectory", async () => {
    const root = await makeTempDir("doctor-subdir-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "allowedAgents:\n  - claude\n", "utf8");
    const nested = path.join(root, "src", "deep");
    await fs.mkdir(nested, { recursive: true });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: nested, globalConfigStore }),
    );

    expect(output).toMatch(/^ {2}State {2,}companion$/m);
    expect(output).toContain(root);
  });

  test("emits a machine-readable JSON report with --json for a linked working repository", async () => {
    const root = await makeTempDir("doctor-json-working-");
    const repoPath = path.join(root, "repo");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );

    const report = JSON.parse(output) as {
      kind: string;
      companionPath: string;
      repositoryId: string;
      policy: { allowedAgents: string[] };
      capabilities: string[];
      resolutionFailures: unknown[];
    };
    expect(output).not.toContain("No problems found");
    expect(report.kind).toBe("working");
    expect(report.companionPath).toBe(companionPath);
    expect(report.repositoryId).toBe("app");
    expect(report.policy.allowedAgents).toEqual(["claude"]);
    expect(report.capabilities).toEqual(["openspec"]);
    expect(report.resolutionFailures).toEqual([]);
  });

  test("emits hub members in the JSON report", async () => {
    const root = await makeTempDir("doctor-json-hub-");
    const memberPath = path.join(root, "members", "acme");
    await fs.mkdir(memberPath, { recursive: true });
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(
      localConfigPath,
      [
        'type: "hub"',
        "hub:",
        "  companions:",
        "    - id: acme",
        "      path: members/acme",
        "      source:",
        '        kind: "git"',
        "        url: git@acme.test:acme/companion.git",
        "      materializedCommit: aaaa1111",
        "allowedAgents:",
        "  - claude",
        "",
      ].join("\n"),
      "utf8",
    );
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));

    const output = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: root, globalConfigStore, gitHead: () => "bbbb2222" }),
    );

    const report = JSON.parse(output) as {
      kind: string;
      hub: { members: Array<{ id: string; exists: boolean; commitStatus: string }> };
    };
    expect(report.kind).toBe("hub");
    expect(report.hub.members).toHaveLength(1);
    expect(report.hub.members[0]).toMatchObject({
      id: "acme",
      exists: true,
      commitStatus: "drifted",
    });
  });

  test("reports engines.mate as satisfied when the running version matches the declared range", async () => {
    const root = await makeTempDir("doctor-engines-ok-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: [],
      capabilities: [],
      engines: { mate: ">=0.0.0" },
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect(output).toContain("Version Requirement");
    expect(output).toContain("engines.mate: satisfied");
    expect(output).toContain(">=0.0.0");
    expect(output).toContain(packageJson.version);
  });

  test("reports engines.mate as unsatisfied when the running version misses the declared range", async () => {
    const root = await makeTempDir("doctor-engines-unsatisfied-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: [],
      capabilities: [],
      engines: { mate: ">=99.0.0" },
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect(output).toContain("Version Requirement");
    expect(output).toContain(">=99.0.0");
    expect(output).toContain(packageJson.version);
    expect(output).not.toContain("engines.mate: satisfied");
  });

  test("reports engines.mate as an invalid range", async () => {
    const root = await makeTempDir("doctor-engines-invalid-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents: ["claude"],
      packageManagers: [],
      capabilities: [],
      engines: { mate: ">=0.x.y" },
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect(output).toContain("Version Requirement");
    expect(output).toContain(">=0.x.y");
    expect(output).not.toContain("engines.mate: satisfied");
  });

  test("omits the version requirement section when engines.mate is absent", async () => {
    const root = await makeTempDir("doctor-engines-absent-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect(output).not.toContain("Version Requirement");
    expect(output).not.toContain("engines.mate");
  });
});

describe("doctor mcpManager variables", () => {
  const config: FrameworkConfig = {
    allowedAgents: ["claude"],
    packageManagers: [],
    capabilities: [],
    mcpManager: {
      servers: {
        "acme-docs": { command: "acme-docs-mcp", env: ["ACME_TOKEN"] },
        "acme-api": {
          url: "https://mcp.acme.example",
          headers: { Authorization: "Bearer ${ACME_KEY}" },
        },
      },
      enabled: { servers: ["acme-docs"] },
    },
    audiences: { analyst: { mcpManager: { enable: { servers: ["acme-api"] } } } },
  };

  async function run(env: Record<string, string | undefined>, argv: string[] = ["--json"]) {
    const root = await makeTempDir("doctor-mcp-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, config);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);
    return captureStdout(() => runDoctorCommand(argv, { cwd: repoPath, globalConfigStore, env }));
  }

  test("JSON names each missing variable of the active audience's servers", async () => {
    const report = JSON.parse(await run({ MATE_AUDIENCE: "analyst", ACME_TOKEN: "" }));
    expect(report.mcpMissingVariables).toEqual([
      { server: "acme-api", variable: "ACME_KEY" },
      { server: "acme-docs", variable: "ACME_TOKEN" },
    ]);
  });

  test("a set variable is not reported and its value appears nowhere", async () => {
    const json = await run({ ACME_TOKEN: "s3cr3t-value" });
    const text = await run({ ACME_TOKEN: "s3cr3t-value", MATE_AUDIENCE: "analyst" }, []);
    expect(JSON.parse(json).mcpMissingVariables).toBeUndefined();
    expect(text).toContain("MCP Server Variables");
    expect(text).toContain("ACME_KEY");
    expect(json + text).not.toContain("s3cr3t");
  });

  test("a companion that has moved to mcp.yaml reports no legacy location", async () => {
    const report = JSON.parse(await run({ ACME_TOKEN: "set" }));
    expect(report.mcpLegacyLocation).toBeUndefined();
  });

  test("a framework.yaml still declaring mcpManager is reported, naming mcp.yaml", async () => {
    const root = await makeTempDir("doctor-mcp-legacy-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const frameworkPath = path.join(
      companionPath,
      `.${FRAMEWORK_NAME}`,
      "config",
      "framework.yaml",
    );
    const legacy = {
      ...parse(await fs.readFile(frameworkPath, "utf8")),
      mcpManager: config.mcpManager,
    };
    await fs.writeFile(frameworkPath, stringify(legacy), "utf8");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);
    const env = { ACME_TOKEN: "set" };

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore, env }),
    );
    const text = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore, env }),
    );

    expect(JSON.parse(json).mcpLegacyLocation).toBe("legacy");
    expect(text).toContain("moves it to mcp.yaml");
  });
});

describe("doctor audiences", () => {
  const config: FrameworkConfig = {
    allowedAgents: ["claude"],
    packageManagers: [],
    capabilities: [],
    audiences: {
      ba: { plugins: [{ package: "@acme/analyst", version: "1.0.0" }] },
      qa: { studio: { terminal: { agent: "tester" } } },
    },
  };

  async function run(env: Record<string, string | undefined>, argv: string[] = ["--json"]) {
    const root = await makeTempDir("doctor-audiences-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, config);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);
    process.exitCode = 0;
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const output = await captureStdout(() =>
        runDoctorCommand(argv, { cwd: repoPath, globalConfigStore, env }),
      );
      return {
        output,
        exitCode: process.exitCode,
        stderr: stderr.mock.calls.map((c) => String(c[0])).join(""),
      };
    } finally {
      stderr.mockRestore();
    }
  }

  test("JSON names the active and declared audiences", async () => {
    const { output } = await run({ MATE_AUDIENCE: "ba" });
    expect(JSON.parse(output).audiences).toEqual({ declared: ["ba", "qa"], active: "ba" });
  });

  test("JSON reports no active audience when none is selected", async () => {
    const { output, exitCode } = await run({});
    expect(JSON.parse(output).audiences).toEqual({ declared: ["ba", "qa"], active: null });
    expect(exitCode).not.toBe(1);
  });

  test("an unknown audience is an error naming it and exits non-zero", async () => {
    const { output, exitCode, stderr } = await run({ MATE_AUDIENCE: "dev" });
    expect(JSON.parse(output).audiences).toEqual({ declared: ["ba", "qa"], active: null });
    expect(stderr).toContain('"dev"');
    expect(stderr).toContain("ba, qa");
    expect(exitCode).toBe(1);
  });

  test("plugin checks cover the effective set only", async () => {
    const inactive = JSON.parse((await run({})).output);
    expect(inactive.pluginFailures).toEqual([]);
    const active = JSON.parse((await run({ MATE_AUDIENCE: "ba" })).output);
    expect(active.pluginFailures.map((f: { package: string }) => f.package)).toEqual([
      "@acme/analyst",
    ]);
  });

  test("the text report lists declared and active audiences", async () => {
    const { output } = await run({ MATE_AUDIENCE: "ba" }, []);
    expect(output).toContain("Audiences");
    expect(output).toContain("ba, qa");
  });

  test("a companion without audiences reports none and is unchanged", async () => {
    const root = await makeTempDir("doctor-no-audiences-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore, env: {} }),
    );

    expect(JSON.parse(output).audiences).toBeUndefined();
  });
});
describe("doctor OpenSpec rules keys", () => {
  async function companionWithConfig(
    openspecConfig: string | null,
    capabilities: FrameworkConfig["capabilities"] = [{ name: "openspec" }],
  ): Promise<{ root: string; globalConfigStore: GlobalConfigStore }> {
    const root = await makeTempDir("doctor-openspec-rules-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await new ConfigStore(localConfigPath).save({ allowedAgents: ["claude"], capabilities });
    const schemaDir = path.join(root, "openspec", "schemas", "acme-flow");
    await fs.mkdir(schemaDir, { recursive: true });
    await fs.writeFile(
      path.join(schemaDir, "schema.yaml"),
      "name: acme-flow\nartifacts:\n  - id: brief\n  - id: tasks\n",
      "utf8",
    );
    if (openspecConfig !== null) {
      await fs.writeFile(path.join(root, "openspec", "config.yaml"), openspecConfig, "utf8");
    }
    return { root, globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")) };
  }

  async function doctorJson(root: string, globalConfigStore: GlobalConfigStore) {
    const output = await captureStdout(() =>
      runDoctorCommand(["--json"], {
        cwd: root,
        globalConfigStore,
        inspectPlugins: async () => ({ failures: [], warnings: [], capabilities: [] }),
      }),
    );
    return JSON.parse(output) as {
      openspecRuleWarnings?: Array<{ key: string; message: string }>;
    };
  }

  test("warns about an unknown rules key with a pointer and keeps the exit code", async () => {
    const { root, globalConfigStore } = await companionWithConfig(
      "schema: acme-flow\nrules:\n  proposal: [a]\n  implementation: [b]\n",
    );

    const output = await captureStdout(() =>
      runDoctorCommand([], {
        cwd: root,
        globalConfigStore,
        inspectPlugins: async () => ({ failures: [], warnings: [], capabilities: [] }),
      }),
    );

    expect(output).toContain("OpenSpec Config");
    expect(output).toContain("implementation");
    expect(output).toContain("operations.apply.guidance");
    expect(process.exitCode).toBe(0);
  });

  test("JSON carries the warning naming the key", async () => {
    const { root, globalConfigStore } = await companionWithConfig(
      "rules:\n  implementation: [b]\n",
    );

    const report = await doctorJson(root, globalConfigStore);

    expect(report.openspecRuleWarnings).toEqual([
      {
        key: "implementation",
        message: expect.stringContaining("operations.archive.guidance"),
      },
    ]);
  });

  test("built-in and companion schema artifact IDs are known", async () => {
    const { root, globalConfigStore } = await companionWithConfig(
      "rules:\n  proposal: [a]\n  specs: [b]\n  design: [c]\n  tasks: [d]\n  brief: [e]\n",
    );

    expect((await doctorJson(root, globalConfigStore)).openspecRuleWarnings).toBeUndefined();
  });

  test("a missing or unparseable config is silent", async () => {
    for (const config of [null, "rules: [\n"]) {
      const { root, globalConfigStore } = await companionWithConfig(config);

      expect((await doctorJson(root, globalConfigStore)).openspecRuleWarnings).toBeUndefined();
    }
  });

  test("the check is inactive without the openspec capability", async () => {
    const { root, globalConfigStore } = await companionWithConfig(
      "rules:\n  implementation: [b]\n",
      [],
    );

    expect((await doctorJson(root, globalConfigStore)).openspecRuleWarnings).toBeUndefined();
  });
});

describe("doctor companion CLAUDE.md text", () => {
  async function companionWithClaudeMd(
    claudeMd: string | null,
  ): Promise<{ root: string; globalConfigStore: GlobalConfigStore }> {
    const root = await makeTempDir("doctor-claude-md-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await new ConfigStore(localConfigPath).save({ allowedAgents: ["claude"], capabilities: [] });
    if (claudeMd !== null) await fs.writeFile(path.join(root, "CLAUDE.md"), claudeMd, "utf8");
    return { root, globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")) };
  }

  const options = (root: string, globalConfigStore: GlobalConfigStore) => ({
    cwd: root,
    globalConfigStore,
    inspectPlugins: async () => ({ failures: [], warnings: [], capabilities: [] }),
  });

  async function doctorJson(root: string, globalConfigStore: GlobalConfigStore) {
    const output = await captureStdout(() =>
      runDoctorCommand(["--json"], options(root, globalConfigStore)),
    );
    return JSON.parse(output) as {
      companionInstructionWarnings?: Array<{ file: string; message: string }>;
    };
  }

  const MANAGED = [
    "<!-- mate:managed:context-mode:abc123 start -->",
    "## Context Mode",
    "",
    "Use it.",
    "<!-- mate:managed:context-mode:abc123 end -->",
  ].join("\n");

  test("warns about a user-written section, naming the file, and keeps the exit code", async () => {
    const { root, globalConfigStore } = await companionWithClaudeMd(
      `@AGENTS.md\n\n${MANAGED}\n\n## Team notes\n\nAlways rebase.\n`,
    );

    const output = await captureStdout(() =>
      runDoctorCommand([], options(root, globalConfigStore)),
    );

    expect(output).toContain("Companion Instructions");
    expect(output).toContain(path.join(root, "CLAUDE.md"));
    expect(output).toContain("does not reach Working Repository sessions");
    expect(output).toContain(path.join(root, "AGENTS.md"));
    expect(process.exitCode).toBe(0);
  });

  test("JSON carries the same warning", async () => {
    const { root, globalConfigStore } = await companionWithClaudeMd(
      "@AGENTS.md\n\nAlways rebase.\n",
    );

    expect((await doctorJson(root, globalConfigStore)).companionInstructionWarnings).toEqual([
      {
        file: path.join(root, "CLAUDE.md"),
        message: expect.stringContaining("does not reach Working Repository sessions"),
      },
    ]);
  });

  test("a Working Repository is checked against its resolved companion, not its own CLAUDE.md", async () => {
    const root = await makeTempDir("doctor-claude-md-working-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    await fs.writeFile(path.join(repoPath, "CLAUDE.md"), "Repository notes.\n", "utf8");
    await fs.writeFile(path.join(companionPath, "CLAUDE.md"), "@AGENTS.md\n\nAlways rebase.\n");
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);

    const output = await captureStdout(() =>
      runDoctorCommand(["--json"], { ...options(repoPath, globalConfigStore), env: {} }),
    );

    expect(JSON.parse(output).companionInstructionWarnings).toEqual([
      {
        file: path.join(companionPath, "CLAUDE.md"),
        message: expect.stringContaining("does not reach Working Repository sessions"),
      },
    ]);
  });

  test("a template-shaped CLAUDE.md, or none, is quiet", async () => {
    for (const claudeMd of [null, "@AGENTS.md\n", `@AGENTS.md\n\n${MANAGED}\n<!-- a note -->\n`]) {
      const { root, globalConfigStore } = await companionWithClaudeMd(claudeMd);

      expect(
        (await doctorJson(root, globalConfigStore)).companionInstructionWarnings,
      ).toBeUndefined();
    }
  });
});

describe("contributed Claude plugins", () => {
  async function companion(capabilities: string[], installed = false, marketplace?: string) {
    const root = await makeTempDir("doctor-claude-plugins-");
    const configPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await new ConfigStore(configPath).save({
      allowedAgents: ["claude"],
      capabilities: capabilities.map((name) => ({ name })),
    });
    const folder = getContextModePackageRoot(root);
    if (installed) {
      await fs.mkdir(path.join(folder, ".claude-plugin"), { recursive: true });
      await fs.writeFile(
        path.join(folder, ".claude-plugin", "plugin.json"),
        `{"name":"context-mode"}\n`,
      );
      if (marketplace !== undefined) {
        await fs.writeFile(path.join(folder, ".claude-plugin", "marketplace.json"), marketplace);
      }
    }
    const deps = {
      cwd: root,
      globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")),
      inspectPlugins: async () => ({ failures: [], warnings: [], capabilities: [] }),
    };
    return { folder, deps };
  }

  const SHIPPED_MARKETPLACE = `${JSON.stringify({
    name: "context-mode",
    owner: { name: "Mert Koseoğlu" },
    plugins: [{ name: "context-mode", source: "./" }],
  })}\n`;
  const FOREIGN_MARKETPLACE = `{"name":"tools","owner":{"name":"Acme"},"plugins":[]}\n`;

  test("lists an installed context-mode plugin as present, with the marketplace plain sessions use", async () => {
    const { folder, deps } = await companion(["context-mode"], true, SHIPPED_MARKETPLACE);

    const output = await captureStdout(() => runDoctorCommand([], deps));

    expect(output).toContain("Claude Plugins");
    expect(output).toMatch(
      new RegExp(
        `  context-mode {2,}${escapeRegExp(folder)} {2,}present {2,}marketplace context-mode`,
      ),
    );
    expect(output).toContain("only in a wrapped repository that Claude Code trusts");
    expect(output).not.toContain("load only in sessions started with");
  });

  test("names why plain sessions do not load a folder with a foreign marketplace", async () => {
    const { folder, deps } = await companion(["context-mode"], true, FOREIGN_MARKETPLACE);

    const output = await captureStdout(() => runDoctorCommand([], deps));
    const report = JSON.parse(await captureStdout(() => runDoctorCommand(["--json"], deps))) as {
      claudePlugins?: unknown;
    };

    expect(output).toMatch(
      new RegExp(
        `  context-mode {2,}${escapeRegExp(folder)} {2,}present {2,}no: \\.claude-plugin[\\\\/]marketplace\\.json is not mate's`,
      ),
    );
    expect(report.claudePlugins).toEqual([
      {
        capability: "context-mode",
        path: folder,
        loadable: true,
        unpublishedReason: "foreign-marketplace",
      },
    ]);
  });

  test("marks a folder without a plugin manifest as missing one", async () => {
    const { folder, deps } = await companion(["context-mode"]);
    await fs.mkdir(folder, { recursive: true });

    const output = await captureStdout(() => runDoctorCommand([], deps));

    expect(output).toMatch(
      new RegExp(
        `  context-mode {2,}${escapeRegExp(folder)} {2,}missing \\.claude-plugin[\\\\/]plugin\\.json`,
      ),
    );
  });

  test("lists no Context Mode folder for a member who has not installed it", async () => {
    const { deps } = await companion(["context-mode"]);

    const output = await captureStdout(() => runDoctorCommand([], deps));

    expect(output).not.toContain("Claude Plugins");
  });

  test("prints no section when no enabled Capability ships a Claude plugin", async () => {
    const { deps } = await companion(["openspec"]);

    const output = await captureStdout(() => runDoctorCommand([], deps));

    expect(output).not.toContain("Claude Plugins");
  });

  test("JSON carries the Capability, its folder, whether it holds a manifest and its marketplace", async () => {
    const { folder, deps } = await companion(["context-mode"], true, SHIPPED_MARKETPLACE);

    const report = JSON.parse(await captureStdout(() => runDoctorCommand(["--json"], deps))) as {
      claudePlugins?: unknown;
    };

    expect(report.claudePlugins).toEqual([
      { capability: "context-mode", path: folder, loadable: true, marketplace: "context-mode" },
    ]);
  });

  test("doctor writes no marketplace file", async () => {
    const { folder, deps } = await companion(["context-mode"], true);

    const report = JSON.parse(await captureStdout(() => runDoctorCommand(["--json"], deps))) as {
      claudePlugins?: unknown;
    };

    expect(report.claudePlugins).toEqual([
      {
        capability: "context-mode",
        path: folder,
        loadable: true,
        marketplace: "mate-plugin-context-mode",
      },
    ]);
    expect(
      await fs.stat(path.join(folder, ".claude-plugin", "marketplace.json")).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test("JSON carries no entry when no enabled Capability ships a Claude plugin", async () => {
    const { deps } = await companion([]);

    const report = JSON.parse(await captureStdout(() => runDoctorCommand(["--json"], deps))) as {
      claudePlugins?: unknown;
    };

    expect(report.claudePlugins).toBeUndefined();
  });
});

describe("Claude plugins of a distribution's Capabilities", () => {
  function capability(
    id: string,
    getRuntimeContributions: () => Promise<RuntimeContributionsByRuntime>,
    isEnabled: () => boolean = () => true,
  ): CapabilityPlugin {
    return {
      id,
      kind: "capability",
      label: id,
      description: "",
      defaultSelected: false,
      isEnabled,
      async apply() {},
      async teardown() {},
      getRuntimeContributions,
    };
  }

  const folderOf = (folder: string) => async () => ({
    claude: { pluginDirectories: [{ path: folder }] },
  });

  async function doctorWith(argv: string[], registrations: PluginRegistration[]) {
    const root = await makeTempDir("doctor-claude-capabilities-");
    const configPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await new ConfigStore(configPath).save({ allowedAgents: ["claude"] });
    const verified: string[] = [];
    const stderr: string[] = [];
    const stderrSpy = spyOn(process.stderr, "write").mockImplementation((chunk) => {
      stderr.push(String(chunk));
      return true;
    });

    try {
      const output = await captureStdout(() =>
        runDoctorCommand(argv, {
          cwd: root,
          globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")),
          inspectPlugins: async (companionPath) => {
            verified.push(companionPath);
            return { failures: [], warnings: [], capabilities: [] };
          },
          hydratePlugins: async () => {},
          inspectClaudePlugins: (companionPath, config) =>
            inspectClaudePluginDirectories(companionPath, config, [
              createClaudePlugin(),
              ...registrations,
            ]),
        }),
      );
      return { output, verified, stderr: stderr.join(""), exitCode: process.exitCode };
    } finally {
      stderrSpy.mockRestore();
    }
  }

  const healthyAndBroken = [
    capability("healthy", folderOf("/healthy-plugin")),
    capability("broken", async () => {
      throw new Error("no state file");
    }),
  ];

  test("JSON names a Capability whose contributions fail, keeps healthy rows and still verifies plugins", async () => {
    const { output, verified, stderr, exitCode } = await doctorWith(["--json"], healthyAndBroken);
    const report = JSON.parse(output) as DoctorReport;

    expect(report.claudePlugins).toEqual([
      {
        capability: "healthy",
        path: "/healthy-plugin",
        loadable: false,
        problem: "missing-manifest",
      },
    ]);
    expect(report.claudePluginFailures).toEqual([
      { capability: "broken", reason: "no state file" },
    ]);
    expect(verified).toHaveLength(1);
    expect(stderr).toContain(`${FRAMEWORK_NAME}: capability broken: no state file`);
    expect(exitCode).toBe(1);
  });

  test("names a Capability whose contributions fail in the Claude Plugins section", async () => {
    const { output } = await doctorWith([], healthyAndBroken);

    expect(output).toMatch(/^ {2}healthy {2,}\/healthy-plugin {2,}/m);
    expect(output).toMatch(/^ {2}broken {2,}no state file$/m);
  });

  test("lists a required Capability's folder when the saved config leaves the Capability out", async () => {
    const required = capability("acme-required", folderOf("/acme-plugin"), () => false);

    const { output } = await doctorWith(["--json"], [{ plugin: required, policy: "required" }]);

    expect((JSON.parse(output) as DoctorReport).claudePlugins).toEqual([
      {
        capability: "acme-required",
        path: "/acme-plugin",
        loadable: false,
        problem: "missing-manifest",
      },
    ]);
  });

  test("names a relative folder as not absolute, even when it holds a manifest", async () => {
    const root = await makeTempDir("doctor-relative-plugin-");
    await fs.mkdir(path.join(root, "acme-plugin", ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(root, "acme-plugin", ".claude-plugin", "plugin.json"), "{}\n");
    const cwd = process.cwd();
    process.chdir(root);
    try {
      const relative = [capability("acme", folderOf("acme-plugin"))];
      const json = await doctorWith(["--json"], relative);
      const text = await doctorWith([], relative);

      expect((JSON.parse(json.output) as DoctorReport).claudePlugins).toEqual([
        { capability: "acme", path: "acme-plugin", loadable: false, problem: "not-absolute" },
      ]);
      expect(text.output).toMatch(/^ {2}acme {2,}acme-plugin {2,}not an absolute path {2,}/m);
    } finally {
      process.chdir(cwd);
    }
  });

  test("names Mate's bundled plugin and a folder using Mate's plugin name as left out", async () => {
    const root = await makeTempDir("doctor-mate-named-plugin-");
    const impostor = path.join(root, "impostor");
    await fs.mkdir(path.join(impostor, ".claude-plugin"), { recursive: true });
    await fs.writeFile(
      path.join(impostor, ".claude-plugin", "plugin.json"),
      `{"name":"${MATE_CLAUDE_PLUGIN_NAME}"}\n`,
    );
    const bundled = getClaudePluginRoot();
    const declared = [
      capability("acme", folderOf(bundled)),
      capability("beta", folderOf(impostor)),
    ];

    const json = await doctorWith(["--json"], declared);
    const text = await doctorWith([], declared);

    expect((JSON.parse(json.output) as DoctorReport).claudePlugins).toEqual([
      { capability: "acme", path: bundled, loadable: false, problem: "bundled-mate-plugin" },
      { capability: "beta", path: impostor, loadable: false, problem: "mate-plugin-name" },
    ]);
    expect(text.output).toMatch(
      new RegExp(`  acme {2,}${escapeRegExp(bundled)} {2,}mate's bundled plugin, already loaded`),
    );
    expect(text.output).toMatch(
      new RegExp(
        `  beta {2,}${escapeRegExp(impostor)} {2,}uses mate's plugin name ${MATE_CLAUDE_PLUGIN_NAME}`,
      ),
    );
    expect(json.exitCode).toBe(0);
  });
});

describe("doctor friction", () => {
  const now = new Date("2027-03-14T12:00:00Z");

  async function companion(capabilities: FrameworkConfig["capabilities"] = [], recording = true) {
    const root = await makeTempDir("doctor-friction-");
    const home = path.join(root, "home");
    if (recording) writeFrictionSwitch(true, home);
    const configPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    await new ConfigStore(configPath).save({ allowedAgents: ["claude"], capabilities });
    return { root, home, globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")) };
  }

  function record(root: string, home: string, fingerprint: string, at = now) {
    appendEvent(
      {
        kind: "refusal",
        fingerprint,
        mateVersion: "1.0.0",
        runtime: "claude",
        sessionId: "s1",
        companion: root,
        repositoryPath: null,
        detail: {},
      },
      { homeDir: home, now: at },
    );
  }

  async function doctor(fixture: Awaited<ReturnType<typeof companion>>, argv: string[]) {
    return captureStdout(() =>
      runDoctorCommand(argv, {
        cwd: fixture.root,
        globalConfigStore: fixture.globalConfigStore,
        inspectPlugins: async () => ({ failures: [], warnings: [], capabilities: [] }),
        env: { HOME: fixture.home },
        now,
      }),
    );
  }

  test("reports the week's events and the most frequent fingerprint", async () => {
    const fixture = await companion();
    record(fixture.root, fixture.home, "refusal:secret:read");
    record(fixture.root, fixture.home, "refusal:artifact:write");
    record(fixture.root, fixture.home, "refusal:artifact:write");
    record(fixture.root, fixture.home, "refusal:artifact:write", new Date("2027-03-01T00:00:00Z"));

    const report = JSON.parse(await doctor(fixture, ["--json"])) as DoctorReport;
    expect(report.friction).toEqual({
      days: 7,
      events: 3,
      top: { fingerprint: "refusal:artifact:write", events: 2 },
    });
    const text = await doctor(fixture, []);
    expect(text).toContain("Friction");
    expect(text).toContain("refusal:artifact:write (2)");
    expect(text).toContain(`${FRAMEWORK_NAME} triage`);
  });

  test("counts only open fingerprints: a fix is left out until it is recorded again", async () => {
    const fixture = await companion();
    const fixedAt = new Date(now.getTime() - 60 * 60_000);
    record(fixture.root, fixture.home, "refusal:secret:read");
    record(fixture.root, fixture.home, "refusal:artifact:write", new Date(fixedAt.getTime() - 1));
    record(fixture.root, fixture.home, "refusal:artifact:write", new Date(fixedAt.getTime() - 1));
    for (const fingerprint of ["refusal:artifact:write", "refusal:secret:read"]) {
      await markFriction(
        fingerprint,
        "fixed",
        { by: "person" },
        { homeDir: fixture.home, now: fixedAt },
      );
    }

    expect(JSON.parse(await doctor(fixture, ["--json"])).friction).toEqual({
      days: 7,
      events: 1,
      top: { fingerprint: "refusal:secret:read", events: 1 },
    });

    record(fixture.root, fixture.home, "refusal:artifact:write");
    expect(JSON.parse(await doctor(fixture, ["--json"])).friction).toEqual({
      days: 7,
      events: 4,
      top: { fingerprint: "refusal:artifact:write", events: 3 },
    });
  });

  test("everything handled reports zero events and names no next action", async () => {
    const fixture = await companion();
    record(fixture.root, fixture.home, "refusal:secret:read", new Date(now.getTime() - 60_000));
    await markFriction(
      "refusal:secret:read",
      "dismissed",
      { by: "person" },
      { homeDir: fixture.home, now },
    );

    expect(JSON.parse(await doctor(fixture, ["--json"])).friction).toEqual({
      days: 7,
      events: 0,
      top: null,
    });
    expect(await doctor(fixture, [])).not.toContain("Next action");
  });

  test("reports zero events and a null top fingerprint without events", async () => {
    const fixture = await companion();

    const report = JSON.parse(await doctor(fixture, ["--json"])) as DoctorReport;
    expect(report.friction).toEqual({ days: 7, events: 0, top: null });
    expect(await doctor(fixture, [])).not.toContain(`${FRAMEWORK_NAME} triage`);
  });

  test("an unreadable log counts as zero events", async () => {
    const fixture = await companion();
    await fs.mkdir(frictionLogFile("2027-03", fixture.home), { recursive: true });

    const report = JSON.parse(await doctor(fixture, ["--json"])) as DoctorReport;
    expect(report.friction).toEqual({ days: 7, events: 0, top: null });
  });

  test("reports nothing and reads no log while recording is off", async () => {
    const fixture = await companion([{ name: "openspec" }], false);
    record(fixture.root, fixture.home, "refusal:secret:read");
    const reads = spyOn(frictionLog, "readEvents");

    try {
      const report = JSON.parse(await doctor(fixture, ["--json"])) as DoctorReport;
      expect(report.friction).toBeUndefined();
      expect(await doctor(fixture, [])).not.toContain("Friction");
      expect(reads).not.toHaveBeenCalled();
    } finally {
      reads.mockRestore();
    }
  });
});

describe("doctor with a missing companion", () => {
  test("reports the missing folder and keeps its link", async () => {
    const root = await makeTempDir("doctor-read-only-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const registry = path.join(repoPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml");
    const before = await fs.readFile(registry, "utf8");
    await fs.rm(companionPath, { recursive: true, force: true });

    const report = await collectDoctorReport({
      cwd: repoPath,
      globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")),
    });

    expect(report.resolutionFailures.map((failure) => failure.companionPath)).toEqual([
      companionPath,
    ]);
    expect(await fs.readFile(registry, "utf8")).toBe(before);
  });

  test("reports a linked companion's missing config without creating it", async () => {
    const root = await makeTempDir("doctor-read-only-");
    const repoPath = path.join(root, "working");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath);
    const config = path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.rm(config);

    const report = await collectDoctorReport({
      cwd: repoPath,
      globalConfigStore: new GlobalConfigStore(path.join(root, "config.yaml")),
    });

    expect(report.companionPath).toBe(companionPath);
    expect(report.resolutionFailures).toContainEqual({
      companionPath,
      message: `${config} is missing.`,
    });
    expect(await Bun.file(config).exists()).toBe(false);
  });
});

describe("the pi extension line", () => {
  async function piCompanion(allowedAgents: string[]) {
    const root = await makeTempDir("doctor-pi-");
    const repoPath = path.join(root, "repo");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents,
      packageManagers: ["bun"],
      capabilities: [],
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);
    return { root, repoPath, globalConfigStore };
  }

  async function shippingExtension(root: string, withEntry: boolean): Promise<void> {
    const { getActiveDistribution, setActiveDistribution } = await import("../../distribution");
    const assets = path.join(root, "assets");
    await fs.mkdir(path.join(assets, "pi-extension"), { recursive: true });
    if (withEntry) await fs.writeFile(path.join(assets, "pi-extension", "index.ts"), "// ok\n");
    const { config, registry } = getActiveDistribution();
    setActiveDistribution({ config: { ...config, assetRoots: [assets] }, registry });
  }

  afterEach(async () => {
    const { resetActiveDistribution } = await import("../../distribution");
    resetActiveDistribution();
  });

  test("reports the extension asset as present when the companion allows pi", async () => {
    const { root, repoPath, globalConfigStore } = await piCompanion(["claude", "pi"]);
    await shippingExtension(root, true);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );
    const text = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    const report = JSON.parse(json) as { piExtension?: { status: string; path: string } };
    expect(report.piExtension).toEqual({
      status: "ok",
      path: path.join(root, "assets", "pi-extension"),
    });
    expect(text).toContain("pi Extension");
    expect(text).toMatch(/^ {2}Status {2,}ok$/m);
  });

  test("reports a missing extension entry and says how to repair it", async () => {
    const { root, repoPath, globalConfigStore } = await piCompanion(["pi"]);
    await shippingExtension(root, false);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );
    const text = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    const report = JSON.parse(json) as {
      piExtension?: { status: string; path: string; detail?: string };
    };
    expect(report.piExtension?.status).toBe("missing");
    expect(report.piExtension?.detail).toContain("index.ts");
    expect(text).toContain("pi Extension");
    expect(text).toMatch(/^ {2}Status {2,}missing$/m);
    expect(text).toContain("Reinstall mate");
  });

  test("says nothing about pi when the companion does not allow it", async () => {
    const { root, repoPath, globalConfigStore } = await piCompanion(["claude"]);
    await shippingExtension(root, false);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );
    const text = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect((JSON.parse(json) as { piExtension?: unknown }).piExtension).toBeUndefined();
    expect(text).not.toContain("pi Extension");
  });
});

describe("the Antigravity CLI line", () => {
  const originalProbe = doctorAgyDeps.probeAgyVersion;
  const originalHooksRoot = doctorAgyDeps.agyHooksRoot;
  const originalGuardEntry = doctorAgyDeps.agyGuardEntry;

  async function agyCompanion(allowedAgents: string[]) {
    const root = await makeTempDir("doctor-agy-");
    const repoPath = path.join(root, "repo");
    await fs.mkdir(repoPath, { recursive: true });
    const companionPath = await setupCompanion(root, repoPath, {
      allowedAgents,
      packageManagers: ["bun"],
      capabilities: [],
    });
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);
    return { repoPath, globalConfigStore };
  }

  afterEach(() => {
    doctorAgyDeps.probeAgyVersion = originalProbe;
    doctorAgyDeps.agyHooksRoot = originalHooksRoot;
    doctorAgyDeps.agyGuardEntry = originalGuardEntry;
  });

  test("reports a supported agy when the companion allows it", async () => {
    doctorAgyDeps.probeAgyVersion = () => "agy 1.5.16";
    doctorAgyDeps.agyGuardEntry = () => path.join(originalHooksRoot(), "guard.mjs");
    const { repoPath, globalConfigStore } = await agyCompanion(["claude", "agy"]);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );
    const text = await captureStdout(() =>
      runDoctorCommand([], { cwd: repoPath, globalConfigStore }),
    );

    expect((JSON.parse(json) as { agy?: unknown }).agy).toMatchObject({
      status: "ok",
      version: "1.5.16",
      minimum: "1.5.0",
      hooks: { status: "ok" },
    });
    expect(text).toContain("Antigravity CLI");
  });

  test("reports a missing and an unsupported agy", async () => {
    const { repoPath, globalConfigStore } = await agyCompanion(["agy"]);

    doctorAgyDeps.probeAgyVersion = () => undefined;
    const missing = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );
    doctorAgyDeps.probeAgyVersion = () => "1.4.2";
    const old = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );

    expect((JSON.parse(missing) as { agy?: { status: string } }).agy?.status).toBe("missing");
    expect((JSON.parse(old) as { agy?: unknown }).agy).toMatchObject({
      status: "unsupported",
      version: "1.4.2",
      minimum: "1.5.0",
    });
  });

  test("reports a missing guard hook entry and the reinstall", async () => {
    doctorAgyDeps.probeAgyVersion = () => "1.5.16";
    doctorAgyDeps.agyHooksRoot = () => path.join(os.tmpdir(), "acme-missing-agy-hooks");
    const { repoPath, globalConfigStore } = await agyCompanion(["agy"]);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );

    const hooks = (JSON.parse(json) as { agy?: { hooks?: { status: string; detail?: string } } })
      .agy?.hooks;
    expect(hooks?.status).toBe("missing");
    expect(hooks?.detail).toContain("Reinstall mate");
  });

  test("reports a dangling runtime link to the guard as missing", async () => {
    doctorAgyDeps.probeAgyVersion = () => "1.5.16";
    doctorAgyDeps.agyGuardEntry = () => path.join(os.tmpdir(), "acme-dangling", "guard.mjs");
    const { repoPath, globalConfigStore } = await agyCompanion(["agy"]);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );

    const hooks = (JSON.parse(json) as { agy?: { hooks?: { status: string; detail?: string } } })
      .agy?.hooks;
    expect(hooks?.status).toBe("missing");
    expect(hooks?.detail).toContain("does not resolve");
  });

  test("says nothing about agy when the companion does not allow it", async () => {
    doctorAgyDeps.probeAgyVersion = () => {
      throw new Error("agy must not be probed");
    };
    const { repoPath, globalConfigStore } = await agyCompanion(["claude"]);

    const json = await captureStdout(() =>
      runDoctorCommand(["--json"], { cwd: repoPath, globalConfigStore }),
    );

    expect((JSON.parse(json) as { agy?: unknown }).agy).toBeUndefined();
  });
});

describe("doctor umbrella section", () => {
  function checkout(dir: string, origin?: string): void {
    execFileSync("git", ["init", "-q", dir], { env: gitEnvironment() });
    if (origin) {
      execFileSync("git", ["-C", dir, "remote", "add", "origin", origin], {
        env: gitEnvironment(),
      });
    }
  }

  async function umbrellaWith(children: Record<string, { origin?: string; link?: boolean }>) {
    const root = await makeTempDir("doctor-umbrella-");
    const umbrella = path.join(root, "acme");
    await fs.mkdir(umbrella);
    const companionPath = await setupCompanion(root, umbrella);
    for (const [name, { origin, link }] of Object.entries(children)) {
      const child = path.join(umbrella, name);
      await fs.mkdir(child);
      checkout(child, origin);
      if (link) {
        await writeRepoLocalRegistryEntry(child, companionPath, { id: name, path: child }, "git");
      }
    }
    const globalConfigStore = new GlobalConfigStore(path.join(root, "config.yaml"));
    await globalConfigStore.register(companionPath);
    return { root, umbrella, globalConfigStore };
  }

  async function report(umbrella: string, globalConfigStore: GlobalConfigStore) {
    const options = { cwd: umbrella, globalConfigStore };
    const json = JSON.parse(
      await captureStdout(() => runDoctorCommand(["--json"], options)),
    ) as DoctorReport;
    const text = await captureStdout(() => runDoctorCommand([], options));
    return { json, text };
  }

  test("lists each child as covered, own link, or without a forge origin", async () => {
    const { umbrella, globalConfigStore } = await umbrellaWith({
      a: { origin: "https://github.com/acme/a.git" },
      b: { origin: "https://github.com/acme/b.git", link: true },
      c: {},
    });
    const { json, text } = await report(umbrella, globalConfigStore);

    expect(json.umbrella?.children).toEqual([
      { path: path.join(umbrella, "a"), repository: "acme/a", status: "covered" },
      {
        path: path.join(umbrella, "b"),
        repository: "acme/b",
        status: "own link (not covered)",
      },
      { path: path.join(umbrella, "c"), repository: null, status: "no forge origin" },
    ]);
    expect(text).toContain("Umbrella");
    expect(text).toContain("own link (not covered)");
  });

  test("still shows the section when every child has its own link", async () => {
    const { umbrella, globalConfigStore } = await umbrellaWith({
      a: { origin: "https://github.com/acme/a.git", link: true },
    });
    const { json } = await report(umbrella, globalConfigStore);

    expect(json.umbrella?.children).toHaveLength(1);
  });

  test("has no section when the folder is itself a companion", async () => {
    const { umbrella, globalConfigStore } = await umbrellaWith({
      a: { origin: "https://github.com/acme/a.git" },
    });
    await fs.mkdir(path.join(umbrella, `.${FRAMEWORK_NAME}`, "config"), { recursive: true });
    await fs.writeFile(
      path.join(umbrella, `.${FRAMEWORK_NAME}`, "config", "framework.yaml"),
      "type: companion\n",
    );
    const { json, text } = await report(umbrella, globalConfigStore);

    expect("umbrella" in json).toBe(false);
    expect(text).not.toContain("Umbrella");
  });

  test("has no section for a Git checkout or a folder without its own link", async () => {
    const git = await umbrellaWith({ a: { origin: "https://github.com/acme/a.git" } });
    checkout(git.umbrella);
    const unlinked = await makeTempDir("doctor-unlinked-");
    await fs.mkdir(path.join(unlinked, "a"));
    checkout(path.join(unlinked, "a"), "https://github.com/acme/a.git");

    for (const [folder, store] of [
      [git.umbrella, git.globalConfigStore],
      [unlinked, new GlobalConfigStore(path.join(unlinked, "config.yaml"))],
    ] as const) {
      const { json, text } = await report(folder, store);
      expect("umbrella" in json).toBe(false);
      expect(text).not.toContain("Umbrella");
    }
  });
});
