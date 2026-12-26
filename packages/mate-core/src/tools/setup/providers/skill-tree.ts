import fs from "node:fs/promises";
import path from "node:path";

async function patchMarkdownFile(
  filePath: string,
  transform: (content: string) => string,
): Promise<void> {
  let content: string;
  try {
    content = await fs.readFile(filePath, "utf8");
  } catch {
    return;
  }
  const rewritten = transform(content);
  if (rewritten !== content) await fs.writeFile(filePath, rewritten, "utf8");
}

export async function patchSkillTreeMarkdownFiles(
  skillDir: string,
  transform: (content: string) => string,
  excludeFiles: ReadonlySet<string> = new Set(),
): Promise<void> {
  await patchMarkdownFile(path.join(skillDir, "SKILL.md"), transform);

  const refsDir = path.join(skillDir, "references");
  let entries: string[];
  try {
    entries = await fs.readdir(refsDir);
  } catch {
    return;
  }
  const targets = entries.filter((name) => name.endsWith(".md") && !excludeFiles.has(name));
  await Promise.all(targets.map((name) => patchMarkdownFile(path.join(refsDir, name), transform)));
}
