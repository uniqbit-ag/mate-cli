import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { gitEnvironment, isSecretFile } from "@uniqbit/mate-core/mcp-host";
import { normalizeRelative, ToolRefusal, withinAreas } from "../guards";
import type { RepositoryScope } from "../repository-files";
import type { RepositorySource } from "../sources";
import {
  jsonResult,
  READ_ONLY,
  refuseWithheld,
  repositoryOf,
  repositoryScope,
  runTool,
  type ToolContext,
} from "../tool-context";
import { labelKey, type GraphIndex } from "./indexes";
import type { GraphKind, GraphSymbol } from "./model";
import { MAX_GRAPH_BYTES, type GraphLoad } from "./registry";
import { GRAPH_FILES, locateGraphStore, type GraphStore } from "./store";

/**
 * The graph tools: read-only lookups in a Working Repository's Published
 * Graph Store. A graph is read only for a repository the caller can see, and
 * every symbol and edge endpoint passes the same secret-file and `areas`
 * filter as the read tools. Answers hold locations and handles, never code,
 * and name the graph they came from and how fresh it is.
 */

const execFileAsync = promisify(execFile);

export const MAX_SYMBOLS = 50;
export const MAX_CALL_EDGES = 200;
export const MAX_DEPENDENCIES = 200;
export const MAX_COMMUNITIES = 100;
export const MAX_COMMUNITY_FILES = 20;

/** Graphs in the order symbol, call and dependency lookups try them. */
const SYMBOL_GRAPHS: readonly GraphKind[] = ["scip", "ast"];

type Freshness = "fresh" | "stale" | "unknown";

/** `fresh` when the graph's commit is the served `HEAD`, `stale` when not, `unknown` without either. */
export function freshnessOf(commit: string | undefined, head: string | null): Freshness {
  if (!commit || !head) return "unknown";
  return commit.trim().toLowerCase() === head.toLowerCase() ? "fresh" : "stale";
}

async function headOf(root: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "-q", "HEAD"], {
      cwd: root,
      env: gitEnvironment(),
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** True for a graph file the read tools would show: inside the areas and no secret file. */
function visibility(scope: RepositoryScope): (file: string) => boolean {
  return (file) => {
    let relative: string;
    try {
      relative = normalizeRelative(file);
    } catch {
      return false;
    }
    return (
      withinAreas(relative, scope.areas) &&
      !isSecretFile(relative, scope.policy, { windows: false })
    );
  };
}

function noGraphMessage(repository: string): string {
  return `No code graph exists for ${repository}. Use search_code and read_file to find code.`;
}

/** One repository's graphs for one tool call; each graph is loaded through the shared registry. */
interface RepositoryGraphs {
  source: RepositorySource;
  store: GraphStore | null;
  visible: (file: string) => boolean;
  load(kind: GraphKind): Promise<GraphLoad | undefined>;
  head(): Promise<string | null>;
}

async function graphsOf(context: ToolContext, repository: string): Promise<RepositoryGraphs> {
  const source = repositoryOf(context, repository);
  const owner = context.sources.policyOwner(source);
  refuseWithheld(`repository "${repository}"`, owner.forge);
  const scope = repositoryScope(context, source);
  const commit = scope.commit;
  const visible = visibility(scope);
  const store = await locateGraphStore(owner.root, source);
  let head: Promise<string | null> | undefined;
  return {
    source,
    store,
    visible,
    load: async (kind) => {
      const file = store?.files[kind];
      return file ? context.graphs.load(file) : undefined;
    },
    head: () => (head ??= commit !== undefined ? Promise.resolve(commit) : headOf(scope.root)),
  };
}

interface Picked {
  kind: GraphKind;
  index: GraphIndex;
  freshness: Freshness;
}

/** The first of `kinds` that loads, with its freshness; undefined when none does. */
async function pick(
  graphs: RepositoryGraphs,
  kinds: readonly GraphKind[],
): Promise<Picked | undefined> {
  for (const kind of kinds) {
    const loaded = await graphs.load(kind);
    if (loaded?.state !== "loaded") continue;
    return {
      kind,
      index: loaded.index,
      freshness: freshnessOf(loaded.index.commit, await graphs.head()),
    };
  }
  return undefined;
}

function noGraph(graphs: RepositoryGraphs, message?: string): CallToolResult {
  return jsonResult({
    repository: graphs.source.repository,
    graph: null,
    message: message ?? noGraphMessage(graphs.source.repository),
  });
}

function refOf(symbol: GraphSymbol) {
  return {
    handle: symbol.handle,
    label: symbol.label,
    ...(symbol.kind ? { kind: symbol.kind } : {}),
    file: symbol.file,
    ...(symbol.line ? { line: symbol.line } : {}),
    ...(symbol.endLine ? { endLine: symbol.endLine } : {}),
  };
}

function header(graphs: RepositoryGraphs, picked: Picked) {
  return {
    repository: graphs.source.repository,
    graph: picked.kind,
    freshness: picked.freshness,
  };
}

/** The graph a handle belongs to, from its prefix. */
function kindOfHandle(handle: string): GraphKind | undefined {
  if (handle.startsWith("scip:")) return "scip";
  if (handle.startsWith("ast:")) return "ast";
  return undefined;
}

const unknownHandle = (handle: string) =>
  new ToolRefusal(`unknown symbol handle "${handle}"; find_symbol returns handles`);

/** The visible symbol `handle` names; refused like an unknown handle otherwise. */
function symbolOf(picked: Picked, graphs: RepositoryGraphs, handle: string): GraphSymbol {
  const symbol = picked.index.symbol(handle);
  if (!symbol || !graphs.visible(symbol.file)) throw unknownHandle(handle);
  return symbol;
}

/**
 * Loads the graph a handle names; undefined when no graph loads at all. A
 * handle of a graph the store lacks, while another graph loads, is unknown.
 */
async function pickForHandle(
  graphs: RepositoryGraphs,
  handle: string,
): Promise<Picked | undefined> {
  const kind = kindOfHandle(handle);
  const picked = kind ? await pick(graphs, [kind]) : undefined;
  if (picked) return picked;
  if (await pick(graphs, SYMBOL_GRAPHS)) throw unknownHandle(handle);
  return undefined;
}

function findSymbols(picked: Picked, graphs: RepositoryGraphs, name: string, kind?: string) {
  const key = labelKey(name);
  const wanted = kind?.toLowerCase();
  const accept = (symbol: GraphSymbol) =>
    graphs.visible(symbol.file) && (wanted === undefined || symbol.kind?.toLowerCase() === wanted);
  const found: GraphSymbol[] = [];
  const seen = new Set<string>();
  const add = (symbol: GraphSymbol): boolean => {
    if (seen.has(symbol.handle) || !accept(symbol)) return true;
    seen.add(symbol.handle);
    found.push(symbol);
    return found.length <= MAX_SYMBOLS;
  };
  // Exact label matches first, then labels that contain the name.
  let open = picked.index.byLabel(name).every(add);
  if (open && key !== "") {
    const { symbols, labelKeys } = picked.index;
    for (const [index, symbol] of symbols.entries()) {
      if (labelKeys[index]!.includes(key) && !(open = add(symbol))) break;
    }
  }
  const cut = found.length > MAX_SYMBOLS;
  return { symbols: found.slice(0, MAX_SYMBOLS).map(refOf), cut };
}

/** Call edges around `start`, breadth first to `depth`, at most {@link MAX_CALL_EDGES}. */
function walkCalls(
  picked: Picked,
  graphs: RepositoryGraphs,
  start: GraphSymbol,
  direction: "callers" | "callees",
  depth: number,
) {
  const { index } = picked;
  const edges: Array<{ caller: GraphSymbol; callee: GraphSymbol; depth: number }> = [];
  const visited = new Set([start.handle]);
  let frontier = [start];
  let cut = false;
  for (let level = 1; level <= depth && frontier.length > 0 && !cut; level++) {
    const next: GraphSymbol[] = [];
    for (const symbol of frontier) {
      const neighbours =
        direction === "callers"
          ? index.incoming("calls", symbol.handle)
          : index.outgoing("calls", symbol.handle);
      for (const handle of neighbours) {
        const other = index.symbol(handle);
        if (!other || !graphs.visible(other.file)) continue;
        if (edges.length === MAX_CALL_EDGES) {
          cut = true;
          break;
        }
        edges.push(
          direction === "callers"
            ? { caller: other, callee: symbol, depth: level }
            : { caller: symbol, callee: other, depth: level },
        );
        if (!visited.has(handle)) {
          visited.add(handle);
          next.push(other);
        }
      }
      if (cut) break;
    }
    frontier = next;
  }
  return {
    edges: edges.map((edge) => ({
      caller: refOf(edge.caller),
      callee: refOf(edge.callee),
      depth: edge.depth,
    })),
    cut,
  };
}

function firstSorted(files: Set<string>, limit: number) {
  const sorted = [...files].toSorted();
  return { files: sorted.slice(0, limit), cut: sorted.length > limit };
}

function fileDependencies(picked: Picked, graphs: RepositoryGraphs, file: string) {
  const { index } = picked;
  const imports = new Set<string>();
  const importedBy = new Set<string>();
  const symbols = index.byFile(file);
  for (const symbol of symbols) {
    for (const handle of index.outgoing("imports", symbol.handle)) {
      const target = index.symbol(handle)?.file;
      if (target && target !== file && graphs.visible(target)) imports.add(target);
    }
    for (const handle of index.incoming("imports", symbol.handle)) {
      const importer = index.symbol(handle)?.file;
      if (importer && importer !== file && graphs.visible(importer)) importedBy.add(importer);
    }
  }
  const out = firstSorted(imports, MAX_DEPENDENCIES);
  const into = firstSorted(importedBy, MAX_DEPENDENCIES);
  return {
    path: file,
    inGraph: symbols.length > 0,
    imports: out.files,
    importedBy: into.files,
    cut: out.cut || into.cut,
  };
}

function moduleOverview(picked: Picked, graphs: RepositoryGraphs) {
  const communities = new Map<string, { name?: string; symbols: number; files: Set<string> }>();
  for (const symbol of picked.index.symbols) {
    if (!symbol.community || !graphs.visible(symbol.file)) continue;
    let entry = communities.get(symbol.community.id);
    if (!entry) {
      entry = {
        ...(symbol.community.name ? { name: symbol.community.name } : {}),
        symbols: 0,
        files: new Set(),
      };
      communities.set(symbol.community.id, entry);
    }
    entry.symbols++;
    entry.files.add(symbol.file);
  }
  const ordered = [...communities.entries()].toSorted(
    ([a, left], [b, right]) => right.symbols - left.symbols || a.localeCompare(b),
  );
  return {
    communities: ordered.slice(0, MAX_COMMUNITIES).map(([id, entry]) => {
      const files = firstSorted(entry.files, MAX_COMMUNITY_FILES);
      return {
        id,
        ...(entry.name ? { name: entry.name } : {}),
        symbols: entry.symbols,
        files: files.files,
        filesCut: files.cut,
      };
    }),
    cut: ordered.length > MAX_COMMUNITIES,
  };
}

async function statusOf(graphs: RepositoryGraphs) {
  const { source, store } = graphs;
  if (!store || (!store.files.scip && !store.files.ast)) {
    return {
      repository: source.repository,
      store: store?.display ?? null,
      graphs: [],
      ...(store && store.problems.length > 0 ? { problems: store.problems } : {}),
      message: noGraphMessage(source.repository),
    };
  }
  const head = await graphs.head();
  const entries = [];
  for (const kind of SYMBOL_GRAPHS) {
    const file = store.files[kind];
    if (!file) continue;
    const loaded = (await graphs.load(kind))!;
    const base = { graph: kind, file: file.display, size: file.size };
    if (loaded.state === "loaded") {
      const { index } = loaded;
      entries.push({
        ...base,
        state: "loaded",
        nodes: index.symbols.length,
        edges: index.edgeCount,
        commit: index.commit ?? null,
        freshness: freshnessOf(index.commit, head),
      });
    } else if (loaded.state === "too-large") {
      entries.push({
        ...base,
        state: "too large",
        problem: `larger than the ${MAX_GRAPH_BYTES / 1024 / 1024} MiB limit; not loaded`,
      });
    } else {
      entries.push({ ...base, state: "unparsable", problem: loaded.problem });
    }
  }
  const usable = entries.some((entry) => entry.state === "loaded");
  return {
    repository: source.repository,
    store: store.display,
    head,
    graphs: entries,
    ...(store.problems.length > 0 ? { problems: store.problems } : {}),
    ...(usable ? {} : { message: noGraphMessage(source.repository) }),
  };
}

const repositoryArg = z
  .string()
  .describe("The canonical org/repository, as list_sources returns it.");
const handleArg = z
  .string()
  .min(1)
  .describe("A symbol handle, as find_symbol returns it; pass it verbatim.");
const depthArg = z
  .number()
  .int()
  .min(1)
  .max(3)
  .optional()
  .describe("How many call levels to follow, 1 to 3; 1 by default.");

const FRESHNESS_NOTE =
  "Every answer names the graph it used (scip or ast) and its freshness (fresh, stale or unknown); confirm with read_file.";

export function registerGraphTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    "graph_status",
    {
      title: "Graph status",
      description: `Reports the code graphs a Working Repository's companion publishes for it (${GRAPH_FILES.scip}, ${GRAPH_FILES.ast}): node and edge counts, the commit each was built at, its freshness against the served checkout, its size and any problem. Without a graph, use search_code.`,
      inputSchema: { repository: repositoryArg },
      annotations: READ_ONLY,
    },
    ({ repository }) =>
      runTool(context, "graph_status", async () =>
        jsonResult(await statusOf(await graphsOf(context, repository))),
      ),
  );

  server.registerTool(
    "find_symbol",
    {
      title: "Find a symbol",
      description: `Finds symbols by name in a Working Repository's code graph, exact names first, then names that contain it; at most ${MAX_SYMBOLS}. kind filters by the SCIP symbol kind (function, type, term, module). Returns handles with file and line, never code. ${FRESHNESS_NOTE}`,
      inputSchema: {
        repository: repositoryArg,
        name: z.string().min(1).describe("The symbol name, case-insensitive."),
        kind: z.string().min(1).optional().describe("A symbol kind, such as function or type."),
      },
      annotations: READ_ONLY,
    },
    ({ repository, name, kind }) =>
      runTool(context, "find_symbol", async () => {
        const graphs = await graphsOf(context, repository);
        const picked = await pick(graphs, SYMBOL_GRAPHS);
        if (!picked) return noGraph(graphs);
        return jsonResult({
          ...header(graphs, picked),
          ...findSymbols(picked, graphs, name, kind),
        });
      }),
  );

  for (const direction of ["callers", "callees"] as const) {
    server.registerTool(
      direction,
      {
        title: direction === "callers" ? "Callers" : "Callees",
        description: `Returns the ${direction === "callers" ? "symbols that call" : "symbols called by"} a symbol, as caller and callee pairs with file and line, following up to depth levels; at most ${MAX_CALL_EDGES} edges. ${FRESHNESS_NOTE}`,
        inputSchema: { repository: repositoryArg, handle: handleArg, depth: depthArg },
        annotations: READ_ONLY,
      },
      ({ repository, handle, depth }) =>
        runTool(context, direction, async () => {
          const graphs = await graphsOf(context, repository);
          const picked = await pickForHandle(graphs, handle);
          if (!picked) return noGraph(graphs);
          const start = symbolOf(picked, graphs, handle);
          return jsonResult({
            ...header(graphs, picked),
            symbol: refOf(start),
            ...walkCalls(picked, graphs, start, direction, depth ?? 1),
          });
        }),
    );
  }

  server.registerTool(
    "implementations",
    {
      title: "Implementations",
      description: `Returns the symbols that implement a type or interface, with file and line; at most ${MAX_SYMBOLS}. Needs the SCIP graph. ${FRESHNESS_NOTE}`,
      inputSchema: { repository: repositoryArg, handle: handleArg },
      annotations: READ_ONLY,
    },
    ({ repository, handle }) =>
      runTool(context, "implementations", async () => {
        const graphs = await graphsOf(context, repository);
        const picked = await pick(graphs, ["scip"]);
        if (!picked) {
          return noGraph(
            graphs,
            graphs.store?.files.ast
              ? `implementations need the SCIP graph (${GRAPH_FILES.scip}), which ${graphs.source.repository} does not have. Use search_code to find implementations.`
              : undefined,
          );
        }
        if (kindOfHandle(handle) !== "scip") {
          throw new ToolRefusal(
            `unknown symbol handle "${handle}"; implementations take a scip: handle from find_symbol`,
          );
        }
        const target = symbolOf(picked, graphs, handle);
        const found = picked.index
          .incoming("implements", target.handle)
          .map((implementer) => picked.index.symbol(implementer)!)
          .filter((symbol) => graphs.visible(symbol.file));
        return jsonResult({
          ...header(graphs, picked),
          symbol: refOf(target),
          implementations: found.slice(0, MAX_SYMBOLS).map(refOf),
          cut: found.length > MAX_SYMBOLS,
        });
      }),
  );

  server.registerTool(
    "file_dependencies",
    {
      title: "File dependencies",
      description: `Returns the files a file imports and the files that import it, from the code graph; at most ${MAX_DEPENDENCIES} per direction. ${FRESHNESS_NOTE}`,
      inputSchema: {
        repository: repositoryArg,
        path: z.string().describe("The repository-relative file path."),
      },
      annotations: READ_ONLY,
    },
    ({ repository, path }) =>
      runTool(context, "file_dependencies", async () => {
        const graphs = await graphsOf(context, repository);
        const relative = normalizeRelative(path);
        if (!graphs.visible(relative)) {
          throw new ToolRefusal(
            `${relative}: refused, a secret file or outside the repository's areas`,
          );
        }
        const picked = await pick(graphs, SYMBOL_GRAPHS);
        if (!picked) return noGraph(graphs);
        return jsonResult({
          ...header(graphs, picked),
          ...fileDependencies(picked, graphs, relative),
        });
      }),
  );

  server.registerTool(
    "module_overview",
    {
      title: "Module overview",
      description: `Returns the modules (communities) of the AST code graph, largest first, each with its name, symbol count and files; at most ${MAX_COMMUNITIES} communities and ${MAX_COMMUNITY_FILES} files each. Needs the AST graph. ${FRESHNESS_NOTE}`,
      inputSchema: { repository: repositoryArg },
      annotations: READ_ONLY,
    },
    ({ repository }) =>
      runTool(context, "module_overview", async () => {
        const graphs = await graphsOf(context, repository);
        const picked = await pick(graphs, ["ast"]);
        if (!picked) {
          return noGraph(
            graphs,
            graphs.store?.files.scip
              ? `module_overview needs the AST graph (${GRAPH_FILES.ast}), which ${graphs.source.repository} does not have. Use list_files to browse.`
              : undefined,
          );
        }
        return jsonResult({ ...header(graphs, picked), ...moduleOverview(picked, graphs) });
      }),
  );
}
