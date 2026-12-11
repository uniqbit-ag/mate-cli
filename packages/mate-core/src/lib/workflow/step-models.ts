import fs from "node:fs/promises";

import { record, text } from "../../runtime/json-fields";
import { isModelId } from "../delivery/record";

/** A user entry that is a prompt: not a tool result, not text the runtime added to the turn. */
function isPrompt(entry: Record<string, unknown>): boolean {
  if (entry.type !== "user" || entry.isMeta === true) return false;
  const content = record(entry.message).content;
  return !Array.isArray(content) || content.some((block) => record(block).type !== "tool_result");
}

/**
 * The distinct models of a Claude Code transcript's main conversation, in first-seen order: of
 * the entries at or after `since` (ISO 8601), else of those after the last user prompt. Reads
 * model identifiers only. Empty for a file that cannot be read.
 */
export async function transcriptModels(file: string, since?: string): Promise<string[]> {
  const content = await fs.readFile(file, "utf8").catch(() => "");
  const entries = content.split("\n").flatMap((line) => {
    try {
      const entry = record(JSON.parse(line));
      return entry.isSidechain === true ? [] : [entry];
    } catch {
      return [];
    }
  });
  const from = since === undefined ? Number.NaN : Date.parse(since);
  const scope = Number.isNaN(from)
    ? entries.slice(entries.findLastIndex(isPrompt) + 1)
    : entries.filter((entry) => Date.parse(text(entry.timestamp)) >= from);
  const models = scope
    .filter((entry) => entry.type === "assistant")
    .map((entry) => record(entry.message).model)
    .filter(isModelId);
  return [...new Set(models)];
}
