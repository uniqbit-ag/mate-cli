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
  ["indirect_call", "calls"],
  ["imports", "imports"],
  ["imports_from", "imports"],
  ["re_exports", "imports"],
]);

const handleOf = (id: string) => `ast:${id}`;

function locationOf(value: unknown): { line?: number; endLine?: number } {
  if (typeof value !== "string") return {};
  const match = /^L(\d+)(?:-L?(\d+))?$/.exec(value.trim());
  if (!match) return {};
  const line = lineField(Number(match[1]));
  const endLine = match[2] ? lineField(Number(match[2])) : undefined;
  return {
    ...(line ? { line } : {}),
    ...(line && endLine && endLine >= line ? { endLine } : {}),
  };
}

function communityOf(node: Record<string, unknown>): GraphSymbol["community"] | undefined {
  const raw = node.community;
  const id =
    typeof raw === "number" && Number.isFinite(raw)
      ? String(raw)
      : typeof raw === "string" && raw !== ""
        ? raw
        : undefined;
  const name = stringField(node, "community_name");
  if (id === undefined && name === undefined) return undefined;
  return { id: id ?? name!, ...(name ? { name } : {}) };
}

export function loadAst(document: unknown): GraphData {
  if (!isRecord(document) || !Array.isArray(document.nodes)) {
    throw new GraphFormatError("not a node-link graph: no nodes list");
  }
  const symbols: GraphSymbol[] = [];
  const fileOf = new Map<string, string>();
  for (const node of document.nodes) {
    if (!isRecord(node)) continue;
    const id = stringField(node, "id");
    const file = stringField(node, "source_file");
    if (!id || !file) continue;
    fileOf.set(id, file);
    if (node.file_type !== "code") continue;
    const community = communityOf(node);
    symbols.push({
      handle: handleOf(id),
      label: stringField(node, "label") ?? id,
      file: graphFile(file),
      ...locationOf(node.source_location),
      ...(community ? { community } : {}),
    });
  }

  const edges: GraphEdge[] = [];
  const links = Array.isArray(document.links) ? document.links : [];
  for (const link of links) {
    if (!isRecord(link)) continue;
    const relation = RELATIONS.get(stringField(link, "relation") ?? "");
    const source = stringField(link, "source");
    const target = stringField(link, "target");
    if (!relation || !source || !target) continue;
    // The node-link graph is undirected: the endpoint in the link's `source_file`
    // is the caller or importer, whichever of `source` and `target` it is.
    const written = stringField(link, "source_file");
    const reversed =
      written !== undefined && fileOf.get(target) === written && fileOf.get(source) !== written;
    edges.push(
      reversed
        ? { from: handleOf(target), to: handleOf(source), relation }
        : { from: handleOf(source), to: handleOf(target), relation },
    );
  }

  const commit = stringField(document, "built_at_commit");
  return { kind: "ast", symbols, edges, ...(commit ? { commit } : {}) };
}
