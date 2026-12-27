import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { writeExecutable } from "../../../test/executable";
import { runLayerScan } from "../scripts/verify-image";

let scratch: string;

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mate-layer-scan-"));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function tar(args: string[]): void {
  const result = spawnSync("tar", args, { cwd: scratch, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
}

function layer(
  name: string,
  files: string[],
  options: { gzip?: boolean; content?: string } = {},
): string {
  const root = path.join(scratch, `${name}-root`);
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), options.content ?? "x");
  }
  fs.mkdirSync(path.join(scratch, "archive", "blobs", "sha256"), { recursive: true });
  tar([options.gzip ? "-czf" : "-cf", `archive/blobs/sha256/${name}`, "-C", `${name}-root`, "."]);
  return `blobs/sha256/${name}`;
}

function fakeRuntime(manifest: string | null): string {
  const archiveDir = path.join(scratch, "archive");
  fs.mkdirSync(archiveDir, { recursive: true });
  if (manifest !== null) fs.writeFileSync(path.join(archiveDir, "manifest.json"), manifest);
  const archive = path.join(scratch, "saved.tar");
  tar(["-cf", "saved.tar", "-C", "archive", ...fs.readdirSync(archiveDir)]);
  return writeExecutable(
    scratch,
    "runtime",
    `const [command, option, output] = process.argv.slice(2);
if (command !== "save" || option !== "--output") process.exit(2);
require("node:fs").copyFileSync(${JSON.stringify(archive)}, output);
`,
  );
}

function scan(runtime: string) {
  const workDir = path.join(scratch, "work");
  fs.mkdirSync(workDir);
  const checks = runLayerScan(runtime, "acme:latest", workDir);
  expect(checks).toHaveLength(1);
  return checks[0]!;
}

describe("runLayerScan", () => {
  test("finds a credential file inside a layer and names the layer", () => {
    const clean = layer("aaa", ["usr/bin/acme"]);
    const dirty = layer(
      "bbb",
      ["home/acme/.npmrc", "home/acme/.claude/.credentials.json", "home/acme/notes.txt"],
      { gzip: true },
    );
    const check = scan(fakeRuntime(JSON.stringify([{ Layers: [clean, dirty] }])));

    expect(check.ok).toBe(false);
    expect(check.detail).toContain(dirty);
    expect(check.detail).toContain("home/acme/.npmrc");
    expect(check.detail).toContain("home/acme/.claude/.credentials.json");
    expect(check.detail).not.toContain("notes.txt");
  });

  test("passes npm's own config, which the Node base image ships", () => {
    const base = layer("aaa", ["usr/local/lib/node_modules/npm/.npmrc", "usr/bin/node"]);
    const check = scan(fakeRuntime(JSON.stringify([{ Layers: [base] }])));

    expect(check.ok).toBe(true);
  });

  test.each(["//acme.test/:_authToken=acme", "_auth = acme", "//acme.test/:_password=acme"])(
    "finds a credential in npm's own config: %s",
    (content) => {
      const file = "usr/local/lib/node_modules/npm/.npmrc";
      const base = layer("aaa", [file], { content: `; acme\n${content}\n` });
      const check = scan(fakeRuntime(JSON.stringify([{ Layers: [base] }])));

      expect(check.ok).toBe(false);
      expect(check.detail).toContain(file);
      expect(check.detail).not.toContain(content);
    },
  );

  test("finds every other .npmrc, also beside or inside npm's package", () => {
    const base = layer("aaa", ["usr/local/lib/node_modules/npm/.npmrc"]);
    const ours = layer("bbb", [
      "root/.npmrc",
      "usr/local/lib/node_modules/acme/.npmrc",
      "usr/local/lib/node_modules/npm/sub/.npmrc",
    ]);
    const check = scan(fakeRuntime(JSON.stringify([{ Layers: [base, ours] }])));

    expect(check.ok).toBe(false);
    expect(check.detail).not.toContain("usr/local/lib/node_modules/npm/.npmrc");
    expect(check.detail).toContain("root/.npmrc");
    expect(check.detail).toContain("usr/local/lib/node_modules/acme/.npmrc");
    expect(check.detail).toContain("usr/local/lib/node_modules/npm/sub/.npmrc");
  });

  test("passes an image whose layers hold no credential files", () => {
    const first = layer("aaa", ["usr/bin/acme"]);
    const second = layer("bbb", ["home/acme/notes.txt"], { gzip: true });
    const check = scan(fakeRuntime(JSON.stringify([{ Layers: [first, second] }])));

    expect(check.ok).toBe(true);
  });

  test("fails when the archive has no readable manifest", () => {
    layer("aaa", ["usr/bin/acme"]);
    expect(scan(fakeRuntime(null)).ok).toBe(false);
  });

  test("fails when a listed layer is missing from the archive", () => {
    const check = scan(fakeRuntime(JSON.stringify([{ Layers: ["blobs/sha256/ccc"] }])));
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("blobs/sha256/ccc");
  });

  test("fails when the image cannot be saved", () => {
    const runtime = writeExecutable(
      scratch,
      "runtime",
      'console.error("no such image");\nprocess.exit(1);\n',
    );
    const check = scan(runtime);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("no such image");
  });
});
