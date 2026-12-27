import fs from "node:fs/promises";
import path from "node:path";

import { emitWarning } from "../../../lib/live-progress";
import { Document, isMap, isScalar, isSeq, parseDocument, type YAMLMap, type YAMLSeq } from "yaml";

import {
  locateOpenSpec,
  runOpenSpec,
  type OpenSpecLocation,
  type RunOpenSpec,
} from "../../../lib/openspec-cli";
import { getWrapperBinPath } from "../../../lib/package-paths";
import { wrapperCommand } from "../../../runtime/companion-guidance";
import {
  DEFAULT_SCHEMA,
  LEGACY_SCHEMA_ALIASES,
  SHIPPED_SCHEMAS,
} from "../../../lib/delivery/stages";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import { removeRecorded } from "../managed-output";
import type {
  CapabilityPlugin,
  ManagedOutputRecorder,
  RuntimeContributionsByRuntime,
  SetupContext,
} from "../plugin";
import { mergeDir, pruneEmptyAncestors, type MergeTransform } from "../utils";
import {
  applyMateSkills,
  MATE_OPENSPEC_OWNED_SKILL_NAMES,
  MATE_OPENSPEC_SKILLS,
  readSkillAuthor,
  teardownMateSkills,
} from "../mate";
import { getSharedSkillsDir, isSharedSkillRootActive } from "../providers/agents-skill-root";
import { skillIgnoreEntries } from "../mate-skill-copies";

export const OPENSPEC_SKILLS = [
  "openspec-explore",
  "openspec-propose",
  "openspec-apply-change",
  "openspec-archive-change",
  "openspec-sync-specs",
  "openspec-update-change",
] as const;

/** Written by the OpenSpec `agents` tool beside its skills in the shared root. */
const OPENSPEC_AGENTS_MARKER = ".openspec-target";

export const OPENSPEC_OWNED_ENTRIES = [...OPENSPEC_SKILLS, OPENSPEC_AGENTS_MARKER];

/** Command ids the OpenSpec CLI writes as `.claude/commands/opsx/<id>.md` and `.opencode/commands/opsx-<id>.md`. */
const OPENSPEC_COMMAND_IDS = [
  "explore",
  "new",
  "continue",
  "apply",
  "update",
  "ff",
  "sync",
  "archive",
  "bulk-archive",
  "verify",
  "onboard",
  "propose",
] as const;

const LEGACY_OPENSPEC_SKILL_ROOTS = [".claude", ".agents", ".opencode"] as const;

const MATE_SCHEMA_NAMES: readonly string[] = [
  ...SHIPPED_SCHEMAS,
  ...Object.keys(LEGACY_SCHEMA_ALIASES),
];

const MATE_SCHEMA_SOURCE_ROOT = path.join(
  import.meta.dirname,
  "../../../templates/capabilities/openspec-cap",
);
const MATE_CONVENTIONS_SOURCE = path.join(MATE_SCHEMA_SOURCE_ROOT, "openspec-conventions.yaml");

export const MATE_SPECS_RULE_MARKER = "[mate] ";

/**
 * Delivered through `rules.specs`, the one config hook OpenSpec's archive and
 * sync workflows read when writing main specs. Propose reads it for delta specs
 * too, so the text binds main specs only.
 */
export const MATE_SPECS_RULE = `${MATE_SPECS_RULE_MARKER}A main spec at openspec/specs/<capability>/spec.md MUST begin with flat frontmatter: type: spec, capability: <capability>, repository: <org/repository> (one scalar), areas: [<area>, ...] (a flat list in the delta's scope order), and tags: [openspec/spec]. Project repository and areas from the delta's paired scopes; never copy scopes, change, or delta tags onto a main spec. Delta specs under openspec/changes/<name>/specs/ keep their \`mate:delta\` comment. Full rules: openspec/mate-conventions.yaml.`;

const MANAGED_CONFIG_SCHEMA_ONLY: ReadonlySet<string> = new Set(
  [DEFAULT_SCHEMA, ...Object.keys(LEGACY_SCHEMA_ALIASES)].map((schema) => `schema: ${schema}`),
);

const OPENSPEC_INIT_SCHEMA = "spec-driven";

/** Unfolded output keeps the Mate entry on one line and user scalars unwrapped. */
const CONFIG_TO_STRING = { lineWidth: 0 } as const;

const OPENSPEC_GITIGNORE_ENTRIES = [".openspec-store/"];

export interface OpenSpecPluginDeps {
  runOpenSpec?: RunOpenSpec;
  locateOpenSpec?: () => OpenSpecLocation;
  wrapperBinPath?: () => string;
}

function getClaudeSkillsDir(companionPath: string): string {
  return path.join(companionPath, ".claude", "skills");
}

function getOpenSpecConfigPath(companionPath: string): string {
  return path.join(companionPath, "openspec", "config.yaml");
}

function getMateSchemaDir(companionPath: string, schemaName: string): string {
  return path.join(companionPath, "openspec", "schemas", schemaName);
}

function getMateConventionsPath(companionPath: string): string {
  return path.join(companionPath, "openspec", "mate-conventions.yaml");
}

async function teardownClaudeSkillRoot(
  companionPath: string,
  recorder?: ManagedOutputRecorder,
): Promise<void> {
  const skillsDir = getClaudeSkillsDir(companionPath);
  for (const skill of OPENSPEC_SKILLS) {
    try {
      await removeRecorded(path.join(skillsDir, skill), "openspec", recorder);
    } catch {}
  }
  await teardownMateSkills(skillsDir, companionPath, recorder, MATE_OPENSPEC_OWNED_SKILL_NAMES);
  await pruneEmptyAncestors(skillsDir, companionPath);
}

async function teardownSharedSkillRoot(
  companionPath: string,
  recorder?: ManagedOutputRecorder,
): Promise<void> {
  const skillsDir = getSharedSkillsDir(companionPath);
  await teardownMateSkills(skillsDir, companionPath, recorder, MATE_OPENSPEC_OWNED_SKILL_NAMES);
  for (const name of OPENSPEC_OWNED_ENTRIES) {
    await removeRecorded(path.join(skillsDir, name), "openspec", recorder);
  }
  await pruneEmptyAncestors(skillsDir, companionPath);
}

async function removeLegacyOpenCodeCopies(
  companionPath: string,
  recorder?: ManagedOutputRecorder,
): Promise<void> {
  await teardownMateSkills(
    path.join(companionPath, ".opencode", "skills"),
    companionPath,
    recorder,
  );
}

async function generatedOpenSpecSkills(skillsDir: string): Promise<string[]> {
  const names = (await fs.readdir(skillsDir).catch(() => [])).filter((name) =>
    name.startsWith("openspec-"),
  );
  const generated = await Promise.all(
    names.map(async (name) => {
      const dir = path.join(skillsDir, name);
      const known = (OPENSPEC_SKILLS as readonly string[]).includes(name);
      return known || (await readSkillAuthor(dir)) === "openspec" ? [dir] : [];
    }),
  );
  return generated.flat();
}

async function removeGeneratedOpenSpecOutput(
  companionPath: string,
  recorder?: ManagedOutputRecorder,
): Promise<void> {
  const skills = await Promise.all(
    LEGACY_OPENSPEC_SKILL_ROOTS.map((root) =>
      generatedOpenSpecSkills(path.join(companionPath, root, "skills")),
    ),
  );
  const targets = [
    ...skills.flat(),
    path.join(getSharedSkillsDir(companionPath), OPENSPEC_AGENTS_MARKER),
    ...OPENSPEC_COMMAND_IDS.flatMap((id) => [
      path.join(companionPath, ".claude", "commands", "opsx", `${id}.md`),
      path.join(companionPath, ".opencode", "commands", `opsx-${id}.md`),
    ]),
  ];
  await Promise.all(targets.map((target) => removeRecorded(target, "openspec", recorder)));
  await pruneEmptyAncestorsInTurn(
    new Set(targets.map((target) => path.dirname(target))),
    companionPath,
  );
}

async function pruneEmptyAncestorsInTurn(dirs: Iterable<string>, stopAt: string): Promise<void> {
  for (const dir of dirs) {
    await pruneEmptyAncestors(dir, stopAt);
  }
}

async function applyMateOpenspecSkills(ctx: SetupContext): Promise<void> {
  if (ctx.activeProviders.includes("claude")) {
    await applyMateSkills(
      getClaudeSkillsDir(ctx.companionPath),
      "claude",
      ctx.managedOutput,
      MATE_OPENSPEC_SKILLS,
    );
  }
  if (isSharedSkillRootActive(ctx.activeProviders)) {
    await applyMateSkills(
      getSharedSkillsDir(ctx.companionPath),
      "agents",
      ctx.managedOutput,
      MATE_OPENSPEC_SKILLS,
    );
  }
}

async function initializeOpenSpec(ctx: SetupContext, run: RunOpenSpec): Promise<void> {
  const args = ["init", "--tools", "none", "--force", ctx.companionPath];
  const result = await run(args, { cwd: ctx.companionPath });
  if (result.code !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(`openspec ${args.join(" ")} exited with code ${result.code}: ${detail}`);
  }
  await removeGeneratedOpenSpecOutput(ctx.companionPath, ctx.managedOutput);
}

function isMateSpecsRule(item: unknown): boolean {
  return (
    isScalar(item) &&
    typeof item.value === "string" &&
    item.value.startsWith(MATE_SPECS_RULE_MARKER)
  );
}

type SpecsRules = { kind: "list"; specs: YAMLSeq } | { kind: "absent" } | { kind: "foreign" };

function readSpecsRules(doc: Document): SpecsRules {
  if (doc.contents !== null && !isMap(doc.contents)) return { kind: "foreign" };
  const rules = doc.get("rules", true);
  if (rules === undefined || rules === null) return { kind: "absent" };
  if (!isMap(rules)) return { kind: "foreign" };
  const specs = rules.get("specs", true);
  if (specs === undefined || specs === null) return { kind: "absent" };
  return isSeq(specs) ? { kind: "list", specs } : { kind: "foreign" };
}

function removeMateSpecsRule(doc: Document): boolean {
  const read = readSpecsRules(doc);
  if (read.kind !== "list") return false;
  const { specs } = read;
  const before = specs.items.length;
  specs.items = specs.items.filter((item) => !isMateSpecsRule(item));
  if (specs.items.length === before) return false;
  if (specs.items.length === 0) doc.deleteIn(["rules", "specs"]);
  const rules = doc.get("rules", true);
  if (isMap(rules) && rules.items.length === 0) doc.delete("rules");
  return true;
}

function upsertMateSpecsRule(doc: Document): boolean {
  if (doc.contents === null) doc.contents = doc.createNode({}) as YAMLMap;
  const read = readSpecsRules(doc);
  if (read.kind === "absent") {
    doc.setIn(["rules", "specs"], doc.createNode([MATE_SPECS_RULE]));
    return true;
  }
  if (read.kind === "foreign") return false;
  const { specs } = read;

  const index = specs.items.findIndex(isMateSpecsRule);
  if (index === -1) {
    specs.add(doc.createNode(MATE_SPECS_RULE));
    return true;
  }
  let changed = false;
  const current = specs.items[index];
  if (isScalar(current) && current.value !== MATE_SPECS_RULE) {
    current.value = MATE_SPECS_RULE;
    changed = true;
  }
  const deduplicated = specs.items.filter((item, i) => i === index || !isMateSpecsRule(item));
  if (deduplicated.length !== specs.items.length) {
    specs.items = deduplicated;
    changed = true;
  }
  return changed;
}

async function removeManagedOpenSpecConfig(companionPath: string): Promise<void> {
  const configPath = getOpenSpecConfigPath(companionPath);
  let content: string;
  try {
    content = await fs.readFile(configPath, "utf8");
  } catch {
    return;
  }

  let remaining = content;
  if (!MANAGED_CONFIG_SCHEMA_ONLY.has(content.trim())) {
    const doc = parseDocument(content);
    if (doc.errors.length > 0 || !removeMateSpecsRule(doc)) return;
    remaining = doc.toString(CONFIG_TO_STRING);
  }

  if (MANAGED_CONFIG_SCHEMA_ONLY.has(remaining.trim())) {
    await fs.rm(configPath, { force: true });
    await pruneEmptyAncestors(path.dirname(configPath), companionPath);
  } else {
    await fs.writeFile(configPath, remaining, "utf8");
  }
}

async function ensureManagedOpenSpecConfig(companionPath: string): Promise<void> {
  const configPath = getOpenSpecConfigPath(companionPath);
  let content: string | undefined;
  try {
    content = await fs.readFile(configPath, "utf8");
  } catch {}

  if (content === undefined) {
    await fs.mkdir(path.dirname(configPath), { recursive: true });
    const fresh = new Document({ schema: DEFAULT_SCHEMA, rules: { specs: [MATE_SPECS_RULE] } });
    await fs.writeFile(configPath, fresh.toString(CONFIG_TO_STRING), "utf8");
    return;
  }

  const doc = parseDocument(content);
  if (doc.errors.length > 0) {
    emitWarning(
      `openspec: left openspec/config.yaml unchanged, it is not valid YAML: ${doc.errors[0].message.split("\n")[0]}`,
    );
    return;
  }
  const ruleChanged = upsertMateSpecsRule(doc);
  const current = isMap(doc.contents) ? doc.get("schema") : undefined;
  const schemaChanged =
    isMap(doc.contents) &&
    (current === undefined || current === null || current === OPENSPEC_INIT_SCHEMA);
  if (schemaChanged) doc.set("schema", DEFAULT_SCHEMA);
  if (!schemaChanged && !ruleChanged) return;
  const merged = doc.toString(CONFIG_TO_STRING);
  if (merged !== content) await fs.writeFile(configPath, merged, "utf8");
}

async function teardownOpenSpecSchema(companionPath: string): Promise<void> {
  for (const schemaName of MATE_SCHEMA_NAMES) {
    const schemaDir = getMateSchemaDir(companionPath, schemaName);
    await fs.rm(schemaDir, { recursive: true, force: true });
    await pruneEmptyAncestors(schemaDir, companionPath);
  }

  await fs.rm(getMateConventionsPath(companionPath), { force: true });
  await removeManagedOpenSpecConfig(companionPath);
}

function renameSchema(from: string, to: string): MergeTransform {
  return (fileName, content) =>
    fileName === "schema.yaml"
      ? content
          .replace(new RegExp(`^name: ${from}$`, "m"), `name: ${to}`)
          .replace(/^description: /m, `description: Earlier name of ${from} - `)
      : content.replace(new RegExp(`^schema: ${from}$`, "m"), `schema: ${to}`);
}

async function reconcileOpenSpecSchema(ctx: SetupContext): Promise<void> {
  await Promise.all(
    SHIPPED_SCHEMAS.map((schemaName) =>
      mergeDir(
        path.join(MATE_SCHEMA_SOURCE_ROOT, schemaName),
        getMateSchemaDir(ctx.companionPath, schemaName),
      ),
    ),
  );
  await Promise.all(
    Object.entries(LEGACY_SCHEMA_ALIASES).map(([alias, schemaName]) =>
      mergeDir(
        path.join(MATE_SCHEMA_SOURCE_ROOT, schemaName),
        getMateSchemaDir(ctx.companionPath, alias),
        renameSchema(schemaName, alias),
      ),
    ),
  );
  for (const schemaName of MATE_SCHEMA_NAMES) {
    await fs.rm(
      path.join(getMateSchemaDir(ctx.companionPath, schemaName), "templates", "explore-brief.md"),
      { force: true },
    );
  }
  await fs.copyFile(MATE_CONVENTIONS_SOURCE, getMateConventionsPath(ctx.companionPath));

  await ensureManagedOpenSpecConfig(ctx.companionPath);
}

function isOpenSpecEnabled(config: FrameworkConfig): boolean {
  return (config.capabilities ?? []).some((c) => c.name === "openspec");
}

export function createOpenspecPlugin(deps: OpenSpecPluginDeps = {}): CapabilityPlugin {
  const depsWithDefaults = {
    runOpenSpec: deps.runOpenSpec ?? runOpenSpec,
    locateOpenSpec: deps.locateOpenSpec ?? locateOpenSpec,
    wrapperBinPath: deps.wrapperBinPath ?? getWrapperBinPath,
  };

  return {
    id: "openspec",
    kind: "capability",
    label: "OpenSpec",
    description: "Route OpenSpec commands to the companion root and enable planning workflows.",
    defaultSelected: false,
    isEnabled: isOpenSpecEnabled,
    getRuntimeContributions(): RuntimeContributionsByRuntime {
      return {
        claude: {
          permissionEntries: [
            ...MATE_OPENSPEC_SKILLS.map((skill) => `Skill(${skill})`),
            "Bash(openspec:*)",
            `Bash(${wrapperCommand(depsWithDefaults.wrapperBinPath(), "openspec")}:*)`,
          ],
        },
      };
    },
    gitignoreEntries: (ctx) => [
      ...OPENSPEC_GITIGNORE_ENTRIES,
      ...(isOpenSpecEnabled(ctx.config) ? skillIgnoreEntries(MATE_OPENSPEC_SKILLS) : []),
    ],
    persistGitignoreEntries: true,
    async apply(ctx) {
      if (ctx.mode === "setup" || ctx.regenerateOpenSpec === true) {
        await initializeOpenSpec(ctx, depsWithDefaults.runOpenSpec);
      } else {
        const location = depsWithDefaults.locateOpenSpec();
        if ("missing" in location) emitWarning(`openspec: ${location.missing}`);
      }
      await applyMateOpenspecSkills(ctx);
      await removeLegacyOpenCodeCopies(ctx.companionPath, ctx.managedOutput);
      await reconcileOpenSpecSchema(ctx);
    },
    async teardown(ctx) {
      await teardownClaudeSkillRoot(ctx.companionPath, ctx.managedOutput);
      await teardownSharedSkillRoot(ctx.companionPath, ctx.managedOutput);
      await removeLegacyOpenCodeCopies(ctx.companionPath, ctx.managedOutput);
      await removeGeneratedOpenSpecOutput(ctx.companionPath, ctx.managedOutput);
      await teardownOpenSpecSchema(ctx.companionPath);
    },
    forProvider: {
      claude: {
        async apply() {},
        async teardown(ctx: SetupContext) {
          await teardownClaudeSkillRoot(ctx.companionPath, ctx.managedOutput);
        },
      },
      opencode: {
        async apply() {},
        async teardown(ctx: SetupContext) {
          if (!isSharedSkillRootActive(ctx.activeProviders)) {
            await teardownSharedSkillRoot(ctx.companionPath, ctx.managedOutput);
          }
          await removeLegacyOpenCodeCopies(ctx.companionPath, ctx.managedOutput);
        },
      },
    },
  };
}
