import {
  GraphFormatError,
  graphFile,
  isRecord,
  lineField,
  stringField,
  type GraphData,
  type GraphEdge,
  type GraphSymbol,
  type RelationGroup,
} from "./model";

const RELATIONS: ReadonlyMap<string, RelationGroup> = new Map([
  ["calls", "calls"],
  ["imports", "imports"],
  ["implements", "implements"],
]);

const handleOf = (id: string) => `scip:${id}`;

export function loadScip(document: unknown): GraphData {
  if (!isRecord(document) || !Array.isArray(document.nodes)) {
    throw new GraphFormatError("not a SCIP graph: no nodes list");
  }
  const symbols: GraphSymbol[] = [];
  for (const node of document.nodes) {
    if (!isRecord(node)) continue;
    const id = stringField(node, "id");
    const file = stringField(node, "source_file");
    if (!id || !file) continue;
    const kind = stringField(node, "symbol_kind");
    const line = lineField(node.line);
    const endLine = lineField(node.end_line);
    symbols.push({
      handle: handleOf(id),
      label: stringField(node, "label") ?? id,
      ...(kind ? { kind } : {}),
      file: graphFile(file),
      ...(line ? { line } : {}),
      ...(line && endLine && endLine >= line ? { endLine } : {}),
    });
  }

  const edges: GraphEdge[] = [];
  for (const edge of Array.isArray(document.edges) ? document.edges : []) {
    if (!isRecord(edge)) continue;
    const relation = RELATIONS.get(stringField(edge, "relation") ?? "");
    const from = stringField(edge, "source");
    const to = stringField(edge, "target");
    if (!relation || !from || !to) continue;
    edges.push({ from: handleOf(from), to: handleOf(to), relation });
  }

  const commit = stringField(document, "built_at_commit");
  return { kind: "scip", symbols, edges, ...(commit ? { commit } : {}) };
}
