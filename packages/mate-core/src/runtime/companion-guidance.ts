import path from "node:path";

import { FRAMEWORK_NAME } from "./framework";
import { REPORT_KINDS, SUBJECT_TYPES } from "./friction-vocabulary";
import { GUIDANCE_FILE_VERSION, type MateGuidanceFile } from "./guidance";
import { readWorkflows } from "./workflow/declaration";
import {
  pathNames,
  workflowOf,
  WORKFLOW_FILE,
  type DeclaredArtifactType,
  type Workflow,
} from "./workflow/workflow";

/**
 * The guidance builders, on the session-runtime side of core.
 *
 * They live here rather than under `playbooks/` because a hook shim and the
 * OpenCode plugin both have to build guidance without a launch, and both may
 * only reach `runtime/` — the import-isolation tests enforce that. What kept
 * them out was a single resolved default, `getWrapperBinPath()`; taking the
 * path as data instead makes the whole set pure. `playbooks/companion-guidance`
 * still supplies that default for the framework-side callers.
 */

/**
 * What guidance actually reads off a launch context. Structurally satisfied by
 * `AdapterContext`, so a launch passes its own context unchanged, and equally
 * by a value composed from the projection.
 */
export interface GuidanceCapability {
  name: string;
}

export interface GuidanceContext {
  companionPath: string;
  repository?: { id: string; path: string };
  capabilities?: GuidanceCapability[];
  /**
   * Whether the companion's secret guardrails are active. Absent means active:
   * a caller that cannot tell never drops the rule.
   */
  secretGuardrails?: boolean;
  /** The artifact types the companion's workflow declares; each gets its reading rule. */
  artifactTypes?: readonly GuidanceArtifactType[];
  /** The skill stages the companion declares; absent when it declares none. */
  stages?: readonly GuidanceStage[];
  /** Every Delivery Path, `default` first; absent without named paths. */
  paths?: readonly GuidancePath[];
}

/** A Delivery Path as guidance names it; `stages` as for the default path's rule. */
export interface GuidancePath {
  name: string;
  label: string;
  /** Companion-relative; null for the built-in default. */
  file: string | null;
  stages?: GuidanceStage[];
}

/** The paths of a declared artifact type its reading rule is built from. */
export type GuidanceArtifactType = Pick<
  DeclaredArtifactType,
  "name" | "change" | "published" | "archive"
>;

/** A declared stage as the rule names it: its id, its skills in order, or that people review. */
export interface GuidanceStage {
  id: string;
  steps: string[];
  review?: true;
  optional?: true;
}

export interface DeclaredGuidance {
  artifactTypes: GuidanceArtifactType[];
  stages?: GuidanceStage[];
  paths?: GuidancePath[];
}

/**
 * A path's stages when one runs a skill of the companion's own; Mate's stage skills report
 * themselves, so a path of those alone needs no rule.
 */
function stagesOf(workflow: Workflow): GuidanceStage[] | undefined {
  const { stages } = workflow;
  const ownSkills = stages.some(
    (stage) => stage.kind === "skill" && stage.steps.some((step) => !step.own),
  );
  if (!ownSkills) return undefined;
  return stages.map((stage) => ({
    id: stage.id,
    steps: stage.kind === "skill" ? stage.steps.map((step) => step.skill) : [],
    ...(stage.kind === "review" ? { review: true as const } : {}),
    ...(stage.optional ? { optional: true as const } : {}),
  }));
}

/**
 * What `companionPath`'s workflow adds to the guidance: its artifact types, the default path's
 * stages when they need a rule, and every path when it has named ones. An invalid declaration
 * adds nothing, which keeps the built-in rules alone; the session banner names its problems. A
 * companion without a workflow adds nothing.
 */
export function declaredGuidance(companionPath: string): DeclaredGuidance {
  const verdict = readWorkflows(companionPath);
  // Invalid, or no workflow at all: nothing to add.
  if (!verdict.ok || verdict.paths === null) return { artifactTypes: [] };
  const { paths } = verdict;
  const stages = stagesOf(paths.default);
  const guidance: DeclaredGuidance = {
    artifactTypes: paths.default.artifacts,
    ...(stages ? { stages } : {}),
  };
  if (paths.named.size === 0) return guidance;
  return {
    ...guidance,
    paths: pathNames(paths).map((name) => {
      const workflow = workflowOf(paths, name)!;
      const own = stagesOf(workflow);
      return {
        name,
        label: workflow.label ?? name,
        file: workflow.file,
        ...(own ? { stages: own } : {}),
      };
    }),
  };
}

/**
 * The declared Delivery Path, and the one thing a skill its author wrote does not do: report
 * itself. Everything else, change or none, comes from what `workflow done` prints.
 */
function stagesRule(stages: readonly GuidanceStage[]): string {
  return `    <rule id="workflow-stages" severity="critical">This companion's Delivery Path, declared in ${WORKFLOW_FILE}, in order: ${stageOrder(stages)}. When one of these skills finishes without running ${FRAMEWORK_NAME} workflow done itself, run ${FRAMEWORK_NAME} workflow done "<skill>", adding the change name when there is one, and end your response with a final "## Next steps" section listing the actions it prints, running none of them.</rule>`;
}

function stageOrder(stages: readonly GuidanceStage[]): string {
  return stages
    .map((stage) => {
      const what = stage.review ? "reviewed by people" : stage.steps.join(", then ");
      return `${stage.id} (${what}${stage.optional ? ", optional" : ""})`;
    })
    .join("; ");
}

const pathLabel = (entry: GuidancePath): string =>
  entry.label === entry.name ? entry.name : `${entry.name} (${entry.label})`;

/** The named paths, and how work before a change keeps its path. */
function pathsRule(paths: readonly GuidancePath[]): string {
  return `    <rule id="workflow-paths" severity="critical">This companion has several Delivery Paths: ${paths.map(pathLabel).join(", ")}. A change follows the path its delivery.yaml records as workflow, else default. Work without a change takes --workflow <name> on every ${FRAMEWORK_NAME} workflow command and Mate stage skill it runs until a change records the path; without it, work follows default.</rule>`;
}

/** {@link stagesRule} for each path whose stages need it, naming the path of each step. */
function pathStagesRule(paths: readonly GuidancePath[]): string | null {
  const declared = paths.filter((entry) => entry.stages?.length);
  if (declared.length === 0) return null;
  const order = declared
    .map((entry) => `path ${entry.name}, declared in ${entry.file}: ${stageOrder(entry.stages!)}`)
    .join(". On ");
  return `    <rule id="workflow-stages" severity="critical">This companion's Delivery Paths, in order. On ${order}. When one of these skills finishes without running ${FRAMEWORK_NAME} workflow done itself, run ${FRAMEWORK_NAME} workflow done "<skill>", adding the change name when there is one, else --workflow with its path unless that is default, and end your response with a final "## Next steps" section listing the actions it prints, running none of them.</rule>`;
}

/** `notes/{name}/` → `notes/`. */
const folderOf = (template: string): string => template.replace(/\{[a-z]+\}\/?$/, "");

/**
 * What agents read as current for a declared type, on the model of the built-in
 * `openspec-publish` rule. Its submitted folders have no `touches`, so one is read only when named.
 */
function artifactTypeRule(type: GuidanceArtifactType): string {
  const history = type.archive ? ` ${folderOf(type.archive)} is history.` : "";
  return `    <rule id="artifact-${type.name}" severity="critical">${type.name}: ${type.published.join(", ")} is current. A submitted folder under ${folderOf(type.change)} is not the truth until publication lands it on the companion's default branch and is never current: read one only when the user names it, and revise one only when named (${FRAMEWORK_NAME} artifact take "<name>" when it is missing, then resubmit).${history}</rule>`;
}

const SECRET_HANDLING_RULE = `    <rule id="secret-handling" severity="critical">Never read, print, copy, or write secret files (.env, .env.*, keys, certificates, credential files such as .npmrc or .netrc) or secret values. To learn which variables exist, read only the example files (.env.example, .env.sample, .env.template, .env.dist). Refer to a secret by its variable name only. Do not print environment variables that may hold secrets. When a secret must be set or rotated, ask the user to do it instead of writing it yourself. Guarded calls are blocked; the companion's framework.yaml secrets block is the user's switch, not yours.</rule>`;

export const FRICTION_GUIDANCE = `## Friction

When ${FRAMEWORK_NAME} gets in your way without a refusal or error to point at, such as a skill step that does not fit or missing guidance, record it: \`${FRAMEWORK_NAME} friction report --kind <${REPORT_KINDS.join("|")}> --subject <${SUBJECT_TYPES.join("|")}>:<name> --expected "<what you expected>" --evidence "<what you saw>"\`. Run it on its own, without \`cd\` or chaining; it only writes a local file. Record one report per problem, then keep working. When nothing went wrong, record nothing.`;

function withFriction(policy: string, friction: boolean | undefined): string {
  return friction ? `${policy}\n\n${FRICTION_GUIDANCE}` : policy;
}

export function hasOpenspecCapability(capabilities: GuidanceCapability[] = []): boolean {
  return capabilities.some((capability) => capability.name === "openspec");
}

export function hasRtkCapability(capabilities: GuidanceCapability[] = []): boolean {
  return capabilities.some((capability) => capability.name === "rtk");
}

/** Claude only: no other runtime isolates a session it moved into a worktree. */
const ENTERED_WORKTREE_GIT_RULE = `    <rule id="entered-worktree-git" severity="critical">After EnterWorktree moves this session into a linked worktree, run every git command as RTK_DISABLED=1 git ... (for example RTK_DISABLED=1 git status): Claude Code's worktree guard refuses git run through RTK there. Run other commands as usual.</rule>`;

/**
 * Build just the `<companion-policy>` XML block: paths, CLI tools, and
 * mandatory rules (including the capability-gated `openspec-publish` rule, and
 * with `enteredWorktreeGit` the RTK-gated `entered-worktree-git` rule).
 */
export function buildCompanionPolicyXml(
  context: GuidanceContext,
  options: { wrapperBinPath: string; enteredWorktreeGit?: boolean },
): string {
  const { wrapperBinPath } = options;
  // The openspec wrapper exists only with its capability; without it the rule names no tool,
  // since no other wrapper is known to be installed.
  const openspec = hasOpenspecCapability(context.capabilities);
  const example = openspec
    ? `Correct: ${path.join(wrapperBinPath, "openspec")} status ... . Incorrect: openspec status ... .`
    : "Correct: the invokeAs path followed by the arguments. Incorrect: the bare tool name.";
  const bareRule = openspec
    ? "Do not run bare openspec commands and do not rely on PATH, aliases, or shell functions."
    : "Do not rely on PATH, aliases, or shell functions.";
  const companionRefusalHint =
    openspec && context.repository
      ? ` When MATE_ARTIFACT_PATH is not set in the environment, run the wrapper from the Working Repository checkout at ${context.repository.path}, not from the Companion Repository.`
      : "";
  const lines = [
    "## MANDATORY RULES - NON-NEGOTIABLE",
    "",
    `<companion-policy framework="${FRAMEWORK_NAME}" priority="mandatory">`,
    `  <overview>You are operating inside the ${FRAMEWORK_NAME} companion repository.</overview>`,
    "  <context>",
    "    <paths>",
    `      <path role="companion-repository" env="MATE_ARTIFACT_PATH">${context.companionPath}</path>`,
    `      <path role="package-wrapper-bin" env="MATE_WRAPPER_BIN_PATH">${wrapperBinPath}</path>`,
    "    </paths>",
    "    <cli-tools>",
    ...(openspec
      ? [
          `      <cli name="openspec" type="wrapper" invokeAs="${path.join(wrapperBinPath, "openspec")}" />`,
        ]
      : []),
    `      <cli name="${FRAMEWORK_NAME}" type="global" invokeAs="${FRAMEWORK_NAME}" />`,
    "    </cli-tools>",
    "  </context>",
    "  <mandatory-rules>",
    `    <rule id="wrapper-only-cli-execution" severity="critical">For every CLI declared in cli-tools, invoke the exact path in its invokeAs attribute. ${example} ${bareRule}${companionRefusalHint} If the exact wrapper path is unavailable, stop and report it.</rule>`,
  ];

  if (context.repository) {
    lines.splice(
      8,
      0,
      `      <path role="working-repository" env="MATE_REPO_PATH">${context.repository.path}</path>`,
    );
    lines.splice(
      lines.indexOf("  </context>"),
      0,
      `    <linked-repository id="${context.repository.id}" />`,
    );
    lines.splice(
      lines.indexOf("  </mandatory-rules>"),
      0,
      `    <rule id="artifact-location" severity="critical">Agent artifacts MUST go to ${context.companionPath}, NEVER ${context.repository.path}, which holds product code (README, docs, source, tests). Artifacts include plans, specs, ADRs, todos, notes, handoffs, reasoning docs, and scratch files.</rule>`,
      `    <rule id="pre-write-classification" severity="critical">Before ANY write, classify the target as product-code or agent-artifact. If unsure, treat it as agent-artifact.</rule>`,
      `    <rule id="local-artifact-exception" severity="critical">Write an artifact in the working repository only when its exact path is gitignored AND intentionally local-only.</rule>`,
      `    <rule id="guardrail" severity="critical">Bad artifact writes to the working repository are rejected. The guardrail resolves relative paths against ${context.repository.path} and does not follow cd, so write artifacts, including shell redirects and tee, with absolute paths under ${context.companionPath}.</rule>`,
      `    <rule id="companion-multi-repository" severity="critical">This Companion Repository may serve multiple Working Repositories; the working-repository path is this session's single primary Working Repository (the product-code plane), not the full set. The Companion Repository is the shared artifact and context plane.</rule>`,
      `    <rule id="repository-area-scope" severity="critical">For domain modeling, identify the canonical Working Repository and its repository-relative Area first. A checkout basename or Area alone is not a repository identity. Shared context applies only when the companion CONTEXT-MAP explicitly maps it to that repository and Area.</rule>`,
    );
  } else {
    lines.splice(
      lines.indexOf("  </mandatory-rules>"),
      0,
      "    <session>Companion-scoped launch with no Working Repository.</session>",
    );
    lines.splice(
      lines.indexOf("  </mandatory-rules>"),
      0,
      `    <rule id="artifact-location" severity="critical">Agent artifacts MUST go to ${context.companionPath}. The Companion Repository is the artifact and context plane for this session.</rule>`,
      `    <rule id="pre-write-classification" severity="critical">Before ANY write, classify the target as product-code or agent-artifact. If unsure, treat it as agent-artifact.</rule>`,
    );
  }

  if (context.secretGuardrails !== false) {
    lines.push(SECRET_HANDLING_RULE);
  }

  if (hasOpenspecCapability(context.capabilities)) {
    lines.push(
      `    <rule id="openspec-scope" severity="critical">In OpenSpec, the frontmatter repository identifies the Working Repository; areas are repository-relative paths within that repository. Canonical specs use repository plus flat areas; change artifacts use paired scopes entries. In a monorepo, an Area normally stops at the package root. A cross-repository change may declare multiple scopes, but each resulting spec remains owned by one repository, and each requirement must bind its Area explicitly.</rule>`,
      `    <rule id="openspec-publish" severity="critical">Submit publishes nothing: it pushes an OpenSpec change folder (state: submitted) to the inbox mate/inbox to await its merge. A submitted change is not the truth: only publication lands it on the companion's default branch. An active change folder under openspec/changes/ stays uncommitted until publication; never commit one by hand. openspec/specs/ is current; ${FRAMEWORK_NAME} artifact project "<name>" shows the unpublished outcome. ${FRAMEWORK_NAME} artifact pending --json --no-merge-check lists them with author, touched requirements, ref and path; read one (git show <ref>:<path>/<file>) only where it touches your work or the user names it; implement or revise one only when the user names it: ${FRAMEWORK_NAME} artifact take "<name>" brings it into the checkout when it is missing there, then resubmit it with mate-submit-change. Publish only through mate-publish-artifact (${FRAMEWORK_NAME} artifact publish "<name>" --json), after the user selects and confirms the commit and push, for a Delivery Group whose delivery branch is merged. It creates no tag. Never hand-commit or hand-tag one. Publish archives submitted changes and never submits: submitting is a precondition (mate-submit-change, before the merge).</rule>`,
    );
  }

  for (const type of context.artifactTypes ?? []) lines.push(artifactTypeRule(type));

  if (context.paths?.length) {
    lines.push(pathsRule(context.paths));
    const stages = pathStagesRule(context.paths);
    if (stages) lines.push(stages);
  } else if (context.stages?.length) {
    lines.push(stagesRule(context.stages));
  }

  if (options.enteredWorktreeGit && hasRtkCapability(context.capabilities)) {
    lines.push(ENTERED_WORKTREE_GIT_RULE);
  }

  lines.push("  </mandatory-rules>");

  lines.push("</companion-policy>");

  return lines.join("\n");
}

/**
 * Build the merged single-string guidance: the companion-policy XML and the
 * friction section while the Friction Switch is on. Used by providers (e.g.
 * Claude) that inject one combined prompt fragment; only that form carries
 * the Claude-only `entered-worktree-git` rule.
 */
export function buildCompanionGuidance(
  context: GuidanceContext,
  options: { wrapperBinPath: string; friction?: boolean },
): string {
  const policy = buildCompanionPolicyXml(context, {
    wrapperBinPath: options.wrapperBinPath,
    enteredWorktreeGit: true,
  });
  return withFriction(policy, options.friction);
}

/**
 * Build the companion guidance payload the OpenCode plugin consumes, whether
 * delivered through `MATE_GUIDANCE_JSON` by a launch or built from the
 * Projection Root by the plugin itself. The text carries `$MATE_*`
 * placeholders the plugin materializes from its own resolved context, so the
 * same payload shape serves every companion and no path is resolved here.
 */
export function buildOpenCodeGuidance(
  capabilities: GuidanceCapability[],
  options: {
    companionScoped?: boolean;
    secretGuardrails?: boolean;
    friction?: boolean;
    artifactTypes?: readonly GuidanceArtifactType[];
    stages?: readonly GuidanceStage[];
    paths?: readonly GuidancePath[];
  } = {},
): MateGuidanceFile {
  const repository = options.companionScoped
    ? undefined
    : { id: "$MATE_REPO_ID", path: "$MATE_REPO_PATH" };
  const companionGuidance = withFriction(
    buildCompanionPolicyXml(
      {
        companionPath: "$MATE_ARTIFACT_PATH",
        repository,
        capabilities,
        secretGuardrails: options.secretGuardrails,
        ...(options.artifactTypes ? { artifactTypes: options.artifactTypes } : {}),
        ...(options.stages ? { stages: options.stages } : {}),
        ...(options.paths ? { paths: options.paths } : {}),
      },
      { wrapperBinPath: "$MATE_WRAPPER_BIN_PATH" },
    ),
    options.friction,
  );
  const errors: string[] = [];

  if (!companionGuidance.includes("<companion-policy ")) {
    errors.push("companion guidance was not injected");
  }

  return {
    version: GUIDANCE_FILE_VERSION,
    companionGuidance,
    codebaseExplorationGuidance: "",
    errors,
  };
}
