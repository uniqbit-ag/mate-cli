import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { MATE_CORE_SKILLS, MATE_SKILLS } from "../../tools/setup/mate";
import { companionAgentsText, companionSkills } from "./companion-context";

let companion: string;

const config = (capabilities: string) =>
  `type: companion\nallowedAgents: [claude]\ncapabilities: [${capabilities}]\n`;

beforeEach(() => {
  companion = fs.mkdtempSync(path.join(os.tmpdir(), "mate-companion-context-"));
  write(".mate/config/framework.yaml", config(""));
});

afterEach(() => fs.rmSync(companion, { recursive: true, force: true }));

function write(relative: string, content: string | Uint8Array): void {
  const file = path.join(companion, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** The skills besides Mate's general ones, which every companion gets. */
const ownSkills = async () => {
  const general = new Set<string>(MATE_CORE_SKILLS);
  return (await companionSkills(companion)).filter((entry) => !general.has(entry.name));
};

const skill = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n`;

describe("companion skills", () => {
  test("loads each skill with its description and text files, sorted", async () => {
    write(
      ".claude/skills/mate-propose-change/SKILL.md",
      skill("mate-propose-change", "Propose acme."),
    );
    write(".claude/skills/mate-propose-change/references/openspec-propose.md", "# Propose\n");
    write(".claude/skills/mate-propose-change/logo.png", new Uint8Array([137, 80, 0, 71]));
    write(".claude/skills/acme-review/SKILL.md", skill("acme-review", "Review acme."));

    const skills = await ownSkills();
    expect(skills.map((entry) => entry.name)).toEqual(["acme-review", "mate-propose-change"]);
    expect(skills[1]).toEqual({
      name: "mate-propose-change",
      description: '"Propose acme."',
      content: "# mate-propose-change\n",
      files: [{ path: "references/openspec-propose.md", content: "# Propose\n" }],
    });
  });

  test("a description with a colon survives the harness's unquoted frontmatter", async () => {
    write(".claude/skills/acme-review/SKILL.md", skill("acme-review", '"Review: acme\n  code."'));
    const [loaded] = await companionSkills(companion);
    const rendered = `---\nname: acme-review\ndescription: ${loaded!.description}\n---\n`;
    expect(Bun.YAML.parse(rendered.split("---")[1]!)).toEqual({
      name: "acme-review",
      description: "Review: acme code.",
    });
  });

  test("skips a directory without a described SKILL.md or with an invalid name", async () => {
    write(".claude/skills/acme-empty/notes.md", "no skill here\n");
    write(".claude/skills/acme-bare/SKILL.md", "# no frontmatter\n");
    write(".claude/skills/Acme_Bad/SKILL.md", skill("Acme_Bad", "Bad name."));
    expect(await ownSkills()).toEqual([]);
  });

  test("a companion without skills of its own has Mate's general skills only", async () => {
    expect((await companionSkills(companion)).map((entry) => entry.name)).toEqual(
      [...MATE_CORE_SKILLS].toSorted((a, b) => a.localeCompare(b)),
    );
  });

  describe("Mate skills", () => {
    test("come from the installed Mate for enabled capabilities; the companion is not written", async () => {
      write(".mate/config/framework.yaml", config("{ name: openspec }, { name: react-doctor }"));

      const names = (await companionSkills(companion)).map((entry) => entry.name);
      expect(names).toEqual(
        [...MATE_SKILLS, "mate-react-doctor"].toSorted((a, b) => a.localeCompare(b)),
      );
      expect(fs.readdirSync(companion)).toEqual([".mate"]);
    });

    test("replace a stale companion copy of the same name", async () => {
      write(".mate/config/framework.yaml", config("{ name: react-doctor }"));
      write(".claude/skills/mate-react-doctor/SKILL.md", skill("mate-react-doctor", "Stale acme."));
      write(".claude/skills/acme-review/SKILL.md", skill("acme-review", "Review acme."));

      const skills = await ownSkills();
      expect(skills.map((entry) => entry.name)).toEqual(["acme-review", "mate-react-doctor"]);
      expect(skills[1]?.description).not.toBe('"Stale acme."');
    });

    test("a disabled capability leaves the companion's copy as it is", async () => {
      write(
        ".claude/skills/mate-react-doctor/SKILL.md",
        skill("mate-react-doctor", "Verify acme."),
      );

      const [loaded] = await ownSkills();
      expect(loaded?.description).toBe('"Verify acme."');
    });
  });
});

describe("companion agent instructions", () => {
  test("are the trimmed AGENTS.md, or empty without one", async () => {
    expect(await companionAgentsText(companion)).toBe("");
    write("AGENTS.md", "- Use acme names in examples.\n");
    expect(await companionAgentsText(companion)).toBe("- Use acme names in examples.");
  });

  test("are empty when AGENTS.md links outside the companion", async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), "mate-companion-outside-"));
    try {
      fs.writeFileSync(path.join(outside, "secret.txt"), "sk-acme\n");
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(companion, "AGENTS.md"));
      expect(await companionAgentsText(companion)).toBe("");
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
