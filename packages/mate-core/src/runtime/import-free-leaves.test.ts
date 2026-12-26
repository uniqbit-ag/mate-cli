import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

const SPECIFIER =
  /(?:^|\n)\s*(?:import|export)\b[^"';]*?from\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s*["']([^"']+)["']/g;

function specifiers(relative: string): string[] {
  const source = fs.readFileSync(path.join(import.meta.dir, relative), "utf8");
  return [...source.matchAll(SPECIFIER)].map((match) => match.slice(1).find(Boolean)!);
}

describe("import-free runtime leaves", () => {
  test("Studio's browser bundle can load the workflow model", () => {
    expect(specifiers("workflow/workflow.ts")).toEqual([]);
  });

  test("Studio's browser bundle can load the workflow position", () => {
    expect(specifiers("../lib/workflow/position.ts")).toEqual([
      "../../runtime/workflow/workflow",
      "./handoff",
    ]);
    expect(specifiers("../lib/workflow/handoff.ts")).toEqual(["../../runtime/skill-prefix"]);
    expect(specifiers("skill-prefix.ts")).toEqual(["./agent-runtimes", "./escape-regexp"]);
    expect(specifiers("escape-regexp.ts")).toEqual([]);
  });

  test("Studio's browser bundle can load the spec graph model", () => {
    expect(specifiers("../cli/commands/studio/graph-model.ts")).toEqual([]);
  });

  test("plugin view bundles can load Studio's connection", () => {
    expect(specifiers("../cli/commands/studio/connection.ts")).toEqual(["./routes"]);
    expect(specifiers("../cli/commands/studio/routes.ts")).toEqual([]);
  });

  test("the docs check scripts can load the Agent Runtime Registry", () => {
    expect(specifiers("agent-runtimes.ts")).toEqual([]);
  });

  test("the Claude workflow-turn shim can load turn-state.mjs without a TypeScript loader", () => {
    const found = specifiers("turn-state.mjs");
    expect(found.length).toBeGreaterThan(0);
    expect(found.filter((specifier) => !specifier.startsWith("node:"))).toEqual([]);
  });

  test("the docs command check can load the command catalog", () => {
    const outside = reachable("../cli/command-catalog/index.ts").filter(
      (file) => !file.startsWith("cli/command-catalog/"),
    );
    expect(outside).toEqual(["cli/completion/shells.ts", "runtime/agent-runtimes.ts"]);
  });

  test("the docs name check can load the delivery stages", () => {
    expect(reachable("../lib/delivery/stages.ts")).toEqual([
      "lib/delivery/stages.ts",
      "runtime/workflow/workflow.ts",
    ]);
  });
});

function reachable(relative: string): string[] {
  const src = path.join(import.meta.dir, "..");
  const seen = new Set<string>();
  const queue = [path.join(import.meta.dir, relative)];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const key = path.relative(src, file);
    if (seen.has(key)) continue;
    seen.add(key);
    for (const specifier of specifiers(path.relative(import.meta.dir, file))) {
      if (!specifier.startsWith(".")) {
        seen.add(specifier);
        continue;
      }
      const base = path.resolve(path.dirname(file), specifier);
      const resolved = [base, `${base}.ts`, path.join(base, "index.ts")].find(
        (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
      );
      if (resolved === undefined) throw new Error(`${key}: cannot resolve ${specifier}`);
      queue.push(resolved);
    }
  }
  return [...seen].sort();
}
