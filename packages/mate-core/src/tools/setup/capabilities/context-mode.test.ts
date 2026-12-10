import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, mock, test } from "bun:test";

import {
  CONTEXT_MODE_VERSION,
  getContextModePackageReference,
  getContextModePackageRoot,
} from "../../../lib/context-mode-package";
import { applySetupCompatibilities } from "../../setup";
import type { MemberChoices } from "../../../lib/member-choices";
import type { SessionKind } from "../../../runtime/session-kind";
import type { LaunchPreflightContext, SetupContext } from "../plugin";
import { getClaudePluginRoot } from "../../../lib/package-paths";
import { createClaudePlugin } from "../providers/claude";
import { inspectClaudePluginFolders } from "../providers/claude-plugin-folders";
import { createOpenCodePlugin, reconcileOpenCodeContributions } from "../providers/opencode";
import { CONTEXT_MODE_OPENCODE_GUIDANCE, createContextModePlugin } from "./context-mode";

const tempRoots: string[] = [];

/** The installed copy a prepared machine-local workspace holds, at a given version. */
async function writePreinstalledCopy(companionPath: string, version: string): Promise<string> {
  const root = path.join(
    companionPath,
    ".mate",
    "plugins",
    ".local",
    "node_modules",
    "context-mode",
  );
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "context-mode", version }),
  );
  return root;
}

async function makeContext(): Promise<SetupContext> {
  const companionPath = await fs.mkdtemp(path.join(os.tmpdir(), "mate-context-mode-"));
  tempRoots.push(companionPath);
  await fs.mkdir(path.join(companionPath, ".opencode"), { recursive: true });
  return {
    companionPath,
    mode: "sync",
    activeProviders: ["claude", "opencode"],
    config: {
      allowedAgents: ["claude", "opencode"],
      capabilities: [{ name: "context-mode" }],
    },
  };
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

describe("createContextModePlugin", () => {
  test("is optional and selected by its capability name", () => {
    const plugin = createContextModePlugin();
    expect(plugin.defaultSelected).toBe(false);
    expect(plugin.isEnabled({ allowedAgents: [], capabilities: [{ name: "context-mode" }] })).toBe(
      true,
    );
    expect(plugin.isEnabled({ allowedAgents: [], capabilities: [] })).toBe(false);
  });

  test("provisions only during setup and validates during launch sync", async () => {
    const ctx = await makeContext();
    const installPackage = mock(async () => {});
    const validatePackage = mock(async () => {});
    const plugin = createContextModePlugin({
      installPackage,
      validatePackage,
      readMemberChoices: async () => ({ "context-mode": "accepted" }),
    });

    await plugin.apply({ ...ctx, mode: "setup" });
    await plugin.apply(ctx);

    expect(installPackage).toHaveBeenCalledTimes(1);
    expect(validatePackage).toHaveBeenCalledTimes(1);
  });

  test("leaves a member who has not installed it alone: no validation, no plugin folder, no preflight error", async () => {
    const ctx = await makeContext();
    const validatePackage = mock(async () => {
      throw new Error("not installed");
    });
    for (const choice of [undefined, "declined" as const]) {
      const plugin = createContextModePlugin({
        validatePackage,
        readMemberChoices: async (): Promise<MemberChoices> =>
          choice ? { "context-mode": choice } : {},
      });

      await plugin.apply(ctx);
      const claude = (await plugin.getRuntimeContributions!(ctx)).claude!;
      const problems = await plugin.forProvider!.claude!.preflight!({
        companionPath: ctx.companionPath,
        config: ctx.config,
        providerId: "claude",
        sessionKind: "managed-repo",
      });

      expect(claude.pluginDirectories).toEqual([]);
      expect(problems).toEqual([]);
    }
    expect(validatePackage).not.toHaveBeenCalled();
  });

  test("setup does not install the package for a member who declined it", async () => {
    const ctx = await makeContext();
    const installPackage = mock(async () => {});
    const validatePackage = mock(async () => {});
    const plugin = createContextModePlugin({
      installPackage,
      validatePackage,
      readMemberChoices: async () => ({ "context-mode": "declined" }),
    });

    await plugin.apply({ ...ctx, mode: "setup" });

    expect(installPackage).not.toHaveBeenCalled();
    expect(validatePackage).not.toHaveBeenCalled();
  });

  test("declares a companion install requirement that provisions a missing package", async () => {
    const ctx = await makeContext();
    const installPackage = mock(async () => {});
    const validatePackage = mock(async () => {
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    const plugin = createContextModePlugin({ installPackage, validatePackage });

    const [requirement, ...rest] =
      plugin.getInstallRequirements?.({ companionPath: ctx.companionPath, config: ctx.config }) ??
      [];

    expect(rest).toHaveLength(0);
    expect(requirement?.id).toBe("capability:context-mode");
    expect(requirement?.group).toBe("companion");
    expect(requirement?.command).toContain(getContextModePackageReference());
    expect(await requirement?.detect()).toBe(false);
    await requirement?.install();
    expect(installPackage).toHaveBeenCalledWith(ctx.companionPath);
  });

  test("install requirement is satisfied by a valid installed package", async () => {
    const ctx = await makeContext();
    const validatePackage = mock(async () => {});
    const plugin = createContextModePlugin({ validatePackage });

    const [requirement] =
      plugin.getInstallRequirements?.({ companionPath: ctx.companionPath, config: ctx.config }) ??
      [];

    expect(await requirement?.detect()).toBe(true);
    expect(validatePackage).toHaveBeenCalledWith(ctx.companionPath);
  });

  test("declares no install requirement without a companion", () => {
    const plugin = createContextModePlugin();
    expect(
      plugin.getInstallRequirements?.({
        config: { allowedAgents: [], capabilities: [{ name: "context-mode" }] },
      }),
    ).toEqual([]);
  });

  test("removes a leftover legacy .mate/dependencies tree on apply", async () => {
    const ctx = await makeContext();
    const legacyDir = path.join(ctx.companionPath, ".mate", "dependencies", "context-mode");
    await fs.mkdir(legacyDir, { recursive: true });
    await fs.writeFile(path.join(legacyDir, "package.json"), "{}\n");
    const plugin = createContextModePlugin({
      installPackage: async () => {},
      validatePackage: async () => {},
    });

    await plugin.apply({ ...ctx, mode: "setup" });

    await expect(fs.access(legacyDir)).rejects.toThrow();
    await expect(
      fs.access(path.join(ctx.companionPath, ".mate", "dependencies")),
    ).rejects.toThrow();
  });

  test("is a no-op when no legacy .mate/dependencies tree exists", async () => {
    const ctx = await makeContext();
    const plugin = createContextModePlugin({
      installPackage: async () => {},
      validatePackage: async () => {},
    });

    await expect(plugin.apply({ ...ctx, mode: "setup" })).resolves.toBeUndefined();
  });

  test("declared reference lands after existing plugins idempotently", async () => {
    const ctx = await makeContext();
    const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
    await fs.writeFile(configPath, JSON.stringify({ plugins: ["acme-plugin@1.0.0"] }));
    const plugin = createContextModePlugin();
    const inputs = [
      {
        pluginId: "context-mode",
        enabled: true,
        contributions: (await plugin.getRuntimeContributions!(ctx)).opencode!,
      },
    ];

    await reconcileOpenCodeContributions(ctx, inputs);
    await reconcileOpenCodeContributions(ctx, inputs);

    const config = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(config.plugins).toEqual(["acme-plugin@1.0.0", getContextModePackageReference()]);
  });

  test("preflight validates the pinned OpenCode reference without modifying files", async () => {
    const ctx = await makeContext();
    const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
    const expected = getContextModePackageReference();
    await fs.writeFile(configPath, JSON.stringify({ plugins: [expected] }));
    const before = await fs.readFile(configPath, "utf8");
    const preflight = createContextModePlugin().forProvider?.opencode?.preflight;
    const launchContext: LaunchPreflightContext = {
      companionPath: ctx.companionPath,
      config: ctx.config,
      repository: { id: "acme", path: "/tmp/acme" },
      providerId: "opencode",
      sessionKind: "managed-repo",
    };

    await expect(preflight?.(launchContext)).resolves.toEqual([]);
    expect(await fs.readFile(configPath, "utf8")).toBe(before);
  });

  test("preflight reports a missing or stale reference in the companion config", async () => {
    const ctx = await makeContext();
    const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
    await fs.writeFile(configPath, JSON.stringify({ plugin: ["context-mode@0.0.1"] }));
    const preflight = createContextModePlugin().forProvider?.opencode?.preflight;

    const diagnostics = await preflight?.({
      companionPath: ctx.companionPath,
      config: ctx.config,
      repository: { id: "acme", path: "/tmp/acme" },
      providerId: "opencode",
      sessionKind: "managed-repo",
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics?.[0]).toContain(configPath);
    expect(
      diagnostics?.every((diagnostic) => diagnostic.includes(getContextModePackageReference())),
    ).toBe(true);
  });

  test("preflight accepts a reference bound to a matching preinstalled copy", async () => {
    /** The bound form that caused the launch preflight regression. */
    const ctx = await makeContext();
    const installed = await writePreinstalledCopy(ctx.companionPath, CONTEXT_MODE_VERSION);
    await fs.writeFile(
      path.join(ctx.companionPath, ".opencode", "opencode.json"),
      JSON.stringify({ plugins: [installed] }),
    );
    const preflight = createContextModePlugin().forProvider?.opencode?.preflight;

    await expect(
      preflight?.({
        companionPath: ctx.companionPath,
        config: ctx.config,
        repository: { id: "acme", path: "/tmp/acme" },
        providerId: "opencode",
        sessionKind: "managed-repo",
      }),
    ).resolves.toEqual([]);
  });

  test("preflight reports a bound reference whose installed copy is the wrong version", async () => {
    const ctx = await makeContext();
    const installed = await writePreinstalledCopy(ctx.companionPath, "0.0.1");
    await fs.writeFile(
      path.join(ctx.companionPath, ".opencode", "opencode.json"),
      JSON.stringify({ plugins: [installed] }),
    );
    const preflight = createContextModePlugin().forProvider?.opencode?.preflight;

    const diagnostics = await preflight?.({
      companionPath: ctx.companionPath,
      config: ctx.config,
      repository: { id: "acme", path: "/tmp/acme" },
      providerId: "opencode",
      sessionKind: "managed-repo",
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics?.[0]).toContain("0.0.1");
    expect(diagnostics?.[0]).toContain(CONTEXT_MODE_VERSION);
  });

  test("preflight reports a bound reference pointing at nothing installed", async () => {
    const ctx = await makeContext();
    const missing = path.join(
      ctx.companionPath,
      ".mate",
      "plugins",
      ".local",
      "node_modules",
      "context-mode",
    );
    await fs.writeFile(
      path.join(ctx.companionPath, ".opencode", "opencode.json"),
      JSON.stringify({ plugins: [missing] }),
    );
    const preflight = createContextModePlugin().forProvider?.opencode?.preflight;

    const diagnostics = await preflight?.({
      companionPath: ctx.companionPath,
      config: ctx.config,
      repository: { id: "acme", path: "/tmp/acme" },
      providerId: "opencode",
      sessionKind: "managed-repo",
    });

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics?.[0]).toContain("not installed");
  });

  test("teardown removes only references that Mate added", async () => {
    const ctx = await makeContext();
    const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
    await fs.writeFile(configPath, JSON.stringify({ plugins: ["acme-plugin@1.0.0"] }));
    const handler = createContextModePlugin().forProvider?.opencode;

    await handler?.apply(ctx);
    await handler?.teardown(ctx);

    const config = JSON.parse(await fs.readFile(configPath, "utf8"));
    expect(config.plugins).toEqual(["acme-plugin@1.0.0"]);
  });

  test("teardown leaves unowned and malformed provider configuration untouched", async () => {
    const ctx = await makeContext();
    const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
    await fs.writeFile(configPath, "{ not json\n");

    await createContextModePlugin().forProvider?.opencode?.teardown(ctx);

    expect(await fs.readFile(configPath, "utf8")).toBe("{ not json\n");
  });

  test("blocks duplicate MCP and mismatched native configuration without changing it", async () => {
    const ctx = await makeContext();
    const configPath = path.join(ctx.companionPath, ".opencode", "opencode.json");
    const original = {
      mcp: { servers: { contextMode: { type: "local", command: ["context-mode"] } } },
      plugins: ["context-mode@1.0.1"],
    };
    await fs.writeFile(configPath, JSON.stringify(original));
    await expect(createContextModePlugin().forProvider?.opencode?.apply(ctx)).rejects.toThrow(
      "already contains a context-mode MCP registration",
    );
    expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toEqual(original);
  });

  test("reconciles OpenCode-only guidance idempotently and removes only its owned block", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-context-mode-guidance-"));
    tempRoots.push(root);
    const contextMode = createContextModePlugin({
      installPackage: async () => {},
      validatePackage: async () => {},
      warmOpenCodePackage: async () => ({ ok: true }),
    });
    const plugins = [createClaudePlugin(), createOpenCodePlugin(), contextMode];
    const enabled = {
      allowedAgents: ["claude", "opencode"],
      capabilities: [{ name: "context-mode" }],
    };

    await applySetupCompatibilities(root, enabled, "sync", plugins);
    await applySetupCompatibilities(root, enabled, "sync", plugins);

    const agentsPath = path.join(root, "AGENTS.md");
    const claudePath = path.join(root, "CLAUDE.md");
    const agents = await fs.readFile(agentsPath, "utf8");
    expect(agents.split(CONTEXT_MODE_OPENCODE_GUIDANCE).length - 1).toBe(1);
    expect(await fs.readFile(claudePath, "utf8")).not.toContain(CONTEXT_MODE_OPENCODE_GUIDANCE);

    await fs.appendFile(agentsPath, "\nUser-authored acme guidance.\n", "utf8");
    await applySetupCompatibilities(root, { ...enabled, capabilities: [] }, "sync", plugins);

    const cleanedAgents = await fs.readFile(agentsPath, "utf8");
    expect(cleanedAgents).not.toContain(CONTEXT_MODE_OPENCODE_GUIDANCE);
    expect(cleanedAgents).toContain("User-authored acme guidance.");
  });

  test("does not contribute OpenCode guidance when OpenCode is inactive", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-context-mode-no-opencode-"));
    tempRoots.push(root);
    const contextMode = createContextModePlugin({
      installPackage: async () => {},
      validatePackage: async () => {},
    });

    await applySetupCompatibilities(
      root,
      {
        allowedAgents: ["claude"],
        capabilities: [{ name: "context-mode" }],
      },
      "sync",
      [createClaudePlugin(), createOpenCodePlugin(), contextMode],
    );

    expect(await fs.readFile(path.join(root, "CLAUDE.md"), "utf8")).not.toContain(
      CONTEXT_MODE_OPENCODE_GUIDANCE,
    );
    expect(await fs.readFile(path.join(root, "AGENTS.md"), "utf8")).not.toContain(
      CONTEXT_MODE_OPENCODE_GUIDANCE,
    );
  });

  test("declares its package root as a Claude plugin folder beside its permissions", async () => {
    const ctx = await makeContext();

    const plugin = createContextModePlugin({
      readMemberChoices: async () => ({ "context-mode": "accepted" }),
    });
    const claude = (await plugin.getRuntimeContributions!(ctx)).claude!;

    expect(claude.pluginDirectories).toEqual([
      { path: getContextModePackageRoot(ctx.companionPath) },
    ]);
    expect(claude.permissionEntries).toContain("Skill(context-mode:context-mode)");
  });

  test("a sync pass gathers the installed package's Claude plugin folder", async () => {
    const ctx = await makeContext();
    const root = await writePreinstalledCopy(ctx.companionPath, CONTEXT_MODE_VERSION);
    await fs.mkdir(path.join(root, ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(root, ".claude-plugin", "plugin.json"), '{"name":"context-mode"}');
    const contextMode = createContextModePlugin({
      installPackage: async () => {},
      validatePackage: async () => {},
    });

    const outcome = await applySetupCompatibilities(ctx.companionPath, ctx.config, "sync", [
      createClaudePlugin(),
      contextMode,
    ]);

    expect(outcome.claudePluginFolders.launch).toEqual([root]);
    expect(outcome.claudePluginFolders.loadWarnings).toEqual([]);
  });

  test("a sync pass publishes the package through its own marketplace, unchanged", async () => {
    const ctx = await makeContext();
    const root = await writePreinstalledCopy(ctx.companionPath, CONTEXT_MODE_VERSION);
    await fs.mkdir(path.join(root, ".claude-plugin"), { recursive: true });
    await fs.writeFile(path.join(root, ".claude-plugin", "plugin.json"), '{"name":"context-mode"}');
    const shipped = `${JSON.stringify({
      name: "context-mode",
      owner: { name: "Mert Koseoğlu" },
      plugins: [{ name: "context-mode", source: "./" }],
    })}\n`;
    await fs.writeFile(path.join(root, ".claude-plugin", "marketplace.json"), shipped);
    const contextMode = createContextModePlugin({
      installPackage: async () => {},
      validatePackage: async () => {},
    });

    await applySetupCompatibilities(ctx.companionPath, ctx.config, "sync", [
      createClaudePlugin(),
      contextMode,
    ]);

    expect(await fs.readFile(path.join(root, ".claude-plugin", "marketplace.json"), "utf8")).toBe(
      shipped,
    );
    expect(
      (
        await inspectClaudePluginFolders(
          [
            {
              pluginId: "context-mode",
              enabled: true,
              contributions: { pluginDirectories: [{ path: root }] },
            },
          ],
          { bundledPluginRoot: getClaudePluginRoot(), userMarketplaces: new Map() },
        )
      ).report,
    ).toEqual([
      { capability: "context-mode", path: root, loadable: true, marketplace: "context-mode" },
    ]);
  });
});

describe("context-mode Claude preflight", () => {
  const REPAIR = "Repair it with `mate companion setup`.";

  /** A complete installed package, as setup leaves it. */
  async function installPackage(companionPath: string, version = CONTEXT_MODE_VERSION) {
    const root = await writePreinstalledCopy(companionPath, version);
    for (const asset of [
      ".claude-plugin/plugin.json",
      "hooks/hooks.json",
      "skills/context-mode/SKILL.md",
      "build/adapters/opencode/plugin.js",
    ]) {
      await fs.mkdir(path.dirname(path.join(root, asset)), { recursive: true });
      await fs.writeFile(path.join(root, asset), "{}\n");
    }
    return root;
  }

  async function preflight(sessionKind: SessionKind = "managed-repo") {
    const ctx = await makeContext();
    const launch: LaunchPreflightContext = {
      companionPath: ctx.companionPath,
      config: ctx.config,
      repository: { id: "acme", path: "/tmp/acme" },
      providerId: "claude",
      sessionKind,
    };
    // The member asked for Context Mode, so a missing package is a launch problem.
    const plugin = createContextModePlugin({
      readMemberChoices: async () => ({ "context-mode": "accepted" }),
    });
    const run = () => plugin.forProvider!.claude!.preflight!(launch);
    return { companionPath: ctx.companionPath, run };
  }

  /** Runs `fn` with a `node` on PATH that reports `version`. */
  async function withNode<T>(version: string, fn: () => Promise<T>): Promise<T> {
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), "mate-fake-node-"));
    tempRoots.push(bin);
    await fs.writeFile(path.join(bin, "node"), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
    const previous = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${previous ?? ""}`;
    try {
      return await fn();
    } finally {
      process.env.PATH = previous;
    }
  }

  test("passes an installed package on a compatible runtime", async () => {
    const { companionPath, run } = await preflight();
    await installPackage(companionPath);

    expect(await withNode("v24.0.0", run)).toEqual([]);
  });

  test("reports a missing package with the expected version and the repair command", async () => {
    const { companionPath, run } = await preflight();
    const root = getContextModePackageRoot(companionPath);

    expect(await withNode("v24.0.0", run)).toEqual([
      `Claude context-mode plugin is unavailable: Expected ${getContextModePackageReference()} at ${root}; it is not installed. Re-run \`mate companion setup\`. ${REPAIR}`,
    ]);
  });

  test("reports a package at the wrong version", async () => {
    const { companionPath, run } = await preflight();
    const root = await installPackage(companionPath, "0.0.1");

    expect(await withNode("v24.0.0", run)).toEqual([
      `Claude context-mode plugin is unavailable: Expected ${getContextModePackageReference()} at ${root}; found 0.0.1. Re-run \`mate companion setup\`. ${REPAIR}`,
    ]);
  });

  test("reports a Node.js that is too old, naming the required and the found version", async () => {
    const { companionPath, run } = await preflight();
    await installPackage(companionPath);

    expect(await withNode("v20.1.0", run)).toEqual([
      `Claude context-mode plugin is unavailable: context-mode ${CONTEXT_MODE_VERSION} requires Node.js >=22.5.0; found v20.1.0. ${REPAIR}`,
    ]);
  });

  test("a session that loads no plugin folders checks nothing", async () => {
    const { run } = await preflight("unmanaged");

    expect(await withNode("v20.1.0", run)).toEqual([]);
  });

  test("a companion-scoped launch checks the package too", async () => {
    const { run } = await preflight("managed-companion");

    expect(await withNode("v24.0.0", run)).toHaveLength(1);
  });
});
