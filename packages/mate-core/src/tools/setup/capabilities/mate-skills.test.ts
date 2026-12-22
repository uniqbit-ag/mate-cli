import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { OPENSPEC_STAGE_SKILLS } from "../../../runtime/workflow/workflow";
import { MATE_CORE_SKILLS, MATE_OPENSPEC_SKILLS, MATE_SKILLS } from "../mate";
import type { SetupContext } from "../plugin";
import { createMateSkillsPlugin } from "./mate-skills";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function companion(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "acme-mate-skills-"));
  roots.push(dir);
  return dir;
}

const ctx = (companionPath: string, activeProviders: string[]): SetupContext => ({
  companionPath,
  activeProviders,
  mode: "setup",
  config: { allowedAgents: activeProviders, capabilities: [] },
});

const listed = async (dir: string) =>
  (await fs.readdir(dir).catch(() => [] as string[])).toSorted((a, b) => a.localeCompare(b));

describe("the skill lists", () => {
  test("split every Mate skill into general and OpenSpec-bound ones", () => {
    expect([...MATE_CORE_SKILLS, ...MATE_OPENSPEC_SKILLS].toSorted()).toEqual(
      [...MATE_SKILLS].toSorted(),
    );
  });

  test("mate-step is deployed with the openspec capability, never as a workflow stage", () => {
    expect(MATE_OPENSPEC_SKILLS).toContain("mate-step");
    expect(MATE_CORE_SKILLS).not.toContain("mate-step");
    expect(OPENSPEC_STAGE_SKILLS).not.toContain("mate-step");
    expect<readonly string[]>([...MATE_OPENSPEC_SKILLS].toSorted()).toEqual(
      [...OPENSPEC_STAGE_SKILLS, "mate-step"].toSorted(),
    );
  });
});

describe("createMateSkillsPlugin", () => {
  test("is always enabled and never offered in setup", () => {
    const plugin = createMateSkillsPlugin();
    expect(plugin.isEnabled({ allowedAgents: [], capabilities: [] })).toBe(true);
    expect(plugin.selectable).toBe(false);
  });

  test("deploys the general skills to every active root without openspec", async () => {
    const root = await companion();

    await createMateSkillsPlugin().apply(ctx(root, ["claude", "opencode"]));

    const general = [...MATE_CORE_SKILLS].toSorted((a, b) => a.localeCompare(b));
    expect(await listed(path.join(root, ".claude", "skills"))).toEqual(general);
    expect(await listed(path.join(root, ".agents", "skills"))).toEqual(general);
    // mate-step rides the openspec capability: a companion without it never gets the driver.
    expect(await listed(path.join(root, ".claude", "skills"))).not.toContain("mate-step");
    expect(await listed(path.join(root, ".agents", "skills"))).not.toContain("mate-step");
    await expect(
      fs.access(path.join(root, ".claude", "skills", "mate-show-me", "SKILL.md")),
    ).resolves.toBeNull();
    for (const runtimeRoot of [".claude", ".agents"]) {
      await expect(
        fs.access(
          path.join(root, runtimeRoot, "skills", "mate-write-pr", "references", "merge-light.md"),
        ),
      ).resolves.toBeNull();
    }
  });

  test("permits each general skill but create-report, and no OpenSpec skill", async () => {
    const contributions = await createMateSkillsPlugin().getRuntimeContributions?.(
      ctx("/tmp/acme", ["claude"]),
    );
    const entries = contributions?.claude?.permissionEntries ?? [];
    expect(entries).toContain("Skill(mate-submit-change)");
    expect(entries).toContain("Skill(mate-show-me)");
    expect(entries).not.toContain("Skill(mate-create-report)");
    expect(entries).not.toContain("Skill(mate-propose-change)");
    // The openspec capability pre-seeds the driver, not the general plugin.
    expect(entries).not.toContain("Skill(mate-step)");
  });

  test("ignores the general skill copies by exact name", () => {
    const entries = createMateSkillsPlugin().gitignoreEntries?.(ctx("/tmp/acme", [])) ?? [];
    expect(entries).toContain(".claude/skills/mate-grill-me/");
    expect(entries).toContain(".agents/skills/mate-grill-me/");
    expect(entries).not.toContain(".claude/skills/mate-propose-change/");
    expect(entries).not.toContain(".claude/skills/mate-step/");
    expect(entries).not.toContain(".agents/skills/mate-step/");
  });

  test("removing Claude removes only its copies, leaving a companion skill", async () => {
    const root = await companion();
    const plugin = createMateSkillsPlugin();
    await plugin.apply(ctx(root, ["claude", "opencode"]));
    const own = path.join(root, ".claude", "skills", "acme-review", "SKILL.md");
    await fs.mkdir(path.dirname(own), { recursive: true });
    await fs.writeFile(own, "acme\n");

    await plugin.forProvider!.claude!.teardown(ctx(root, ["opencode"]));

    expect(await listed(path.join(root, ".claude", "skills"))).toEqual(["acme-review"]);
    expect(await listed(path.join(root, ".agents", "skills"))).toContain("mate-grill-me");
  });
});
