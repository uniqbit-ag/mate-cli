import { fakePluginInstallDeps } from "../../../../test/plugin-install";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import type { PluginDeclaration } from "../../../lib/orchestrator/types";
import { installDeclaredPlugins, type NpmInstallRunner, type NpmUpdateRunner } from "./install";
import { dynamicPluginsWorkspaceRoot, pluginPackageRoot } from "./paths";

const tempRoots: string[] = [];

setDefaultTimeout(15_000);

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** Simulates `npm install` by materializing every declared dependency at a fixed version. */
function fakeNpmInstall(resolveTo: (pkg: string, declared: string) => string): {
  runner: NpmInstallRunner;
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    runner: async (workspaceRoot) => {
      calls.push(workspaceRoot);
      const manifest = JSON.parse(
        await fs.readFile(path.join(workspaceRoot, "package.json"), "utf8"),
      ) as { dependencies: Record<string, string> };
      for (const [pkg, declared] of Object.entries(manifest.dependencies)) {
        const version = resolveTo(pkg, declared);
        const root = path.join(workspaceRoot, "node_modules", ...pkg.split("/"));
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(
          path.join(root, "package.json"),
          JSON.stringify({ name: pkg, version }),
          "utf8",
        );
      }
      return { ok: true };
    },
  };
}

/** Simulates `npm update <pkg...>` by re-materializing only the named packages. */
function fakeNpmUpdate(resolveTo: (pkg: string) => string): {
  runner: NpmUpdateRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  return {
    calls,
    runner: async (workspaceRoot, packages) => {
      calls.push(packages);
      for (const pkg of packages) {
        const version = resolveTo(pkg);
        const root = path.join(workspaceRoot, "node_modules", ...pkg.split("/"));
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(
          path.join(root, "package.json"),
          JSON.stringify({ name: pkg, version }),
          "utf8",
        );
      }
      return { ok: true };
    },
  };
}

const declaration = (overrides: Partial<PluginDeclaration> = {}): PluginDeclaration => ({
  package: "@acme/custom-plugin",
  version: "^1.0.0",
  ...overrides,
});

describe("installDeclaredPlugins", () => {
  test("fresh declaration installs into the shared workspace", async () => {
    const companionPath = await makeTempDir("plugin-install-fresh-");
    const { runner } = fakeNpmInstall(() => "1.2.0");

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: runner,
      }),
    );

    expect(results).toEqual([
      { package: "@acme/custom-plugin", status: "installed", resolvedVersion: "1.2.0" },
    ]);
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(dynamicPluginsWorkspaceRoot(companionPath), "package.json"),
        "utf8",
      ),
    ) as { private: boolean; dependencies: Record<string, string> };
    expect(manifest).toEqual({
      private: true,
      dependencies: { "@acme/custom-plugin": "^1.0.0" },
    });
    const installed = JSON.parse(
      await fs.readFile(
        path.join(pluginPackageRoot(companionPath, "@acme/custom-plugin"), "package.json"),
        "utf8",
      ),
    ) as { version: string };
    expect(installed.version).toBe("1.2.0");
  });

  test("multiple declared plugins install together in a single run", async () => {
    const companionPath = await makeTempDir("plugin-install-multi-");
    const { runner, calls } = fakeNpmInstall((pkg) => (pkg === "@acme/a" ? "1.0.0" : "2.0.0"));

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration({ package: "@acme/b", version: "^2.0.0" }), declaration({ package: "@acme/a" })],
      fakePluginInstallDeps({ runNpmInstall: runner }),
    );

    expect(calls.length).toBe(1);
    expect(results).toEqual([
      { package: "@acme/a", status: "installed", resolvedVersion: "1.0.0" },
      { package: "@acme/b", status: "installed", resolvedVersion: "2.0.0" },
    ]);
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(dynamicPluginsWorkspaceRoot(companionPath), "package.json"),
        "utf8",
      ),
    ) as { dependencies: Record<string, string> };
    // Sorted by package name for a stable diff.
    expect(Object.keys(manifest.dependencies)).toEqual(["@acme/a", "@acme/b"]);
  });

  test("unchanged declarations are left untouched", async () => {
    const companionPath = await makeTempDir("plugin-install-unchanged-");
    const first = fakeNpmInstall(() => "1.2.0");
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({ runNpmInstall: first.runner }),
    );

    // A newer version exists now, but the declared range must stay put.
    const second = fakeNpmInstall(() => "1.3.0");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: second.runner,
      }),
    );

    expect(second.calls).toEqual([]);
    expect(results).toEqual([
      { package: "@acme/custom-plugin", status: "unchanged", resolvedVersion: "1.2.0" },
    ]);
  });

  test("latest re-resolves via npm update on every run, even when nothing else changed", async () => {
    const companionPath = await makeTempDir("plugin-install-latest-");
    const decl = declaration({ version: "latest" });
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );

    const install = fakeNpmInstall(() => "1.2.0");
    const update = fakeNpmUpdate(() => "1.3.0");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: install.runner,
        runNpmUpdate: update.runner,
      }),
    );

    expect(update.calls).toEqual([["@acme/custom-plugin"]]);
    expect(results).toEqual([
      { package: "@acme/custom-plugin", status: "installed", resolvedVersion: "1.3.0" },
    ]);
  });

  test("canary re-resolves via npm update on every run, even when nothing else changed", async () => {
    const companionPath = await makeTempDir("plugin-install-canary-");
    const decl = declaration({ version: "canary" });
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0-canary.0").runner,
      }),
    );

    const install = fakeNpmInstall(() => "1.2.0-canary.0");
    const update = fakeNpmUpdate(() => "1.3.0-canary.0");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: install.runner,
        runNpmUpdate: update.runner,
      }),
    );

    expect(update.calls).toEqual([["@acme/custom-plugin"]]);
    expect(results).toEqual([
      { package: "@acme/custom-plugin", status: "installed", resolvedVersion: "1.3.0-canary.0" },
    ]);
  });

  test("npm update only targets the moving-tag-declared subset", async () => {
    const companionPath = await makeTempDir("plugin-install-moving-subset-");
    const pinned = declaration({ package: "@acme/pinned", version: "^1.0.0" });
    const latest = declaration({ package: "@acme/latest", version: "latest" });
    const canary = declaration({ package: "@acme/canary", version: "canary" });
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [pinned, latest, canary],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.0.0").runner,
      }),
    );

    const install = fakeNpmInstall(() => "1.0.0");
    const update = fakeNpmUpdate(() => "1.1.0");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [pinned, latest, canary],
      fakePluginInstallDeps({
        runNpmInstall: install.runner,
        runNpmUpdate: update.runner,
      }),
    );

    expect(update.calls).toEqual([["@acme/canary", "@acme/latest"]]);
    expect(results).toEqual([
      { package: "@acme/canary", status: "installed", resolvedVersion: "1.1.0" },
      { package: "@acme/latest", status: "installed", resolvedVersion: "1.1.0" },
      { package: "@acme/pinned", status: "unchanged", resolvedVersion: "1.0.0" },
    ]);
  });

  test("a moving tag that re-resolves to the version already installed reports unchanged", async () => {
    const companionPath = await makeTempDir("plugin-install-latest-same-");
    const decl = declaration({ version: "latest" });
    const deps = () =>
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
        runNpmUpdate: fakeNpmUpdate(() => "1.2.0").runner,
      });
    await installDeclaredPlugins(dynamicPluginsWorkspaceRoot(companionPath), [decl], deps());
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      deps(),
    );

    expect(results).toEqual([
      { package: "@acme/custom-plugin", status: "unchanged", resolvedVersion: "1.2.0" },
    ]);
  });

  test("edited declared version invalidates the diff and re-resolves", async () => {
    const companionPath = await makeTempDir("plugin-install-edited-");
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration({ version: "^1.0.0" })],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );

    const second = fakeNpmInstall(() => "2.1.0");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration({ version: "^2.0.0" })],
      fakePluginInstallDeps({ runNpmInstall: second.runner }),
    );

    expect(second.calls.length).toBe(1);
    expect(results[0]?.resolvedVersion).toBe("2.1.0");
  });

  test("missing installed tree reinstalls even though the manifest is unchanged", async () => {
    const companionPath = await makeTempDir("plugin-install-repair-");
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );
    await fs.rm(pluginPackageRoot(companionPath, "@acme/custom-plugin"), {
      recursive: true,
      force: true,
    });

    const second = fakeNpmInstall(() => "1.2.0");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: second.runner,
      }),
    );

    expect(second.calls.length).toBe(1);
    expect(results[0]?.status).toBe("installed");
  });

  test("failed install reports the failure for every declared plugin", async () => {
    const companionPath = await makeTempDir("plugin-install-failed-");
    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: async () => ({ ok: false, detail: "registry unreachable" }),
      }),
    );

    expect(results[0]?.status).toBe("failed");
    expect(results[0]?.error).toContain("registry unreachable");
  });

  test("undeclared packages are pruned from the shared workspace on the next run", async () => {
    const companionPath = await makeTempDir("plugin-install-prune-");
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );

    const second = fakeNpmInstall(() => "9.9.9");
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [],
      fakePluginInstallDeps({ runNpmInstall: second.runner }),
    );

    expect(second.calls.length).toBe(1);
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(dynamicPluginsWorkspaceRoot(companionPath), "package.json"),
        "utf8",
      ),
    ) as { dependencies: Record<string, string> };
    expect(manifest.dependencies).toEqual({});
  });

  test("no declared plugins and no prior workspace is a no-op", async () => {
    const companionPath = await makeTempDir("plugin-install-empty-");
    const { runner, calls } = fakeNpmInstall(() => "1.0.0");

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [],
      fakePluginInstallDeps({ runNpmInstall: runner }),
    );

    expect(results).toEqual([]);
    expect(calls).toEqual([]);
    await expect(fs.access(dynamicPluginsWorkspaceRoot(companionPath))).rejects.toThrow();
  });
});

describe("installDeclaredPlugins npm failures", () => {
  test("a failed npm install with an empty detail still fails every declaration", async () => {
    const companionPath = await makeTempDir("plugin-install-empty-detail-");
    // A tree left by an earlier run must not mask the failure.
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration(), declaration({ package: "@acme/other" })],
      fakePluginInstallDeps({ runNpmInstall: async () => ({ ok: false, detail: "" }) }),
    );

    expect(results).toEqual([
      {
        package: "@acme/custom-plugin",
        status: "failed",
        error: "npm install failed",
      },
      { package: "@acme/other", status: "failed", error: "npm install failed" },
    ]);
  });

  test("npm's own install error is passed through instead of a missing tree", async () => {
    const companionPath = await makeTempDir("plugin-install-e401-");
    const detail = "npm error code E401\nnpm error 401 Unauthorized";

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: async () => ({ ok: false, detail }),
      }),
    );

    expect(results).toEqual([{ package: "@acme/custom-plugin", status: "failed", error: detail }]);
  });

  test("a failed npm update for a moving tag reports npm's error", async () => {
    const companionPath = await makeTempDir("plugin-install-update-fail-");
    const decl = declaration({ version: "latest" });
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
        runNpmUpdate: async () => ({
          ok: false,
          detail: "npm error code ETARGET",
        }),
      }),
    );

    expect(results).toEqual([
      {
        package: "@acme/custom-plugin",
        status: "failed",
        error: "npm error code ETARGET",
      },
    ]);
  });

  test("a failed npm update with an empty detail still fails the moving declaration", async () => {
    const companionPath = await makeTempDir("plugin-install-update-empty-");
    const decl = declaration({ version: "latest" });
    await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
      }),
    );

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [decl],
      fakePluginInstallDeps({
        runNpmInstall: fakeNpmInstall(() => "1.2.0").runner,
        runNpmUpdate: async () => ({ ok: false, detail: "" }),
      }),
    );

    expect(results).toEqual([
      {
        package: "@acme/custom-plugin",
        status: "failed",
        error: "npm update failed",
      },
    ]);
  });

  test("a missing tree after a successful npm run is still reported", async () => {
    const companionPath = await makeTempDir("plugin-install-missing-tree-");

    const results = await installDeclaredPlugins(
      dynamicPluginsWorkspaceRoot(companionPath),
      [declaration()],
      fakePluginInstallDeps({
        runNpmInstall: async () => ({ ok: true }),
      }),
    );

    expect(results).toEqual([
      {
        package: "@acme/custom-plugin",
        status: "failed",
        error: "installed tree is missing @acme/custom-plugin/package.json",
      },
    ]);
  });
});
