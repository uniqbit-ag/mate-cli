import { describe, expect, test } from "bun:test";

import { wordExpander } from "./shell-variables";

/** The expansion of `$C/x.md` where it is written, last in the command. */
function expandLast(command: string) {
  const target = "$C/x.md";
  return wordExpander(`${command} > ${target}`)(target, command.length + 3);
}

describe("wordExpander", () => {
  test.each([
    ["a command substitution", "C=$(pwd); echo", { unresolved: "$C" }],
    ["an assignment inside a command substitution", "D=$(C=/acme/a); echo", { unresolved: "$C" }],
    ["the last literal assignment", "C=/acme/a; C=/acme/b; echo", { text: "/acme/b/x.md" }],
    [
      "an assignment after a keyword",
      "C=/acme/a; if true; then C=/acme/b; fi; echo",
      {
        unresolved: "$C",
      },
    ],
    ["an assignment with a trailing comment", "C=/acme/a # note\necho", { text: "/acme/a/x.md" }],
  ])("%s", (_name, command, expected) => {
    expect(expandLast(command)).toEqual(expected);
  });
});
