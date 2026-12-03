import { describe, expect, test } from "bun:test";

import { commandTextMask, heredocBodies, stripHeredocBodies } from "./shell-heredoc";

describe("commandTextMask", () => {
  test.each([
    ["echo $(date)#1 > notes/x.md", true],
    ["echo `id`#1 > notes/x.md", true],
    ["echo a\\ #b > notes/x.md", true],
    ["echo a \\ #b > notes/x.md", true],
    ["echo a\r#b > notes/x.md", true],
    ["echo $((1+2))#b > notes/x.md", true],
    ["echo $((1 + $((2)) ))#b > notes/x.md", true],
    ['echo "${x:-\'}" > notes/x.md', true],
    ["k=${l%% #*}; echo hi > notes/x.md", true],
    ["echo hi `# why` > notes/x.md", true],
    ['echo "$((cat > notes/x.md) </dev/null; true)"', true],
    ['echo "$$(" > notes/x.md', true],
    ["echo a # > notes/x.md", false],
    ["echo a \\\n# > notes/x.md", false],
    ["(echo a)#x > notes/x.md", false],
    ["echo $(echo a # c) > notes/x.md", false],
    ["echo hi `# > notes/x.md` ", false],
    ["echo hi `# a \\` > notes/x.md` ", false],
    ["echo $((2 > 1)) notes/x.md", false],
    ["echo $(( (2 > 1) + 1 )) notes/x.md", false],
  ])("reads the > in %j as command text: %p", (command, expected) => {
    expect(commandTextMask(command)[command.indexOf(">")]).toBe(expected);
  });
});

describe("stripHeredocBodies", () => {
  test("drops the body and terminator, keeping the marker line", () => {
    expect(stripHeredocBodies("cat <<'EOF' > note.md\nsee > x.md\nEOF\nls")).toBe(
      "cat <<'EOF' > note.md\nls",
    );
  });

  test("ends an indented <<- body at its tab-indented terminator", () => {
    expect(stripHeredocBodies("cat <<-END\n\tbody\n\tEND\necho done")).toBe(
      "cat <<-END\necho done",
    );
  });

  test("drops consecutive bodies of several markers on one line", () => {
    expect(stripHeredocBodies('cat <<A <<"B"\na\nA\nb\nB\nls')).toBe('cat <<A <<"B"\nls');
  });

  test("ignores a marker inside quotes and a here-string", () => {
    const command = "git commit -m 'see <<EOF'\ncat <<< word\necho x > a.md";
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("drops a body whose marker sits in a $(…) inside double quotes", () => {
    expect(stripHeredocBodies("bun -e \"$(cat <<'EOF'\nx > a.md\nEOF\n)\"")).toBe(
      "bun -e \"$(cat <<'EOF'\n)\"",
    );
  });

  test("ignores a marker inside a ${…} that spans lines", () => {
    const command = "x=${y:-a\n#b <<EOF\n} && echo hi > notes/x.md\nEOF";
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("reads a << shift as arithmetic when a quoted ) precedes it", () => {
    const command = 'echo $(( $(echo 1 ")" | cut -c1) << 2 ))\necho hi > notes/x.md';
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("reads a # after a case pattern in $(…) as a comment", () => {
    const command = "x=$(case a in a)#<<EOF\n;; esac)\necho hi > notes/x.md\nEOF";
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("ignores a marker inside a double-quoted string that spans lines", () => {
    const command = 'echo "\n<<EOF"\ncat > a.md';
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("ignores a shift in an arithmetic expansion inside double quotes", () => {
    const command = 'echo "$((1 << 2))"\necho x > a.md';
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("drops an unterminated body to the end", () => {
    expect(stripHeredocBodies("cat <<EOF\nbody > x.md")).toBe("cat <<EOF");
  });
});

describe("heredocBodies", () => {
  test("returns each body without its marker or terminator", () => {
    expect(heredocBodies('cat <<A <<"B"\na1\na2\nA\nb\nB\nls')).toEqual([
      { line: 0, text: "a1\na2" },
      { line: 0, text: "b" },
    ]);
  });

  test("returns an unterminated body to the end", () => {
    expect(heredocBodies("cat <<EOF\nbody")).toEqual([{ line: 0, text: "body" }]);
  });

  test("records the stripped-command line of each marker", () => {
    expect(heredocBodies("ls\ncat <<A\na\nA\ncat <<B\nb\nB").map((body) => body.line)).toEqual([
      1, 2,
    ]);
  });

  test("returns nothing for a marker inside quotes", () => {
    expect(heredocBodies("git commit -m 'see <<EOF'\nls")).toEqual([]);
  });
});
