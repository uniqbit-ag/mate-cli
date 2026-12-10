import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  getActiveDistribution,
  resetActiveDistribution,
  setActiveDistribution,
} from "../distribution";
import {
  getOpenCodePluginRoot,
  getAgyHooksRoot,
  getPiExtensionRoot,
  validateOpenCodePluginAssets,
  validateAgyHookAssets,
  validatePiExtensionAssets,
  withoutMateWrapperDirs,
} from "./package-paths";

const tempRoots: string[] = [];

afterEach(async () => {
  resetActiveDistribution();
  await Promise.all(
    tempRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function useAssetRoots(assetRoots: string[]): void {
  const { config, registry } = getActiveDistribution();
  setActiveDistribution({ config: { ...config, assetRoots }, registry });
}

describe("getOpenCodePluginRoot", () => {
  test("defaults to mate-core's bundled opencode-plugin directory", () => {
    const root = getOpenCodePluginRoot();

    expect(path.isAbsolute(root)).toBe(true);
    expect(root).toBe(path.resolve(import.meta.dirname, "..", "..", "opencode-plugin"));
  });

  test("prefers the first distribution asset root that ships opencode-plugin/", async () => {
    const bare = await makeTempDir("acme-assets-bare-");
    const shipping = await makeTempDir("acme-assets-plugin-");
    await fs.mkdir(path.join(shipping, "opencode-plugin"));
    useAssetRoots([bare, shipping]);

    expect(getOpenCodePluginRoot()).toBe(path.join(shipping, "opencode-plugin"));
  });

  test("falls back to the bundled copy when no asset root ships it", async () => {
    useAssetRoots([await makeTempDir("acme-assets-bare-")]);

    expect(getOpenCodePluginRoot()).toBe(
      path.resolve(import.meta.dirname, "..", "..", "opencode-plugin"),
    );
  });
});

describe("validateOpenCodePluginAssets", () => {
  test("accepts the bundled plugin", () => {
    expect(() => validateOpenCodePluginAssets()).not.toThrow();
  });

  test("names every missing entry and tells the user to reinstall", async () => {
    const broken = await makeTempDir("acme-opencode-plugin-broken-");

    expect(() => validateOpenCodePluginAssets(broken)).toThrow(/server\.ts/);
    expect(() => validateOpenCodePluginAssets(broken)).toThrow(/tui\.tsx/);
    expect(() => validateOpenCodePluginAssets(broken)).toThrow(/[Rr]einstall/);
  });
});

describe("withoutMateWrapperDirs", () => {
  test("drops Mate's wrapper directories, also through a symlink, and keeps the rest", async () => {
    const root = await makeTempDir("mate-wrapper-dirs-");
    const wrappers = path.join(root, "wrappers", "bin");
    const linked = path.join(root, "linked-wrappers");
    const tools = path.join(root, "tools");
    await fs.mkdir(wrappers, { recursive: true });
    await fs.mkdir(tools);
    await fs.symlink(wrappers, linked);

    const pathValue = [wrappers, tools, linked].join(path.delimiter);

    expect(withoutMateWrapperDirs(pathValue, [wrappers])).toBe(tools);
  });

  test("leaves PATH unchanged without wrapper directories", () => {
    const pathValue = ["/acme/bin", "/usr/bin"].join(path.delimiter);
    expect(withoutMateWrapperDirs(pathValue, [""])).toBe(pathValue);
  });
});

describe("getPiExtensionRoot", () => {
  test("defaults to mate-core's bundled pi-extension directory", () => {
    expect(getPiExtensionRoot()).toBe(path.resolve(import.meta.dirname, "../../pi-extension"));
  });

  test("prefers a distribution asset root that ships pi-extension", async () => {
    const shipping = await makeTempDir("acme-pi-assets-");
    await fs.mkdir(path.join(shipping, "pi-extension"));
    useAssetRoots([await makeTempDir("acme-no-pi-"), shipping]);

    expect(getPiExtensionRoot()).toBe(path.join(shipping, "pi-extension"));
  });
});

describe("validatePiExtensionAssets", () => {
  test("accepts a folder with the extension entry", async () => {
    const root = await makeTempDir("acme-pi-ok-");
    await fs.writeFile(path.join(root, "index.ts"), "export default () => {};\n");

    expect(() => validatePiExtensionAssets(root)).not.toThrow();
  });

  test("names the missing entry and says to reinstall", async () => {
    const broken = await makeTempDir("acme-pi-broken-");

    expect(() => validatePiExtensionAssets(broken)).toThrow(/index\.ts/);
    expect(() => validatePiExtensionAssets(broken)).toThrow(/[Rr]einstall/);
  });
});

describe("getAgyHooksRoot", () => {
  test("is the package's own agy-hooks folder and ships the guard shim", () => {
    const root = getAgyHooksRoot();

    expect(path.basename(root)).toBe("agy-hooks");
    expect(() => validateAgyHookAssets(root)).not.toThrow();
  });

  test("names a missing guard entry and the reinstall", () => {
    expect(() => validateAgyHookAssets(path.join(os.tmpdir(), "acme-missing-agy-hooks"))).toThrow(
      /guard\.mjs[\s\S]*Reinstall Mate/,
    );
  });
});
