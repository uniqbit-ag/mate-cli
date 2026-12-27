import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resetActiveDistribution, setActiveDistribution } from "../distribution";
import type { Plugin } from "../tools/setup/plugin";
import { PluginRegistry } from "../tools/setup/registry";
import { COMMAND_CATALOG } from "./command-catalog";
import { PLAIN_STYLE } from "./output";
import {
  allCommandUsage,
  closestCommandHelp,
  commandHelp,
  suggestCommand,
  syntaxLines,
  unknownSubcommandHelp,
  usage,
  usageHint,
} from "./usage";

const acmePlugin = {
  id: "acme",
  cliCommands: [{ name: "index", description: "Index acme.", run: async () => {} }],
  service: {
    apiVersion: 1,
    id: "acme",
    command: { name: "acme", usage: ["acme serve", "   --socket <path>"], run: async () => {} },
  },
} as unknown as Plugin;

function activate(...plugins: Plugin[]): void {
  setActiveDistribution({
    config: { runtime: "bun", version: "test" },
    registry: new PluginRegistry(plugins),
  });
}

beforeEach(() => activate());
afterEach(() => resetActiveDistribution());

const help = (path: string) => commandHelp(path.split(" "))?.(PLAIN_STYLE) ?? "";

describe("the overview", () => {
  test("names every top-level command with a description", () => {
    const lines = usage(PLAIN_STYLE).split("\n");
    expect(lines[0]).toBe("mate CLI (@uniqbit/mate)");
    for (const { path } of COMMAND_CATALOG.filter((entry) => !entry.path.includes(" "))) {
      expect(lines.some((line) => line.startsWith(`  mate ${path} `))).toBe(true);
    }
    expect(lines.at(-1)).toBe(
      "Run mate help <command> for options, or mate help all for every page.",
    );
  });

  test("shows options only for `companion open`, where the VS Code extension reads them", () => {
    const withOptions = usage(PLAIN_STYLE)
      .split("\n")
      .filter((line) => line.includes("--"));
    expect(withOptions).toEqual([
      expect.stringMatching(/^ {2}mate companion open .*\[--no-open\] \[--json\]$/),
    ]);
  });

  test("without a style it is plain text", () => {
    expect(usage()).toBe(usage(PLAIN_STYLE));
  });

  test("lists plugin and service commands with the capabilities", () => {
    activate(acmePlugin);
    const capabilities = usage(PLAIN_STYLE).split("Capabilities\n")[1];
    expect(capabilities).toMatch(/^ {2}mate cap acme index +Index acme\.$/m);
    expect(capabilities).toContain("\n  mate acme serve\n");
    expect(capabilities).not.toContain("--socket");
  });

  test("does not advertise the withdrawn comment checker", () => {
    expect(usage(PLAIN_STYLE)).not.toContain("check comments");
  });
});

describe("the help of one command", () => {
  test("a group lists its subcommands only", () => {
    const companion = help("companion");
    expect(companion).toMatch(/^ {2}mate companion link +Connect this repository to a companion$/m);
    expect(companion).toContain("Run mate companion <command> --help for options.");
    expect(companion).not.toContain("mate install");
    expect(companion).not.toContain("--yes");
  });

  test("a subcommand explains its own options only", () => {
    expect(help("companion link")).toContain("--companion <path>");
    expect(help("companion link")).not.toContain("mate companion sync");
  });

  test("every entry describes itself and stays within 100 columns", () => {
    for (const { path, description } of COMMAND_CATALOG) {
      expect(help(path)).toContain(description);
      for (const line of help(path).split("\n")) expect(line.length).toBeLessThanOrEqual(100);
    }
  });

  test.each<[string, string[]]>([
    ["install", ["--yes", "--with", "--without", "--frozen-plugins"]],
    ["companion setup", ["--allowed-agent", "--package-manager", "--capability", "--git-mode"]],
    ["companion list", ["--json"]],
    ["companion open", ["--no-open", "--json"]],
    ["companion update", ["--yes"]],
    ["companion prepare", ["--from"]],
    ["companion link", ["--companion", "--yes"]],
    [
      "working worktree",
      ["--change", "--enter", "--take-branch", "--ticket", "--no-install", "--companion", "--json"],
    ],
    ["working worktree prune", ["--companion", "--json"]],
    ["working link", ["--companion", "--yes"]],
    ["wrap", ["--companion"]],
    [
      "artifact link",
      [
        "--repository",
        "--branch",
        "--direct",
        "--not-applicable",
        "--pr",
        "--ticket",
        "--refresh",
        "--fetch",
        "--confirm-merged",
        "--confirm-open",
        "--confirm-dropped",
        "--spec-base",
        "--companion",
        "--json",
      ],
    ],
    [
      "artifact submit",
      [
        "--repository",
        "--branch",
        "--direct",
        "--not-applicable",
        "--skip-branch",
        "--fetch",
        "--drop",
        "--companion",
        "--json",
      ],
    ],
    ["artifact pending", ["--no-merge-check", "--companion", "--json"]],
    [
      "artifact publish",
      [
        "--specs",
        "--all",
        "--refresh",
        "--confirm-merged",
        "--confirm-open",
        "--confirm-dropped",
        "--no-push",
        "--type",
        "--companion",
        "--json",
      ],
    ],
    ["artifact take", ["--companion", "--json"]],
    ["artifact resolve", ["--capability", "--requirement", "--file", "--companion", "--json"]],
    ["artifact project", ["--companion", "--json"]],
    ["artifact apply-context", ["--since", "--companion", "--json"]],
    ["workflow steps", ["--workflow", "--companion", "--json"]],
    ["workflow done", ["--workflow", "--companion", "--json"]],
    ["workflow next", ["--after", "--companion", "--json"]],
    ["workflow list", ["--companion", "--json"]],
    ["workflow branch", ["--companion", "--json"]],
    ["workflow trust", ["--companion", "--json"]],
    ["report", ["--input", "--json"]],
    ["doctor", ["--json", "--frozen-plugins"]],
    ["studio", ["--writable", "--terminal", "--detach-timeout"]],
    [
      "studio serve",
      [
        "--port",
        "--host",
        "--writable",
        "--terminal",
        "--detach-timeout",
        "--token",
        "--no-token",
        "--allowed-host",
        "--public-origin",
        "--companion",
        "--no-git",
        "--profile",
      ],
    ],
    ["friction status", ["--json"]],
    ["friction list", ["--days", "--all", "--state", "--json"]],
    [
      "friction report",
      ["--kind", "--expected", "--cost", "--subject", "--evidence", "--workaround", "--json"],
    ],
    ["friction mark", ["--state", "--note", "--link", "--json"]],
    ["triage", ["--agent", "--no-launch"]],
    ["update", ["--check", "--yes"]],
    ["config", ["--vscode"]],
    ["plugin install", ["--local", "--user"]],
    ["vscode setup", ["--editor", "--vsix", "--if-installed"]],
    ["completion install", ["bash", "zsh", "fish", "powershell"]],
    ["completion uninstall", ["bash", "zsh", "fish", "powershell"]],
    ["completion print", ["bash", "zsh", "fish", "powershell"]],
    ["hub add", ["--id", "--path", "--ref"]],
    ["hub sync", ["--json"]],
    ["session prepare", ["--repo", "--sync", "--json"]],
    ["session context", ["--repo", "--json"]],
    ["session list", ["--json"]],
    ["session add", ["--runtime", "--id", "--cwd", "--origin", "--json"]],
    ["session remove", ["--json"]],
    ["session stop", ["--json"]],
    ["claude", ["--no-git", "--companion", "--yes"]],
    ["agy", ["--no-git", "--companion", "--yes"]],
  ])("mate %s documents %p", (path, options) => {
    for (const option of options) expect(help(path)).toContain(option);
  });

  test("a service command prints its own lines, and an unknown name has no help", () => {
    activate(acmePlugin);
    expect(help("acme")).toBe("mate acme serve\n  --socket <path>");
    expect(commandHelp(["foobbar"])).toBeUndefined();
  });
});

test("the help of all commands holds every page unchanged, service commands included", () => {
  activate(acmePlugin);
  const pages = allCommandUsage(PLAIN_STYLE).split("\n\n\n");
  expect(pages).toEqual([...COMMAND_CATALOG.map(({ path }) => help(path)), help("acme")]);
});

describe("the syntax in an error", () => {
  test("writes out the options of a command with one form", () => {
    expect(syntaxLines("triage")).toEqual([
      "mate triage [<target>] [--agent <claude|opencode>] [--no-launch]",
    ]);
    expect(syntaxLines("session add")[0]).toEndWith("--json [--origin <origin>]");
  });

  test("keeps the forms of a command with several", () => {
    expect(syntaxLines("working worktree")).toEqual([
      "mate working worktree <workset-id> [options]",
      "mate working worktree --change <change> [options]",
    ]);
  });

  test("aligns several commands under one label", () => {
    expect(usageHint("session remove", "session stop")).toBe(
      "Usage: mate session remove <id> --json\n       mate session stop <id> --json",
    );
  });
});

test("points mcp serve to mate-mcp", () => {
  expect(usage(PLAIN_STYLE)).toContain(
    "mate mcp                Moved to the mate-mcp command of @uniqbit/mate-mcp",
  );
  expect(help("mcp serve")).toContain("@uniqbit/mate-mcp");
});

test("suggests one close command, and none for a far or ambiguous word", () => {
  expect(suggestCommand("compnion")).toBe("companion");
  expect(suggestCommand("docter")).toBe("doctor");
  expect(suggestCommand("foobbar")).toBeUndefined();
  expect(suggestCommand("wrapp")).toBe("wrap");
  expect(suggestCommand("docotr")).toBe("doctor");
});

test("suggests a command for a short word only when one edit apart", () => {
  expect(suggestCommand("hubb")).toBe("hub");
  expect(suggestCommand("wrok")).toBeUndefined();
});

test("suggests a subcommand of the group only", () => {
  expect(suggestCommand("lnik", "companion")).toBe("companion link");
  expect(suggestCommand("lnk", "companion")).toBe("companion link");
  expect(suggestCommand("stup", "companion")).toBe("companion setup");
  expect(suggestCommand("doctor", "companion")).toBeUndefined();
  expect(unknownSubcommandHelp("pendng", "artifact")(PLAIN_STYLE)).toStartWith(
    "Did you mean `mate artifact pending`?\n\nCommands\n",
  );
});

describe("every way to ask for help finds the same commands", () => {
  beforeEach(() => activate(acmePlugin));

  test("each command the overview lists has a help page", () => {
    const listed = usage(PLAIN_STYLE)
      .split("\n")
      .filter((line) => line.startsWith("  mate "))
      .map((line) => line.trim().split(/ {2,}/)[0]!.split(" ").slice(1));
    const commands = listed.map((words) => words.filter((word) => !/[<[]/.test(word)));
    expect(commands).toContainEqual(["cap", "acme", "index"]);
    expect(commands).toContainEqual(["acme", "serve"]);
    for (const words of commands) expect([words, commandHelp(words)]).not.toContain(undefined);
  });

  test("a plugin and one of its commands have a page", () => {
    expect(help("cap acme")).toBe("Commands\n  mate cap acme index   Index acme.");
    expect(help("cap acme index")).toBe(help("cap acme"));
    expect(commandHelp(["cap", "acme", "foo"])).toBeUndefined();
  });

  test("words after a plugin or service command are its arguments", () => {
    expect(help("cap acme index 8080")).toBe(help("cap acme index"));
    expect(help("acme serve 8080")).toBe(help("acme serve"));
    expect(commandHelp(["acme", "foo"])).toBeUndefined();
  });

  test("an argument after a command keeps its page, and an unknown subcommand has none", () => {
    expect(help("artifact submit acme-login")).toBe(help("artifact submit"));
    expect(help("acme serve")).toContain("--socket <path>");
    expect(commandHelp(["artifact", "foo"])).toBeUndefined();
    expect(closestCommandHelp(["artifact", "foo"])?.(PLAIN_STYLE)).toBe(help("artifact"));
  });
});

test("the deprecated archive lists the options it takes from submit", () => {
  const page = help("artifact archive");
  expect(page).toContain("<change>...");
  expect(page).toContain("--json");
  expect(page).toContain("--branch <branch>");
  expect(page).not.toContain("--drop");
});

test("the setup help promises only what an option skips", () => {
  const page = help("companion setup");
  expect(page).toContain("Any option skips the configuration picker.");
  expect(page).not.toContain("all questions");
});
