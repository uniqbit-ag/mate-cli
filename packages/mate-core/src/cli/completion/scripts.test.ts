import fs from "node:fs/promises";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { createTempDir, overrideEnv } from "../../../../../test/fixtures";
import { completions, testShells } from "../../../test/completion-shells";
import { COMMAND_CATALOG, type CommandHelp } from "../command-catalog";
import { completionEntries } from "./model";
import { completionScript } from "./scripts";
import { COMPLETION_SHELLS } from "./shells";

const TRICKY_TEXT = `It's "quoted" $HOME \`date\` $(date) \\n 50% a:b`;

const extendedCatalog: readonly CommandHelp[] = [
  ...COMMAND_CATALOG,
  { path: "acme", syntax: ["acme <command>"], description: "Acme commands.", group: true },
  { path: "acme tricky", syntax: ["acme tricky"], description: TRICKY_TEXT },
];

interface Expected {
  /** Exactly these names, in any order. */
  only?: string[];
  includes?: string[];
  excludes?: string[];
}

const LINES: Record<string, Expected> = {
  "mate comp": { only: ["companion", "completion"] },
  "mate ": { includes: ["companion", "doctor", "claude", "help"], excludes: ["--help"] },
  "mate --": { only: ["--help", "--version"] },
  "mate companion ": { includes: ["link", "setup", "list"], excludes: ["companion"] },
  "mate companion l": { only: ["link", "list"] },
  "mate working worktree p": { only: ["prune"] },
  "mate working worktree --t": { only: ["--take-branch", "--ticket"] },
  "mate update ": { only: ["--check", "--yes", "--help"] },
  "mate vscode setup --editor ": { only: ["code", "cursor"] },
  "mate vscode setup --editor code --i": { only: ["--if-installed"] },
  "mate vscode setup --vsix ": { only: ["acme.vsix"] },
  "mate companion register ac": { only: ["acme.vsix"] },
  "mate artifact link --branch ": { excludes: ["--json", "artifact", "link"] },
  "mate artifact link --branch companion --dir": { only: ["--direct"] },
  "mate artifact --companion acme.vsix submit --dro": { only: ["--drop"] },
  "mate artifact publish --f": { excludes: ["--fetch"] },
  "mate claude -- --n": { only: ["--no-git"] },
  "mate claude --n": { excludes: ["--no-git"] },
  "mate update -- --y": { excludes: ["--yes"] },
  "mate completion install f": { only: ["fish"] },
  "mate help comp": { only: ["companion", "completion"] },
  "mate help companion li": { only: ["link", "list"] },
};

let cwd: string;
let scratch: string;

beforeAll(async () => {
  cwd = await createTempDir("acme-complete-");
  scratch = await createTempDir("acme-driver-");
  await fs.writeFile(path.join(cwd, "acme.vsix"), "");
});

afterAll(async () => {
  await fs.rm(cwd, { recursive: true, force: true });
  await fs.rm(scratch, { recursive: true, force: true });
});

describe.each(testShells.map((shell) => [shell.id, shell] as const))("in %s", (_id, shell) => {
  test("each command line offers what the catalog lists", async () => {
    const lines = Object.keys(LINES);
    const offered = await completions(shell, completionScript(shell.shell), lines, cwd, scratch);
    for (const [line, expected] of Object.entries(LINES)) {
      const names = offered.get(line)!.map(({ name }) => name);
      if (expected.only) expect([line, names.toSorted()]).toEqual([line, expected.only.toSorted()]);
      if (expected.includes) expect(names).toEqual(expect.arrayContaining(expected.includes));
      for (const name of expected.excludes ?? []) expect(names).not.toContain(name);
    }
  });

  test("a new command is offered, and its text is shown without being run", async () => {
    const script = completionScript(shell.shell, completionEntries(extendedCatalog));
    const offered = await completions(shell, script, ["mate acme "], cwd, scratch);
    const [command] = offered.get("mate acme ")!;
    expect(command?.name).toBe("tricky");
    if (shell.shell !== "bash") expect(command?.text).toBe(TRICKY_TEXT);
  });
});

test.each(
  testShells
    .filter(({ shell }) => shell === "powershell")
    .map((shell) => [shell.id, shell] as const),
)("%s completes the script that npm installs on Windows", async (_id, shell) => {
  await fs.writeFile(path.join(scratch, "mate.ps1"), "exit 0\n");
  const restore = overrideEnv({ PATH: `${scratch}${path.delimiter}${process.env.PATH}` });
  try {
    const line = "mate.ps1 companion l";
    const offered = await completions(shell, completionScript("powershell"), [line], cwd, scratch);
    expect(offered.get(line)!.map(({ name }) => name)).toEqual(["link", "list"]);
  } finally {
    restore();
  }
});

describe.each([...COMPLETION_SHELLS])("the %s script", (shell) => {
  const script = completionScript(shell);

  test("is ASCII, which Windows PowerShell 5.1 reads the same in every code page", () => {
    expect([...script].filter((character) => character.charCodeAt(0) > 126)).toEqual([]);
  });

  test("starts no mate, Bun or Node", () => {
    expect(script).not.toMatch(/(?:^|[|;&(])\s*(?:command |exec |& )?(?:mate|bun|node)\s/m);
  });
});

test("the bash script avoids what bash 3.2 does not have", () => {
  const script = completionScript("bash");
  expect(script).not.toMatch(/\b(?:compopt|mapfile|readarray|declare -A|local -A|local -n)\b/);
});
