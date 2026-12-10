import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

/**
 * The bindings module wires each runtime's modules; none of them may import it back, at any depth.
 * Type-only and dynamic imports are exempt: they load nothing at import time.
 */

const BINDINGS = path.join(import.meta.dir, "agent-runtime-bindings.ts");

const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)(?:[^;'"]*?\s+from\s+)?["']([^"']+)["']/gm;

/** Relative value-import specifiers of a module. */
function valueImports(source: string): string[] {
  return [...source.matchAll(STATIC_IMPORT)]
    .map((match) => match[1]!)
    .filter((spec) => spec.startsWith("."));
}

function resolveModule(from: string, spec: string): string | undefined {
  const base = path.resolve(path.dirname(from), spec.replace(/\.js$/, ""));
  return [`${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), base].find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

/** The shortest import chain from `start` back to itself, or `undefined` when there is none. */
function findCycle(
  start: string,
  importsOf: (file: string) => readonly string[],
): string[] | undefined {
  const parent = new Map<string, string>();
  const queue = [start];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const dependency of importsOf(file)) {
      if (dependency === start) {
        const chain = [file];
        while (parent.has(chain[0]!)) chain.unshift(parent.get(chain[0]!)!);
        return [...chain, start];
      }
      if (seen.has(dependency)) continue;
      seen.add(dependency);
      parent.set(dependency, file);
      queue.push(dependency);
    }
  }
  return undefined;
}

const fromDisk = (file: string) =>
  valueImports(readFileSync(file, "utf8")).flatMap((spec) => resolveModule(file, spec) ?? []);

describe("the Agent Runtime bindings import graph", () => {
  test("no module the bindings load imports them back", () => {
    const cycle = findCycle(BINDINGS, fromDisk)?.map((file) =>
      path.relative(import.meta.dir, file),
    );
    expect(cycle).toBeUndefined();
  });

  test("finds a cycle through value imports and ignores type-only and dynamic ones", () => {
    const sources: Record<string, string> = {
      a: 'import { b } from "./b";\nimport type { C } from "./c";',
      b: 'import { type X, d } from "./d";\nconst lazy = () => import("./a");',
      c: 'import { a } from "./a";',
      d: 'export { a } from "./a";',
    };
    const graph = (file: string) => valueImports(sources[file] ?? "").map((spec) => spec.slice(2));
    expect(findCycle("a", graph)).toEqual(["a", "b", "d", "a"]);

    sources.d = "export const d = 1;";
    expect(findCycle("a", graph)).toBeUndefined();
  });
});
