import fs from "node:fs/promises";
import path from "node:path";

import { afterEach, beforeEach, expect, test } from "bun:test";

import { createTempDir } from "../../../test/fixtures";
import { makeCompanion, writeFiles } from "../test/mcp-fixtures";
import { renderResolvedContext, resolveContext, scopedMapPath } from "./context";
import { secretPolicyOf } from "./guards";

let root: string;
let companion: string;

const SCOPED_MAP = [
  "# Context Map",
  "",
  "## Shared Contexts",
  "",
  "- [Acme Shared](../../shared/acme/CONTEXT.md): Common Acme vocabulary.",
  "",
  "## Contexts",
  "",
  "- [Acme](./packages/acme/CONTEXT.md): Applies only to the `packages/acme` Area.",
  "- [Acme Web](./packages/web/CONTEXT.md): Applies only to the `packages/web` and `apps/docs` Areas.",
  "- [Acme Unscoped](./packages/unscoped/CONTEXT.md): Applies everywhere.",
  "",
  "## Loading Rules",
  "",
  "- Load the Acme context only when the Area is `packages/other`.",
  "",
].join("\n");

beforeEach(async () => {
  root = await createTempDir("acme-mcp-context-");
  companion = await makeCompanion(path.join(root, "acme-companion"));
  await writeFiles(companion, {
    "repos/acme_app/CONTEXT-MAP.md": SCOPED_MAP,
    "shared/acme/CONTEXT.md": "# Acme Shared\n",
    "repos/acme_app/packages/acme/CONTEXT.md": "# Acme\n",
    "repos/acme_app/packages/web/CONTEXT.md": "# Acme Web\n",
    "repos/acme_app/packages/unscoped/CONTEXT.md": "# Acme Unscoped\n",
  });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const resolve = (area?: string, repository = "acme/app") =>
  resolveContext(companion, secretPolicyOf(companion), repository, area);

test("the scoped map path replaces / with _", () => {
  expect(scopedMapPath("acme/platform/api")).toBe("repos/acme_platform_api/CONTEXT-MAP.md");
});

test("an Area with a context gets the scoped map, the shared context and its own context only", async () => {
  const resolved = await resolve("packages/acme");

  expect(resolved.scopedMap.path).toBe("repos/acme_app/CONTEXT-MAP.md");
  expect(resolved.shared.map((link) => [link.path, link.status])).toEqual([
    ["shared/acme/CONTEXT.md", "loaded"],
  ]);
  expect(resolved.contexts.map((link) => [link.path, link.status, link.content])).toEqual([
    ["repos/acme_app/packages/acme/CONTEXT.md", "loaded", "# Acme\n"],
  ]);
  expect(resolved.notes).toEqual([]);
  const text = renderResolvedContext(resolved);
  expect(text).toContain("# Acme Shared");
  expect(text).not.toContain("# Acme Web");
  expect(text).not.toContain("# Acme Unscoped");
});

test("an Area without a context gets the scoped map and shared contexts and a note", async () => {
  const resolved = await resolve("packages/other");

  expect(resolved.shared).toHaveLength(1);
  expect(resolved.contexts).toEqual([]);
  expect(resolved.notes).toEqual(["No context is mapped to the Area `packages/other`."]);
});

test("another Area's context is not returned", async () => {
  const resolved = await resolve("apps/docs");

  expect(resolved.contexts.map((link) => link.path)).toEqual([
    "repos/acme_app/packages/web/CONTEXT.md",
  ]);
  expect(renderResolvedContext(resolved)).not.toContain("# Acme\n");
});

test("a link that leaves the companion is refused and not read", async () => {
  await writeFiles(root, { "acme-other/CONTEXT.md": "# Outside\n" });
  await writeFiles(companion, {
    "repos/acme_app/CONTEXT-MAP.md": SCOPED_MAP.replace(
      "../../shared/acme/CONTEXT.md",
      "../../../acme-other/CONTEXT.md",
    ),
  });

  const resolved = await resolve("packages/acme");

  expect(resolved.shared).toEqual([
    {
      link: "../../../acme-other/CONTEXT.md",
      title: "Acme Shared",
      status: "refused",
      reason: "the link leaves the companion",
    },
  ]);
  expect(renderResolvedContext(resolved)).not.toContain("# Outside");
});

test("a link to a secret file is refused", async () => {
  await writeFiles(companion, {
    "repos/acme_app/CONTEXT-MAP.md": SCOPED_MAP.replace(
      "./packages/acme/CONTEXT.md",
      "./packages/acme/.env.md",
    ),
    "repos/acme_app/packages/acme/.env.md": "ACME=1\n",
  });

  const [link] = (await resolve("packages/acme")).contexts;

  expect(link?.status).toBe("refused");
  expect(link?.reason).toContain("a secret file");
});

test("a missing linked file is reported without failing the call", async () => {
  await fs.rm(path.join(companion, "repos/acme_app/packages/acme/CONTEXT.md"));

  const resolved = await resolve("packages/acme");

  expect(resolved.contexts).toEqual([
    {
      link: "./packages/acme/CONTEXT.md",
      title: "Acme",
      status: "missing",
      path: "repos/acme_app/packages/acme/CONTEXT.md",
      reason: "the file does not exist",
    },
  ]);
});

test("a repository without a scoped map is refused", async () => {
  await expect(resolve("packages/acme", "acme/none")).rejects.toThrow(
    "no scoped context map for acme/none",
  );
});

test("linked contexts past 2 MiB are left out, not read out", async () => {
  const big = `# Acme\n${"acme ".repeat(180_000)}\n`;
  await writeFiles(companion, {
    "shared/acme/CONTEXT.md": big,
    "repos/acme_app/packages/acme/CONTEXT.md": big,
    "repos/acme_app/packages/web/CONTEXT.md": big,
  });
  await writeFiles(companion, {
    "repos/acme_app/CONTEXT-MAP.md": SCOPED_MAP.replace(
      "Applies only to the `packages/web` and `apps/docs` Areas.",
      "Applies to the `packages/acme` Area too.",
    ),
  });
  const resolved = await resolve("packages/acme");
  expect([...resolved.shared, ...resolved.contexts].map((link) => link.status)).toEqual([
    "loaded",
    "loaded",
    "refused",
  ]);
  expect(resolved.contexts[1]!.reason).toBe("left out, the answer stops at 2 MiB");
  expect(resolved.contexts[1]!.content).toBeUndefined();
});

test("a link with an escaped character or in angle brackets is followed", async () => {
  await writeFiles(companion, {
    "repos/acme_app/CONTEXT-MAP.md": [
      "## Shared Contexts",
      "",
      "- [Billing](../../shared/billing%20rules.md): Billing.",
      "- [Acme](<../../shared/acme rules.md>): Acme.",
      "",
    ].join("\n"),
    "shared/billing rules.md": "# Billing\n",
    "shared/acme rules.md": "# Acme\n",
  });

  const resolved = await resolve();

  expect(resolved.shared.map((link) => [link.path, link.status])).toEqual([
    ["shared/billing rules.md", "loaded"],
    ["shared/acme rules.md", "loaded"],
  ]);
});

test("the scoped map is found whatever the letter case of the repository", async () => {
  const resolved = await resolve(undefined, "Acme/App");
  expect(resolved.scopedMap.path).toBe("repos/acme_app/CONTEXT-MAP.md");
});
