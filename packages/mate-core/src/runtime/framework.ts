import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

/**
 * Framework identity: names everything identity-shaped — state directories
 * (`~/.mate`, `.mate/`), managed-block markers, `MATE_*` env values, usage
 * output, command hints, error prefixes, agent guidance, and permission
 * entries. The distribution is always invoked as `mate`.
 *
 * Lives under `runtime/` because the import-isolated runtime subpath derives
 * repo-local `.mate/` paths from it; `../framework` re-exports it.
 */
export const FRAMEWORK_NAME = "mate";

export type FrameworkType = "working" | "companion" | "hub";

const FRAMEWORK_TYPES: ReadonlySet<unknown> = new Set<FrameworkType>([
  "working",
  "companion",
  "hub",
]);

export function frameworkConfigPath(root: string): string {
  return path.join(root, `.${FRAMEWORK_NAME}`, "config", "framework.yaml");
}

/**
 * What a folder's own `framework.yaml` declares. A missing `type` predates the field and is a
 * companion (`explicit: false`). A file that cannot be read or parsed, or whose `type` is not a
 * known kind, is `unreadable`; each caller decides what that means.
 */
export type FrameworkKind =
  | { kind: "absent" }
  | { kind: "unreadable" }
  | { kind: "declared"; type: FrameworkType; explicit: boolean };

export async function readFrameworkKind(
  root: string,
  readFile: (target: string) => Promise<string> = (target) => fs.readFile(target, "utf8"),
): Promise<FrameworkKind> {
  let raw: string;
  try {
    raw = await readFile(frameworkConfigPath(root));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "unreadable" };
  }
  let document: unknown;
  try {
    document = parse(raw);
  } catch {
    return { kind: "unreadable" };
  }
  if (document === null || document === undefined) {
    return { kind: "declared", type: "companion", explicit: false };
  }
  if (typeof document !== "object" || Array.isArray(document)) return { kind: "unreadable" };
  const type = (document as { type?: unknown }).type;
  if (type === undefined || type === null) {
    return { kind: "declared", type: "companion", explicit: false };
  }
  return FRAMEWORK_TYPES.has(type)
    ? { kind: "declared", type: type as FrameworkType, explicit: true }
    : { kind: "unreadable" };
}
