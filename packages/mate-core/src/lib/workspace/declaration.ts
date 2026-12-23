import path from "node:path";

import { isRecord } from "../../runtime/is-record";
import {
  ARCHIVE_ONLY_HOOK,
  BUILTIN_ARTIFACT_TYPE,
  BUILTIN_BY_SKILL,
  findOverlaps,
  keyAt,
  labelOf,
  NAME,
  NEEDS_STAGES,
  optionalText,
  parseDeclaration,
  parseFolders,
  parsePublished,
  parseReviews,
  parseStageList,
  Problems,
  unparsable,
  type DeclaredArtifactType,
  type Workflow,
  type WorkflowProblem,
  type WorkflowStage,
} from "../workflow/declaration";

export const WORKSPACE_MODE = "workspace";

const DEFAULT_TYPE = "document";

/** The released format's keys. A key more, and an application of an earlier release refuses the file. */
const TOP_LEVEL_KEYS = [
  "version",
  "id",
  "label",
  "description",
  "itemLabel",
  "mode",
  "artifact",
  "stages",
  "artifacts",
] as const;
const STAGE_KEYS = ["id", "label", "optional", "steps", "review"] as const;
const TYPE_KEYS = ["change", "published", "archive", "reviews", "submit", "publish"] as const;
const HOOKS = { submit: ["check"], publish: ["apply", "validate"] } as const;

const workspaceType = (
  type: Pick<DeclaredArtifactType, "name" | "change" | "archive" | "reviews" | "published">,
): DeclaredArtifactType => ({
  ...type,
  hooks: { apply: { builtin: ARCHIVE_ONLY_HOOK } },
  delivery: "none",
});

const BUILTIN_TYPES = new Map(
  [
    {
      itemLabel: "Case",
      type: workspaceType({
        name: "case-dossier",
        change: "cases/active/{name}/",
        archive: "cases/archive/{id}/",
        published: ["cases/published/**"],
        reviews: [
          { id: "intake", file: "intake.md" },
          { id: "analysis", file: "analysis.md" },
          { id: "decision", file: "decision.md" },
        ],
      }),
    },
    {
      itemLabel: "Decision",
      type: workspaceType({
        name: "decision-record",
        change: "decisions/drafts/{name}/",
        archive: "decisions/archive/{id}/",
        published: ["decisions/*.md"],
        reviews: [
          { id: "context", file: "context.md" },
          { id: "decision", file: "decision.md" },
        ],
      }),
    },
    {
      itemLabel: "Document",
      type: workspaceType({
        name: DEFAULT_TYPE,
        change: "drafts/{name}/",
        archive: "archived-drafts/{id}/",
        published: ["docs/**"],
        reviews: [{ id: "draft", file: "draft.md" }],
      }),
    },
  ].map((entry) => [entry.type.name, entry] as const),
);

export const isBuiltinType = (name: string): boolean => BUILTIN_TYPES.has(name);

const hookKey = (hook: unknown): "run" | "builtin" | undefined =>
  isRecord(hook)
    ? (["run", "builtin"] as const).find((key) => Object.hasOwn(hook, key))
    : undefined;

/** Refuses every hook: nothing a workspace workflow declares may run. */
function refuseHooks(value: Record<string, unknown>, at: string, problems: Problems): void {
  for (const [group, names] of Object.entries(HOOKS)) {
    const hooks = value[group];
    if (hooks === undefined) continue;
    const groupAt = keyAt(at, group);
    if (!isRecord(hooks)) {
      problems.add(groupAt, `\`${group}\` is a mapping`);
      continue;
    }
    problems.unknownKeys(hooks, names, groupAt);
    for (const name of names) {
      if (hooks[name] === undefined) continue;
      const hookAt = keyAt(groupAt, name);
      const key = hookKey(hooks[name]);
      problems.add(
        key ? keyAt(hookAt, key) : hookAt,
        key === "run"
          ? "a `mode: workspace` file holds no `run:` command"
          : "a `mode: workspace` file holds no hook",
      );
    }
  }
}

function parseType(name: string, value: unknown, problems: Problems): DeclaredArtifactType | null {
  const at = keyAt("artifacts", name);
  if (name === BUILTIN_ARTIFACT_TYPE || isBuiltinType(name)) {
    problems.add(at, `the type \`${name}\` is built in and is not declared`);
    return null;
  }
  if (!NAME.test(name)) {
    problems.add(at, "a type name uses lower-case letters, digits and hyphens");
    return null;
  }
  if (!isRecord(value)) {
    problems.add(at, "an artifact type is a mapping");
    return null;
  }
  const before = problems.list.length;
  problems.unknownKeys(value, TYPE_KEYS, at);
  const folders = parseFolders(value, at, problems);
  const reviews = parseReviews(value.reviews, keyAt(at, "reviews"), problems);
  let published: string[] = [];
  if (Array.isArray(value.published)) {
    published = parsePublished(value.published, at, problems);
  } else if (value.published !== undefined) {
    problems.add(keyAt(at, "published"), "`published` lists path globs");
  }
  refuseHooks(value, at, problems);
  return problems.list.length === before
    ? workspaceType({ name, ...folders, reviews, published })
    : null;
}

function parseTypes(value: unknown, problems: Problems): DeclaredArtifactType[] {
  if (value === undefined) return [];
  if (!isRecord(value)) {
    problems.add("artifacts", "`artifacts` maps a type name to its paths");
    return [];
  }
  const types = Object.entries(value).flatMap(
    ([name, entry]) => parseType(name, entry, problems) ?? [],
  );
  findOverlaps(types, problems);
  return types;
}

/** The type `artifact` names; null, with the reason in `problems`, for an unknown one. */
function typeOf(
  artifact: unknown,
  declared: readonly DeclaredArtifactType[],
  problems: Problems,
): DeclaredArtifactType | null {
  const name = artifact === undefined ? DEFAULT_TYPE : artifact;
  if (typeof name !== "string") {
    problems.add("artifact", "`artifact` must be text");
    return null;
  }
  const type =
    declared.find((candidate) => candidate.name === name) ?? BUILTIN_TYPES.get(name)?.type;
  if (type) return type;
  problems.add(
    "artifact",
    `unknown artifact type \`${name}\`; use ${[...BUILTIN_TYPES.keys()].map((known) => `\`${known}\``).join(", ")} or a type the file declares`,
  );
  return null;
}

/**
 * The built-in stage that alone may run `skill`. The released format binds a stage's own Mate skill
 * and none of the skills that follow it.
 */
const ownerOf = (skill: string) => {
  const owner = BUILTIN_BY_SKILL.get(skill);
  return owner?.skill === skill ? owner : undefined;
};

function parseStages(value: unknown, openspec: boolean, problems: Problems): WorkflowStage[] {
  if (!Array.isArray(value) || value.length === 0) {
    problems.add(
      "stages",
      value === undefined ? NEEDS_STAGES : "`stages` lists at least one stage",
    );
    return [];
  }
  const known = value.map((stage: unknown, index) => {
    if (!isRecord(stage)) return stage;
    const at = `stages[${index}]`;
    problems.unknownKeys(stage, STAGE_KEYS, at);
    if (stage.id === "submit") {
      problems.add(keyAt(at, "id"), "`submit` belongs to a path in mate's own format");
    }
    return Object.fromEntries(
      STAGE_KEYS.flatMap((key) => (stage[key] === undefined ? [] : [[key, stage[key]]])),
    );
  });
  return parseStageList(known, problems, { types: [], openspec, source: "declared", ownerOf })
    .stages;
}

/** The label of `id`, such as `Case review` for `case-review`. */
export const defaultLabel = labelOf;

type ParsedWorkflow = { workflow: Workflow } | { problems: WorkflowProblem[] };

/**
 * Parses the text of a `mode: workspace` file under its companion-relative path. The workflow it
 * gives has its type as the only one, with a built-in hook that no caller runs.
 */
export function parseWorkspaceWorkflow(
  source: string,
  file: string,
  openspec: boolean,
): ParsedWorkflow {
  try {
    return parse(source, file, openspec);
  } catch (error) {
    return { problems: [{ path: "", message: unparsable(error) }] };
  }
}

function parse(source: string, file: string, openspec: boolean): ParsedWorkflow {
  const problems = new Problems();
  const id = path.posix.basename(file, path.posix.extname(file));
  if (!NAME.test(id)) {
    problems.add("id", "a workflow's file name uses lower-case letters, digits and hyphens");
  }
  const value = parseDeclaration(source, problems);
  if (value === null) return { problems: problems.list };

  problems.unknownKeys(value, TOP_LEVEL_KEYS, "");
  if (value.id !== undefined && value.id !== id) {
    problems.add("id", `\`id\` must be the file's name, \`${id}\``);
  }
  const text = (key: string) => optionalText(value, key, problems)?.trim();
  const label = text("label") ?? defaultLabel(id);
  const description = text("description");
  const itemLabel = text("itemLabel");
  const type = typeOf(value.artifact, parseTypes(value.artifacts, problems), problems);
  const stages = parseStages(value.stages, openspec, problems);
  if (type === null || problems.list.length > 0) return { problems: problems.list };
  return {
    workflow: {
      file,
      stages,
      artifacts: [type],
      submitArtifact: type.name,
      warnings: [],
      label,
      ...(description === undefined ? {} : { description }),
      itemLabel: itemLabel ?? BUILTIN_TYPES.get(type.name)?.itemLabel ?? "Item",
    },
  };
}
