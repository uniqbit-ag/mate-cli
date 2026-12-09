import path from "node:path";

import { applyMateSkills, MATE_CORE_SKILLS, teardownMateSkills } from "../mate";
import { skillIgnoreEntries } from "../mate-skill-copies";
import type {
  CapabilityPlugin,
  ManagedOutputRecorder,
  RuntimeContributionsByRuntime,
  SetupContext,
} from "../plugin";
import { getSharedSkillsDir, isSharedSkillRootActive } from "../providers/agents-skill-root";

/** Mate skills without a pre-seeded `Skill(...)` permission. */
const UNPERMITTED: ReadonlySet<string> = new Set(["mate-create-report"]);

const claudeSkillsDir = (companionPath: string) => path.join(companionPath, ".claude", "skills");

async function teardownRoot(
  skillsDir: string,
  companionPath: string,
  recorder?: ManagedOutputRecorder,
): Promise<void> {
  await teardownMateSkills(skillsDir, companionPath, recorder, MATE_CORE_SKILLS);
}

/**
 * Mate's general skills, which need no workflow: deployed for every companion, never selected
 * and never saved to `framework.yaml`. OpenSpec's own skills come with the openspec capability.
 */
export function createMateSkillsPlugin(): CapabilityPlugin {
  return {
    id: "mate-skills",
    kind: "capability",
    label: "Mate skills",
    description: "Deploy Mate's general skills to every active Agent Runtime.",
    defaultSelected: true,
    selectable: false,
    isEnabled: () => true,
    getRuntimeContributions(): RuntimeContributionsByRuntime {
      return {
        claude: {
          permissionEntries: MATE_CORE_SKILLS.filter((skill) => !UNPERMITTED.has(skill)).map(
            (skill) => `Skill(${skill})`,
          ),
        },
      };
    },
    // Copies are regenerated on every sync, so they are never committed.
    gitignoreEntries: () => skillIgnoreEntries(MATE_CORE_SKILLS),
    persistGitignoreEntries: true,
    async apply(ctx) {
      if (ctx.activeProviders.includes("claude")) {
        await applyMateSkills(
          claudeSkillsDir(ctx.companionPath),
          "claude",
          ctx.managedOutput,
          MATE_CORE_SKILLS,
        );
      }
      if (isSharedSkillRootActive(ctx.activeProviders)) {
        await applyMateSkills(
          getSharedSkillsDir(ctx.companionPath),
          "agents",
          ctx.managedOutput,
          MATE_CORE_SKILLS,
        );
      }
    },
    async teardown(ctx) {
      await teardownRoot(claudeSkillsDir(ctx.companionPath), ctx.companionPath, ctx.managedOutput);
      await teardownRoot(
        getSharedSkillsDir(ctx.companionPath),
        ctx.companionPath,
        ctx.managedOutput,
      );
    },
    forProvider: {
      claude: {
        async apply() {},
        async teardown(ctx: SetupContext) {
          await teardownRoot(
            claudeSkillsDir(ctx.companionPath),
            ctx.companionPath,
            ctx.managedOutput,
          );
        },
      },
      opencode: {
        async apply() {},
        async teardown(ctx: SetupContext) {
          if (!isSharedSkillRootActive(ctx.activeProviders)) {
            await teardownRoot(
              getSharedSkillsDir(ctx.companionPath),
              ctx.companionPath,
              ctx.managedOutput,
            );
          }
        },
      },
    },
  };
}
