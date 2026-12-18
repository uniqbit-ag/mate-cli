import fs from "node:fs/promises";
import path from "node:path";

import { LEGACY_TOKENSAVE_CLAUDE_MD_MARKER } from "../../tools/setup/retired-capabilities";
import { cutFromMarker } from "../../tools/setup/providers/agent-file-sections";
import {
  filterClaudeHookGroups,
  isManagedHookGroup,
  removeManagedHookGroups,
  serializeClaudeSettings,
  type ClaudeHookGroup,
  type ClaudeSettings,
} from "../../tools/setup/providers/claude-format";
import { isMateOwnedHookGroup } from "../../tools/setup/providers/claude-plugin-hooks";
import { repoDestination } from "../../runtime/repo-destination";
import { CLAUDE_SETTINGS_DOCUMENT } from "../../runtime/runtime-document-manifest";
import { readWrapState, type WrapState } from "../../runtime/wrap-state";
import { writeAtomic } from "../../runtime/write-atomic";
import { pruneEmptyAncestors } from "../../tools/setup/utils";
import { GlobalConfigStore } from "./global-config-store";
import {
  removalWithWarnings,
  type ProjectionRemovalReport,
  type ProjectionWriteReport,
} from "./projection-types";

export const CLAUDE_WORKING_SETTINGS_PATH = path.join(".claude", "settings.local.json");
export const LEGACY_TOKENSAVE_CLAUDE_MD_PATH = "CLAUDE.md";

function settingsPath(repoPath: string): { path: string; root: string } | { warning: string } {
  return repoDestination(repoPath, CLAUDE_SETTINGS_DOCUMENT);
}

async function readClaudeMd(repoPath: string): Promise<{ path: string; content: string } | null> {
  const destination = repoDestination(repoPath, LEGACY_TOKENSAVE_CLAUDE_MD_PATH);
  if ("warning" in destination) return null;
  const stat = await fs.lstat(destination.path).catch(() => null);
  if (!stat?.isFile()) return null;
  const content = await readRaw(destination.path);
  return content === null ? null : { path: destination.path, content };
}

async function readRaw(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch {
    return null;
  }
}

function parseSettings(
  raw: string | null,
  target: string,
): { settings: ClaudeSettings } | { warning: string } {
  if (raw === null) return { settings: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return { warning: `${target} is not valid JSON; refusing to rewrite it` };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { warning: `${target} is not a JSON object; refusing to rewrite it` };
  }
  return { settings: parsed as ClaudeSettings };
}

function isForeignManagedHookGroup(group: ClaudeHookGroup, wrap: WrapState): boolean {
  return (
    !isMateOwnedHookGroup(group) && !wrap.carriesClaudeHookGroup(group) && isManagedHookGroup(group)
  );
}

function withoutForeignManagedHookGroups(
  settings: ClaudeSettings,
  wrap: WrapState,
): ClaudeSettings {
  const hooks = filterClaudeHookGroups(
    settings.hooks ?? {},
    (group) => !isForeignManagedHookGroup(group, wrap),
  );
  const next = { ...settings };
  if (Object.keys(hooks).length > 0) next.hooks = hooks;
  else delete next.hooks;
  return next;
}

/**
 * Reconciles `permissions.additionalDirectories` so the active companion is
 * reachable and no other registered companion lingers, and strips hook groups
 * earlier releases wrote here. Everything else in the document is preserved
 * byte-for-byte: an unchanged document is not rewritten, so `current` really
 * means untouched.
 */
export async function syncWorkingRepoClaudeAdditionalDirectories(
  repoPath: string,
  companionPath: string,
  globalConfigStore: GlobalConfigStore = new GlobalConfigStore(),
): Promise<"written" | "current" | ProjectionWriteReport> {
  const destination = settingsPath(repoPath);
  if ("warning" in destination) return { state: "skipped", warnings: [destination.warning] };
  const target = destination.path;
  const raw = await readRaw(target);
  const parsed = parseSettings(raw, target);
  if ("warning" in parsed) return { state: "skipped", warnings: [parsed.warning] };
  const existing = withoutForeignManagedHookGroups(parsed.settings, await readWrapState(repoPath));
  const permissions = { ...existing.permissions };
  const existingAdditionalDirectories = Array.isArray(permissions.additionalDirectories)
    ? permissions.additionalDirectories
    : [];
  const registeredCompanionPaths = new Set(
    (await globalConfigStore.list()).map((registeredCompanionPath) =>
      path.resolve(registeredCompanionPath),
    ),
  );
  const resolvedCompanionPath = path.resolve(companionPath);
  const additionalDirectories = Array.from(
    new Set(
      existingAdditionalDirectories
        .map((directory) => path.resolve(directory))
        .filter(
          (directory) =>
            !registeredCompanionPaths.has(directory) || directory === resolvedCompanionPath,
        )
        .concat(resolvedCompanionPath),
    ),
  );

  const next = serializeClaudeSettings({
    ...existing,
    permissions: {
      ...permissions,
      additionalDirectories,
    },
  });
  if (next === raw) return "current";

  await fs.mkdir(path.dirname(target), { recursive: true });
  /** A rename replaces a symlinked leaf instead of writing through it. */
  await writeAtomic(target, next);
  return "written";
}

/**
 * Strips Mate's entries and leaves the document Mate found. A document carrying
 * none of them is not rewritten at all, so its formatting survives; a document
 * left empty is deleted along with any directory Mate created to hold it.
 */
export async function removeWorkingRepoClaudeSettings(
  repoPath: string,
  registeredCompanionPaths: string[] = [],
): Promise<"removed" | "absent" | ProjectionRemovalReport> {
  const destination = settingsPath(repoPath);
  if ("warning" in destination) return removalWithWarnings("absent", [destination.warning]);
  const target = destination.path;
  const raw = await readRaw(target);
  if (raw === null) return "absent";

  const parsed = parseSettings(raw, target);
  if ("warning" in parsed) return removalWithWarnings("absent", [parsed.warning]);
  const existing = parsed.settings;
  const settings = removeManagedHookGroups(existing);
  const permissions = { ...settings.permissions };
  const managedPaths = new Set(
    registeredCompanionPaths.map((candidate) => path.resolve(candidate)),
  );
  const currentDirectories = Array.isArray(permissions.additionalDirectories)
    ? permissions.additionalDirectories
    : [];
  const additionalDirectories = currentDirectories.filter(
    (candidate) => !managedPaths.has(path.resolve(candidate)),
  );
  if (additionalDirectories.length > 0) {
    permissions.additionalDirectories = additionalDirectories;
  } else {
    delete permissions.additionalDirectories;
  }
  if (Object.keys(permissions).length > 0) {
    settings.permissions = permissions;
  } else {
    delete settings.permissions;
  }

  if (JSON.stringify(settings) === JSON.stringify(existing)) return "absent";
  if (Object.keys(settings).length === 0) {
    await fs.unlink(target);
    await pruneEmptyAncestors(path.dirname(target), destination.root);
    return "removed";
  }
  await writeAtomic(target, serializeClaudeSettings(settings));
  return "removed";
}

/** Present when Mate's own key is in the document, not merely when it exists. */
export async function workingRepoClaudeSettingsPresent(repoPath: string): Promise<boolean> {
  const destination = settingsPath(repoPath);
  if ("warning" in destination) return false;
  const parsed = parseSettings(await readRaw(destination.path), destination.path);
  return "settings" in parsed && Array.isArray(parsed.settings.permissions?.additionalDirectories);
}

/** The TokenSave installer appends a block to a Working Repository's `CLAUDE.md`. */
export async function stripTokensaveClaudeMdAppend(
  repoPath: string,
): Promise<"removed" | "absent"> {
  const claudeMd = await readClaudeMd(repoPath);
  if (claudeMd === null) return "absent";

  const stripped = cutFromMarker(claudeMd.content, LEGACY_TOKENSAVE_CLAUDE_MD_MARKER);
  if (stripped === claudeMd.content) return "absent";
  if (stripped.length > 0) {
    await writeAtomic(claudeMd.path, stripped);
  } else {
    await fs.unlink(claudeMd.path);
  }
  return "removed";
}

export async function legacyTokensaveClaudeMdPresent(repoPath: string): Promise<boolean> {
  const claudeMd = await readClaudeMd(repoPath);
  return claudeMd !== null && claudeMd.content.includes(LEGACY_TOKENSAVE_CLAUDE_MD_MARKER);
}
