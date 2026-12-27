import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RECORD_FILE = "release-packs.json";
const PACKAGES = {
  "@uniqbit/mate-core": "packages/mate-core",
  "@uniqbit/mate": "apps/mate-cli",
  "@uniqbit/mate-mcp": "apps/mate-mcp",
};

interface ReleasePacksRecord {
  version: string;
  packages: Record<string, string>;
}

function integrityIn(dir: string, name: string, version: string): string {
  const tarball = path.join(dir, `${name.slice(1).replace("/", "-")}-${version}.tgz`);
  return `sha512-${createHash("sha512").update(fs.readFileSync(tarball)).digest("base64")}`;
}

function record(version: string, root: string): void {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "mate-release-packs-"));
  try {
    const packages: ReleasePacksRecord["packages"] = {};
    for (const [name, dir] of Object.entries(PACKAGES)) {
      const pack = spawnSync("npm", ["pack", "--pack-destination", dest, "--loglevel", "error"], {
        cwd: path.join(root, dir),
        env: { ...process.env, CI: "1" },
        stdio: "inherit",
      });
      if (pack.status !== 0) throw new Error(`packing ${name} failed.`);
      packages[name] = integrityIn(dest, name, version);
    }
    const content: ReleasePacksRecord = { version, packages };
    fs.writeFileSync(path.join(root, RECORD_FILE), `${JSON.stringify(content, null, 2)}\n`);
    execFileSync("git", ["add", RECORD_FILE], { cwd: root, stdio: "inherit" });
  } finally {
    fs.rmSync(dest, { recursive: true, force: true });
  }
}

function verify(version: string, packDir: string, root: string): void {
  const recorded = JSON.parse(
    fs.readFileSync(path.join(root, RECORD_FILE), "utf8"),
  ) as ReleasePacksRecord;
  if (recorded.version !== version) {
    throw new Error(
      `${RECORD_FILE} names version ${recorded.version}, but this release is ${version}.`,
    );
  }
  for (const name of Object.keys(PACKAGES)) {
    const packed = integrityIn(packDir, name, version);
    if (recorded.packages[name] !== packed) {
      throw new Error(
        `${name}@${version} would publish as ${packed}, but ${RECORD_FILE} names ${recorded.packages[name]}.`,
      );
    }
  }
}

const [command, version, ...rest] = process.argv.slice(2);
const root = path.resolve(import.meta.dirname, "..");
try {
  if (command === "record" && version && rest.length === 0) record(version, root);
  else if (command === "verify" && version && rest.length === 1) verify(version, rest[0]!, root);
  else throw new Error("usage: release-packs.ts record <version> | verify <version> <pack-dir>");
} catch (error) {
  console.error(`Error: ${(error as Error).message}`);
  process.exit(1);
}
