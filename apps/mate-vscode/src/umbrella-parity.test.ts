import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { repoLocalRegistryPath } from "../../../packages/mate-core/src/runtime/repo-local";
import {
  umbrellaChildFolders,
  umbrellaFolderOf,
} from "../../../packages/mate-core/src/runtime/umbrella-folder";
import { resolveRepository } from "./repository";

const run = promisify(execFile);

async function link(folder: string): Promise<void> {
  const registry = repoLocalRegistryPath(folder);
  await fs.mkdir(path.dirname(registry), { recursive: true });
  await fs.writeFile(registry, "version: 1\n");
}

async function checkout(folder: string): Promise<void> {
  await fs.mkdir(folder, { recursive: true });
  await run("git", ["init", "--quiet", folder]);
}

let root: string;
let umbrella: string;
let lonely: string;

beforeAll(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "acme-parity-")));
  umbrella = path.join(root, "acme");
  lonely = path.join(root, "acme-lonely");
  await link(umbrella);
  for (const name of ["acme-api", "Acme-web", ".acme-hidden", "acme-own"]) {
    await checkout(path.join(umbrella, name));
  }
  await link(path.join(umbrella, "acme-own"));
  await fs.mkdir(path.join(umbrella, "acme-docs", "sub"), { recursive: true });
  await link(lonely);
  await fs.mkdir(path.join(lonely, "acme-docs"));
  await checkout(path.join(lonely, "acme-own"));
  await link(path.join(lonely, "acme-own"));
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

describe("the extension's umbrella rule matches mate-core's", () => {
  test("an umbrella lists the same children in the same order", async () => {
    const expected = umbrellaChildFolders(umbrella);
    expect(expected).toEqual([path.join(umbrella, "Acme-web"), path.join(umbrella, "acme-api")]);
    const repository = await resolveRepository(umbrella);
    expect(repository?.kind).toBe("umbrella");
    expect(repository?.root).toBe(umbrella);
    const children = repository?.kind === "umbrella" ? repository.children : [];
    expect(children.map((child) => child.path)).toEqual(expected);
  });

  test("a non-Git folder inside an umbrella resolves to the same umbrella", async () => {
    const nested = path.join(umbrella, "acme-docs", "sub");
    expect(umbrellaFolderOf(nested)).toBe(umbrella);
    expect((await resolveRepository(nested))?.root).toBe(umbrellaFolderOf(nested)!);
  });

  test("a linked folder without a child checkout is no umbrella", async () => {
    expect(umbrellaFolderOf(lonely)).toBeNull();
    expect(await resolveRepository(lonely)).toBeNull();
  });
});
