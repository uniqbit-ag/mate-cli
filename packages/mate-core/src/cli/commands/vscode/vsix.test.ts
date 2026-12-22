import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, mock, test } from "bun:test";

import { getActiveDistribution, setActiveDistribution } from "../../../distribution";
import { publicNpmDeps } from "../../../lib/public-npm";
import { resolveVsix, VSIX_FILE, vsixExtraction, vsixResolverDeps } from "./vsix";

let home: string;
const originalHome = process.env.HOME;
const originalExecFile = publicNpmDeps.execFile;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), "acme-vsix-home-"));
  process.env.HOME = home;
});

afterEach(async () => {
  process.env.HOME = originalHome;
  publicNpmDeps.execFile = originalExecFile;
  await fs.rm(home, { recursive: true, force: true });
});

test("a VSIX cached before the v2 layout is not reused", async () => {
  const legacy = path.join(home, ".mate", "cache", "vscode", "1.2.3");
  await fs.mkdir(legacy, { recursive: true });
  await fs.writeFile(path.join(legacy, VSIX_FILE), "old");
  const pack = mock(async (_spec: string, destination: string) =>
    path.join(destination, "acme.tgz"),
  );

  const file = await resolveVsix(
    { version: "1.2.3" },
    {
      exists: vsixResolverDeps.exists,
      pack,
      extract: (_tarball, destination) => fs.writeFile(destination, "new"),
    },
  );

  expect(pack).toHaveBeenCalledTimes(1);
  expect(file).toBe(path.join(home, ".mate", "cache", "vscode", "v2", "1.2.3", VSIX_FILE));
});

test("the VSIX download uses the distribution's update registry", async () => {
  const previous = getActiveDistribution();
  setActiveDistribution({
    ...previous,
    config: { ...previous.config, update: { registry: "https://npm.acme.test/" } },
  });
  const execFile = mock(async (_file: string, _args: readonly string[]) => ({
    stdout: "acme.tgz\n",
    stderr: "",
  }));
  publicNpmDeps.execFile = execFile;

  try {
    await vsixResolverDeps.pack("@uniqbit/mate-vscode@1.2.3", home);
  } finally {
    setActiveDistribution(previous);
  }

  expect(execFile.mock.calls[0]?.[1]).toContain("--registry=https://npm.acme.test/");
});

test("tar gets no drive letter: it runs in the tarball's folder with relative names", () => {
  const cache = "C:\\Users\\acme\\.mate\\cache\\vscode\\v2\\1.2.3";
  expect(vsixExtraction(`${cache}\\acme.tgz`, cache, path.win32)).toEqual({
    args: ["-xzf", "acme.tgz", `package/${VSIX_FILE}`],
    cwd: cache,
  });
  expect(vsixExtraction(`${cache}\\acme.tgz`, `${cache}\\out`, path.win32)).toEqual({
    args: ["-xzf", "acme.tgz", "-C", "out", `package/${VSIX_FILE}`],
    cwd: cache,
  });
});

test("extracts the VSIX from the package tarball and removes the tarball", async () => {
  const source = path.join(home, "acme-source");
  await fs.mkdir(path.join(source, "package"), { recursive: true });
  await fs.writeFile(path.join(source, "package", VSIX_FILE), "acme-vsix");
  const cache = path.join(home, "acme-cache");
  await fs.mkdir(cache);
  const tarball = path.join(cache, "acme.tgz");
  execFileSync(
    "tar",
    ["-czf", path.relative(source, tarball).split(path.sep).join("/"), "package"],
    {
      cwd: source,
    },
  );
  const target = path.join(cache, `.${VSIX_FILE}.pending`);

  await vsixResolverDeps.extract(tarball, target);

  expect(await fs.readFile(target, "utf8")).toBe("acme-vsix");
  expect(await fs.readdir(cache)).toEqual([path.basename(target)]);
});
