import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const REPO = path.resolve(import.meta.dir, "../../..");
const RESET = /^(\s*)process\.exitCode = (0|undefined);/;
const HOOK = /\b(before|after)(Each|All)\(/;

/** Hooks whose own line is the nearest less-indented line above a reset. */
function hookResets(file: string): string[] {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  return lines.flatMap((line, index) => {
    const indent = RESET.exec(line)?.[1].length;
    if (indent === undefined) return [];
    const opener = lines
      .slice(0, index)
      .findLast((above) => above.trim() !== "" && above.search(/\S/) < indent);
    return opener && HOOK.test(opener) ? [`${path.relative(REPO, file)}:${index + 1}`] : [];
  });
}

test("test hooks leave process.exitCode to the shared preload", () => {
  const files = [...new Bun.Glob("{apps,packages}/**/*.test.{ts,tsx}").scanSync(REPO)]
    .filter((file) => !file.includes("node_modules"))
    .map((file) => path.join(REPO, file));

  expect(files.length).toBeGreaterThan(100);
  expect(files.flatMap(hookResets)).toEqual([]);
});
