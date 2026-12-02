import fs from "node:fs/promises";
import path from "node:path";

import { describe, expect, test } from "bun:test";
import { parse } from "yaml";

type Artifact = {
  id: string;
  generates: string;
  requires: string[];
  instruction: string;
};

type MateSchema = {
  name: string;
  version: number;
  artifacts: Artifact[];
};

const profilePath = path.join(import.meta.dir, "mate-full");
const schemaPath = path.join(profilePath, "schema.yaml");
const templatesPath = path.join(profilePath, "templates");
async function readSchema(): Promise<{ raw: string; parsed: MateSchema }> {
  const raw = await fs.readFile(schemaPath, "utf8");
  return { raw, parsed: parse(raw) as MateSchema };
}

function artifact(schema: MateSchema, id: string): Artifact {
  const result = schema.artifacts.find((entry) => entry.id === id);
  if (!result) throw new Error(`Missing artifact: ${id}`);
  return result;
}

function isValidSchemaVersion(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

describe("mate-full schema", () => {
  test("uses profile mate-full with an integer version and rejects dotted versions", async () => {
    const { raw, parsed } = await readSchema();

    expect(parsed.name).toBe("mate-full");
    expect(isValidSchemaVersion(parsed.version)).toBe(true);
    expect(parsed.version).toBe(12);

    const dottedVersion = parse(raw.replace("version: 12", "version: 12.1")) as {
      version?: unknown;
    };
    expect(isValidSchemaVersion(dottedVersion.version)).toBe(false);
  });

  test("starts at proposal and preserves downstream stage dependencies", async () => {
    const { parsed } = await readSchema();
    const proposal = artifact(parsed, "proposal");
    const design = artifact(parsed, "design");
    const tasks = artifact(parsed, "tasks");

    expect(parsed.artifacts.map((entry) => entry.id)).toEqual([
      "proposal",
      "specs",
      "design",
      "tasks",
    ]);
    expect(proposal.requires).toEqual([]);
    expect(design.requires).toEqual(["proposal"]);
    expect(tasks.requires).toEqual(["specs", "design"]);
  });

  test("keeps companion-wide style guidance out of the workflow schema", async () => {
    const { raw } = await readSchema();

    expect(raw).not.toContain("sacrifice grammar");
    expect(raw).not.toContain("Code comments: JSDoc format only");
  });

  test("references the shared scope and frontmatter conventions", async () => {
    const { raw } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );

    expect(raw).toContain("openspec/mate-conventions.yaml");
    expect((parse(conventions) as { name: string }).name).toBe("mate-openspec-conventions");
    expect(conventions).toContain("git@github.com:org/repository.git");
    expect(conventions).toContain("https://github.com/org/repository.git");
    expect(conventions).toContain("local checkout basename");
    expect(conventions).toContain("N/A");
  });

  test("uses package roots for monorepos and exact paths for non-monorepos", async () => {
    const { raw } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );
    const proposal = await fs.readFile(path.join(templatesPath, "proposal.md"), "utf8");
    const spec = await fs.readFile(path.join(templatesPath, "spec.md"), "utf8");
    const design = await fs.readFile(path.join(templatesPath, "design.md"), "utf8");
    const tasks = await fs.readFile(path.join(templatesPath, "tasks.md"), "utf8");

    expect(conventions).toContain("one owning package root");
    expect(conventions).toContain("package.json, Cargo.toml, go.mod");
    expect(conventions).toContain("repository/Area pair");
    expect(conventions).toContain("Area identity comes only from frontmatter");
    expect(conventions).toContain("owning workspace or package root");
    expect(raw).toContain("Specs are always flat at `specs/<capability>/spec.md`");
    expect(proposal).toContain("scopes:");
    expect(proposal).toContain("type: change-proposal");
    expect(proposal).toContain("status: active");
    expect(proposal).toContain("tags: [openspec/change, openspec/proposal]");
    expect(proposal).toContain("repository: org/repository");
    expect(proposal).toContain("area: .");
    expect(
      spec.startsWith(
        "<!-- mate:delta\nchange: <change-name>\ncapability: <capability>\nscopes:\n",
      ),
    ).toBe(true);
    expect(spec).toContain("    area: .\n-->\n");
    expect(spec).not.toMatch(/^---$/m);
    expect(spec).not.toContain("type: delta-spec");
    expect(spec).not.toContain("tags:");
    expect(spec).toContain("EVERY requirement carries an **Area:** marker");
    expect(spec).toContain("**Area:** `packages/ui`");
    expect(design).toContain("scopes:");
    expect(tasks).toContain("scopes:");
    expect(design).toContain("type: change-design");
    expect(design).toContain("schema: mate-full");
    expect(tasks).toContain("type: change-tasks");
    expect(tasks).toContain("schema: mate-full");
  });

  test("guides delta Purpose for new capabilities in template and specs instruction", async () => {
    const { parsed } = await readSchema();
    const specs = artifact(parsed, "specs");
    const spec = await fs.readFile(path.join(templatesPath, "spec.md"), "utf8");

    expect(spec).toMatch(/^## Purpose\n/m);
    expect(spec.indexOf("## Purpose")).toBeLessThan(spec.indexOf("## ADDED Requirements"));
    expect(spec).toContain("New capabilities only");
    expect(spec).toContain("50+ characters");
    expect(spec).toContain("Delete this section for an existing capability");
    expect(specs.instruction).toContain(
      "after the `mate:delta` comment and any `#` title, start the delta spec body with a `## Purpose` section",
    );
    expect(specs.instruction).toContain("50+ characters");
    expect(specs.instruction).toContain("Archive copies it into the main spec it creates");
    expect(specs.instruction).toContain("TBD ... Update Purpose after archive.");
    expect(specs.instruction).toContain(
      "Do NOT add `## Purpose` to a delta for an existing capability",
    );
  });

  test("requires an Area marker on every requirement unconditionally", async () => {
    const { parsed } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );
    const specs = artifact(parsed, "specs");
    const spec = await fs.readFile(path.join(templatesPath, "spec.md"), "utf8");

    expect(specs.instruction).toContain(
      "EVERY requirement MUST carry an `**Area:**` marker naming the Areas it binds",
    );
    expect(specs.instruction).not.toContain("MUST NOT carry an `**Area:**` marker");
    expect(spec).toContain("EVERY requirement carries an **Area:** marker");
    expect(conventions).toContain("Every requirement MUST carry an Area marker");
    expect(conventions).toContain("copies requirement blocks but discards the mate:delta comment");
  });

  test("defaults new capabilities to one package root without giving names scope authority", async () => {
    const { parsed } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );
    const specs = artifact(parsed, "specs");

    expect(conventions).toContain("Default a new capability to one owning package root");
    expect(conventions).toContain("one capability per repository");
    expect(conventions).toContain("folder names are descriptive and have no scope authority");
    expect(specs.instruction).toContain("Specs are always flat at `specs/<capability>/spec.md`");
  });

  test("binds every spec to exactly one repository and drops Repository markers", async () => {
    await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );
    const spec = await fs.readFile(path.join(templatesPath, "spec.md"), "utf8");

    expect(conventions).toContain("A capability spec names exactly one repository");
    expect(conventions).toContain("Never use separate repositories and areas arrays");
    expect(conventions).toContain("delta-only change and delta tags");
    expect(spec).toContain("No **Repository:** marker is ever used");
  });

  test("does not define separate repository and Area arrays", async () => {
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );

    expect(conventions).toContain("Never use separate repositories and areas arrays");
  });

  test("defines flat canonical spec frontmatter distinct from the delta block", async () => {
    const { parsed } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );
    const specs = artifact(parsed, "specs");

    expect(conventions).toContain("A canonical spec uses flat frontmatter");
    expect(conventions).toContain("scalar repository, areas list");
    expect(conventions).toContain("tags: [openspec/spec]");
    expect(conventions).toContain("nested scopes list");
    expect(specs.instruction).toContain("Canonical-spec shape, delta-to-canonical projection");
  });

  test("keeps paired scopes on change artifacts and forbids scopes on canonical specs", async () => {
    const { raw } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );

    expect(raw).toContain("Record the paired scope as `scopes` metadata");
    expect(conventions).toContain(
      "Change frontmatter and the delta mate:delta comment use paired scopes",
    );
    expect(conventions).toContain("Canonical frontmatter uses flat repository and areas scalars");
  });

  test("puts delta metadata in a mate:delta comment and nothing but a title above the first section", async () => {
    const { parsed } = await readSchema();
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );
    const specs = artifact(parsed, "specs");

    expect(specs.instruction).toContain("<!-- mate:delta");
    expect(specs.instruction).toContain("at most one `# ` title line");
    expect(specs.instruction).not.toContain("type: delta-spec");
    expect(specs.instruction).not.toContain("← [[proposal]]");
    expect(specs.instruction).not.toContain("Applies to:");
    const example = (parse(conventions) as { example_delta_metadata: string })
      .example_delta_metadata;
    expect(example.startsWith("<!-- mate:delta\n")).toBe(true);
    expect(example.trimEnd().endsWith("-->")).toBe(true);
    expect(conventions).not.toContain("example_delta_frontmatter");
  });

  test("specifies the delta-to-canonical projection including its failure case", async () => {
    const conventions = await fs.readFile(
      path.join(profilePath, "..", "openspec-conventions.yaml"),
      "utf8",
    );

    expect(conventions).toContain("all its scope entries MUST name the same repository");
    expect(conventions).toContain("distinct Areas as areas in their original order");
    expect(conventions).toContain("split the capability before archive");
  });

  test("names REMOVED plus ADDED as the way to retire a scenario", async () => {
    const specs = artifact((await readSchema()).parsed, "specs");
    expect(specs.instruction).toContain(
      "To retire a scenario whose rule the change reverses, REMOVE the requirement (with **Reason** and **Migration**) and ADD its replacement under a new name: a MODIFIED block cannot drop a scenario.",
    );
  });

  test("grounds tasks and keeps post-merge steps out of the checklist", async () => {
    const tasks = artifact((await readSchema()).parsed, "tasks");
    for (const rule of [
      "Name only test files that exist and cover the code the task changes.",
      "Inline every command a task asks to run",
      "steps a maintainer runs after the merge go under an `## After the merge` heading as plain `-` bullets, not checkboxes.",
    ]) {
      expect(tasks.instruction).toContain(rule);
    }
  });

  test("defers skill tagging to the shared rule and keeps the no-tag cases", async () => {
    const { parsed } = await readSchema();
    const tasks = artifact(parsed, "tasks");

    expect(tasks.instruction).toContain(
      "only as the skill-tagging rule in `openspec/mate-conventions.yaml` allows",
    );
    expect(tasks.instruction).not.toContain("when a skill applies");
    for (const noTagCase of [
      "Config file changes",
      "Constant or route definition additions",
      "Package exports / index wiring",
      "Single-file edits that follow no special convention",
      "Rebuilding or compiling packages",
      "Running checks / type checks / lint",
      "Trivial utility functions co-located in a component or hook",
    ]) {
      expect(tasks.instruction).toContain(noTagCase);
    }
  });
});
