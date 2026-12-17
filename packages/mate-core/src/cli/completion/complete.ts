import fs from "node:fs/promises";
import path from "node:path";

import { GlobalConfigStore } from "../../lib/orchestrator/global-config-store";
import { CompanionResolver } from "../../lib/orchestrator/repository-link";
import { readFrameworkKind } from "../../runtime/framework";
import { inboxChangeNames } from "../../runtime/pending-records";
import { OPENSPEC_LAYOUT } from "../../runtime/submitted-arrivals";

export interface CompleteDeps {
  /** The one companion `cwd` resolves to, or null when none or several do. */
  resolveCompanion: (cwd: string) => Promise<string | null>;
  activeChanges: (companionPath: string) => Promise<string[]>;
  submittedChanges: (companionPath: string) => Promise<string[]>;
}

async function resolveCompanion(cwd: string): Promise<string | null> {
  const fromEnvironment = process.env.MATE_ARTIFACT_PATH;
  if (fromEnvironment) return path.resolve(fromEnvironment);
  const { match, ambiguousMatches } = await new CompanionResolver(
    new GlobalConfigStore(),
  ).resolveWithDiagnostics(cwd, { write: false });
  if (ambiguousMatches.length > 1) return null;
  if (match) return match.companionPath;
  const kind = await readFrameworkKind(cwd);
  return kind.kind === "declared" && kind.type === "companion" ? cwd : null;
}

export async function activeChanges(companionPath: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(companionPath, OPENSPEC_LAYOUT.source), {
    withFileTypes: true,
  });
  const archive = path.posix.basename(OPENSPEC_LAYOUT.archiveRoot!);
  return entries
    .filter((entry) => entry.isDirectory() && entry.name !== archive && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .toSorted();
}

const completeDeps: CompleteDeps = {
  resolveCompanion,
  activeChanges,
  submittedChanges: inboxChangeNames,
};

/** The change names `slot` offers for `prefix`; empty on any failure. */
export async function completeSlot(
  slot: string,
  prefix: string,
  cwd: string = process.cwd(),
  deps: CompleteDeps = completeDeps,
): Promise<string[]> {
  try {
    const list =
      slot === "change"
        ? deps.activeChanges
        : slot === "submitted-change"
          ? deps.submittedChanges
          : undefined;
    if (!list) return [];
    const companionPath = await deps.resolveCompanion(cwd);
    if (!companionPath) return [];
    return (await list(companionPath)).filter((name) => name.startsWith(prefix));
  } catch {
    return [];
  }
}

/** `__complete <slot> -- <words...>`: prints one name per line for the last word. */
export async function runCompleteCommand(
  args: readonly string[],
  deps: CompleteDeps = completeDeps,
): Promise<void> {
  const [slot, separator, ...words] = args;
  if (slot === undefined || separator !== "--") return;
  const names = await completeSlot(slot, words.at(-1) ?? "", process.cwd(), deps);
  if (names.length > 0) process.stdout.write(`${names.join("\n")}\n`);
}
