import fs from "node:fs/promises";
import path from "node:path";

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { findScopedMapPath, renderResolvedContext, resolveContext } from "./context";
import {
  confine,
  MAX_ANSWER_BYTES,
  readConfined,
  refuseSecretContent,
  refuseSecretPath,
  secretPolicyOf,
  ToolRefusal,
} from "./guards";
import { searchConfinedFiles } from "./search";
import {
  companionOf,
  forgeStatus,
  jsonResult,
  READ_ONLY,
  runTool,
  textResult,
  type ToolContext,
} from "./tool-context";

/**
 * The companion tools. Their reads are limited to `CONTEXT-MAP.md`,
 * `repos/<repository>/CONTEXT-MAP.md`, `openspec/specs/**` and
 * `openspec/changes/**` without the archive; files a map links are read only
 * through `resolve_context`.
 */

const SPECS = "openspec/specs";
const CHANGES = "openspec/changes";
const ARCHIVE = "archive";
/** One folder name: a capability or change, never a path. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const companionArg = z.string().describe("The companion id, as list_sources returns it.");
const repositoryArg = z.string().describe("The canonical org/repository.");

/** The real, non-symlinked sub-folders of `folder`, by name; none when it is missing. */
async function folders(folder: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(folder, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    return [];
  }
}

/** Every Markdown file under `folder`, companion-relative, in name order. */
async function markdownUnder(root: string, folder: string): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(path.join(root, folder), { withFileTypes: true, recursive: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
    .map((entry) =>
      path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join("/"),
    )
    .toSorted();
}

/** True when `name` resolves to the archive folder, whatever case or spelling the file system folds onto it. */
async function isArchive(root: string, name: string): Promise<boolean> {
  if (name.toLowerCase() === ARCHIVE) return true;
  const [named, archive] = await Promise.all(
    [name, ARCHIVE].map((folder) => fs.stat(path.join(root, CHANGES, folder)).catch(() => null)),
  );
  return !!named && !!archive && named.dev === archive.dev && named.ino === archive.ino;
}

function checkName(kind: string, name: string): string {
  if (!NAME.test(name)) throw new ToolRefusal(`unknown ${kind} "${name}"`);
  return name;
}

/**
 * Refuses `<parent>/<name>` unless it is a real folder at that very path: a
 * symlinked folder, or one under a symlinked parent, could lead outside
 * `parent`, into the archive or anywhere else in the companion.
 */
async function checkFolder(root: string, parent: string, name: string, refusal: string) {
  const expected = path.join(await fs.realpath(root), parent, name);
  const stat = await fs.lstat(expected).catch(() => null);
  const real = stat?.isDirectory() ? await fs.realpath(expected).catch(() => null) : null;
  if (real !== expected) throw new ToolRefusal(refusal);
}

/** True when `relative` is a regular file at that very path, no symlink on the way. */
async function isExactFile(root: string, relative: string): Promise<boolean> {
  const expected = path.join(await fs.realpath(root), relative);
  const stat = await fs.lstat(expected).catch(() => null);
  return !!stat?.isFile() && (await fs.realpath(expected).catch(() => null)) === expected;
}

/** The Markdown files the companion tools may read or search; a symlinked context map is left out. */
async function companionMarkdown(root: string): Promise<string[]> {
  const listed = [
    "CONTEXT-MAP.md",
    ...(await folders(path.join(root, "repos"))).map((folder) => `repos/${folder}/CONTEXT-MAP.md`),
  ];
  const exact = await Promise.all(listed.map((map) => isExactFile(root, map)));
  const maps = listed.filter((_, index) => exact[index]);
  const changes = (await markdownUnder(root, CHANGES)).filter(
    (file) => file.split("/")[2]!.toLowerCase() !== ARCHIVE,
  );
  return [...maps, ...(await markdownUnder(root, SPECS)), ...changes];
}

/**
 * Reads `relative` with the secrets guardrails. With `notExact`, refuses with
 * it unless the file is at that very path: a symlink anywhere on the way could
 * lead into the archive or anywhere else in the companion.
 */
async function readChecked(root: string, relative: string, context: string, notExact?: string) {
  const policy = secretPolicyOf(root);
  const confined = await confine(root, relative).catch((error) => {
    if (error instanceof ToolRefusal && error.message.endsWith(": not found")) {
      throw new ToolRefusal(`${context} (${relative} not found)`);
    }
    throw error;
  });
  if (notExact !== undefined && confined.realRelative !== confined.relative) {
    throw new ToolRefusal(notExact);
  }
  refuseSecretPath(confined.relative, policy);
  refuseSecretPath(confined.realRelative, policy);
  const read = { relative: confined.relative, content: await readConfined(root, confined) };
  await refuseSecretContent(read.relative, read.content);
  return read;
}

export function registerCompanionTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    "list_sources",
    {
      title: "List sources",
      description:
        "Lists the configured companions and the Working Repositories this server serves, each repository with the companion that owns it and its areas. Start here.",
      annotations: READ_ONLY,
    },
    () =>
      runTool(context, "list_sources", async () =>
        jsonResult({
          companions: context.sources.companions.map((companion) => ({
            id: companion.id,
            ...forgeStatus(companion.forge),
          })),
          repositories: context.sources.repositories.map((repository) => ({
            repository: repository.repository,
            // An owning companion outside the scope is not named.
            ...(context.sources.companion(repository.companionId)
              ? { companion: repository.companionId }
              : {}),
            resolvedBy: repository.resolvedBy,
            ...(repository.areas ? { areas: repository.areas } : {}),
            ...forgeStatus(repository.forge),
          })),
        }),
      ),
  );

  server.registerTool(
    "read_context_map",
    {
      title: "Read a context map",
      description:
        "Returns a companion's root CONTEXT-MAP.md, or with repository the scoped map repos/<org_repository>/CONTEXT-MAP.md.",
      inputSchema: { companion: companionArg, repository: repositoryArg.optional() },
      annotations: READ_ONLY,
    },
    ({ companion, repository }) =>
      runTool(context, "read_context_map", async () => {
        const { root } = companionOf(context, companion);
        const relative = repository ? await findScopedMapPath(root, repository) : "CONTEXT-MAP.md";
        const label = repository
          ? `no scoped context map for ${repository}`
          : `companion "${companion}" has no context map`;
        return textResult((await readChecked(root, relative, label, label)).content);
      }),
  );

  server.registerTool(
    "resolve_context",
    {
      title: "Resolve context",
      description:
        "Applies the companion's context-map loading rule for a repository and an optional Area: returns the scoped map, every Shared Context it links and the contexts mapped to that Area, and says when none is mapped.",
      inputSchema: {
        companion: companionArg,
        repository: repositoryArg,
        area: z
          .string()
          .optional()
          .describe("Repository-relative Area, for example packages/acme."),
      },
      annotations: READ_ONLY,
    },
    ({ companion, repository, area }) =>
      runTool(context, "resolve_context", async () => {
        const { root } = companionOf(context, companion);
        const resolved = await resolveContext(root, secretPolicyOf(root), repository, area);
        return textResult(renderResolvedContext(resolved));
      }),
  );

  server.registerTool(
    "list_specs",
    {
      title: "List specs",
      description: "Lists the capabilities with a spec in the companion's openspec/specs/.",
      inputSchema: { companion: companionArg },
      annotations: READ_ONLY,
    },
    ({ companion }) =>
      runTool(context, "list_specs", async () => {
        const { root } = companionOf(context, companion);
        const capabilities: string[] = [];
        for (const name of await folders(path.join(root, SPECS))) {
          const stat = await fs.stat(path.join(root, SPECS, name, "spec.md")).catch(() => null);
          if (stat?.isFile()) capabilities.push(name);
        }
        return jsonResult({ capabilities });
      }),
  );

  server.registerTool(
    "read_spec",
    {
      title: "Read a spec",
      description: "Returns openspec/specs/<capability>/spec.md of the companion.",
      inputSchema: { companion: companionArg, capability: z.string() },
      annotations: READ_ONLY,
    },
    ({ companion, capability }) =>
      runTool(context, "read_spec", async () => {
        const { root } = companionOf(context, companion);
        const name = checkName("capability", capability);
        await checkFolder(root, SPECS, name, `unknown capability "${capability}"`);
        const read = await readChecked(
          root,
          `${SPECS}/${name}/spec.md`,
          `unknown capability "${capability}"`,
          `unknown capability "${capability}"`,
        );
        return textResult(read.content);
      }),
  );

  server.registerTool(
    "list_changes",
    {
      title: "List changes",
      description:
        "Lists the changes in the companion's openspec/changes/, archived changes left out.",
      inputSchema: { companion: companionArg },
      annotations: READ_ONLY,
    },
    ({ companion }) =>
      runTool(context, "list_changes", async () => {
        const { root } = companionOf(context, companion);
        const changes = (await folders(path.join(root, CHANGES))).filter(
          (name) => name.toLowerCase() !== ARCHIVE && NAME.test(name),
        );
        return jsonResult({ changes });
      }),
  );

  server.registerTool(
    "read_change",
    {
      title: "Read a change",
      description:
        "Returns every Markdown file of an active change (proposal, design, tasks, spec deltas), each under a heading naming its path. Past 2 MiB the remaining files are only named.",
      inputSchema: { companion: companionArg, change: z.string() },
      annotations: READ_ONLY,
    },
    ({ companion, change }) =>
      runTool(context, "read_change", async () => {
        const { root } = companionOf(context, companion);
        const name = checkName("change", change);
        if (await isArchive(root, name)) throw new ToolRefusal(`unknown change "${change}"`);
        await checkFolder(root, CHANGES, name, `unknown change "${change}"`);
        const files = await markdownUnder(root, `${CHANGES}/${name}`);
        if (files.length === 0) throw new ToolRefusal(`unknown change "${change}"`);
        const parts: string[] = [];
        const leftOut: string[] = [];
        const refused: string[] = [];
        let size = 0;
        for (const file of files) {
          if (leftOut.length > 0) {
            leftOut.push(file);
            continue;
          }
          let read;
          try {
            read = await readChecked(
              root,
              file,
              `unknown change "${change}"`,
              `${file}: refused, a symlink on its path`,
            );
          } catch (error) {
            if (!(error instanceof ToolRefusal)) throw error;
            refused.push(`- ${error.message}`);
            continue;
          }
          const part = `## ${read.relative}\n\n${read.content}`;
          size += Buffer.byteLength(part);
          if (size > MAX_ANSWER_BYTES) leftOut.push(file);
          else parts.push(part);
        }
        if (leftOut.length > 0) {
          parts.push(
            `## Left out\n\nThe answer stops at 2 MiB. Search these files with search_companion:\n\n${leftOut.map((file) => `- ${file}`).join("\n")}`,
          );
        }
        if (refused.length > 0) parts.push(`## Refused\n\n${refused.join("\n")}`);
        return textResult(parts.join("\n\n"));
      }),
  );

  server.registerTool(
    "search_companion",
    {
      title: "Search a companion",
      description:
        "Case-sensitive literal search over the companion's context maps, specs and active changes. Returns at most 200 matches and marks the result as cut when there were more.",
      inputSchema: { companion: companionArg, query: z.string().min(1) },
      annotations: READ_ONLY,
    },
    ({ companion, query }) =>
      runTool(context, "search_companion", async () => {
        const { root } = companionOf(context, companion);
        const files = await companionMarkdown(root);
        return jsonResult(await searchConfinedFiles(root, files, query, secretPolicyOf(root)));
      }),
  );
}
