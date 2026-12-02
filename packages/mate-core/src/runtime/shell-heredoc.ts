export const HEREDOC_MARKER = /^<<-?\s*(['"]?)([\w.-]+)\1/;

/**
 * Per offset, whether the shell runs it as command text: outside quotes,
 * comments and `$((…))`, or in a `$(…)` or backtick substitution, also one
 * inside double quotes. A `#` starts a comment only at the start of a word;
 * in backticks the comment ends at the closing backtick. `$((` that closes
 * with a lone `)` is a substitution starting with a subshell. `spans` is the
 * quote state at the start, updated in place to the state at the end.
 */
export function commandTextMask(text: string, spans: string[] = []): boolean[] {
  const mask = Array.from({ length: text.length }, () => false);
  let wordStart = true;
  for (let i = 0; i < text.length; i++) {
    const span = spans.at(-1);
    const char = text[i]!;
    let nextWordStart = /[\s;&|()]/.test(char);
    mask[i] = span !== "'" && span !== "$'" && span !== '"' && span !== "((";
    if (span === "'") {
      if (char === "'") spans.pop();
    } else if (span === "$'") {
      if (char === "\\") i++;
      else if (char === "'") spans.pop();
    } else if (char === "\\") {
      // A line continuation joins the lines, so the word state carries over.
      nextWordStart = text[i + 1] === "\n" && wordStart;
      i++;
    } else if (
      char === "#" &&
      wordStart &&
      (span === undefined || span === "(" || span === "$(" || span === "`")
    ) {
      mask[i] = false;
      i = commentEnd(text, i, span === "`") - 1;
    } else if (char === "`") {
      if (span === "`") spans.pop();
      else {
        spans.push("`");
        nextWordStart = true;
      }
    } else if (char === "$" && text[i + 1] === "'" && span !== '"') {
      spans.push("$'");
      i++;
    } else if (char === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      if (opensSubshell(text, i + 2)) {
        spans.push("$(", "(");
        nextWordStart = true;
      } else {
        spans.push("((");
      }
      i += 2;
    } else if (char === "$" && text[i + 1] === "(") {
      spans.push("$(");
      nextWordStart = true;
      i++;
    } else if (
      char === "$" &&
      text[i + 1] === "{" &&
      (span === undefined || span === "(" || span === "$(" || span === "`" || span === "${")
    ) {
      spans.push("${");
      nextWordStart = false;
      i++;
    } else if (span === '"') {
      if (char === '"') spans.pop();
    } else if (span === "((") {
      nextWordStart = false;
      if (char === "(") spans.push("((");
      else if (char === ")") {
        spans.pop();
        if (spans.at(-1) !== "((" && text[i + 1] === ")") i++;
      }
    } else if (char === "'" || char === '"') {
      spans.push(char);
    } else if (span === "(" || span === "$(") {
      if (char === "(") spans.push("(");
      else if (char === ")") nextWordStart = spans.pop() === "(";
    } else if (span === "${") {
      if (char === "}") spans.pop();
    }
    wordStart = nextWordStart;
  }
  return mask;
}

/** The offset where a comment that starts at `start` ends: the newline, or in backticks the closing backtick. */
function commentEnd(text: string, start: number, inBackticks: boolean): number {
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === "\n") return i;
    if (!inBackticks) continue;
    if (text[i] === "\\") i++;
    else if (text[i] === "`") return i;
  }
  return text.length;
}

/**
 * Whether the `(` at `open`, right after `$(`, closes alone, making a command
 * substitution that starts with a subshell. Unclosed text stays arithmetic:
 * the per-line heredoc scan sees expansions that span lines.
 */
function opensSubshell(text: string, open: number): boolean {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text[i + 1] !== ")";
  }
  return false;
}

function heredocTerminators(line: string, spans: string[]): string[] {
  const terminators: string[] = [];
  const isCommand = commandTextMask(line, spans);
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
