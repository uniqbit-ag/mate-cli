import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { deployReactDoctorSkill } from "../../tools/setup/capabilities/react-doctor";
import { applyMateSkills, MATE_CORE_SKILLS, MATE_OPENSPEC_SKILLS } from "../../tools/setup/mate";
import { isWithin, physicalPath } from "../../runtime/physical-path";
import { FRONTMATTER_PATTERN, readFrontmatter } from "../frontmatter";
import { readCompanionConfig } from "../orchestrator/config-store";
import type { FrameworkConfig } from "../orchestrator/types";

export interface CompanionSkill {
  name: string;
  description: string;
  content: string;
  files: { path: string; content: string }[];
}

const MAX_FILE_BYTES = 256 * 1024;
const SKILL_NAME = /^[a-z0-9][a-z0-9-]*$/;

async function textFile(file: string, realRoot: string): Promise<string | null> {
  if (!isWithin(physicalPath(file), realRoot)) return null;
  const stat = await fs.stat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > MAX_FILE_BYTES) return null;
  const bytes = await fs.readFile(file);
  if (bytes.includes(0)) return null;
  return bytes.toString("utf8");
}

async function skillFiles(
  dir: string,
  realRoot: string,
): Promise<{ path: string; content: string }[]> {
  const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
  const files = await Promise.all(
    entries
      .filter((entry) => entry.isFile())
      .map(async (entry) => {
        const absolute = path.join(entry.parentPath, entry.name);
        const relative = path.relative(dir, absolute).split(path.sep).join("/");
        if (relative === "SKILL.md") return null;
        const content = await textFile(absolute, realRoot);
        return content === null ? null : { path: relative, content };
      }),
  );
  return files
    .filter((file): file is { path: string; content: string } => file !== null)
    .toSorted((a, b) => a.path.localeCompare(b.path));
}

/** `mate-skills` is enabled for every companion; the others only when the config lists them. */
const MATE_SKILL_DEPLOYERS = [
  {
    capability: "mate-skills",
    deploy: (skillsDir: string) =>
      applyMateSkills(skillsDir, "claude", undefined, MATE_CORE_SKILLS),
  },
  {
    capability: "openspec",
    deploy: (skillsDir: string) =>
      applyMateSkills(skillsDir, "claude", undefined, MATE_OPENSPEC_SKILLS),
  },
  { capability: "react-doctor", deploy: deployReactDoctorSkill },
] as const;

async function readSkill(
  dir: string,
  name: string,
  realRoot: string,
): Promise<CompanionSkill | null> {
  const content = await textFile(path.join(dir, "SKILL.md"), realRoot);
  if (content === null) return null;
  const meta = readFrontmatter(content) ?? {};
  const description =
    typeof meta.description === "string" ? meta.description.replace(/\s+/g, " ").trim() : "";
  if (!description) return null;
  // The harness writes its own `name`/`description` frontmatter above `content` and
  // inserts the description unquoted, so it gets a quoted YAML scalar and the body only.
  return {
    name,
    description: JSON.stringify(description),
    content: content.replace(FRONTMATTER_PATTERN, "").trimStart(),
    files: await skillFiles(dir, realRoot),
  };
}

async function readSkills(skillsDir: string, root: string): Promise<CompanionSkill[]> {
  const entries = await fs.readdir(skillsDir, { withFileTypes: true }).catch(() => []);
  const realRoot = physicalPath(root);
  const skills = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && SKILL_NAME.test(entry.name))
      .map((entry) => readSkill(path.join(skillsDir, entry.name), entry.name, realRoot)),
  );
  return skills.filter((skill): skill is CompanionSkill => skill !== null);
}

const mateSkillsByCapabilities = new Map<string, Promise<CompanionSkill[]>>();

function installedMateSkills(config: FrameworkConfig): Promise<CompanionSkill[]> {
  if (!config.allowedAgents?.includes("claude")) return Promise.resolve([]);
  const enabled = new Set([
    "mate-skills",
    ...(config.capabilities ?? []).map((capability) => capability.name),
  ]);
  const deployers = MATE_SKILL_DEPLOYERS.filter((deployer) => enabled.has(deployer.capability));
  if (deployers.length === 0) return Promise.resolve([]);
  const key = deployers.map((deployer) => deployer.capability).join(",");
  let skills = mateSkillsByCapabilities.get(key);
  if (!skills) {
    skills = deployMateSkills(deployers);
    mateSkillsByCapabilities.set(key, skills);
    skills.catch(() => mateSkillsByCapabilities.delete(key));
  }
  return skills;
}

async function deployMateSkills(
  deployers: readonly (typeof MATE_SKILL_DEPLOYERS)[number][],
): Promise<CompanionSkill[]> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "mate-chat-skills-"));
  try {
    for (const deployer of deployers) {
      await deployer.deploy(dir);
    }
    return await readSkills(dir, dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

export async function companionSkills(
  companionPath: string,
  config?: FrameworkConfig,
): Promise<CompanionSkill[]> {
  const [own, mate] = await Promise.all([
    readSkills(path.join(companionPath, ".claude", "skills"), companionPath),
    installedMateSkills(config ?? (await readCompanionConfig(companionPath))),
  ]);
  const byName = new Map([...own, ...mate].map((skill) => [skill.name, skill]));
  return [...byName.values()].toSorted((a, b) => a.name.localeCompare(b.name));
}

export async function companionAgentsText(companionPath: string): Promise<string> {
  const agents = path.join(companionPath, "AGENTS.md");
  return (await textFile(agents, physicalPath(companionPath)))?.trim() ?? "";
}
