import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import { createTempDir } from "../../test/fixtures";

const root = path.resolve(import.meta.dirname, "../..");
const CORE = "packages/mate-core/src";

let workspace: string;

beforeAll(async () => {
  workspace = await createTempDir("mate-oxlint-rules-");
  for (const file of [".oxlintrc.json", "scripts/oxlint/mate-plugin.mjs"]) {
    fs.cpSync(path.join(root, file), path.join(workspace, file));
  }
});

afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

function reports(rule: string, file: string, source: string): number {
  const target = path.join(workspace, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, source);
  const result = spawnSync(
    path.join(root, "node_modules/.bin/oxlint"),
    ["--quiet", "--format=json", file],
    { cwd: workspace, encoding: "utf8" },
  );
  fs.rmSync(target);
  const output = JSON.parse(result.stdout) as {
    diagnostics: { code: string }[];
    number_of_files: number;
  };
  expect(output.number_of_files).toBe(1);
  return output.diagnostics.filter(({ code }) => code === `mate(${rule})`).length;
}

describe("mate/no-local-record-guard", () => {
  const rule = "no-local-record-guard";
  const guard = `export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
`;

  test.each([
    ["a function", guard],
    [
      "an arrow function under another name",
      "export const isMapping = (value: unknown): value is Record<string, unknown> => !!value;\n",
    ],
    [
      "a type split over several lines",
      "export const isMapping = (value: unknown): value is Record<\n  string,\n  unknown\n> => !!value;\n",
    ],
  ])("refuses a local guard written as %s", (_form, source) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(1);
  });

  test("accepts a guard for another type", () => {
    const source = `export const isNames = (value: unknown): value is Record<string, string> => !!value;\n`;
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(0);
  });

  test.each([`${CORE}/runtime/is-record.ts`, "apps/acme/src/acme.ts"])(
    "accepts the guard in %s",
    (file) => {
      expect(reports(rule, file, guard)).toBe(0);
    },
  );
});

describe("mate/no-inline-error-message", () => {
  const rule = "no-inline-error-message";
  const inline = `export const read = (error: unknown) =>
  error instanceof Error ? error.message : String(error);
`;

  test("refuses the inline form", () => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, inline)).toBe(1);
  });

  test.each([
    ["another fallback", `error instanceof Error ? error.message : "unknown"`],
    ["a fallback on another value", "error instanceof Error ? error.message : String(other)"],
    ["another property", "error instanceof Error ? error.name : String(error)"],
  ])("accepts %s", (_form, expression) => {
    const source = `export const read = (error: unknown, other: unknown) => [other, ${expression}];\n`;
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(0);
  });

  test.each([`${CORE}/runtime/error-message.ts`, "apps/acme/src/acme.ts"])(
    "accepts the inline form in %s",
    (file) => {
      expect(reports(rule, file, inline)).toBe(0);
    },
  );
});

describe("mate/no-inline-slash-path", () => {
  const rule = "no-inline-slash-path";
  const inline = `import path from "node:path";
export const slashed = (file: string) => file.split(path.sep).join("/");
`;

  test.each([
    ["split and join", inline],
    [
      "replaceAll",
      `import path from "node:path";\nexport const slashed = (file: string) => file.replaceAll(path.sep, "/");\n`,
    ],
    [
      "a named sep import",
      `import { sep } from "node:path";\nexport const slashed = (file: string) => file.split(sep).join("/");\n`,
    ],
  ])("refuses %s", (_form, source) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(1);
  });

  test.each([
    ["the way back", `file.split("/").join(path.sep)`],
    ["another separator", `file.split(path.sep).join("-")`],
    ["a split alone", "file.split(path.sep)"],
  ])("accepts %s", (_form, expression) => {
    const source = `import path from "node:path";\nexport const parts = (file: string) => ${expression};\n`;
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(0);
  });

  test.each([`${CORE}/runtime/slash-path.ts`, "apps/acme/src/acme.ts"])(
    "accepts the inline form in %s",
    (file) => {
      expect(reports(rule, file, inline)).toBe(0);
    },
  );
});

describe("mate/no-inline-containment", () => {
  const rule = "no-inline-containment";
  const check = (argument: string) => `import path from "node:path";
export const inside = (root: string, target: string) =>
  !path.relative(root, target).startsWith(${argument});
`;

  test.each([
    ["bare dots", `".."`],
    ["a template with the separator", "`..${path.sep}`"],
    ["a concatenated separator", `".." + path.sep`],
  ])("refuses a check for %s", (_form, argument) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, check(argument))).toBe(1);
  });

  test("accepts a relative import specifier check", () => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, check(`"../"`))).toBe(0);
  });

  test.each([`${CORE}/runtime/physical-path.ts`, "apps/acme/src/acme.ts"])(
    "accepts the inline form in %s",
    (file) => {
      expect(reports(rule, file, check(`".."`))).toBe(0);
    },
  );
});

describe("mate/no-inline-optional-read", () => {
  const rule = "no-inline-optional-read";
  const source = (body: string) => `import fs from "node:fs/promises";
import { errnoCode } from "../runtime/errno";
export async function read(file: string) {
  ${body}
}
`;
  const RETHROW = `if (errnoCode(error) === "ENOENT") return null; throw error;`;
  const inline = source(
    `try { return await fs.readFile(file, "utf8"); } catch (error) { ${RETHROW} }`,
  );

  test.each([
    ["try and catch", inline],
    [
      "the reversed check",
      source(
        `try { return await fs.readFile(file); } catch (error) { if (errnoCode(error) !== "ENOENT") throw error; return null; }`,
      ),
    ],
    [
      "a read that is parsed in the same block",
      source(
        `try { const text = await fs.readFile(file, "utf8"); return JSON.parse(text); } catch (error) { ${RETHROW} }`,
      ),
    ],
    [
      "a catch call",
      source(`return fs.readFile(file, "utf8").catch((error: unknown) => { ${RETHROW} });`),
    ],
  ])("refuses %s", (_form, text) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, text)).toBe(1);
  });

  test.each([
    [
      "a read that gives other failures an answer too",
      `try { return await fs.readFile(file); } catch (error) { if (errnoCode(error) === "ENOENT") return null; return "unreadable"; }`,
    ],
    [
      "a missing file reported as an error",
      `try { return await fs.readFile(file); } catch (error) { if (errnoCode(error) !== "ENOENT") throw error; throw new Error("not installed", { cause: error }); }`,
    ],
    [
      "a block that does more file work",
      `try { await fs.stat(file); return await fs.readFile(file); } catch (error) { ${RETHROW} }`,
    ],
    [
      "a block that does more file work in an inner try",
      `try { const text = await fs.readFile(file, "utf8"); try { await fs.rename(file, "acme"); } finally { await fs.rm(file); } return text; } catch (error) { ${RETHROW} }`,
    ],
    [
      "an encoding the helper does not offer",
      `try { return await fs.readFile(file, "latin1"); } catch (error) { ${RETHROW} }`,
    ],
    ["another file call", `try { return await fs.readdir(file); } catch (error) { ${RETHROW} }`],
  ])("accepts %s", (_form, body) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, source(body))).toBe(0);
  });

  test.each([`${CORE}/runtime/read-file-if-exists.ts`, "apps/acme/src/acme.ts"])(
    "accepts the inline form in %s",
    (file) => {
      expect(reports(rule, file, inline)).toBe(0);
    },
  );
});

describe("mate/no-inline-regexp-escape", () => {
  const rule = "no-inline-regexp-escape";
  const escaping = (pattern: string, method = "replace") =>
    `export const escaped = (text: string) => text.${method}(${pattern}, "\\\\$&");\n`;
  const inline = escaping("/[.*+?^${}()|[\\]\\\\]/g");

  test.each([
    ["the full list of characters", inline],
    ["a list that leaves out a glob's wildcard", escaping("/[.+?^${}()|[\\]\\\\]/g")],
    ["replaceAll", escaping("/[.*+?^${}()|[\\]\\\\]/g", "replaceAll")],
  ])("refuses %s", (_form, source) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(1);
  });

  test.each([
    ["escaping for Markdown", escaping("/[\\\\*_{}[\\]()#+.!-]/g")],
    ["escaping for a gitignore pattern", escaping("/[\\\\*?[\\]]/g")],
    ["another replacement", `export const dots = (text: string) => text.replace(/[.]/g, "-");\n`],
  ])("accepts %s", (_form, source) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, source)).toBe(0);
  });

  test.each([`${CORE}/runtime/escape-regexp.ts`, "apps/acme/src/acme.ts"])(
    "accepts the inline form in %s",
    (file) => {
      expect(reports(rule, file, inline)).toBe(0);
    },
  );
});

describe("mate/git-environment", () => {
  const rule = "git-environment";
  const spawning = (call: string) =>
    `import { execFile, spawn } from "node:child_process";\nexport const run = (args: string[], cwd: string, env: NodeJS.ProcessEnv, options: object) => ${call};\n`;

  test.each([
    ["no options", `spawn("git", args)`],
    ["options without env", `spawn("git", args, { cwd })`],
    ["only a callback", `execFile("git", args, () => {})`],
    ["options before a callback", `execFile("git", args, { cwd }, () => {})`],
    ["no argument list", `spawn("git", { cwd })`],
    ["a promisified call", `execFileAsync("git", args, { cwd })`],
    ["a resolved program", `spawn(installedProgram("git"), args, { cwd })`],
    ["a namespace call", `childProcess.spawnSync("git", args, { cwd })`],
  ])("refuses git started with %s", (_form, call) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, spawning(call))).toBe(1);
  });

  test.each([
    ["git with env", `spawn("git", args, { cwd, env })`],
    ["git with a quoted env", `spawn("git", args, { cwd, "env": env })`],
    ["git with options from a caller", `spawn("git", args, options)`],
    ["git with spread options", `spawn("git", args, { cwd, ...options })`],
    ["another program", `spawn("acme", args, { cwd })`],
    ["a call that starts nothing", `progress.fail("git")`],
  ])("accepts %s", (_form, call) => {
    expect(reports(rule, `${CORE}/lib/acme.ts`, spawning(call))).toBe(0);
  });

  test("accepts git without env outside mate-core", () => {
    expect(reports(rule, "apps/acme/src/acme.ts", spawning(`spawn("git", args, { cwd })`))).toBe(0);
  });
});
