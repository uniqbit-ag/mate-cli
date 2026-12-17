import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { commandTree, type CommandTree } from "../command-tree";
import { resolveCommandOnPath } from "../../tools/setup/utils";
import type { CompletionShell } from "../../lib/shell-completion-install";
import { renderCompletionScript } from "./render";

const tree: CommandTree = {
  commands: [
    {
      kind: "command",
      name: "artifact",
      usage: [],
      flags: [{ name: "--companion", slot: "path", inherited: true }],
      subcommands: [
        {
          kind: "command",
          name: "pending",
          usage: [],
          flags: [{ name: "--no-merge-check" }, { name: "--json" }],
        },
        { kind: "command", name: "submit", usage: [], args: [{ slot: "change", variadic: true }] },
        { kind: "command", name: "take", usage: [], args: [{ slot: "submitted-change" }] },
        { kind: "command", name: "publish", usage: [] },
      ],
    },
    { kind: "command", name: "acme", usage: [] },
    { kind: "command", name: "completion", usage: [], args: [{ values: ["zsh", "bash"] }] },
    { kind: "placeholder", source: "plugins" },
  ],
};

describe("renderCompletionScript", () => {
  test.each(["zsh", "bash"] as const)("the %s script holds the tree's words", (shell) => {
    const script = renderCompletionScript(shell, tree, "acme-cli");
    expect(script).toContain("pending submit take publish");
    expect(script).toContain("--no-merge-check --json --companion");
    expect(script).toContain('"e:zsh bash"');
    expect(script).toContain("command acme-cli __complete");
    expect(script).toContain(
      shell === "zsh" ? "compdef _acme_cli acme-cli" : "complete -F _acme_cli acme-cli",
    );
  });

  test("the zsh script initialises compinit only without compdef", () => {
    expect(renderCompletionScript("zsh", tree, "mate")).toContain(
      "if ! (( $+functions[compdef] )); then\n  autoload -Uz compinit && compinit -i\nfi",
    );
  });

  test("the powershell script holds the tree's words in ASCII only", () => {
    const script = renderCompletionScript("powershell", tree, "acme-cli");
    expect(script).toContain("Register-ArgumentCompleter -Native -CommandName 'acme-cli'");
    expect(script).toContain("'artifact' = @('pending', 'submit', 'take', 'publish')");
    expect(script).toContain("'completion:0' = 'e:zsh bash'");
    expect(script).toContain("'artifact/take:0' = 's:submitted-change'");
    expect(script).toContain("Get-Command -Name 'acme-cli'");
    expect(/^[\x09\x0a\x20-\x7e]*$/.test(script)).toBe(true);
  });

  test("the powershell script of the real tree repeats no hashtable key", () => {
    const script = renderCompletionScript("powershell", commandTree("mate"), "mate");
    const tables = script.split(/^ {2}\$\w+ = @\{$/m).slice(1);
    for (const table of tables) {
      const keys = [...table.matchAll(/^ {4}'([^']*)' = /gm)].map(([, key = ""]) =>
        key.toLowerCase(),
      );
      expect(keys.length).toBeGreaterThan(0);
      expect(new Set(keys).size).toBe(keys.length);
    }
  });

  test("the bash script avoids features bash 3.2 lacks", () => {
    const script = renderCompletionScript("bash", tree, "mate");
    for (const feature of ["compopt", "mapfile", "readarray", "declare -A", "local -A"]) {
      expect(script).not.toContain(feature);
    }
  });
});

const harnesses: Record<Exclude<CompletionShell, "powershell">, (words: string[]) => string> = {
  bash: (words) =>
    [
      ". ./mate.bash",
      `COMP_WORDS=(${words.map((word) => `'${word}'`).join(" ")})`,
      `COMP_CWORD=${words.length - 1}`,
      "_mate",
      'printf "%s\\n" "${COMPREPLY[@]}"',
    ].join("\n"),
  zsh: (words) =>
    [
      "compdef() { :; }",
      'compadd() { shift; local w; for w in "$@"; do [[ $w == "$PREFIX"* ]] && print -r -- $w; done }',
      ". ./mate.zsh",
      `words=(${words.map((word) => `'${word}'`).join(" ")})`,
      "CURRENT=$#words",
      'PREFIX="${words[CURRENT]}"',
      "_mate",
    ].join("\n"),
};

const scenarios: Array<[string[], string[]]> = [
  [["mate", "ar"], ["artifact"]],
  [
    ["mate", "artifact", ""],
    ["pending", "submit", "take", "publish"],
  ],
  [
    ["mate", "artifact", "pending", "--"],
    ["--no-merge-check", "--json", "--companion"],
  ],
  [
    ["mate", "completion", ""],
    ["zsh", "bash"],
  ],
];

const pwsh = resolveCommandOnPath("pwsh", process.env.PATH ?? "");
describe.skipIf(pwsh === undefined)("the powershell script in pwsh", () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "mate-completion-"));
    await writeFile(path.join(dir, "mate.ps1"), renderCompletionScript("powershell", tree, "mate"));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test.each(scenarios)("completing %j offers %j", (words, expected) => {
    const input = words.join(" ");
    const command = [
      ". ./mate.ps1",
      `$result = TabExpansion2 -inputScript '${input}' -cursorColumn ${input.length}`,
      "$result.CompletionMatches | ForEach-Object { $_.CompletionText }",
    ].join("; ");
    const result = Bun.spawnSync([pwsh!, "-NoProfile", "-NonInteractive", "-Command", command], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.stdout.toString().trim().split(/\r?\n/)).toEqual(expected);
  });
});

for (const shell of ["zsh", "bash"] as const) {
  const binary = resolveCommandOnPath(shell, process.env.PATH ?? "");
  describe.skipIf(binary === undefined)(`the ${shell} script in ${shell}`, () => {
    let dir: string;

    beforeAll(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), "mate-completion-"));
      await writeFile(path.join(dir, `mate.${shell}`), renderCompletionScript(shell, tree, "mate"));
    });

    afterAll(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const run = (args: string[]) =>
      Bun.spawnSync([binary!, ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });

    test("parses", () => {
      const result = run(["-n", `mate.${shell}`]);
      expect(result.stderr.toString()).toBe("");
      expect(result.exitCode).toBe(0);
    });

    test.each(scenarios)("completing %j offers %j", (words, expected) => {
      const result = run([
        ...(shell === "zsh" ? ["-f"] : ["--norc"]),
        "-c",
        harnesses[shell](words),
      ]);
      expect(result.stderr.toString()).toBe("");
      expect(result.stdout.toString().trim().split("\n")).toEqual(expected);
    });
  });
}
