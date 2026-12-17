import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import {
  listTrackedFiles,
  MAX_READ_LINES,
  readTrackedFile,
  searchTrackedFiles,
} from "./repository-files";
import {
  jsonResult,
  READ_ONLY,
  repositoryOf,
  repositoryScope,
  runTool,
  type ToolContext,
} from "./tool-context";

/**
 * The Working Repository tools. They see only Git-tracked files inside the
 * checkout and its areas, never a secret file, and scan content before it
 * leaves.
 */

const repositoryArg = z
  .string()
  .describe("The canonical org/repository, as list_sources returns it.");

export function registerRepositoryTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    "list_files",
    {
      title: "List files",
      description:
        "Lists the Git-tracked files of a Working Repository, optionally under one folder. Secret files and files outside the repository's areas are left out.",
      inputSchema: {
        repository: repositoryArg,
        path: z.string().optional().describe("A repository-relative folder to list."),
      },
      annotations: READ_ONLY,
    },
    ({ repository, path }) =>
      runTool(context, "list_files", async () => {
        const source = repositoryOf(context, repository);
        const listed = await listTrackedFiles(repositoryScope(context, source), path);
        return jsonResult({ repository: source.repository, ...listed });
      }),
  );

  server.registerTool(
    "read_file",
    {
      title: "Read a file",
      description: `Reads a Git-tracked file of a Working Repository, at most ${MAX_READ_LINES} lines per call. Give line and endLine to read a range; without endLine the read stops after ${MAX_READ_LINES} lines and marks the result as cut.`,
      inputSchema: {
        repository: repositoryArg,
        path: z.string().describe("The repository-relative file path."),
        line: z.number().int().min(1).optional().describe("First line, from 1."),
        endLine: z.number().int().min(1).optional().describe("Last line, inclusive."),
      },
      annotations: READ_ONLY,
    },
    ({ repository, path, line, endLine }) =>
      runTool(context, "read_file", async () => {
        const source = repositoryOf(context, repository);
        const slice = await readTrackedFile(repositoryScope(context, source), path, {
          ...(line !== undefined ? { line } : {}),
          ...(endLine !== undefined ? { endLine } : {}),
        });
        return jsonResult({ repository: source.repository, ...slice });
      }),
  );

  server.registerTool(
    "search_code",
    {
      title: "Search code",
      description:
        "Case-sensitive literal search (git grep) over the Git-tracked text files of a Working Repository. Returns at most 200 matches and marks the result as cut when there were more.",
      inputSchema: { repository: repositoryArg, query: z.string().min(1) },
      annotations: READ_ONLY,
    },
    ({ repository, query }) =>
      runTool(context, "search_code", async () => {
        const source = repositoryOf(context, repository);
        const result = await searchTrackedFiles(repositoryScope(context, source), query);
        return jsonResult({ repository: source.repository, ...result });
      }),
  );
}
