import type { RunOpenSpec } from "../../openspec-cli";
import {
  BUILTIN_WORKSPACE_ARTIFACTS,
  builtinWorkspaceArtifact,
  loadWorkflow,
  submitType,
  WORKFLOW_FILE,
  workflowArtifactName,
  workflowMode,
  type LoadWorkflowsOptions,
  type Workflow,
  type WorkflowProblem,
} from "../../workflow/declaration";
import type { ArtifactType } from "./artifact-type";
import { declaredArtifactType } from "./declared-type";
import { openspecArtifactType } from "./openspec-type";
import { workspaceArtifactType } from "./workspace-type";

/**
 * The artifact types Mate knows. The only module besides each type's own that names a type;
 * submit, publication, discovery and sync receive a type or ask here.
 */

/**
 * Every artifact type, the default first: OpenSpec, then those `workflow` declares and the
 * built-in workspace one it uses.
 */
export function artifactTypes(runner?: RunOpenSpec, workflow?: Workflow): ArtifactType[] {
  return [
    openspecArtifactType(runner),
    ...(workflow?.artifacts ?? []).map((type) => declaredArtifactType(type)),
    ...(workflow && !submitType(workflow) && !submitsOpenSpec(workflow)
      ? [workflowArtifactType(workflow, runner)]
      : []),
  ];
}

/** The type submit and publication use unless a caller passes one. */
export function defaultArtifactType(runner?: RunOpenSpec): ArtifactType {
  return artifactTypes(runner)[0]!;
}

/** The type `workflow` manages: declared type, built-in workspace pack, or OpenSpec default. */
export function workflowArtifactType(workflow: Workflow, runner?: RunOpenSpec): ArtifactType {
  const declared = submitType(workflow);
  if (declared) return declaredArtifactType(declared);
  if (workflowMode(workflow) === "workspace") {
    const builtin = builtinWorkspaceArtifact(workflowArtifactName(workflow));
    if (builtin) return workspaceArtifactType(builtin);
  }
  return defaultArtifactType(runner);
}

/** The type `workflow`'s submit handles: the declared one it names, else the built-in type. */
export function submitArtifactType(workflow: Workflow, runner?: RunOpenSpec): ArtifactType {
  return workflowArtifactType(workflow, runner);
}

/** All built-in workspace artifact types (`case-dossier`, `decision-record`, `document`). */
export function builtinWorkspaceArtifactTypes(): ArtifactType[] {
  return BUILTIN_WORKSPACE_ARTIFACTS.map((spec) => workspaceArtifactType(spec));
}

/** Whether `workflow`'s submit handles the built-in OpenSpec type, whose CLI can describe changes. */
export function submitsOpenSpec(workflow: Workflow): boolean {
  return workflowMode(workflow) === "delivery" && submitType(workflow) === undefined;
}

/** An invalid declaration as one message naming the file and each problem's key path. */
export function describeWorkflowProblems(problems: readonly WorkflowProblem[]): string {
  const lines = problems.map(
    (problem) => `  ${problem.path ? `${problem.path}: ` : ""}${problem.message}`,
  );
  return `${WORKFLOW_FILE} is invalid; fix it, then run this again.\n${lines.join("\n")}`;
}

/**
 * The type the companion's submit handles, from its workflow declaration; undefined
 * for the OpenSpec type and for a companion without a workflow. Throws on an invalid
 * declaration, naming each problem: a guess would submit or publish the wrong files.
 */
export async function declaredSubmitType(companionPath: string): Promise<ArtifactType | undefined> {
  return (await loadSubmitWorkflow(companionPath)).artifactType;
}

/**
 * The companion's valid workflow and the type its submit handles unless OpenSpec; throws as above.
 * `workflow: null` for a companion without a workflow.
 */
export async function loadSubmitWorkflow(
  companionPath: string,
  options: LoadWorkflowsOptions = {},
): Promise<{ workflow: Workflow | null; artifactType?: ArtifactType }> {
  const verdict = await loadWorkflow(companionPath, options);
  if (!verdict.ok) throw new Error(describeWorkflowProblems(verdict.problems));
  if (verdict.workflow === null) return { workflow: null };
  const { workflow } = verdict;
  return {
    workflow,
    ...(submitsOpenSpec(workflow) ? {} : { artifactType: submitArtifactType(workflow) }),
  };
}
