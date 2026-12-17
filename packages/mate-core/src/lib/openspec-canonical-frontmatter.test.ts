import { describe, expect, test } from "bun:test";

import { hasCanonicalFrontmatter } from "./openspec-canonical-frontmatter";

const BODY = "\n# acme-widget Specification\n";

describe("hasCanonicalFrontmatter", () => {
  test.each([
    [
      "flow areas",
      "---\ntype: spec\ncapability: acme-widget\nrepository: acme/product\nareas: [packages/web]\ntags: [openspec/spec]\n---\n",
    ],
    [
      "block areas",
      "---\ntype: spec\ncapability: acme-widget\nrepository: acme/product\nareas:\n  - packages/web\n  - packages/api\ntags: [openspec/spec]\n---\n",
    ],
    ["no scope", "---\ntype: spec\ncapability: acme-widget\ntags: [openspec/spec]\n---\n"],
  ])("accepts what Mate writes: %s", (_, header) => {
    expect(hasCanonicalFrontmatter(header + BODY, "acme-widget")).toBe(true);
  });

  test.each([
    ["another key", "owner: acme-team\n"],
    ["a comment", "# kept by the acme team\n"],
    ["a tag", "note: !keep%20the%20acme%20history x\n"],
  ])("refuses a block with %s", (_, extra) => {
    const header = `---\ntype: spec\ncapability: acme-widget\nrepository: acme/product\nareas: [packages/web]\ntags: [openspec/spec]\n${extra}---\n`;
    expect(hasCanonicalFrontmatter(header + BODY, "acme-widget")).toBe(false);
  });

  test.each([
    ["a tag", "type: !Do%20not%20delete%20this%20history spec"],
    ["an anchor", "type: &acme-note-keep-me spec"],
    ["free text in repository", "repository: acme/product see the acme design notes"],
  ])("refuses text hidden in a canonical value: %s", (_, line) => {
    const header = `---\ntype: spec\ncapability: acme-widget\nrepository: acme/product\nareas: [packages/web]\ntags: [openspec/spec]\n---\n`;
    const key = line.split(":")[0]!;
    const source = header.replace(new RegExp(`^${key}: .*$`, "m"), line) + BODY;
    expect(source).toContain(line);
    expect(hasCanonicalFrontmatter(source, "acme-widget")).toBe(false);
  });

  test("refuses another capability's block and a repository without areas", () => {
    expect(
      hasCanonicalFrontmatter(
        "---\ntype: spec\ncapability: acme-gadget\ntags: [openspec/spec]\n---\n" + BODY,
        "acme-widget",
      ),
    ).toBe(false);
    expect(
      hasCanonicalFrontmatter(
        "---\ntype: spec\ncapability: acme-widget\nrepository: acme/product\ntags: [openspec/spec]\n---\n" +
          BODY,
        "acme-widget",
      ),
    ).toBe(false);
  });
});
