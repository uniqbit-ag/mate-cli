import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

const PLUGIN_ROOT = path.resolve(import.meta.dirname, "..");
const CORE_SRC = path.resolve(PLUGIN_ROOT, "..", "src");

const ALLOWED_CORE_DIRECTORIES = ["runtime", "opencode"].map((entry) => path.join(CORE_SRC, entry));
const ALLOWED_CORE_FILES = [path.join(CORE_SRC, "brand", "palette.ts")];

const IMPORT_PATTERN =
  /(?:import|export)[^"']*from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

function listSourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? listSourceFiles(path.join(dir, entry.name))
        : [path.join(dir, entry.name)],
    )
    .filter((file) => /\.(ts|tsx)$/.test(file) && !file.endsWith(".test.ts"));
}

function resolveModule(fromFile: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(fromFile), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mjs`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

function isAllowedCore(file: string): boolean {
  if (ALLOWED_CORE_FILES.includes(file)) return true;
  return ALLOWED_CORE_DIRECTORIES.some(
    (directory) => file === directory || file.startsWith(directory + path.sep),
  );
}

function violationsFrom(entry: string): string[] {
  const violations: string[] = [];
  const chains = new Map<string, string[]>([[entry, [entry]]]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    const chain = chains.get(file)!;
    const show = (specifier: string) =>
      [...chain.map((link) => path.relative(PLUGIN_ROOT, link)), specifier].join(" -> ");
    for (const match of fs.readFileSync(file, "utf8").matchAll(IMPORT_PATTERN)) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;
      if (specifier.startsWith("@uniqbit/mate-core")) {
        violations.push(show(specifier));
        continue;
      }
      if (!specifier.startsWith(".")) continue;
      const target = resolveModule(file, specifier) ?? path.resolve(path.dirname(file), specifier);
      const inPlugin = target.startsWith(PLUGIN_ROOT + path.sep);
      if (!inPlugin && !isAllowedCore(target)) {
        violations.push(show(path.relative(PLUGIN_ROOT, target)));
        continue;
      }
      if (chains.has(target) || !fs.existsSync(target)) continue;
      if (inPlugin) continue;
      chains.set(target, [...chain, target]);
      queue.push(target);
    }
  }
  return violations;
}

const SERVER_ENTRIES = [
  path.join(PLUGIN_ROOT, "src", "server.ts"),
  path.join(CORE_SRC, "opencode", "index.ts"),
];

const PACKAGE_NAME = "@uniqbit/mate-core";
const PACKAGE_EXPORTS: Record<string, string> = JSON.parse(
  fs.readFileSync(path.resolve(CORE_SRC, "..", "package.json"), "utf8"),
).exports;

function resolveSelfImport(specifier: string): string | null {
  if (specifier !== PACKAGE_NAME && !specifier.startsWith(`${PACKAGE_NAME}/`)) return null;
  const subpath = `.${specifier.slice(PACKAGE_NAME.length)}`;
  const target = PACKAGE_EXPORTS[subpath];
  if (!target) throw new Error(`${specifier} matches no export of ${PACKAGE_NAME}`);
  return path.resolve(CORE_SRC, "..", target);
}

const ANY_SPECIFIER =
  /(?:import|export)[^"']*from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']/g;

function tuiReachedFrom(entry: string): string[] {
  const reached: string[] = [];
  const seen = new Set([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (file.endsWith(".tsx")) reached.push(path.relative(PLUGIN_ROOT, file));
    for (const match of fs.readFileSync(file, "utf8").matchAll(ANY_SPECIFIER)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier) continue;
      if (/^(@opentui\/|solid-js(\/|$))/.test(specifier)) {
        reached.push(`${path.relative(PLUGIN_ROOT, file)} -> ${specifier}`);
        continue;
      }
      const target = specifier.startsWith(".")
        ? resolveModule(file, specifier)
        : resolveSelfImport(specifier);
      if (!target || seen.has(target)) continue;
      seen.add(target);
      queue.push(target);
    }
  }
  return reached;
}

describe("OpenCode plugin import isolation", () => {
  test("the server entries reach no OpenTUI or Solid module, transitively", () => {
    expect(SERVER_ENTRIES.flatMap(tuiReachedFrom)).toEqual([]);
  });

  test("reaches mate-core only through the session-runtime modules, transitively", () => {
    const violations = new Set<string>();
    for (const file of listSourceFiles(PLUGIN_ROOT)) {
      for (const violation of violationsFrom(file)) violations.add(violation);
    }
    expect([...violations]).toEqual([]);
  });
});
