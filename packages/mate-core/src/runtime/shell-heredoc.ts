export const HEREDOC_MARKER = /^<<-?\s*(['"]?)([\w.-]+)\1/;

/**
 * Per offset, whether the shell runs it as command text: outside quotes,
 * comments and `$((…))`, or in a `$(…)` or backtick substitution, also one
 * inside double quotes. `spans` is the quote state at the start, updated in
 * place to the state at the end, so a caller can scan line by line.
 */
export function commandTextMask(text: string, spans: string[] = []): boolean[] {
  const mask = Array.from({ length: text.length }, () => false);
  for (let i = 0; i < text.length; i++) {
    const span = spans.at(-1);
    const char = text[i];
    mask[i] = span !== "'" && span !== "$'" && span !== '"' && span !== "((";
    if (span === "'") {
      if (char === "'") spans.pop();
    } else if (span === "$'") {
      if (char === "\\") i++;
      else if (char === "'") spans.pop();
    } else if (char === "\\") {
      i++;
    } else if (
      char === "#" &&
      (span === undefined || span === "(" || span === "`") &&
      (i === 0 || /[\s;&|()`]/.test(text[i - 1]!))
    ) {
      mask[i] = false;
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end - 1;
    } else if (char === "`") {
      if (span === "`") spans.pop();
      else spans.push("`");
    } else if (char === "$" && text[i + 1] === "'" && span !== '"') {
      spans.push("$'");
      i++;
    } else if (char === "$" && text[i + 1] === "(" && text[i + 2] === "(") {
      spans.push("((");
      i += 2;
    } else if (char === "$" && text[i + 1] === "(") {
      spans.push("(");
      i++;
    } else if (span === '"') {
      if (char === '"') spans.pop();
    } else if (span === "((") {
      if (char === "(") spans.push("((");
      else if (char === ")") {
        spans.pop();
        if (spans.at(-1) !== "((" && text[i + 1] === ")") i++;
      }
    } else if (char === "'" || char === '"') {
      spans.push(char);
    } else if (span === "(") {
      if (char === "(") spans.push("(");
      else if (char === ")") spans.pop();
    }
  }
  return mask;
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
