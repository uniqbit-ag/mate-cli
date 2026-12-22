const NAME = /^[A-Za-z_]\w*$/;
const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const REFERENCE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
const DYNAMIC = /^(?:\$\([^)]*\)?|\$\{[^}]*\}?|\$\w*|`[^`]*`?)/;
const SPLITS_OR_GLOBS = /[\s*?[]/;
const REWRITES_VALUE = /[{}*?[]/;
/** Shells expand `~` in an assigned value only at its start and after `:` or `=`; `RUNNER~1` stays as typed. */
const EXPANDS_TILDE_AFTER = /(?:^|[:=])$/;

const NON_ASSIGNING_COMMANDS = new Set([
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
    } else if (char === "\\" && i + 1 < raw.length && (!quote || '$`"\\\n'.includes(raw[i + 1]))) {
      text += raw[++i];
    } else if (char === '"') {
      quote = quote ? undefined : '"';
    } else if (char === "'" && !quote) {
      quote = "'";
    } else if (char === "$" || char === "`") {
      const rest = raw.slice(i);
      const reference = REFERENCE.exec(rest);
      const value = reference ? lookup(reference[1] ?? reference[2]) : undefined;
      const splits = !quote && !assignment;
      // zsh applies `:h`-style modifiers and `[…]` subscripts to an unbraced name.
      const modified =
        reference?.[2] !== undefined && /^[:[]/.test(rest.slice(reference[0].length));
      if (
        !reference ||
        typeof value !== "string" ||
        modified ||
        (splits && SPLITS_OR_GLOBS.test(value))
      ) {
        return { unresolved: (reference ?? DYNAMIC.exec(rest))?.[0] ?? char };
      }
      text += value;
      i += reference[0].length - 1;
    } else if (
      assignment &&
      !quote &&
      (REWRITES_VALUE.test(char) ||
        (char === "~" && EXPANDS_TILDE_AFTER.test(text)) ||
        (i === 0 && char === "="))
    ) {
      return { unresolved: char };
    } else {
      text += char;
    }
  }
  return { text };
}

type Binding = { at: number; name: string; value: string | null };
type ScanEvent = { at: number; name?: undefined } | Binding;

interface Word {
  raw: string;
  at: number;
}

interface Assignment extends Word {
  name: string;
  append: boolean;
  value: string;
}

function parseAssignment(word: Word): Assignment | null {
  const match = ASSIGNMENT.exec(word.raw);
  return match ? { ...word, name: match[1], append: match[2] === "+", value: match[3] } : null;
}

function lookupIn(events: ScanEvent[]): Lookup {
  return (name) =>
    events.some((event) => event.name === undefined)
      ? undefined
      : events.findLast((event): event is Binding => event.name === name)?.value;
}

function scan(text: string): ScanEvent[] {
  const events: ScanEvent[] = [];
  const poison = (at: number) => events.push({ at });
  const lookup = lookupIn(events);

  const bind = (assigned: Assignment[], at: number, exported: boolean) => {
    const own = new Set(assigned.map((assignment) => assignment.name));
    for (const { name, append, value: raw } of assigned) {
      // `export A=1 B=$A` expands `$A` before either is assigned.
      const outer = (ref: string) => (exported && own.has(ref) ? undefined : lookup(ref));
      const value = append ? undefined : expandWord(raw, outer, true).text;
      events.push({ at, name, value: value ?? null });
    }
  };

  const classify = (words: Word[], at: number, listed: boolean) => {
    const parsed = words.map(parseAssignment);
    const leading = parsed.indexOf(null);
    const split = leading === -1 ? words.length : leading;
    const rest = words.slice(split);
    const exported =
      split === 0 &&
      rest[0]?.raw === "export" &&
      rest.slice(1).every((word, k) => parsed[k + 1] !== null || NAME.test(word.raw));
    const assigned = (exported ? parsed.slice(1) : parsed.slice(0, split)).filter(
      (assignment): assignment is Assignment => assignment !== null,
    );
    for (const assignment of assigned) {
      if (assignment.name === "IFS") poison(assignment.at);
    }
    const assignsOnly = exported || rest.length === 0;
    if (assignsOnly && !listed) {
      bind(assigned, at, exported);
      return;
    }
    for (const { at: wordAt, name } of assigned) {
      events.push({ at: wordAt, name, value: null });
    }
    if (assignsOnly) return;
    const command = rest[0];
    const printsToVariable =
      command.raw === "printf" && rest.some((word) => word.raw.includes("-v"));
    if (!NON_ASSIGNING_COMMANDS.has(command.raw) || printsToVariable) poison(command.at);
  };

  let words: Word[] = [];
  let word = "";
  let wordAt = 0;
  let quote: string | undefined;
  let listed = false;
  let statementStart = -1;
  // Words expand before redirects, so a later expansion in the statement still reaches its target.
  const poisonStatement = () => events.push({ at: statementStart });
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
    statementStart = at;
    // `a &&` before a newline still joins the next statement to the list.
    if (words.length === 0) {
      listed ||= joinsNext;
      return;
    }
    classify(words, at, listed || joinsNext);
    words = [];
    listed = joinsNext;
  };
  const dollar = (i: number): number => {
    const next = text[i + 1];
    if (next === "(" || next === "'" || next === '"') poisonStatement();
    if (next !== "{") {
      add(i, "$");
      return i;
    }
    const close = text.indexOf("}", i);
    const end = close === -1 ? text.length - 1 : close;
    if (!NAME.test(text.slice(i + 2, end))) poisonStatement();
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
        if (char === "`") poisonStatement();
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
      if (char === "`") poisonStatement();
      else if ("(){}".includes(char)) poison(i);
      add(i, char);
    }
  }
  endCommand(text.length, false);
  const strippedBodies = strippedHeredocBodiesFrom(text);
  if (strippedBodies !== undefined) poison(strippedBodies);
  return events;
}

function strippedHeredocBodiesFrom(text: string): number | undefined {
  const heredoc = text.indexOf("<<");
  const heredocLineEnd = heredoc === -1 ? -1 : text.indexOf("\n", heredoc);
  return heredocLineEnd === -1 ? undefined : heredocLineEnd;
}

export function wordExpander(commandText: string): (raw: string, offset: number) => Expansion {
  const events = scan(commandText);
  return (raw, offset) => expandWord(raw, lookupIn(events.filter((event) => event.at < offset)));
}
