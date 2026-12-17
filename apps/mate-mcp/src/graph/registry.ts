import fs from "node:fs/promises";

import { buildIndex, type GraphIndex } from "./indexes";
import { loadAst } from "./load-ast";
import { loadScip } from "./load-scip";
import type { GraphData, GraphKind } from "./model";
import type { GraphFile } from "./store";

/**
 * The graphs loaded in this process. A graph is parsed the first time a tool
 * needs it, once: concurrent calls share one parse, and a loaded or too-large
 * graph is kept until its file changes path, size or modification time, as
 * after a refresh, when the next call parses the new one and drops the old. An unparsable one is parsed
 * again on the next call, since the indexer may have been writing it. A file
 * over the size cap is never read. Indexes live in memory only; nothing is
 * written.
 */

/** Graph files above this size are not parsed. */
export const MAX_GRAPH_BYTES = 512 * 1024 * 1024;

export type GraphLoad =
  | { state: "loaded"; index: GraphIndex }
  | { state: "too-large" }
  | { state: "unparsable"; problem: string };

export interface GraphRegistryOptions {
  /** The size cap; {@link MAX_GRAPH_BYTES} by default. */
  maxBytes?: number;
  /** Reads a graph file's text; `fs.readFile` by default. */
  readFile?: (file: string) => Promise<string>;
}

const LOADERS: Readonly<Record<GraphKind, (document: unknown) => GraphData>> = {
  scip: loadScip,
  ast: loadAst,
};

export class GraphRegistry {
  private readonly loads = new Map<string, { version: string; load: Promise<GraphLoad> }>();
  private readonly maxBytes: number;
  private readonly readFile: (file: string) => Promise<string>;

  constructor(options: GraphRegistryOptions = {}) {
    this.maxBytes = options.maxBytes ?? MAX_GRAPH_BYTES;
    this.readFile = options.readFile ?? ((file) => fs.readFile(file, "utf8"));
  }

  /** The graph in `file`, parsed on the first call for it. */
  load(file: GraphFile): Promise<GraphLoad> {
    const { key } = file;
    const version = `${file.path}\0${file.size}\0${file.mtimeMs}`;
    const known = this.loads.get(key);
    if (known?.version === version) return known.load;
    const parsing = this.parse(file);
    const entry = { version, load: parsing };
    this.loads.set(key, entry);
    void parsing.then((outcome) => {
      if (outcome.state === "unparsable" && this.loads.get(key) === entry) {
        this.loads.delete(key);
      }
    });
    return parsing;
  }

  private async parse(file: GraphFile): Promise<GraphLoad> {
    if (file.size > this.maxBytes) return { state: "too-large" };
    let text: string;
    try {
      text = await this.readFile(file.path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { state: "unparsable", problem: `cannot be read${code ? ` (${code})` : ""}` };
    }
    // Checked again: the file may have grown since it was located.
    if (Buffer.byteLength(text) > this.maxBytes) return { state: "too-large" };
    let document: unknown;
    try {
      document = JSON.parse(text);
    } catch {
      return { state: "unparsable", problem: "not valid JSON" };
    }
    try {
      return { state: "loaded", index: buildIndex(LOADERS[file.kind](document)) };
    } catch (error) {
      return {
        state: "unparsable",
        problem: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
