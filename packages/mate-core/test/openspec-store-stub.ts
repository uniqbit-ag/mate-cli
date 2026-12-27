import fs from "node:fs/promises";
import path from "node:path";

import { writeExecutable } from "../../../test/executable";

export function openSpecRegistryPath(dataHome: string): string {
  return path.join(dataHome, "openspec", "stores", "registry.yaml");
}

export async function writeOpenSpecRegistry(
  dataHome: string,
  stores: Record<string, string>,
): Promise<void> {
  const lines = ["version: 1", "stores:"];
  for (const [id, localPath] of Object.entries(stores)) {
    lines.push(`  ${id}:`, "    backend:", "      type: git", `      local_path: ${localPath}`);
  }
  await fs.mkdir(path.dirname(openSpecRegistryPath(dataHome)), { recursive: true });
  await fs.writeFile(openSpecRegistryPath(dataHome), `${lines.join("\n")}\n`);
}

/**
 * Stands in for the real binary: logs every call, and on `store register`
 * records the store the way OpenSpec does, or prints `stderr` and fails.
 */
export async function stubOpenSpec(
  root: string,
  dataHome: string,
  behaviour: { stderr?: string } = {},
): Promise<{ bin: string; calls: () => Promise<string[]> }> {
  const dir = path.join(root, "stub-bin");
  const log = path.join(root, "calls.log");
  const registry = openSpecRegistryPath(dataHome);
  const register = behaviour.stderr
    ? [`process.stderr.write(${JSON.stringify(`${behaviour.stderr}\n`)});`, "process.exit(1);"]
    : [
        "const [, storePath, , id] = args.slice(1);",
        'fs.mkdirSync(path.join(storePath, ".openspec-store"), { recursive: true });',
        'fs.writeFileSync(path.join(storePath, ".openspec-store", "store.yaml"), `version: 1\\nid: ${id}\\n`);',
        `fs.mkdirSync(${JSON.stringify(path.dirname(registry))}, { recursive: true });`,
        `fs.writeFileSync(${JSON.stringify(registry)}, \`version: 1\\nstores:\\n  \${id}:\\n    backend:\\n      type: git\\n      local_path: \${storePath}\\n\`);`,
      ];
  const bin = writeExecutable(
    dir,
    "openspec",
    [
      'import fs from "node:fs";',
      'import path from "node:path";',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");`,
      ...register,
      "",
    ].join("\n"),
  );
  return {
    bin,
    calls: async () => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean),
  };
}
