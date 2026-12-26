import { readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  MATE_CORE_SKILLS,
  MATE_OPENSPEC_SKILLS,
} from "../../../packages/mate-core/src/tools/setup/mate.ts";

const root = join(import.meta.dir, "..");
const page = join(root, "content", "docs", "capabilities", "index.mdx");

const LISTS = [
  {
    name: "skills that run OpenSpec",
    pattern: /installs the skills that run OpenSpec:([^.]*)\./,
    skills: MATE_OPENSPEC_SKILLS,
    source: "MATE_OPENSPEC_SKILLS",
  },
  {
    name: "general skills",
    pattern: /mate's general skills\s+\(([^)]*)\)/,
    skills: MATE_CORE_SKILLS,
    source: "MATE_CORE_SKILLS",
  },
] as const;

export function skillListProblems(text: string): string[] {
  return LISTS.flatMap(({ name, pattern, skills, source }) => {
    const list = pattern.exec(text)?.[1];
    if (list === undefined) return [`no list of the ${name} found; expected ${pattern}`];
    const listed = [...list.matchAll(/`([^`]+)`/g)].map((match) => match[1]!);
    const installed: readonly string[] = skills;
    return [
      ...installed
        .filter((skill) => !listed.includes(skill))
        .map((skill) => `add \`${skill}\` to the ${name}: ${source} installs it`),
      ...listed
        .filter((skill) => !installed.includes(skill))
        .map((skill) => `remove \`${skill}\` from the ${name}: ${source} does not install it`),
    ];
  });
}

if (import.meta.main) {
  const problems = skillListProblems(readFileSync(page, "utf8"));
  if (problems.length > 0) {
    console.error(
      `check-skills: ${relative(root, page)} disagrees with packages/mate-core/src/tools/setup/mate.ts:`,
    );
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  console.log(
    `check-skills: the skill lists match all ${MATE_CORE_SKILLS.length + MATE_OPENSPEC_SKILLS.length} installed skills`,
  );
}
