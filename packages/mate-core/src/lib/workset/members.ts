import type { InventoryWorkset } from "./inventory";

/** Active OpenSpec members; a declared artifact type's work is shared and claimed on its own. */
export function activeMembers(entry: InventoryWorkset): string[] {
  return entry.members
    .filter((member) => member.kind === "active" && member.artifactType === undefined)
    .map((member) => member.name);
}
