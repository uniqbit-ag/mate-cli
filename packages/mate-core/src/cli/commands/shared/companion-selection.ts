import path from "node:path";

import { FRAMEWORK_NAME } from "../../../framework";
import {
  CompanionResolver,
  type CompanionMatch,
  findRepoLocalLinkedRepository,
} from "../../../lib/orchestrator/repository-link";
import { shellQuote } from "../../../lib/delivery/staging/apply-chain";
import { repositoryFromEnvironment } from "../../../lib/orchestrator/framework-context";
import { GlobalConfigStore } from "../../../lib/orchestrator/global-config-store";
import { projectWorkingRepositoryBestEffort } from "../../../lib/orchestrator/working-repo-projection";
import { findChangeInLinkedCompanions } from "../../../lib/workflow/work";
import { resolveProjection } from "../../../runtime/projection";
import { selectCompanion } from "../../companion-selector";

export const launchAmbiguityDeps = {
  resolveCompanionMatches: async (cwd: string) =>
    (await new CompanionResolver(new GlobalConfigStore()).resolveWithDiagnostics(cwd))
      .ambiguousMatches,
  /**
   * The resolver reports `ambiguousMatches` as `[]` for an unambiguous link, so
   * the Linked Companions are that list when populated and the single match
   * otherwise.
   */
  resolveLinkedCompanions: async (
    cwd: string,
    options?: { write?: boolean },
  ): Promise<CompanionMatch[]> => {
    const { match, ambiguousMatches } = await new CompanionResolver(
      new GlobalConfigStore(),
    ).resolveWithDiagnostics(cwd, options);
    if (ambiguousMatches.length > 0) return ambiguousMatches;
    return match ? [match] : [];
  },
  selectCompanion,
  findRepoLocalLinkedRepository,
  resolveProjection,
  projectWorkingRepository: projectWorkingRepositoryBestEffort,
};

export interface CompanionSelectionOptions {
  /** Ignore both recorded answers — the launch environment and the projection. */
  reselect?: boolean;
  /** Ignore only the projected answer, so an ambiguous repository is asked again. */
  ignoreProjection?: boolean;
  /** Outranks the environment, the projection, and the picker. */
  companion?: string;
  /** Check `companion` against the session's Working Repository (`MATE_REPO_PATH`) when one is set, as later resolution uses it. */
  sessionRepository?: boolean;
  /** Pin an interactive answer for this process without writing a projection. */
  persistSelection?: boolean;
  /** Never open the picker; an unresolved ambiguity returns false as it does without a TTY. */
  interactive?: false;
}

function pin(match: Pick<CompanionMatch, "companionPath" | "repositoryId">): void {
  process.env.MATE_ARTIFACT_PATH = match.companionPath;
  process.env.MATE_REPO_ID = match.repositoryId;
}

const withCompanions = (message: string, matches: CompanionMatch[]): string =>
  [message, ...matches.map((match) => `  - ${match.companionPath}`)].join("\n");

async function sessionLinkedCompanions(
  cwd: string,
  options?: { write?: boolean },
): Promise<CompanionMatch[]> {
  return launchAmbiguityDeps.resolveLinkedCompanions(
    repositoryFromEnvironment(cwd)?.path ?? cwd,
    options,
  );
}

export async function withLinkedCompanionHints(
  message: string,
  change: string,
  inUse: string,
): Promise<string> {
  let holders: string[];
  try {
    const linked = await sessionLinkedCompanions(process.cwd(), { write: false });
    holders = await findChangeInLinkedCompanions(
      linked.map((match) => match.companionPath),
      change,
      inUse,
    );
  } catch {
    return message;
  }
  const hints = holders.map(
    (holder) =>
      `${FRAMEWORK_NAME}: ${change} is in the linked companion ${holder}; re-run with --companion ${/^[\w./-]+$/.test(holder) ? holder : shellQuote(holder)}.`,
  );
  return [message, ...hints].join("\n");
}

export function takeCompanionFlag(
  args: string[],
): { args: string[]; companion?: string } | { error: string } {
  const rest: string[] = [];
  let companion: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") {
      rest.push(...args.slice(index));
      break;
    }
    if (arg === "--companion") {
      const value = args[index + 1];
      if (!value || value.startsWith("--")) return { error: "--companion requires a path" };
      companion = value;
      index += 1;
    } else if (arg.startsWith("--companion=")) {
      const value = arg.slice("--companion=".length);
      if (!value) return { error: "--companion requires a path" };
      companion = value;
    } else {
      rest.push(arg);
    }
  }
  return companion === undefined ? { args: rest } : { args: rest, companion };
}

/**
 * Rank 1. Validated against the Linked Companions so a wrap can never record a
 * companion that does not link the Working Repository.
 */
async function pinExplicitCompanion(
  cwd: string,
  companion: string,
  sessionRepository = false,
): Promise<string | undefined> {
  const resolved = path.resolve(companion);
  const linked = sessionRepository
    ? await sessionLinkedCompanions(cwd)
    : await launchAmbiguityDeps.resolveLinkedCompanions(cwd);
  const chosen = linked.find((match) => path.resolve(match.companionPath) === resolved);
  if (!chosen) {
    return withCompanions(
      `${resolved} does not link this working repo; linked companions are:`,
      linked,
    );
  }

  pin(chosen);
  return undefined;
}

/**
 * Rank 3. Only reached when the link is ambiguous, so `matches` is the full set
 * of Linked Companions — a projected companion absent from it no longer links
 * the repository and is ignored rather than pinning a dead path.
 */
function projectedCompanion(cwd: string, matches: CompanionMatch[]): CompanionMatch | null {
  const projected = launchAmbiguityDeps.resolveProjection(cwd);
  if (!projected) return null;

  const resolved = path.resolve(projected.companionPath);
  return matches.find((match) => path.resolve(match.companionPath) === resolved) ?? null;
}

/** Best-effort: a read-only Working Repository warns and the command proceeds. */
async function recordCompanion(cwd: string, chosen: CompanionMatch): Promise<void> {
  const repository = await launchAmbiguityDeps.findRepoLocalLinkedRepository(cwd);
  if (!repository) return;

  await launchAmbiguityDeps.projectWorkingRepository(chosen.companionPath, repository);
}

/**
 * Pins a companion selection into env vars when the current working repo is
 * linked from multiple companions. Commands that should respect an already
 * selected companion can call this before any context resolution. Resolution
 * order: explicit companion, launch environment, Projection Root, picker — the
 * environment above the projection, so no projection can degrade a session Mate
 * configured. A picked companion is recorded at the Projection Root, so the
 * question is asked once rather than once per command. Returns why no companion
 * could be pinned, for the caller to print.
 */
export async function ensureUnambiguousCompanion(
  cwd: string = process.cwd(),
  options: CompanionSelectionOptions = {},
): Promise<string | undefined> {
  if (options.companion) {
    return pinExplicitCompanion(cwd, options.companion, options.sessionRepository);
  }
  if (process.env.MATE_ARTIFACT_PATH && !options.reselect) return undefined;

  const ambiguousMatches = await launchAmbiguityDeps.resolveCompanionMatches(cwd);
  if (ambiguousMatches.length <= 1) return undefined;

  if (!options.reselect && !options.ignoreProjection) {
    const projected = projectedCompanion(cwd, ambiguousMatches);
    if (projected) {
      pin(projected);
      return undefined;
    }
  }

  if (options.interactive === false || !process.stdin.isTTY || !process.stdout.isTTY) {
    return withCompanions(
      `this working repo is linked from multiple companions; re-run in a TTY to choose one, run \`${FRAMEWORK_NAME} wrap --companion <path>\`, or set MATE_ARTIFACT_PATH.`,
      ambiguousMatches,
    );
  }

  const chosen = await launchAmbiguityDeps.selectCompanion(ambiguousMatches);
  if (!chosen) return "Aborted.";

  pin(chosen);
  if (options.persistSelection !== false) await recordCompanion(cwd, chosen);
  return undefined;
}
