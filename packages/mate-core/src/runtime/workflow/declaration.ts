import { readdirSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

import semver from "semver";
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  parse,
  parseDocument,
  type YAMLError,
} from "yaml";

import { branchSettingProblem } from "../branch-template";
import { engineFloor } from "../engine-floor";
import { raisedEngineRange } from "../engine-range";
import { companionFrameworkConfigPath, companionHasOpenSpec } from "../policy";
import { OPENSPEC_CHANGE_FOLDERS, OPENSPEC_SPECS_DIR } from "./change-folders";
import { folderPattern, patternsOverlap } from "./globs";
import {
  ARCHIVE_ONLY_HOOK,
  BUILTIN_ARTIFACT_TYPE,
  isArchiveOnly,
  BUILTIN_BY_ID,
  BUILTIN_BY_SKILL,
  DEFAULT_PATH,
  isMateStageSkill,
  mateStageSkill,
  namedPathFile,
  OPENSPEC_STAGE_SKILLS,
  skillStageOf,
  usesArtifactPathSyntax,
  usesStageTexts,
  WORKFLOW_FILE,
  WORKFLOW_VERSION,
  WORKFLOWS_DIR,
  type DeclaredArtifactType,
  type InvalidWorkflowFile,
  type StageTexts,
  type Workflow,
  type WorkflowHook,
  type WorkflowPathsVerdict,
  type WorkflowProblem,
  type WorkflowSource,
  type WorkflowReview,
  type WorkflowStage,
  type WorkflowBranch,
  type WorkflowVerdict,
} from "./workflow";
import { errorMessage } from "../error-message";
import { errnoCode } from "../errno";
import { isRecord } from "../is-record";

/**
 * First Mate release that reads `delivery: none`, `builtin: archive-only` and a `WORKFLOW_FILE`
 * without `stages`: the `engines.mate` floor they need.
 */
export const ARTIFACT_PATHS_VERSION = engineFloor("1.0.2-canary.11");

/** First Mate release that reads `description`, `when` and `outputs` on a stage. */
export const STAGE_TEXTS_VERSION = engineFloor("1.1.0-canary.6");

/** First Mate release that reads a workflow's `branch` section; older ones refuse the file. */
export const WORKFLOW_BRANCH_VERSION = engineFloor("1.1.0-canary.6");

export * from "./workflow";

const DEPRECATED_SUBMIT_ALIAS = "mate-archive-change";

export const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const keyAt = (at: string, key: string): string => (at ? `${at}.${key}` : key);

export function labelOf(id: string): string {
  const words = id.replaceAll("-", " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export class Problems {
  readonly list: WorkflowProblem[] = [];
  /** When false, no problem repeats a hook or a line of the file. */
  readonly quotesFile: boolean;

  constructor(quotesFile = true) {
    this.quotesFile = quotesFile;
  }

  add(at: string, message: string): void {
    this.list.push({ path: at, message });
  }

  unknownKeys(value: Record<string, unknown>, known: readonly string[], at: string): void {
    for (const key of Object.keys(value)) {
      if (!known.includes(key)) this.add(keyAt(at, key), `unknown key \`${key}\``);
    }
  }
}

const PLAIN_KEY = /^[A-Za-z0-9_-]+$/;

/** A misplaced hook can end up as a key, and most problems name the key they are about. */
function findUnquotableKeys(node: unknown, at: string, problems: Problems): void {
  if (isMap(node)) {
    for (const { key, value } of node.items) {
      const name = isScalar(key) ? String(key.value) : "";
      const isMergeKey = isScalar(key) && typeof key.value === "symbol";
      const plain = isMergeKey || PLAIN_KEY.test(name);
      const place = keyAt(at, plain ? name : "?");
      if (!plain) problems.add(place, "a key uses letters, digits, hyphens and underscores");
      findUnquotableKeys(value, place, problems);
    }
  } else if (isSeq(node)) {
    node.items.forEach((item, index) => findUnquotableKeys(item, `${at}[${index}]`, problems));
  }
}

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

function pathProblem(value: unknown): string | null {
  if (typeof value !== "string" || value === "") return "must be a path";
  if (value.includes("\\")) return "uses `/` as its separator";
  if (value.startsWith("/")) return "must be relative to the companion";
  const segments = value.replace(/\/$/, "").split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "must stay inside the companion, without `.`, `..` or empty segments";
  }
  if (segments[0] === ".mate") return "`.mate/` is mate's";
  return null;
}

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

const HIDES_OR_REWRITES_TEXT =
  // oxlint-disable-next-line no-control-regex -- matching control characters is the point
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/;

const BUILTIN_HOOKS: Record<string, readonly string[]> = {
  "submit.check": [],
  "publish.apply": [ARCHIVE_ONLY_HOOK],
  "publish.validate": [],
};

const PLACEHOLDER = /^\{(?:name|id|change|archive|files)\}/;

const isQuote = (char: string | undefined): char is "'" | '"' => char === "'" || char === '"';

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
      const which = problems.quotesFile ? `named \`${text}\`` : "of this name";
      problems.add(keyAt(at, key), `mate ships no built-in \`${group}\` hook ${which}`);
      return undefined;
    }
    return { builtin: text };
  }
  if (HIDES_OR_REWRITES_TEXT.test(text)) {
    problems.add(keyAt(at, key), "`run` holds a control or invisible character");
    return undefined;
  }
  if (quotedPlaceholder(text)) {
    problems.add(
      keyAt(at, key),
      "mate quotes a placeholder itself; write it outside any quotes, and pass `{files}` to a nested shell as arguments: `sh -c '… \"$@\"' sh {files}`",
    );
  }
  if (text.includes("{archive}") && type.archive === undefined) {
    problems.add(keyAt(at, key), "`{archive}` needs the type to declare `archive`");
  }
  return { run: text };
}

export function parseReviews(value: unknown, at: string, problems: Problems): WorkflowReview[] {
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

/** The `change` and `archive` templates of a declared artifact type. */
export function parseFolders(
  value: Record<string, unknown>,
  at: string,
  problems: Problems,
): Pick<DeclaredArtifactType, "change" | "archive"> {
  const changeProblem = templateProblem(value.change, "{name}");
  if (changeProblem) problems.add(keyAt(at, "change"), changeProblem);
  if (value.archive !== undefined) {
    const archiveProblem = templateProblem(value.archive, "{id}");
    if (archiveProblem) problems.add(keyAt(at, "archive"), archiveProblem);
  }
  return {
    change: value.change as string,
    ...(value.archive === undefined ? {} : { archive: value.archive as string }),
  };
}

/** The usable globs of a declared artifact type's `published` list. */
export function parsePublished(
  globs: readonly unknown[],
  at: string,
  problems: Problems,
): string[] {
  return globs.flatMap((glob, index) => {
    const problem =
      pathProblem(glob) ??
      (/[{}[\]!]/.test(glob as string) ? "uses only `*`, `?` and `**` as wildcards" : null);
    if (!problem) return [glob as string];
    problems.add(`${keyAt(at, "published")}[${index}]`, problem);
    return [];
  });
}

function parseArtifactType(
  name: string,
  value: unknown,
  problems: Problems,
): DeclaredArtifactType | null {
  const at = keyAt("artifacts", name);
  if (name === BUILTIN_ARTIFACT_TYPE) {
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
    ["change", "published", "archive", "reviews", "delivery", "submit", "publish"],
    at,
  );
  const before = problems.list.length;

  const folders = parseFolders(value, at, problems);
  if (value.delivery !== undefined && value.delivery !== "none") {
    problems.add(keyAt(at, "delivery"), "`delivery` is `none` or absent");
  }

  const type: DeclaredArtifactType = {
    name,
    ...folders,
    published: [],
    reviews: parseReviews(value.reviews, keyAt(at, "reviews"), problems),
    hooks: { apply: { run: "" } },
    ...(value.delivery === "none" ? { delivery: "none" as const } : {}),
  };

  const submit = value.submit;
  if (submit !== undefined) {
    if (!isRecord(submit)) {
      problems.add(keyAt(at, "submit"), "`submit` is a mapping with `check`");
    } else {
      problems.unknownKeys(submit, ["check"], keyAt(at, "submit"));
      if (submit.check !== undefined) {
        const check = parseHook(submit.check, "submit.check", type, `${at}.submit.check`, problems);
        if (check) type.hooks.check = check;
      }
    }
  }

  const publish = value.publish;
  if (!isRecord(publish)) {
    problems.add(keyAt(at, "publish"), "`publish` is a mapping with `apply`");
  } else {
    problems.unknownKeys(publish, ["apply", "validate"], keyAt(at, "publish"));
    if (publish.apply === undefined) {
      problems.add(`${at}.publish.apply`, "`publish.apply` is required");
    } else {
      const apply = parseHook(
        publish.apply,
        "publish.apply",
        type,
        `${at}.publish.apply`,
        problems,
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
      );
      if (validate) type.hooks.validate = validate;
    }
  }

  const archiveOnly = isArchiveOnly(type.hooks.apply);
  const publishesNothing =
    archiveOnly &&
    (value.published === undefined ||
      (Array.isArray(value.published) && value.published.length === 0));
  if (archiveOnly && type.archive === undefined) {
    problems.add(
      keyAt(at, "archive"),
      `\`${ARCHIVE_ONLY_HOOK}\` needs \`archive\`: publication keeps the change folder there`,
    );
  }
  if (Array.isArray(value.published) && value.published.length > 0) {
    type.published = parsePublished(value.published, at, problems);
  } else if (!publishesNothing) {
    problems.add(keyAt(at, "published"), "`published` lists at least one path glob");
  }

  return problems.list.length === before ? type : null;
}

interface ReservedPattern {
  kind: "reserved";
  pattern: string;
  problem: string;
}

interface DeclaredPattern {
  kind: "declared";
  at: string;
  type: string;
  pattern: string;
  published: boolean;
}

type OwnedPattern = ReservedPattern | DeclaredPattern;

const RESERVED_PATTERNS: readonly ReservedPattern[] = [
  {
    pattern: `${OPENSPEC_CHANGE_FOLDERS.source}/**`,
    problem: "overlaps the built-in type's changes",
  },
  { pattern: `${OPENSPEC_SPECS_DIR}/**`, problem: "overlaps the built-in type's specs" },
  { pattern: ".mate/**", problem: "`.mate/` is mate's" },
].map((entry): ReservedPattern => ({ kind: "reserved", ...entry }));

export function findOverlaps(types: readonly DeclaredArtifactType[], problems: Problems): void {
  const owned: OwnedPattern[] = [...RESERVED_PATTERNS];
  for (const type of types) {
    const at = keyAt("artifacts", type.name);
    const declared = (entryAt: string, pattern: string, published: boolean): DeclaredPattern => ({
      kind: "declared",
      at: entryAt,
      type: type.name,
      pattern,
      published,
    });
    const mine: DeclaredPattern[] = [
      declared(keyAt(at, "change"), folderPattern(type.change), false),
      ...(type.archive === undefined
        ? []
        : [declared(keyAt(at, "archive"), folderPattern(type.archive), false)]),
      ...type.published.map((pattern, index) =>
        declared(`${keyAt(at, "published")}[${index}]`, pattern, true),
      ),
    ];
    for (const entry of mine) {
      for (const other of owned) {
        const sameTypeOutputs =
          entry.published &&
          other.kind === "declared" &&
          other.published &&
          entry.type === other.type;
        if (sameTypeOutputs || !patternsOverlap(entry.pattern, other.pattern)) continue;
        problems.add(
          entry.at,
          other.kind === "reserved" ? other.problem : `overlaps \`${other.at}\``,
        );
      }
      owned.push(entry);
    }
  }
}

function parseArtifacts(value: unknown, problems: Problems): DeclaredArtifactType[] {
  if (value === undefined) return [];
  if (!isRecord(value)) {
    problems.add("artifacts", "`artifacts` maps a type name to its paths and hooks");
    return [];
  }
  const types = Object.entries(value).flatMap(([name, entry]) => {
    const type = parseArtifactType(name, entry, problems);
    return type ? [type] : [];
  });
  findOverlaps(types, problems);
  return types;
}

export interface StageRules {
  /** The types `submit` can name. */
  types: readonly DeclaredArtifactType[];
  openspec: boolean;
  source: WorkflowSource;
  /** The built-in stage that alone may run `skill`; every Mate stage skill has one by default. */
  ownerOf?: (skill: string) => { id: string; skill: string } | undefined;
}

function parseSteps(
  value: unknown,
  stage: string | undefined,
  at: string,
  problems: Problems,
  stageBySkill: Map<string, string>,
  { openspec, ownerOf = (skill) => BUILTIN_BY_SKILL.get(skill) }: StageRules,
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
    if (skill === DEPRECATED_SUBMIT_ALIAS) {
      problems.add(skillAt, `\`${skill}\` is never a step`);
      return;
    }
    if (!openspec && OPENSPEC_STAGE_SKILLS.includes(skill)) {
      problems.add(skillAt, `\`${skill}\` needs the openspec capability`);
      return;
    }
    const owner = ownerOf(skill);
    if (owner && owner.id !== stage) {
      problems.add(skillAt, `\`${skill}\` belongs to \`${owner.id}\``);
      return;
    }
    if (skills.includes(skill)) {
      problems.add(skillAt, `\`${skill}\` appears twice in its stage`);
      return;
    }
    if (owner && skill !== owner.skill && !skills.includes(owner.skill)) {
      problems.add(skillAt, `\`${skill}\` stands after \`${owner.skill}\``);
      return;
    }
    const other = stageBySkill.get(skill);
    if (other !== undefined) {
      problems.add(
        skillAt,
        `\`${skill}\` is already a step of \`${other}\`; a skill is one step of the Delivery Path`,
      );
      return;
    }
    stageBySkill.set(skill, stage ?? at);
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

const STAGE_KEYS = [
  "id",
  "label",
  "description",
  "optional",
  "when",
  "steps",
  "outputs",
  "review",
  "artifact",
] as const;

/** The stages that end every path and are never optional. */
const REQUIRED_STAGES = ["submit", "publish"] as const;

function parseStageTexts(
  entry: Record<string, unknown>,
  at: string,
  problems: Problems,
): StageTexts {
  const texts: StageTexts = {};
  const required = REQUIRED_STAGES.find((id) => id === entry.id);
  for (const key of ["description", "when", "outputs"] as const) {
    if (key === "when" && required) continue;
    const text = optionalText(entry, key, problems, at);
    if (text !== undefined) texts[key] = text;
  }
  if (required) {
    if (entry.when !== undefined) {
      problems.add(keyAt(at, "when"), `\`${required}\` always runs and takes no \`when\``);
    }
  } else if (
    entry.when !== undefined &&
    (entry.optional === undefined || entry.optional === false)
  ) {
    problems.add(keyAt(at, "when"), "`when` needs `optional: true`");
  }
  if (entry.outputs !== undefined && entry.steps === undefined && entry.review !== undefined) {
    problems.add(keyAt(at, "outputs"), "`outputs` needs `steps`");
  }
  return texts;
}

export const NEEDS_STAGES = "a custom workflow declares its `stages`";

interface ParsedStages {
  stages: WorkflowStage[];
  submitArtifact: string;
}

interface StageList extends ParsedStages {
  /** The id of each listed stage; undefined for one without a usable id. */
  ids: Array<string | undefined>;
}

/** Parses each stage on its own, without the rule on how the list ends. */
export function parseStageList(
  value: readonly unknown[],
  problems: Problems,
  rules: StageRules,
): StageList {
  const { types, openspec, source } = rules;
  const result: ParsedStages = {
    stages: [],
    submitArtifact: BUILTIN_ARTIFACT_TYPE,
  };
  const ids: Array<string | undefined> = [];
  const reviewed = new Set<string>();
  const stageBySkill = new Map<string, string>();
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
    const texts = parseStageTexts(entry, at, problems);
    const label =
      typeof entry.label === "string" && entry.label.trim() !== ""
        ? entry.label
        : (BUILTIN_BY_ID.get(id ?? "")?.label ?? labelOf(id ?? ""));

    if (entry.artifact !== undefined) {
      const artifactAt = keyAt(at, "artifact");
      if (id !== "submit") {
        problems.add(artifactAt, "only `submit` sets `artifact`");
      } else if (typeof entry.artifact !== "string") {
        problems.add(artifactAt, "`artifact` must be text");
      } else if (entry.artifact === BUILTIN_ARTIFACT_TYPE && !openspec) {
        problems.add(artifactAt, "the `openspec` type needs the openspec capability");
      } else if (
        entry.artifact !== BUILTIN_ARTIFACT_TYPE &&
        !types.some((type) => type.name === entry.artifact)
      ) {
        problems.add(artifactAt, `unknown artifact type \`${entry.artifact}\``);
      } else {
        result.submitArtifact = entry.artifact;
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
      const again =
        review === "schema" ? reviewed.size > 0 : review.some((artifact) => reviewed.has(artifact));
      if (again || reviewed.has("schema")) {
        problems.add(keyAt(at, "review"), "an artifact is reviewed in one review stage only");
      }
      for (const artifact of review === "schema" ? ["schema"] : review) reviewed.add(artifact);
      if (id !== undefined) {
        result.stages.push({ id, label, kind: "review", optional, source, review, ...texts });
      }
      return;
    }
    const skills = parseSteps(entry.steps, id, keyAt(at, "steps"), problems, stageBySkill, rules);
    if (id !== undefined) {
      result.stages.push({ ...skillStageOf(id, label, optional, skills, source), ...texts });
    }
  });

  return { ...result, ids };
}

function parseStages(value: unknown, problems: Problems, rules: StageRules): ParsedStages {
  if (value === undefined || !Array.isArray(value) || value.length === 0) {
    problems.add(
      "stages",
      value === undefined ? NEEDS_STAGES : "`stages` is a list ending with `submit` then `publish`",
    );
    return { stages: [], submitArtifact: BUILTIN_ARTIFACT_TYPE };
  }
  const { ids, ...result } = parseStageList(value, problems, rules);

  const publishAt = ids.indexOf("publish");
  const ends = ids.length >= 2 && ids.at(-2) === "submit" && ids.at(-1) === "publish";
  if (!ends) {
    const after =
      publishAt >= 0 && publishAt < ids.length - 1 ? `stages[${publishAt + 1}]` : "stages";
    problems.add(after, "`submit` and `publish` end the path, in that order");
  }
  for (const id of REQUIRED_STAGES) {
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

const isPatternList = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every((pattern) => typeof pattern === "string" && pattern.trim() !== "");

function parseBranch(value: unknown, problems: Problems): WorkflowBranch | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    problems.add(
      "branch",
      "`branch` is a mapping with `template`, `kinds`, `ticket` and `protected`",
    );
    return undefined;
  }
  problems.unknownKeys(value, ["template", "kinds", "ticket", "protected"], "branch");
  const branch: WorkflowBranch = { kinds: [] };
  if (value.ticket !== undefined) {
    if (value.ticket === "none" || value.ticket === "jira") branch.ticket = value.ticket;
    else problems.add("branch.ticket", "`ticket` is `none` or `jira`");
  }
  if (value.protected !== undefined) {
    if (isPatternList(value.protected)) branch.protected = [...value.protected];
    else problems.add("branch.protected", "`protected` is a list of branch patterns");
  }
  if (value.template === undefined) {
    if (value.kinds !== undefined) problems.add("branch.kinds", "kinds needs {kind} in a template");
    return branch;
  }
  const problem = branchSettingProblem(value.template, value.kinds);
  if (problem) {
    problems.add(keyAt("branch", problem.key), problem.rule);
    return branch;
  }
  branch.template = value.template as string;
  branch.kinds = [...((value.kinds as string[]) ?? [])];
  return branch;
}

export interface ParseOptions {
  /** Whether the companion has the openspec capability; its parts are refused without it. */
  openspec?: boolean;
  source?: WorkflowSource;
  /** Parses a named path file, whose submit names one of these types, declared in `WORKFLOW_FILE`. */
  named?: { artifacts: DeclaredArtifactType[] };
  /** As for {@link Problems}; true by default. */
  quotesFile?: boolean;
}

export function optionalText(
  value: Record<string, unknown>,
  key: string,
  problems: Problems,
  at = "",
): string | undefined {
  const text = value[key];
  if (text === undefined) return undefined;
  if (typeof text === "string" && text.trim() !== "") return text;
  problems.add(keyAt(at, key), `\`${key}\` must be text`);
  return undefined;
}

const parseYaml = (source: string) =>
  parseDocument(source, {
    version: "1.2",
    schema: "core",
    uniqueKeys: true,
    merge: false,
    strict: true,
  });

export const DELIVERY_MODE = "delivery";

/** The top-level `mode` of a declaration; null without one or when the text cannot be parsed. */
export function declaredMode(source: string): { mode: unknown } | null {
  let document: ReturnType<typeof parseYaml>;
  try {
    document = parseYaml(source);
  } catch {
    return null;
  }
  if (document.errors.length > 0) return null;
  try {
    const value: unknown = document.toJS({ maxAliasCount: -1 });
    return isRecord(value) && Object.hasOwn(value, "mode") ? { mode: value.mode } : null;
  } catch (error) {
    const undefinedAlias = error instanceof ReferenceError;
    return !undefinedAlias && document.has("mode") ? { mode: document.get("mode") } : null;
  }
}

type InvalidWorkflow = Extract<WorkflowVerdict, { ok: false }>;

function yamlProblem({ code, linePos }: YAMLError): string {
  const [start] = linePos ?? [];
  const position = start ? ` at line ${start.line}, column ${start.col}` : "";
  return `invalid YAML (${code})${position}`;
}

/** The mapping `source` declares; null, with the reason in `problems`, when no key can be read. */
export function parseDeclaration(
  source: string,
  problems: Problems,
): Record<string, unknown> | null {
  const document = parseYaml(source);
  for (const error of document.errors) {
    problems.add("", problems.quotesFile ? error.message : yamlProblem(error));
  }
  if (!problems.quotesFile) findUnquotableKeys(document.contents, "", problems);
  if (problems.list.length > 0) return null;
  findAnchors(document.contents, "", problems);
  if (problems.list.length > 0) return null;

  const value: unknown = document.toJS();
  if (!isRecord(value)) {
    problems.add("", "the declaration is a mapping with `version: 1`");
    return null;
  }
  const { version } = value;
  if (version === undefined) {
    problems.add("version", "`version: 1` is required");
  } else if (
    typeof version === "number" &&
    Number.isInteger(version) &&
    version > WORKFLOW_VERSION
  ) {
    problems.add("version", `version ${version} needs a newer mate to read it`);
    return null;
  } else if (version !== WORKFLOW_VERSION) {
    problems.add("version", "`version` must be 1");
  }
  return value;
}

/** Parses and validates the declaration text; `file` is its companion-relative path. */
export function parseWorkflow(
  source: string,
  file: string = WORKFLOW_FILE,
  { openspec = true, source: stageSource = "declared", named, quotesFile }: ParseOptions = {},
): { ok: true; workflow: Workflow } | InvalidWorkflow {
  const problems = new Problems(quotesFile);
  const value = parseDeclaration(source, problems);
  if (value === null) return { ok: false, file, problems: problems.list };
  const delivery = named !== undefined && value.mode === DELIVERY_MODE;
  problems.unknownKeys(
    value,
    [
      "version",
      "branch",
      "stages",
      "artifacts",
      ...(named ? ["label", "description"] : []),
      ...(delivery ? ["mode", "id", "itemLabel"] : []),
    ],
    "",
  );
  const name = path.posix.basename(file, ".yaml");
  if (delivery && value.id !== undefined && value.id !== name) {
    problems.add("id", `\`id\` must be the file's name, \`${name}\``);
  }
  if (named && value.artifacts !== undefined) {
    problems.add("artifacts", `artifact types are declared in \`${WORKFLOW_FILE}\``);
  }
  if (named && value.branch !== undefined) {
    problems.add("branch", `branch naming is declared in \`${WORKFLOW_FILE}\``);
  }
  const label = named ? optionalText(value, "label", problems) : undefined;
  const description = named ? optionalText(value, "description", problems) : undefined;
  const itemLabel = delivery ? optionalText(value, "itemLabel", problems) : undefined;

  const branch = named ? undefined : parseBranch(value.branch, problems);
  const artifacts = named ? named.artifacts : parseArtifacts(value.artifacts, problems);
  const keepsBuiltinStages =
    !named &&
    openspec &&
    value.stages === undefined &&
    (value.artifacts !== undefined || value.branch !== undefined);
  const parsed: ParsedStages = keepsBuiltinStages
    ? builtinStages()
    : parseStages(value.stages, problems, { types: artifacts, openspec, source: stageSource });
  if (problems.list.length > 0) {
    const branchValid = !named && !problems.list.some(({ path: at }) => at === "branch");
    const verdict: InvalidWorkflow = { ok: false, file, problems: problems.list };
    if (branchValid) verdict.branch = branch ?? null;
    return verdict;
  }
  return {
    ok: true,
    workflow: {
      file,
      ...parsed,
      artifacts,
      warnings: [],
      ...(label === undefined ? {} : { label }),
      ...(description === undefined ? {} : { description }),
      ...(itemLabel === undefined ? {} : { itemLabel }),
      ...(branch === undefined ? {} : { branch }),
    },
  };
}

async function isFile(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

const SKILL_ROOTS = [".claude/skills", ".agents/skills"] as const;

async function missingSkills(companionPath: string, workflow: Workflow): Promise<string[]> {
  const skills = new Set(
    workflow.stages.flatMap((stage) =>
      stage.kind === "skill" && stage.source === "declared"
        ? stage.steps.map((step) => step.skill).filter((skill) => !isMateStageSkill(skill))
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

export const BUILTIN_WORKFLOW_FILE = path.join(
  import.meta.dirname,
  "../../templates/workflows/openspec.yaml",
);

/** The text of the shipped declaration of the built-in path. */
export function builtinWorkflowText(): string {
  return readFileSync(BUILTIN_WORKFLOW_FILE, "utf8");
}

let builtin: Workflow | undefined;

/**
 * The workflow of a companion with the openspec capability and no declaration: the shipped
 * declaration, parsed once; each call gets its own copy. Throws when it is invalid, a Mate bug.
 */
export function builtinWorkflow(): Workflow {
  if (builtin) return structuredClone(builtin);
  const verdict = parseWorkflow(builtinWorkflowText(), BUILTIN_WORKFLOW_FILE, {
    openspec: true,
    source: "default",
  });
  if (!verdict.ok) {
    throw new Error(
      `invalid built-in workflow ${BUILTIN_WORKFLOW_FILE}: ${verdict.problems.map((p) => `${p.path}: ${p.message}`).join("; ")}`,
    );
  }
  builtin = { ...verdict.workflow, file: null };
  return structuredClone(builtin);
}

function builtinStages(): ParsedStages {
  const { stages, submitArtifact } = builtinWorkflow();
  return { stages, submitArtifact };
}

const readText = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return null;
    throw error;
  }
};

function namedFiles(companionPath: string): string[] {
  try {
    return readdirSync(path.join(companionPath, ...WORKFLOWS_DIR.split("/")), {
      withFileTypes: true,
    })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".yaml"))
      .map((entry) => entry.name)
      .toSorted();
  } catch (error) {
    if (errnoCode(error) === "ENOENT") return [];
    throw error;
  }
}

function declaredEngines(companionPath: string): unknown {
  try {
    const parsed: unknown = parse(
      readFileSync(companionFrameworkConfigPath(companionPath), "utf8"),
    );
    return isRecord(parsed) ? parsed.engines : undefined;
  } catch {
    return undefined;
  }
}

/** The name a {@link WorkflowProblem} path gives the companion-relative declaration `file`. */
export const shortName = (file: string): string =>
  path.posix.relative(path.posix.dirname(WORKFLOW_FILE), file);

function prefixed(file: string, problems: readonly WorkflowProblem[]): WorkflowProblem[] {
  const short = shortName(file);
  return problems.map((problem) => ({
    path: problem.path ? `${short}: ${problem.path}` : short,
    message: problem.message,
  }));
}

const FLOORED_SYNTAX = [
  {
    version: ARTIFACT_PATHS_VERSION,
    syntax: `\`delivery: none\`, \`builtin: ${ARCHIVE_ONLY_HOOK}\` or a workflow without \`stages\``,
    uses: usesArtifactPathSyntax,
    defaultOnly: true,
  },
  {
    version: STAGE_TEXTS_VERSION,
    syntax: "`description`, `when` or `outputs` on a stage",
    uses: usesStageTexts,
    defaultOnly: false,
  },
  {
    version: WORKFLOW_BRANCH_VERSION,
    syntax: "a `branch` section",
    uses: (workflow: Workflow) => workflow.branch !== undefined,
    defaultOnly: true,
  },
];

/** The one `engines.mate` floor that covers all syntax in `workflows`, or null when it is met. */
function missingFloor(
  readEngines: () => unknown,
  workflows: readonly Workflow[],
): { files: string[]; problem: WorkflowProblem } | null {
  const floored = FLOORED_SYNTAX.flatMap(({ version, syntax, uses, defaultOnly }) => {
    const files = workflows
      .filter((workflow) => (!defaultOnly || workflow.file === WORKFLOW_FILE) && uses(workflow))
      .map((workflow) => workflow.file ?? WORKFLOW_FILE);
    return files.length > 0 ? [{ version, syntax, files }] : [];
  });
  if (floored.length === 0) return null;
  const engines = readEngines();
  const unmet = floored.filter(({ version }) => raisedEngineRange(engines, version) !== null);
  const highest = unmet
    .map(({ version }) => version)
    .toSorted(semver.compare)
    .at(-1);
  if (highest === undefined) return null;
  const found = unmet.map(
    ({ syntax, files }) =>
      `${files.map((file) => `\`${shortName(file)}\``).join(", ")} (${syntax})`,
  );
  return {
    files: [...new Set(unmet.flatMap(({ files }) => files))],
    problem: {
      path: "framework.yaml: engines.mate",
      message: `set \`engines.mate: "${raisedEngineRange(engines, highest)}"\`, needed by ${found.join(" and ")}; an older mate reads these workflows as invalid`,
    },
  };
}

interface WorkflowFailure {
  file: string;
  problems: readonly WorkflowProblem[];
}

interface DefaultPath {
  workflow: Workflow | null;
  /** Whether the companion has a `WORKFLOW_FILE`, usable or not. */
  declared: boolean;
  branch?: WorkflowBranch | null;
  problems: WorkflowProblem[];
}

function readDefaultPath(
  companionPath: string,
  openspec: boolean,
  quotesFile: boolean,
): DefaultPath {
  const source = readText(path.join(companionPath, ...WORKFLOW_FILE.split("/")));
  if (source === null) {
    const workflow = openspec ? builtinWorkflow() : null;
    return { workflow, declared: false, branch: null, problems: [] };
  }
  const verdict = parseWorkflow(source, WORKFLOW_FILE, { openspec, quotesFile });
  if (verdict.ok) {
    const { workflow } = verdict;
    return { workflow, declared: true, branch: workflow.branch ?? null, problems: [] };
  }
  return { workflow: null, declared: true, branch: verdict.branch, problems: verdict.problems };
}

const UNREADABLE_DEFAULT: DefaultPath = { workflow: null, declared: true, problems: [] };

const lacksDefaultPath = ({ declared, workflow }: DefaultPath): boolean =>
  !declared && workflow === null;

type NamedVerdict = { workflow: Workflow } | { problems: WorkflowProblem[] };

const refused = (message: string): NamedVerdict => ({ problems: [{ path: "", message }] });

/** The problem of a file whose text makes the parser throw; the parser's error may quote it. */
export const UNPARSABLE = "mate cannot read this file";

function parseNamed(
  name: string,
  text: string,
  openspec: boolean,
  artifacts: DeclaredArtifactType[],
  quotesFile: boolean,
): NamedVerdict {
  if (name === DEFAULT_PATH) {
    return refused(`\`${DEFAULT_PATH}\` names the path of \`${WORKFLOW_FILE}\``);
  }
  if (!NAME.test(name)) return refused("a path name uses lower-case letters, digits and hyphens");
  try {
    const verdict = parseWorkflow(text, namedPathFile(name), {
      openspec,
      named: { artifacts },
      quotesFile,
    });
    return verdict.ok ? { workflow: verdict.workflow } : { problems: verdict.problems };
  } catch (error) {
    return refused(quotesFile ? `${UNPARSABLE}: ${errorMessage(error)}` : UNPARSABLE);
  }
}

const NEEDS_DEFAULT_PATH: WorkflowProblem = {
  path: "",
  message: `named paths need \`${WORKFLOW_FILE}\` or the openspec capability`,
};

/** `parsed`, judged as the one file that needs a default path and an `engines.mate` floor. */
function judgeAlone(
  parsed: NamedVerdict,
  defaultPath: DefaultPath,
  readEngines: () => unknown,
): NamedVerdict {
  const problems = "problems" in parsed ? [...parsed.problems] : [];
  if (lacksDefaultPath(defaultPath)) problems.push(NEEDS_DEFAULT_PATH);
  if ("workflow" in parsed) {
    const floor = missingFloor(readEngines, [parsed.workflow]);
    if (floor) problems.push(floor.problem);
  }
  return "workflow" in parsed && problems.length === 0 ? parsed : { problems };
}

interface ReadOptions {
  /**
   * Takes a file or folder that cannot be read as an invalid one instead of throwing, and quotes
   * no file in a problem.
   */
  lenient?: boolean;
}

interface WorkflowFiles {
  verdict: WorkflowPathsVerdict;
  /** Every unusable file mate reads, once each, a left out `mode: delivery` file included. */
  invalid: InvalidWorkflowFile[];
}

function readPaths(companionPath: string, { lenient = false }: ReadOptions = {}): WorkflowFiles {
  const openspec = companionHasOpenSpec(companionPath);
  const leadingFailures: WorkflowFailure[] = [];
  const namedFailures: WorkflowFailure[] = [];
  const ownProblems = new Map<string, WorkflowProblem[]>();
  const blame = (file: string, problems: readonly WorkflowProblem[]): void => {
    ownProblems.set(file, [...(ownProblems.get(file) ?? []), ...problems]);
  };
  const failLeading = (file: string, problems: readonly WorkflowProblem[]): void => {
    leadingFailures.push({ file, problems });
    blame(file, problems);
  };
  const failNamed = (file: string, problems: readonly WorkflowProblem[]): void => {
    namedFailures.push({ file, problems: prefixed(file, problems) });
    blame(file, problems);
  };
  const readOr = <T>(file: string, read: () => T, unreadable: T): T => {
    try {
      return read();
    } catch (error) {
      if (!lenient) throw error;
      const message = errnoCode(error) === undefined ? UNPARSABLE : errorMessage(error);
      failLeading(file, [{ path: "", message }]);
      return unreadable;
    }
  };

  const defaultPath = readOr(
    WORKFLOW_FILE,
    () => readDefaultPath(companionPath, openspec, !lenient),
    UNREADABLE_DEFAULT,
  );
  if (defaultPath.problems.length > 0) failLeading(WORKFLOW_FILE, defaultPath.problems);

  const names: string[] = [];
  const leftOut: string[] = [];
  const leftOutProblems: WorkflowProblem[] = [];
  const named = new Map<string, Workflow>();
  const floored: Workflow[] = defaultPath.workflow ? [defaultPath.workflow] : [];
  const readEngines = () => declaredEngines(companionPath);
  for (const entry of readOr(WORKFLOWS_DIR, () => namedFiles(companionPath), [])) {
    const name = entry.slice(0, -".yaml".length);
    const file = namedPathFile(name);
    let text: string | null;
    try {
      text = readText(path.join(companionPath, ...file.split("/")));
    } catch (error) {
      names.push(name);
      failNamed(file, [{ path: "", message: errorMessage(error) }]);
      continue;
    }
    if (text === null) continue;
    const declared = declaredMode(text);
    if (declared && declared.mode !== DELIVERY_MODE) {
      leftOut.push(file);
      continue;
    }
    const artifacts = defaultPath.workflow?.artifacts ?? [];
    const parsed = parseNamed(name, text, openspec, artifacts, !lenient);
    if (declared) {
      const judged = judgeAlone(parsed, defaultPath, readEngines);
      if ("workflow" in judged) {
        named.set(name, judged.workflow);
      } else {
        leftOut.push(file);
        leftOutProblems.push(...prefixed(file, judged.problems));
        blame(file, judged.problems);
      }
      continue;
    }
    names.push(name);
    if ("problems" in parsed) {
      failNamed(file, parsed.problems);
    } else {
      named.set(name, parsed.workflow);
      floored.push(parsed.workflow);
    }
  }

  const floor = missingFloor(readEngines, floored);
  if (floor) {
    leadingFailures.push({ file: floor.files[0]!, problems: [floor.problem] });
    for (const file of floor.files) blame(file, [floor.problem]);
  }

  if (names.length > 0 && lacksDefaultPath(defaultPath)) {
    const first = namedPathFile(names[0]!);
    namedFailures.push({ file: first, problems: prefixed(first, [NEEDS_DEFAULT_PATH]) });
    for (const name of names) blame(namedPathFile(name), [NEEDS_DEFAULT_PATH]);
  }

  const invalid = [...ownProblems].map(([file, problems]) => ({ file, problems }));
  const failures = [...leadingFailures, ...namedFailures];
  if (failures.length > 0) {
    const verdict: WorkflowPathsVerdict = {
      ok: false,
      file: failures[0]!.file,
      problems: failures.flatMap(({ problems }) => problems),
    };
    if (defaultPath.branch !== undefined) verdict.branch = defaultPath.branch;
    return { verdict, invalid };
  }
  const paths = defaultPath.workflow === null ? null : { default: defaultPath.workflow, named };
  return { verdict: { ok: true, paths, leftOut, leftOutProblems }, invalid };
}

export async function withWarnings(companionPath: string, workflow: Workflow): Promise<Workflow> {
  const warnings = (await missingSkills(companionPath, workflow)).map(
    (skill) =>
      `${skill} is not in the companion's skills; the stage runs it only when the Agent Runtime has it`,
  );
  return { ...workflow, warnings };
}

/**
 * Every Delivery Path of the companion as one verdict: a problem in any file makes it invalid,
 * and no reader falls back to another path. Without a declaration the default path is the
 * built-in one, or the companion has no workflow without OpenSpec. A companion's own skill is
 * never read for a Mate line: its steps are reported through session guidance, or count once a
 * later step is recorded.
 */
export async function loadWorkflows(companionPath: string): Promise<WorkflowPathsVerdict> {
  return verdictWithWarnings(companionPath, readPaths(companionPath).verdict);
}

/**
 * {@link loadWorkflows} for a reader that lists files one by one: a file or folder that cannot be
 * read is one more invalid file and hides no other, and no problem quotes a file.
 */
export async function inspectWorkflows(companionPath: string): Promise<WorkflowFiles> {
  const { verdict, invalid } = readPaths(companionPath, { lenient: true });
  return { verdict: await verdictWithWarnings(companionPath, verdict), invalid };
}

/**
 * Judges `text` as the file of the named path `name`, as {@link loadWorkflows} would judge it
 * beside the companion's `WORKFLOW_FILE`. Without a companion there is no openspec capability,
 * no artifact type and no `engines.mate`. No problem quotes the text.
 */
export async function checkNamedPath(
  name: string,
  text: string,
  companionPath?: string,
): Promise<NamedVerdict> {
  if (companionPath === undefined) {
    const none: DefaultPath = { workflow: null, declared: false, problems: [] };
    return judgeAlone(parseNamed(name, text, false, [], false), none, () => undefined);
  }
  const openspec = companionHasOpenSpec(companionPath);
  let defaultPath: DefaultPath;
  try {
    defaultPath = readDefaultPath(companionPath, openspec, false);
  } catch {
    defaultPath = UNREADABLE_DEFAULT;
  }
  const artifacts = defaultPath.workflow?.artifacts ?? [];
  const parsed = parseNamed(name, text, openspec, artifacts, false);
  const judged = judgeAlone(parsed, defaultPath, () => declaredEngines(companionPath));
  return "workflow" in judged
    ? { workflow: await withWarnings(companionPath, judged.workflow) }
    : judged;
}

async function verdictWithWarnings(
  companionPath: string,
  verdict: WorkflowPathsVerdict,
): Promise<WorkflowPathsVerdict> {
  if (!verdict.ok || verdict.paths === null) return verdict;
  const { paths } = verdict;
  const declared = async (workflow: Workflow) =>
    workflow.file === null ? workflow : withWarnings(companionPath, workflow);
  const named = new Map(
    await Promise.all(
      [...paths.named].map(async ([name, workflow]) => [name, await declared(workflow)] as const),
    ),
  );
  return { ...verdict, paths: { default: await declared(paths.default), named } };
}

/**
 * {@link loadWorkflows} without the missing-skill warnings, for a reader that cannot wait: session
 * guidance and the session banner. A file that cannot be read counts as invalid.
 */
export function readWorkflows(companionPath: string): WorkflowPathsVerdict {
  try {
    return readPaths(companionPath).verdict;
  } catch (error) {
    const message = errorMessage(error);
    return { ok: false, file: WORKFLOW_FILE, problems: [{ path: "", message }] };
  }
}

const defaultOf = (verdict: WorkflowPathsVerdict): WorkflowVerdict =>
  verdict.ok ? { ok: true, workflow: verdict.paths?.default ?? null } : verdict;

/** The default path of {@link loadWorkflows}, for a reader that handles no change. */
export async function loadWorkflow(companionPath: string): Promise<WorkflowVerdict> {
  return defaultOf(await loadWorkflows(companionPath));
}

/** The default path of {@link readWorkflows}. */
export function readWorkflow(companionPath: string): WorkflowVerdict {
  return defaultOf(readWorkflows(companionPath));
}
