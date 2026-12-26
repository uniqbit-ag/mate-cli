export const HEREDOC_MARKER = /^<<-?\s*(['"]?)([\w.-]+)\1/;

interface ScanState {
  spans: string[];
  /** Whether a reserved word would count at the next word. */
  commandStart: boolean;
}

function scanStart(): ScanState {
  return { spans: [], commandStart: true };
}

/**
 * Per offset, whether the shell runs it as command text: outside quotes,
 * comments and `$((…))`, or in a `$(…)` or backtick substitution, also one
 * inside double quotes.
 */
export function commandTextMask(text: string): boolean[] {
  return scanCommandText(text, scanStart(), "ambiguousIsCommand");
}

const NO_COMMAND_SPANS = new Set(["'", "$'", '"', "((", "$((", "$["]);

/**
 * `case` runs up to a pattern's `)`, `case)` from there to its `;;`. `=(` holds words, as an array
 * or a glob group does, and `<(` is a process substitution.
 */
const WORD_SPANS = new Set<string | undefined>([
  undefined,
  "(",
  "=(",
  "<(",
  "$(",
  "`",
  "case",
  "case)",
]);
const PAREN_SPANS = new Set<string | undefined>(["(", "=(", "<(", "$("]);

/** Reserved words after which the shell reads the next word as a reserved word again. */
const COMMAND_LEAD =
  /(?:then|do|done|else|elif|if|fi|while|until|always|coproc(?:[ \t]+\w+(?=[ \t]+(?:case\b|[({])))?|repeat[ \t]+\S+|time(?:[ \t]+-p)?(?:[ \t]+--)?|[!{}])(?=[\s;&|()]|$)/y;
/** Command starts that a compound command may follow without a separator. */
const COMPOUND_FOLLOWS =
  /^\s*(?:for\s+\w+|(?:for\s*)?\(\(.*\)\)|\[\[\s.*\s\]\]|function(?:\s+[^\s()]+)+)\s*$/s;
const COMPOUND_FOLLOWS_WITHIN = 1000;
const BRACKET_EXPRESSION = /\[[!^]?\]?[^\]\s'"`$\\]{0,200}\](?!\+?=)/y;
const CASE_CLAUSE_END = /;(?:;&?|[&|])/y;

type AmbiguousTextMode = "ambiguousIsCommand" | "ambiguousIsText";

/** Reads `text` from `state`, and leaves the state at its end there. */
function scanCommandText(text: string, state: ScanState, mode: AmbiguousTextMode): boolean[] {
  const ambiguousIsCommand = mode === "ambiguousIsCommand";
  const { spans } = state;
  const mask = Array.from({ length: text.length }, () => false);
  const closes = new Map<number, number>();
  let wordStart = startsWords(spans.at(-1));
  let commandStart = state.commandStart;
  let commandAt = 0;
  let leadEnd = 0;
  let quoted = { until: -1, depth: 0 };
  for (let i = 0; i < text.length; i++) {
    const span = spans.at(-1);
    const char = text[i]!;
    const open = arithmeticOpen(text, i, wordStart && span !== "case");
    let nextWordStart = startsWords(span) && /[ \t\n;&|()]/.test(char);
    let nextCommandStart = false;
    mask[i] =
      span === "${" ? ambiguousIsCommand : span === undefined || !NO_COMMAND_SPANS.has(span);
    if (wordStart) {
      commandStart ||=
        i - commandAt <= COMPOUND_FOLLOWS_WITHIN && COMPOUND_FOLLOWS.test(text.slice(commandAt, i));
      if ((commandStart || char === "}") && span !== "case") {
        leadEnd = matchEnd(COMMAND_LEAD, text, i) ?? leadEnd;
        if (i < leadEnd) commandAt = leadEnd;
      }
    }
    if (span === "'") {
      if (char === "'") spans.pop();
    } else if (span === "$'") {
      if (char === "\\") i++;
      else if (char === "'") spans.pop();
    } else if (char === "\\") {
      const isContinued = text[i + 1] === "\n";
      nextWordStart = isContinued && wordStart;
      nextCommandStart = isContinued && commandStart;
      i++;
    } else if (char === "$" && text[i + 1] === "$") {
      i++;
    } else if (char === "#" && wordStart) {
      mask[i] = false;
      i = commentEnd(text, i, span === "`") - 1;
      nextCommandStart = commandStart;
    } else if (
      wordStart &&
      commandStart &&
      span !== "case" &&
      /^case(?:[ \t]|\\\n)/.test(text.slice(i, i + 6))
    ) {
      spans.push("case");
      i += 3;
    } else if (wordStart && commandStart && isCaseSpan(span) && keywordAt(text, i, "esac")) {
      spans.pop();
      nextCommandStart = true;
      i += 3;
    } else if (wordStart && span === "case" && /^in(?:[\s(\\]|$)/.test(text.slice(i, i + 3))) {
      nextCommandStart = true;
      mask[++i] = true;
    } else if (char === "`") {
      if (span === "`") spans.pop();
      else {
        spans.push("`");
        nextWordStart = true;
        nextCommandStart = true;
      }
    } else if (char === "$" && text[i + 1] === "'" && span !== '"') {
      spans.push("$'");
      i++;
    } else if (char === "$" && text[i + 1] === "[") {
      spans.push("$[");
      i++;
    } else if (open !== undefined && (!ambiguousIsCommand || !opensSubshell(text, open, closes))) {
      spans.push("$((");
      i = open;
    } else if (char === "$" && text[i + 1] === "(") {
      spans.push("$(");
      nextWordStart = true;
      nextCommandStart = true;
      i++;
    } else if (char === "$" && text[i + 1] === "{" && (startsWords(span) || span === "${")) {
      spans.push("${");
      i++;
    } else if (span === '"') {
      if (char === '"') spans.pop();
    } else if (span === "((" || span === "$((" || span === "$[") {
      if (i <= quoted.until && spans.length === quoted.depth) continue;
      if (char === "'" || char === '"') {
        quoted = { until: arithmeticQuoteEnd(text, i, span, closes), depth: spans.length };
      } else if (span === "$[") {
        if (char === "[") spans.push("$[");
        else if (char === "]") spans.pop();
      } else if (char === "(") spans.push("((");
      else if (char === ")" && spans.pop() === "$((" && text[i + 1] === ")") i++;
    } else if (char === "'" || char === '"') {
      spans.push(char);
    } else if (span === "${") {
      if (char === "{") spans.push("${");
      else if (char === "}") spans.pop();
    } else if (char === "[" && span === "case" && matchEnd(BRACKET_EXPRESSION, text, i)) {
      const end = matchEnd(BRACKET_EXPRESSION, text, i)!;
      mask.fill(true, i, end);
      i = end - 1;
    } else if (char === "(") {
      if (span !== "case" || !commandStart) {
        const opened = parenSpan(text, i, span, commandStart);
        spans.push(opened);
        nextCommandStart = opened !== "=(";
      }
    } else if (char === ")" && PAREN_SPANS.has(span)) {
      nextWordStart = spans.pop() !== "$(";
      nextCommandStart = span === "(";
    } else if (char === ")" && span === "case") {
      spans.splice(-1, 1, "case)");
      nextCommandStart = true;
    } else if (span === "case)" && matchEnd(CASE_CLAUSE_END, text, i) !== undefined) {
      const end = matchEnd(CASE_CLAUSE_END, text, i)!;
      spans.splice(-1, 1, "case");
      mask.fill(true, i, end);
      nextCommandStart = true;
      i = end - 1;
    } else if (/\s/.test(char)) {
      nextCommandStart = commandStart || (char === "\n" && separatesCommands(span));
    } else if (/[;&|]/.test(char)) {
      nextCommandStart = separatesCommands(span) && !/[<>]/.test(text[i - 1] ?? "");
    } else {
      nextCommandStart = i < leadEnd;
    }
    if (nextCommandStart && !commandStart) commandAt = i + 1;
    wordStart = nextWordStart;
    commandStart = nextCommandStart;
  }
  state.commandStart = commandStart;
  return mask;
}

function startsWords(span: string | undefined): boolean {
  return WORD_SPANS.has(span);
}

function isCaseSpan(span: string | undefined): boolean {
  return span === "case" || span === "case)";
}

function separatesCommands(span: string | undefined): boolean {
  return span !== "case" && span !== "=(";
}

function parenSpan(
  text: string,
  i: number,
  outer: string | undefined,
  commandStart: boolean,
): string {
  const before = text[i - 1] ?? "";
  if (/[<>]/.test(before)) return "<(";
  if (commandStart && before === "!") return "(";
  if (before === "=" && /[\s;&|(]/.test(text[i - 2] ?? "\n")) return "<(";
  if (/[?*+@!~]/.test(before) && text[i + 1] === ")") return "(";
  return outer === "=(" || outer === "case" || /[=?*+@!~]/.test(before) ? "=(" : "(";
}

/** The end of `pattern`, a sticky one, at `i`. */
function matchEnd(pattern: RegExp, text: string, i: number): number | undefined {
  pattern.lastIndex = i;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

/**
 * Where the quote at `i` in arithmetic ends, or `i` when it may be a plain character: zsh runs
 * what follows `(( n = " ))`, so a closing quote behind the closing brackets is no evidence.
 */
function arithmeticQuoteEnd(
  text: string,
  i: number,
  span: string,
  closes: Map<number, number>,
): number {
  const end = text[i] === '"' ? doubleQuoteEnd(text, i, closes) : quoteEnd(text, i, false);
  if (end >= text.length) return i;
  const quoted = text.slice(i + 1, end);
  if (quoted.includes("\n")) return i;
  if (!(span === "$[" ? /\]/ : /\)\s*\)/).test(quoted)) return end;
  const close = text.indexOf(span === "$[" ? "]" : "))", end + 1);
  const closesBehind = close !== -1 && !text.slice(end, close).includes("\n");
  return closesBehind && !/[\s;&|<>]/.test(quoted) ? end : i;
}

function doubleQuoteEnd(text: string, start: number, closes: Map<number, number>): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') return i;
    else if (text[i] === "$" && text[i + 1] === "(") {
      if (!closes.has(i + 1)) matchParens(text, i + 1, closes);
      const close = closes.get(i + 1)!;
      if (close === -1) return text.length;
      i = close;
    }
  }
  return text.length;
}

function keywordAt(text: string, i: number, word: string): boolean {
  return text.startsWith(word, i) && /^[\s;&|()<>`]?$/.test(text[i + word.length] ?? "");
}

function arithmeticOpen(text: string, i: number, wordStart: boolean): number | undefined {
  const open = text[i] === "$" ? i + 2 : wordStart ? i + 1 : undefined;
  return open !== undefined && text[open - 1] === "(" && text[open] === "(" ? open : undefined;
}

function commentEnd(text: string, start: number, inBackticks: boolean): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\n") return i;
    if (!inBackticks) continue;
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
  }
  return text.length;
}

function opensSubshell(text: string, open: number, closes: Map<number, number>): boolean {
  if (!closes.has(open)) matchParens(text, open, closes);
  const close = closes.get(open)!;
  return close !== -1 && text[close + 1] !== ")";
}

function matchParens(text: string, open: number, closes: Map<number, number>): void {
  const opens: number[] = [];
  for (let i = open; i < text.length; i++) {
    const char = text[i];
    if (char === "\\") i++;
    else if (char === "'" || char === '"')
      i = quoteEnd(text, i, char === '"' || text[i - 1] === "$");
    else if (char === "(") opens.push(i);
    else if (char === ")") {
      closes.set(opens.pop()!, i);
      if (opens.length === 0) return;
    }
  }
  for (const unclosed of opens) closes.set(unclosed, -1);
}

function quoteEnd(text: string, start: number, escapes: boolean): number {
  for (let i = start + 1; i < text.length; i++) {
    if (escapes && text[i] === "\\") i++;
    else if (text[i] === text[start]) return i;
  }
  return text.length;
}

function heredocTerminators(line: string, state: ScanState): string[] {
  const terminators: string[] = [];
  const isCommand = scanCommandText(`${line}\n`, state, "ambiguousIsText");
  for (let i = 0; i < line.length; i++) {
    if (!isCommand[i] || line[i] !== "<" || line[i + 1] !== "<") continue;
    if (line[i + 2] === "<") {
      i += 2;
      continue;
    }
    const marker = HEREDOC_MARKER.exec(line.slice(i));
    if (marker) {
      terminators.push(marker[2]);
      i += marker[0].length - 1;
    } else {
      i++;
    }
  }
  return terminators;
}

/** A heredoc body and the line, in the stripped command, whose marker opened it. */
export interface HeredocBody {
  line: number;
  text: string;
}

function splitHeredocs(command: string): { kept: string[]; bodies: HeredocBody[] } {
  const kept: string[] = [];
  const bodies: HeredocBody[] = [];
  const pending: string[] = [];
  const state = scanStart();
  let body: string[] = [];
  for (const line of command.split("\n")) {
    if (pending.length > 0) {
      if (line.trim() === pending[0]) {
        pending.shift();
        bodies.push({ line: kept.length - 1, text: body.join("\n") });
        body = [];
      } else {
        body.push(line);
      }
      continue;
    }
    kept.push(line);
    pending.push(...heredocTerminators(line, state));
  }
  if (pending.length > 0) bodies.push({ line: kept.length - 1, text: body.join("\n") });
  return { kept, bodies };
}

/**
 * The command with every heredoc body and terminator line removed. Marker
 * lines stay: a redirect the command performs is spelled there, never in the
 * body it writes. A heuristic, not a parser, like the tokenizer it mirrors.
 */
export function stripHeredocBodies(command: string): string {
  return splitHeredocs(command).kept.join("\n");
}

/** Every heredoc body in the command, in order; an unterminated one runs to the end. */
export function heredocBodies(command: string): HeredocBody[] {
  return splitHeredocs(command).bodies;
}
