import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";
import {
  namesManagedBlock,
  removeManagedBlock,
  StartupFileError,
  writeManagedBlock,
} from "./shell-startup-file";

const LINES = ["if true; then", "  . acme", "fi"];
const BLOCK =
  "# mate managed: completion start\nif true; then\n  . acme\nfi\n# mate managed: completion end\n";

let root: string;
let file: string;

beforeEach(async () => {
  root = await createTempDir("acme-startup-");
  file = path.join(root, "config", ".acmerc");
});

afterEach(() => fs.rm(root, { recursive: true, force: true }));

const read = () => fs.readFile(file, "utf8");

async function seed(content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

describe("adding the block", () => {
  test("creates the file and its folder", async () => {
    expect(await writeManagedBlock(file, LINES)).toBe(true);
    expect(await read()).toBe(BLOCK);
    expect(await namesManagedBlock(file)).toBe(true);
  });

  test.each([
    ["text", "export ACME=1\n\n# end  \n"],
    ["CRLF text", "$acme = 1\r\n"],
    ["text after a byte order mark", "\uFEFF$acme = 1\n"],
    ["only a byte order mark", "\uFEFF"],
  ])("keeps %s byte for byte, and removing the block restores it", async (_name, before) => {
    await seed(before);
    await writeManagedBlock(file, LINES);
    expect(await read()).toBe(before + BLOCK);
    expect(await removeManagedBlock(file)).toBe(true);
    if (before.trim()) expect(await read()).toBe(before);
    else expect(await Bun.file(file).exists()).toBe(false);
  });

  test("starts on a new line after text without one", async () => {
    await seed("export ACME=1");
    await writeManagedBlock(file, LINES);
    expect(await read()).toBe(`export ACME=1\n${BLOCK}`);
  });

  test("writes nothing the second time", async () => {
    await seed("export ACME=1\n");
    await writeManagedBlock(file, LINES);
    const { ino } = await fs.stat(file);
    expect(await writeManagedBlock(file, LINES)).toBe(false);
    expect((await fs.stat(file)).ino).toBe(ino);
  });

  test("replaces a block with Windows line endings, which a POSIX shell cannot read", async () => {
    await seed(`first\r\n${BLOCK.replaceAll("\n", "\r\n")}last\r\n`);
    expect(await writeManagedBlock(file, LINES)).toBe(true);
    expect(await read()).toBe(`first\r\n${BLOCK}last\r\n`);
  });

  test("replaces an outdated block where it stands", async () => {
    await seed(`first\n${BLOCK.replace("acme", "outdated")}last\n`);
    expect(await writeManagedBlock(file, LINES)).toBe(true);
    expect(await read()).toBe(`first\n${BLOCK}last\n`);
  });

  test.skipIf(process.platform === "win32")("keeps a symbolic link", async () => {
    const target = path.join(root, "dotfiles");
    await fs.writeFile(target, "export ACME=1\n");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.symlink(target, file);
    await writeManagedBlock(file, LINES);
    expect((await fs.lstat(file)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe(`export ACME=1\n${BLOCK}`);
  });
});

describe("a file that an edit could damage", () => {
  test.each<[string, Buffer]>([
    ["a UTF-16 file", Buffer.from("\uFEFF$acme = 1\r\n", "utf16le")],
    ["a block without its end", Buffer.from("# mate managed: completion start\nexport ACME=1\n")],
    [
      "a second start before the end",
      Buffer.from(`# mate managed: completion start\nexport ACME=1\n${BLOCK}`),
    ],
  ])("%s is refused and stays as it is", async (_name, content) => {
    await seed(content);
    expect(writeManagedBlock(file, LINES)).rejects.toThrow(StartupFileError);
    expect(removeManagedBlock(file)).rejects.toThrow(StartupFileError);
    expect((await fs.readFile(file)).equals(content)).toBe(true);
  });
});

test("finds a block that was added by hand to a UTF-16 file", async () => {
  expect(await namesManagedBlock(file)).toBe(false);
  await seed(Buffer.from("\uFEFF$acme = 1\r\n", "utf16le"));
  expect(await namesManagedBlock(file)).toBe(false);
  await seed(Buffer.from(`\uFEFF${BLOCK}`, "utf16le"));
  expect(await namesManagedBlock(file)).toBe(true);
});

describe("removing the block", () => {
  test("deletes a file with nothing else in it", async () => {
    await writeManagedBlock(file, LINES);
    expect(await removeManagedBlock(file)).toBe(true);
    expect(await Bun.file(file).exists()).toBe(false);
  });

  test("changes nothing without a block or a file", async () => {
    expect(await removeManagedBlock(file)).toBe(false);
    await seed("export ACME=1\n");
    expect(await removeManagedBlock(file)).toBe(false);
    expect(await read()).toBe("export ACME=1\n");
  });
});
