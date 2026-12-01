const ASSIGNMENT = /^([A-Za-z_]\w*)(\+?)=([\s\S]*)$/;
const REFERENCE = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/;
/** An expansion the command text cannot settle, as written: `$(…)`, `${…}`, `$1`, a backtick span. */
const DYNAMIC = /^(?:\$\([^)]*\)?|\$\{[^}]*\}?|\$\w*|`[^`]*`?)/;

export type Expansion =
  | { text: string; unresolved?: undefined }
  | { text?: undefined; unresolved: string };
type Lookup = (name: string) => string | null | undefined;

function expandWord(raw: string, lookup: Lookup): Expansion {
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
      if (!reference || typeof value !== "string") {
        return { unresolved: (reference ?? DYNAMIC.exec(rest))?.[0] ?? char };
      }
      text += value;
      i += reference[0].length - 1;
    } else {
      text += char;
    }
  }
  return { text };
}

interface Binding {
  name: string;
  /** Null when the shell, not the command text, decides the value. */
  value: string | null;
  from: number;
}

function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return text.length - 1;
}

/**
 * A statement made only of `NAME=value` words, after an optional `export`,
 * binds each name in order. A `NAME=` word in any other statement unbinds the
 * name: the shell scopes it to one command or runs it conditionally.
 */
function bindings(commandText: string): Binding[] {
  const found: Binding[] = [];
  const lookup: Lookup = (name) => found.findLast((binding) => binding.name === name)?.value;
  let words: string[] = [];
  let word = "";
  let quote: string | undefined;
  const endWord = () => {
    if (word) words.push(word);
    word = "";
  };
  const endStatement = (from: number) => {
    endWord();
    const assigned = words[0] === "export" ? words.slice(1) : words;
    const pure = assigned.length > 0 && assigned.every((entry) => ASSIGNMENT.test(entry));
    for (const entry of words) {
      const assignment = ASSIGNMENT.exec(entry);
      if (!assignment) continue;
      const [, name, append, raw] = assignment;
      const literal = pure && !append && !raw.startsWith("~");
      found.push({ name, value: (literal ? expandWord(raw, lookup).text : null) ?? null, from });
    }
    words = [];
  };
  for (let i = 0; i < commandText.length; i++) {
    const char = commandText[i];
    if (quote) {
      word += char;
      if (char === "\\" && quote === '"' && i + 1 < commandText.length) word += commandText[++i];
      else if (char === quote) quote = undefined;
    } else if (char === "'" || char === '"') {
      quote = char;
      word += char;
    } else if (char === "\\" && i + 1 < commandText.length) {
      word += char + commandText[++i];
    } else if (char === "$" && commandText[i + 1] === "(") {
      const close = closingParen(commandText, i + 1);
      word += commandText.slice(i, close + 1);
      i = close;
    } else if (char === "#" && !word) {
      const lineEnd = commandText.indexOf("\n", i);
      i = (lineEnd === -1 ? commandText.length : lineEnd) - 1;
    } else if (char === " " || char === "\t") {
      endWord();
    } else if (";&|\n()".includes(char)) {
      endStatement(i + 1);
    } else {
      word += char;
    }
  }
  endStatement(commandText.length);
  return found;
}

/**
 * Expands a raw shell word found at `offset` with the variables the command
 * text itself assigns before it; the environment is never read. A heuristic,
 * not a parser: a subshell, a pipeline and a background job bind like a plain
 * statement.
 */
export function wordExpander(commandText: string): (raw: string, offset: number) => Expansion {
  const found = bindings(commandText);
  return (raw, offset) =>
    expandWord(
      raw,
      (name) => found.findLast((binding) => binding.name === name && binding.from <= offset)?.value,
    );
}
