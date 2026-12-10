import fs from "node:fs/promises";
import path from "node:path";

import { version } from "../../../package.json";
import { runtimePiExtensionEntry } from "../../runtime/runtime-directory";
import {
  PROJECTION_YAML_FILE,
  computeProjectionStamp,
  readProjectionFile,
  writeProjectionPair,
} from "../../runtime/projection";
import {
  repoLocalDirName,
  repoLocalDirPath,
  repoLocalRegistryPath,
} from "../../runtime/repo-local";
import {
  RUNTIME_DOCUMENTS,
  documentRuntime,
  documents as recordedDocuments,
  readManifest,
  type RuntimeDocumentPath,
} from "../../runtime/runtime-document-manifest";
import { pathIsDirectory } from "../fs-utils";
import { LEGACY_TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES } from "../../tools/setup/retired-capabilities";
import {
  ensureWorkingRepoLocalExcludes,
  localDataNeeds,
  managedWorkingRepoExcludesPresent,
  reconcileWorkingRepoCapabilityExcludes,
  removeWorkingRepoLocalExcludes,
  workingRepoCapabilityExcludesPresent,
} from "../../tools/setup/working-repo-local-state";
import { companionLinkPresent, linkCompanion, unlinkCompanion } from "./projection-companion-link";
import {
  reconcileWorkingRepoClaudeCommandLinks,
  removeWorkingRepoClaudeCommandLinks,
} from "./projection-claude-commands";
import {
  reconcileWorkingRepoClaudeSkillLinks,
  removeWorkingRepoClaudeSkillLinks,
} from "./projection-claude-skills";
import {
  agyCopiesPresent,
  reconcileAgyCopies,
  removeAgyCopies,
  withdrawAgyCopies,
} from "./projection-agy-copies";
import {
  companionCopiesPresent,
  reconcileCompanionCopies,
  removeCompanionCopies,
  withdrawCompanionCopies,
} from "./projection-opencode-copies";
import {
  OPENSPEC_POINTER_EXCLUDE,
  OPENSPEC_POINTER_PATH,
  projectStorePointer,
  reconcileStorePointerExclude,
  removeStorePointer,
  removeStorePointerExclude,
  storePointerPresent,
} from "./projection-openspec-store";
import { buildProjection } from "./projection-record";
import {
  CLAUDE_WORKING_SETTINGS_PATH,
  LEGACY_TOKENSAVE_CLAUDE_MD_PATH,
  legacyTokensaveClaudeMdPresent,
  removeWorkingRepoClaudeSettings,
  stripTokensaveClaudeMdAppend,
  syncWorkingRepoClaudeAdditionalDirectories,
  workingRepoClaudeSettingsPresent,
} from "./projection-claude-entry";
import {
  CLAUDE_LOCAL_CONFIG_DOCUMENT,
  CLAUDE_MCP_DOCUMENT,
  CLAUDE_SETTINGS_DOCUMENT,
  OPENCODE_CONFIG_DOCUMENT,
  AGY_HOOKS_DOCUMENT,
  AGY_MCP_DOCUMENT,
  asWrite,
  isExternalDocument,
  placeRuntimeDocument,
  removeRuntimeDocument,
  trackedDocumentWarnings,
} from "./projection-runtime-documents";
import {
  piExtensionShimPresent,
  removePiExtensionShim,
  withdrawPiExtensionShim,
  writePiExtensionShim,
} from "./projection-pi-extension";
import {
  upsertRepoLocalCompanionPointer,
  upsertRepoLocalLinkedRepository,
  writeRepoLocalFrameworkConfig,
} from "./repo-local-store";
import {
  excludeRemovalReport,
  writeWithWarnings,
  type ProjectionEntry,
  type ProjectionInput,
  type ProjectionWriteReport,
  type ProjectionWriteState,
} from "./projection-types";
import { mergeWorkspaceDocument } from "./workspace-document";

const WORKSPACE_DOCUMENT_SUFFIX = ".mate.code-workspace";
/** Pre-rename document name; migrated by the `workspace-document` entry. */
const LEGACY_WORKSPACE_DOCUMENT_FILE = "workspace.code-workspace";

/**
 * The shared editor workspace document, inside the Projection Root. Named after
 * the repo root so the editor's window title (`<repo>.mate (Workspace)`) tells
 * repositories and worktrees apart.
 */
export function workspaceDocumentPath(repoPath: string): string {
  const name = path.basename(path.resolve(repoPath)) + WORKSPACE_DOCUMENT_SUFFIX;
  return path.join(repoLocalDirPath(repoPath), name);
}

/** Renames the legacy document to the named one when only the legacy file exists. */
async function migrateLegacyWorkspaceDocument(repoPath: string, target: string): Promise<void> {
  const legacy = path.join(repoLocalDirPath(repoPath), LEGACY_WORKSPACE_DOCUMENT_FILE);
  if ((await pathExists(target)) || !(await pathExists(legacy))) return;
  try {
    await fs.rename(legacy, target);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`could not rename ${legacy} to ${target}: ${reason}`, { cause: error });
  }
}

async function pathExists(candidatePath: string): Promise<boolean> {
  try {
    await fs.access(candidatePath);
    return true;
  } catch {
    return false;
  }
}

/** A newly declared runtime document needs an entry id here, or the build fails. */
const RUNTIME_DOCUMENT_ENTRY_IDS = {
  [CLAUDE_SETTINGS_DOCUMENT]: "claude-runtime-document",
  [CLAUDE_LOCAL_CONFIG_DOCUMENT]: "claude-local-mcp-document",
  [OPENCODE_CONFIG_DOCUMENT]: "opencode-runtime-document",
  [AGY_HOOKS_DOCUMENT]: "agy-hooks-document",
  [AGY_MCP_DOCUMENT]: "agy-mcp-document",
} as const satisfies Record<RuntimeDocumentPath, ProjectionEntry["id"]>;

/** Present when Mate recorded regions for it, not merely when the file exists. */
async function runtimeDocumentRecorded(repoPath: string, documentPath: string): Promise<boolean> {
  return recordedDocuments(await readManifest(repoPath)).includes(documentPath);
}

async function writeProjectionPairEntry(input: ProjectionInput): Promise<"written" | "current"> {
  const { companionPath, repository } = input;
  const resolvedCompanionPath = path.resolve(companionPath!);
  const registryContent = await fs
    .readFile(repoLocalRegistryPath(input.repoPath), "utf8")
    .catch(() => "");
  const stamp = computeProjectionStamp({ version, registryContent });

  /**
   * The stamp cannot see a re-pin: neither of its inputs — mate version,
   * repo-local registry — changes when a differently-linked companion is
   * resolved, so the projected companion is compared alongside it.
   */
  const existing = readProjectionFile(input.repoPath);
  if (
    existing?.stamp === stamp &&
    path.resolve(existing.projection.companionPath) === resolvedCompanionPath
  ) {
    return "current";
  }

  writeProjectionPair(input.repoPath, {
    stamp,
    projection: buildProjection(resolvedCompanionPath, repository!),
  });
  return "written";
}

/**
 * Places one rendered document and, when this pass wrote Mate's regions into a
 * file inside the repository, asks Git whether it tracks that file. Only a
 * write is worth the question: an unchanged document was reported when it was
 * written, and a removal puts no companion path into it.
 */
async function writeRuntimeDocumentEntry(
  input: ProjectionInput,
  documentPath: string,
): Promise<ProjectionWriteState | ProjectionWriteReport> {
  const placed = await placeRuntimeDocument(input.repoPath, documentPath, input.runtimeDocuments);
  const state = typeof placed === "string" ? placed : placed.state;
  const rendered = input.runtimeDocuments?.some((document) => document.path === documentPath);
  if (state !== "written" || !rendered || isExternalDocument(documentPath)) return placed;
  const repositoryId = input.repository?.id ?? path.basename(path.resolve(input.repoPath));
  return writeWithWarnings(
    placed,
    await trackedDocumentWarnings(input.repoPath, documentPath, repositoryId),
  );
}

/** Links a companion `.claude/` folder's entries when the companion allows Claude. */
async function writeClaudeLinkEntry(
  input: ProjectionInput,
  reconcile: typeof reconcileWorkingRepoClaudeSkillLinks,
): Promise<ProjectionWriteState | ProjectionWriteReport> {
  if (!input.config) return "skipped";
  const registeredCompanionPaths = input.globalConfigStore
    ? await input.globalConfigStore.list()
    : [];
  return reconcile(
    input.repoPath,
    input.companionPath ?? null,
    input.config.allowedAgents?.includes("claude") ?? false,
    registeredCompanionPaths,
  );
}

/**
 * Built on first use rather than at module evaluation: the catalogue reaches
 * modules that reach back for `project`, so nothing here may be needed before
 * its own module finishes loading.
 */
function buildEntries(): readonly ProjectionEntry[] {
  const localDir = repoLocalDirName();

  return [
    /**
     * First, always. Every scope below writes a path this block covers, so a
     * reader that races a write sees an excluded file rather than a tracked one.
     */
    {
      id: "git-excludes",
      kind: "merged",
      path: path.join(".git", "info", "exclude"),
      scopes: ["link", "session", "launch", "wrap"],
      write: async (input) =>
        (await ensureWorkingRepoLocalExcludes(input.repoPath)) ? "written" : "current",
      removal: {
        by: "self",
        remove: async (input) =>
          excludeRemovalReport(await removeWorkingRepoLocalExcludes(input.repoPath)),
      },
      present: managedWorkingRepoExcludesPresent,
    },
    {
      id: "projection-root",
      kind: "owned",
      path: localDir,
      scopes: ["link", "session", "workspace", "wrap"],
      write: async (input) => {
        const root = repoLocalDirPath(input.repoPath);
        if (await pathExists(root)) return "current";
        await fs.mkdir(root, { recursive: true });
        return "written";
      },
      removal: {
        by: "self",
        remove: async (input) => {
          const root = repoLocalDirPath(input.repoPath);
          if (!(await pathExists(root))) return "absent";
          await fs.rm(root, { recursive: true, force: true });
          return "removed";
        },
      },
    },
    /**
     * Directly after the root that holds it, so every scope that writes the
     * root also exposes the companion through it.
     */
    {
      id: "companion-link",
      kind: "owned",
      path: path.join(localDir, "companion"),
      scopes: ["link", "session", "wrap"],
      write: async (input) =>
        input.companionPath ? linkCompanion(input.repoPath, input.companionPath) : "skipped",
      degradable: true,
      removal: {
        by: "self",
        remove: (input) => unlinkCompanion(input.repoPath),
      },
      present: companionLinkPresent,
    },
    {
      id: "repo-local-framework",
      kind: "owned",
      path: path.join(localDir, "config", "framework.yaml"),
      scopes: ["link"],
      write: async (input) =>
        (await writeRepoLocalFrameworkConfig(input.repoPath)) ? "written" : "current",
      removal: { by: "entry", entry: "projection-root" },
    },
    {
      id: "repo-local-registry",
      kind: "owned",
      path: path.join(localDir, "config", "registry.yaml"),
      scopes: ["link"],
      write: async (input) => {
        if (!input.companionPath || !input.repository || !input.source) return "skipped";
        await upsertRepoLocalLinkedRepository(input.repoPath, input.repository);
        await upsertRepoLocalCompanionPointer(
          input.repoPath,
          input.companionPath,
          input.repository.id,
          input.source,
        );
        return "written";
      },
      removal: { by: "entry", entry: "projection-root" },
    },
    /** One entry, two files: the pair is written as a unit or not at all. */
    {
      id: "projection-pair",
      kind: "owned",
      path: path.join(localDir, PROJECTION_YAML_FILE),
      scopes: ["session", "wrap"],
      write: async (input) =>
        input.companionPath && input.repository ? writeProjectionPairEntry(input) : "skipped",
      removal: { by: "entry", entry: "projection-root" },
    },
    /**
     * The OpenSpec store pointer's exclusion, then the pointer: the line is on
     * disk before the file it hides. Its own line outside the managed block,
     * disjoint from `capability-excludes`, so neither strips the other's.
     */
    {
      id: "openspec-store-exclude",
      kind: "merged",
      path: path.join(".git", "info", "exclude"),
      scopes: ["session", "wrap"],
      write: (input) => reconcileStorePointerExclude(input.repoPath),
      degradable: true,
      removal: { by: "self", remove: (input) => removeStorePointerExclude(input.repoPath) },
      present: (repoPath) =>
        workingRepoCapabilityExcludesPresent(repoPath, [OPENSPEC_POINTER_EXCLUDE]),
    },
    /**
     * Degradable: without it OpenSpec still plans in the companion, it only
     * names no Working Repository edit root — and the wrapper says so.
     */
    {
      id: "openspec-store-pointer",
      kind: "owned",
      path: OPENSPEC_POINTER_PATH,
      scopes: ["session", "wrap"],
      write: async (input) =>
        input.companionPath ? projectStorePointer(input.repoPath, input.companionPath) : "skipped",
      degradable: true,
      removal: {
        by: "self",
        remove: (input) => removeStorePointer(input.repoPath),
        retains: "openspec-store-registration",
      },
      present: storePointerPresent,
    },
    {
      id: "claude-skill-links",
      kind: "merged",
      path: path.join(".claude", "skills"),
      scopes: ["wrap"],
      runtime: "claude",
      removeOnUnwrap: true,
      write: (input) => writeClaudeLinkEntry(input, reconcileWorkingRepoClaudeSkillLinks),
      removal: {
        by: "self",
        remove: (input) =>
          removeWorkingRepoClaudeSkillLinks(input.repoPath, input.registeredCompanionPaths ?? []),
      },
    },
    /**
     * A wrapped repository reaches its companion through
     * `permissions.additionalDirectories`, from which Claude loads no commands,
     * so the companion's commands must be linked in like the skills.
     */
    {
      id: "claude-command-links",
      kind: "merged",
      path: path.join(".claude", "commands"),
      scopes: ["wrap"],
      runtime: "claude",
      removeOnUnwrap: true,
      write: (input) => writeClaudeLinkEntry(input, reconcileWorkingRepoClaudeCommandLinks),
      removal: {
        by: "self",
        remove: (input) =>
          removeWorkingRepoClaudeCommandLinks(input.repoPath, input.registeredCompanionPaths ?? []),
      },
    },
    {
      id: "capability-excludes",
      kind: "merged",
      path: path.join(".git", "info", "exclude"),
      scopes: ["launch", "wrap"],
      write: async (input) => {
        if (!input.config) return "skipped";
        const desired = (await pathIsDirectory(path.join(input.repoPath, ".tokensave")))
          ? LEGACY_TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES
          : [];
        return (
          await reconcileWorkingRepoCapabilityExcludes(
            input.repoPath,
            desired,
            LEGACY_TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES,
            localDataNeeds(LEGACY_TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES),
          )
        ).changed
          ? "written"
          : "current";
      },
      removal: {
        by: "retained",
        because: "the Capability's local data is still in the Working Repository",
      },
      present: (repoPath) =>
        workingRepoCapabilityExcludesPresent(
          repoPath,
          LEGACY_TOKENSAVE_WORKING_REPO_EXCLUDE_ENTRIES,
        ),
    },
    {
      id: "claude-working-settings",
      kind: "merged",
      path: CLAUDE_WORKING_SETTINGS_PATH,
      scopes: ["launch", "wrap"],
      runtime: "claude",
      write: async (input) =>
        input.companionPath
          ? syncWorkingRepoClaudeAdditionalDirectories(
              input.repoPath,
              input.companionPath,
              input.globalConfigStore,
            )
          : "skipped",
      removal: {
        by: "self",
        remove: (input) =>
          removeWorkingRepoClaudeSettings(input.repoPath, input.registeredCompanionPaths ?? []),
      },
      present: workingRepoClaudeSettingsPresent,
    },
    /**
     * Removal-only: Mate never writes this block, an external installer does.
     * Its `write` is the same strip, so a launch or a wrap heals a repository
     * the installer touched without waiting for a cleanup.
     */
    {
      id: "legacy-tokensave-claude-md",
      kind: "merged",
      path: LEGACY_TOKENSAVE_CLAUDE_MD_PATH,
      scopes: ["launch", "wrap"],
      write: async (input) =>
        (await stripTokensaveClaudeMdAppend(input.repoPath)) === "removed" ? "written" : "current",
      removal: { by: "self", remove: (input) => stripTokensaveClaudeMdAppend(input.repoPath) },
      present: legacyTokensaveClaudeMdPresent,
    },
    {
      id: "workspace-document",
      kind: "owned",
      // Report label only: the real name depends on the repo root, see `present`.
      path: path.join(localDir, `<repo>${WORKSPACE_DOCUMENT_SUFFIX}`),
      scopes: ["workspace"],
      write: async (input) => {
        const companionPaths =
          input.workspaceCompanionPaths ?? (input.companionPath ? [input.companionPath] : []);
        if (companionPaths.length === 0) return "skipped";
        const target = workspaceDocumentPath(input.repoPath);
        await migrateLegacyWorkspaceDocument(input.repoPath, target);
        const existing = await fs.readFile(target, "utf8").catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        const merge = mergeWorkspaceDocument({
          existing,
          documentDir: path.dirname(target),
          folders: [input.repoPath, ...companionPaths],
        });
        if (merge.kind === "invalid") throw new Error(merge.problem);
        if (merge.kind === "unchanged") return "current";
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, merge.text, "utf8");
        return "written";
      },
      removal: { by: "entry", entry: "projection-root" },
      present: (repoPath) => pathExists(workspaceDocumentPath(repoPath)),
    },
    /**
     * Last: the documents an Agent Runtime discovers on its own. One declaration
     * per destination, all three placing a value some Runtime Surface rendered —
     * no format knowledge reaches this catalogue.
     *
     * A launch renders them again, because every value here is pinned to the
     * mate that wrote it — the OpenCode plugin package's version, the plugin
     * root the Claude hook commands name — and a repository wrapped once would
     * otherwise keep the pins of whichever release wrapped it. Re-rendering is
     * reconciliation, not an append: `placeRuntimeDocument` withdraws what the
     * previous pass recorded before applying this one's, and a pass that
     * supplied no render at all claims nothing and leaves the record standing.
     *
     * The `launch` scope declares them so `mate working cleanup` reaches them
     * and so a launch answers for a destination it finds recorded, but a launch
     * renders nothing for them: a Managed Session is refused in a wrapped
     * repository, so the only pass that ever places one is `mate wrap`.
     */
    /**
     * Removal-only, like the legacy CLAUDE.md append: releases before local
     * scope projected the companion's MCP servers here, and a server left in
     * `.mcp.json` would sit "pending approval" forever beside the live local
     * one. Its `write` is the same strip, so a re-wrap heals a repository an
     * older mate wrapped without waiting for a cleanup.
     */
    {
      id: "mcp-runtime-document",
      kind: "merged",
      path: CLAUDE_MCP_DOCUMENT,
      scopes: ["launch", "wrap"],
      runtime: "claude",
      write: async (input) =>
        asWrite(await removeRuntimeDocument(input.repoPath, CLAUDE_MCP_DOCUMENT)),
      removal: {
        by: "self",
        remove: (input) => removeRuntimeDocument(input.repoPath, CLAUDE_MCP_DOCUMENT),
      },
      present: (repoPath) => runtimeDocumentRecorded(repoPath, CLAUDE_MCP_DOCUMENT),
    },
    ...RUNTIME_DOCUMENTS.map((documentPath) => ({
      id: RUNTIME_DOCUMENT_ENTRY_IDS[documentPath],
      kind: "merged" as const,
      path: documentPath.split("/").join(path.sep),
      scopes: ["launch", "wrap"] as const,
      runtime: documentRuntime(documentPath),
      write: (input: ProjectionInput) => writeRuntimeDocumentEntry(input, documentPath),
      removal: {
        by: "self" as const,
        remove: (input: { repoPath: string }) =>
          removeRuntimeDocument(input.repoPath, documentPath),
      },
      present: (repoPath: string) => runtimeDocumentRecorded(repoPath, documentPath),
    })),
    /**
     * pi discovers `.pi/extensions/mate.ts` by itself once the user trusts the
     * project, so the shim is one file that re-exports the runtime directory's
     * extension; a companion that dropped pi has the shim withdrawn. Placed
     * before the OpenCode copies, which stay the last entry of the pass.
     */
    {
      id: "pi-extension-shim",
      kind: "owned",
      path: path.join(".pi", "extensions", "mate.ts"),
      scopes: ["wrap"],
      runtime: "pi",
      removeOnUnwrap: true,
      write: async (input) => {
        if (!input.config || !input.companionPath) return "skipped";
        return (input.config.allowedAgents?.includes("pi") ?? false)
          ? writePiExtensionShim(input.repoPath, runtimePiExtensionEntry())
          : withdrawPiExtensionShim(input.repoPath);
      },
      removal: { by: "self", remove: (input) => removePiExtensionShim(input.repoPath) },
      present: piExtensionShimPresent,
    },
    /**
     * Antigravity CLI reads rules and skills only inside the repository: the
     * companion rule and the companion's `.agents/skills/` arrive as owned
     * copies; a companion that dropped `agy` has them withdrawn.
     */
    {
      id: "agy-companion-copies",
      kind: "merged",
      path: ".agents",
      scopes: ["wrap"],
      runtime: "agy",
      removeOnUnwrap: true,
      write: async (input) => {
        if (!input.config || !input.companionPath) return "skipped";
        return (input.config.allowedAgents?.includes("agy") ?? false)
          ? reconcileAgyCopies({ ...input, companionPath: input.companionPath })
          : withdrawAgyCopies(input.repoPath);
      },
      removal: { by: "self", remove: (input) => removeAgyCopies(input.repoPath) },
      present: agyCopiesPresent,
    },
    /**
     * After the OpenCode document, so its copies arrive once the document that
     * loads them is in place. A companion that dropped OpenCode has the copies
     * an earlier wrap made withdrawn; the outcome names each copy written or
     * withdrawn and warns about shadowed and locally edited ones.
     */
    {
      id: "opencode-companion-copies",
      kind: "merged",
      path: ".opencode",
      scopes: ["wrap"],
      runtime: "opencode",
      removeOnUnwrap: true,
      write: async (input) => {
        if (!input.config || !input.companionPath) return "skipped";
        return (input.config.allowedAgents?.includes("opencode") ?? false)
          ? reconcileCompanionCopies(input.repoPath, input.companionPath)
          : withdrawCompanionCopies(input.repoPath);
      },
      removal: { by: "self", remove: (input) => removeCompanionCopies(input.repoPath) },
      present: companionCopiesPresent,
    },
  ];
}

let entries: readonly ProjectionEntry[] | null = null;

export function projectionEntries(): readonly ProjectionEntry[] {
  entries ??= buildEntries();
  return entries;
}
