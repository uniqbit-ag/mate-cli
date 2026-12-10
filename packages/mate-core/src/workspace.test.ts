import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import * as workspace from "./workspace";

const FORBIDDEN_PACKAGES = ["ink", "@xterm/", "@wterm/", "@opentui/", "react"];

/**
 * Walks static `import ... from "..."` and `export ... from "..."` edges starting from `entry`
 * inside `packages/mate-core/src/` to ensure `@uniqbit/mate-core/workspace` never pulls in TUI or
 * React UI packages.
 */
function collectTransitiveExternalImports(entryFile: string): Map<string, string[]> {
  const visited = new Set<string>();
  const externals = new Map<string, string[]>();
  const queue = [path.resolve(entryFile)];

  const SPECIFIER = /(?:import|export)\s+(?:type\s+)?[\s\S]*?\bfrom\s+["']([^"']+)["']/g;

  const resolveLocal = (fromFile: string, specifier: string): string | null => {
    const base = path.resolve(path.dirname(fromFile), specifier);
    for (const candidate of [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.mts`,
      path.join(base, "index.ts"),
      path.join(base, "index.tsx"),
    ]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    }
    return null;
  };

  while (queue.length > 0) {
    const current = queue.pop()!;
    if (visited.has(current)) continue;
    visited.add(current);

    const source = fs.readFileSync(current, "utf8");
    for (const match of source.matchAll(SPECIFIER)) {
      const spec = match[1]!;
      if (spec.startsWith(".")) {
        const resolved = resolveLocal(current, spec);
        if (resolved) queue.push(resolved);
      } else {
        const list = externals.get(spec) ?? [];
        list.push(path.relative(import.meta.dirname, current));
        externals.set(spec, list);
      }
    }
  }

  return externals;
}

describe("@uniqbit/mate-core/workspace headless contract", () => {
  test("transitively imports zero TUI or React UI packages", () => {
    const externals = collectTransitiveExternalImports(
      path.join(import.meta.dirname, "workspace.ts"),
    );
    const violations: string[] = [];
    for (const [pkg, importers] of externals.entries()) {
      const forbidden = FORBIDDEN_PACKAGES.some(
        (prefix) => pkg === prefix || pkg.startsWith(prefix),
      );
      if (forbidden) {
        violations.push(`${pkg} (imported by ${importers.join(", ")})`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("exposes core workflow, writePolicy, git sync, secret guard, and chat harness APIs", () => {
    expect(typeof workspace.readWorkflows).toBe("function");
    expect(typeof workspace.loadWorkflows).toBe("function");
    expect(typeof workspace.createWorkItem).toBe("function");
    expect(typeof workspace.openWork).toBe("function");
    expect(typeof workspace.resolveWritePolicy).toBe("function");
    expect(typeof workspace.evaluateCompanionWrite).toBe("function");
    expect(typeof workspace.resolveCompanionSources).toBe("function");
    expect(typeof workspace.companionGit).toBe("function");
    expect(typeof workspace.syncCompanionUnattended).toBe("function");
    expect(typeof workspace.secretRefusal).toBe("function");
    expect(typeof workspace.createHarnessChatAgent).toBe("function");
    expect(typeof workspace.companionSkills).toBe("function");
    expect(typeof workspace.readMcpManager).toBe("function");
  });
});
