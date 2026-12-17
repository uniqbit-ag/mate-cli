import { describe, expect, test } from "bun:test";

import { COMMAND_CATALOG } from "./command-catalog";
import { checkOptions, OptionError, readOptions } from "./options";

function refusal(run: () => unknown): { message: string; hint: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof OptionError) return { message: error.message, hint: error.hint };
    throw error;
  }
  throw new Error("expected an OptionError");
}

describe("readOptions", () => {
  test("separates options, their values and the arguments", () => {
    const options = readOptions("artifact link", ["acme", "--branch", "acme/login", "-", "--json"]);
    expect(options.args).toEqual(["acme", "-"]);
    expect(options.value("--branch")).toBe("acme/login");
    expect(options.has("--branch")).toBe(true);
    expect(options.has("--json")).toBe(true);
    expect(options.has("--direct")).toBe(false);
    expect(options.value("--pr")).toBeUndefined();
  });

  test("reads every option with an inline value", () => {
    expect(readOptions("working link", ["--companion=/acme=b"]).value("--companion")).toBe(
      "/acme=b",
    );
    expect(readOptions("install", ["--yes=false"]).has("--yes")).toBe(false);
    expect(readOptions("install", ["--yes=true"]).has("--yes")).toBe(true);
    expect(refusal(() => readOptions("studio", ["--writable=no"])).message).toBe(
      '--writable takes no value; got "no".',
    );
  });

  test("keeps every value in order, and the last one counts as the value", () => {
    const options = readOptions("install", ["--with", "acme-a", "--with=acme-b"]);
    expect(options.values("--with")).toEqual(["acme-a", "acme-b"]);
    expect(options.value("--with")).toBe("acme-b");
    expect(options.values("--without")).toEqual([]);
  });

  test("refuses an option without its value", () => {
    for (const argv of [["--companion"], ["--companion", "--yes"], ["--companion="]]) {
      const { message, hint } = refusal(() => readOptions("companion link", argv));
      expect(message).toBe("--companion needs a value: --companion <path>");
      expect(hint).toStartWith("Usage: mate companion link");
    }
  });

  test("takes free text as it is, also empty or starting with two dashes", () => {
    const read = (text: string) =>
      readOptions("friction report", ["--expected", text]).value("--expected");
    expect(read("--json prints one document")).toBe("--json prints one document");
    expect(read("--json")).toBe("--json");
    expect(read("")).toBe("");
  });

  test("names an unknown option and the close one the command has", () => {
    expect(refusal(() => readOptions("update", ["--chek"]))).toEqual({
      message: "Unknown option: --chek",
      hint: "Did you mean `--check`?\nRun `mate update --help` for its options.",
    });
  });

  test("says what to run for an option another command has", () => {
    expect(refusal(() => readOptions("artifact publish", ["acme", "--fetch"])).hint).toContain(
      'mate artifact link "<change>" --refresh --fetch --json',
    );
    expect(refusal(() => readOptions("artifact archive", ["acme", "--drop"])).hint).toContain(
      "mate artifact submit --drop",
    );
  });

  test("refuses an argument for a command that takes none", () => {
    expect(refusal(() => readOptions("doctor", ["acme"])).message).toBe(
      "Unexpected argument: acme",
    );
  });

  test("refuses more arguments than the command takes", () => {
    for (const [path, ...argv] of [
      ["plugin install", "@acme/a", "@acme/b"],
      ["hub init", "acme", "@acme/b"],
      ["hub add", "acme", "@acme/b"],
      ["artifact take", "acme", "@acme/b"],
      ["session remove", "acme", "@acme/b"],
    ] as const) {
      const { message, hint } = refusal(() => readOptions(path, argv));
      expect(message).toBe("Unexpected argument: @acme/b");
      expect(hint).toStartWith(`Usage: mate ${path}`);
    }
  });

  test("takes any number of arguments where the help repeats one", () => {
    expect(readOptions("artifact submit", ["acme-a", "acme-b", "acme-c"]).args).toHaveLength(3);
    expect(readOptions("artifact archive", ["acme-a", "acme-b", "acme-c"]).args).toHaveLength(3);
    expect(readOptions("artifact publish", ["--specs", "a/spec.md", "b/spec.md"]).args).toEqual([
      "a/spec.md",
      "b/spec.md",
    ]);
  });

  test("takes an argument that starts with one dash only where the command allows it", () => {
    expect(readOptions("session remove", ["-abc", "--json"]).args).toEqual(["-abc"]);
    expect(refusal(() => readOptions("session remove", ["--abc"])).message).toBe(
      "Unknown option: --abc",
    );
    expect(refusal(() => readOptions("artifact take", ["-abc"])).message).toBe(
      "Unknown option: -abc",
    );
  });

  test("takes every word after -- as an argument, such as a change named -draft", () => {
    expect(readOptions("artifact take", ["--json", "--", "-draft"]).args).toEqual(["-draft"]);
    expect(readOptions("artifact take", ["--", "-draft"]).has("--json")).toBe(false);
    expect(refusal(() => readOptions("artifact take", ["--", "-a", "-b"])).message).toBe(
      "Unexpected argument: -b",
    );
  });

  test("gives the deprecated archive the options of submit", () => {
    expect(readOptions("artifact archive", ["acme", "--branch", "acme"]).value("--branch")).toBe(
      "acme",
    );
  });

  test("fails loudly when a command asks for an option its help does not list", () => {
    expect(() => readOptions("doctor", []).has("--acme")).toThrow("lists no option --acme");
  });
});

describe("checkOptions", () => {
  test("accepts every documented option", () => {
    for (const { path, options = [] } of COMMAND_CATALOG) {
      const argv = options.flatMap(([option]) => {
        const [name = "", value] = option.split(" ");
        return value && !value.startsWith("[") ? [name, "-acme"] : [name];
      });
      expect(() => checkOptions([...path.split(" "), ...argv])).not.toThrow();
    }
  });

  test("checks the longest command the words name", () => {
    expect(() => checkOptions(["working", "worktree", "acme", "--enter"])).not.toThrow();
    expect(() => checkOptions(["working", "worktree", "prune", "--enter"])).toThrow(OptionError);
  });

  test("leaves agents, capabilities and JSON contracts to themselves", () => {
    for (const words of [
      ["claude", "--acme"],
      ["cap", "openspec", "--acme"],
      ["cap", "acme", "--acme"],
      ["report", "--acme"],
      ["acme", "--acme"],
    ]) {
      expect(() => checkOptions(words)).not.toThrow();
    }
  });
});
