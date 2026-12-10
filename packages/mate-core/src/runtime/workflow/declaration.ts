import { type Dirent, lstatSync, readdirSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import { isAlias, isMap, isNode, isScalar, isSeq, parseDocument } from "yaml";

import { companionHasOpenSpec } from "../policy";
import { OPENSPEC_CHANGE_FOLDERS } from "./change-folders";
import { folderPattern, patternsOverlap } from "./globs";
import {
  BUILTIN_ARTIFACT_TYPE,
  BUILTIN_BY_ID,
  BUILTIN_BY_SKILL,
  builtinWorkspaceArtifact,
  mateStageSkill,
  OPENSPEC_STAGE_SKILLS,
  skillStageOf,
  WORKFLOW_FILE,
  WORKFLOW_VERSION,
  WORKFLOWS_DIR,
  workflowId,
  workflowMode,
  type DeclaredArtifactType,
  type Workflow,
  type WorkflowCatalog,
  type WorkflowHook,
  type WorkflowMode,
  type WorkflowProblem,
  type WorkflowReview,
  type WorkflowSource,
  type WorkflowStage,
  type WorkflowVerdict,
} from "./workflow";

export * from "./workflow";

/**
 * Reads a companion's workflow declaration: parsed and validated as a whole, so every reader
 * sees one verdict; an invalid file never falls back to the default. Under `runtime/`, since
 * session guidance and the session banner read it without a launch.
 */

/** The built-in type's specs, as `lib/change-layout` names them; `runtime/` may not import it. */
const SPECS_RELATIVE_DIR = "openspec/specs";

/** Never a step: the deprecated alias of submit. */
const FORBIDDEN_STEP = "mate-archive-change";

const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const keyAt = (at: string, key: string): string => (at ? `${at}.${key}` : key);

/** `security-review` → `Security review`. */
function labelOf(id: string): string {
  const words = id.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

class Problems {
  readonly list: WorkflowProblem[] = [];

  add(at: string, message: string): void {
    this.list.push({ path: at, message });
  }

  unknownKeys(value: Record<string, unknown>, known: readonly string[], at: string): void {
    for (const key of Object.keys(value)) {
      if (!known.includes(key)) this.add(keyAt(at, key), `unknown key \`${key}\``);
    }
  }
}

/** Anchors and aliases anywhere below `node`, by key path. */
function findAnchors(node: unknown, at: string, problems: Problems): void {
  if (isAlias(node)) {
    problems.add(at, "aliases are not allowed");
    return;
  }
  if (!isNode(node)) return;
  if (node.anchor) problems.add(at, "anchors are not allowed");
  if (isMap(node)) {
    for (const pair of node.items) {
      const key = isScalar(pair.key) ? String(pair.key.value) : "?";
      findAnchors(pair.key, keyAt(at, key), problems);
      findAnchors(pair.value, keyAt(at, key), problems);
    }
  } else if (isSeq(node)) {
    node.items.forEach((item, index) => findAnchors(item, `${at}[${index}]`, problems));
  }
}

/** Why `value` is not a relative path inside the companion, or null. */
function pathProblem(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return "must be a path";
  if (value.includes("\\")) return "uses `/` as its separator";
  if (value.startsWith("/")) return "must be relative to the companion";
  const segments = value.replace(/\/$/, "").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must stay inside the companion, without `.`, `..` or empty segments";
  }
  if (segments[0] === ".mate") return "`.mate/` is Mate's";
  return null;
}

/** Why `value` is not a folder template ending in `placeholder`, or null. */
function templateProblem(value: unknown, placeholder: string): string | null {
  const problem = pathProblem(value);
  if (problem) return problem;
  const segments = (value as string).replace(/\/$/, "").split("/");
  if (segments.at(-1) !== placeholder || segments.length < 2) {
    return `must be a folder path ending in \`${placeholder}\`, such as \`notes/${placeholder}/\``;
  }
  if (segments.slice(0, -1).some((segment) => /[{}*?[\]]/.test(segment))) {
    return `holds \`${placeholder}\` as its last segment and no other placeholder or wildcard`;
  }
  return null;
}

/**
 * Characters that hide or rewrite text in a terminal: controls other than tab and newline, and
 * invisible or bidi formatting. A `run:` command holding one could show `mate workflow trust`
 * other text than it runs.
 */
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩﻿]/;

/** The hooks Mate ships for declared types, by where they run; none yet. */
const BUILTIN_HOOKS: Record<string, readonly string[]> = {
  "submit.check": [],
  "publish.apply": [],
  "publish.validate": [],
};

const PLACEHOLDER = /^\{(?:name|id|change|archive|files)\}/;

const isQuote = (char: string | undefined): char is "'" | '"' => char === "'" || char === '"';

/**
 * Whether a placeholder in `run` stands inside quotes or next to one. Mate substitutes a quoted
 * reference, so inside double quotes it would end up unquoted, and inside single quotes `{files}`
 * would never reach a nested shell. A heredoc body counts as unquoted.
 */
function quotedPlaceholder(run: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < run.length; index += 1) {
    const char = run[index]!;
    if (char === "\\" && quote !== "'") {
      index += 1;
    } else if (char === quote) {
      quote = null;
    } else if (quote === null && isQuote(char)) {
      quote = char;
    } else if (char === "{") {
      const placeholder = PLACEHOLDER.exec(run.slice(index))?.[0];
      if (placeholder === undefined) continue;
      if (quote !== null || isQuote(run[index - 1]) || isQuote(run[index + placeholder.length])) {
        return true;
      }
      index += placeholder.length - 1;
    }
  }
  return false;
}

function parseHook(
  value: unknown,
  group: string,
  type: DeclaredArtifactType,
  at: string,
  problems: Problems,
  allowShellHooks: boolean,
): WorkflowHook | undefined {
  const keys = isRecord(value) ? Object.keys(value) : [];
  const [key] = keys;
  if (keys.length !== 1 || (key !== "builtin" && key !== "run")) {
    problems.add(at, "a hook is `builtin` or `run`");
    return undefined;
  }
  const text = (value as Record<string, unknown>)[key];
  if (typeof text !== "string" || text.trim() === "") {
    problems.add(keyAt(at, key), `\`${key}\` must be text`);
    return undefined;
  }
  if (key === "builtin") {
    if (!BUILTIN_HOOKS[group]!.includes(text)) {
      problems.add(keyAt(at, key), `Mate ships no built-in \`${group}\` hook named \`${text}\``);
      return undefined;
    }
    return { builtin: text };
  }
  if (!allowShellHooks) {
    problems.add(keyAt(at, key), "shell `run` hooks are disabled by the host policy");
    return undefined;
  }
  if (HIDDEN.test(text)) {
    problems.add(keyAt(at, key), "`run` holds a control or invisible character");
    return undefined;
  }
  if (quotedPlaceholder(text)) {
    problems.add(
      keyAt(at, key),
      "Mate quotes a placeholder itself; write it outside any quotes, and pass `{files}` to a nested shell as arguments: `sh -c '… \"$@\"' sh {files}`",
    );
  }
  if (text.includes("{archive}") && type.archive === undefined) {
    problems.add(keyAt(at, key), "`{archive}` needs the type to declare `archive`");
  }
  return { run: text };
}

function parseReviews(value: unknown, at: string, problems: Problems): WorkflowReview[] {
  if (value === undefined) return [];
  if (!isRecord(value)) {
    problems.add(at, "`reviews` maps an artifact id to a file in the change folder");
    return [];
  }
  const reviews: WorkflowReview[] = [];
  for (const [id, file] of Object.entries(value)) {
    const entry = keyAt(at, id);
    if (!NAME.test(id)) {
      problems.add(entry, "an artifact id uses lower-case letters, digits and hyphens");
      continue;
    }
    const problem =
      typeof file === "string" && file.endsWith("/") ? "must be a file" : pathProblem(file);
    if (problem) {
      problems.add(entry, problem);
      continue;
    }
    reviews.push({ id, file: file as string });
  }
  return reviews;
}

function parseArtifactType(
  name: string,
  value: unknown,
  problems: Problems,
  mode: WorkflowMode,
  allowShellHooks: boolean,
): DeclaredArtifactType | null {
  const at = keyAt("artifacts", name);
  // Workspace names are reserved only in workspace mode: v1 delivery declarations predate them.
  if (
    name === BUILTIN_ARTIFACT_TYPE ||
    (mode === "workspace" && builtinWorkspaceArtifact(name) !== undefined)
  ) {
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
  problems.unknownKeys(
    value,
    ["change", "published", "archive", "reviews", "submit", "publish"],
    at,
  );
  const before = problems.list.length;

  const changeProblem = templateProblem(value.change, "{name}");
  if (changeProblem) problems.add(keyAt(at, "change"), changeProblem);
  if (value.archive !== undefined) {
    const archiveProblem = templateProblem(value.archive, "{id}");
    if (archiveProblem) problems.add(keyAt(at, "archive"), archiveProblem);
  }

  const published: string[] = [];
  if (mode === "delivery" && (!Array.isArray(value.published) || value.published.length === 0)) {
    problems.add(keyAt(at, "published"), "`published` lists at least one path glob");
  } else if (value.published !== undefined) {
    if (!Array.isArray(value.published)) {
      problems.add(keyAt(at, "published"), "`published` lists path globs");
    } else {
      value.published.forEach((glob, index) => {
        const entry = `${keyAt(at, "published")}[${index}]`;
        const problem =
          pathProblem(glob) ??
          (/[{}[\]!]/.test(glob as string) ? "uses only `*`, `?` and `**` as wildcards" : null);
        if (problem) problems.add(entry, problem);
        else published.push(glob as string);
      });
    }
  }

  const type: DeclaredArtifactType = {
    name,
    change: value.change as string,
    published,
    ...(value.archive === undefined ? {} : { archive: value.archive as string }),
    reviews: parseReviews(value.reviews, keyAt(at, "reviews"), problems),
    hooks: mode === "delivery" ? { apply: { run: "" } } : {},
  };

  const submit = value.submit;
  if (submit !== undefined) {
    if (!isRecord(submit)) {
      problems.add(keyAt(at, "submit"), "`submit` is a mapping with `check`");
    } else {
      problems.unknownKeys(submit, ["check"], keyAt(at, "submit"));
      if (submit.check !== undefined) {
        const check = parseHook(
          submit.check,
          "submit.check",
          type,
          `${at}.submit.check`,
          problems,
          allowShellHooks,
        );
        if (check) type.hooks.check = check;
      }
    }
  }

  const publish = value.publish;
  if (publish === undefined) {
    if (mode === "delivery") {
      problems.add(keyAt(at, "publish"), "`publish` is a mapping with `apply`");
    }
  } else if (!isRecord(publish)) {
    problems.add(keyAt(at, "publish"), "`publish` is a mapping with `apply`");
  } else {
    problems.unknownKeys(publish, ["apply", "validate"], keyAt(at, "publish"));
    if (publish.apply === undefined) {
      if (mode === "delivery") {
        problems.add(`${at}.publish.apply`, "`publish.apply` is required");
      }
    } else {
      const apply = parseHook(
        publish.apply,
        "publish.apply",
        type,
        `${at}.publish.apply`,
        problems,
        allowShellHooks,
      );
      if (apply) type.hooks.apply = apply;
    }
    if (publish.validate !== undefined) {
      const validate = parseHook(
        publish.validate,
        "publish.validate",
        type,
        `${at}.publish.validate`,
        problems,
        allowShellHooks,
      );
      if (validate) type.hooks.validate = validate;
    }
  }

  return problems.list.length === before ? type : null;
}

interface OwnedPattern {
  /** Key path, or null for a path Mate owns. */
  at: string | null;
  type: string;
  pattern: string;
  published: boolean;
  owner: string;
}

/** The paths no declared type may overlap: the built-in type's and Mate's own folder. */
const RESERVED_PATTERNS: readonly OwnedPattern[] = [
  {
    pattern: `${OPENSPEC_CHANGE_FOLDERS.source}/**`,
    owner: "overlaps the built-in type's changes",
  },
  { pattern: `${SPECS_RELATIVE_DIR}/**`, owner: "overlaps the built-in type's specs" },
  { pattern: ".mate/**", owner: "`.mate/` is Mate's" },
].map((entry) => ({ at: null, type: "", published: false, ...entry }));

function findOverlaps(types: readonly DeclaredArtifactType[], problems: Problems): void {
  const owned: OwnedPattern[] = [...RESERVED_PATTERNS];
  for (const type of types) {
    const at = keyAt("artifacts", type.name);
    const mine: OwnedPattern[] = [
      {
        at: keyAt(at, "change"),
        type: type.name,
        pattern: folderPattern(type.change),
        published: false,
        owner: "",
      },
      ...(type.archive === undefined
        ? []
        : [
            {
              at: keyAt(at, "archive"),
              type: type.name,
              pattern: folderPattern(type.archive),
              published: false,
              owner: "",
            },
          ]),
      ...type.published.map((pattern, index) => ({
        at: `${keyAt(at, "published")}[${index}]`,
        type: type.name,
        pattern,
        published: true,
        owner: "",
      })),
    ];
    for (const entry of mine) {
      for (const other of owned) {
        // One type's published globs may overlap each other.
        if (entry.published && other.published && entry.type === other.type) continue;
        if (!patternsOverlap(entry.pattern, other.pattern)) continue;
        problems.add(entry.at!, other.at === null ? other.owner : `overlaps \`${other.at}\``);
      }
      owned.push(entry);
    }
  }
}

function parseArtifacts(
  value: unknown,
  problems: Problems,
  mode: WorkflowMode,
  allowShellHooks: boolean,
): DeclaredArtifactType[] {
  if (value === undefined) return [];
  if (!isRecord(value)) {
    problems.add("artifacts", "`artifacts` maps a type name to its paths and hooks");
    return [];
  }
  const types = Object.entries(value).flatMap(([name, entry]) => {
    const type = parseArtifactType(name, entry, problems, mode, allowShellHooks);
    return type ? [type] : [];
  });
  findOverlaps(types, problems);
  return types;
}

function parseSteps(
  value: unknown,
  stage: string | undefined,
  at: string,
  problems: Problems,
  owners: Map<string, string>,
  openspec: boolean,
): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    problems.add(at, "`steps` lists at least one `{ skill: <name> }`");
    return [];
  }
  const skills: string[] = [];
  value.forEach((step, index) => {
    const entry = `${at}[${index}]`;
    if (!isRecord(step)) {
      problems.add(entry, "a step is a mapping: `{ skill: <name> }`");
      return;
    }
    const keys = Object.keys(step);
    if (keys.length !== 1 || keys[0] !== "skill") {
      problems.add(entry, "a step names a `skill` and nothing else");
      return;
    }
    const skill = step.skill;
    const skillAt = keyAt(entry, "skill");
    if (typeof skill !== "string" || !NAME.test(skill)) {
      problems.add(skillAt, "a skill name uses lower-case letters, digits and hyphens");
      return;
    }
    if (skill === FORBIDDEN_STEP) {
      problems.add(skillAt, `\`${skill}\` is never a step`);
      return;
    }
    if (!openspec && OPENSPEC_STAGE_SKILLS.includes(skill)) {
      problems.add(skillAt, `\`${skill}\` needs the openspec capability`);
      return;
    }
    const owner = BUILTIN_BY_SKILL.get(skill);
    if (owner && owner.id !== stage) {
      problems.add(skillAt, `\`${skill}\` belongs to \`${owner.id}\``);
      return;
    }
    // A skill names its stage, and a recorded skill identifies one step.
    if (skills.includes(skill)) {
      problems.add(skillAt, `\`${skill}\` appears twice in its stage`);
      return;
    }
    const other = owners.get(skill);
    if (other !== undefined) {
      problems.add(
        skillAt,
        `\`${skill}\` is already a step of \`${other}\`; a skill is one step of the Delivery Path`,
      );
      return;
    }
    owners.set(skill, stage ?? at);
    skills.push(skill);
  });
  return skills;
}

function parseReview(value: unknown, at: string, problems: Problems): "schema" | string[] {
  if (value === "schema") return "schema";
  if (!Array.isArray(value) || value.length === 0) {
    problems.add(at, "`review` is `schema` or a list of artifact ids");
    return [];
  }
  const ids: string[] = [];
  value.forEach((id, index) => {
    if (typeof id !== "string" || !NAME.test(id)) {
      problems.add(`${at}[${index}]`, "an artifact id uses lower-case letters, digits and hyphens");
    } else if (ids.includes(id)) {
      problems.add(`${at}[${index}]`, `\`${id}\` is listed twice`);
    } else {
      ids.push(id);
    }
  });
  return ids;
}

const STAGE_KEYS = ["id", "label", "optional", "steps", "review", "artifact"] as const;

interface ParsedStages {
  stages: WorkflowStage[];
  submitArtifact: string;
}

function parseStages(
  value: unknown,
  types: readonly DeclaredArtifactType[],
  problems: Problems,
  openspec: boolean,
  source: WorkflowSource,
  mode: WorkflowMode,
): ParsedStages {
  const result: ParsedStages = { stages: [], submitArtifact: BUILTIN_ARTIFACT_TYPE };
  if (value === undefined) {
    problems.add("stages", "a custom workflow declares its `stages`");
    return result;
  }
  if (!Array.isArray(value) || value.length === 0) {
    problems.add(
      "stages",
      mode === "workspace"
        ? "`stages` lists at least one stage"
        : "`stages` is a list ending with `submit` then `publish`",
    );
    return result;
  }
  const ids: Array<string | undefined> = [];
  const reviewed = new Set<string>();
  /** Skill → the stage it is a step of. */
  const owners = new Map<string, string>();
  value.forEach((entry, index) => {
    const at = `stages[${index}]`;
    if (!isRecord(entry)) {
      problems.add(at, "a stage is a mapping with `id` and `steps` or `review`");
      ids.push(undefined);
      return;
    }
    problems.unknownKeys(entry, STAGE_KEYS, at);

    let id: string | undefined;
    if (typeof entry.id !== "string" || !NAME.test(entry.id)) {
      problems.add(keyAt(at, "id"), "a stage id uses lower-case letters, digits and hyphens");
    } else if (ids.includes(entry.id)) {
      problems.add(keyAt(at, "id"), `duplicate stage id \`${entry.id}\``);
    } else if (mode === "workspace" && entry.id === "submit") {
      problems.add(
        keyAt(at, "id"),
        "`submit` belongs to `mode: delivery` workflows; omit it in `mode: workspace`",
      );
    } else {
      id = entry.id;
    }
    ids.push(id);

    if (
      entry.label !== undefined &&
      (typeof entry.label !== "string" || entry.label.trim() === "")
    ) {
      problems.add(keyAt(at, "label"), "`label` must be text");
    }
    if (entry.optional !== undefined && typeof entry.optional !== "boolean") {
      problems.add(keyAt(at, "optional"), "`optional` is `true` or `false`");
    }
    const optional = entry.optional === true;
    const label =
      typeof entry.label === "string" && entry.label.trim() !== ""
        ? entry.label
        : (BUILTIN_BY_ID.get(id ?? "")?.label ?? labelOf(id ?? ""));

    if (entry.artifact !== undefined) {
      const artifactAt = keyAt(at, "artifact");
      if (mode === "workspace") {
        problems.add(artifactAt, "in `mode: workspace`, set top-level `artifact` instead");
      } else if (id !== "submit") {
        problems.add(artifactAt, "only `submit` sets `artifact`");
      } else if (entry.artifact === BUILTIN_ARTIFACT_TYPE && !openspec) {
        problems.add(artifactAt, "the `openspec` type needs the openspec capability");
      } else if (
        entry.artifact !== BUILTIN_ARTIFACT_TYPE &&
        !types.some((type) => type.name === entry.artifact)
      ) {
        problems.add(artifactAt, `unknown artifact type \`${String(entry.artifact)}\``);
      } else {
        result.submitArtifact = entry.artifact as string;
      }
    }

    const hasSteps = entry.steps !== undefined;
    const hasReview = entry.review !== undefined;
    if (hasSteps === hasReview) {
      problems.add(
        at,
        hasSteps
          ? "a stage has `steps` or `review`, not both"
          : "a stage needs `steps` or `review`",
      );
      return;
    }
    if (hasReview) {
      const review = parseReview(entry.review, keyAt(at, "review"), problems);
      // `schema` names every artifact, so it shares the path with no other review stage.
      const again =
        review === "schema" ? reviewed.size > 0 : review.some((artifact) => reviewed.has(artifact));
      if (again || reviewed.has("schema")) {
        problems.add(keyAt(at, "review"), "an artifact is reviewed in one review stage only");
      }
      for (const artifact of review === "schema" ? ["schema"] : review) reviewed.add(artifact);
      if (id !== undefined) {
        result.stages.push({ id, label, kind: "review", optional, source, review });
      }
      return;
    }
    const skills = parseSteps(entry.steps, id, keyAt(at, "steps"), problems, owners, openspec);
    if (id !== undefined) result.stages.push(skillStageOf(id, label, optional, skills, source));
  });

  if (mode === "workspace") {
    return result;
  }

  const publishAt = ids.indexOf("publish");
  const ends = ids.length >= 2 && ids.at(-2) === "submit" && ids.at(-1) === "publish";
  if (!ends) {
    const after =
      publishAt >= 0 && publishAt < ids.length - 1 ? `stages[${publishAt + 1}]` : "stages";
    problems.add(after, "`submit` and `publish` end the path, in that order");
  }
  for (const id of ["submit", "publish"] as const) {
    const index = ids.indexOf(id);
    if (index < 0) continue;
    const entry = value[index] as Record<string, unknown>;
    const at = `stages[${index}]`;
    const skill = mateStageSkill(id)!;
    if (entry.optional === true) problems.add(keyAt(at, "optional"), `\`${id}\` is never optional`);
    if (id === "submit" && entry.artifact === undefined) {
      problems.add(
        keyAt(at, "artifact"),
        "a custom workflow names the artifact type submit handles: a declared one or `openspec`",
      );
    }
    const steps = Array.isArray(entry.steps) ? entry.steps : [];
    if (!steps.some((step) => isRecord(step) && step.skill === skill)) {
      problems.add(keyAt(at, "steps"), `the chain needs \`{ skill: ${skill} }\``);
    }
  }
  return result;
}

export interface ParseOptions {
  /** Whether the companion has the openspec capability; its parts are refused without it. */
  openspec?: boolean;
  /** The source of every stage built; `default` for the declaration Mate ships. */
  source?: WorkflowSource;
  /** Whether `run:` shell hooks are permitted; defaults to true (headless or restricted callers can pass false). */
  allowShellHooks?: boolean;
  /** Default workflow id derived from filename when loading `.mate/config/workflows/<id>.yaml`. */
  defaultId?: string;
}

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

/** Parses and validates the declaration text; `file` is its companion-relative path. */
export function parseWorkflow(
  source: string,
  file: string = WORKFLOW_FILE,
  {
    openspec = true,
    source: stageSource = "declared",
    allowShellHooks = true,
    defaultId,
  }: ParseOptions = {},
): WorkflowVerdict {
  const problems = new Problems();
  const document = parseDocument(source, {
    version: "1.2",
    schema: "core",
    uniqueKeys: true,
    merge: false,
    strict: true,
  });
  for (const error of document.errors) problems.add("", error.message);
  if (problems.list.length > 0) return { ok: false, file, problems: problems.list };
  findAnchors(document.contents, "", problems);
  if (problems.list.length > 0) return { ok: false, file, problems: problems.list };

  const value: unknown = document.toJS();
  if (!isRecord(value)) {
    problems.add("", "the declaration is a mapping with `version: 1`");
    return { ok: false, file, problems: problems.list };
  }
  const { version } = value;
  if (version === undefined) {
    problems.add("version", "`version: 1` is required");
  } else if (
    typeof version === "number" &&
    Number.isInteger(version) &&
    version > WORKFLOW_VERSION
  ) {
    problems.add("version", `version ${version} needs a newer Mate to read it`);
    return { ok: false, file, problems: problems.list };
  } else if (version !== WORKFLOW_VERSION) {
    problems.add("version", "`version` must be 1");
  }
  problems.unknownKeys(value, TOP_LEVEL_KEYS, "");

  let id: string | undefined = defaultId;
  if (value.id !== undefined) {
    if (typeof value.id !== "string" || !NAME.test(value.id)) {
      problems.add("id", "a workflow id uses lower-case letters, digits and hyphens");
    } else if (defaultId !== undefined && value.id !== defaultId) {
      problems.add("id", `workflow id \`${value.id}\` must match file name \`${defaultId}\``);
    } else {
      id = value.id;
    }
  }

  let label: string | undefined;
  if (value.label !== undefined) {
    if (typeof value.label !== "string" || value.label.trim() === "") {
      problems.add("label", "`label` must be non-empty text");
    } else {
      label = value.label.trim();
    }
  }

  let description: string | undefined;
  if (value.description !== undefined) {
    if (typeof value.description !== "string" || value.description.trim() === "") {
      problems.add("description", "`description` must be non-empty text");
    } else {
      description = value.description.trim();
    }
  }

  let itemLabel: string | undefined;
  if (value.itemLabel !== undefined) {
    if (typeof value.itemLabel !== "string" || value.itemLabel.trim() === "") {
      problems.add("itemLabel", "`itemLabel` must be non-empty text");
    } else {
      itemLabel = value.itemLabel.trim();
    }
  }

  let mode: WorkflowMode = "delivery";
  if (value.mode !== undefined) {
    if (value.mode !== "delivery" && value.mode !== "workspace") {
      problems.add("mode", "`mode` is `delivery` or `workspace`");
    } else {
      mode = value.mode;
    }
  }

  const artifacts = parseArtifacts(value.artifacts, problems, mode, allowShellHooks);

  let workspaceArtifact: string | undefined;
  if (value.artifact !== undefined) {
    if (mode !== "workspace") {
      problems.add("artifact", "top-level `artifact` is only used with `mode: workspace`");
    } else if (typeof value.artifact !== "string" || !NAME.test(value.artifact)) {
      problems.add("artifact", "an artifact type name uses lower-case letters, digits and hyphens");
    } else if (
      builtinWorkspaceArtifact(value.artifact) === undefined &&
      !artifacts.some((type) => type.name === value.artifact)
    ) {
      problems.add(
        "artifact",
        `unknown workspace artifact type \`${value.artifact}\`; use \`case-dossier\`, \`decision-record\`, \`document\`, or a declared type`,
      );
    } else {
      workspaceArtifact = value.artifact;
    }
  } else if (mode === "workspace") {
    workspaceArtifact = "document";
  }

  const parsed = parseStages(value.stages, artifacts, problems, openspec, stageSource, mode);
  if (problems.list.length > 0) return { ok: false, file, problems: problems.list };

  const submitArtifact = mode === "workspace" ? workspaceArtifact! : parsed.submitArtifact;
  const workflow: Workflow = {
    ...(id !== undefined ? { id } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(itemLabel !== undefined ? { itemLabel } : {}),
    ...(value.mode !== undefined ? { mode } : {}),
    ...(workspaceArtifact !== undefined ? { artifact: workspaceArtifact } : {}),
    file,
    stages: parsed.stages,
    artifacts,
    submitArtifact,
    warnings: [],
  };
  return { ok: true, workflow };
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

/** Companion directories a declared skill is looked up in. */
const SKILL_ROOTS = [".claude/skills", ".agents/skills"] as const;

/** Declared skills with no `SKILL.md` in the companion; they may still come from the runtime. */
async function missingSkills(companionPath: string, workflow: Workflow): Promise<string[]> {
  const skills = new Set(
    workflow.stages.flatMap((stage) =>
      stage.kind === "skill" && stage.source === "declared"
        ? // Mate installs its own stage skills.
          stage.steps.filter((step) => !step.own).map((step) => step.skill)
        : [],
    ),
  );
  const found = await Promise.all(
    [...skills].map(async (skill) => {
      const present = await Promise.all(
        SKILL_ROOTS.map((root) => isFile(path.join(companionPath, root, skill, "SKILL.md"))),
      );
      return present.some(Boolean) ? null : skill;
    }),
  );
  return found.filter((skill): skill is string => skill !== null);
}

/** The built-in OpenSpec Delivery Path, shipped as a declaration. */
export const BUILTIN_WORKFLOW_FILE = path.join(
  import.meta.dirname,
  "../../templates/workflows/openspec.yaml",
);

let builtin: Workflow | undefined;

/**
 * The workflow of a companion with the openspec capability and no declaration: the shipped
 * declaration, parsed once; each call gets its own copy. Throws when it is invalid, a Mate bug.
 */
export function builtinWorkflow(): Workflow {
  if (builtin) return structuredClone(builtin);
  const verdict = parseWorkflow(
    readFileSync(BUILTIN_WORKFLOW_FILE, "utf8"),
    BUILTIN_WORKFLOW_FILE,
    {
      openspec: true,
      source: "default",
    },
  );
  if (!verdict.ok || verdict.workflow === null) {
    const problems = verdict.ok ? [] : verdict.problems;
    throw new Error(
      `invalid built-in workflow ${BUILTIN_WORKFLOW_FILE}: ${problems.map((p) => `${p.path}: ${p.message}`).join("; ")}`,
    );
  }
  builtin = { ...verdict.workflow, file: null };
  return structuredClone(builtin);
}

/** A companion without a declaration: the built-in OpenSpec workflow, or none without OpenSpec. */
function builtinVerdict(companionPath: string): WorkflowVerdict {
  return { ok: true, workflow: companionHasOpenSpec(companionPath) ? builtinWorkflow() : null };
}

/**
 * The companion's workflow: without a declaration the built-in one, or none without OpenSpec; the declared one when it is
 * valid, its problems otherwise. A companion's own skill is never read for a Mate line: its
 * steps are reported through session guidance, or count once a later step is recorded.
 */
export async function loadWorkflow(
  companionPath: string,
  options: LoadWorkflowsOptions = {},
): Promise<WorkflowVerdict> {
  let source: string;
  try {
    source = await fs.readFile(path.join(companionPath, ...WORKFLOW_FILE.split("/")), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return builtinVerdict(companionPath);
    throw error;
  }
  const verdict = parseWorkflow(source, WORKFLOW_FILE, {
    openspec: companionHasOpenSpec(companionPath),
    allowShellHooks: options.allowShellHooks ?? true,
  });
  if (!verdict.ok || verdict.workflow === null) return verdict;
  const warnings = (await missingSkills(companionPath, verdict.workflow)).map(
    (skill) =>
      `${skill} is not in the companion's skills; the stage runs it only when the Agent Runtime has it`,
  );
  return { ok: true, workflow: { ...verdict.workflow, warnings } };
}

/**
 * {@link loadWorkflow} without the missing-skill warnings, for a reader that cannot wait: session
 * guidance and the session banner. A file that cannot be read counts as invalid.
 */
export function readWorkflow(
  companionPath: string,
  options: LoadWorkflowsOptions = {},
): WorkflowVerdict {
  let source: string;
  try {
    source = readFileSync(path.join(companionPath, ...WORKFLOW_FILE.split("/")), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return builtinVerdict(companionPath);
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, file: WORKFLOW_FILE, problems: [{ path: "", message }] };
  }
  return parseWorkflow(source, WORKFLOW_FILE, {
    openspec: companionHasOpenSpec(companionPath),
    allowShellHooks: options.allowShellHooks ?? true,
  });
}

export interface LoadWorkflowsOptions {
  /** Whether `run:` shell hooks are permitted; defaults to true (headless or restricted callers can pass false). */
  allowShellHooks?: boolean;
}

const WORKFLOW_TEMPLATE_DIR = path.join(import.meta.dirname, "../../templates/workflows");

export type BuiltinWorkspaceTemplateId = "case-review" | "decision-record" | "document-draft";

/** Reads the shipped YAML text of a built-in workspace workflow template (for seeding/presets). */
export function builtinWorkspaceWorkflowTemplate(id: BuiltinWorkspaceTemplateId): string {
  return readFileSync(path.join(WORKFLOW_TEMPLATE_DIR, `${id}.yaml`), "utf8");
}

function workflowFileStem(fileName: string): string | null {
  if (fileName.endsWith(".yaml")) return fileName.slice(0, -".yaml".length);
  if (fileName.endsWith(".yml")) return fileName.slice(0, -".yml".length);
  return null;
}

interface WorkflowDirListing {
  files: string[];
  invalid: WorkflowCatalog["invalid"];
}

const linkProblem = (file: string): WorkflowCatalog["invalid"][number] => ({
  file,
  problems: [{ path: "", message: "is a symbolic link; Mate reads no workflow through one" }],
});

/** The workflow files of `entries`; a linked one is reported, never followed. */
function listingOf(entries: readonly Dirent[]): WorkflowDirListing {
  const files: string[] = [];
  const invalid: WorkflowCatalog["invalid"] = [];
  for (const entry of entries) {
    if (workflowFileStem(entry.name) === null) continue;
    if (entry.isSymbolicLink()) invalid.push(linkProblem(`${WORKFLOWS_DIR}/${entry.name}`));
    else if (entry.isFile()) files.push(entry.name);
  }
  files.sort((a, b) => a.localeCompare(b));
  return { files, invalid };
}

const NO_LISTING: WorkflowDirListing = { files: [], invalid: [] };

function listWorkflowDirFilesSync(companionPath: string): WorkflowDirListing {
  const dir = path.join(companionPath, ...WORKFLOWS_DIR.split("/"));
  try {
    if (lstatSync(dir).isSymbolicLink())
      return { files: [], invalid: [linkProblem(WORKFLOWS_DIR)] };
    return listingOf(readdirSync(dir, { withFileTypes: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NO_LISTING;
    throw error;
  }
}

async function listWorkflowDirFiles(companionPath: string): Promise<WorkflowDirListing> {
  const dir = path.join(companionPath, ...WORKFLOWS_DIR.split("/"));
  try {
    if ((await fs.lstat(dir)).isSymbolicLink()) {
      return { files: [], invalid: [linkProblem(WORKFLOWS_DIR)] };
    }
    return listingOf(await fs.readdir(dir, { withFileTypes: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return NO_LISTING;
    throw error;
  }
}

/** Whether declared `wf` stands in for the built-in OpenSpec delivery workflow. */
function ownsOpenSpec(wf: Workflow): boolean {
  return (
    workflowMode(wf) === "delivery" &&
    (workflowId(wf) === BUILTIN_ARTIFACT_TYPE || wf.submitArtifact === BUILTIN_ARTIFACT_TYPE)
  );
}

function readProblem(file: string, error: unknown): WorkflowCatalog["invalid"][number] {
  const message = error instanceof Error ? error.message : String(error);
  return { file, problems: [{ path: "", message }] };
}

function assembleCatalog(
  companionPath: string,
  legacySource: string | null,
  namedFiles: Array<{ relPath: string; stem: string; source: string }>,
  options: LoadWorkflowsOptions,
  legacyUnreadable = false,
): WorkflowCatalog {
  const openspec = companionHasOpenSpec(companionPath);
  const allowShellHooks = options.allowShellHooks ?? true;
  const workflows: Workflow[] = [];
  const invalid: WorkflowCatalog["invalid"] = [];
  const seenIds = new Set<string>();

  const register = (verdict: WorkflowVerdict) => {
    if (!verdict.ok) {
      invalid.push({ file: verdict.file, problems: verdict.problems });
      return;
    }
    if (verdict.workflow === null) return;
    const id = workflowId(verdict.workflow);
    if (seenIds.has(id)) {
      invalid.push({
        file: verdict.workflow.file ?? WORKFLOW_FILE,
        problems: [{ path: "id", message: `duplicate workflow id \`${id}\`` }],
      });
      return;
    }
    seenIds.add(id);
    workflows.push(verdict.workflow);
  };

  if (legacySource !== null) {
    register(parseWorkflow(legacySource, WORKFLOW_FILE, { openspec, allowShellHooks }));
  }

  for (const entry of namedFiles) {
    if (!NAME.test(entry.stem)) {
      invalid.push({
        file: entry.relPath,
        problems: [
          {
            path: "id",
            message: `workflow file name \`${entry.stem}\` uses lower-case letters, digits and hyphens`,
          },
        ],
      });
      continue;
    }
    register(
      parseWorkflow(entry.source, entry.relPath, {
        openspec,
        allowShellHooks,
        defaultId: entry.stem,
      }),
    );
  }

  // Without a legacy declaration, the built-in OpenSpec workflow joins unless a declared delivery
  // workflow already owns `openspec`; a workspace one claiming the id collides with it instead.
  // An unreadable legacy declaration still stands in for the built-in workflow.
  if (legacySource === null && !legacyUnreadable && openspec && !workflows.some(ownsOpenSpec)) {
    const collision = workflows.findIndex((wf) => workflowId(wf) === BUILTIN_ARTIFACT_TYPE);
    if (collision !== -1) {
      const [taken] = workflows.splice(collision, 1);
      invalid.push({
        file: taken!.file ?? WORKFLOW_FILE,
        problems: [
          { path: "id", message: `duplicate workflow id \`${BUILTIN_ARTIFACT_TYPE}\` (built in)` },
        ],
      });
    }
    workflows.unshift(builtinWorkflow());
  }

  return { workflows, invalid };
}

/**
 * Synchronous multi-workflow catalog reader: loads `.mate/config/workflow.yaml` (if present) and
 * every `.mate/config/workflows/<id>.yaml`, falling back to the built-in OpenSpec workflow when
 * the openspec capability is enabled.
 */
export function readWorkflows(
  companionPath: string,
  options: LoadWorkflowsOptions = {},
): WorkflowCatalog {
  const readErrors: WorkflowCatalog["invalid"] = [];
  let legacySource: string | null = null;
  let legacyUnreadable = false;
  try {
    legacySource = readFileSync(path.join(companionPath, ...WORKFLOW_FILE.split("/")), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      legacyUnreadable = true;
      readErrors.push(readProblem(WORKFLOW_FILE, error));
    }
  }

  const listing = listWorkflowDirFilesSync(companionPath);
  readErrors.push(...listing.invalid);
  const namedFiles: Array<{ relPath: string; stem: string; source: string }> = [];
  for (const fileName of listing.files) {
    const stem = workflowFileStem(fileName)!;
    const relPath = `${WORKFLOWS_DIR}/${fileName}`;
    try {
      const source = readFileSync(
        path.join(companionPath, ...WORKFLOWS_DIR.split("/"), fileName),
        "utf8",
      );
      namedFiles.push({ relPath, stem, source });
    } catch (error) {
      readErrors.push(readProblem(relPath, error));
    }
  }

  const catalog = assembleCatalog(
    companionPath,
    legacySource,
    namedFiles,
    options,
    legacyUnreadable,
  );
  return { workflows: catalog.workflows, invalid: [...readErrors, ...catalog.invalid] };
}

/**
 * Async multi-workflow catalog loader including missing-skill warnings on each declared workflow.
 */
export async function loadWorkflows(
  companionPath: string,
  options: LoadWorkflowsOptions = {},
): Promise<WorkflowCatalog> {
  const readErrors: WorkflowCatalog["invalid"] = [];
  let legacySource: string | null = null;
  let legacyUnreadable = false;
  try {
    legacySource = await fs.readFile(path.join(companionPath, ...WORKFLOW_FILE.split("/")), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      legacyUnreadable = true;
      readErrors.push(readProblem(WORKFLOW_FILE, error));
    }
  }

  const listing = await listWorkflowDirFiles(companionPath);
  readErrors.push(...listing.invalid);
  const namedFiles: Array<{ relPath: string; stem: string; source: string }> = [];
  for (const fileName of listing.files) {
    const stem = workflowFileStem(fileName)!;
    const relPath = `${WORKFLOWS_DIR}/${fileName}`;
    try {
      const source = await fs.readFile(
        path.join(companionPath, ...WORKFLOWS_DIR.split("/"), fileName),
        "utf8",
      );
      namedFiles.push({ relPath, stem, source });
    } catch (error) {
      readErrors.push(readProblem(relPath, error));
    }
  }

  const catalog = assembleCatalog(
    companionPath,
    legacySource,
    namedFiles,
    options,
    legacyUnreadable,
  );
  const workflows = await Promise.all(
    catalog.workflows.map(async (wf) => {
      if (wf.file === null) return wf;
      const warnings = (await missingSkills(companionPath, wf)).map(
        (skill) =>
          `${skill} is not in the companion's skills; the stage runs it only when the Agent Runtime has it`,
      );
      return { ...wf, warnings };
    }),
  );

  return { workflows, invalid: [...readErrors, ...catalog.invalid] };
}
