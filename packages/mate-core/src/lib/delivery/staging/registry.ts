import { OPENSPEC_CHANGE_LAYOUT, type ChangeLayout } from "../../change-layout";
import type { RunOpenSpec } from "../../openspec-cli";
import {
  BUILTIN_ARTIFACT_TYPE,
  loadWorkflows,
  pathWorkflows,
  readWorkflows,
  submitType,
  type Workflow,
  type WorkflowPaths,
  type WorkflowProblem,
} from "../../workflow/declaration";
import type { ArtifactType } from "./artifact-type";
import { declaredArtifactType } from "./declared-type";
import { openspecArtifactType } from "./openspec-type";

/** Every artifact type, the default first: OpenSpec, then those `workflow` declares. */
export function artifactTypes(runner?: RunOpenSpec, workflow?: Workflow): ArtifactType[] {
  return [
    openspecArtifactType(runner),
    ...(workflow?.artifacts ?? []).map((type) => declaredArtifactType(type)),
  ];
}

export function defaultArtifactType(runner?: RunOpenSpec): ArtifactType {
  return artifactTypes(runner)[0]!;
}

/** The type `workflow`'s submit handles: the declared one it names, else the built-in type. */
export function submitArtifactType(workflow: Workflow, runner?: RunOpenSpec): ArtifactType {
  const declared = submitType(workflow);
  return declared ? declaredArtifactType(declared) : defaultArtifactType(runner);
}

export function submitsOpenSpec(workflow: Workflow): boolean {
  return submitType(workflow) === undefined;
}

export function describeWorkflowProblems(
  file: string,
  problems: readonly WorkflowProblem[],
): string {
  const lines = problems.map(
    (problem) => `  ${problem.path ? `${problem.path}: ` : ""}${problem.message}`,
  );
  return `${file} is invalid; fix it, then run this again.\n${lines.join("\n")}`;
}

/** A type a path's submit handles; undefined for the built-in type, built with the caller's runner. */
export type SubmitType = ArtifactType | undefined;

/** Every type a path's submit handles, the default path's first. */
export function submitTypesOf(paths: WorkflowPaths): SubmitType[] {
  const types = new Map<string, SubmitType>();
  for (const workflow of pathWorkflows(paths)) {
    const declared = submitType(workflow);
    const name = declared?.name ?? BUILTIN_ARTIFACT_TYPE;
    if (!types.has(name)) types.set(name, declared ? declaredArtifactType(declared) : undefined);
  }
  return [...types.values()];
}

/**
 * Where the companion's changes live, the default path's type first and the built-in type always
 * among them; the built-in type alone without a valid workflow.
 */
export function changeLayoutsOf(companionPath: string): ChangeLayout[] {
  const verdict = readWorkflows(companionPath);
  const types = verdict.ok && verdict.paths ? submitTypesOf(verdict.paths) : [];
  const layouts = types.map((type): ChangeLayout => type ?? OPENSPEC_CHANGE_LAYOUT);
  return layouts.includes(OPENSPEC_CHANGE_LAYOUT) ? layouts : [...layouts, OPENSPEC_CHANGE_LAYOUT];
}

/**
 * The companion's valid Delivery Paths and every type their submit stages handle, the default
 * path's first; `paths: null` and no type for a companion without a workflow. Throws on an
 * invalid declaration, naming each problem.
 */
export async function loadSubmitPaths(
  companionPath: string,
): Promise<{ paths: WorkflowPaths | null; types: SubmitType[] }> {
  const verdict = await loadWorkflows(companionPath);
  if (!verdict.ok) throw new Error(describeWorkflowProblems(verdict.file, verdict.problems));
  if (verdict.paths === null) return { paths: null, types: [] };
  return { paths: verdict.paths, types: submitTypesOf(verdict.paths) };
}

export { layoutOf, submittedLayouts } from "../../../runtime/submitted-layouts";
