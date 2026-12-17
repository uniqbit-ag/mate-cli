import type { SecretPolicy } from "@uniqbit/mate-core/mcp-host";

import { findSecrets, linesOf, readConfinedText, ToolRefusal } from "./guards";

export const MAX_MATCHES = 200;
/** A longer matched line is shortened in the result, after it was scanned whole. */
const MAX_MATCH_TEXT = 1000;

export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

export interface SearchResult {
  matches: SearchMatch[];
  /** True when more than 200 matches were found and the rest left out. */
  cut: boolean;
}

export interface FileContent {
  path: string;
  content: string;
}

function shorten(match: SearchMatch): SearchMatch {
  return match.text.length > MAX_MATCH_TEXT
    ? { ...match, text: `${match.text.slice(0, MAX_MATCH_TEXT)}…` }
    : match;
}

/**
 * The lines of `files` that contain `query`, at most 200. A file in which the
 * scan finds a secret loses its matches without a word: a refusal would tell
 * the client that its query matched a secret, so a query could guess the
 * secret piece by piece. Stops reading `files` once the cap is passed.
 */
export async function searchContents(
  files: AsyncIterable<FileContent>,
  query: string,
): Promise<SearchResult> {
  if (query === "") throw new ToolRefusal("the query must not be empty");
  if (/[\r\n]/.test(query))
    throw new ToolRefusal("the query must be one line: matches never span lines");
  const matches: SearchMatch[] = [];
  for await (const { path, content } of files) {
    const found = linesOf(content).flatMap((text, index) =>
      text.includes(query) ? [{ path, line: index + 1, text }] : [],
    );
    if (found.length === 0 || (await findSecrets(path, content)).length > 0) continue;
    for (const match of found) {
      if (matches.length === MAX_MATCHES) return { matches, cut: true };
      matches.push(shorten(match));
    }
  }
  return { matches, cut: false };
}

async function* confinedContents(
  root: string,
  files: readonly string[],
  policy: SecretPolicy,
): AsyncGenerator<FileContent> {
  for (const file of files) {
    try {
      yield { path: file, content: (await readConfinedText(root, file, policy)).content };
    } catch (error) {
      if (!(error instanceof ToolRefusal)) throw error;
    }
  }
}

/** A literal, case-sensitive search of the given files under `root`; a file the guards refuse is skipped. */
export function searchConfinedFiles(
  root: string,
  files: readonly string[],
  query: string,
  policy: SecretPolicy,
): Promise<SearchResult> {
  return searchContents(confinedContents(root, files, policy), query);
}
