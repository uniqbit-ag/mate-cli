/**
 * The one shape both graph formats of a Published Graph Store are read into.
 * The formats belong to an indexer outside Mate, so the loaders map what they
 * know into this model and drop the rest.
 */

/** `scip`: `scip-out/graph.json`; `ast`: `graphify-out/graph.json`. */
export type GraphKind = "scip" | "ast";

/**
 * What an edge means for the tools. Relations outside these groups are not
 * kept: `calls` (and the AST's `indirect_call`), `imports` (with
 * `imports_from` and `re_exports`), and `implements` (SCIP only).
 */
export type RelationGroup = "calls" | "imports" | "implements";

export interface GraphSymbol {
  /** `scip:<moniker>` or `ast:<id>`; a client passes it back verbatim. */
  handle: string;
  /** The short name the indexer gave the symbol. */
  label: string;
  /** The SCIP `symbol_kind` (`function`, `type`, `term`, `module`, ...); absent in the AST graph. */
  kind?: string;
  /** Repository-relative, `/`-separated. */
  file: string;
  /** From 1, when the graph records it. */
  line?: number;
  endLine?: number;
  /** The AST graph's community, for `module_overview`. */
  community?: { id: string; name?: string };
}

/** A directed edge between two symbol handles. An `imports` edge points from the importer. */
export interface GraphEdge {
  from: string;
  to: string;
  relation: RelationGroup;
}

export interface GraphData {
  kind: GraphKind;
  symbols: GraphSymbol[];
  edges: GraphEdge[];
  /** The commit the graph was built at, when it records one. */
  commit?: string;
}

/** Thrown by a loader for input it cannot read as its format at all. */
export class GraphFormatError extends Error {}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** A whole number from 1, or undefined. */
export function lineField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** The repository-relative form of a graph's `source_file`: `/`-separated, no leading `./`. */
export function graphFile(value: string): string {
  return value.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
}
