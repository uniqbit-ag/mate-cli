import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { linkedRepositoryCatalog, linkedRepositoryIdentities } from "./repositories";

let root: string;
let companion: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "mate-workset-sources-")));
  companion = path.join(root, "acme-companion");
  fs.mkdirSync(path.join(companion, ".mate", "config"), { recursive: true });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function link(paths: string[]): void {
  fs.writeFileSync(
    path.join(companion, ".mate", "config", "registry.yaml"),
    `repos:\n${paths.map((repo, index) => `  - id: repo-${index}\n    path: ${repo}\n`).join("")}`,
  );
}

function workingRepo(name: string, remote: string): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", remote]);
  return repo;
}

describe("linked repositories", () => {
  test("an Umbrella Repository offers its children, also one cloned after linking", async () => {
    workingRepo(path.join("acme", "web"), "https://git.acme.test/acme/web.git");
    workingRepo(path.join("acme", "api"), "git@git.acme.test:acme/api.git");
    link([path.join(root, "acme")]);
    expect(await linkedRepositoryIdentities(companion)).toEqual(["acme/api", "acme/web"]);
    workingRepo(path.join("acme", "docs"), "git@git.acme.test:acme/docs.git");
    expect(await linkedRepositoryIdentities(companion)).toEqual([
      "acme/api",
      "acme/docs",
      "acme/web",
    ]);
  });

  test("a companion without a registry, or whose linked path is missing here, offers none", async () => {
    expect(await linkedRepositoryIdentities(companion)).toEqual([]);
    link([path.join(root, "host-only", "web")]);
    expect(await linkedRepositoryIdentities(companion)).toEqual([]);
  });

  test("the catalog maps each linked registry ID to its identity", async () => {
    link([workingRepo("web", "https://git.acme.test/acme/web.git")]);
    const catalog = await linkedRepositoryCatalog(companion);
    expect(catalog.identities).toEqual(["acme/web"]);
    expect([...catalog.aliases.entries()]).toEqual([["repo-0", "acme/web"]]);
  });

  test("the catalog offers an Umbrella Repository's children but maps its ID to none", async () => {
    workingRepo(path.join("acme", "web"), "https://git.acme.test/acme/web.git");
    workingRepo(path.join("acme", "api"), "git@git.acme.test:acme/api.git");
    link([path.join(root, "acme"), workingRepo("docs", "git@git.acme.test:acme/docs.git")]);
    const catalog = await linkedRepositoryCatalog(companion);
    expect(catalog.identities).toEqual(["acme/api", "acme/docs", "acme/web"]);
    expect([...catalog.aliases.entries()]).toEqual([["repo-1", "acme/docs"]]);
  });
});
