/** @test-requires sockets */

import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { git } from "../../../packages/mate-core/test/git-checkouts";
import { withPathLock } from "@uniqbit/mate-core/mcp-host";
import { makeForgeRepository, serveForge } from "../test/mcp-fixtures";
import type { McpForgeConfig } from "./config";
import { basicCredentials } from "./forge-auth";
import {
  CLONE_LOCK,
  cloneLockKey,
  cloneUrl,
  forgeCachePath,
  forgeClonePath,
  releaseSnapshot,
  retireSnapshot,
  SERVE_OWNER,
  syncForgeClone,
  type ForgeCloneSource,
} from "./forge-clone";
import { createRedactor, REDACTED } from "./redact";

const TOKEN = "acme-fake-token-0003";
const AUTHORIZATION = `Basic ${basicCredentials("gitlab", TOKEN)}`;
const redact = createRedactor([TOKEN, basicCredentials("gitlab", TOKEN)]);

let root: string;
let forgeRoot: string;
let cacheRoot: string;
let forge: ReturnType<typeof serveForge>;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-forge-clone-");
  forgeRoot = path.join(root, "forge");
  cacheRoot = path.join(root, "cache");
  await fs.mkdir(forgeRoot);
  forge = serveForge(forgeRoot, AUTHORIZATION);
});

afterEach(async () => {
  forge.stop();
  await fs.rm(root, { recursive: true, force: true });
});

/** A self-hosted GitLab under the `gitlab` sub-path of the test server. */
function acmeGitlab(): McpForgeConfig {
  return {
    id: "acme-gitlab",
    kind: "gitlab",
    url: `${forge.url}/gitlab`,
    tokenEnv: "ACME_TOKEN",
    refreshMinutes: 15,
  };
}

function source(overrides: Partial<ForgeCloneSource> = {}): ForgeCloneSource {
  return { forge: acmeGitlab(), token: TOKEN, repository: "acme/app", ...overrides };
}

/** Holds the lock of the clone `target` as a syncing server does, until the returned release is called. */
async function holdLock(target: string): Promise<() => Promise<void>> {
  await fs.mkdir(path.dirname(target), { recursive: true });
  let release!: () => void;
  const holding = withPathLock(
    CLONE_LOCK,
    await cloneLockKey(target),
    {},
    () => new Promise<void>((resolve) => (release = resolve)),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  return async () => {
    release();
    await holding;
  };
}

/** What a failed sync reports, so a failure names its cause; null for a served clone. */
const failureOf = (result: Awaited<ReturnType<typeof syncForgeClone>>) =>
  result.ok ? null : result;

function sync(
  overrides: Partial<ForgeCloneSource> = {},
  env: Record<string, string | undefined> = {},
) {
  return syncForgeClone(source(overrides), {
    cacheRoot,
    env: { ...process.env, ...env },
    redact,
  });
}

/** The snapshot folder this process serves `commit` of the companion clone `target` from. */
const snapshotOf = (target: string, commit: string) => `${target}@${SERVE_OWNER}-${commit}`;

async function filesUnder(folder: string): Promise<string[]> {
  const entries = await fs.readdir(folder, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
}

test("two starts syncing the same clone at once both serve it", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "README.md": "# Acme App\n",
  });
  const target = forgeClonePath(cacheRoot, source());

  const results = await Promise.all([sync(), sync()]);

  expect(results.map(failureOf)).toEqual([null, null]);
  const commit = git(target, "rev-parse", "HEAD").trim();
  expect(results).toEqual([
    { ok: true, root: snapshotOf(target, commit), commit },
    { ok: true, root: snapshotOf(target, commit), commit },
  ]);
  expect((await fs.readdir(path.dirname(target))).toSorted()).toEqual([
    "app~~companion.git",
    path.basename(snapshotOf(target, commit)),
  ]);
});

test("two starts naming the cache through a symlink and directly share one lock", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "README.md": "# Acme App\n",
  });
  const linked = path.join(root, "cache-link");
  await fs.mkdir(cacheRoot);
  await fs.symlink(cacheRoot, linked);
  const options = (folder: string) => ({ cacheRoot: folder, env: process.env, redact });

  const results = await Promise.all([
    syncForgeClone(source(), options(cacheRoot)),
    syncForgeClone(source(), options(linked)),
  ]);

  expect(results.map(failureOf)).toEqual([null, null]);
  const served = results[0]!.ok ? results[0]!.root : "";
  expect(await fs.readFile(path.join(served, "README.md"), "utf8")).toBe("# Acme App\n");
});

test("a start waits for the server already syncing the clone, then gives up", async () => {
  const target = forgeClonePath(cacheRoot, source());
  const release = await holdLock(target);
  const waited = await syncForgeClone(source(), {
    cacheRoot,
    env: process.env,
    redact,
    lockTimeoutMs: 50,
  });
  await release();
  expect(waited).toEqual({
    ok: false,
    error: `${target}: another mate-mcp serve is still syncing it`,
    busy: true,
  });
});

test("repositories differing only in case share one lock", async () => {
  const release = await holdLock(forgeClonePath(cacheRoot, source({ repository: "Acme/App" })));
  const waited = await syncForgeClone(source(), {
    cacheRoot,
    env: process.env,
    redact,
    lockTimeoutMs: 50,
  });
  await release();
  expect(waited).toMatchObject({ ok: false, busy: true });
});

test("an unchanged fetch checks nothing out", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "README.md": "# Acme App\n",
  });
  const first = await sync();
  const clone = first.ok ? first.root : "";
  // A forced checkout would restore this file; an unchanged fetch leaves it.
  await fs.writeFile(path.join(clone, "README.md"), "acme served tree\n");

  expect(await sync()).toEqual(first);
  expect(await fs.readFile(path.join(clone, "README.md"), "utf8")).toBe("acme served tree\n");
});

test("the clone url keeps the forge's sub-path", () => {
  const gitlab: McpForgeConfig = {
    id: "acme-gitlab",
    kind: "gitlab",
    url: "https://acme.example/gitlab",
    tokenEnv: "ACME_GITLAB_TOKEN",
    refreshMinutes: 15,
  };
  expect(cloneUrl(gitlab, "acme/app")).toBe("https://acme.example/gitlab/acme/app.git");
  expect(forgeCachePath("/acme/cache", gitlab, "acme/platform/api")).toBe(
    path.join("/acme/cache", "acme-gitlab", "acme.example", "gitlab", "acme", "platform", "api"),
  );
});

test("a companion is cloned bare and its default branch served from a snapshot, the token only as a header", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "README.md": "# Acme App\n",
  });
  const target = forgeClonePath(cacheRoot, source());

  const result = await sync();

  const commit = git(target, "rev-parse", "HEAD").trim();
  expect(result).toEqual({ ok: true, root: snapshotOf(target, commit), commit });
  expect(git(target, "rev-parse", "--is-bare-repository").trim()).toBe("true");
  expect(await fs.readFile(path.join(snapshotOf(target, commit), "README.md"), "utf8")).toBe(
    "# Acme App\n",
  );
  expect(await fs.exists(path.join(snapshotOf(target, commit), ".git"))).toBe(false);
  expect(forge.headers.length).toBeGreaterThan(0);
  expect(forge.headers.every((header) => header === AUTHORIZATION)).toBe(true);
  expect((await fs.stat(cacheRoot)).mode & 0o777).toBe(0o700);
});

test("the clone's .git/config and the whole cache hold no token", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });

  const result = await sync();

  expect(result.ok).toBe(true);
  const clone = forgeClonePath(cacheRoot, source());
  expect(git(clone, "config", "--get", "remote.origin.url").trim()).toBe(
    `${forge.url}/gitlab/acme/app.git`,
  );
  const encoded = basicCredentials("gitlab", TOKEN);
  for (const file of await filesUnder(cacheRoot)) {
    const content = await fs.readFile(file);
    expect(content.includes(TOKEN)).toBe(false);
    expect(content.includes(encoded)).toBe(false);
  }
});

test("an existing clone is updated to the remote's newer commit", async () => {
  const remote = await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "first\n",
  });
  const first = await sync();
  expect(first.ok).toBe(true);
  await remote.push({ "a.txt": "second\n" });

  const second = await sync();

  const target = forgeClonePath(cacheRoot, source());
  const commit = git(remote.bare, "rev-parse", "main").trim();
  expect(second).toEqual({ ok: true, root: snapshotOf(target, commit), commit });
  expect(await fs.readFile(path.join(snapshotOf(target, commit), "a.txt"), "utf8")).toBe(
    "second\n",
  );
  // The snapshot served before stays untouched for the calls still reading it.
  expect(await fs.readFile(path.join(first.ok ? first.root : "", "a.txt"), "utf8")).toBe("first\n");
});

test("a named ref is checked out", async () => {
  const remote = await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "tagged\n",
  });
  git(remote.bare, "tag", "v1.0.0", "main");
  await remote.push({ "a.txt": "later\n" });

  const result = await sync({ ref: "v1.0.0" });

  expect(result.ok).toBe(true);
  expect(await fs.readFile(path.join(result.ok ? result.root : "", "a.txt"), "utf8")).toBe(
    "tagged\n",
  );
});

test("an unknown ref fails and leaves the clone of another ref alone", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const target = forgeClonePath(cacheRoot, source({ ref: "nope" }));

  const first = await sync({ ref: "nope" });
  expect(first.ok).toBe(false);
  expect(await fs.exists(target)).toBe(false);

  const main = await sync();
  expect(main.ok).toBe(true);
  const again = await sync({ ref: "nope" });
  expect(again.ok).toBe(false);
  expect(!again.ok && again.error).toContain("cloning");
  expect(await fs.exists(main.ok ? main.root : "")).toBe(true);
});

test("a failed clone leaves nothing to serve, and a stale partial clone is removed", async () => {
  const target = forgeClonePath(cacheRoot, source({ repository: "acme/missing" }));
  const stale = `${target}.partial-1`;
  await fs.mkdir(stale, { recursive: true });

  const result = await sync({ repository: "acme/missing" });

  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain(`${forge.url}/gitlab/acme/missing.git`);
  expect(await fs.exists(target)).toBe(false);
  expect(await fs.readdir(path.dirname(target))).toEqual([]);
});

test("a rejected token fails without waiting for input, naming its variable", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  /** An editor's askpass helper would wait for input; the clone must not call it. */
  const askPass = path.join(root, "askpass");
  await fs.writeFile(askPass, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });
  const started = Date.now();

  const result = await sync({ token: "acme-fake-wrong-token" }, { GIT_ASKPASS: askPass });

  expect(Date.now() - started).toBeLessThan(15_000);
  expect(result.ok).toBe(false);
  expect(!result.ok && result.error).toContain("the forge rejected the token in ACME_TOKEN");
  expect(!result.ok && result.error).not.toContain("acme-fake-wrong-token");
});

test("a Git message that echoes the token is redacted", async () => {
  const result = await sync({ repository: `acme/${TOKEN}` });

  expect(result.ok).toBe(false);
  const error = result.ok ? "" : result.error;
  expect(error).toContain(`acme/${REDACTED}.git`);
  expect(error).not.toContain(TOKEN);
});

test("a bare clone holds only the served commit, no checkout and no token", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });

  const result = await sync({ bare: true });

  const target = `${forgeClonePath(cacheRoot, source({ bare: true }))}`;
  expect(result).toEqual({
    ok: true,
    root: target,
    commit: git(target, "rev-parse", "HEAD").trim(),
  });
  expect(forgeClonePath(cacheRoot, source({ bare: true }))).toBe(target);
  expect(git(target, "rev-parse", "--is-bare-repository").trim()).toBe("true");
  expect(git(target, "show", "HEAD:a.txt")).toBe("acme\n");
  expect(git(target, "rev-list", "--count", "HEAD").trim()).toBe("1");
  expect(await fs.exists(path.join(target, "a.txt"))).toBe(false);
  const encoded = basicCredentials("gitlab", TOKEN);
  for (const file of await filesUnder(cacheRoot)) {
    const content = await fs.readFile(file);
    expect(content.includes(TOKEN)).toBe(false);
    expect(content.includes(encoded)).toBe(false);
  }
});

test("a bare clone moves HEAD to the remote's newer commit, and keeps it when unchanged", async () => {
  const remote = await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "first\n",
  });
  const first = await sync({ bare: true });
  expect(first.ok).toBe(true);
  const target = first.ok ? first.root : "";
  await remote.push({ "a.txt": "second\n" });

  const moved = {
    ok: true as const,
    root: target,
    commit: git(remote.bare, "rev-parse", "main").trim(),
  };
  expect(await sync({ bare: true })).toEqual(moved);
  expect(git(target, "show", "HEAD:a.txt")).toBe("second\n");
  expect(git(target, "rev-parse", "HEAD")).toBe(git(remote.bare, "rev-parse", "main"));

  const served = git(target, "rev-parse", "HEAD");
  expect(await sync({ bare: true })).toEqual(moved);
  expect(git(target, "rev-parse", "HEAD")).toBe(served);
});

test("a bare clone serves a named tag, and fails on an unknown ref", async () => {
  const remote = await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "tagged\n",
  });
  git(remote.bare, "tag", "-a", "-m", "acme", "v1.0.0", "main");
  await remote.push({ "a.txt": "later\n" });

  const tagged = await sync({ bare: true, ref: "v1.0.0" });
  expect(tagged.ok).toBe(true);
  expect(git(tagged.ok ? tagged.root : "", "show", "HEAD:a.txt")).toBe("tagged\n");

  const unknown = await sync({ bare: true, ref: "nope" });
  expect(unknown.ok).toBe(false);
  expect(!unknown.ok && unknown.error).toContain("cloning");
});

test("a ref naming a branch and a tag serves the branch on every sync; a tag alone is fetched again", async () => {
  const remote = await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "tagged\n",
  });
  git(remote.bare, "tag", "-a", "-m", "acme", "release", "main");
  git(remote.bare, "tag", "-a", "-m", "acme", "v1.0.0", "main");
  await remote.push({ "a.txt": "branch\n" });
  git(remote.bare, "branch", "release", "main");

  for (let round = 0; round < 2; round++) {
    const release = await sync({ bare: true, ref: "release" });
    expect(git(release.ok ? release.root : "", "show", "HEAD:a.txt")).toBe("branch\n");
    const tagged = await sync({ bare: true, ref: "v1.0.0" });
    expect(git(tagged.ok ? tagged.root : "", "show", "HEAD:a.txt")).toBe("tagged\n");
  }
});

test("an unreachable forge serves the commit fetched last; without a clone the start fails", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const first = await sync({ bare: true });
  expect(first.ok).toBe(true);
  forge.stop();

  const offline = await sync({ bare: true });
  expect(offline).toEqual({
    ok: true,
    root: first.ok ? first.root : "",
    commit: first.ok ? first.commit : "",
    stale: expect.stringContaining("fetching"),
  });

  const never = await sync({ repository: "acme/other" });
  expect(never.ok).toBe(false);
  expect(!never.ok && never.unreachable).toBe(true);
});

test("a repository gone from the forge serves no earlier commit, whatever its name says", async () => {
  const repository = "acme/tls-certificate-corrupt";
  const { bare } = await makeForgeRepository(path.join(forgeRoot, "gitlab"), repository, {
    "a.txt": "acme\n",
  });
  expect((await sync({ bare: true, repository })).ok).toBe(true);
  await fs.rm(bare, { recursive: true, force: true });

  const gone = await sync({ bare: true, repository });
  expect(gone.ok).toBe(false);
  expect(!gone.ok && (gone.unreachable || gone.local)).toBeFalsy();
});

test("a rejected token or an unknown ref serves no earlier commit", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  expect((await sync({ bare: true })).ok).toBe(true);

  const rejected = await sync({ bare: true, token: "acme-fake-wrong-token" });
  expect(rejected).toMatchObject({ ok: false, rejected: true });

  const unknown = await sync({ bare: true, ref: "nope" });
  expect(unknown.ok).toBe(false);
  expect(!unknown.ok && unknown.unreachable).toBeFalsy();
});

test("a clone another server is syncing fails as busy, serving no commit this token has not fetched", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "acme\n",
  });
  expect((await sync()).ok).toBe(true);
  const target = forgeClonePath(cacheRoot, source());
  const release = await holdLock(target);
  const busy = await syncForgeClone(source({ token: "acme-fake-wrong-token" }), {
    cacheRoot,
    env: process.env,
    redact,
    lockTimeoutMs: 50,
  });
  await release();
  expect(busy).toEqual({
    ok: false,
    error: `${target}: another mate-mcp serve is still syncing it`,
    busy: true,
  });
});

test("a deleted branch fails naming the branch, not the tag tried after it", async () => {
  const remote = await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "acme\n",
  });
  git(remote.bare, "branch", "release", "main");
  expect((await sync({ bare: true, ref: "release" })).ok).toBe(true);
  git(remote.bare, "branch", "-D", "release");

  const gone = await sync({ bare: true, ref: "release" });
  expect(gone.ok).toBe(false);
  expect(!gone.ok && gone.error).toContain("refs/heads/release");
  expect(!gone.ok && gone.error).not.toContain("refs/tags/");
});

test("a stale partial is removed, but never another source's clone whose name starts like one", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const target = forgeClonePath(cacheRoot, source({ bare: true }));
  const stale = `${target}.partial-1`;
  const other = forgeClonePath(
    cacheRoot,
    source({ bare: true, repository: "acme/app.git.partial-1" }),
  );
  await Promise.all([fs.mkdir(stale, { recursive: true }), fs.mkdir(other, { recursive: true })]);

  expect((await sync({ bare: true })).ok).toBe(true);

  expect(await fs.exists(stale)).toBe(false);
  expect(await fs.exists(other)).toBe(true);
});

test("a bare clone pins the commit each server serves, and drops the pins of servers that no longer run", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "acme\n",
  });
  const first = await sync({ bare: true });
  expect(first.ok).toBe(true);
  const target = forgeClonePath(cacheRoot, source({ bare: true }));
  const commit = first.ok ? first.commit : "";
  expect(git(target, "rev-parse", `refs/mate-serve/${SERVE_OWNER}`).trim()).toBe(commit);
  git(target, "update-ref", "refs/mate-serve/999999", commit);

  expect((await sync({ bare: true })).ok).toBe(true);

  const pins = git(target, "for-each-ref", "--format=%(refname)", "refs/mate-serve/").trim();
  expect(pins).toBe(`refs/mate-serve/${SERVE_OWNER}`);
});

test("a snapshot of a server that no longer runs is removed on the next sync", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const target = forgeClonePath(cacheRoot, source());
  expect((await sync()).ok).toBe(true);
  const commit = git(target, "rev-parse", "HEAD").trim();
  const orphan = `${target}@999999-${commit}`;
  await fs.mkdir(orphan);

  expect((await sync()).ok).toBe(true);

  expect(await fs.exists(orphan)).toBe(false);
  expect(await fs.exists(snapshotOf(target, commit))).toBe(true);
});

test("a snapshot two syncs returned stays until both release it", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", {
    "a.txt": "acme\n",
  });
  const first = await sync();
  expect(first.ok).toBe(true);
  const snapshot = await fs.realpath(first.ok ? first.root : "");
  expect((await sync()).ok).toBe(true);

  await releaseSnapshot(snapshot);
  expect(await fs.exists(snapshot)).toBe(true);

  await releaseSnapshot(snapshot);
  expect(await fs.exists(snapshot)).toBe(false);
});

test("working entries of one repository at different refs never share a clone", () => {
  const main = forgeClonePath(cacheRoot, source({ bare: true }));
  const release = forgeClonePath(cacheRoot, source({ bare: true, ref: "release/2.0" }));
  const companion = forgeClonePath(cacheRoot, source());

  const base = forgeCachePath(cacheRoot, acmeGitlab(), "acme/app");
  expect(main).toBe(`${base}.git`);
  expect(release).toBe(`${base}~release%2F2.0.git`);
  expect(companion).toBe(`${base}~~companion.git`);
});

test("forges of one url but different tokens never share a clone", () => {
  const other = { ...acmeGitlab(), id: "acme-other", tokenEnv: "ACME_OTHER_TOKEN" };
  expect(forgeClonePath(cacheRoot, source({ forge: other }))).not.toBe(
    forgeClonePath(cacheRoot, source()),
  );
});

test("a clone that appears while its lock is held is still locked", async () => {
  const target = forgeClonePath(cacheRoot, source({ bare: true, repository: "Acme/App" }));
  const release = await holdLock(target);
  await fs.mkdir(target);

  const second = await withPathLock(
    CLONE_LOCK,
    await cloneLockKey(target),
    { wait: false },
    async () => undefined,
  );
  await release();
  expect(second.acquired).toBe(false);
});

test("an IPv6 forge's host folder holds no colon or bracket", () => {
  const forge: McpForgeConfig = { ...acmeGitlab(), url: "https://[fd00::1]:8443" };
  expect(forgeCachePath("/acme/cache", forge, "acme/app")).toBe(
    "/acme/cache/acme-gitlab/fd00--1_8443/acme/app",
  );
});

test("refs differing only in case never share a clone or a lock", async () => {
  const upper = forgeClonePath(cacheRoot, source({ bare: true, ref: "Release" }));
  const lower = forgeClonePath(cacheRoot, source({ bare: true, ref: "release" }));
  await fs.mkdir(path.dirname(upper), { recursive: true });

  expect(upper.toLowerCase()).not.toBe(lower.toLowerCase());
  expect(await cloneLockKey(upper)).not.toBe(await cloneLockKey(lower));
});

test("a companion never shares a clone with a working entry whose name or ref ends in companion", () => {
  const companion = forgeClonePath(cacheRoot, source());
  const dotted = forgeClonePath(
    cacheRoot,
    source({ bare: true, repository: "acme/app.companion" }),
  );
  const named = forgeClonePath(cacheRoot, source({ bare: true, ref: "companion" }));
  const escaped = forgeClonePath(cacheRoot, source({ bare: true, ref: "a%2Fb" }));
  const slashed = forgeClonePath(cacheRoot, source({ bare: true, ref: "a/b" }));

  expect(new Set([companion, dotted, named]).size).toBe(3);
  expect(escaped).not.toBe(slashed);
});

test("an existing clone is fetched from its source's url, never from another clone's origin", async () => {
  const forgeFolder = path.join(forgeRoot, "gitlab");
  await makeForgeRepository(forgeFolder, "acme/app", { "a.txt": "app\n" });
  await makeForgeRepository(forgeFolder, "acme/other", { "a.txt": "other\n" });
  const first = await sync({ bare: true });
  expect(first.ok).toBe(true);
  const target = forgeClonePath(cacheRoot, source({ bare: true }));
  git(target, "remote", "set-url", "origin", cloneUrl(acmeGitlab(), "acme/other"));

  const again = await sync({ bare: true });

  expect(again).toEqual(first);
});

test("a forge that rate-limits or times out a request counts as unreachable", async () => {
  for (const status of [408, 429]) {
    const limited = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => new Response("slow down", { status }),
    });
    const forgeConfig = { ...acmeGitlab(), url: `http://127.0.0.1:${limited.port}/gitlab` };
    const result = await sync({ forge: forgeConfig, bare: true });
    limited.stop(true);
    expect(result).toMatchObject({ ok: false, unreachable: true });
  }
});

test("a companion's clone never holds another source's clone of a nested repository", async () => {
  const forgeFolder = path.join(forgeRoot, "gitlab");
  await makeForgeRepository(forgeFolder, "acme/platform/docs", { "a.txt": "docs\n" });
  await makeForgeRepository(forgeFolder, "acme/platform", { "b.txt": "platform\n" });

  const docs = await sync({ repository: "acme/platform/docs" });
  const platform = await sync({ repository: "acme/platform" });

  expect(platform.ok).toBe(true);
  expect(docs.ok).toBe(true);
  const served = docs.ok ? docs.root : "";
  expect(await fs.readFile(path.join(served, "a.txt"), "utf8")).toBe("docs\n");
});

test("an unreachable forge serves the earlier commit even when the repository name holds 403", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/api-403", { "a.txt": "acme\n" });
  const first = await sync({ bare: true, repository: "acme/api-403" });
  expect(first.ok).toBe(true);
  forge.stop();

  const offline = await sync({ bare: true, repository: "acme/api-403" });

  expect(offline).toMatchObject({ ok: true, stale: expect.stringContaining("api-403") });
});

test("a lock file a killed fetch left keeps the earlier commit served, and goes once it is stale", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const first = await sync({ bare: true });
  expect(first.ok).toBe(true);
  const target = forgeClonePath(cacheRoot, source({ bare: true }));
  const lock = path.join(target, "shallow.lock");
  await fs.writeFile(lock, "");

  const locked = await sync({ bare: true });
  expect(locked).toMatchObject({ ok: true, commit: first.ok ? first.commit : "" });
  expect(locked.ok && locked.stale).toContain("shallow.lock");

  const old = new Date(Date.now() - 60 * 60 * 1000);
  await fs.utimes(lock, old, old);
  const again = await sync({ bare: true });
  expect(again).toEqual(first);
  expect(await fs.exists(lock)).toBe(false);
});

test("snapshots and pins of an earlier run with this pid are removed, never reused", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const target = forgeClonePath(cacheRoot, source());
  expect((await sync()).ok).toBe(true);
  const commit = git(target, "rev-parse", "HEAD").trim();
  const earlier = `${target}@${process.pid}.00000000-${commit}`;
  await fs.mkdir(earlier);
  git(target, "update-ref", `refs/mate-serve/${process.pid}.00000000`, commit);

  const again = await sync();

  expect(again.ok && again.root).toBe(snapshotOf(target, commit));
  expect(await fs.exists(earlier)).toBe(false);
  const bare = forgeClonePath(cacheRoot, source({ bare: true }));
  expect((await sync({ bare: true })).ok).toBe(true);
  git(bare, "update-ref", `refs/mate-serve/${process.pid}.00000000`, commit);
  expect((await sync({ bare: true })).ok).toBe(true);
  const pins = git(bare, "for-each-ref", "--format=%(refname)", "refs/mate-serve/").trim();
  expect(pins).toBe(`refs/mate-serve/${SERVE_OWNER}`);
});

test("an orphan snapshot of the clone spelled in another case is removed", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const target = forgeClonePath(cacheRoot, source());
  expect((await sync()).ok).toBe(true);
  const commit = git(target, "rev-parse", "HEAD").trim();
  const orphan = path.join(
    path.dirname(target),
    `${path.basename(target).toUpperCase()}@999999-${commit}`,
  );
  await fs.mkdir(orphan);

  expect((await sync()).ok).toBe(true);

  expect(await fs.exists(orphan)).toBe(false);
});

test("a snapshot served again while its removal runs is checked out anew, never served half removed", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const first = await sync();
  expect(first.ok).toBe(true);
  const snapshot = await fs.realpath(first.ok ? first.root : "");

  const released = releaseSnapshot(snapshot);
  const again = await sync();
  await released;

  expect(again.ok && again.root).toBe(first.ok ? first.root : "");
  expect(await fs.readFile(path.join(snapshot, "a.txt"), "utf8")).toBe("acme\n");
});

test("releasing a path no sync holds, such as a bare clone, leaves it alone", async () => {
  await makeForgeRepository(path.join(forgeRoot, "gitlab"), "acme/app", { "a.txt": "acme\n" });
  const bare = await sync({ bare: true });
  expect(bare.ok).toBe(true);

  await releaseSnapshot(bare.ok ? bare.root : "");

  expect(await fs.exists(bare.ok ? bare.root : "")).toBe(true);
});

test("only a snapshot of this run is removed", async () => {
  await fs.mkdir(cacheRoot, { recursive: true });
  const commit = "a".repeat(40);
  const other = path.join(cacheRoot, `acme@1-${commit}`);
  const earlierRun = path.join(cacheRoot, `acme@${process.pid}.00000000-${commit}`);
  const clone = path.join(cacheRoot, "app.git");
  await Promise.all([fs.mkdir(other), fs.mkdir(earlierRun), fs.mkdir(clone)]);

  await retireSnapshot(other);
  await retireSnapshot(earlierRun);
  await retireSnapshot(clone);

  expect(await fs.exists(other)).toBe(true);
  expect(await fs.exists(earlierRun)).toBe(true);
  expect(await fs.exists(clone)).toBe(true);
});

test("a snapshot of a SHA-256 commit is removed too", async () => {
  await fs.mkdir(cacheRoot, { recursive: true });
  const snapshot = path.join(cacheRoot, `acme@${SERVE_OWNER}-${"c".repeat(64)}`);
  await fs.mkdir(snapshot);

  await retireSnapshot(snapshot);

  expect(await fs.exists(snapshot)).toBe(false);
});
