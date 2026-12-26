import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import * as workspace from "./workspace";

const FORBIDDEN = ["ink", "react", "@xterm", "@wterm", "@opentui"];

const IMPORTS = [
  /^\s*(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/gm,
  /^\s*import\s*["']([^"']+)["']/gm,
  /\b(?:import|require)\(\s*["'`]([^"'`]+)["'`]/g,
];

function resolveLocal(from: string, specifier: string): string {
  const base = path.resolve(path.dirname(from), specifier);
  const found = [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((candidate) =>
    fs.statSync(candidate, { throwIfNoEntry: false })?.isFile(),
  );
  if (!found) throw new Error(`${from} imports ${specifier}, which the test cannot resolve`);
  return found;
}

/** Every package the imports from `entry` reach, with the files that import it. */
function packagesFrom(entry: string): Map<string, string[]> {
  const packages = new Map<string, string[]>();
  const visited = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (visited.has(file)) continue;
    visited.add(file);
    if (!/\.tsx?$/.test(file)) continue;
    const source = fs.readFileSync(file, "utf8");
    for (const [, specifier] of IMPORTS.flatMap((form) => [...source.matchAll(form)])) {
      if (specifier!.startsWith(".")) queue.push(resolveLocal(file, specifier!));
      else packages.set(specifier!, [...(packages.get(specifier!) ?? []), file]);
    }
  }
  return packages;
}

const forbiddenIn = (packages: Map<string, string[]>): string[] =>
  [...packages.keys()].filter((name) =>
    FORBIDDEN.some((forbidden) => name === forbidden || name.startsWith(`${forbidden}/`)),
  );

const temporary: string[] = [];

afterEach(() => {
  for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the import graph", () => {
  test("holds no terminal or React package", () => {
    const packages = packagesFrom(path.join(import.meta.dirname, "workspace.ts"));
    expect([...packages.keys()]).toContain("yaml");
    expect(forbiddenIn(packages)).toEqual([]);
  });

  test.each([
    'import "ink";',
    'import { Box } from "ink";',
    'import React, {\n  useState,\n} from "react";',
    'export { jsx } from "react/jsx-runtime";',
    'export * from "@xterm/xterm";',
    'const load = () => import("ink");',
    'const load = () => import(\n  "@opentui/core"\n);',
    'const react = require("react");',
  ])("the test sees %s in a file further down", (line) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mate-import-graph-"));
    temporary.push(dir);
    fs.writeFileSync(path.join(dir, "entry.ts"), 'export { below } from "./below";\n');
    fs.writeFileSync(path.join(dir, "below.ts"), `${line}\nexport const below = 1;\n`);
    expect(forbiddenIn(packagesFrom(path.join(dir, "entry.ts")))).toHaveLength(1);
  });
});

test("the export offers these values and no other", () => {
  expect(Object.keys(workspace).toSorted()).toEqual([
    "ClaudeExecutableError",
    "WORKFLOWS_DIR",
    "WORKSPACE_STARTERS",
    "builtinWorkflowText",
    "checkWorkflowText",
    "companionHasOpenSpec",
    "createHarnessChatAgent",
    "createWorkItem",
    "evaluateCompanionWrite",
    "loadWorkflowCatalog",
    "openWorkItems",
    "resolveClaudeExecutable",
    "resolveWritePolicy",
    "secretRefusal",
  ]);
});

test("the package offers the module as ./workspace, and its comment says how stable it is", async () => {
  expect(import.meta.resolve("@uniqbit/mate-core/workspace")).toBe(
    import.meta.resolve("./workspace.ts"),
  );
  const source = await Bun.file(path.join(import.meta.dirname, "workspace.ts")).text();
  expect(source).toContain("Not a stable API");
  expect(source).toContain("pins mate-core exactly");
});
