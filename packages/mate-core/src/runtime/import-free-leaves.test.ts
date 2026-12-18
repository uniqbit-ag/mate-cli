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
    expect(specifiers("skill-prefix.ts")).toEqual(["./agent-runtimes"]);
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
});
