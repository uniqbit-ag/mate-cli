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
import { errorMessage } from "../../runtime/error-message";
import { errnoCode } from "../../runtime/errno";

const WORKSPACE_DOCUMENT_SUFFIX = ".mate.code-workspace";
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

async function migrateLegacyWorkspaceDocument(repoPath: string, target: string): Promise<void> {
  const legacy = path.join(repoLocalDirPath(repoPath), LEGACY_WORKSPACE_DOCUMENT_FILE);
  if ((await pathExists(target)) || !(await pathExists(legacy))) return;
  try {
    await fs.rename(legacy, target);
  } catch (error) {
    const reason = errorMessage(error);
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

const RUNTIME_DOCUMENT_ENTRY_IDS = {
  [CLAUDE_SETTINGS_DOCUMENT]: "claude-runtime-document",
  [CLAUDE_LOCAL_CONFIG_DOCUMENT]: "claude-local-mcp-document",
  [OPENCODE_CONFIG_DOCUMENT]: "opencode-runtime-document",
  [AGY_HOOKS_DOCUMENT]: "agy-hooks-document",
  [AGY_MCP_DOCUMENT]: "agy-mcp-document",
} as const satisfies Record<RuntimeDocumentPath, ProjectionEntry["id"]>;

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

function buildEntries(): readonly ProjectionEntry[] {
  const localDir = repoLocalDirName();

  return [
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
    {
      id: "projection-pair",
      kind: "owned",
      path: path.join(localDir, PROJECTION_YAML_FILE),
      scopes: ["session", "wrap"],
      write: async (input) =>
        input.companionPath && input.repository ? writeProjectionPairEntry(input) : "skipped",
      removal: { by: "entry", entry: "projection-root" },
    },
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
      path: path.join(localDir, `<repo>${WORKSPACE_DOCUMENT_SUFFIX}`),
      scopes: ["workspace"],
      write: async (input) => {
        const companionPaths =
          input.workspaceCompanionPaths ?? (input.companionPath ? [input.companionPath] : []);
        if (companionPaths.length === 0) return "skipped";
        const target = workspaceDocumentPath(input.repoPath);
        await migrateLegacyWorkspaceDocument(input.repoPath, target);
        const existing = await fs.readFile(target, "utf8").catch((error: unknown) => {
          if (errnoCode(error) === "ENOENT") return null;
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
    /** pi discovers `.pi/extensions/mate.ts` by itself once the user trusts the project. */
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
