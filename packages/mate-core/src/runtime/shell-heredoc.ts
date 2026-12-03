export const HEREDOC_MARKER = /^<<-?\s*(['"]?)([\w.-]+)\1/;

/**
 * Per offset, whether the shell runs it as command text: outside quotes,
 * comments and `$((…))`, or in a `$(…)` or backtick substitution, also one
 * inside double quotes. `spans` is the quote state at the start, updated in
 * place to the state at the end.
 */
export function commandTextMask(text: string, spans: string[] = []): boolean[] {
  return scanCommandText(text, spans, true);
}

const NO_COMMAND_SPANS = new Set(["'", "$'", '"', "((", "$((", "$["]);

// The heredoc scan passes false: a marker found by mistake hides the lines after it from every guard.
function scanCommandText(text: string, spans: string[], ambiguousIsCommand: boolean): boolean[] {
  const mask = Array.from({ length: text.length }, () => false);
  const closes = new Map<number, number>();
  let wordStart = startsWords(spans.at(-1));
  for (let i = 0; i < text.length; i++) {
    const span = spans.at(-1);
    const char = text[i]!;
    const open = arithmeticOpen(text, i, wordStart);
    let nextWordStart = startsWords(span) && /[ \t\n;&|()]/.test(char);
    mask[i] =
      span === "${" ? ambiguousIsCommand : span === undefined || !NO_COMMAND_SPANS.has(span);
    if (span === "'") {
      if (char === "'") spans.pop();
    } else if (span === "$'") {
      if (char === "\\") i++;
      else if (char === "'") spans.pop();
    } else if (char === "\\") {
      nextWordStart = text[i + 1] === "\n" && wordStart;
      i++;
    } else if (char === "$" && text[i + 1] === "$") {
      i++;
    } else if (char === "#" && wordStart) {
      mask[i] = false;
      i = commentEnd(text, i, span === "`") - 1;
    } else if (wordStart && keywordAt(text, i, "case")) {
      spans.push("case");
      i += 3;
    } else if (wordStart && span === "case" && keywordAt(text, i, "esac")) {
      spans.pop();
      i += 3;
    } else if (char === "`") {
      if (span === "`") spans.pop();
      else {
        spans.push("`");
        nextWordStart = true;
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
      i++;
    } else if (char === "$" && text[i + 1] === "{" && (startsWords(span) || span === "${")) {
      spans.push("${");
      i++;
    } else if (span === '"') {
      if (char === '"') spans.pop();
    } else if (span === "((" || span === "$((") {
      if (char === "(") spans.push("((");
      else if (char === ")" && spans.pop() === "$((" && text[i + 1] === ")") i++;
    } else if (span === "$[") {
      if (char === "[") spans.push("$[");
      else if (char === "]") spans.pop();
    } else if (char === "'" || char === '"') {
      spans.push(char);
    } else if (span === "(" || span === "$(" || span === "case") {
      if (char === "(") spans.push("(");
      else if (char === ")" && span !== "case") nextWordStart = spans.pop() === "(";
    } else if (span === "${") {
      if (char === "{") spans.push("${");
      else if (char === "}") spans.pop();
    }
    wordStart = nextWordStart;
  }
  return mask;
}

function startsWords(span: string | undefined): boolean {
  return span === undefined || span === "(" || span === "$(" || span === "`" || span === "case";
}

function keywordAt(text: string, i: number, word: string): boolean {
  return text.startsWith(word, i) && /^[\s;&|()]?$/.test(text[i + word.length] ?? "");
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

function heredocTerminators(line: string, spans: string[]): string[] {
  const terminators: string[] = [];
  const isCommand = scanCommandText(line, spans, false);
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

/** The command's own lines and each heredoc body, split in one pass. */
function splitHeredocs(command: string): { kept: string[]; bodies: HeredocBody[] } {
  const kept: string[] = [];
  const bodies: HeredocBody[] = [];
  const pending: string[] = [];
  const spans: string[] = [];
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
    pending.push(...heredocTerminators(line, spans));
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
