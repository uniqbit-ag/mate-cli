import fs from "node:fs";
import path from "node:path";

import { afterEach, expect, test } from "bun:test";

import { createTempDir } from "../../../../../test/fixtures";
import { launchAgent } from "./launch";
import { writeExecutable } from "../../../../../test/executable";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function fakeAgent(name: string) {
  const root = await createTempDir("mate-triage-launch-");
  roots.push(root);
  const record = path.join(root, "record.txt");
  const sessionDir = path.join(root, "session");
  fs.mkdirSync(sessionDir);
  const binary = writeExecutable(
    root,
    name,
    [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(record)}, [fs.realpathSync(process.cwd()), ...process.argv.slice(2)].map((line) => line + "\\n").join(""));`,
      "process.exit(7);",
      "",
    ].join("\n"),
  );
  return { binary, record, sessionDir };
}

test.each([
  ["claude", ["acme prompt"]],
  ["opencode", ["--prompt", "acme prompt"]],
] as const)(
  "starts %s itself in the session folder with only the seed prompt",
  async (agent, args) => {
    const fake = await fakeAgent(agent);
    const code = await launchAgent({
      agent,
      binary: fake.binary,
      sessionDir: fake.sessionDir,
      prompt: "acme prompt",
    });

    expect(code).toBe(7);
    const [cwd, ...received] = fs.readFileSync(fake.record, "utf8").trimEnd().split("\n");
    expect(fs.realpathSync(cwd!)).toBe(fs.realpathSync(fake.sessionDir));
    expect(received).toEqual([...args]);
  },
);
