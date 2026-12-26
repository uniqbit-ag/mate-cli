import crypto from "node:crypto";
import fs from "node:fs/promises";

import { type Document, isMap, isNode, parseDocument } from "yaml";

import { FRAMEWORK_NAME } from "../../framework";
import { companionFrameworkConfigPath } from "../../runtime/policy";
import { writeAtomic } from "../../runtime/write-atomic";
import { BASE_AUDIENCE, declaredAudiences } from "../../tools/setup/dynamic-plugins/audiences";
import { parseFrameworkConfig, engineRangeRaisedOnSave } from "../orchestrator/config-store";
import { ConfigError, type FrameworkConfig } from "../orchestrator/types";
import { effectiveSets } from "./resolve";
import {
  commitMcpWrite,
  declaresMcpFile,
  MCP_CONFIG_FILE,
  mcpConfigPathFor,
  mergeIn,
  legacyMcpDocument,
  mcpDocumentOf,
  movedMcpDocument,
  parseMcpText,
  stripLegacyMcpManager,
} from "./source";
import type { McpManagerAudienceSelection, McpManagerConfig } from "./types";
import { declaresMcpManager } from "./validate";
import { isRecord } from "../../runtime/is-record";
import { readFileIfExists } from "../../runtime/read-file-if-exists";

/** `framework.yaml` or `mcp.yaml` changed after the read whose token a write carries. */
export class McpManagerConflictError extends Error {
  constructor() {
    super(
      `framework.yaml or ${MCP_CONFIG_FILE} changed since it was read; read it again and reapply the change.`,
    );
  }
}

export interface McpManagerSnapshot {
  /** The root section; null when the companion declares none. */
  catalog: McpManagerConfig | null;
  /** Each declared audience's selection; `{}` when it selects nothing. */
  audiences: Record<string, McpManagerAudienceSelection>;
  /** Effective server names for the base set and per declared audience. */
  effective: { base: string[]; audiences: Record<string, string[]> };
  /** Content hash of `framework.yaml` and `mcp.yaml`, the concurrency token a write carries. */
  token: string;
}

/**
 * A change to the section. `catalog: null` removes the root section; an
 * audience mapped to null loses its selection. Absent keys stay unchanged.
 */
export interface McpManagerPatch {
  catalog?: McpManagerConfig | null;
  audiences?: Record<string, McpManagerAudienceSelection | null>;
}

interface McpFiles {
  framework: string;
  /** Null when the companion has no `mcp.yaml`. */
  mcp: string | null;
}

function tokenOf(files: McpFiles): string {
  return crypto
    .createHash("sha256")
    .update(`${files.framework}\0${files.mcp === null ? "-" : `+${files.mcp}`}`)
    .digest("hex");
}

function snapshotOf(config: FrameworkConfig, token: string): McpManagerSnapshot {
  const names = declaredAudiences(config);
  return {
    catalog: config.mcpManager ?? null,
    audiences: Object.fromEntries(
      names.map((name) => [name, config.audiences?.[name]?.mcpManager ?? {}]),
    ),
    effective: effectiveSets(config, names),
    token,
  };
}

async function readFiles(companionPath: string): Promise<McpFiles> {
  const frameworkPath = companionFrameworkConfigPath(companionPath);
  return {
    framework: await fs.readFile(frameworkPath, "utf8"),
    mcp: await readFileIfExists(mcpConfigPathFor(frameworkPath), "utf8"),
  };
}

function configOf(files: McpFiles): FrameworkConfig {
  return parseFrameworkConfig(parseDocument(files.framework).toJS(), parseMcpText(files.mcp));
}

/** The catalog, audience selections and effective sets, validated as loading validates them. */
export async function readMcpManager(companionPath: string): Promise<McpManagerSnapshot> {
  const files = await readFiles(companionPath);
  return snapshotOf(configOf(files), tokenOf(files));
}

const CATALOG_KEYS = ["servers", "groups", "enabled"] as const;

function hasComment(document: Document): boolean {
  const { contents } = document;
  return Boolean(
    document.commentBefore ||
    document.comment ||
    (isNode(contents) && (contents.commentBefore || contents.comment)),
  );
}

function applyPatch(document: Document, patch: McpManagerPatch): void {
  if (patch.catalog !== undefined) {
    for (const key of CATALOG_KEYS) {
      const value = patch.catalog?.[key];
      if (value === undefined) document.delete(key);
      else mergeIn(document, [key], value);
    }
  }
  for (const [audience, selection] of Object.entries(patch.audiences ?? {})) {
    if (audience === BASE_AUDIENCE) {
      throw new ConfigError(
        `"${BASE_AUDIENCE}" is the base set; write its servers to the catalog.`,
      );
    }
    if (selection !== null) mergeIn(document, ["audiences", audience], selection);
    else if (isMap(document.get("audiences", true))) document.deleteIn(["audiences", audience]);
  }
  const audiences: unknown = document.get("audiences", true);
  if (isMap(audiences) && audiences.items.length === 0) document.delete("audiences");
}

/**
 * Applies `patch` to `mcp.yaml`, keeping comments, key order and every other
 * key. A `framework.yaml` that still declares `mcpManager` loses it in the
 * same write, which moves the whole section to `mcp.yaml`. Fails with
 * {@link McpManagerConflictError} when either file changed since `token`'s
 * read, and with the loader's error when the result is invalid; either way
 * both files are left unchanged.
 */
export async function writeMcpManager(
  companionPath: string,
  patch: McpManagerPatch,
  token: string,
): Promise<McpManagerSnapshot> {
  const files = await readFiles(companionPath);
  if (tokenOf(files) !== token) throw new McpManagerConflictError();

  const frameworkDocument = parseDocument(files.framework);
  const legacy = declaresMcpManager(frameworkDocument.toJS() ?? {});
  const legacyMcp = legacy ? legacyMcpDocument(frameworkDocument).toString({ lineWidth: 0 }) : null;
  const mcpDocument: Document =
    legacy && !declaresMcpFile(files.mcp)
      ? movedMcpDocument(frameworkDocument, files.mcp)
      : mcpDocumentOf(files.mcp);
  applyPatch(mcpDocument, patch);
  if (legacy) stripLegacyMcpManager(frameworkDocument);

  const mcpRaw: unknown = mcpDocument.toJS();
  const hasMcp = isRecord(mcpRaw) && Object.keys(mcpRaw).length > 0;
  const config = parseFrameworkConfig(frameworkDocument.toJS(), hasMcp ? mcpRaw : undefined);
  const raised = engineRangeRaisedOnSave(config, hasMcp);
  if (raised !== null) frameworkDocument.setIn(["engines", FRAMEWORK_NAME], raised);

  // No folding, so a long flow entry the save left alone stays on its line.
  const next: McpFiles = {
    framework:
      legacy || raised !== null ? frameworkDocument.toString({ lineWidth: 0 }) : files.framework,
    mcp:
      hasMcp || (files.mcp !== null && hasComment(mcpDocument))
        ? mcpDocument.toString({ lineWidth: 0 })
        : null,
  };
  const frameworkPath = companionFrameworkConfigPath(companionPath);
  const mcpPath = mcpConfigPathFor(frameworkPath);
  await commitMcpWrite({
    mcpPath,
    currentMcp: files.mcp,
    nextMcp: next.mcp,
    legacyMcp,
    writeFramework:
      next.framework === files.framework ? null : () => writeAtomic(frameworkPath, next.framework),
    restoreFramework: () => writeAtomic(frameworkPath, files.framework),
  });
  return snapshotOf(config, tokenOf(next));
}
