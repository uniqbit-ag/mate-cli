import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { FRAMEWORK_NAME } from "../../../framework";
import { companionBlockMarkers } from "../../../runtime/managed-block";
import { applySetupCompatibilities } from "../../setup";
import { createReactDoctorPlugin } from "../capabilities/react-doctor";
import type { CapabilityPlugin, SetupContext } from "../plugin";
import { createClaudePlugin } from "./claude";
import { createOpenCodePlugin } from "./opencode";
import { createAgyPlugin } from "./agy";
import { createPiPlugin } from "./pi";

const TEAM_TEXT = "# Team rules\n\nUse tabs.\n";
const ACME_SECTION = "## Acme guidance\n\nUse the acme tools.";
const GUIDANCE_START = companionBlockMarkers(FRAMEWORK_NAME).start;

const tempRoots: string[] = [];

async function makeCompanion(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "shared-readers-"));
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

/** A capability that declares a guidance section for the shared readers. */
function guidanceCapability(): CapabilityPlugin {
  return {
    id: "acme",
    kind: "capability",
    label: "Acme",
    description: "declares a guidance section",
    defaultSelected: false,
    isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme"),
    async apply() {},
    async teardown() {},
    getRuntimeContributions: () => ({
      opencode: { guidanceSections: [{ content: ACME_SECTION }] },
    }),
  };
}

function registry(withPi = true) {
  return [
    createClaudePlugin(),
    createOpenCodePlugin(),
    ...(withPi ? [createPiPlugin()] : []),
    createAgyPlugin(),
    createReactDoctorPlugin(),
    guidanceCapability(),
  ];
}

async function runPass(companionPath: string, allowedAgents: string[], withPi = true) {
  await applySetupCompatibilities(
    companionPath,
    { allowedAgents, capabilities: [{ name: "react-doctor" }, { name: "acme" }] },
    "sync",
    registry(withPi),
  );
}

async function seedTeamText(companionPath: string): Promise<void> {
  await fs.writeFile(path.join(companionPath, "AGENTS.md"), TEAM_TEXT, "utf8");
}

async function exists(target: string): Promise<boolean> {
  return fs.access(target).then(
    () => true,
    () => false,
  );
}

async function expectSharedSurface(companionPath: string): Promise<void> {
  const agentsMd = await fs.readFile(path.join(companionPath, "AGENTS.md"), "utf8");
  expect(agentsMd).toContain("# Team rules");
  expect(agentsMd).toContain("Use tabs.");
  expect(agentsMd).toContain(GUIDANCE_START);
  expect(agentsMd).toContain(ACME_SECTION);
  expect(
    await exists(path.join(companionPath, ".agents", "skills", "mate-react-doctor", "SKILL.md")),
  ).toBe(true);
}

/** Every file under a directory with its text, the root path masked, so two trees compare in one assertion. */
async function snapshot(root: string, dir = root): Promise<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) Object.assign(result, await snapshot(root, full));
    else
      result[path.relative(root, full)] = (await fs.readFile(full, "utf8")).replaceAll(
        root,
        "<root>",
      );
  }
  return result;
}

function teardownContext(companionPath: string, activeProviders: string[]): SetupContext {
  return {
    companionPath,
    config: { allowedAgents: activeProviders, capabilities: [] },
    mode: "sync",
    activeProviders,
  };
}

describe("shared readers of AGENTS.md and .agents/skills", () => {
  for (const allowedAgents of [
    ["pi"],
    ["claude", "pi"],
    ["opencode", "pi"],
    ["agy"],
    ["claude", "agy"],
  ]) {
    test(`[${allowedAgents.join(", ")}] keeps team text, guidance, and skill trees`, async () => {
      const companionPath = await makeCompanion();
      await seedTeamText(companionPath);

      await runPass(companionPath, allowedAgents);

      await expectSharedSurface(companionPath);
    });
  }

  const dropMoves: [string[], string[]][] = [
    [["claude", "pi"], ["pi"]],
    [["claude", "agy"], ["agy"]],
    [["pi", "agy"], ["agy"]],
    [["opencode", "pi"], ["pi"]],
    [
      ["claude", "opencode", "pi"],
      ["opencode", "pi"],
    ],
    [
      ["claude", "opencode", "pi"],
      ["claude", "pi"],
    ],
  ];
  for (const [before, after] of dropMoves) {
    test(`[${before.join(", ")}] then [${after.join(", ")}] keeps the shared surface`, async () => {
      const companionPath = await makeCompanion();
      await seedTeamText(companionPath);
      await runPass(companionPath, before);

      await runPass(companionPath, after);

      await expectSharedSurface(companionPath);
    });
  }

  test("dropping claude removes its settings and keeps AGENTS.md", async () => {
    const companionPath = await makeCompanion();
    await seedTeamText(companionPath);
    await runPass(companionPath, ["claude", "pi"]);
    expect(await exists(path.join(companionPath, ".claude", "settings.local.json"))).toBe(true);

    await runPass(companionPath, ["pi"]);

    expect(await exists(path.join(companionPath, ".claude"))).toBe(false);
    expect(await fs.readFile(path.join(companionPath, "CLAUDE.md"), "utf8")).not.toContain(
      GUIDANCE_START,
    );
    expect(await exists(path.join(companionPath, "AGENTS.md"))).toBe(true);
  });

  /** AGENTS.md as each of three passes left it, starting from a file with team text. */
  async function agentsAfterThreePasses(allowedAgents: string[]): Promise<string[]> {
    const companionPath = await makeCompanion();
    await seedTeamText(companionPath);
    const passes: string[] = [];
    for (let pass = 0; pass < 3; pass++) {
      await runPass(companionPath, allowedAgents);
      passes.push(await fs.readFile(path.join(companionPath, "AGENTS.md"), "utf8"));
    }
    return passes;
  }

  const blankLinesCollapsed = (text: string) => text.replace(/\n{2,}/g, "\n\n");

  for (const allowedAgents of [["pi"], ["claude", "pi"], ["opencode", "pi"]]) {
    test(`[${allowedAgents.join(", ")}] AGENTS.md settles after the second pass`, async () => {
      const [first, second, third] = await agentsAfterThreePasses(allowedAgents);

      expect(Buffer.from(third!).equals(Buffer.from(second!))).toBe(true);
      expect(blankLinesCollapsed(second!)).toBe(blankLinesCollapsed(first!));
      expect(first).toContain("Use tabs.");
    });
  }

  test("[pi] changes AGENTS.md between the first two passes exactly as [opencode] alone does", async () => {
    const pi = await agentsAfterThreePasses(["pi"]);
    const opencode = await agentsAfterThreePasses(["opencode"]);

    expect(pi).toEqual(opencode);
  });

  test("a pi-only pass keeps AGENTS.md through claude and opencode teardown", async () => {
    const claudeCompanion = await makeCompanion();
    await fs.writeFile(path.join(claudeCompanion, "AGENTS.md"), TEAM_TEXT, "utf8");
    await createClaudePlugin().teardown(teardownContext(claudeCompanion, ["pi"]));
    expect(await fs.readFile(path.join(claudeCompanion, "AGENTS.md"), "utf8")).toBe(TEAM_TEXT);

    const opencodeCompanion = await makeCompanion();
    const withBlock = `${TEAM_TEXT}\n${GUIDANCE_START}\nmate guidance\n${companionBlockMarkers(FRAMEWORK_NAME).end}\n`;
    await fs.writeFile(path.join(opencodeCompanion, "AGENTS.md"), withBlock, "utf8");
    await createOpenCodePlugin().teardown(teardownContext(opencodeCompanion, ["pi"]));
    expect(await fs.readFile(path.join(opencodeCompanion, "AGENTS.md"), "utf8")).toBe(withBlock);
  });

  test("companions without pi produce the same output with or without the pi provider", async () => {
    for (const allowedAgents of [["claude"], ["opencode"], ["claude", "opencode"]]) {
      const without = await makeCompanion();
      const withPi = await makeCompanion();
      await seedTeamText(without);
      await seedTeamText(withPi);

      await runPass(without, allowedAgents, false);
      await runPass(withPi, allowedAgents, true);

      expect(await snapshot(withPi)).toEqual(await snapshot(without));
    }
  });
});
