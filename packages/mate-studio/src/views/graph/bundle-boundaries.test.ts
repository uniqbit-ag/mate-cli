import fs from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

const SRC = path.resolve(import.meta.dir, "../..");
const SPEC_GRAPH = path.join(SRC, "views/graph/spec-graph");

const SPECIFIER =
  /(?:^|\n)\s*(?:import|export)\b[^"';]*?from\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\brequire\s*\(\s*["']([^"']+)["']\s*\)|(?:^|\n)\s*import\s*["']([^"']+)["']/g;

function specifiers(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  return [...source.matchAll(SPECIFIER)].map((match) => match.slice(1).find(Boolean)!);
}

function resolved(file: string, specifier: string): string | null {
  const bare = specifier.split("?")[0]!;
  const target = bare.startsWith("@/")
    ? path.join(SRC, bare.slice(2))
    : bare.startsWith(".")
      ? path.resolve(path.dirname(file), bare)
      : null;
  return target?.replace(/\.(?:[cm]?[jt]sx?)$/, "") ?? null;
}

function sourceFiles(): string[] {
  return fs
    .readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((entry) => /\.(?:ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry))
    .map((entry) => path.join(SRC, entry));
}

describe("graph bundle boundaries", () => {
  test("the graph model stays free of graphology and sigma", () => {
    const renderer = specifiers(path.join(SRC, "views/graph/model.ts")).filter(
      (specifier) => specifier.startsWith("graphology") || specifier.startsWith("sigma"),
    );
    expect(renderer).toEqual([]);
  });

  test("only the lazily loaded graph canvas imports spec-graph", () => {
    const importers = sourceFiles()
      .filter((file) =>
        specifiers(file).some((specifier) => resolved(file, specifier) === SPEC_GRAPH),
      )
      .map((file) => path.relative(SRC, file));
    expect(importers).toEqual([path.join("views", "graph", "graph-canvas.tsx")]);
  });
});
