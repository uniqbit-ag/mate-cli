import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const created: string[] = [];

export async function tempFolder(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "mate-companion-")));
  created.push(dir);
  return dir;
}

export async function removeTempFolders(): Promise<void> {
  await Promise.all(created.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
}

export async function write(root: string, relative: string, body: string | Buffer): Promise<void> {
  const file = path.join(root, ...relative.split("/"));
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, body);
}

/** A companion with `files` below `.mate/config/`. */
export async function companion(
  files: Record<string, string | Buffer> = {},
  { openspec = true, engines }: { openspec?: boolean; engines?: string } = {},
): Promise<string> {
  const dir = await tempFolder();
  await write(
    dir,
    ".mate/config/framework.yaml",
    `${engines === undefined ? "" : `engines:\n  mate: "${engines}"\n`}capabilities: ${openspec ? "[{ name: openspec }]" : "[]"}\n`,
  );
  for (const [name, body] of Object.entries(files)) await write(dir, `.mate/config/${name}`, body);
  return dir;
}

const END = `  - id: submit
    artifact: openspec
    steps: [{ skill: mate-submit-change }]
  - id: publish
    steps: [{ skill: mate-publish-artifact }]
`;

export const BUGFIX = `version: 1
label: Bugfix
stages:
  - id: apply
    steps: [{ skill: mate-apply-change }]
${END}`;

export const COMMAND = "acme-tool merge {change}";

/** A default path whose type runs {@link COMMAND}. */
export const WITH_COMMAND = `version: 1
artifacts:
  acme-notes:
    change: notes/{name}/
    archive: notes-history/{id}/
    published: [notes-index/**]
    reviews: { brief: brief.md }
    publish:
      apply: { run: "${COMMAND}" }
stages:
  - id: write
    steps: [{ skill: acme-write }]
${END.replace("openspec", "acme-notes")}`;

export const MEMO = `version: 1
mode: workspace
stages:
  - id: draft
    steps: [{ skill: acme-draft }]
`;
