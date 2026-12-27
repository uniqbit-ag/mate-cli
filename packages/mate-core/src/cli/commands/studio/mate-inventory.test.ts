import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { collectSkillInventory, readPromptSource } from "./mate-inventory";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("collectSkillInventory", () => {
  test("reports every skill separately for each supported runtime", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-studio-skills-"));
    roots.push(root);
    await fs.mkdir(path.join(root, ".claude", "skills", "custom-skill"), { recursive: true });
    await fs.mkdir(path.join(root, ".claude", "skills", "shared-skill"), { recursive: true });
    await fs.mkdir(path.join(root, ".opencode", "skills", "shared-skill"), { recursive: true });
    await fs.mkdir(path.join(root, ".opencode", "skills", "runtime-only"), { recursive: true });
    await fs.mkdir(path.join(root, ".agents", "skills", "shared-agent-skill"), {
      recursive: true,
    });
    await fs.writeFile(path.join(root, ".claude", "skills", "not-a-skill"), "", "utf8");

    await expect(collectSkillInventory(root)).resolves.toEqual({
      claude: ["custom-skill", "shared-skill"],
      opencode: ["runtime-only", "shared-skill"],
      agents: ["shared-agent-skill"],
    });
  });

  test("returns an empty list when a runtime has no skill tree", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-studio-skills-filter-"));
    roots.push(root);

    await expect(collectSkillInventory(root)).resolves.toEqual({
      claude: [],
      opencode: [],
      agents: [],
    });
  });
});

test("readPromptSource names the runtimes the companion allows, none without a config", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mate-studio-prompts-"));
  roots.push(root);
  await fs.mkdir(path.join(root, ".agents", "skills", "acme-skill"), { recursive: true });
  await fs.mkdir(path.join(root, ".claude", "skills", "mate-show-me"), { recursive: true });
  const skills = { claude: ["mate-show-me"], opencode: [], agents: ["acme-skill"] };

  const file = path.join(root, ".mate", "config", "framework.yaml");
  const problems = async () => (await readPromptSource(root)).promptProblems;
  const problem = async () => {
    const { work, specs } = await problems();
    expect(specs).toBe(work);
    return work;
  };
  expect(await readPromptSource(root)).toMatchObject({ skills, allowedAgents: [] });
  expect(await problem()).toContain("is missing or cannot be read");
  await fs.mkdir(path.join(root, ".mate", "config"), { recursive: true });
  await fs.writeFile(file, "<<<<<<< HEAD\nallowedAgents: [pi]\n=======\n");
  expect(await problem()).toContain("is not valid YAML configuration");
  await fs.writeFile(file, "allowedAgents: []\n");
  expect(await problem()).toMatch(/allows no agent.*mate companion setup/);
  await fs.writeFile(file, "allowedAgents: claude\n");
  expect(await problem()).toMatch(/allowedAgents in .* is not a list. Write it as one/);
  await fs.writeFile(file, "allowedAgents: [pi, claude]\n");
  expect(await readPromptSource(root)).toEqual({
    skills,
    allowedAgents: ["pi", "claude"],
    promptProblems: { work: expect.stringMatching(/explore, propose and apply.*openspec/) },
  });
  await fs.writeFile(file, "allowedAgents: [claude]\ncapabilities:\n  - name: rtk\n");
  expect(await problems()).toEqual({});
  await fs.writeFile(file, "allowedAgents: [pi]\n");
  expect(await problems()).toEqual({
    work: expect.stringMatching(/explore, propose and apply.*mate companion setup/),
    specs: expect.stringMatching(/show a spec.*mate companion setup/),
  });
  await fs.mkdir(path.join(root, ".agents", "skills", "mate-apply-change"));
  expect(await problems()).toEqual({ specs: expect.stringContaining("show a spec") });
  await fs.writeFile(file, "allowedAgents: [codex, claud]\n");
  expect(await problem()).toMatch(/names no agent mate can start \(codex, claud\)/);
});
