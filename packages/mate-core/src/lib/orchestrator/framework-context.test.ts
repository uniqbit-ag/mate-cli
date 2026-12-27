import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { version } from "../../../package.json";
import { makeFolderUnwritable, makeFolderWritable } from "../../../test/folder-access";
import { FRAMEWORK_NAME } from "../../framework";
import {
  parseProjectionEnv,
  parseProjectionYaml,
  renderProjectionYaml,
  type ProjectionFile,
} from "../../runtime/projection";
import { git } from "../../../test/git-checkouts";
import { repoLocalRegistryPath } from "../../runtime/repo-local";
import { fileExists } from "../fs-utils";
import { runtimeWrapperBinPath } from "../../runtime/runtime-directory";
import { getReactDoctorBinPath } from "../package-paths";
import { CompanionRegistryStore } from "./companion-registry-store";
import { CompanionUnavailableError } from "./companion-unavailable";
import {
  resolveForCapability,
  resolveForLaunch,
  resolveFrameworkContext,
} from "./framework-context";
import { GlobalConfigStore } from "./global-config-store";
import { writeRepoLocalRegistryEntry } from "./repository-link";
import { upsertRepoLocalCompanionPointer } from "./repo-local-store";
import {
  AmbiguousCompanionError,
  ConfigError,
  RepositoryNotFoundError,
  WorkingRepoRequiredError,
} from "./types";

const tempRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function writeFrameworkConfig(root: string, contents: string): Promise<void> {
  const configPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, contents, "utf8");
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  delete process.env.MATE_ARTIFACT_PATH;
  delete process.env.MATE_REPO_ID;
});

describe("resolveFrameworkContext", () => {
  test("uses MATE_ARTIFACT_PATH env var when set", async () => {
    const root = await makeTempDir("ctx-env-");
    const companionPath = path.join(root, "companion");
    await fs.mkdir(companionPath, { recursive: true });
    process.env.MATE_ARTIFACT_PATH = companionPath;

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    const ctx = await resolveFrameworkContext(root, store);

    expect(ctx.companionPath).toBe(path.resolve(companionPath));
  });

  test("resolves from local config when present", async () => {
    const root = await makeTempDir("ctx-local-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "type: companion\nallowedAgents:\n  - claude\n", "utf8");

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    const ctx = await resolveFrameworkContext(root, store);

    expect(ctx.companionPath).toBe(root);
  });

  test("resolves a valid hub root and its companion child", async () => {
    const root = await makeTempDir("ctx-hub-valid-");
    const child = path.join(root, "companions", "product");
    await fs.mkdir(child, { recursive: true });
    await writeFrameworkConfig(child, "type: companion\n");
    await writeFrameworkConfig(
      root,
      [
        "type: hub",
        "hub:",
        "  companions:",
        "    - id: product",
        "      path: companions/product",
        "      source:",
        "        kind: local",
        "",
      ].join("\n"),
    );

    const ctx = await resolveFrameworkContext(
      root,
      new GlobalConfigStore(path.join(root, "global.yaml")),
    );

    expect(ctx.contextKind).toBe("hub");
    expect(ctx.hub?.companions).toEqual([
      { id: "product", path: "companions/product", source: { kind: "local" } },
    ]);
  });

  test("requires each hub child to declare type companion", async () => {
    const root = await makeTempDir("ctx-hub-child-type-");
    const child = path.join(root, "child");
    await fs.mkdir(child, { recursive: true });
    await writeFrameworkConfig(child, "type: working\n");
    await writeFrameworkConfig(
      root,
      "type: hub\nhub:\n  companions:\n    - id: child\n      path: child\n      source:\n        kind: local\n",
    );

    await expect(
      resolveFrameworkContext(root, new GlobalConfigStore(path.join(root, "global.yaml"))),
    ).rejects.toThrow(/must be a companion, not type "working"/);
  });

  test("accepts a hub child whose framework.yaml predates the type field", async () => {
    const root = await makeTempDir("ctx-hub-child-untyped-");
    const child = path.join(root, "acme");
    await fs.mkdir(child, { recursive: true });
    await writeFrameworkConfig(child, "allowedAgents: []\n");
    await writeFrameworkConfig(
      root,
      "type: hub\nhub:\n  companions:\n    - id: acme\n      path: acme\n      source:\n        kind: local\n",
    );

    const ctx = await resolveFrameworkContext(
      root,
      new GlobalConfigStore(path.join(root, "global.yaml")),
    );

    expect(ctx.hub?.companions.map((member) => member.id)).toEqual(["acme"]);
  });

  test("rejects a missing hub child", async () => {
    const root = await makeTempDir("ctx-hub-missing-child-");
    await writeFrameworkConfig(
      root,
      "type: hub\nhub:\n  companions:\n    - id: missing\n      path: missing\n      source:\n        kind: local\n",
    );

    await expect(
      resolveFrameworkContext(root, new GlobalConfigStore(path.join(root, "global.yaml"))),
    ).rejects.toThrow(/directory is missing/);
  });

  test("rejects an unsafe hub child path outside the root", async () => {
    const root = await makeTempDir("ctx-hub-outside-");
    await writeFrameworkConfig(
      root,
      "type: hub\nhub:\n  companions:\n    - id: outside\n      path: ../outside\n      source:\n        kind: local\n",
    );

    await expect(
      resolveFrameworkContext(root, new GlobalConfigStore(path.join(root, "global.yaml"))),
    ).rejects.toThrow(ConfigError);
  });

  test("rejects a hub child that links to the companion holding the hub", async () => {
    const parent = await makeTempDir("ctx-hub-parent-link-");
    const root = path.join(parent, "hub");
    await writeFrameworkConfig(parent, "type: companion\n");
    await writeFrameworkConfig(
      root,
      "type: hub\nhub:\n  companions:\n    - id: acme\n      path: acme\n      source:\n        kind: local\n",
    );
    await fs.symlink(parent, path.join(root, "acme"));

    await expect(
      resolveFrameworkContext(root, new GlobalConfigStore(path.join(parent, "global.yaml"))),
    ).rejects.toThrow(/resolves outside the hub root/);
  });

  test("throws RepositoryNotFoundError when nothing is found", async () => {
    const root = await makeTempDir("ctx-missing-");
    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    await expect(resolveFrameworkContext(root, store)).rejects.toThrow(RepositoryNotFoundError);
  });

  test("resolves via repo-local working repo link metadata", async () => {
    const root = await makeTempDir("ctx-repo-local-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);

    const ctx = await resolveFrameworkContext(repoPath, store);

    expect(ctx.companionPath).toBe(companionPath);
  });
});

describe("resolveForLaunch", () => {
  test("uses MATE_ARTIFACT_PATH env var and returns repositoryId from env", async () => {
    const root = await makeTempDir("launch-env-");
    const companionPath = path.join(root, "companion");
    await fs.mkdir(companionPath, { recursive: true });
    process.env.MATE_ARTIFACT_PATH = companionPath;
    process.env.MATE_REPO_ID = "my-repo";

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    const ctx = await resolveForLaunch(root, store);

    expect(ctx.companionPath).toBe(path.resolve(companionPath));
    expect(ctx.repositoryId).toBe("my-repo");
  });

  test("uses explicit working repo environment when running from a companion", async () => {
    const root = await makeTempDir("launch-env-repo-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });
    process.env.MATE_ARTIFACT_PATH = companionPath;
    process.env.MATE_REPO_PATH = repoPath;
    process.env.MATE_REPO_ID = "my-repo";

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    const ctx = await resolveForLaunch(companionPath, store);

    expect(ctx.repository).toEqual({ id: "my-repo", path: repoPath });
    expect(ctx.repositoryId).toBe("my-repo");
  });

  test("resolves from working repo via repo-local metadata and returns repositoryId", async () => {
    const root = await makeTempDir("launch-repo-local-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);

    const ctx = await resolveForLaunch(repoPath, store);

    expect(ctx.companionPath).toBe(companionPath);
    expect(ctx.repositoryId).toBe("app");
  });

  test("backfills the companion-side registry from repo-local metadata when it is missing", async () => {
    const root = await makeTempDir("launch-backfill-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);

    await resolveForLaunch(repoPath, store);

    const companionRegistry = await fs.readFile(
      path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml"),
      "utf8",
    );
    expect(companionRegistry).toContain("id: app");
    expect(companionRegistry).toContain(`path: ${repoPath}`);
  });

  test("does not rewrite an already-current companion-side registry entry", async () => {
    const root = await makeTempDir("launch-backfill-current-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);
    await resolveForLaunch(repoPath, store);

    const registryPath = path.join(companionPath, `.${FRAMEWORK_NAME}`, "config", "registry.yaml");
    const before = await fs.stat(registryPath);
    await resolveForLaunch(repoPath, store);
    const after = await fs.stat(registryPath);

    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test("warns with the framework prefix and still launches when the backfill fails", async () => {
    const root = await makeTempDir("launch-backfill-failure-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);
    const saveSpy = spyOn(CompanionRegistryStore.prototype, "save").mockRejectedValue(
      new Error("disk full"),
    );
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    try {
      const ctx = await resolveForLaunch(repoPath, store);
      expect(ctx.repositoryId).toBe("app");
      expect(errorSpy).toHaveBeenCalledWith(
        `${FRAMEWORK_NAME}: warning: failed to backfill companion registry for app: disk full`,
      );
    } finally {
      saveSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  test("throws WorkingRepoRequiredError when cwd is a companion directory", async () => {
    const root = await makeTempDir("launch-companion-cwd-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "type: companion\nallowedAgents:\n  - claude\n", "utf8");

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    await expect(resolveForLaunch(root, store)).rejects.toThrow(WorkingRepoRequiredError);
  });

  test("resolves a companion-scoped launch from a companion directory without a repository", async () => {
    const root = await makeTempDir("launch-companion-scoped-");
    await writeFrameworkConfig(root, "type: companion\nallowedAgents:\n  - opencode\n");
    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    const context = await resolveForLaunch(root, store, "companion");

    expect(context.companionPath).toBe(root);
    expect(context.repository).toBeUndefined();
    expect(context.repositoryId).toBe("");
  });

  test("keeps companion-root launch refusal in the default scope", async () => {
    const root = await makeTempDir("launch-companion-default-");
    await writeFrameworkConfig(root, "type: companion\n");
    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    await expect(resolveForLaunch(root, store, "working-repo")).rejects.toBeInstanceOf(
      WorkingRepoRequiredError,
    );
  });

  for (const type of ["working", "hub"] as const) {
    test(`rejects an explicitly companion-scoped ${type} root`, async () => {
      const root = await makeTempDir(`launch-${type}-scoped-`);
      await writeFrameworkConfig(root, `type: ${type}\n`);
      const store = new GlobalConfigStore(path.join(root, "config.yaml"));

      await expect(resolveForLaunch(root, store, "companion")).rejects.toBeInstanceOf(
        RepositoryNotFoundError,
      );
    });
  }

  test("throws WorkingRepoRequiredError with mate companion link hint when no companion covers cwd", async () => {
    const root = await makeTempDir("launch-unregistered-");
    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    const error = await resolveForLaunch(root, store).catch((e) => e);

    expect(error).toBeInstanceOf(WorkingRepoRequiredError);
    expect(error.message).toContain("mate companion link");
    expect(error.message).toContain("mate companion list");
    expect(error.message).toContain("mate claude -- --companion");
  });

  async function linkedToMissingFolder(prefix: string, others: string[] = []) {
    const root = await makeTempDir(prefix);
    const repoPath = path.join(root, "working");
    const missing = path.join(root, "acme-companion");
    await fs.mkdir(repoPath, { recursive: true });
    for (const companion of [missing, ...others.map((name) => path.join(root, name))]) {
      await writeRepoLocalRegistryEntry(repoPath, companion, { id: "app", path: repoPath }, "git");
      if (companion !== missing) await fs.mkdir(companion, { recursive: true });
    }
    return {
      root,
      repoPath,
      missing,
      store: new GlobalConfigStore(path.join(root, "config.yaml")),
    };
  }

  test.each([
    ["resolveForLaunch", resolveForLaunch],
    ["resolveFrameworkContext", resolveFrameworkContext],
    ["resolveForCapability", resolveForCapability],
  ] as const)(
    "%s names the folder when the only linked companion is missing",
    async (_name, resolve) => {
      const { repoPath, missing, store } = await linkedToMissingFolder("context-missing-only-");
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});

      try {
        const error = await resolve(repoPath, store).catch((thrown: unknown) => thrown);
        expect(error).toBeInstanceOf(CompanionUnavailableError);
        expect(String(error)).toContain(missing);
        expect(String(error)).toContain("mate companion link");
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  test("a launch uses the live companion and names the missing one", async () => {
    const { root, repoPath, missing, store } = await linkedToMissingFolder("launch-missing-", [
      "other-companion",
    ]);
    const errorSpy = spyOn(console, "error").mockImplementation(() => {});

    try {
      const context = await resolveForLaunch(repoPath, store);
      expect(context.companionPath).toBe(path.join(root, "other-companion"));
      expect(
        errorSpy.mock.calls.flat().filter((line) => String(line).includes(missing)),
      ).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  test.each([
    ["resolveForLaunch", resolveForLaunch],
    ["resolveForCapability", resolveForCapability],
  ] as const)(
    "%s keeps the link to a missing companion while another one lists the repository",
    async (_name, resolve) => {
      const { root, repoPath, store } = await linkedToMissingFolder("context-stand-in-");
      git(repoPath, "init", "-q");
      const other = path.join(root, "other-companion");
      await new CompanionRegistryStore(path.join(other, ".mate", "config", "registry.yaml")).save({
        repos: [{ id: "other-id", path: repoPath }],
      });
      await store.register(other);
      const registry = repoLocalRegistryPath(repoPath);
      const before = await fs.readFile(registry, "utf8");
      const errorSpy = spyOn(console, "error").mockImplementation(() => {});

      try {
        const context = await resolve(repoPath, store);
        expect(context.companionPath).toBe(other);
        expect(context.repositoryId).toBe("other-id");
        expect(context.repository?.id).toBe("other-id");
        expect(await fs.readFile(registry, "utf8")).toBe(before);
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  test("throws AmbiguousCompanionError when multiple companions link the same repo", async () => {
    const root = await makeTempDir("launch-ambiguous-");
    const repoPath = path.join(root, "working");
    const companionA = path.join(root, "companion-a");
    const companionB = path.join(root, "companion-b");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(companionA, { recursive: true });
    await fs.mkdir(companionB, { recursive: true });

    await writeRepoLocalRegistryEntry(repoPath, companionA, { id: "app-a", path: repoPath }, "git");
    await writeRepoLocalRegistryEntry(repoPath, companionB, { id: "app-b", path: repoPath }, "git");

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionA);
    await store.register(companionB);

    await expect(resolveForLaunch(repoPath, store)).rejects.toThrow(AmbiguousCompanionError);
  });
});

describe("resolveForCapability", () => {
  test("prefers companion env vars over a linked working repo", async () => {
    const root = await makeTempDir("cap-working-cwd-");
    const companionPath = path.join(root, "companion");
    const repoPath = path.join(root, "working");
    const wrongCompanionPath = path.join(root, "wrong-companion");
    await fs.mkdir(companionPath, { recursive: true });
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(wrongCompanionPath, { recursive: true });

    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);

    process.env.MATE_ARTIFACT_PATH = wrongCompanionPath;
    process.env.MATE_REPO_ID = "wrong-repo";

    const ctx = await resolveForCapability(repoPath, store);

    expect(ctx.companionPath).toBe(wrongCompanionPath);
    expect(ctx.repositoryId).toBe("wrong-repo");
  });

  test("resolves from companion directory local config using MATE_REPO_ID", async () => {
    const root = await makeTempDir("cap-companion-cwd-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "allowedAgents:\n  - claude\n", "utf8");

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    process.env.MATE_REPO_ID = "second-repo";

    const ctx = await resolveForCapability(root, store);

    expect(ctx.companionPath).toBe(root);
    expect(ctx.repositoryId).toBe("second-repo");
  });

  test("returns an empty repositoryId for companion-root capability context when MATE_REPO_ID is unset", async () => {
    const root = await makeTempDir("cap-companion-no-env-");
    const localConfigPath = path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
    await fs.mkdir(path.dirname(localConfigPath), { recursive: true });
    await fs.writeFile(localConfigPath, "allowedAgents:\n  - claude\n", "utf8");

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    const ctx = await resolveForCapability(root, store);

    expect(ctx.companionPath).toBe(root);
    expect(ctx.repositoryId).toBe("");
  });

  test("throws WorkingRepoRequiredError when no companion or registry match", async () => {
    const root = await makeTempDir("cap-unregistered-");

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    const error = await resolveForCapability(root, store).catch((e) => e);

    expect(error).toBeInstanceOf(WorkingRepoRequiredError);
    expect(error.message).toContain("mate: cap must be run from a working repository directory.");
    expect(error.message).toContain(
      "Run `mate cap` from inside a directory you have registered with:",
    );
  });
});

describe("durable projection refresh", () => {
  const projectionDir = (repoPath: string) => path.join(repoPath, `.${FRAMEWORK_NAME}`);
  const yamlPath = (repoPath: string) => path.join(projectionDir(repoPath), "projection.yaml");
  const envPath = (repoPath: string) => path.join(projectionDir(repoPath), "projection.env");

  async function readProjection(repoPath: string): Promise<ProjectionFile | null> {
    return parseProjectionYaml(await fs.readFile(yamlPath(repoPath), "utf8"));
  }

  async function makeLinkedRepo(prefix: string): Promise<{
    root: string;
    repoPath: string;
    companionPath: string;
    store: GlobalConfigStore;
  }> {
    const root = await makeTempDir(prefix);
    const repoPath = path.join(root, "working");
    const companionPath = path.join(root, "companion");
    await fs.mkdir(repoPath, { recursive: true });
    await fs.mkdir(companionPath, { recursive: true });
    await writeRepoLocalRegistryEntry(
      repoPath,
      companionPath,
      { id: "app", path: repoPath },
      "git",
    );

    const store = new GlobalConfigStore(path.join(root, "config.yaml"));
    await store.register(companionPath);
    return { root, repoPath, companionPath, store };
  }

  async function captureStderr<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
    const lines: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
    try {
      return { result: await run(), lines };
    } finally {
      console.error = original;
    }
  }

  test("resolveForLaunch writes both files with paths for disabled capabilities", async () => {
    const { repoPath, companionPath, store } = await makeLinkedRepo("projection-launch-");

    await resolveForLaunch(repoPath, store);

    const file = await readProjection(repoPath);
    expect(file?.projection).toEqual({
      version,
      companionPath,
      repositoryPath: repoPath,
      repositoryId: "app",
      wrapperBinPath: runtimeWrapperBinPath(),
      reactDoctorBinPath: getReactDoctorBinPath(),
    });
    expect(parseProjectionEnv(await fs.readFile(envPath(repoPath), "utf8"))).toEqual(file);
  });

  test("the projection never carries a predicate or the session guidance payload", async () => {
    const { repoPath, store } = await makeLinkedRepo("projection-no-predicates-");

    await resolveForLaunch(repoPath, store);

    for (const generated of [yamlPath(repoPath), envPath(repoPath)]) {
      const contents = await fs.readFile(generated, "utf8");
      expect(contents).not.toContain("allowedAgents");
      expect(contents).not.toContain("OPENSPEC_ENABLED");
      expect(contents).not.toContain("GIT_AUTO_MODE");
      expect(contents).not.toContain("REACT_DOCTOR_ENABLED");
      expect(contents).not.toContain("MATE_GUIDANCE_JSON");
      expect(contents).not.toContain("MATE_POLICY_JSON");
    }
  });

  test("resolveForCapability writes the projection and keeps its returned match", async () => {
    const { repoPath, companionPath, store } = await makeLinkedRepo("projection-cap-");

    const ctx = await resolveForCapability(repoPath, store);

    expect(ctx.companionPath).toBe(companionPath);
    expect(ctx.repositoryId).toBe("app");
    expect((await readProjection(repoPath))?.projection.companionPath).toBe(companionPath);
  });

  test("a current projection is not rewritten", async () => {
    const { repoPath, store } = await makeLinkedRepo("projection-current-");
    await resolveForLaunch(repoPath, store);

    const stamp = (await readProjection(repoPath))!.stamp;
    const sentinel = renderProjectionYaml({
      stamp,
      projection: { ...(await readProjection(repoPath))!.projection, repositoryId: "sentinel" },
    });
    await fs.writeFile(yamlPath(repoPath), sentinel, "utf8");

    await resolveForLaunch(repoPath, store);
    await resolveForCapability(repoPath, store);

    expect((await readProjection(repoPath))?.projection.repositoryId).toBe("sentinel");
  });

  test("a stale projection is rewritten on the next capability resolution", async () => {
    const { repoPath, store } = await makeLinkedRepo("projection-stale-");
    await resolveForCapability(repoPath, store);
    const fresh = (await readProjection(repoPath))!;

    await fs.writeFile(
      yamlPath(repoPath),
      renderProjectionYaml({
        stamp: "stale",
        projection: { ...fresh.projection, companionPath: "/companions/old" },
      }),
      "utf8",
    );

    await resolveForCapability(repoPath, store);

    expect(await readProjection(repoPath)).toEqual(fresh);
  });

  test("a nested managed invocation does not write a projection", async () => {
    const { repoPath, companionPath, store } = await makeLinkedRepo("projection-managed-");
    process.env.MATE_ARTIFACT_PATH = companionPath;
    process.env.MATE_REPO_ID = "app";

    await resolveForLaunch(repoPath, store);
    await resolveForCapability(repoPath, store);

    expect(await fileExists(yamlPath(repoPath))).toBe(false);
  });

  test("a read-only Working Repository still launches, warning instead of failing", async () => {
    const { repoPath, companionPath, store } = await makeLinkedRepo("projection-readonly-");
    await makeFolderUnwritable(projectionDir(repoPath));

    try {
      const { result, lines } = await captureStderr(() => resolveForLaunch(repoPath, store));

      expect(result.companionPath).toBe(companionPath);
      expect(result.repositoryId).toBe("app");
      expect(lines.some((line) => line.includes("failed to write the projection for app"))).toBe(
        true,
      );
      expect(await fileExists(yamlPath(repoPath))).toBe(false);
    } finally {
      await makeFolderWritable(projectionDir(repoPath));
    }
  });

  test("resolveFrameworkContext writes nothing, even from a linked Working Repository", async () => {
    const { repoPath, store } = await makeLinkedRepo("projection-framework-ctx-");

    await resolveFrameworkContext(repoPath, store);

    expect(await fileExists(yamlPath(repoPath))).toBe(false);
    expect(await fileExists(envPath(repoPath))).toBe(false);
  });

  test("a companion resolved without a Working Repository writes nothing", async () => {
    const root = await makeTempDir("projection-companion-only-");
    await writeFrameworkConfig(root, "type: companion\n");
    const store = new GlobalConfigStore(path.join(root, "config.yaml"));

    const { result, lines } = await captureStderr(() => resolveForCapability(root, store));

    expect(result.companionPath).toBe(root);
    expect(await fileExists(path.join(projectionDir(root), "projection.yaml"))).toBe(false);
    expect(lines).toEqual([]);
  });

  describe("ambiguous companion link", () => {
    async function linkSecondCompanion(root: string, repoPath: string): Promise<void> {
      const second = path.join(root, "companion-b");
      await fs.mkdir(second, { recursive: true });
      await upsertRepoLocalCompanionPointer(repoPath, second, "app", "git");
    }

    test("resolveForCapability writes nothing and still resolves to the same companion", async () => {
      const { root, repoPath, companionPath, store } =
        await makeLinkedRepo("projection-ambig-cap-");
      await linkSecondCompanion(root, repoPath);

      const ctx = await resolveForCapability(repoPath, store);

      expect(ctx.companionPath).toBe(companionPath);
      expect(await fileExists(yamlPath(repoPath))).toBe(false);
    });

    test("resolveForLaunch reports the ambiguity and writes nothing", async () => {
      const { root, repoPath, store } = await makeLinkedRepo("projection-ambig-launch-");
      await linkSecondCompanion(root, repoPath);

      await expect(resolveForLaunch(repoPath, store)).rejects.toBeInstanceOf(
        AmbiguousCompanionError,
      );
      expect(await fileExists(yamlPath(repoPath))).toBe(false);
    });

    test("an existing projection survives ambiguity appearing later", async () => {
      const { root, repoPath, companionPath, store } = await makeLinkedRepo(
        "projection-ambig-existing-",
      );
      await resolveForLaunch(repoPath, store);
      const before = await fs.readFile(yamlPath(repoPath), "utf8");

      await linkSecondCompanion(root, repoPath);
      await resolveForCapability(repoPath, store);

      expect(await fs.readFile(yamlPath(repoPath), "utf8")).toBe(before);
      expect(parseProjectionYaml(before)?.projection.companionPath).toBe(companionPath);
    });
  });
});
