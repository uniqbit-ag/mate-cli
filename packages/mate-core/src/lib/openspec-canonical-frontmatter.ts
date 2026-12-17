import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { emitWarning } from "./live-progress";
import { isAlias, isNode, parse, parseDocument, visit } from "yaml";

import { archiveDirOf, deltaSpecs } from "./change-layout";
import { isMateSchema } from "./delivery/stages";
import { FRONTMATTER_PATTERN, readFrontmatter } from "./frontmatter";
import { BOM, DELTA_COMMENT_PATTERN, parseScopes, type ScopePair } from "./openspec-scopes";

type ProjectionResult =
  | { ok: true; repository: string; areas: string[] }
  | { ok: false; reason: string };

/** The opening line of a `mate:delta` comment, closed or not. */
const DELTA_COMMENT_OPENER = /^<!--[ \t]*mate:delta/;

const DELTA_TAGS = new Set(["openspec/change", "openspec/delta"]);

/**
 * A header an agent copied from a delta: it declares `type: delta-spec`, carries a
 * `change` key, or a delta tag. A nested `scopes` key alone does not count, since
 * legacy canonical specs carry one.
 */
function isDeltaShapedFrontmatter(yamlSource: string): boolean {
  try {
    const parsed = parse(yamlSource) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
    const header = parsed as Record<string, unknown>;
    if (header.type === "delta-spec" || "change" in header) return true;
    const tags = Array.isArray(header.tags) ? header.tags : [header.tags];
    return tags.some((tag) => typeof tag === "string" && DELTA_TAGS.has(tag));
  } catch {
    return false;
  }
}

function projectDeltaScopes(scopes: ScopePair[]): ProjectionResult {
  if (scopes.length === 0) return { ok: false, reason: "delta declares no scopes entries" };
  const repositories = [...new Set(scopes.map((entry) => entry.repository))];
  if (repositories.length > 1) {
    return {
      ok: false,
      reason: `delta names ${repositories.length} repositories (${repositories.join(", ")}); a spec names exactly one`,
    };
  }
  return {
    ok: true,
    repository: repositories[0],
    areas: [...new Set(scopes.map((entry) => entry.area))],
  };
}

async function changeMetadata(changeDir: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = parse(
      await fs.readFile(path.join(changeDir, ".openspec.yaml"), "utf8"),
    );
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

async function archivedChangeUsesMateSchema(
  companionPath: string,
  anchorName: string,
): Promise<boolean> {
  const schema = (await changeMetadata(path.join(archiveDirOf(companionPath), anchorName)))?.schema;
  return typeof schema === "string" && isMateSchema(schema.trim());
}

/**
 * The block through its closing line. Scope keys are omitted when the delta had
 * none — a partial block beats no frontmatter.
 */
function renderCanonicalFrontmatter(
  capability: string,
  scope: { repository: string; areas: string[] } | null,
): string {
  return [
    "---",
    "type: spec",
    `capability: ${capability}`,
    ...(scope ? [`repository: ${scope.repository}`, `areas: [${scope.areas.join(", ")}]`] : []),
    "tags: [openspec/spec]",
    "---",
    "",
  ].join("\n");
}

/**
 * Repairs `openspec archive` output: prepends canonical frontmatter to main specs the
 * archive run created bare, and replaces a delta-shaped header or `mate:delta` comment an
 * agent copied onto one.
 * Publish does not archive, so this runs the first time publish resolves that archive,
 * however the archive was made.
 *
 * `openspec archive` rebuilds a brand-new main spec from a skeleton with no frontmatter slot,
 * so scope metadata dies exactly once, at spec birth; existing specs keep theirs because only
 * requirement blocks are spliced. Idempotent, and best-effort by design — the archive is
 * durable input, so a failure here warns rather than refusing the publication.
 */
export async function reconcileMainSpecFrontmatter(
  companionPath: string,
  anchorName: string,
): Promise<string[]> {
  if (!(await archivedChangeUsesMateSchema(companionPath, anchorName))) return [];

  const archiveDir = path.join(archiveDirOf(companionPath), anchorName);
  const reconciled: string[] = [];

  for (const { file, canonical: canonicalRelative, capability } of await deltaSpecs(archiveDir)) {
    if (capability === null) continue;
    const canonicalPath = path.join(companionPath, canonicalRelative);

    try {
      const source = await fs.readFile(canonicalPath, "utf8").catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw error;
      });
      if (source === null) continue;
      const canonical = source.replace(BOM, "");
      /** The body that follows the written block: the whole file, or what trails a delta-shaped header. */
      let body = `\n${canonical}`;
      if (DELTA_COMMENT_OPENER.test(canonical)) {
        const header = DELTA_COMMENT_PATTERN.exec(canonical);
        if (!header) continue;
        body = canonical.slice(header[0].length);
      } else if (canonical.startsWith("---")) {
        const header = FRONTMATTER_PATTERN.exec(canonical);
        if (!header || !isDeltaShapedFrontmatter(header[1])) continue;
        body = canonical.slice(header[0].length);
      }

      const deltaSource = await fs.readFile(path.join(archiveDir, "specs", file), "utf8");
      const scopes = parseScopes(deltaSource);
      const projected = projectDeltaScopes(scopes);

      /** Multi-repository is invalid input, so skip; absent scopes still earn a partial block. */
      if (!projected.ok && scopes.length > 0) {
        emitWarning(`mate: skipped frontmatter for ${canonicalRelative}: ${projected.reason}`);
        continue;
      }
      const head = renderCanonicalFrontmatter(
        capability,
        projected.ok ? { repository: projected.repository, areas: projected.areas } : null,
      );
      await fs.writeFile(canonicalPath, head + body, "utf8");
      reconciled.push(canonicalRelative);
    } catch (error) {
      emitWarning(
        `mate: could not reconcile frontmatter for ${canonicalRelative}: ${String(error)}`,
      );
    }
  }
  return reconciled;
}

/** A repository id or Area as Mate writes one: a bare path, no spaces. */
const SCOPE_VALUE = /^[\w.][\w./-]*$/;

/** True when the YAML holds no tag, anchor, alias or comment, any of which can carry text. */
function plainYaml(yamlSource: string): boolean {
  const document = parseDocument(yamlSource);
  if (document.errors.length > 0 || document.commentBefore || document.comment) return false;
  let plain = true;
  visit(document, (_, node) => {
    if (
      isAlias(node) ||
      (isNode(node) && (node.tag || node.anchor || node.comment || node.commentBefore))
    ) {
      plain = false;
      return visit.BREAK;
    }
  });
  return plain;
}

/**
 * True when the leading frontmatter of `source` holds exactly what
 * {@link renderCanonicalFrontmatter} writes for `capability`, in any plain YAML layout.
 */
export function hasCanonicalFrontmatter(source: string, capability: string): boolean {
  const fields = readFrontmatter(source);
  if (!fields || !plainYaml(FRONTMATTER_PATTERN.exec(source)![1]!)) return false;
  const { repository, areas } = fields;
  const scope =
    typeof repository === "string" && Array.isArray(areas)
      ? { repository, areas: areas.map(String) }
      : null;
  if (scope && ![scope.repository, ...scope.areas].every((value) => SCOPE_VALUE.test(value))) {
    return false;
  }
  return isDeepStrictEqual(fields, readFrontmatter(renderCanonicalFrontmatter(capability, scope)));
}

/**
 * When the change at `changeDir` declares `retire_capabilities`, takes Mate's canonical
 * frontmatter off each canonical spec its deltas name: `openspec archive` counts every line
 * above `## Purpose` as authored content a retirement would delete. Returns the step that puts
 * each block back on every such spec that still exists.
 */
export async function liftCanonicalFrontmatter(
  companionPath: string,
  changeDir: string,
): Promise<() => Promise<void>> {
  if ((await changeMetadata(changeDir))?.retire_capabilities !== true) return async () => {};
  const lifted: { file: string; head: string }[] = [];
  const restore = async () => {
    for (const { file, head } of lifted) {
      const body = await fs.readFile(file, "utf8").catch(() => null);
      if (body === null) continue;
      await fs.writeFile(file, head + body.replace(/^(?:\r?\n)+/, ""), "utf8");
    }
  };
  try {
    for (const { canonical, capability } of await deltaSpecs(changeDir)) {
      if (capability === null) continue;
      const file = path.join(companionPath, canonical);
      if (!(await fs.lstat(file).catch(() => null))?.isFile()) continue;
      const source = await fs.readFile(file, "utf8").catch(() => null);
      if (source === null) continue;
      const bom = source.startsWith(BOM) ? BOM : "";
      const text = source.slice(bom.length);
      if (!hasCanonicalFrontmatter(text, capability)) continue;
      const block = FRONTMATTER_PATTERN.exec(text)![0];
      const head = bom + block + /^(?:\r?\n)*/.exec(text.slice(block.length))![0];
      await fs.writeFile(file, source.slice(head.length), "utf8");
      lifted.push({ file, head });
    }
  } catch (error) {
    await restore();
    throw error;
  }
  return restore;
}
