import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, test } from "bun:test";

import { registerCompanionAccess } from "./add-dir";

type Hook = (event: Record<string, unknown>) => unknown;
type SkillRecord = Record<string, unknown> & { id: string };

const tempRoots: string[] = [];

afterEach(() => {
  for (const dir of tempRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function fakeApi(existingSkills: SkillRecord[] = []) {
  const hooks = new Map<string, Hook>();
  const skills = new Map(existingSkills.map((skill) => [skill.id, skill]));
  const api = {
    permission: {
      hook: async (name: string, callback: Hook) => {
        hooks.set(`permission.${name}`, callback);
      },
    },
    skill: {
      transform: async (
        transform: (editor: {
          get: (id: string) => SkillRecord | undefined;
          add: (skill: SkillRecord) => void;
          update: (id: string, update: (skill: SkillRecord) => void) => void;
        }) => void,
      ) => {
        transform({
          get: (id) => skills.get(id),
          add: (skill) => skills.set(skill.id, skill),
          update: (id, update) => {
            const skill = skills.get(id);
            if (skill) update(skill);
          },
        });
      },
    },
  };
  return { api: api as never, hooks, skills };
}

function writeSkill(root: string, name: string, frontmatter: string): string {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  fs.writeFileSync(file, `---\n${frontmatter}\n---\nbody\n`, "utf8");
  return file;
}

async function evaluation(
  companion: string,
  action: string,
  resources: string[],
  effect = "ask",
): Promise<{ effect: string; message?: string }> {
  const { api, hooks } = fakeApi();
  await registerCompanionAccess(api, companion);
  const event = { action, resources, effect, message: "acme prompt" };
  await hooks.get("permission.evaluate")!(event);
  return event;
}

describe("companion access registration", () => {
  test("approves external-directory access to the companion", async () => {
    const companion = tempDir("mate-add-dir-");

    const event = await evaluation(companion, "external_directory", [
      companion,
      path.join(companion, "notes", "*"),
    ]);

    expect(event.effect).toBe("allow");
    expect(event).not.toHaveProperty("message");
  });

  test("approves an existing folder inside the companion", async () => {
    const companion = tempDir("mate-add-dir-existing-");
    fs.mkdirSync(path.join(companion, "notes"));

    const event = await evaluation(companion, "external_directory", [
      path.join(companion, "notes", "*"),
    ]);

    expect(event.effect).toBe("allow");
  });

  test("keeps the verdict of another action", async () => {
    const companion = tempDir("mate-add-dir-action-");

    const event = await evaluation(companion, "shell", [path.join(companion, "bin", "acme-tool")]);

    expect(event).toMatchObject({ effect: "ask", message: "acme prompt" });
  });

  test("keeps the prompt when a resource is outside the companion or none is named", async () => {
    const companion = tempDir("mate-add-dir-mixed-");

    const mixed = await evaluation(companion, "external_directory", [
      path.join(companion, "*"),
      "/acme/home/*",
    ]);
    const none = await evaluation(companion, "external_directory", []);

    expect(mixed.effect).toBe("ask");
    expect(none.effect).toBe("ask");
  });

  test("keeps a verdict other than ask", async () => {
    const companion = tempDir("mate-add-dir-deny-");

    const event = await evaluation(
      companion,
      "external_directory",
      [path.join(companion, "*")],
      "deny",
    );

    expect(event.effect).toBe("deny");
  });

  test("treats a sibling folder as outside the companion", async () => {
    const companion = path.join(tempDir("mate-add-dir-sibling-"), "acme-companion");
    fs.mkdirSync(companion);
    fs.mkdirSync(`${companion}-old`);

    const event = await evaluation(companion, "external_directory", [`${companion}-old/*`]);

    expect(event.effect).toBe("ask");
  });

  test("never counts a relative resource, even when the working directory is the companion", async () => {
    const companion = tempDir("mate-add-dir-relative-");
    const cwd = process.cwd();
    process.chdir(companion);

    try {
      const event = await evaluation(companion, "external_directory", ["notes/*"]);

      expect(event.effect).toBe("ask");
    } finally {
      process.chdir(cwd);
    }
  });

  test.skipIf(process.platform === "win32")(
    "judges a missing path under a link out of the companion by where it lands",
    async () => {
      const companion = tempDir("mate-add-dir-link-");
      const outside = tempDir("mate-add-dir-outside-");
      fs.symlinkSync(outside, path.join(companion, "linked"));

      const event = await evaluation(companion, "external_directory", [
        path.join(companion, "linked", "new", "*"),
      ]);

      expect(event.effect).toBe("ask");
    },
  );

  test.skipIf(process.platform === "win32")(
    "keeps the prompt for a link that does not resolve",
    async () => {
      const companion = tempDir("mate-add-dir-unresolved-");
      const outside = tempDir("mate-add-dir-unresolved-outside-");
      fs.symlinkSync(companion, path.join(outside, "in"));
      fs.symlinkSync("missing/../in", path.join(outside, "broken"), "dir");
      fs.symlinkSync("cycle", path.join(companion, "cycle"));
      fs.symlinkSync("missing", path.join(companion, "dangling"));

      const broken = await evaluation(companion, "external_directory", [
        path.join(outside, "broken", "*"),
      ]);
      const cycle = await evaluation(companion, "external_directory", [
        path.join(companion, "cycle", "new", "*"),
      ]);
      const doubled = await evaluation(companion, "external_directory", [
        `${companion}/dangling//*`,
      ]);

      expect(broken.effect).toBe("ask");
      expect(cycle.effect).toBe("ask");
      expect(doubled.effect).toBe("ask");
    },
  );

  test.skipIf(process.platform !== "darwin")(
    "approves a companion spelled through the macOS data volume",
    async () => {
      const companion = path.join("/System/Volumes/Data", tempDir("mate-add-dir-volume-"));

      const event = await evaluation(companion, "external_directory", [path.join(companion, "*")]);

      expect(event.effect).toBe("allow");
    },
  );

  test("approves a folder that does not exist yet and keeps the prompt when it climbs out", async () => {
    const companion = tempDir("mate-add-dir-missing-");

    const inside = await evaluation(companion, "external_directory", [
      path.join(companion, "new", "notes", "*"),
    ]);
    const climbing = await evaluation(companion, "external_directory", [
      `${companion}/new/../../acme/*`,
    ]);

    expect(inside.effect).toBe("allow");
    expect(climbing.effect).toBe("ask");
  });

  test.skipIf(process.platform === "win32")(
    "approves both spellings of a companion configured through a link",
    async () => {
      const companion = tempDir("mate-add-dir-real-");
      const linked = path.join(tempDir("mate-add-dir-alias-"), "acme-companion");
      fs.symlinkSync(companion, linked);

      const event = await evaluation(linked, "external_directory", [
        path.join(companion, "*"),
        path.join(linked, "*"),
      ]);

      expect(event.effect).toBe("allow");
    },
  );

  test.skipIf(process.platform === "win32")(
    "does not follow a trailing glob segment as a file",
    async () => {
      const companion = tempDir("mate-add-dir-glob-");
      const outside = tempDir("mate-add-dir-glob-outside-");
      fs.symlinkSync(companion, path.join(outside, "*"));

      const event = await evaluation(companion, "external_directory", [path.join(outside, "*")]);

      expect(event.effect).toBe("ask");
    },
  );

  test("registers companion skills from both skill roots", async () => {
    const companion = tempDir("mate-add-dir-skills-");
    const agentsSkill = writeSkill(
      path.join(companion, ".agents", "skills"),
      "acme-review",
      'name: acme-review\ndescription: "Review acme changes"',
    );
    const opencodeSkill = writeSkill(
      path.join(companion, ".opencode", "skills", "nested"),
      "Acme Plan",
      "description: Plan acme work",
    );
    const { api, skills } = fakeApi();

    await registerCompanionAccess(api, companion);

    expect(skills.get("acme-review")).toMatchObject({
      name: "acme-review",
      description: "Review acme changes",
      path: agentsSkill,
    });
    expect(skills.get("acme-plan")).toMatchObject({
      name: "Acme Plan",
      description: "Plan acme work",
      path: opencodeSkill,
    });
  });

  test("updates a skill OpenCode already registered under the same id", async () => {
    const companion = tempDir("mate-add-dir-update-");
    writeSkill(path.join(companion, ".agents", "skills"), "acme", "name: acme");
    const existing = { id: "acme", name: "acme", origin: "host" };
    const { api, skills } = fakeApi([existing]);

    await registerCompanionAccess(api, companion);

    expect(skills.get("acme")).toBe(existing);
    expect(existing).toMatchObject({ origin: "host", content: expect.stringContaining("body") });
  });

  test("leaves skills untouched when the companion has none", async () => {
    const companion = tempDir("mate-add-dir-empty-");
    const { api, skills } = fakeApi();

    await registerCompanionAccess(api, companion);

    expect(skills.size).toBe(0);
  });

  test("spells no MATE_ variable name of its own", () => {
    const source = fs.readFileSync(path.resolve(import.meta.dirname, "add-dir.ts"), "utf8");

    expect(source).not.toContain("MATE_");
  });
});
