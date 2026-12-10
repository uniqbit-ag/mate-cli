import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, test } from "bun:test";

import { managedRuntimes } from "./agent-runtimes";

/**
 * Only the Agent Runtime Registry lists runtimes: a source module that declares its own array
 * literal or string union of two or more managed runtime ids fails here. Object keys (per-runtime
 * implementations) and comments are exempt.
 */

const SRC = path.join(import.meta.dir, "..");
const EXEMPT = new Set([
  path.join("runtime", "agent-runtimes.ts"),
  path.join("lib", "orchestrator", "agent-runtime-bindings.ts"),
]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : sourceFiles(full);
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    if (entry.name.endsWith(".d.ts")) return [];
    return [full];
  });
}

/**
 * The code of a module with comments blanked and string contents kept, so a list in a comment is
 * no match while a quoted id still is. Template literals are kept whole.
 */
export function withoutComments(source: string): string {
  let out = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const end = source.indexOf("\n", index);
      index = end < 0 ? source.length : end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? source.length : end + 2;
      out += " ";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < source.length && source[end] !== char) {
        // A quote that reaches the line's end is JSX text, e.g. an apostrophe, not a string.
        if (char !== "`" && source[end] === "\n") break;
        end += source[end] === "\\" ? 2 : 1;
      }
      if (source[end] !== char) {
        out += char;
        index += 1;
        continue;
      }
      out += source.slice(index, end + 1);
      index = end + 1;
      continue;
    }
    out += char;
    index += 1;
  }
  return out;
}

const ID = `["'](?:${managedRuntimes().join("|")})["']`;
/** `"a" | "b"`, as a type. */
const UNION = new RegExp(`${ID}\\s*\\|\\s*${ID}`);
/** An array literal of string literals only, e.g. `["a", "b", "c"]`. */
const ARRAY = /\[\s*(?:["'][^"'\n]*["']\s*,\s*)+["'][^"'\n]*["']\s*,?\s*\]/g;

/** Each runtime list in `code`, as written. */
export function runtimeLists(code: string): string[] {
  const found: string[] = [];
  const union = UNION.exec(code);
  if (union) found.push(union[0]);
  for (const [array] of code.matchAll(ARRAY)) {
    const ids = array.match(new RegExp(ID, "g")) ?? [];
    if (ids.length >= 2) found.push(array);
  }
  return found;
}

describe("the Agent Runtime Registry guard", () => {
  test("no module outside the registry lists managed runtimes", () => {
    const offenders = sourceFiles(SRC).flatMap((file) => {
      const relative = path.relative(SRC, file);
      if (EXEMPT.has(relative)) return [];
      const lists = runtimeLists(withoutComments(readFileSync(file, "utf8")));
      return lists.map((list) => `${relative}: ${list.replace(/\s+/g, " ")}`);
    });
    expect(offenders).toEqual([]);
  });

  test("catches an array and a union, and spares comments and object keys", () => {
    expect(runtimeLists(withoutComments('const X = ["claude", "opencode"];'))).toHaveLength(1);
    expect(runtimeLists(withoutComments('type X = "pi" | "agy";'))).toHaveLength(1);
    expect(runtimeLists(withoutComments('// ["claude", "opencode"]\nconst y = 1;'))).toEqual([]);
    expect(runtimeLists(withoutComments("const X = { claude: 1, opencode: 2 };"))).toEqual([]);
    expect(runtimeLists(withoutComments('const X = ["claude", "acme"];'))).toEqual([]);
  });
});
