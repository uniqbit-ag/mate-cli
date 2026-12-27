import { describe, expect, test } from "bun:test";

import {
  findAction,
  promptsFor,
  specActionOffers,
  skillInstalledFor,
  SUBJECT_PATTERN,
} from "./actions";

describe("studio actions", () => {
  const show = findAction("show-me")!;

  test("registers show-me for specs", () => {
    expect(show).toMatchObject({ skill: "mate-show-me", label: "Show me", subject: "spec" });
    expect(findAction("rm-rf")).toBeNull();
    expect(findAction(undefined)).toBeNull();
  });

  test("builds the per-agent prompt", () => {
    expect(show.prompts.claude("acme-capability")).toBe("/mate-show-me acme-capability");
    expect(show.prompts.opencode("acme-capability")).toBe(
      "Use the mate-show-me skill on spec acme-capability.",
    );
  });

  test("subjects are safe names", () => {
    expect(SUBJECT_PATTERN.test("acme-capability")).toBe(true);
    for (const bad of ["-x", "a b", "A", "a;b", "", "a".repeat(65)]) {
      expect(SUBJECT_PATTERN.test(bad)).toBe(false);
    }
  });

  test("skill trees per agent", () => {
    const inventory = { claude: ["mate-show-me"], opencode: [], agents: [] };
    expect(skillInstalledFor(inventory, "mate-show-me", "claude")).toBe(true);
    expect(skillInstalledFor(inventory, "mate-show-me", "opencode")).toBe(false);
    expect(
      skillInstalledFor(
        { claude: [], opencode: [], agents: ["mate-show-me"] },
        "mate-show-me",
        "opencode",
      ),
    ).toBe(true);
    expect(
      skillInstalledFor(
        { claude: [], opencode: [], agents: ["mate-show-me"] },
        "mate-show-me",
        "claude",
      ),
    ).toBe(false);
  });

  describe("specActionOffers", () => {
    const ALL = ["claude", "opencode"];

    test("offers a prompt for each runtime with the skill, Claude first", () => {
      const both = { claude: ["mate-show-me"], opencode: ["mate-show-me"], agents: [] };
      expect(specActionOffers(both, ALL)[0]!.copyAgents).toEqual(["claude", "opencode"]);
      expect(specActionOffers({ ...both, claude: [] }, ALL)[0]!.copyAgents).toEqual(["opencode"]);
    });

    test("a runtime the companion does not allow is not named", () => {
      const shared = { claude: ["mate-show-me"], opencode: [], agents: ["mate-show-me"] };
      expect(specActionOffers(shared, ["claude"])[0]!.copyAgents).toEqual(["claude"]);
      expect(specActionOffers(shared, [])).toEqual([]);
    });

    test("other runtimes reading the shared tree get a prompt without a name, after the named ones", () => {
      const shared = { claude: ["mate-show-me"], opencode: [], agents: ["mate-show-me"] };
      expect(specActionOffers(shared, ["pi"])[0]!.copyAgents).toEqual(["shared"]);
      expect(specActionOffers(shared, ["agy"])[0]!.copyAgents).toEqual(["shared"]);
      expect(specActionOffers(shared, ["pi", "claude"])[0]!.copyAgents).toEqual([
        "claude",
        "shared",
      ]);
      expect(specActionOffers(shared, ["opencode", "agy"])[0]!.copyAgents).toEqual([
        "opencode",
        "shared",
      ]);
      expect(specActionOffers({ ...shared, agents: [] }, ["pi"])).toEqual([]);
      expect(specActionOffers({ ...shared, agents: [] }, ["claude", "pi"])[0]!.copyAgents).toEqual([
        "claude",
      ]);
      expect(promptsFor(show, ["shared"], "acme-capability")).toEqual({
        shared: "Use the mate-show-me skill on spec acme-capability.",
      });
    });

    test("no installed skill offers nothing", () => {
      expect(specActionOffers({ claude: [], opencode: [], agents: [] }, ALL)).toEqual([]);
      expect(specActionOffers(undefined, ALL)).toEqual([]);
    });
  });
});
