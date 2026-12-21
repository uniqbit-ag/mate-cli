import { git } from "../../../../test/git-checkouts";
import { fakePluginInstallDeps } from "../../../../test/plugin-install";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { parse } from "yaml";

import { userPluginsFilePath } from "../../../tools/setup/dynamic-plugins/paths";
import { parsePackageSpec, runPluginInstallCommand, sanitizeFollowUp } from "./install";

const tempRoots: string[] = [];
let originalArtifactPath: string | undefined;
let stderrWrites: string[];
let originalStderrWrite: typeof process.stderr.write;
let logs: string[];
let originalLog: typeof console.log;

async function makeRoot(configYaml: string[]): Promise<string> {
  const rootPath = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-install-cmd-"));
  tempRoots.push(rootPath);
  const configDir = path.join(rootPath, ".mate", "config");
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(
    path.join(configDir, "framework.yaml"),
    [...configYaml, ""].join("\n"),
    "utf8",
  );
  return rootPath;
}

async function makeCompanion(pluginsYaml: string[] = []): Promise<string> {
  return makeRoot(["allowedAgents: []", ...pluginsYaml]);
}

async function makeHub(): Promise<string> {
  return makeRoot(["type: hub", "hub:", "  companions: []"]);
}

async function readFrameworkYaml(companionPath: string): Promise<{ plugins?: unknown[] }> {
  const raw = await fs.readFile(
    path.join(companionPath, ".mate", "config", "framework.yaml"),
    "utf8",
  );
  return parse(raw) as { plugins?: unknown[] };
}

const fakeInstall = (resolveTo: (pkg: string) => string) =>
  fakePluginInstallDeps({
    runNpmInstall: async (workspaceRoot: string) => {
      const manifest = JSON.parse(
        await fs.readFile(path.join(workspaceRoot, "package.json"), "utf8"),
      ) as { dependencies: Record<string, string> };
      for (const pkg of Object.keys(manifest.dependencies)) {
        const root = path.join(workspaceRoot, "node_modules", ...pkg.split("/"));
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(
          path.join(root, "package.json"),
          JSON.stringify({ name: pkg, version: resolveTo(pkg) }),
          "utf8",
        );
      }
      return { ok: true };
    },
  });

const installs = (version: string) => ({
  installDeps: fakeInstall(() => version),
  syncCompanion: async () => {},
});

beforeEach(() => {
  originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
  stderrWrites = [];
  originalStderrWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrWrites.push(chunk.toString());
    return true;
  }) as typeof process.stderr.write;
  logs = [];
  originalLog = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.join(" "));
  };
});

afterEach(async () => {
  if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
  else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  process.stderr.write = originalStderrWrite;
  console.log = originalLog;
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe("parsePackageSpec", () => {
  test("scoped package with a version", () => {
    expect(parsePackageSpec("@acme/tool@1.2.0")).toEqual({
      package: "@acme/tool",
      version: "1.2.0",
    });
  });

  test("scoped package with no version defaults to latest", () => {
    expect(parsePackageSpec("@acme/tool")).toEqual({ package: "@acme/tool", version: "latest" });
  });

  test("unscoped package with a version", () => {
    expect(parsePackageSpec("plain-tool@1.0.0")).toEqual({
      package: "plain-tool",
      version: "1.0.0",
    });
  });
});

describe("sanitizeFollowUp", () => {
  test("keeps the first line and drops escape sequences and control characters", () => {
    expect(sanitizeFollowUp("\u001b[31mmate cap notes\u001b[0m backfill\u0007\nrm -rf ~")).toBe(
      "mate cap notes backfill",
    );
    expect(sanitizeFollowUp(`mate ${"x".repeat(300)}`)).toHaveLength(200);
    expect(sanitizeFollowUp("\u001b]0;title\u0007")).toBeNull();
    expect(sanitizeFollowUp(42)).toBeNull();
    expect(sanitizeFollowUp("mate cap \u202enotes")).toBe("mate cap notes");
  });
});

describe("runPluginInstallCommand --user", () => {
  let savedHome: string | undefined;

  beforeEach(async () => {
    savedHome = process.env.HOME;
    process.env.HOME = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-install-user-home-"));
    tempRoots.push(process.env.HOME);
  });

  afterEach(() => {
    process.env.HOME = savedHome;
  });

  test("--local together with --user exits non-zero and writes no file", async () => {
    const ok = await runPluginInstallCommand(["--local", "--user", "@acme/notes@1.0.0"]);
    expect(ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(
      await fs.access(userPluginsFilePath()).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });

  test("a failed npm run exits non-zero and prints no follow-up", async () => {
    const ok = await runPluginInstallCommand(["--user", "@acme/notes@9.9.9"], {
      cwd: os.tmpdir(),
      installDeps: fakePluginInstallDeps({
        runNpmInstall: async () => ({ ok: false, detail: "npm error 404 @acme/notes@9.9.9" }),
      }),
    });

    expect(ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(stderrWrites.join("")).toContain("@acme/notes");
    expect(logs.join("\n")).not.toContain("mate cap");
  });

  test("installs from a folder with no companion and prints the follow-up last", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-install-user-cwd-"));
    tempRoots.push(cwd);
    const deps = fakePluginInstallDeps({
      runNpmInstall: async (workspaceRoot: string) => {
        const root = path.join(workspaceRoot, "node_modules", "@acme", "notes");
        await fs.mkdir(root, { recursive: true });
        await fs.writeFile(
          path.join(root, "package.json"),
          JSON.stringify({
            name: "@acme/notes",
            version: "1.0.0",
            mate: { followUp: "mate cap notes backfill\nsecond line" },
          }),
        );
        return { ok: true };
      },
    });

    const ok = await runPluginInstallCommand(["--user", "@acme/notes@1.0.0"], {
      cwd,
      installDeps: deps,
    });

    expect(ok).toBe(true);
    expect(await fs.readFile(userPluginsFilePath(), "utf8")).toContain("@acme/notes");
    expect(logs.at(-1)).toBe("mate cap notes backfill");
  });
});

describe("runPluginInstallCommand", () => {
  test("usage error when no package is given", async () => {
    const ok = await runPluginInstallCommand([]);
    expect(ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(stderrWrites.join(" ")).toContain(
      "Usage: mate plugin install [--local | --user] <package>",
    );
  });

  test("an unknown option is refused without declaring anything", async () => {
    const companionPath = await makeCompanion();
    process.env.MATE_ARTIFACT_PATH = companionPath;
    const configFile = path.join(companionPath, ".mate", "config", "framework.yaml");
    const before = await fs.readFile(configFile, "utf8");
    let installRan = false;

    const installing = runPluginInstallCommand(["@acme/gated@1.0.0", "--force"], {
      installDeps: fakePluginInstallDeps({
        runNpmInstall: async () => {
          installRan = true;
          return { ok: true };
        },
      }),
    });

    await expect(installing).rejects.toThrow("Unknown option: --force");
    expect(await fs.readFile(configFile, "utf8")).toBe(before);
    expect(installRan).toBe(false);
  });

  test("requires a companion or hub context", async () => {
    process.env.MATE_ARTIFACT_PATH = "";
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-install-nocompanion-"));
    tempRoots.push(cwd);
    const ok = await runPluginInstallCommand(["@acme/tool@1.0.0"], { cwd });
    expect(ok).toBe(false);
    expect(process.exitCode).toBe(1);
    expect(stderrWrites.join(" ")).toContain("companion or hub context");
  });

  test("declares and installs into a hub root", async () => {
    const hubPath = await makeHub();
    process.env.MATE_ARTIFACT_PATH = hubPath;

    const ok = await runPluginInstallCommand(["@acme/custom-plugin@1.2.0"], {
      installDeps: fakeInstall(() => "1.2.0"),
      setupHub: async () => {},
    });

    expect(ok).toBe(true);
    const config = await readFrameworkYaml(hubPath);
    expect(config.plugins).toEqual([{ package: "@acme/custom-plugin", version: "1.2.0" }]);
    expect(logs.join(" ")).toContain("✓ Installed plugin @acme/custom-plugin@1.2.0");
  });

  test("declares a fresh package in framework.yaml and installs it", async () => {
    const companionPath = await makeCompanion();
    process.env.MATE_ARTIFACT_PATH = companionPath;

    const ok = await runPluginInstallCommand(["@acme/custom-plugin@1.2.0"], installs("1.2.0"));

    expect(ok).toBe(true);
    const config = await readFrameworkYaml(companionPath);
    expect(config.plugins).toEqual([{ package: "@acme/custom-plugin", version: "1.2.0" }]);
    expect(logs.join(" ")).toContain("✓ Installed plugin @acme/custom-plugin@1.2.0");
  });

  test("a successful install syncs the companion with the new declaration", async () => {
    const companionPath = await makeCompanion();
    process.env.MATE_ARTIFACT_PATH = companionPath;
    const syncCompanion = mock(async () => {});

    await runPluginInstallCommand(["@acme/hooks@1.0.0"], {
      installDeps: fakeInstall(() => "1.0.0"),
      syncCompanion,
    });

    expect(syncCompanion).toHaveBeenCalledTimes(1);
    expect(syncCompanion).toHaveBeenCalledWith(
      companionPath,
      expect.objectContaining({ plugins: [{ package: "@acme/hooks", version: "1.0.0" }] }),
    );
  });

  test("updates the declared version when the package is already declared", async () => {
    const companionPath = await makeCompanion([
      "plugins:",
      '  - package: "@acme/custom-plugin"',
      '    version: "^1.0.0"',
    ]);
    process.env.MATE_ARTIFACT_PATH = companionPath;

    await runPluginInstallCommand(["@acme/custom-plugin@2.0.0"], installs("2.0.0"));

    const config = await readFrameworkYaml(companionPath);
    expect(config.plugins).toEqual([{ package: "@acme/custom-plugin", version: "2.0.0" }]);
  });

  test("re-running with the same declared version does not rewrite framework.yaml", async () => {
    const companionPath = await makeCompanion();
    process.env.MATE_ARTIFACT_PATH = companionPath;
    await runPluginInstallCommand(["@acme/custom-plugin@1.0.0"], installs("1.0.0"));
    const before = await fs.stat(path.join(companionPath, ".mate", "config", "framework.yaml"));

    await new Promise((resolve) => setTimeout(resolve, 5));
    await runPluginInstallCommand(["@acme/custom-plugin@1.0.0"], installs("1.0.0"));
    const after = await fs.stat(path.join(companionPath, ".mate", "config", "framework.yaml"));

    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  describe("--local", () => {
    const localFile = (root: string) => path.join(root, ".mate", "config", "framework.local.yaml");
    const readLocal = async (root: string) =>
      parse(await fs.readFile(localFile(root), "utf8")) as { plugins: unknown[] };
    const frameworkText = (root: string) =>
      fs.readFile(path.join(root, ".mate", "config", "framework.yaml"), "utf8");
    const exists = (file: string) =>
      fs.access(file).then(
        () => true,
        () => false,
      );

    for (const argv of [
      ["--local", "@acme/gated@1.0.0"],
      ["@acme/gated@1.0.0", "--local"],
    ]) {
      test(`declares and installs with ${argv.join(" ")}`, async () => {
        const companionPath = await makeCompanion();
        process.env.MATE_ARTIFACT_PATH = companionPath;
        const before = await frameworkText(companionPath);

        const ok = await runPluginInstallCommand(argv, installs("1.0.0"));

        expect(ok).toBe(true);
        expect((await readLocal(companionPath)).plugins).toEqual([
          { package: "@acme/gated", version: "1.0.0" },
        ]);
        expect(
          await exists(
            path.join(companionPath, ".mate", "local-plugins", "node_modules", "@acme", "gated"),
          ),
        ).toBe(true);
        expect(await frameworkText(companionPath)).toBe(before);
        const gitignore = await fs.readFile(path.join(companionPath, ".gitignore"), "utf8");
        expect(gitignore).toContain(".mate/config/framework.local.yaml");
        expect(gitignore).toContain(".mate/local-plugins/");
      });
    }

    test("a file: version keeps its full path", async () => {
      const companionPath = await makeCompanion();
      process.env.MATE_ARTIFACT_PATH = companionPath;

      await runPluginInstallCommand(
        ["--local", "@acme/gated@file:~/dist/gated.tgz"],
        installs("1.0.0"),
      );

      expect((await readLocal(companionPath)).plugins).toEqual([
        { package: "@acme/gated", version: "file:~/dist/gated.tgz" },
      ]);
    });

    test("a package declared locally cannot also enter framework.yaml", async () => {
      const companionPath = await makeCompanion();
      process.env.MATE_ARTIFACT_PATH = companionPath;
      await fs.writeFile(
        localFile(companionPath),
        'plugins:\n  - package: "@acme/gated"\n    version: "1.0.0"\n',
      );
      const before = await frameworkText(companionPath);

      const ok = await runPluginInstallCommand(["@acme/gated@1.0.0"], {
        installDeps: fakeInstall(() => "1.0.0"),
      });

      expect(ok).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(stderrWrites.join("")).toContain("framework.local.yaml");
      expect(await frameworkText(companionPath)).toBe(before);
    });

    test("an invalid local file refuses a shared install before framework.yaml changes", async () => {
      const companionPath = await makeCompanion();
      process.env.MATE_ARTIFACT_PATH = companionPath;
      await fs.writeFile(localFile(companionPath), "capabilities: []\n");
      const before = await frameworkText(companionPath);

      const ok = await runPluginInstallCommand(["@acme/shared@1.0.0"], {
        installDeps: fakeInstall(() => "1.0.0"),
      });

      expect(ok).toBe(false);
      expect(stderrWrites.join("")).toContain("framework.local.yaml");
      expect(await frameworkText(companionPath)).toBe(before);
    });

    test("a relative file: version is written from the current folder", async () => {
      const companionPath = await makeCompanion();
      process.env.MATE_ARTIFACT_PATH = companionPath;
      const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "plugin-install-cwd-"));
      tempRoots.push(cwd);

      await runPluginInstallCommand(["--local", "@acme/gated@file:./gated.tgz"], {
        ...installs("1.0.0"),
        cwd,
      });

      expect((await readLocal(companionPath)).plugins).toEqual([
        { package: "@acme/gated", version: `file:${path.join(cwd, "gated.tgz")}` },
      ]);
    });

    test("updates the version of a local entry", async () => {
      const companionPath = await makeCompanion();
      process.env.MATE_ARTIFACT_PATH = companionPath;
      await runPluginInstallCommand(["--local", "@acme/gated@1.0.0"], installs("2.0.0"));

      await runPluginInstallCommand(["--local", "@acme/gated@2.0.0"], installs("2.0.0"));

      expect((await readLocal(companionPath)).plugins).toEqual([
        { package: "@acme/gated", version: "2.0.0" },
      ]);
    });

    test("refuses a package framework.yaml declares", async () => {
      const companionPath = await makeCompanion([
        "plugins:",
        '  - package: "@acme/base"',
        '    version: "1.0.0"',
      ]);
      process.env.MATE_ARTIFACT_PATH = companionPath;

      const ok = await runPluginInstallCommand(["--local", "@acme/base@1.0.0"], {
        installDeps: fakeInstall(() => "1.0.0"),
      });

      expect(ok).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(stderrWrites.join(" ")).toContain("@acme/base");
      expect(await exists(localFile(companionPath))).toBe(false);
    });

    test("refuses a tracked workspace before the first local entry exists", async () => {
      const companionPath = await makeCompanion();
      process.env.MATE_ARTIFACT_PATH = companionPath;
      const tracked = ".mate/local-plugins/package.json";
      await fs.mkdir(path.dirname(path.join(companionPath, tracked)), { recursive: true });
      await fs.writeFile(path.join(companionPath, tracked), "{}\n");
      git(companionPath, "init", "-q");
      git(companionPath, "add", "-f", tracked);

      const ok = await runPluginInstallCommand(["--local", "@acme/gated@1.0.0"], {
        installDeps: fakeInstall(() => "1.0.0"),
      });

      expect(ok).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(stderrWrites.join(" ")).toContain("git rm --cached");
      expect(await exists(localFile(companionPath))).toBe(false);
    });

    test("refuses a hub and writes no file", async () => {
      const hubPath = await makeHub();
      process.env.MATE_ARTIFACT_PATH = hubPath;

      const ok = await runPluginInstallCommand(["--local", "@acme/gated@1.0.0"], {
        installDeps: fakeInstall(() => "1.0.0"),
        setupHub: async () => {},
      });

      expect(ok).toBe(false);
      expect(process.exitCode).toBe(1);
      expect(await exists(localFile(hubPath))).toBe(false);
      expect(await exists(path.join(hubPath, ".gitignore"))).toBe(false);
    });
  });

  test("a failed install reports the failure, without a registry hint for a network error", async () => {
    const companionPath = await makeCompanion();
    process.env.MATE_ARTIFACT_PATH = companionPath;

    const syncCompanion = mock(async () => {});

    const ok = await runPluginInstallCommand(["@acme/broken@1.0.0"], {
      installDeps: fakePluginInstallDeps({
        runNpmInstall: async () => ({ ok: false, detail: "registry unreachable" }),
      }),
      syncCompanion,
    });

    expect(ok).toBe(false);
    expect(syncCompanion).not.toHaveBeenCalled();
    expect(stderrWrites.join(" ")).toContain("registry unreachable");
    expect(stderrWrites.join(" ")).not.toContain("npm config set");
  });

  test("a package npm cannot find gets the registry config hint", async () => {
    const companionPath = await makeCompanion();
    process.env.MATE_ARTIFACT_PATH = companionPath;

    const ok = await runPluginInstallCommand(["@acme/broken@1.0.0"], {
      installDeps: fakePluginInstallDeps({
        runNpmInstall: async () => ({ ok: false, detail: "npm error code E404\n404 Not Found" }),
      }),
      syncCompanion: mock(async () => {}),
    });

    expect(ok).toBe(false);
    expect(stderrWrites.join(" ")).toContain("npm config set");
  });
});
