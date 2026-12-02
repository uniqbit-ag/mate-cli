import fs from "node:fs/promises";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

type Artifact = {
  id: string;
  description: string;
  requires: string[];
  instruction: string;
};

type MateSchema = {
  name: string;
  version: number;
  artifacts: Artifact[];
};

const profilePath = path.join(import.meta.dir, "mate-minimal");

async function readSchema(): Promise<MateSchema> {
  return parse(await fs.readFile(path.join(profilePath, "schema.yaml"), "utf8")) as MateSchema;
}

function artifact(schema: MateSchema, id: string): Artifact {
  const result = schema.artifacts.find((entry) => entry.id === id);
  if (!result) throw new Error(`Missing artifact: ${id}`);
  return result;
}

describe("mate-minimal schema", () => {
  test("defines the short, deliberately selected workflow", async () => {
    const schema = await readSchema();

    expect(schema.name).toBe("mate-minimal");
    expect(schema.version).toBe(7);
    expect(schema.artifacts.map((entry) => entry.id)).toEqual(["specs", "tasks"]);
    expect(artifact(schema, "specs").requires).toEqual([]);
    expect(artifact(schema, "tasks").requires).toEqual(["specs"]);
    expect(artifact(schema, "specs").instruction).toContain("not an optional subset of mate-full");
    expect(artifact(schema, "specs").instruction).toContain("one repository and one Area");
    expect(artifact(schema, "tasks").instruction).toContain(
      "shared `/mate-explore-change` and `/mate-propose-change` planning steps",
    );
    expect(artifact(schema, "tasks").instruction).toContain(
      "no explore, proposal, or design artifact",
    );
  });

  test("names REMOVED plus ADDED as the way to retire a scenario", async () => {
    const specs = artifact(await readSchema(), "specs");
    expect(specs.instruction.replace(/\s+/g, " ")).toContain(
      "To retire a scenario whose rule the change reverses, REMOVE the requirement (with **Reason** and **Migration**) and ADD its replacement under a new name: a MODIFIED story cannot drop a scenario.",
    );
  });

  test("grounds tasks and keeps post-merge steps out of the checklist", async () => {
    const tasks = artifact(await readSchema(), "tasks");
    for (const rule of [
      "Name only test files that exist and cover the code the task changes.",
      "Inline every command a task asks to run",
      "steps a maintainer runs after the merge go under an `## After the merge` heading as plain `-` bullets, not checkboxes.",
    ]) {
      expect(tasks.instruction).toContain(rule);
    }
  });

  test("uses OpenSpec delta headings around user-story content", async () => {
    const schema = await readSchema();
    const spec = await fs.readFile(path.join(profilePath, "templates", "spec.md"), "utf8");
    const instructions = artifact(schema, "specs").instruction;

    expect(spec).toContain("## ADDED Requirements");
    expect(spec).toContain("### Requirement:");
    expect(spec).toContain("As a <!-- role -->, I want");
    expect(spec).toContain("The system MUST support");
    expect(spec).toContain("#### Acceptance Criteria");
    expect(spec).not.toContain("## ADDED User Stories");
    expect(instructions).toContain("`### User Story:` is ignored");
    expect(instructions).toContain("`openspec validate --strict`");
  });

  test("carries delta metadata in a mate:delta comment instead of frontmatter", async () => {
    const schema = await readSchema();
    const spec = await fs.readFile(path.join(profilePath, "templates", "spec.md"), "utf8");
    const instructions = artifact(schema, "specs").instruction;

    expect(
      spec.startsWith(
        "<!-- mate:delta\nchange: <change-name>\ncapability: <capability>\nscopes:\n",
      ),
    ).toBe(true);
    expect(spec).not.toMatch(/^---$/m);
    expect(spec).not.toContain("type: delta-spec");
    expect(instructions).toContain("`<!-- mate:delta` comment");
    expect(instructions).toContain("the `scopes` in the spec's `mate:delta` comment");
    expect(instructions).not.toContain("type: delta-spec");
  });

  test("keeps companion-wide style guidance out of the profile", async () => {
    const schema = await readSchema();

    expect(schema.artifacts[0].instruction).not.toContain("sacrifice grammar");
    expect(schema.artifacts[1].instruction).not.toContain("Code comments: JSDoc format only");
  });
});
