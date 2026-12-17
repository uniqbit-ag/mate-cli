import { describe, expect, test } from "bun:test";

import {
  commandError,
  descriptions,
  facts,
  failure,
  heading,
  outputStyle,
  boldCommands,
  success,
  suggestions,
  table,
  warning,
} from "./output";

const COLOR = { terminal: true, color: true };
const NO_COLOR = { terminal: true, color: false };
const PIPE = { terminal: false, color: false };

const visible = (text: string) => Bun.stripANSI(text);

describe("outputStyle", () => {
  test("colours a terminal, unless NO_COLOR is set", () => {
    expect(outputStyle({ isTTY: true }, {})).toEqual(COLOR);
    expect(outputStyle({ isTTY: true }, { NO_COLOR: "1" })).toEqual(NO_COLOR);
    expect(outputStyle({ isTTY: true }, { NO_COLOR: "" })).toEqual(COLOR);
    expect(outputStyle({}, {})).toEqual(PIPE);
  });
});

describe("messages", () => {
  test("a command to run is bold, and only with colour", () => {
    const hint = "Run `mate help` or `npm install`.";
    expect(boldCommands(hint, COLOR)).toBe("Run `\u001b[1mmate help\u001b[22m` or `npm install`.");
    expect(boldCommands(hint, NO_COLOR)).toBe(hint);
    expect(boldCommands(hint, PIPE)).toBe(hint);
    for (const text of [failure(hint, COLOR), warning(hint, COLOR)]) {
      expect(text).toContain("\u001b[1mmate help\u001b[22m");
    }
    expect(suggestions([["mate claude", "start"]], COLOR)).toContain(
      "\u001b[1mmate claude\u001b[22m",
    );
  });

  test("a success keeps its mark everywhere", () => {
    expect(success("Linked", PIPE)).toBe("✓ Linked");
    expect(success("Linked", NO_COLOR)).toBe("✓ Linked");
    expect(visible(success("Linked", COLOR))).toBe("✓ Linked");
    expect(success("Linked", COLOR)).toEndWith(" Linked");
  });

  test("an error is marked on a terminal only, in place of the `mate: ` prefix", () => {
    const message = "mate: no companion.\nRun `mate companion link` first.";
    expect(failure(message, PIPE)).toBe(message);
    expect(failure(message, NO_COLOR)).toBe("✗ no companion.\nRun `mate companion link` first.");
    expect(failure("mate: boom\nmate: acme is elsewhere", NO_COLOR)).toBe(
      "✗ boom\nacme is elsewhere",
    );
    expect(failure("boom", NO_COLOR)).toBe("✗ boom");
    expect(failure("boom", COLOR)).toBe("\x1b[31m✗\x1b[39m boom");
  });

  test("an error of mate names the product outside a terminal", () => {
    expect(commandError("no companion.", PIPE)).toBe("mate: no companion.");
    expect(commandError("no companion.", NO_COLOR)).toBe("✗ no companion.");
  });

  test("a warning keeps the product name outside a terminal", () => {
    expect(warning("no upstream", PIPE)).toBe("mate: warning: no upstream");
    expect(warning("no upstream", NO_COLOR)).toBe("⚠ warning  no upstream");
    expect(warning("no upstream", COLOR)).toBe("\x1b[33m⚠ warning\x1b[39m  no upstream");
  });

  test("a heading is bold on a coloured terminal only", () => {
    expect(heading("Context", COLOR)).toBe("\x1b[1mContext\x1b[22m");
    expect(heading("Context", NO_COLOR)).toBe("Context");
  });
});

describe("columns", () => {
  const rows = [
    ["Companion", "/work/acme-companion"],
    ["Source", "local"],
  ] as const;

  test("facts align their values, whatever the colour", () => {
    const plain = "  Companion  /work/acme-companion\n  Source     local";
    expect(facts(rows, PIPE)).toBe(plain);
    expect(visible(facts(rows, COLOR))).toBe(plain);
    expect(facts(rows, COLOR)).toContain("\x1b[2mSource\x1b[22m");
  });

  test("a long value stays whole", () => {
    const value = `/work/${"acme/".repeat(60)}`;
    expect(facts([["Companion", value]], PIPE)).toBe(`  Companion  ${value}`);
  });

  test("a table has no frame and no line that ends in spaces", () => {
    const rendered = table(
      ["Tool", "Status", "Path"],
      [
        ["bun", "ok", "/usr/local/bin/bun"],
        ["context7", "missing", ""],
      ],
      PIPE,
    );
    expect(rendered.split("\n")).toEqual([
      "  Tool      Status   Path",
      "  bun       ok       /usr/local/bin/bun",
      "  context7  missing",
    ]);
    expect(visible(table(["Tool"], [["bun"]], COLOR))).toBe("  Tool\n  bun");
  });

  test("suggestions and descriptions align their texts", () => {
    const commands = [
      ["mate claude", "start a session"],
      ["mate companion open", "open the workspace"],
    ] as const;
    const suggested =
      "  → mate claude           start a session\n  → mate companion open   open the workspace";
    expect(suggestions(commands, PIPE)).toBe(suggested);
    expect(visible(suggestions(commands, COLOR))).toBe(suggested);
    expect(descriptions(commands, PIPE)).toBe(suggested.replaceAll("→ ", ""));
  });
});
