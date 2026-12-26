import { describe, expect, test } from "bun:test";

import { COMMAND_CATALOG } from "../command-catalog";
import { completionEntries, placeholderValue } from "./model";

const entries = completionEntries();
const entryOf = (path: string) => entries.find((entry) => entry.path === path)!;
const names = (candidates: readonly { name: string }[]) => candidates.map(({ name }) => name);

describe("the value of a placeholder", () => {
  test.each<[string, ReturnType<typeof placeholderValue>]>([
    ["<code|cursor>", ["code", "cursor"]],
    ["[bash|zsh]", ["bash", "zsh"]],
    ["openspec", ["openspec"]],
    ["<path>", "path"],
    ["[path]", "path"],
    ["[<path>...]", "path"],
    ["<file|->", "path"],
    ["<branch>", "other"],
    ["<org/repo>", "other"],
    ["<type>[:<name>]", "other"],
    ["<package>[@version]", "other"],
    ["<command> [args...]", "other"],
  ])("%s", (placeholder, value) => {
    expect(placeholderValue(placeholder)).toEqual(value);
  });

  test("is known for every placeholder in the catalog", () => {
    const placeholders = COMMAND_CATALOG.flatMap(({ args = [], options = [] }) => [
      ...args.map(([name]) => name),
      ...options.flatMap(([name]) =>
        name.includes(" ") ? [name.slice(name.indexOf(" ") + 1)] : [],
      ),
    ]);
    const byKind = (kind: "path" | "other") =>
      [...new Set(placeholders)].filter((name) => placeholderValue(name) === kind).toSorted();
    expect(byKind("path")).toMatchInlineSnapshot(`
      [
        "<bundle>",
        "<dir>",
        "<file|->",
        "<path>",
        "<path>...",
        "[<path>...]",
        "[folder]",
        "[path]",
        "[source]",
      ]
    `);
    expect(byKind("other")).toMatchInlineSnapshot(`
      [
        "<KEY>",
        "<agent>",
        "<branch>",
        "<capability>",
        "<change>",
        "<change>...",
        "<command> [args...]",
        "<digest>",
        "<event-id>",
        "<host>",
        "<id>",
        "<kind>",
        "<minutes>",
        "<n>",
        "<name>",
        "<org/repo>",
        "<origin>",
        "<package>",
        "<port>",
        "<reason>",
        "<ref>",
        "<skill>",
        "<stage>",
        "<state>",
        "<target>",
        "<text>",
        "<type>[:<name>]",
        "<url>",
        "<value>",
        "<workset-id>",
      ]
    `);
  });
});

describe("what a command offers", () => {
  test("the top level has every top-level command and help", () => {
    const top = COMMAND_CATALOG.map(({ path }) => path).filter((path) => !path.includes(" "));
    expect(names(entryOf("").words)).toEqual([...top, "help"]);
  });

  test("a group has its subcommands", () => {
    expect(names(entryOf("companion").words)).toContain("link");
    expect(names(entryOf("companion").options)).toEqual(["--help"]);
  });

  test("a command with a subcommand of its own keeps both", () => {
    expect(names(entryOf("working worktree").words)).toEqual(["prune"]);
    expect(names(entryOf("working worktree").options)).toContain("--take-branch");
  });

  test("a command without arguments offers its options for an empty word", () => {
    expect(names(entryOf("update").words)).toEqual(["--check", "--yes", "--help"]);
  });

  test("a fixed argument offers its values, a path argument file names", () => {
    expect(names(entryOf("completion print").words)).toEqual(["bash", "zsh", "fish", "powershell"]);
    expect(entryOf("companion register").files).toBe(true);
    expect(entryOf("artifact submit").files).toBe(false);
  });

  test("an option the command refuses with a pointer is left out", () => {
    expect(names(entryOf("artifact publish").options)).not.toContain("--fetch");
    expect(names(entryOf("artifact archive").options)).not.toContain("--drop");
  });

  test("a command that takes the options of another one has them", () => {
    expect(names(entryOf("artifact archive").options)).toContain("--branch");
    expect(entryOf("artifact archive").values).toContainEqual({
      option: "--branch",
      value: "other",
    });
  });

  test("an option with an optional value takes no word", () => {
    expect(entryOf("artifact publish").values.map(({ option }) => option)).not.toContain("--specs");
  });

  test("the options of an agent launch count only after --", () => {
    expect(names(entryOf("claude").afterSeparator)).toContain("--no-git");
    expect(entryOf("claude").options).toEqual([]);
    expect(entryOf("update").afterSeparator).toEqual([]);
  });

  test("help takes the words of every command", () => {
    expect(names(entryOf("help").words)).toEqual(expect.arrayContaining(["all", "companion"]));
    expect(names(entryOf("help companion").words)).toContain("link");
  });
});
