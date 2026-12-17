import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { git } from "../../../packages/mate-core/test/git-checkouts";
import {
  commitFiles,
  makeCheckout,
  makeCompanion,
  privateKeyFixture,
  writeFiles,
} from "../test/mcp-fixtures";
import { confine, MAX_FILE_BYTES, readConfined, secretPolicyOf, ToolRefusal } from "./guards";
import {
  listTrackedFiles,
  readTrackedFile,
  searchTrackedFiles,
  type RepositoryScope,
} from "./repository-files";

let root: string;
let checkout: string;
let companion: string;

beforeEach(async () => {
  root = await createTempDir("acme-mcp-files-");
  companion = await makeCompanion(path.join(root, "acme-companion"));
  checkout = makeCheckout(path.join(root, "acme-app"), "git@github.com:acme/app.git");
  await commitFiles(checkout, {
    "packages/acme/index.ts": "export const acme = 1;\n",
    "packages/other/index.ts": "export const other = 2;\n",
    ".env.production": "ACME_MODE=production\n",
    ".env.local": "ACME_MODE=local\n",
    ".env": "ACME_MODE=default\n",
    ".env.example": "ACME_MODE=\n",
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function scope(extra: Partial<RepositoryScope> = {}): RepositoryScope {
  return { root: checkout, policy: secretPolicyOf(companion), ...extra };
}

async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ToolRefusal) return error.message;
    throw error;
  }
  throw new Error("expected a refusal");
}

test("a .. escape is refused", async () => {
  expect(await refusal(readTrackedFile(scope(), "../acme-other/index.ts"))).toContain(
    "must not contain ..",
  );
  expect(await refusal(confine(checkout, "/etc/hosts"))).toContain("must be relative");
});

test("a checkout refuses a tracked symlink, inside or outside, and never lists it", async () => {
  await writeFiles(root, { "acme-outside/notes.md": "outside\n" });
  await fs.symlink(path.join(root, "acme-outside", "notes.md"), path.join(checkout, "notes.md"));
  await fs.symlink("packages/acme/index.ts", path.join(checkout, "link.ts"));
  git(checkout, "add", "notes.md", "link.ts");
  git(checkout, "commit", "-q", "-m", "acme links");

  expect(await refusal(readTrackedFile(scope(), "notes.md"))).toBe("notes.md: refused, a symlink");
  expect(await refusal(readTrackedFile(scope(), "link.ts"))).toBe("link.ts: refused, a symlink");
  const { files } = await listTrackedFiles(scope());
  expect(files).not.toContain("notes.md");
  expect(files).not.toContain("link.ts");
});

test("a tracked file replaced on disk by a symlink is refused", async () => {
  await fs.rm(path.join(checkout, "packages/other/index.ts"));
  await fs.symlink("../acme/index.ts", path.join(checkout, "packages/other/index.ts"));
  expect(await refusal(readTrackedFile(scope(), "packages/other/index.ts"))).toBe(
    "packages/other/index.ts: refused, the path goes through a symlink",
  );
});

test("a symlink retargeted between resolve and read is refused", async () => {
  await writeFiles(checkout, { "docs/a.md": "acme a\n", "docs/b.md": "acme b\n" });
  await fs.symlink("a.md", path.join(checkout, "docs/link.md"));
  const confined = await confine(checkout, "docs/link.md");
  await fs.rm(path.join(checkout, "docs/link.md"));
  await fs.symlink("b.md", path.join(checkout, "docs/link.md"));
  expect(await refusal(readConfined(checkout, confined))).toBe(
    "docs/link.md: refused, the file changed while it was read",
  );
});

test("an untracked file is refused", async () => {
  await writeFiles(checkout, { "notes.txt": "acme notes\n" });
  expect(await refusal(readTrackedFile(scope(), "notes.txt"))).toBe(
    "notes.txt: refused, the file is not tracked by Git",
  );
});

test("a path outside the areas is refused", async () => {
  const narrowed = scope({ areas: ["packages/acme"] });
  expect(await refusal(readTrackedFile(narrowed, "packages/other/index.ts"))).toContain(
    "outside the repository's areas",
  );
  expect((await readTrackedFile(narrowed, "packages/acme/index.ts")).content).toBe(
    "export const acme = 1;",
  );
  expect((await listTrackedFiles(narrowed)).files).toEqual(["packages/acme/index.ts"]);
});

test(".env.production is refused as a secret file", async () => {
  expect(await refusal(readTrackedFile(scope(), ".env.production"))).toBe(
    ".env.production: refused, a secret file",
  );
});

test(".env is refused even when the companion turns its secrets guardrails off", async () => {
  await makeCompanion(companion, "secrets:\n  guardrails: false\n");
  expect(secretPolicyOf(companion).guardrails).toBe(false);
  expect(await refusal(readTrackedFile(scope(), ".env"))).toBe(".env: refused, a secret file");
});

test("a listing omits .env.local and keeps the example file", async () => {
  const { files, cut } = await listTrackedFiles(scope());
  expect(files).not.toContain(".env.local");
  expect(files).not.toContain(".env");
  expect(files).toContain(".env.example");
  expect(cut).toBe(false);
});

test("a file with a private key is refused, naming the rule but not the value", async () => {
  const key = privateKeyFixture();
  await commitFiles(checkout, { "src/acme.ts": `export const key = \`\n${key}\`;\n` });
  const message = await refusal(readTrackedFile(scope(), "src/acme.ts"));
  expect(message).toContain("src/acme.ts");
  expect(message).toContain("@secretlint/secretlint-rule-privatekey");
  expect(message).not.toContain("MIIE");
});

test("a slice that leaves out a private key's BEGIN line is refused too", async () => {
  const key = privateKeyFixture();
  await commitFiles(checkout, { "src/acme.ts": `export const key = \`\n${key}\`;\n` });
  // Line 2 is the BEGIN line; the slice from line 3 holds only the key body.
  const message = await refusal(readTrackedFile(scope(), "src/acme.ts", { line: 3 }));
  expect(message).toContain("@secretlint/secretlint-rule-privatekey");
  expect(message).not.toContain("MII");
});

test("a line past the end of a file with a secret is refused by the scan, not with its length", async () => {
  await commitFiles(checkout, {
    "src/acme.ts": `export const key = \`\n${privateKeyFixture()}\`;\n`,
  });
  const message = await refusal(readTrackedFile(scope(), "src/acme.ts", { line: 999_999 }));
  expect(message).toContain("@secretlint/secretlint-rule-privatekey");
  expect(message).not.toContain("past the end");
});

test("a query over several lines is refused", async () => {
  expect(await refusal(searchTrackedFiles(scope(), "export\nconst"))).toContain("one line");
});

test("a listing of . or / lists the whole repository", async () => {
  const whole = (await listTrackedFiles(scope())).files;
  expect((await listTrackedFiles(scope(), ".")).files).toEqual(whole);
  expect((await listTrackedFiles(scope(), "/")).files).toEqual(whole);
  expect(await refusal(listTrackedFiles(scope(), ".."))).toContain("..");
});

test("search leaves out a file with a secret without a word, whatever the query", async () => {
  const key = privateKeyFixture();
  const body = key.split("\n")[1]!;
  await commitFiles(checkout, {
    "src/acme.ts": `export const key = \`\n${key}\`;\n`,
    "src/clean.ts": `// ${body.slice(0, 8)} in a comment\n`,
  });
  // A prefix of the key body matches both files; only the clean one is shown.
  const prefix = await searchTrackedFiles(scope(), body.slice(0, 8));
  expect(prefix).toEqual({
    matches: [{ path: "src/clean.ts", line: 1, text: `// ${body.slice(0, 8)} in a comment` }],
    cut: false,
  });
  // A query that matches only the secret file answers exactly as one that matches nothing.
  expect(await searchTrackedFiles(scope(), body)).toEqual(
    await searchTrackedFiles(scope(), "acme-no-such-text"),
  );
});

test("search finds files when the user's Git config colors grep output", async () => {
  git(checkout, "config", "color.ui", "always");
  git(checkout, "config", "color.grep", "always");

  const result = await searchTrackedFiles(scope(), "export const acme");

  expect(result).toEqual({
    matches: [{ path: "packages/acme/index.ts", line: 1, text: "export const acme = 1;" }],
    cut: false,
  });
});

test("an empty file reads as line 0 to 0", async () => {
  await commitFiles(checkout, { "src/empty.ts": "" });
  expect(await readTrackedFile(scope(), "src/empty.ts")).toMatchObject({
    line: 0,
    endLine: 0,
    totalLines: 0,
    content: "",
    cut: false,
  });
});

test("a range over 500 lines is refused; an open range is cut at 500", async () => {
  await commitFiles(checkout, {
    "src/long.ts": Array.from({ length: 900 }, (_, index) => `// acme ${index + 1}`).join("\n"),
  });
  expect(
    await refusal(readTrackedFile(scope(), "src/long.ts", { line: 1, endLine: 900 })),
  ).toContain("at most 500 lines");
  const slice = await readTrackedFile(scope(), "src/long.ts", { line: 401 });
  expect(slice).toMatchObject({ line: 401, endLine: 900, totalLines: 900, cut: false });
  const head = await readTrackedFile(scope(), "src/long.ts");
  expect(head).toMatchObject({ line: 1, endLine: 500, cut: true });
});

test("search finds literal matches in tracked files, without secret files", async () => {
  await writeFiles(checkout, { "untracked.ts": "ACME_MODE\n" });
  const result = await searchTrackedFiles(scope(), "ACME_MODE");
  expect(result).toEqual({
    matches: [{ path: ".env.example", line: 1, text: "ACME_MODE=" }],
    cut: false,
  });
});

function bareClone(): RepositoryScope {
  const bare = path.join(root, "acme-app.git");
  git(root, "clone", "-q", "--bare", "--depth=1", `file://${checkout}`, bare);
  return scope({ root: bare, bare: true });
}

test("a bare clone lists, reads and searches the files of its HEAD commit", async () => {
  await commitFiles(checkout, { "src/acme.ts": "export const acmeMode = 'ACME_MODE';\n" });
  const bare = bareClone();

  expect((await listTrackedFiles(bare)).files).toEqual([
    ".env.example",
    "packages/acme/index.ts",
    "packages/other/index.ts",
    "src/acme.ts",
  ]);
  expect((await listTrackedFiles(bare, "packages/acme")).files).toEqual(["packages/acme/index.ts"]);
  expect((await readTrackedFile(bare, "src/acme.ts")).content).toBe(
    "export const acmeMode = 'ACME_MODE';",
  );
  expect(await searchTrackedFiles(bare, "ACME_MODE")).toEqual({
    matches: [
      { path: ".env.example", line: 1, text: "ACME_MODE=" },
      { path: "src/acme.ts", line: 1, text: "export const acmeMode = 'ACME_MODE';" },
    ],
    cut: false,
  });
});

test("a bare clone keeps the areas, secret files and the tracked-only rule", async () => {
  const bare = bareClone();
  const narrowed = { ...bare, areas: ["packages/acme"] };

  expect(await refusal(readTrackedFile(narrowed, "packages/other/index.ts"))).toContain(
    "outside the repository's areas",
  );
  expect((await listTrackedFiles(narrowed)).files).toEqual(["packages/acme/index.ts"]);
  expect(await refusal(readTrackedFile(bare, ".env"))).toBe(".env: refused, a secret file");
  expect(await refusal(readTrackedFile(bare, "notes.txt"))).toBe(
    "notes.txt: refused, the file is not tracked by Git",
  );
  expect(await refusal(readTrackedFile(bare, "packages"))).toBe(
    "packages: refused, the file is not tracked by Git",
  );
});

test("a bare clone refuses a symlink and never lists it", async () => {
  await fs.symlink("packages/acme/index.ts", path.join(checkout, "link.ts"));
  git(checkout, "add", "link.ts");
  git(checkout, "commit", "-q", "-m", "acme link");
  const bare = bareClone();

  expect(await refusal(readTrackedFile(bare, "link.ts"))).toBe("link.ts: refused, a symlink");
  expect((await listTrackedFiles(bare)).files).not.toContain("link.ts");
});

test("a bare clone refuses a file with a private key and drops it from a search", async () => {
  const key = privateKeyFixture();
  await commitFiles(checkout, { "src/acme.ts": `export const key = \`\n${key}\`;\n` });
  const bare = bareClone();

  expect(await refusal(readTrackedFile(bare, "src/acme.ts"))).toContain(
    "@secretlint/secretlint-rule-privatekey",
  );
  expect((await searchTrackedFiles(bare, "export const key")).matches).toEqual([]);
});

for (const kind of ["checkout", "bare"] as const) {
  const scopeOf = () => (kind === "bare" ? bareClone() : scope());

  test(`a ${kind} refuses a file over 1 MiB and a binary file`, async () => {
    await commitFiles(checkout, {
      "src/big.ts": "x".repeat(MAX_FILE_BYTES + 1),
      "src/blob.bin": "acme\0binary",
    });
    const repository = scopeOf();
    expect(await refusal(readTrackedFile(repository, "src/big.ts"))).toBe(
      "src/big.ts: refused, larger than the 1 MiB read limit",
    );
    expect(await refusal(readTrackedFile(repository, "src/blob.bin"))).toBe(
      "src/blob.bin: refused, a binary file",
    );
  });

  test(`a ${kind} search is not emptied by a refused file with many matches`, async () => {
    const needles = (count: number) => "acme-needle\n".repeat(count);
    await commitFiles(checkout, {
      "pkg/aa_big.txt": needles(300) + "x".repeat(MAX_FILE_BYTES),
      "pkg/b0.txt": needles(300),
    });
    const result = await searchTrackedFiles(scopeOf(), "acme-needle");
    expect(result.cut).toBe(true);
    expect(result.matches).toHaveLength(200);
    expect(new Set(result.matches.map((match) => match.path))).toEqual(new Set(["pkg/b0.txt"]));
  });
}

test("a bare clone with a recorded commit reads that commit, not a HEAD another server moved", async () => {
  await commitFiles(checkout, { "src/acme.ts": "export const acmeMode = 'first';\n" });
  const bare = bareClone();
  const served = git(bare.root, "rev-parse", "HEAD").trim();
  await commitFiles(checkout, { "src/acme.ts": "export const acmeMode = 'second';\n" });
  git(bare.root, "fetch", "-q", "--depth=1", `file://${checkout}`, "HEAD");
  git(bare.root, "update-ref", "--no-deref", "HEAD", "FETCH_HEAD");

  const pinned = { ...bare, commit: served };

  expect((await readTrackedFile(pinned, "src/acme.ts")).content).toBe(
    "export const acmeMode = 'first';",
  );
  expect((await searchTrackedFiles(pinned, "first")).matches).toEqual([
    { path: "src/acme.ts", line: 1, text: "export const acmeMode = 'first';" },
  ]);
  expect((await readTrackedFile(bare, "src/acme.ts")).content).toBe(
    "export const acmeMode = 'second';",
  );
});
