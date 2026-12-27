import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { scopedRepositories, workingRepositories } from "./openspec-scopes";

const API = "acme/api";
const WEB = "acme/web";

const scopes = (...repositories: string[]): string =>
  `scopes:\n${repositories.map((repository) => `  - repository: ${repository}\n    area: .\n`).join("")}`;
const frontmatter = (...repositories: string[]): string => `---\n${scopes(...repositories)}---\n`;
const comment = (...repositories: string[]): string =>
  `<!-- mate:delta\n${scopes(...repositories)}-->\n`;

interface Case {
  name: string;
  files: Record<string, string>;
  scoped: string[];
  working: string[];
}

let change: string;

beforeEach(() => {
  change = fs.mkdtempSync(path.join(os.tmpdir(), "acme-scopes-"));
});

afterEach(() => fs.rmSync(change, { recursive: true, force: true }));

describe("the repositories of a change", () => {
  test.each<Case>([
    {
      name: "tasks name another repository than the proposal",
      files: { "proposal.md": frontmatter(API), "tasks.md": frontmatter("org/repository", WEB) },
      scoped: [API],
      working: [API],
    },
    {
      name: "only a legacy frontmatter delta and tasks name one",
      files: { "specs/acme/spec.md": frontmatter(API), "tasks.md": frontmatter(WEB) },
      scoped: [API],
      working: [API],
    },
    {
      name: "only a delta comment and tasks name one",
      files: { "specs/acme/spec.md": comment(API), "tasks.md": frontmatter(WEB) },
      scoped: [API],
      working: [API],
    },
    {
      name: "only tasks name some",
      files: { "proposal.md": "## Why\n", "tasks.md": frontmatter(API, WEB, "Acme/API") },
      scoped: [],
      working: [API, WEB],
    },
    { name: "nothing names one", files: {}, scoped: [], working: [] },
  ])("$name", async ({ files, scoped, working }) => {
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(change, file)), { recursive: true });
      fs.writeFileSync(path.join(change, file), text);
    }

    expect(await scopedRepositories(change)).toEqual(scoped);
    expect(await workingRepositories(change)).toEqual(working);
  });
});
