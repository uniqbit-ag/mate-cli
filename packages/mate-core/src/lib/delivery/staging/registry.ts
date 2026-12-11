import type { RunOpenSpec } from "../../openspec-cli";
import {
  BUILTIN_ARTIFACT_TYPE,
  loadWorkflows,
  submitType,
  type Workflow,
  type WorkflowPaths,
  type WorkflowProblem,
} from "../../workflow/declaration";
import type { ArtifactType } from "./artifact-type";
import { declaredArtifactType } from "./declared-type";
import { openspecArtifactType } from "./openspec-type";

/**
 * The artifact types Mate knows. The only module besides each type's own that names a type;
 * submit, publication, discovery and sync receive a type or ask here.
 */

/**
 * Every artifact type, the default first: OpenSpec, the only built-in one, then those
 * `workflow` declares.
 */
export function artifactTypes(runner?: RunOpenSpec, workflow?: Workflow): ArtifactType[] {
  return [
    openspecArtifactType(runner),
    ...(workflow?.artifacts ?? []).map((type) => declaredArtifactType(type)),
  ];
}

/** The type submit and publication use unless a caller passes one. */
export function defaultArtifactType(runner?: RunOpenSpec): ArtifactType {
  return artifactTypes(runner)[0]!;
}

/** The type `workflow`'s submit handles: the declared one it names, else the built-in type. */
export function submitArtifactType(workflow: Workflow, runner?: RunOpenSpec): ArtifactType {
  const declared = submitType(workflow);
  return declared ? declaredArtifactType(declared) : defaultArtifactType(runner);
}

/** Whether `workflow`'s submit handles the built-in OpenSpec type, whose CLI can describe changes. */
export function submitsOpenSpec(workflow: Workflow): boolean {
  return submitType(workflow) === undefined;
}

/** An invalid declaration as one message naming the file and each problem's key path. */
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
  for (const workflow of [paths.default, ...paths.named.values()]) {
    const declared = submitType(workflow);
    const name = declared?.name ?? BUILTIN_ARTIFACT_TYPE;
    if (!types.has(name)) types.set(name, declared ? declaredArtifactType(declared) : undefined);
  }
  return [...types.values()];
}

/**
 * The companion's valid Delivery Paths and every type their submit stages handle, the default
 * path's first; `paths: null` and no type for a companion without a workflow. Throws on an
 * invalid declaration, naming each problem: a guess would submit or publish the wrong files.
 */
export async function loadSubmitPaths(
  companionPath: string,
): Promise<{ paths: WorkflowPaths | null; types: SubmitType[] }> {
  const verdict = await loadWorkflows(companionPath);
  if (!verdict.ok) throw new Error(describeWorkflowProblems(verdict.file, verdict.problems));
  if (verdict.paths === null) return { paths: null, types: [] };
  return { paths: verdict.paths, types: submitTypesOf(verdict.paths) };
}
