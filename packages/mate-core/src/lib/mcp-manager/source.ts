import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  Document,
  isCollection,
  isMap,
  isNode,
  isScalar,
  Pair,
  parse,
  parseDocument,
  Scalar,
  visit,
  YAMLMap,
  YAMLParseError,
} from "yaml";

import { engineFloor } from "../../runtime/engine-floor";
import { raisedEngineRange } from "../../runtime/engine-range";
import { errnoCode } from "../../runtime/errno";
import { writeAtomic } from "../../runtime/write-atomic";
import { BASE_AUDIENCE } from "../../tools/setup/dynamic-plugins/audiences";
import { ConfigError } from "../orchestrator/types";
import type { McpManagerAudienceSelection, McpManagerConfig } from "./types";
import { declaresMcpManager } from "./validate";
import { isRecord } from "../../runtime/is-record";

export const MCP_CONFIG_FILE = "mcp.yaml";

/** First Mate release that reads `mcp.yaml`; the `engines.mate` floor while a companion has one. */
export const MCP_FILE_VERSION = engineFloor("1.1.0-canary.4");

const CATALOG_KEYS = ["servers", "groups", "enabled"] as const;
const FILE_KEYS = [...CATALOG_KEYS, "audiences"] as const;

/** `mcp.yaml`: the catalog at the root plus each audience's selection. */
export interface McpFile extends McpManagerConfig {
  audiences?: Record<string, McpManagerAudienceSelection>;
}

/** `mcp.yaml` beside the `framework.yaml` at `frameworkPath`. */
export function mcpConfigPathFor(frameworkPath: string): string {
  return path.join(path.dirname(frameworkPath), MCP_CONFIG_FILE);
}

/** The text of `target`, or null when it does not exist. */
export async function readOptionalText(target: string): Promise<string | null> {
  try {
    return await fs.readFile(target, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
}

function parseMcpYaml(text: string): unknown {
  try {
    return parse(text);
  } catch (error) {
    if (!(error instanceof YAMLParseError)) throw error;
    const position = error.linePos?.[0];
    const place = position ? ` at line ${position.line}, column ${position.col}` : "";
    return fail(`${MCP_CONFIG_FILE} is not valid YAML${place} (${error.code}).`);
  }
}

/** Parsed `mcp.yaml`; undefined when the companion has none or it declares no key. */
export function parseMcpText(text: string | null): unknown {
  if (text === null) return undefined;
  const parsed = parseMcpYaml(text);
  if (parsed === null || (isRecord(parsed) && Object.keys(parsed).length === 0)) return undefined;
  return parsed;
}

/** Whether `mcp.yaml` text declares at least one key; an absent, empty or comment-only file does not. */
export function declaresMcpFile(text: string | null): boolean {
  return isRecord(parseMcpText(text));
}

/** `mcp.yaml` text without the selections of audiences outside `declared`; unchanged when it has none. */
export function withoutSelectionsBeyond(
  text: string | null,
  declared: ReadonlySet<string>,
): string | null {
  const parsed = parseMcpText(text);
  if (!isRecord(parsed) || !isRecord(parsed.audiences)) return text;
  const stale = Object.keys(parsed.audiences).filter((name) => !declared.has(name));
  if (stale.length === 0) return text;
  const document = mcpDocumentOf(text);
  for (const name of stale) document.deleteIn(["audiences", name]);
  const audiences: unknown = document.get("audiences", true);
  if (isMap(audiences) && audiences.items.length === 0) document.delete("audiences");
  return document.toString({ lineWidth: 0 });
}

function fail(message: string): never {
  throw new ConfigError(message);
}

function checkFileShape(file: unknown, audiences: unknown): asserts file is McpFile {
  if (!isRecord(file)) {
    fail(`${MCP_CONFIG_FILE} must be a mapping with ${FILE_KEYS.join(", ")}.`);
  }
  for (const key of Object.keys(file)) {
    if (!(FILE_KEYS as readonly string[]).includes(key)) {
      fail(`${MCP_CONFIG_FILE}: unknown key "${key}" (allowed: ${FILE_KEYS.join(", ")}).`);
    }
  }
  if (file.audiences === undefined) return;
  if (!isRecord(file.audiences)) {
    fail(`${MCP_CONFIG_FILE}: audiences must be a mapping of audience name to selection.`);
  }
  for (const name of Object.keys(file.audiences)) {
    if (name === BASE_AUDIENCE) {
      fail(
        `${MCP_CONFIG_FILE}: audiences.${BASE_AUDIENCE} is not allowed; the root "enabled" is the base selection.`,
      );
    }
    if (!isRecord(audiences) || !Object.hasOwn(audiences, name)) {
      fail(
        `${MCP_CONFIG_FILE}: audience "${name}" is not declared in framework.yaml; declare it there or remove its selection.`,
      );
    }
  }
}

/**
 * Folds `mcp.yaml` into a normalized `framework.yaml` as loading sees it:
 * the catalog as `mcpManager`, each selection as `audiences.<name>.mcpManager`.
 * A `framework.yaml` section equal to `mcp.yaml`, left by an interrupted move, is ignored;
 * a different one fails.
 */
export function foldMcpFile<T extends object>(framework: T, file: unknown): T {
  const raw = framework as Record<string, unknown>;
  if (raw.type === "hub") {
    fail(
      `Only companions may declare MCP servers; a "hub" framework may not have ${MCP_CONFIG_FILE}.`,
    );
  }
  if (declaresMcpManager(raw)) {
    const split = splitMcpFile(raw);
    if (isDeepStrictEqual(split.file, file)) return foldMcpFile(split.framework, file) as T;
    fail(
      `MCP servers are declared in both ${MCP_CONFIG_FILE} and framework.yaml (mcpManager); keep ${MCP_CONFIG_FILE} and remove mcpManager from framework.yaml.`,
    );
  }
  checkFileShape(file, raw.audiences);

  const catalog = Object.fromEntries(
    CATALOG_KEYS.filter((key) => file[key] !== undefined).map((key) => [key, file[key]]),
  );
  const folded: Record<string, unknown> = { ...raw };
  if (Object.keys(catalog).length > 0) folded.mcpManager = catalog;
  if (file.audiences && isRecord(raw.audiences)) {
    const audiences: Record<string, unknown> = { ...raw.audiences };
    for (const [name, selection] of Object.entries(file.audiences)) {
      const audience = audiences[name];
      if (isRecord(audience)) audiences[name] = { ...audience, mcpManager: selection };
    }
    folded.audiences = audiences;
  }
  return folded as T;
}

/**
 * Splits a loaded view into `framework.yaml` without any `mcpManager` and the
 * `mcp.yaml` it implies; `file` is null when the view declares no MCP section.
 */
export function splitMcpFile<T extends object>(config: T): { framework: T; file: McpFile | null } {
  const raw = config as Record<string, unknown>;
  if (!declaresMcpManager(raw)) return { framework: config, file: null };

  const { mcpManager, ...framework } = raw;
  const file: McpFile = { ...(isRecord(mcpManager) ? (mcpManager as McpManagerConfig) : {}) };
  if (isRecord(raw.audiences)) {
    const audiences: Record<string, unknown> = {};
    const selections: Record<string, McpManagerAudienceSelection> = {};
    for (const [name, audience] of Object.entries(raw.audiences)) {
      if (!isRecord(audience) || audience.mcpManager === undefined) {
        audiences[name] = audience;
        continue;
      }
      const { mcpManager: selection, ...rest } = audience;
      audiences[name] = rest;
      selections[name] = selection as McpManagerAudienceSelection;
    }
    framework.audiences = audiences;
    if (Object.keys(selections).length > 0) file.audiences = selections;
  }
  return { framework: framework as T, file: Object.keys(file).length > 0 ? file : null };
}

/**
 * Sets `value` at `path`, rewriting only the entries that differ, so untouched
 * entries keep their comments and flow or block style.
 */
export function mergeIn(document: Document, keyPath: readonly string[], value: unknown): void {
  const held: unknown = document.getIn(keyPath, true);
  if (isNode(held) && isDeepStrictEqual(held.toJS(document), value)) return;
  if (isMap(held) && isRecord(value)) {
    const removed = held.items.filter(
      ({ key }) => !Object.hasOwn(value, String(isScalar(key) ? key.value : key)),
    );
    for (const { key } of removed) held.delete(key);
    for (const [key, child] of Object.entries(value)) mergeIn(document, [...keyPath, key], child);
    return;
  }
  const node = document.createNode(value);
  if (isCollection(held) && isCollection(node)) node.flow = held.flow;
  if (isNode(held)) {
    node.commentBefore = held.commentBefore;
    node.comment = held.comment;
  }
  document.setIn(keyPath, node);
}

/**
 * An editable `mcp.yaml` document for `text`: a block mapping, keeping the
 * comments of an empty or comment-only file; null is a new file.
 */
export function mcpDocumentOf(text: string | null): Document {
  if (text === null) return new Document({});
  const document: Document = parseDocument(text);
  if (!isMap(document.contents)) document.contents = document.createNode({});
  else if (document.contents.items.length === 0) document.contents.flow = false;
  return document;
}

/**
 * `mcp.yaml` text for `file`, keeping the comments and style of `existing`:
 * the current `mcp.yaml` text, or the document {@link movedMcpDocument} built.
 */
export function renderMcpFile(existing: string | Document | null, file: McpFile): string {
  const document =
    typeof existing === "string" || existing === null ? mcpDocumentOf(existing) : existing;
  for (const key of FILE_KEYS) {
    if (file[key] === undefined) document.delete(key);
    else mergeIn(document, [key], file[key]);
  }
  return document.toString({ lineWidth: 0 });
}

/** Replaces each alias with a copy of its value, so a node can move or go without its anchor. */
function expandAliases(document: Document): void {
  visit(document, {
    Alias: (_key, alias) =>
      document.createNode(alias.toJS(document), { aliasDuplicateObjects: false }),
  });
}

function copyNode(node: unknown): unknown {
  return isNode(node) ? node.clone() : node;
}

/**
 * An `mcp.yaml` document made of the `mcpManager` nodes of `framework.yaml`, at the
 * root or under `audiences.base`, and each audience's `mcpManager` node, so a
 * move keeps their comments and flow style.
 */
export function legacyMcpDocument(source: Document): Document {
  const framework = source.clone();
  expandAliases(framework);
  const document = new Document({});
  const root = pairOf(framework.contents, "mcpManager");
  const catalog = root ?? pairOf(framework.getIn(["audiences", BASE_AUDIENCE], true), "mcpManager");
  if (catalog && isMap(catalog.value)) {
    for (const { key, value } of catalog.value.items) {
      document.set(copyNode(key), copyNode(value));
    }
  }
  const catalogComment =
    root && !isFirstKey(framework.contents, root) ? commentOf(root) : undefined;
  if (catalogComment) document.commentBefore = catalogComment;
  const audiences: unknown = framework.get("audiences", true);
  if (!isMap(audiences)) return document;
  const selections = new YAMLMap();
  for (const { key, value } of audiences.items) {
    const name = keyName(key);
    const selection = pairOf(value, "mcpManager");
    if (name === BASE_AUDIENCE || !selection || !isNode(selection.value)) continue;
    const selectionKey = new Scalar(name);
    const comment = commentOf(selection);
    if (comment) selectionKey.commentBefore = comment;
    selections.items.push(new Pair(selectionKey, copyNode(selection.value)));
  }
  if (selections.items.length > 0) document.set("audiences", selections);
  return document;
}

/**
 * The document a move writes to `mcp.yaml`: the legacy section of `framework`,
 * under the comments of `text`, an `mcp.yaml` that declares no key.
 */
export function movedMcpDocument(framework: Document, text: string | null): Document {
  const legacy = legacyMcpDocument(framework);
  if (text === null) return legacy;
  const document = mcpDocumentOf(text);
  document.contents = legacy.contents;
  const comments = [document.commentBefore, legacy.commentBefore].filter(Boolean);
  document.commentBefore = comments.length > 0 ? comments.join("\n") : null;
  return document;
}

function keyName(key: unknown): string {
  return String(isScalar(key) ? key.value : key);
}

function pairOf(map: unknown, key: string): Pair<unknown, unknown> | undefined {
  return isMap(map) ? map.items.find((pair) => keyName(pair.key) === key) : undefined;
}

function isFirstKey(map: unknown, pair: Pair<unknown, unknown>): boolean {
  return isMap(map) && map.items[0] === pair;
}

function commentOf(pair: Pair<unknown, unknown> | undefined): string | undefined {
  return pair && isNode(pair.key) ? (pair.key.commentBefore ?? undefined) : undefined;
}

/**
 * Removes every `mcpManager` key from a `framework.yaml` document, and an
 * `audiences.base` or `audiences` it leaves empty. The comment above a removed
 * key goes with it, as {@link legacyMcpDocument} carries it to `mcp.yaml`;
 * above the first key it is the file's header and stays. Aliases become copies
 * of their values, as their anchor may leave with the section.
 */
export function stripLegacyMcpManager(document: Document): void {
  expandAliases(document);
  const root = pairOf(document.contents, "mcpManager");
  const header = root && isFirstKey(document.contents, root) ? commentOf(root) : undefined;
  document.delete("mcpManager");
  if (header) {
    document.commentBefore = document.commentBefore
      ? `${document.commentBefore}\n${header}`
      : header;
  }
  const audiences: unknown = document.get("audiences", true);
  if (!isMap(audiences)) return;
  for (const { value } of audiences.items) if (isMap(value)) value.delete("mcpManager");
  const base: unknown = audiences.get(BASE_AUDIENCE, true);
  if (isMap(base) && base.items.length === 0) audiences.delete(BASE_AUDIENCE);
  if (audiences.items.length === 0) document.delete("audiences");
}

async function writeOrRemove(target: string, text: string | null): Promise<void> {
  if (text === null) await fs.rm(target, { force: true });
  else await writeAtomic(target, text);
}

/** A write of `framework.yaml` and `mcp.yaml`; see {@link commitMcpWrite}. */
export interface McpWrite {
  mcpPath: string;
  /** `mcp.yaml` as read, null when absent. */
  currentMcp: string | null;
  /** `mcp.yaml` to write, null to remove it. */
  nextMcp: string | null;
  /** The legacy section as `mcp.yaml` text, unchanged; null when `framework.yaml` declares none. */
  legacyMcp: string | null;
  /** Writes `framework.yaml`; null when it stays. */
  writeFramework: (() => Promise<void>) | null;
  restoreFramework: () => Promise<void>;
  /** Audiences the written `framework.yaml` declares; undefined when they stay. */
  nextAudiences?: readonly string[];
  /** Writes `framework.yaml` without its legacy section and otherwise unchanged; needed with `legacyMcp` and `nextAudiences`. */
  writeUnmovedFramework?: () => Promise<void>;
}

/**
 * Writes both files so a process killed between any two steps leaves a
 * companion that loads: a legacy section first lands unchanged in `mcp.yaml`,
 * then leaves `framework.yaml`, then `mcp.yaml` takes its new content.
 * Selections of audiences the next `framework.yaml` drops leave `mcp.yaml`
 * before it is written. A thrown error restores both files.
 */
export async function commitMcpWrite(write: McpWrite): Promise<void> {
  const { mcpPath, currentMcp, nextMcp } = write;
  let onDisk = currentMcp;
  let mcpTouched = false;
  let frameworkWritten = false;
  try {
    if (write.legacyMcp !== null && !declaresMcpFile(currentMcp) && nextMcp !== null) {
      mcpTouched = true;
      await writeOrRemove(mcpPath, write.legacyMcp);
      onDisk = write.legacyMcp;
    }
    const pruned = write.nextAudiences
      ? withoutSelectionsBeyond(onDisk, new Set(write.nextAudiences))
      : onDisk;
    if (pruned !== onDisk) {
      if (write.legacyMcp !== null) {
        if (!write.writeUnmovedFramework) {
          throw new Error(
            "commitMcpWrite: a legacy move that drops audiences needs writeUnmovedFramework.",
          );
        }
        frameworkWritten = true;
        await write.writeUnmovedFramework();
      }
      mcpTouched = true;
      await writeOrRemove(mcpPath, pruned);
      onDisk = pruned;
    }
    if (write.writeFramework) {
      frameworkWritten = true;
      await write.writeFramework();
    }
    if (nextMcp !== onDisk) {
      mcpTouched = true;
      await writeOrRemove(mcpPath, nextMcp);
    }
  } catch (error) {
    if (frameworkWritten) await write.restoreFramework().catch(() => {});
    if (mcpTouched) await writeOrRemove(mcpPath, currentMcp).catch(() => {});
    throw error;
  }
}

/**
 * Where a companion's MCP section stands: `"legacy"` for `mcpManager` in
 * `framework.yaml` without `mcp.yaml`, `"both"` beside one, `"unpinned"` for an
 * `mcp.yaml` whose `engines.mate` still admits a Mate that ignores it; null when
 * nothing needs doing or a file is unreadable.
 */
export async function legacyMcpManagerLocation(
  frameworkPath: string,
): Promise<"legacy" | "both" | "unpinned" | null> {
  let raw: unknown;
  let declaresFile: boolean;
  try {
    raw = parse(await fs.readFile(frameworkPath, "utf8"));
    declaresFile = declaresMcpFile(await readOptionalText(mcpConfigPathFor(frameworkPath)));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  if (declaresMcpManager(raw)) return declaresFile ? "both" : "legacy";
  if (!declaresFile) return null;
  return raisedEngineRange(raw.engines, MCP_FILE_VERSION) === null ? null : "unpinned";
}
