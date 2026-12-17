import {
  accentText,
  boldText,
  colorEnabled,
  dimText,
  redText,
  yellowText,
} from "../brand/terminal";
import { FRAMEWORK_NAME } from "../framework";

export interface OutputStyle {
  terminal: boolean;
  color: boolean;
}

export const PLAIN_STYLE: OutputStyle = { terminal: false, color: false };

/** The style of one stream: stdout and stderr can differ, so each output asks for its own. */
export function outputStyle(
  stream: { isTTY?: boolean },
  env: Record<string, string | undefined> = process.env,
): OutputStyle {
  const terminal = stream.isTTY === true;
  return { terminal, color: colorEnabled(terminal, env) };
}

const outStyle = () => outputStyle(process.stdout);
const errStyle = () => outputStyle(process.stderr);

function paint(text: string, style: OutputStyle, apply: (text: string) => string): string {
  return style.color && text !== "" ? apply(text) : text;
}

export function heading(text: string, style: OutputStyle = outStyle()): string {
  return paint(text, style, boldText);
}

export function success(message: string, style: OutputStyle = outStyle()): string {
  return `${paint("✓", style, accentText)} ${message}`;
}

export function problemMark(style: OutputStyle, text = "✗"): string {
  return paint(text, style, redText);
}

export function warningMark(style: OutputStyle, text = "⚠ warning"): string {
  return paint(text, style, yellowText);
}

const RUNNABLE = new RegExp(`(?<=\`)${FRAMEWORK_NAME} [^\`\\n]+(?=\`)`, "g");

/** `text` with its backticked mate commands in bold. */
export function boldCommands(text: string, style: OutputStyle = errStyle()): string {
  return text.replace(RUNNABLE, (command) => paint(command, style, boldText));
}

/** On a terminal, the error mark replaces the `mate: ` each line starts with; elsewhere the text stays. */
export function failure(message: string, style: OutputStyle = errStyle()): string {
  if (!style.terminal) return message;
  const prefix = `${FRAMEWORK_NAME}: `;
  const text = message
    .split("\n")
    .map((line) => (line.startsWith(prefix) ? line.slice(prefix.length) : line))
    .join("\n");
  return `${problemMark(style)} ${boldCommands(text, style)}`;
}

/** An error as every command prints it: marked on a terminal, after the product name elsewhere. */
export function commandError(message: string, style: OutputStyle = errStyle()): string {
  const prefix = `${FRAMEWORK_NAME}: `;
  return failure(message.startsWith(prefix) ? message : `${prefix}${message}`, style);
}

export function warning(message: string, style: OutputStyle = errStyle()): string {
  return style.terminal
    ? `${warningMark(style)}  ${boldCommands(message, style)}`
    : `${FRAMEWORK_NAME}: warning: ${message}`;
}

const width = (text: string): number => [...text].length;

const GAP = "  ";

/** Rows in aligned columns, measured before styling; the last filled cell is never padded. */
function columns(
  rows: readonly (readonly string[])[],
  paintCell: (cell: string, column: number) => string,
): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, column) => {
      widths[column] = Math.max(widths[column] ?? 0, width(cell));
    });
  }
  return rows.map((row) => {
    const last = row.findLastIndex((cell) => cell !== "");
    const cells = row
      .slice(0, last + 1)
      .map((cell, column) =>
        column === last
          ? paintCell(cell, column)
          : `${paintCell(cell, column)}${" ".repeat(widths[column]! - width(cell))}`,
      );
    return `${GAP}${cells.join(GAP)}`.trimEnd();
  });
}

export type Fact = readonly [label: string, value: string];

export function facts(rows: readonly Fact[], style: OutputStyle = outStyle()): string {
  return columns(rows, (cell, column) => (column === 0 ? paint(cell, style, dimText) : cell)).join(
    "\n",
  );
}

export function table(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  style: OutputStyle = outStyle(),
): string {
  const [header, ...body] = columns([headers, ...rows], (cell) => cell);
  return [`${GAP}${paint(header!.slice(GAP.length), style, dimText)}`, ...body].join("\n");
}

/** `name   text` lines, as help lists commands and options. */
export function descriptions(rows: readonly Fact[], style: OutputStyle = outStyle()): string {
  const nameWidth = Math.max(0, ...rows.map(([name]) => width(name)));
  return rows
    .map(([name, text]) =>
      text === ""
        ? `${GAP}${name}`
        : `${GAP}${name}${" ".repeat(nameWidth - width(name))}   ${paint(text, style, dimText)}`,
    )
    .join("\n");
}

/** Optional next commands after a success; an error names its fix in its own text instead. */
export function suggestions(rows: readonly Fact[], style: OutputStyle = outStyle()): string {
  const nameWidth = Math.max(0, ...rows.map(([name]) => width(name)));
  return rows
    .map(
      ([command, text]) =>
        `${GAP}${paint("→", style, accentText)} ${paint(command, style, boldText)}${" ".repeat(nameWidth - width(command))}   ${paint(text, style, dimText)}`,
    )
    .join("\n");
}
