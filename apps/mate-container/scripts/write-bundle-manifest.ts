#!/usr/bin/env bun
/**
 *   bun scripts/write-bundle-manifest.ts /opt/mate/prebuilt <mate-version>
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface BundleManifest {
  mateVersion: string;
  packages: Record<string, string>;
  target: { platform: string; arch: string; nodeVersion: string };
  fingerprint: string;
  builtAt: string;
}

/** Deterministic across builds of the same tree: sorted, and content-addressed. */
export function fingerprint(root: string): string {
  const hash = crypto.createHash("sha256");
  const walk = (directory: string, prefix: string): void => {
    for (const entry of fs
      .readdirSync(directory, { withFileTypes: true })
      .toSorted((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(directory, entry.name);
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        hash.update(`l:${relative}:${fs.readlinkSync(full)}\n`);
        continue;
      }
      if (entry.isDirectory()) {
        hash.update(`d:${relative}\n`);
        walk(full, relative);
        continue;
      }
      hash.update(`f:${relative}:`);
      hash.update(fs.readFileSync(full));
      hash.update("\n");
    }
  };
  walk(path.resolve(root), "");
  return hash.digest("hex");
}

export function buildManifest(bundle: string, mateVersion: string): BundleManifest {
  const manifest = JSON.parse(fs.readFileSync(path.join(bundle, "package.json"), "utf8")) as {
    dependencies?: Record<string, string>;
  };
  const packages: Record<string, string> = {};
  for (const name of Object.keys(manifest.dependencies ?? {})) {
    const installed = JSON.parse(
      fs.readFileSync(
        path.join(bundle, "node_modules", ...name.split("/"), "package.json"),
        "utf8",
      ),
    ) as { version: string };
    packages[name] = installed.version;
  }
  return {
    mateVersion,
    packages,
    target: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.versions.node,
    },
    fingerprint: fingerprint(bundle),
    builtAt: new Date().toISOString(),
  };
}

function manifestPathBesideBundle(bundle: string): string {
  return path.join(path.dirname(path.resolve(bundle)), "prebuilt-manifest.json");
}

if (import.meta.main) {
  const [bundle, mateVersion] = process.argv.slice(2);
  if (!bundle || !mateVersion) {
    process.stderr.write("write-bundle-manifest: <bundle> and <mate-version> are required\n");
    process.exit(1);
  }
  const manifest = buildManifest(bundle, mateVersion);
  const file = manifestPathBesideBundle(bundle);
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`${file}\n`);
}
