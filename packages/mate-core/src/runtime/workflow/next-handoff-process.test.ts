import fs from "node:fs";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";

import { createTempDir } from "../../../../../test/fixtures";
import { spawnNextHandoff } from "./next-handoff-process";
import { writeExecutable } from "../../../../../test/executable";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test("the launcher sees no agent session id, so a failed `workflow next` is not agent friction", async () => {
  const root = await createTempDir("mate-next-handoff-");
  roots.push(root);
  const launcher = writeExecutable(
    root,
    "mate",
    "console.log(JSON.stringify({ ok: true, handoff: `${process.env.CLAUDE_CODE_SESSION_ID ?? 'unset'} ${process.env.OPENCODE_SESSION_ID ?? 'unset'}` }));\n",
  );
  const env = { ...process.env, CLAUDE_CODE_SESSION_ID: "s-claude", OPENCODE_SESSION_ID: "s-oc" };

  const printed = await spawnNextHandoff(launcher, env)("acme-fix", root);

  expect(printed?.handoff).toBe("unset unset");
});
