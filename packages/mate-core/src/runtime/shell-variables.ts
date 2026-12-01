const NAME = /^[A-Za-z_]\w*$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const REFERENCE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
/** An expansion the command text cannot settle, as written: `$(…)`, `${…}`, `$1`, a backtick span. */
const DYNAMIC = /^(?:\$\([^)]*\)?|\$\{[^}]*\}?|\$\w*|`[^`]*`?)/;
/** In an unquoted expansion's value, these make the shell split it into words or glob it. */
const SPLITS_OR_GLOBS = /[\s*?[]/;
/** Unquoted in an assignment value, these make the shell rewrite the value. */
const REWRITES_VALUE = /[~{}*?[]/;

/**
 * Commands that cannot assign a shell variable. The hook cannot see the
 * agent's shell profile, so it assumes none of these is redefined as an
 * alias or function that assigns one.
 */
const SAFE_COMMANDS = new Set([
  ":",
  "[",
  "cat",
  "chmod",
  "cp",
  "date",
  "echo",
  "false",
  "git",
  "grep",
  "head",
  "ln",
  "ls",
  "mkdir",
  "mv",
  "printf",
  "rm",
  "sed",
  "sleep",
  "sort",
  "tail",
  "tee",
  "test",
  "touch",
  "true",
  "wc",
]);

export type Expansion =
  | { text: string; unresolved?: undefined }
  | { text?: undefined; unresolved: string };
type Lookup = (name: string) => string | null | undefined;

function expandWord(raw: string, lookup: Lookup, assignment = false): Expansion {
  let text = "";
  let quote: string | undefined;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (quote === "'") {
      if (char === "'") quote = undefined;
      else text += char;
    } else if (char === "\\" && i + 1 < raw.length) {
      text += raw[++i];
    } else if (char === '"') {
      quote = quote ? undefined : '"';
    } else if (char === "'" && !quote) {
      quote = "'";
    } else if (char === "$" || char === "`") {
      const rest = raw.slice(i);
      const reference = REFERENCE.exec(rest);
      const value = reference ? lookup(reference[1] ?? reference[2]) : undefined;
      const splits = !quote && !assignment && typeof value === "string";
      if (!reference || typeof value !== "string" || (splits && SPLITS_OR_GLOBS.test(value))) {
        return { unresolved: (reference ?? DYNAMIC.exec(rest))?.[0] ?? char };
      }
      text += value;
      i += reference[0].length - 1;
    } else if (assignment && !quote && (REWRITES_VALUE.test(char) || (i === 0 && char === "="))) {
      return { unresolved: char };
    } else {
      text += char;
    }
  }
  return { text };
}

/** A null value unbinds the name; an event with no name unbinds every name. */
type ScanEvent = { at: number; name?: string; value?: string | null };

interface Word {
  raw: string;
  at: number;
}

/**
 * Binds only what a straight-line script surely runs in the current shell: a
 * statement made only of `[export] NAME=value` words, alone between `;` or
 * newlines. An assignment in an `&&`, `||` or `|` list, or before a command,
 * unbinds its name. Anything else that could assign a variable unbinds every
 * name from there on: a subshell, group, compound command or keyword, a
 * background job, a command or arithmetic substitution, a backtick, `${…}`
 * other than a plain reference, an expanding heredoc, an `IFS` assignment, and
 * every command outside {@link SAFE_COMMANDS}.
 */
function scan(text: string): ScanEvent[] {
  const events: ScanEvent[] = [];
  const poison = (at: number) => events.push({ at });
  const lookup: Lookup = (name) =>
    events.some((event) => event.name === undefined)
      ? undefined
      : events.findLast((event) => event.name === name)?.value;

  const bind = (assignments: Word[], at: number, exported: boolean) => {
    const own = new Set(assignments.map((word) => ASSIGNMENT.exec(word.raw)?.[1]));
    for (const word of assignments) {
      const [, name, append, raw] = ASSIGNMENT.exec(word.raw) ?? [];
      // `export A=1 B=$A` expands `$A` before either is assigned.
      const outer = (ref: string) => (exported && own.has(ref) ? undefined : lookup(ref));
      const value = append ? undefined : expandWord(raw, outer, true).text;
      events.push({ at, name, value: value ?? null });
    }
  };

  const classify = (words: Word[], at: number, listed: boolean) => {
    const leading = words.findIndex((word) => !ASSIGNMENT.test(word.raw));
    const assignments = leading === -1 ? words : words.slice(0, leading);
    const rest = leading === -1 ? [] : words.slice(leading);
    const exported =
      assignments.length === 0 &&
      rest[0]?.raw === "export" &&
      rest.slice(1).every((word) => ASSIGNMENT.test(word.raw) || NAME.test(word.raw));
    const assigned = exported
      ? rest.slice(1).filter((word) => ASSIGNMENT.test(word.raw))
      : assignments;
    for (const word of assigned) {
      if (ASSIGNMENT.exec(word.raw)?.[1] === "IFS") poison(word.at);
    }
    const assignsOnly = exported || rest.length === 0;
    if (assignsOnly && !listed) {
      bind(assigned, at, exported);
      return;
    }
    for (const word of assigned) {
      events.push({ at: word.at, name: ASSIGNMENT.exec(word.raw)?.[1], value: null });
    }
    if (assignsOnly) return;
    const command = rest[0];
    const printsToVariable =
      command.raw === "printf" && rest.some((word) => word.raw.includes("-v"));
    if (!SAFE_COMMANDS.has(command.raw) || printsToVariable) poison(command.at);
  };

  let words: Word[] = [];
  let word = "";
  let wordAt = 0;
  let quote: string | undefined;
  let listed = false;
  const add = (at: number, chars: string) => {
    if (!word) wordAt = at;
    word += chars;
  };
  const endWord = () => {
    if (word) words.push({ raw: word, at: wordAt });
    word = "";
  };
  const endCommand = (at: number, joinsNext: boolean) => {
    endWord();
    if (words.length > 0) classify(words, at, listed || joinsNext);
    words = [];
    listed = joinsNext;
  };
  const dollar = (i: number): number => {
    const next = text[i + 1];
    if (next === "(" || next === "'" || next === '"') poison(i);
    if (next !== "{") {
      add(i, "$");
      return i;
    }
    const close = text.indexOf("}", i);
    const end = close === -1 ? text.length - 1 : close;
    if (!NAME.test(text.slice(i + 2, end))) poison(i);
    add(i, text.slice(i, end + 1));
    return end;
  };

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    const next = text[i + 1];
    if (quote === "'") {
      add(i, char);
      if (char === "'") quote = undefined;
    } else if (quote === '"') {
      if (char === "\\" && next !== undefined) add(i, char + text[++i]);
      else if (char === "$") i = dollar(i);
      else {
        if (char === "`") poison(i);
        if (char === '"') quote = undefined;
        add(i, char);
      }
    } else if (char === "\\" && next === "\n") {
      i++;
    } else if (char === "\\" && next !== undefined) {
      add(i, char + text[++i]);
    } else if (char === "'" || char === '"') {
      quote = char;
      add(i, char);
    } else if (char === "$") {
      i = dollar(i);
    } else if (char === "#" && !word) {
      const lineEnd = text.indexOf("\n", i);
      i = (lineEnd === -1 ? text.length : lineEnd) - 1;
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (char === ";" || char === "\n") {
      if (char === ";" && next === ";") poison(i);
      endCommand(i, false);
    } else if (char === "&" && next === "&") {
      endCommand(i++, true);
    } else if (char === "|" && text[i - 1] !== ">") {
      endCommand(i, true);
      if (next === "|" || next === "&") i++;
    } else if (char === "&" && text[i - 1] !== ">" && text[i - 1] !== "<" && next !== ">") {
      poison(i);
      endCommand(i, false);
    } else if (char === "<" && next === "<") {
      const herestring = text[i + 2] === "<";
      if (!herestring && !/^<<-?[ \t]*['"\\]/.test(text.slice(i))) poison(i);
      add(i, herestring ? "<<<" : "<<");
      i += herestring ? 2 : 1;
    } else {
      if ("`(){}".includes(char)) poison(i);
      add(i, char);
    }
  }
  endCommand(text.length, false);
  return events;
}

/**
 * Expands a raw shell word found at `offset` with the variables the command
 * text itself assigns before it; the environment is never read. Whatever the
 * scan cannot prove leaves a name unresolved, so the caller keeps the verdict
 * of the text as written.
 */
export function wordExpander(commandText: string): (raw: string, offset: number) => Expansion {
  const events = scan(commandText);
  return (raw, offset) => {
    const before = events.filter((event) => event.at < offset);
    const poisoned = before.some((event) => event.name === undefined);
    return expandWord(raw, (name) =>
      poisoned ? undefined : before.findLast((event) => event.name === name)?.value,
    );
  };
}
