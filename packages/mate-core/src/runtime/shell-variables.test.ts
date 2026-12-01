import { describe, expect, test } from "bun:test";

import { wordExpander } from "./shell-variables";

function expandLast(command: string) {
  const target = "$C/x.md";
  return wordExpander(`${command} > ${target}`)(target, command.length + 1);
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
    ["a target on the heredoc line", "C=/acme/a\ncat <<'EOF'", { text: "/acme/a/x.md" }],
  ])("%s", (_name, command, expected) => {
    expect(expandLast(command)).toEqual(expected);
  });

  test.each([
    [
      "an arithmetic assignment after the redirect",
      "C=/acme/a; echo > $C/x.md $((C=0))",
      "$C/x.md",
      { unresolved: "$C" },
    ],
    ["a zsh modifier", "C=/acme/a/b; echo > $C:h/x.md", "$C:h/x.md", { unresolved: "$C" }],
    ["a backslash double quotes keep", 'echo > "a\\b.md"', '"a\\b.md"', { text: "a\\b.md" }],
  ])("%s", (_name, command, target, expected) => {
    expect(wordExpander(command)(target, command.indexOf(">"))).toEqual(expected);
  });
});
