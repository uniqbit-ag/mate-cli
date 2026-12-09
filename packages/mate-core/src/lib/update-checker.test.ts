import type { ExecFileOptions, SpawnSyncOptions } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import {
  UpdateStateStore,
  enforceUpdateIfRequired,
  fetchLatestVersion,
  getCurrentVersion,
  getUpdateChannel,
  isCanaryVersion,
  isLocalVersion,
  isNewer,
  scheduleBackgroundCheck,
  showUpdateBannerIfAvailable,
  updateCheckerDeps,
} from "./update-checker";
import { installPublicPackageSync, publicNpmDeps, PUBLIC_NPM_REGISTRY } from "./public-npm";
import { getActiveDistribution, setActiveDistribution } from "../distribution";

/** Assigned, not spied, so `mock.restore()` alone would leak the fakes into later files. */
const originalDeps = {
  execFile: publicNpmDeps.execFile,
  now: updateCheckerDeps.now,
  toIsoString: updateCheckerDeps.toIsoString,
};

const originalArgv1 = process.argv[1];

beforeEach(() => {
  // A source run (argv[1] ends in .ts, as under bun test) skips the banner; pin a packaged entry.
  process.argv[1] = "/usr/lib/node_modules/@uniqbit/mate/dist/cli.mjs";
  publicNpmDeps.execFile = fakeExecFile(async () => ({ stdout: "9.9.9\n", stderr: "" }));
  updateCheckerDeps.now = () => Date.now();
  updateCheckerDeps.toIsoString = () => new Date().toISOString();
});

afterEach(() => {
  process.argv[1] = originalArgv1 as string;
  mock.restore();
  publicNpmDeps.execFile = originalDeps.execFile;
  updateCheckerDeps.now = originalDeps.now;
  updateCheckerDeps.toIsoString = originalDeps.toIsoString;
});

function createStore(state: { lastChecked: string; latestVersion: string | null }) {
  return {
    load: mock(async () => state),
    save: mock(async (_state: { lastChecked: string; latestVersion: string | null }) => {}),
  };
}

function fakeExecFile(
  fake: (
    command: string,
    args?: readonly string[] | null,
    options?: ExecFileOptions,
  ) => Promise<{ stdout: string; stderr: string }>,
): typeof publicNpmDeps.execFile {
  return mock(fake) as unknown as typeof publicNpmDeps.execFile;
}

describe("isNewer", () => {
  test("major version upgrade", () => {
    expect(isNewer("2.0.0", "1.9.9")).toBe(true);
  });

  test("minor version upgrade", () => {
    expect(isNewer("1.2.0", "1.1.9")).toBe(true);
  });

  test("patch version upgrade", () => {
    expect(isNewer("1.0.2", "1.0.1")).toBe(true);
  });

  test("newer canary sequence is newer", () => {
    expect(isNewer("0.16.0-canary.1", "0.16.0-canary.0")).toBe(true);
  });

  test("stable release is newer than a same-base prerelease", () => {
    expect(isNewer("0.16.0", "0.16.0-canary.1")).toBe(true);
  });

  test("canary prerelease is not newer than its stable release", () => {
    expect(isNewer("0.16.0-canary.1", "0.16.0")).toBe(false);
  });

  test("same version is not newer", () => {
    expect(isNewer("1.0.0", "1.0.0")).toBe(false);
  });

  test("older major is not newer", () => {
    expect(isNewer("0.9.9", "1.0.0")).toBe(false);
  });

  test("older minor is not newer", () => {
    expect(isNewer("1.0.9", "1.1.0")).toBe(false);
  });

  test("older patch is not newer", () => {
    expect(isNewer("1.0.0", "1.0.1")).toBe(false);
  });

  test("release is not newer than a local build of the same version", () => {
    expect(isNewer("0.20.0", "0.20.0-local.0")).toBe(false);
  });

  test("later release is newer than a local build", () => {
    expect(isNewer("0.20.0", "0.19.0-local.2")).toBe(true);
    expect(isNewer("0.21.0", "0.20.0-local.0")).toBe(true);
  });
});

describe("isCanaryVersion", () => {
  test("detects a canary prerelease version", () => {
    expect(isCanaryVersion("0.11.0-canary.8")).toBe(true);
  });

  test("treats a stable version as non-canary", () => {
    expect(isCanaryVersion("0.11.0")).toBe(false);
  });
});

describe("isLocalVersion", () => {
  test("detects a local test build version", () => {
    expect(isLocalVersion("0.18.1-local.3")).toBe(true);
  });

  test("treats canary and stable versions as non-local", () => {
    expect(isLocalVersion("0.18.1-canary.2")).toBe(false);
    expect(isLocalVersion("0.18.1")).toBe(false);
  });
});

describe("getUpdateChannel", () => {
  test("selects canary for a canary version", () => {
    expect(getUpdateChannel("0.16.0-canary.1")).toBe("canary");
  });

  test("selects latest for a stable version", () => {
    expect(getUpdateChannel("0.16.0")).toBe("latest");
  });
});

describe("update helpers", () => {
  test("returns the packaged current version", () => {
    expect(getCurrentVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("UpdateStateStore resolves the default missing state", async () => {
    const store = new UpdateStateStore();

    await expect((store as any).onMissing()).resolves.toEqual({
      lastChecked: "",
      latestVersion: null,
    });
  });

  test("UpdateStateStore scopes its state file to the update package", () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.16.0-canary.0" },
    });

    try {
      expect(new UpdateStateStore("@acme/mate").configPath).toContain(
        "update-state-acme-mate-canary.yaml",
      );
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("UpdateStateStore retains the stable cache filename", () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.16.0" },
    });

    try {
      expect(new UpdateStateStore("@acme/mate").configPath).toContain(
        "update-state-acme-mate.yaml",
      );
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("distributions with different update packages use separate state files", () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: {
        ...previous.config,
        update: { packageName: "@acme/mate", registry: "https://npm.acme.test/" },
      },
    });

    try {
      expect(new UpdateStateStore().configPath).not.toBe(
        new UpdateStateStore("@uniqbit/mate").configPath,
      );
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("shows an update banner when a newer version is available", async () => {
    const store = createStore({ lastChecked: "", latestVersion: "999.0.0" });
    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write;

    try {
      await showUpdateBannerIfAvailable(store as never);
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderrChunks.join("")).toContain("update available");
    expect(stderrChunks.join("")).toContain("Run `mate update`");
  });

  test("shows no update banner on a source run", async () => {
    process.argv[1] = "/work/mate-cli/packages/mate-core/src/cli/index.ts";
    const store = createStore({ lastChecked: "", latestVersion: "999.0.0" });
    const stderrWrite = mock(() => true);
    const originalWrite = process.stderr.write;
    process.stderr.write = stderrWrite as typeof process.stderr.write;

    try {
      await showUpdateBannerIfAvailable(store as never);
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderrWrite).not.toHaveBeenCalled();
  });

  test("does not show a banner when no newer version is available", async () => {
    const store = createStore({ lastChecked: "", latestVersion: getCurrentVersion() });
    const stderrWrite = mock(() => true);
    const originalWrite = process.stderr.write;
    process.stderr.write = stderrWrite as typeof process.stderr.write;

    try {
      await showUpdateBannerIfAvailable(store as never);
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderrWrite).not.toHaveBeenCalled();
  });

  test("does not show a banner for a local build of the cached release version", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.20.0-local.0" },
    });
    const store = createStore({ lastChecked: "", latestVersion: "0.20.0" });
    const stderrWrite = mock(() => true);
    const originalWrite = process.stderr.write;
    process.stderr.write = stderrWrite as typeof process.stderr.write;

    try {
      await showUpdateBannerIfAvailable(store as never);
    } finally {
      process.stderr.write = originalWrite;
      setActiveDistribution(previous);
    }

    expect(stderrWrite).not.toHaveBeenCalled();
  });

  test("shows a banner but does not block a local build of an older release version", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.19.0-local.2", update: { enforce: true } },
    });
    const store = createStore({ lastChecked: "", latestVersion: "0.20.0" });
    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write;

    try {
      await expect(enforceUpdateIfRequired(store as never)).resolves.toBe(false);
      await showUpdateBannerIfAvailable(store as never);
    } finally {
      process.stderr.write = originalWrite;
      setActiveDistribution(previous);
    }

    expect(stderrChunks.join("")).toContain("update available (0.19.0-local.2 → 0.20.0)");
    expect(stderrChunks.join("")).not.toContain("update required");
  });

  test("swallows banner load failures", async () => {
    const stderrWrite = mock(() => true);
    const originalWrite = process.stderr.write;
    process.stderr.write = stderrWrite as typeof process.stderr.write;

    try {
      await expect(
        showUpdateBannerIfAvailable({
          load: async () => {
            throw new Error("boom");
          },
        } as never),
      ).resolves.toBeUndefined();
    } finally {
      process.stderr.write = originalWrite;
    }

    expect(stderrWrite).not.toHaveBeenCalled();
  });

  test("fetches and trims the latest npm version", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.16.0" },
    });
    publicNpmDeps.execFile = fakeExecFile(async (command, args, options) => {
      expect(command).toBe("npm");
      expect(args).toEqual([
        "view",
        "@uniqbit/mate@latest",
        "version",
        `--registry=${PUBLIC_NPM_REGISTRY}`,
        `--@uniqbit:registry=${PUBLIC_NPM_REGISTRY}`,
      ]);
      expect(options).toMatchObject({ timeout: 10_000 });

      const userConfigPath = options?.env?.NPM_CONFIG_USERCONFIG;
      expect(userConfigPath).toBeTruthy();
      await expect(fs.readFile(userConfigPath!, "utf8")).resolves.toBe(
        `registry=${PUBLIC_NPM_REGISTRY}\n@uniqbit:registry=${PUBLIC_NPM_REGISTRY}\n`,
      );

      return { stdout: "1.2.3\n", stderr: "" };
    });

    try {
      await expect(fetchLatestVersion()).resolves.toBe("1.2.3");
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("queries the canary npm dist-tag for a canary version", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.16.0-canary.0" },
    });
    publicNpmDeps.execFile = fakeExecFile(async (command, args) => {
      expect(command).toBe("npm");
      expect(args?.slice(0, 3)).toEqual(["view", "@uniqbit/mate@canary", "version"]);
      return { stdout: "0.16.0-canary.1\n", stderr: "" };
    });

    try {
      await expect(fetchLatestVersion()).resolves.toBe("0.16.0-canary.1");
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("uses the distribution update package and registry outside the caller's npm project", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: {
        ...previous.config,
        version: "0.16.0-canary.0",
        update: {
          packageName: "@acme/mate",
          registry: "https://npm.acme.test/",
        },
      },
    });

    publicNpmDeps.execFile = fakeExecFile(async (command, args, options) => {
      expect(command).toBe("npm");
      expect(args).toEqual([
        "view",
        "@acme/mate@canary",
        "version",
        "--registry=https://npm.acme.test/",
        "--@acme:registry=https://npm.acme.test/",
      ]);
      const cwd = options?.cwd as string;
      expect(cwd).not.toBe(process.cwd());
      expect(fsSync.readFileSync(path.join(cwd, "package.json"), "utf8").trim()).toBe("{}");
      expect(fsSync.existsSync(path.join(cwd, ".npmrc"))).toBe(false);
      const userConfigPath = options?.env?.NPM_CONFIG_USERCONFIG;
      expect(userConfigPath).toBeTruthy();
      await expect(fs.readFile(userConfigPath!, "utf8")).resolves.toBe(
        "registry=https://npm.acme.test/\n@acme:registry=https://npm.acme.test/\n",
      );
      return { stdout: "2.3.4\n", stderr: "" };
    });

    try {
      await expect(fetchLatestVersion()).resolves.toBe("2.3.4");
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("uses the configured registry for global installation", () => {
    const originalSpawnSync = publicNpmDeps.spawnSync;
    const spawnSync = mock(
      (command: string, args?: readonly string[], options?: SpawnSyncOptions) => {
        expect(command).toBe("npm");
        expect(args).toEqual(["install", "-g", "@acme/mate@2.3.4"]);
        const userConfigPath = options?.env?.NPM_CONFIG_USERCONFIG;
        expect(userConfigPath).toBeTruthy();
        expect(fsSync.readFileSync(userConfigPath!, "utf8")).toBe(
          "registry=https://npm.acme.test/\n@acme:registry=https://npm.acme.test/\n",
        );
        return { status: 0, error: undefined } as never;
      },
    );
    publicNpmDeps.spawnSync = spawnSync as unknown as typeof publicNpmDeps.spawnSync;

    try {
      expect(installPublicPackageSync("@acme/mate@2.3.4", "https://npm.acme.test/").status).toBe(0);
    } finally {
      publicNpmDeps.spawnSync = originalSpawnSync;
    }
  });

  test("schedules a background update check once the cache is older than six hours", async () => {
    const staleDate = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    const store = createStore({ lastChecked: staleDate, latestVersion: null });
    updateCheckerDeps.toIsoString = () => "2026-01-01T00:00:00.000Z";

    await scheduleBackgroundCheck(store as never);

    expect(store.save).toHaveBeenCalledTimes(1);
  });

  test("schedules and saves a background update check when the cache is stale", async () => {
    const staleDate = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const store = createStore({ lastChecked: staleDate, latestVersion: null });
    updateCheckerDeps.toIsoString = () => "2026-01-01T00:00:00.000Z";

    await scheduleBackgroundCheck(store as never);

    expect(store.load).toHaveBeenCalledTimes(1);
    expect(store.save).toHaveBeenCalledTimes(1);
    expect(store.save.mock.calls[0]?.[0]).toEqual({
      lastChecked: "2026-01-01T00:00:00.000Z",
      latestVersion: "9.9.9",
    });
  });

  test("skips the background update check when it ran recently", async () => {
    const store = createStore({ lastChecked: new Date().toISOString(), latestVersion: null });

    await scheduleBackgroundCheck(store as never);

    expect(store.load).toHaveBeenCalledTimes(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  test("enforceUpdateIfRequired blocks when the distribution enforces updates and a newer version is cached", async () => {
    const previousArgv = process.argv[1];
    process.argv[1] = "/usr/lib/node_modules/mate/dist/cli.mjs";
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, update: { enforce: true } },
    });
    const store = createStore({ lastChecked: "", latestVersion: "999.0.0" });
    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write;

    try {
      await expect(enforceUpdateIfRequired(store as never)).resolves.toBe(true);
    } finally {
      process.stderr.write = originalWrite;
      setActiveDistribution(previous);
      process.argv[1] = previousArgv as string;
    }

    expect(stderrChunks.join("")).toContain("update required");
    expect(stderrChunks.join("")).toContain("Run `mate update`");
  });

  test("enforceUpdateIfRequired does not block a source run and prints nothing", async () => {
    const previousArgv = process.argv[1];
    process.argv[1] = "/work/mate-cli/packages/mate-core/src/cli/index.ts";
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, update: { enforce: true } },
    });
    const store = createStore({ lastChecked: "", latestVersion: "999.0.0" });
    const stderrChunks: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write;

    try {
      await expect(enforceUpdateIfRequired(store as never)).resolves.toBe(false);
    } finally {
      process.stderr.write = originalWrite;
      setActiveDistribution(previous);
      process.argv[1] = previousArgv as string;
    }

    expect(stderrChunks.join("")).toBe("");
  });

  test("enforceUpdateIfRequired does not block when the distribution does not enforce updates", async () => {
    const store = createStore({ lastChecked: "", latestVersion: "999.0.0" });

    await expect(enforceUpdateIfRequired(store as never)).resolves.toBe(false);
    expect(store.load).not.toHaveBeenCalled();
  });

  test("enforceUpdateIfRequired does not block when already up to date", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, update: { enforce: true } },
    });
    const store = createStore({ lastChecked: "", latestVersion: getCurrentVersion() });

    try {
      await expect(enforceUpdateIfRequired(store as never)).resolves.toBe(false);
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("enforceUpdateIfRequired does not block a local test build", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, version: "0.18.1-local.1", update: { enforce: true } },
    });
    const store = createStore({ lastChecked: "", latestVersion: "999.0.0" });

    try {
      await expect(enforceUpdateIfRequired(store as never)).resolves.toBe(false);
    } finally {
      setActiveDistribution(previous);
    }
    expect(store.load).not.toHaveBeenCalled();
  });

  test("enforceUpdateIfRequired never blocks on state-load failures", async () => {
    const previous = getActiveDistribution();
    setActiveDistribution({
      ...previous,
      config: { ...previous.config, update: { enforce: true } },
    });

    try {
      await expect(
        enforceUpdateIfRequired({
          load: async () => {
            throw new Error("boom");
          },
        } as never),
      ).resolves.toBe(false);
    } finally {
      setActiveDistribution(previous);
    }
  });

  test("swallows background check failures", async () => {
    publicNpmDeps.execFile = fakeExecFile(async () => {
      throw new Error("network");
    });
    const store = createStore({ lastChecked: "", latestVersion: null });

    await scheduleBackgroundCheck(store as never);

    expect(store.load).toHaveBeenCalledTimes(1);
    expect(store.save).not.toHaveBeenCalled();
  });

  test("does not cache an invalid registry version", async () => {
    publicNpmDeps.execFile = fakeExecFile(async () => ({ stdout: "not-a-version\n", stderr: "" }));
    const store = createStore({ lastChecked: "", latestVersion: "0.16.0-canary.0" });

    await scheduleBackgroundCheck(store as never);

    expect(store.save).not.toHaveBeenCalled();
  });
});
