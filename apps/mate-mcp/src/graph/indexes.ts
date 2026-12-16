import type { GraphData, GraphKind, GraphSymbol, RelationGroup } from "./model";

/**
 * The lookups the graph tools need, built once per loaded graph: symbols by
 * handle, by lower-cased label and by file, and edges by endpoint per
 * relation group, in both directions. An edge whose endpoint is no symbol of
 * the graph (an external library, a dropped node) is not indexed.
 */

export interface GraphIndex {
  kind: GraphKind;
  commit?: string;
  /** Every symbol, in graph order. */
  symbols: readonly GraphSymbol[];
  /** `labelKey` of each of `symbols`, by position. */
  labelKeys: readonly string[];
  edgeCount: number;
  symbol(handle: string): GraphSymbol | undefined;
  /** Symbols whose normalized label equals `name` (see {@link labelKey}). */
  byLabel(name: string): readonly GraphSymbol[];
  byFile(file: string): readonly GraphSymbol[];
  /** Handles `handle` points to through `relation`. */
  outgoing(relation: RelationGroup, handle: string): readonly string[];
  /** Handles pointing to `handle` through `relation`. */
  incoming(relation: RelationGroup, handle: string): readonly string[];
}

/** A label as `find_symbol` compares it: lower case, without the AST's leading `.` and trailing `()`. */
export function labelKey(label: string): string {
  return label.trim().replace(/^\./, "").replace(/\(\)$/, "").toLowerCase();
}

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

type Adjacency = Map<RelationGroup, Map<string, string[]>>;

const NONE: readonly never[] = [];

export function buildIndex(data: GraphData): GraphIndex {
  const byHandle = new Map<string, GraphSymbol>();
  const byLabel = new Map<string, GraphSymbol[]>();
  const byFile = new Map<string, GraphSymbol[]>();
  for (const symbol of data.symbols) {
    if (byHandle.has(symbol.handle)) continue;
    byHandle.set(symbol.handle, symbol);
    push(byLabel, labelKey(symbol.label), symbol);
    push(byFile, symbol.file, symbol);
  }

  const out: Adjacency = new Map();
  const into: Adjacency = new Map();
  const seen = new Set<string>();
  let edgeCount = 0;
  for (const edge of data.edges) {
    if (edge.from === edge.to || !byHandle.has(edge.from) || !byHandle.has(edge.to)) continue;
    const key = `${edge.relation}\0${edge.from}\0${edge.to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edgeCount++;
    if (!out.has(edge.relation)) out.set(edge.relation, new Map());
    if (!into.has(edge.relation)) into.set(edge.relation, new Map());
    push(out.get(edge.relation)!, edge.from, edge.to);
    push(into.get(edge.relation)!, edge.to, edge.from);
  }

  const symbols = [...byHandle.values()];
  return {
    kind: data.kind,
    ...(data.commit ? { commit: data.commit } : {}),
    symbols,
    labelKeys: symbols.map((symbol) => labelKey(symbol.label)),
    edgeCount,
    symbol: (handle) => byHandle.get(handle),
    byLabel: (name) => byLabel.get(labelKey(name)) ?? NONE,
    byFile: (file) => byFile.get(file) ?? NONE,
    outgoing: (relation, handle) => out.get(relation)?.get(handle) ?? NONE,
    incoming: (relation, handle) => into.get(relation)?.get(handle) ?? NONE,
  };
}
