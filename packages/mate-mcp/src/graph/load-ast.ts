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

/**
 * Reads `graphify-out/graph.json`, NetworkX node-link JSON: `nodes` with `id`,
 * `label`, `source_file`, `source_location` (`L<n>`), `community` and
 * `community_name`, `links` with `source`, `target` and `relation`, and the
 * top-level `built_at_commit`. Only `code` nodes with a source file are kept;
 * `concept`, `document`, `rationale` and unknown node types, hyperedges,
 * unknown relations and unknown fields are dropped.
 */

const RELATIONS: Readonly<Record<string, RelationGroup>> = {
  calls: "calls",
  indirect_call: "calls",
  imports: "imports",
  imports_from: "imports",
  re_exports: "imports",
};

const handleOf = (id: string) => `ast:${id}`;

/** `L12` or `L12-L20` (or `L12-20`) to a line range. */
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
  for (const node of document.nodes) {
    if (!isRecord(node) || node.file_type !== "code") continue;
    const id = stringField(node, "id");
    const file = stringField(node, "source_file");
    if (!id || !file) continue;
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
    const name = stringField(link, "relation") ?? "";
    const relation = RELATIONS[name];
    const source = stringField(link, "source");
    const target = stringField(link, "target");
    if (!relation || !source || !target) continue;
    // A `re_exports` link points from the exported symbol to the file that
    // re-exports it; that file is the importer.
    edges.push(
      name === "re_exports"
        ? { from: handleOf(target), to: handleOf(source), relation }
        : { from: handleOf(source), to: handleOf(target), relation },
    );
  }

  const commit = stringField(document, "built_at_commit");
  return { kind: "ast", symbols, edges, ...(commit ? { commit } : {}) };
}
