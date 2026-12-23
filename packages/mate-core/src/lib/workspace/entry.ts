import {
  ARCHIVE_ONLY_HOOK,
  BUILTIN_ARTIFACT_TYPE,
  DEFAULT_PATH,
  namedPathFile,
  submitType,
  type DeclaredArtifactType,
  type Workflow,
  type WorkflowReview,
  type WorkflowStage,
} from "../workflow/declaration";
import { changeFolders } from "../../runtime/workflow/change-folders";
import { defaultLabel, isBuiltinType, WORKSPACE_MODE } from "./declaration";

/** `workspace`: a workflow of the host application. `delivery`: a Delivery Path of mate. */
export type WorkflowMode = typeof WORKSPACE_MODE | "delivery";

/** An artifact type as its file declares it. */
export interface WorkflowLayout {
  /** Folder template of an active work item, holding `{name}`. */
  change: string;
  /** Folder template of an archived work item, holding `{id}`. */
  archive?: string;
  published: string[];
  /** Whether mate runs a hook for the type; what the hook is stays with mate. */
  hasHooks: boolean;
}

/** A usable workflow of a companion as plain data. */
export interface WorkflowEntry {
  /** Unique in its catalog. */
  id: string;
  label: string;
  description?: string;
  /** What one work item is called, such as `Case`. */
  itemLabel: string;
  mode: WorkflowMode;
  /** Name of the artifact type; `openspec` for mate's built-in one. */
  artifact: string;
  /** Companion-relative path of the declaration; null for the built-in Delivery Path. */
  file: string | null;
  stages: WorkflowStage[];
  /** The reviewable files in review order, relative to a work item's folder; none for `openspec`. */
  reviews: WorkflowReview[];
  /** Companion-relative folder that holds one folder per active work item. */
  itemFolder: string;
  /** Absent for a built-in artifact type. */
  layout?: WorkflowLayout;
  warnings: string[];
}

function layoutOf(type: DeclaredArtifactType, mode: WorkflowMode): WorkflowLayout {
  return {
    change: type.change,
    ...(type.archive === undefined ? {} : { archive: type.archive }),
    published: [...type.published],
    hasHooks: mode === "delivery",
  };
}

export function entryOf(workflow: Workflow, id: string, mode: WorkflowMode): WorkflowEntry {
  const type = submitType(workflow);
  const declared = type && !(mode === WORKSPACE_MODE && isBuiltinType(type.name));
  return {
    id,
    label: workflow.label ?? (workflow.file === null ? "OpenSpec Delivery" : defaultLabel(id)),
    ...(workflow.description === undefined ? {} : { description: workflow.description }),
    itemLabel: workflow.itemLabel ?? "Change",
    mode,
    artifact: workflow.submitArtifact,
    file: workflow.file,
    stages: structuredClone(workflow.stages),
    reviews: structuredClone(type?.reviews ?? []),
    itemFolder: changeFolders(workflow).source,
    ...(declared ? { layout: layoutOf(type, mode) } : {}),
    warnings: [...workflow.warnings],
  };
}

export const submitsOpenSpec = (entry: WorkflowEntry): boolean =>
  entry.mode === "delivery" && entry.artifact === BUILTIN_ARTIFACT_TYPE;

/** The name mate gives the path of a `delivery` entry. */
export const pathNameOf = (entry: WorkflowEntry): string =>
  entry.mode === "delivery" && entry.file === namedPathFile(entry.id) ? entry.id : DEFAULT_PATH;

/** The workflow of `entry` as far as finding its work items needs it; its type runs no hook. */
export function workflowOfEntry(entry: WorkflowEntry): Workflow {
  const type: DeclaredArtifactType = {
    name: entry.artifact,
    change: `${entry.itemFolder}/{name}/`,
    published: [],
    reviews: structuredClone(entry.reviews),
    hooks: { apply: { builtin: ARCHIVE_ONLY_HOOK } },
  };
  return {
    file: entry.file,
    stages: structuredClone(entry.stages),
    artifacts: submitsOpenSpec(entry) ? [] : [type],
    submitArtifact: entry.artifact,
    warnings: [],
  };
}
