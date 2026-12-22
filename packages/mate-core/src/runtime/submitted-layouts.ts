import { companionHasOpenSpec } from "./policy";
import type { SubmittedLayout } from "./submitted-arrivals";
import {
  declaredChangeFolders,
  isChangeFolderName,
  OPENSPEC_CHANGE_FOLDERS,
  type ChangeFolders,
} from "./workflow/change-folders";
import { loadWorkflow } from "./workflow/declaration";

const ANCHOR = /^\d{4}-\d{2}-\d{2}-(.+)$/;

/** Where an artifact type, named `trailer`, keeps submitted folders and archives. */
export function layoutOf(folders: ChangeFolders, trailer: string): SubmittedLayout {
  return {
    source: folders.source,
    ...(folders.archiveRoot === undefined ? { trailer } : { archiveRoot: folders.archiveRoot }),
    recordName: (id) => {
      const name = ANCHOR.exec(id)?.[1];
      return name !== undefined && isChangeFolderName(OPENSPEC_CHANGE_FOLDERS, name) ? name : null;
    },
  };
}

/**
 * The folders of the companion's artifact types, as the arrival check reads them: the built-in
 * type's, then those its workflow declares. An invalid declaration leaves the built-in type; a
 * companion without a workflow, or without OpenSpec, has none.
 */
export async function submittedLayouts(companionPath: string): Promise<SubmittedLayout[]> {
  const verdict = await loadWorkflow(companionPath).catch(() => null);
  const openspec = companionHasOpenSpec(companionPath)
    ? [layoutOf(OPENSPEC_CHANGE_FOLDERS, "openspec")]
    : [];
  if (!verdict?.ok) return openspec;
  if (verdict.workflow === null) return [];
  return [
    ...openspec,
    ...verdict.workflow.artifacts.map((type) => layoutOf(declaredChangeFolders(type), type.name)),
  ];
}
