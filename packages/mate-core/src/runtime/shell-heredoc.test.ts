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
    ['echo $((echo "))" > notes/x.md) )', true],
    ["echo $((echo '))' > notes/x.md) )", true],
    ['echo "$(case a in a) cat > notes/x.md;; esac)"', true],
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

const NEXT_LINE = "\necho x > notes/x.md";

describe("commandTextMask on the line after", () => {
  test.each([
    'n="$(grep -c case f)"',
    "n=$(grep -c case f)",
    "n=`echo case`",
    "a=(case b)",
    "n=$(echo a \\\n case f)",
    "n=$(ls >& case f)",
    'n="$(case\\foo)"',
    "n=$(x=1 case f)",
    "n=$(for x in case b; do echo; done)",
  ])("reads case in %j as a plain word", (command) => {
    expect(commandTextMask(command + NEXT_LINE).at(-"> notes/x.md".length)).toBe(true);
  });

  test.each([
    "case a in a) echo b;; esac",
    "case a in (a) echo b;; b|c) echo d;; esac",
    "case a in\n  a) echo b ;;\n  *) echo c ;;\nesac",
    "case a in a) echo esac;; b) echo 'q';; esac",
    "case a in a) case b in b) echo;; esac;; esac",
    "case a in a) (echo) ;& b) echo ;;& c) echo;; esac",
    "case a in case) echo;; esac",
    "case a in esac",
    "case $(echo a) in @(a|b)) echo;; esac",
    "true && case a in a) echo;; esac",
    "! case a in a) echo;; esac",
    "{ case a in a) echo;; esac; }",
    "(case a in a) echo;; esac)",
    "f() case a in a) echo;; esac",
    "if case a in a) echo;; esac; then case b in b) echo;; esac; fi",
    "for x do case $x in a) echo;; esac; done",
    "case a in(a) echo b;; esac",
    "case a in [(]) echo b;; [!)]) echo c;; esac",
    "case a in [*)a[1]=2;; esac",
    "cat =(case a in a) echo b;; esac)",
    "case \\\n a in a) echo b;; esac",
    "case a in ((a|b)) echo b;; esac",
    "case a in a) { echo b } esac",
    "case a in a) echo b;; esac>f",
    "if !(case a in a) true;; esac); then echo; fi",
    "if { true } { case a in a) echo;; esac }",
    "coproc N { case a in a) echo;; esac; }",
    "coproc N case a in a) echo;; esac",
    "time -p -- case a in a) echo;; esac",
    "repeat 3 case a in a) echo;; esac",
    "{ echo; } always { case a in a) echo;; esac; }",
    "function f g { case a in a) echo;; esac; }",
    "while (( n < 2 )) do case a in a) echo;; esac; done",
  ])("closes the case statement in %j", (statement) => {
    for (const command of [
      statement,
      `n=$(${statement})`,
      `n="$(${statement})"`,
      `n="\`${statement}\`"`,
    ]) {
      expect(commandTextMask(command + NEXT_LINE).at(-"> notes/x.md".length)).toBe(true);
    }
  });

  test.each([
    '(( n = ")" ))',
    "(( n = ')' ))",
    'echo $(( ")" ))',
    'echo "$(( ")" ))"',
    '(( n = "(" ))',
    '(( n = "$(echo ")")" ))',
    'echo $[ "]" ]',
    '(( n = "))" ))',
    'echo $((a["$(echo "1")"]))"x"',
  ])("reads the bracket in %j as quoted", (command) => {
    expect(commandTextMask(command + NEXT_LINE).at(-"> notes/x.md".length)).toBe(true);
  });

  test.each(['(( n = " ))', "(( n = ' ))", 'echo $(( " ))', 'echo $(( "))"x"'])(
    "lets the unpaired quote in %j hide nothing",
    (command) => {
      const text = `${command}${NEXT_LINE}\necho "y"`;
      expect(commandTextMask(text)[text.indexOf("> notes")]).toBe(true);
    },
  );

  test("reads a substitution quoted in arithmetic as command text", () => {
    const command = '(( n = "$(cat > notes/x.md)" ))';
    expect(commandTextMask(command)[command.indexOf(">")]).toBe(true);
  });

  test.each(['echo "case a in a) b > notes/x.md"', "(( n = 2 > 1 ))", '(( n = ")" > 1 ))'])(
    "keeps the > in %j out of command text",
    (command) => {
      expect(commandTextMask(command)[command.indexOf(">")]).toBe(false);
    },
  );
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

  test.each([
    "x=${y:-a\n#b <<EOF\n} && echo hi > notes/x.md\nEOF",
    "x=${y:-{} <<EOF\n}; echo hi > notes/x.md\nEOF",
    'echo $(( $(echo 1 ")" | cut -c1) << 2 ))\necho hi > notes/x.md',
    "(( y = 1 << 2 ))\necho hi > notes/x.md",
    "for (( i = 1 << 2; i < 5; i++ )); do :; done\necho hi > notes/x.md",
    "echo $[1 << 2]\necho hi > notes/x.md",
    "x=$(case a in a)#<<EOF\n;; esac)\necho hi > notes/x.md\nEOF",
  ])("reads no heredoc marker in %j", (command) => {
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test.each(["echo `x`#<<EOF", "echo $((1))#<<EOF", "echo a\\ #<<EOF", ": $(true)#<<EOF"])(
    "reads the # in %j as part of a word, so << opens a heredoc",
    (marker) => {
      expect(stripHeredocBodies(`${marker}\ndon't\nEOF\nls`)).toBe(`${marker}\nls`);
    },
  );

  test("ignores a marker inside a double-quoted string that spans lines", () => {
    const command = 'echo "\n<<EOF"\ncat > a.md';
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test("ignores a shift in an arithmetic expansion inside double quotes", () => {
    const command = 'echo "$((1 << 2))"\necho x > a.md';
    expect(stripHeredocBodies(command)).toBe(command);
  });

  test.each(['n="$(grep -c case f)"', '(( n = ")" ))', "case a in\n  a)"])(
    "drops a body that follows %j",
    (before) => {
      expect(stripHeredocBodies(`${before}\ncat <<EOF\nsee > x.md\nEOF\nls`)).toBe(
        `${before}\ncat <<EOF\nls`,
      );
    },
  );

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
