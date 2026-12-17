import fs from "node:fs/promises";
import path from "node:path";

import type { SecretPolicy } from "@uniqbit/mate-core/mcp-host";
import { MAX_ANSWER_BYTES, readConfinedText, refuseSecretContent, ToolRefusal } from "./guards";

/**
 * The context-map loading rule a companion's `CONTEXT-MAP.md` states, applied
 * for one repository and Area: the scoped map, every Shared Context it links,
 * and the contexts whose entry names the Area in backticks. Matching backticked
 * Areas in prose is a heuristic: an entry that names no Area is never returned.
 */

/** `repos/<org_repository>/CONTEXT-MAP.md`, the companion's folder naming for a repository. */
export function scopedMapPath(repository: string): string {
  return `repos/${repository.replaceAll("/", "_")}/CONTEXT-MAP.md`;
}

/** {@link scopedMapPath} with the companion's own letter case for the folder, as repositories match without case. */
export async function findScopedMapPath(root: string, repository: string): Promise<string> {
  const wanted = path.posix.basename(path.posix.dirname(scopedMapPath(repository)));
  const folders = await fs.readdir(path.join(root, "repos")).catch(() => [] as string[]);
  const found =
    folders.find((folder) => folder === wanted) ??
    folders.find((folder) => folder.toLowerCase() === wanted.toLowerCase());
  return found ? `repos/${found}/CONTEXT-MAP.md` : scopedMapPath(repository);
}

export type LinkStatus = "loaded" | "missing" | "refused";

export interface ResolvedLink {
  /** The link target as the map writes it. */
  link: string;
  title: string;
  status: LinkStatus;
  /** Companion-relative path, when the link resolves inside the companion. */
  path?: string;
  content?: string;
  /** Why the link was not loaded. */
  reason?: string;
}

export interface ResolvedContext {
  scopedMap: { path: string; content: string };
  shared: ResolvedLink[];
  /** Contexts mapped to the Area; empty without an Area. */
  contexts: ResolvedLink[];
  /** Human-readable notes: nothing mapped, no Area given. */
  notes: string[];
}

interface MapLink {
  title: string;
  link: string;
}

const LINK = /\[([^\]]*)\]\((?:<([^>\n]+)>|([^)\s]+))(?:\s+"[^"]*")?\)/g;

function linksIn(text: string): MapLink[] {
  return [...text.matchAll(LINK)].map((match) => ({
    title: match[1]!,
    link: (match[2] ?? match[3])!,
  }));
}

/** The lines under each `## ` heading, by heading text. */
function sections(content: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const line of content.split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = [];
      out.set(heading[1]!.toLowerCase(), current);
    } else if (/^#\s/.test(line)) {
      current = undefined;
    } else {
      current?.push(line);
    }
  }
  return out;
}

/** List entries of a section, continuation lines folded into their entry. */
function entries(lines: readonly string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*[-*]\s+/.test(line)) out.push(line);
    else if (line.trim() !== "" && out.length > 0) out[out.length - 1] += ` ${line.trim()}`;
  }
  return out;
}

export function normalizeArea(area: string): string {
  return area.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}

/** The Areas an entry names in backticks. */
function areasNamed(entry: string): string[] {
  return [...entry.matchAll(/`([^`]+)`/g)].map((match) => normalizeArea(match[1]!));
}

/** Follows one map link: relative Markdown inside the companion, never a secret file. */
async function follow(
  root: string,
  mapPath: string,
  { title, link }: MapLink,
  policy: SecretPolicy,
): Promise<ResolvedLink> {
  let target: string;
  try {
    target = decodeURIComponent(link.split("#")[0]!);
  } catch {
    target = "";
  }
  const refused = (reason: string, at?: string): ResolvedLink => ({
    link,
    title,
    status: "refused",
    ...(at ? { path: at } : {}),
    reason,
  });
  if (target === "") return refused("the link is not a valid path");
  if (/^[a-z][a-z\d+.-]*:/i.test(target) || target.startsWith("/")) {
    return refused("only relative links are followed");
  }
  if (!target.toLowerCase().endsWith(".md")) return refused("only Markdown files are followed");
  const relative = path.posix.normalize(path.posix.join(path.posix.dirname(mapPath), target));
  if (relative.startsWith("../") || relative === "..") {
    return refused("the link leaves the companion");
  }
  try {
    const read = await readConfinedText(root, relative, policy);
    await refuseSecretContent(read.relative, read.content);
    return { link, title, status: "loaded", path: read.relative, content: read.content };
  } catch (error) {
    if (!(error instanceof ToolRefusal)) throw error;
    if (error.message.endsWith(": not found")) {
      return { link, title, status: "missing", path: relative, reason: "the file does not exist" };
    }
    return refused(error.message, relative);
  }
}

/** Applies the loading rule; refuses when the companion has no scoped map for the repository. */
export async function resolveContext(
  root: string,
  policy: SecretPolicy,
  repository: string,
  area?: string,
): Promise<ResolvedContext> {
  const mapPath = await findScopedMapPath(root, repository);
  let map: { relative: string; content: string };
  try {
    map = await readConfinedText(root, mapPath, policy);
  } catch (error) {
    if (error instanceof ToolRefusal && error.message.endsWith(": not found")) {
      throw new ToolRefusal(`no scoped context map for ${repository} (${mapPath})`);
    }
    throw error;
  }
  await refuseSecretContent(map.relative, map.content);

  const bySection = sections(map.content);
  const shared = await Promise.all(
    linksIn((bySection.get("shared contexts") ?? []).join("\n")).map((link) =>
      follow(root, mapPath, link, policy),
    ),
  );

  const notes: string[] = [];
  let contexts: ResolvedLink[] = [];
  if (area === undefined || normalizeArea(area) === "") {
    notes.push("No Area given: only the scoped map and its Shared Contexts are returned.");
  } else {
    const wanted = normalizeArea(area);
    const mapped = entries(bySection.get("contexts") ?? []).filter((entry) =>
      areasNamed(entry).includes(wanted),
    );
    contexts = await Promise.all(
      mapped.flatMap((entry) => linksIn(entry)).map((link) => follow(root, mapPath, link, policy)),
    );
    if (contexts.length === 0) notes.push(`No context is mapped to the Area \`${wanted}\`.`);
  }

  let size = Buffer.byteLength(map.content);
  const fit = (link: ResolvedLink): ResolvedLink => {
    if (link.status !== "loaded") return link;
    const length = Buffer.byteLength(link.content!);
    if (size + length <= MAX_ANSWER_BYTES) {
      size += length;
      return link;
    }
    return {
      link: link.link,
      title: link.title,
      status: "refused",
      ...(link.path ? { path: link.path } : {}),
      reason: "left out, the answer stops at 2 MiB",
    };
  };
  return {
    scopedMap: { path: mapPath, content: map.content },
    shared: shared.map(fit),
    contexts: contexts.map(fit),
    notes,
  };
}

function renderLink(heading: string, link: ResolvedLink): string {
  const where = link.path ?? link.link;
  if (link.status === "loaded") return `## ${heading}: ${link.title} (${where})\n\n${link.content}`;
  return `## ${heading}: ${link.title} (${where}) — ${link.status}: ${link.reason}`;
}

/** One text document: the scoped map, then the Shared Contexts, then the Area's contexts, then notes. */
export function renderResolvedContext(resolved: ResolvedContext): string {
  const parts = [`## Scoped map (${resolved.scopedMap.path})\n\n${resolved.scopedMap.content}`];
  for (const link of resolved.shared) parts.push(renderLink("Shared Context", link));
  for (const link of resolved.contexts) parts.push(renderLink("Context", link));
  if (resolved.notes.length > 0) {
    parts.push(`## Notes\n\n${resolved.notes.map((note) => `- ${note}`).join("\n")}`);
  }
  return parts.join("\n\n");
}
