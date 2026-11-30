import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

const EXTENSION_ROOT = path.resolve(import.meta.dirname);
const CORE_ROOT = path.resolve(EXTENSION_ROOT, "..");
const REPO_ROOT = path.resolve(CORE_ROOT, "../..");
const CORE_SRC = path.join(CORE_ROOT, "src");

const IMPORT_PATTERN =
  /(?:import|export)\s+(?!type\b)[^"']*from\s+["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g;

function readJson(file: string): any {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function sourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory() ? sourceFiles(path.join(dir, entry.name)) : [path.join(dir, entry.name)],
    )
    .filter((file) => /\.ts$/.test(file) && !file.endsWith(".test.ts"));
}

function specifiersOf(file: string): string[] {
  return [...fs.readFileSync(file, "utf8").matchAll(IMPORT_PATTERN)]
    .map((match) => match[1] ?? match[2])
    .filter((specifier): specifier is string => Boolean(specifier));
}

describe("pi extension packaging", () => {
  test("ships the folder and leaves its tests out of the package", () => {
    const { files } = readJson(path.join(CORE_ROOT, "package.json"));

    expect(files).toContain("pi-extension/");
    expect(files).toContain("!pi-extension/**/*.test.ts");
  });

  test("is linted and formatted with the other shipped runtimes", () => {
    const { scripts } = readJson(path.join(CORE_ROOT, "package.json"));

    for (const name of ["lint", "lint:fix", "format", "format:check"]) {
      expect(scripts[name]).toContain("pi-extension/");
    }
  });

  test("is typechecked, with its tests excluded like the other shipped runtimes", () => {
    const tsconfig = readJson(path.join(REPO_ROOT, "tsconfig.json"));

    expect(tsconfig.include).toContain("packages/mate-core/pi-extension/**/*.ts");
    expect(tsconfig.exclude).toContain("packages/mate-core/pi-extension/**/*.test.ts");
  });
});

describe("pi extension import isolation", () => {
  test("the entry imports only node builtins at top level; mate-core loads lazily", () => {
    const entry = path.join(EXTENSION_ROOT, "index.ts");
    const staticSpecifiers = [
      ...fs
        .readFileSync(entry, "utf8")
        .matchAll(/^(?:import|export)\s+(?!type\b)[^"'\n]*from\s+["']([^"']+)["']/gm),
    ].map((match) => match[1]!);

    expect(staticSpecifiers.filter((specifier) => !specifier.startsWith("node:"))).toEqual([]);
  });

  test("the extension reaches mate-core only through the session-runtime modules", () => {
    const allowed = [
      path.join(CORE_SRC, "runtime"),
      path.join(CORE_SRC, "opencode"),
      path.join(CORE_SRC, "pi"),
      path.join(CORE_SRC, "lib", "orchestrator", "session-context-link"),
    ];
    const violations: string[] = [];
    for (const file of [
      ...sourceFiles(EXTENSION_ROOT),
      ...sourceFiles(path.join(CORE_SRC, "pi")),
    ]) {
      for (const specifier of specifiersOf(file)) {
        const where = `${path.relative(CORE_ROOT, file)}: ${specifier}`;
        if (specifier.startsWith("@uniqbit/mate-core")) violations.push(where);
        if (!specifier.startsWith(".")) continue;
        const target = path.resolve(path.dirname(file), specifier);
        const inside = (root: string) => target === root || target.startsWith(root + path.sep);
        const own = [EXTENSION_ROOT, path.join(CORE_SRC, "pi")].some(inside);
        if (!own && !allowed.some(inside)) violations.push(where);
      }
    }

    expect(violations).toEqual([]);
  });
});

/**
 * pi loads the extension with its own TypeScript loader, which does not parse
 * JSX: one `.tsx` file anywhere in what the extension imports makes the whole
 * extension fail to start ("ParseError ... confirm-prompt.tsx").
 */
describe("pi extension import closure", () => {
  const CANDIDATES = ["", ".ts", ".tsx", "/index.ts", "/index.tsx"];
  const UI_PACKAGES = new Set(["ink", "react", "react-dom", "ink-text-input"]);

  function resolveSource(from: string, specifier: string): string | null {
    const base = path.resolve(path.dirname(from), specifier);
    for (const suffix of CANDIDATES) {
      const candidate = base + suffix;
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  }

  function closureOf(entries: string[]): { files: Set<string>; packages: Set<string> } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [...entries];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (files.has(file)) continue;
      files.add(file);
      for (const specifier of specifiersOf(file)) {
        if (!specifier.startsWith(".")) {
          packages.add(specifier.split("/")[0]!);
          continue;
        }
        const target = resolveSource(file, specifier);
        if (target) queue.push(target);
      }
    }
    return { files, packages };
  }

  test("reaches no JSX file and no UI package, whichever way the session context is resolved", () => {
    const { files, packages } = closureOf([
      path.join(EXTENSION_ROOT, "index.ts"),
      path.join(CORE_SRC, "pi", "extension-core.ts"),
    ]);

    expect([...files].filter((file) => file.endsWith(".tsx"))).toEqual([]);
    expect([...packages].filter((name) => UI_PACKAGES.has(name))).toEqual([]);
  });

  test("walks the lazily imported registry check too", () => {
    const { files } = closureOf([path.join(CORE_SRC, "pi", "extension-core.ts")]);

    expect(
      [...files].some((file) =>
        file.endsWith(path.join("orchestrator", "session-context-link.ts")),
      ),
    ).toBe(true);
  });
});
