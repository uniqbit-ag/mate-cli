import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import {
  copies,
  manifestPath,
  readManifest,
  updateManifest,
  withCopies,
} from "../../runtime/runtime-document-manifest";
import {
  PI_EXTENSION_SHIM_PATH,
  piExtensionShimPresent,
  removePiExtensionShim,
  withdrawPiExtensionShim,
  writePiExtensionShim,
} from "./projection-pi-extension";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

const RUNTIME_ENTRY = "/home/acme/.mate/runtime/pi-extension/index.ts";
const SHIM = `export { default } from ${JSON.stringify(RUNTIME_ENTRY)};\n`;

async function workingRepo(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "acme-pi-shim-"));
  tempRoots.push(root);
  const repoPath = path.join(root, "working");
  await fs.mkdir(repoPath, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  return repoPath;
}

const shimOf = (repoPath: string) => path.join(repoPath, ...PI_EXTENSION_SHIM_PATH.split("/"));

const sha256 = (text: string) => crypto.createHash("sha256").update(text).digest("hex");

async function exists(candidate: string): Promise<boolean> {
  return fs.lstat(candidate).then(
    () => true,
    () => false,
  );
}

async function putUserFile(repoPath: string, relative: string, content: string): Promise<void> {
  const target = path.join(repoPath, ...relative.split("/"));
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

describe("writing the pi extension shim", () => {
  test("writes a one-line re-export of the runtime entry and records it for pi", async () => {
    const repoPath = await workingRepo();

    const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect(report.state).toBe("written");
    expect(report.changed?.written).toEqual([PI_EXTENSION_SHIM_PATH]);
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe(SHIM);
    expect(SHIM.trimEnd().split("\n")).toHaveLength(1);
    expect(copies(await readManifest(repoPath), "pi")).toEqual({
      [PI_EXTENSION_SHIM_PATH]: { runtime: "pi", sha256: sha256(SHIM) },
    });
    expect(await piExtensionShimPresent(repoPath)).toBe(true);
  });

  test("a second pass changes nothing", async () => {
    const repoPath = await workingRepo();
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
    const before = await fs.stat(shimOf(repoPath));
    const manifestBefore = await readManifest(repoPath);

    const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect(report.state).toBe("current");
    expect(report.warnings ?? []).toEqual([]);
    expect(report.changed?.written ?? []).toEqual([]);
    expect((await fs.stat(shimOf(repoPath))).mtimeMs).toBe(before.mtimeMs);
    expect(await readManifest(repoPath)).toEqual(manifestBefore);
  });

  test("rewrites its own unedited shim when the runtime entry moves", async () => {
    const repoPath = await workingRepo();
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
    const moved = "/other/home/.mate/runtime/pi-extension/index.ts";

    const report = await writePiExtensionShim(repoPath, moved);

    expect(report.state).toBe("written");
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe(
      `export { default } from ${JSON.stringify(moved)};\n`,
    );
  });

  // A folder made read-only through its mode stays writable on Windows, which keeps no mode bits.
  test.skipIf(process.platform === "win32")(
    "a failed rewrite leaves the record claiming the old shim, not an edit",
    async () => {
      const repoPath = await workingRepo();
      await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
      const moved = "/other/home/.mate/runtime/pi-extension/index.ts";
      const extensions = path.join(repoPath, ".pi", "extensions");
      await fs.chmod(extensions, 0o555);
      try {
        await expect(writePiExtensionShim(repoPath, moved)).rejects.toThrow();
      } finally {
        await fs.chmod(extensions, 0o755);
      }

      expect(copies(await readManifest(repoPath), "pi")[PI_EXTENSION_SHIM_PATH]?.sha256).toBe(
        sha256(SHIM),
      );
      const report = await writePiExtensionShim(repoPath, moved);
      expect(report.state).toBe("written");
      expect(report.warnings ?? []).toEqual([]);
    },
  );

  // A folder made read-only through its mode stays writable on Windows, which keeps no mode bits.
  test.skipIf(process.platform === "win32")(
    "a first write whose record fails leaves no shim it does not own",
    async () => {
      const repoPath = await workingRepo();
      const manifestHolder = path.dirname(manifestPath(repoPath));
      await fs.mkdir(manifestHolder, { recursive: true });
      await fs.chmod(manifestHolder, 0o555);
      try {
        await expect(writePiExtensionShim(repoPath, RUNTIME_ENTRY)).rejects.toThrow();
      } finally {
        await fs.chmod(manifestHolder, 0o755);
      }

      expect(await exists(shimOf(repoPath))).toBe(false);
      const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
      expect(report.state).toBe("written");
      expect(report.warnings ?? []).toEqual([]);
    },
  );

  test("leaves a file it does not own untouched and warns", async () => {
    const repoPath = await workingRepo();
    await putUserFile(repoPath, PI_EXTENSION_SHIM_PATH, "export default () => {};\n");

    const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe("export default () => {};\n");
    expect(copies(await readManifest(repoPath), "pi")).toEqual({});
    expect(report.state).not.toBe("written");
    expect(report.warnings?.join("\n")).toContain(PI_EXTENSION_SHIM_PATH);
  });

  test("leaves a directory or link at the path untouched and warns", async () => {
    const repoPath = await workingRepo();
    await fs.mkdir(shimOf(repoPath), { recursive: true });

    const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect((await fs.lstat(shimOf(repoPath))).isDirectory()).toBe(true);
    expect(report.warnings?.join("\n")).toContain(PI_EXTENSION_SHIM_PATH);
  });

  test("keeps a shim the user edited and says so", async () => {
    const repoPath = await workingRepo();
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
    await fs.writeFile(shimOf(repoPath), `${SHIM}// mine\n`);

    const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe(`${SHIM}// mine\n`);
    expect(report.warnings?.join("\n")).toContain("edited locally");
    expect(copies(await readManifest(repoPath), "pi")[PI_EXTENSION_SHIM_PATH]?.sha256).toBe(
      sha256(SHIM),
    );
  });

  test("touches no other file under .pi", async () => {
    const repoPath = await workingRepo();
    await putUserFile(repoPath, ".pi/settings.json", '{"theme":"dark"}\n');
    await putUserFile(repoPath, ".pi/extensions/own.ts", "export default () => {};\n");

    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect(await fs.readFile(path.join(repoPath, ".pi", "settings.json"), "utf8")).toBe(
      '{"theme":"dark"}\n',
    );
    expect(await fs.readFile(path.join(repoPath, ".pi", "extensions", "own.ts"), "utf8")).toBe(
      "export default () => {};\n",
    );
  });
});

describe("a symlinked .pi", () => {
  async function symlinkedPi(): Promise<{ repoPath: string; outside: string }> {
    const repoPath = await workingRepo();
    const outside = path.join(path.dirname(repoPath), "acme-outside-pi");
    await fs.mkdir(outside, { recursive: true });
    await fs.symlink(outside, path.join(repoPath, ".pi"));
    return { repoPath, outside };
  }

  test("a wrap pass writes nothing through it and warns", async () => {
    const { repoPath, outside } = await symlinkedPi();
    await putUserFile(outside, "extensions/mate.ts", "export default () => {};\n");
    const before = await fs.readFile(path.join(outside, "extensions", "mate.ts"), "utf8");

    const report = await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    expect(await fs.readFile(path.join(outside, "extensions", "mate.ts"), "utf8")).toBe(before);
    expect(report.state).toBe("current");
    expect(report.warnings?.join("\n")).toContain(".pi is a symbolic link");
    expect(await piExtensionShimPresent(repoPath)).toBe(false);
  });

  test("a withdraw deletes nothing through it and drops the record", async () => {
    const { repoPath, outside } = await symlinkedPi();
    await updateManifest(repoPath, (manifest) =>
      withCopies(manifest, "pi", {
        [PI_EXTENSION_SHIM_PATH]: { runtime: "pi", sha256: sha256(SHIM) },
      }),
    );
    await putUserFile(outside, "extensions/mate.ts", SHIM);
    const before = await fs.readFile(path.join(outside, "extensions", "mate.ts"), "utf8");

    const report = await withdrawPiExtensionShim(repoPath);

    expect(await fs.readFile(path.join(outside, "extensions", "mate.ts"), "utf8")).toBe(before);
    expect(report.warnings?.join("\n")).toContain(".pi is a symbolic link");
    expect(copies(await readManifest(repoPath), "pi")).toEqual({});
  });
});

describe("withdrawing the pi extension shim", () => {
  test("deletes what the wrap wrote, its record, and the folders that held only it", async () => {
    const repoPath = await workingRepo();
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    const report = await withdrawPiExtensionShim(repoPath);

    expect(report.state).toBe("written");
    expect(report.changed?.removed).toEqual([PI_EXTENSION_SHIM_PATH]);
    expect(await exists(path.join(repoPath, ".pi"))).toBe(false);
    expect(copies(await readManifest(repoPath), "pi")).toEqual({});
    expect(await piExtensionShimPresent(repoPath)).toBe(false);
  });

  test("keeps the other .pi files and the folders they live in", async () => {
    const repoPath = await workingRepo();
    await putUserFile(repoPath, ".pi/settings.json", '{"theme":"dark"}\n');
    await putUserFile(repoPath, ".pi/extensions/own.ts", "export default () => {};\n");
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    await withdrawPiExtensionShim(repoPath);

    expect(await exists(shimOf(repoPath))).toBe(false);
    expect(await exists(path.join(repoPath, ".pi", "settings.json"))).toBe(true);
    expect(await exists(path.join(repoPath, ".pi", "extensions", "own.ts"))).toBe(true);
  });

  test("is silent when nothing was wrapped", async () => {
    const repoPath = await workingRepo();

    const report = await withdrawPiExtensionShim(repoPath);

    expect(report.state).toBe("current");
    expect(await exists(path.join(repoPath, ".pi"))).toBe(false);
  });

  test("keeps a shim the user edited, and stops claiming it", async () => {
    const repoPath = await workingRepo();
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
    await fs.writeFile(shimOf(repoPath), `${SHIM}// mine\n`);

    await withdrawPiExtensionShim(repoPath);

    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe(`${SHIM}// mine\n`);
    expect(copies(await readManifest(repoPath), "pi")).toEqual({});
  });
});

describe("removing the pi extension shim on unwrap or cleanup", () => {
  test("removes exactly the shim and its record", async () => {
    const repoPath = await workingRepo();
    await putUserFile(repoPath, ".pi/settings.json", "{}\n");
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);

    const removed = await removePiExtensionShim(repoPath);

    expect(removed).toBe("removed");
    expect(await exists(shimOf(repoPath))).toBe(false);
    expect(await exists(path.join(repoPath, ".pi", "settings.json"))).toBe(true);
    expect(copies(await readManifest(repoPath), "pi")).toEqual({});
  });

  test("keeps a user-edited shim", async () => {
    const repoPath = await workingRepo();
    await writePiExtensionShim(repoPath, RUNTIME_ENTRY);
    await fs.writeFile(shimOf(repoPath), "// my own extension\n");

    const removed = await removePiExtensionShim(repoPath);

    expect(removed).toEqual({
      state: "absent",
      kept: [],
      keptFor: [],
      warnings: [`${PI_EXTENSION_SHIM_PATH} was edited locally; left in place`],
    });
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe("// my own extension\n");
    expect(copies(await readManifest(repoPath), "pi")).toEqual({});
  });

  test("never removes a file it did not write", async () => {
    const repoPath = await workingRepo();
    await putUserFile(repoPath, PI_EXTENSION_SHIM_PATH, SHIM);

    const removed = await removePiExtensionShim(repoPath);

    expect(removed).toBe("absent");
    expect(await fs.readFile(shimOf(repoPath), "utf8")).toBe(SHIM);
  });

  test("answers absent when nothing was wrapped", async () => {
    expect(await removePiExtensionShim(await workingRepo())).toBe("absent");
  });
});
