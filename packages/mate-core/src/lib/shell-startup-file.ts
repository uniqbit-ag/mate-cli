import fs from "node:fs/promises";
import path from "node:path";

import { FRAMEWORK_NAME } from "../framework";
import { removeEmptiedFile, writeAtomicThroughLink } from "../runtime/write-atomic";

const START = `# ${FRAMEWORK_NAME} managed: completion start`;
const END = `# ${FRAMEWORK_NAME} managed: completion end`;

/** The file is left as it is, because an edit could damage it. */
export class StartupFileError extends Error {
  override name = "StartupFileError";
}

/** `lines` between the markers that name them as managed. */
export const managedBlock = (lines: readonly string[]): string[] => [START, ...lines, END];

interface StartupFile {
  /** Every line with its line ending. */
  lines: string[];
  /** The first block, markers included. */
  block?: { start: number; end: number };
}

/** The text of `file`, or null without one. Another encoding than UTF-8 would not survive an edit. */
export async function readUtf8File(file: string): Promise<string | null> {
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new StartupFileError(`${file} is not a UTF-8 file.`);
  }
}

const isLine = (line: string, marker: string): boolean =>
  line.replace(/^\uFEFF/, "").trimEnd() === marker;

function parse(file: string, text: string): StartupFile {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const start = lines.findIndex((line) => isLine(line, START));
  if (start < 0) return { lines };
  const length = lines
    .slice(start + 1)
    .findIndex((line) => isLine(line, START) || isLine(line, END));
  const end = start + 1 + length;
  if (length < 0 || !isLine(lines[end]!, END)) {
    throw new StartupFileError(`${file} holds "${START}" without its end line.`);
  }
  return { lines, block: { start, end: end + 1 } };
}

/** Whether `file` names the block, in UTF-8 or UTF-16 and also when its end is missing. */
export async function namesManagedBlock(file: string): Promise<boolean> {
  const bytes = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return Buffer.alloc(0);
    throw error;
  });
  return bytes.includes(START) || bytes.includes(Buffer.from(START, "utf16le"));
}

/**
 * Puts `lines` as the managed block into `file`. Resolves whether that changed the file.
 * The block has LF line endings in a CRLF file too: bash and zsh cannot parse it otherwise.
 */
export async function writeManagedBlock(file: string, lines: readonly string[]): Promise<boolean> {
  const text = (await readUtf8File(file)) ?? "";
  const parsed = parse(file, text);
  const block = managedBlock(lines)
    .map((line) => `${line}\n`)
    .join("");
  const { start, end } = parsed.block ?? { start: parsed.lines.length, end: parsed.lines.length };
  const before = parsed.lines.slice(0, start).join("");
  const separator = before === "" || before === "\uFEFF" || before.endsWith("\n") ? "" : "\n";
  const next = `${before}${separator}${block}${parsed.lines.slice(end).join("")}`;
  if (next === text) return false;
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeAtomicThroughLink(file, next);
  return true;
}

/** Takes every managed block out of `file`. Resolves whether there was one. */
export async function removeManagedBlock(file: string): Promise<boolean> {
  const text = await readUtf8File(file);
  if (text === null) return false;
  let rest = text;
  for (let parsed = parse(file, rest); parsed.block; parsed = parse(file, rest)) {
    const { start, end } = parsed.block;
    rest = [...parsed.lines.slice(0, start), ...parsed.lines.slice(end)].join("");
  }
  if (rest === text) return false;
  if (rest.trim() === "") await removeEmptiedFile(file);
  else await writeAtomicThroughLink(file, rest);
  return true;
}
