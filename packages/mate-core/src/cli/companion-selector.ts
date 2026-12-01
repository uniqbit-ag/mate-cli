import { selectOne, type SelectOneOptions } from "../lib/components/select-one";
import type { CompanionMatch } from "../lib/orchestrator/repository-link";

/**
 * Prompts the user to pick one companion when the active working repo is
 * linked from more than one companion's registry (`CompanionResolver`
 * reports this via `ambiguousMatches`, since only one companion may be
 * active for a repo at a time).
 */
export function selectCompanion(
  matches: CompanionMatch[],
  options: SelectOneOptions = {},
): Promise<CompanionMatch | null> {
  return selectOne(
    matches,
    {
      name: "Companion selector",
      title: "Multiple companions link this repo — pick one",
      toItem: (match) => ({
        key: match.companionPath,
        label: match.companionPath,
        description: `(repo: ${match.repositoryId})`,
      }),
    },
    options,
  );
}
