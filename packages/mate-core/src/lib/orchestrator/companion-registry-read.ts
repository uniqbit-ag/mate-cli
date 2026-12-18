import fs from "node:fs/promises";
import path from "node:path";

import { parse } from "yaml";

import { FRAMEWORK_NAME } from "../../framework";
import type { LinkedRepository } from "./types";

export function companionRegistryPath(companionPath: string): string {
  return path.join(path.resolve(companionPath), `.${FRAMEWORK_NAME}`, "config", "registry.yaml");
}

export function withoutLegacyFields({
  id,
  path: repoPath,
  gitCommonDir,
}: LinkedRepository): LinkedRepository {
  return {
    id,
    path: repoPath,
    ...(typeof gitCommonDir === "string" ? { gitCommonDir } : {}),
  };
}

export interface CompanionRegistryReadResult {
  repos: LinkedRepository[];
}

/**
 * Parses a companion's `registry.yaml` without the legacy-field migration
 * {@link CompanionRegistryStore.load} writes. Throws ENOENT when the file
 * doesn't exist; throws on unparsable YAML.
 */
export async function readCompanionRegistry(
  companionPath: string,
): Promise<CompanionRegistryReadResult> {
  const raw = await fs.readFile(companionRegistryPath(companionPath), "utf8");
  const parsed = parse(raw) as { repos?: unknown } | null;
  const rawRepos = Array.isArray(parsed?.repos) ? parsed.repos : [];
  const repos = rawRepos
    .filter(
      (entry): entry is LinkedRepository =>
        Boolean(entry) && typeof entry.id === "string" && typeof entry.path === "string",
    )
    .map(withoutLegacyFields);
  return { repos };
}
