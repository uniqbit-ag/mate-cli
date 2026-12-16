import path from "node:path";

import { FRAMEWORK_NAME } from "../../framework";
import { adoptNewCheckout } from "../../lib/orchestrator/checkout-adoption";
import { findRepoLocalLinkedRepository } from "../../lib/orchestrator/repository-link";
import type { ProjectionChangedPaths } from "../../lib/orchestrator/projection-types";
import { attendedLockOptions } from "../../lib/orchestrator/companion-git-sync";
import {
  reconcileServingClaudeWrap,
  type ServingClaudeWrap,
} from "../../lib/orchestrator/serving-claude-wrap";
import { runWrapPass, type WrapPassResult } from "../../lib/orchestrator/wrap-pass";
import { withCompanionLock } from "../../runtime/companion-lock";
import { WRAP_RUNTIMES } from "../../runtime/wrap-state";
import { facts, failure, success, warning, type Fact } from "../output";
import { launchAmbiguityDeps, takeCompanionFlag } from "./shared/companion-selection";

export interface WrapCommandDependencies {
  findRepoLocalLinkedRepository?: typeof findRepoLocalLinkedRepository;
  /** A new Checkout of a linked clone is adopted before it is wrapped (design Decision 7). */
  adoptNewCheckout?: (folder: string) => ReturnType<typeof adoptNewCheckout>;
  runWrapPass?: typeof runWrapPass;
  resolveLinkedCompanions?: typeof launchAmbiguityDeps.resolveLinkedCompanions;
}

export const wrapCommandDeps: Required<WrapCommandDependencies> = {
  findRepoLocalLinkedRepository,
  adoptNewCheckout,
  runWrapPass,
  resolveLinkedCompanions: (cwd: string) => launchAmbiguityDeps.resolveLinkedCompanions(cwd),
};

/** The one file pi's wrap places; named, since it is not one of the OpenCode copies. */
const PI_SHIM_PREFIX = ".pi/";

/** OpenCode's companion copies, then Antigravity CLI's rule and skill copies. */
const COPY_FOLDERS = [".opencode/", ".agents/"] as const;

/** Antigravity CLI's copies live under `.agents/`; any other non-pi path counts as OpenCode's. */
function copyFolderOf(entry: string): (typeof COPY_FOLDERS)[number] | null {
  if (entry.startsWith(PI_SHIM_PREFIX)) return null;
  return entry.startsWith(".agents/") ? ".agents/" : ".opencode/";
}

/** Counts rather than names: a companion folder can hold dozens of files. */
function changedPathFacts(changed: ProjectionChangedPaths): Fact[] {
  const rows: Fact[] = [];
  for (const folder of COPY_FOLDERS) {
    const written = changed.written.filter((entry) => copyFolderOf(entry) === folder);
    const removed = changed.removed.filter((entry) => copyFolderOf(entry) === folder);
    if (written.length > 0 || removed.length > 0) {
      rows.push([
        "Copies",
        `${written.length} written, ${removed.length} withdrawn under ${folder}`,
      ]);
    }
  }
  for (const entry of changed.written.filter((item) => item.startsWith(PI_SHIM_PREFIX))) {
    rows.push(["Extension", entry]);
  }
  for (const entry of changed.removed.filter((item) => item.startsWith(PI_SHIM_PREFIX))) {
    rows.push(["Withdrawn", entry]);
  }
  return rows;
}

/**
 * `--companion` is consumed by the dispatch gate before the command runs, so it
 * is parsed there too; this only rejects anything else.
 */
export function parseWrapArgs(argv: string[]): { companion?: string } | { error: string } {
  const taken = takeCompanionFlag(argv);
  if ("error" in taken) return taken;
  const { args, ...picked } = taken;
  if (args.length > 0) return { error: `unknown wrap option: ${args[0]}` };
  return picked;
}

/**
 * Writes the Working Repository's Projection Root and the documents the Agent
 * Runtimes discover by themselves, so an Unmanaged Session both resolves its
 * Repository Link and loads the readers that consult it. The companion has
 * already been settled by the dispatch gate, which honors `--companion`, the
 * launch environment, and the picker in that order; wrapping only makes the
 * answer durable.
 */
export async function runWrapCommand(
  argv: string[] = [],
  cwd: string = process.cwd(),
  deps: WrapCommandDependencies = {},
): Promise<void> {
  const findRepository =
    deps.findRepoLocalLinkedRepository ?? wrapCommandDeps.findRepoLocalLinkedRepository;
  const wrap = deps.runWrapPass ?? wrapCommandDeps.runWrapPass;
  const resolveLinked = deps.resolveLinkedCompanions ?? wrapCommandDeps.resolveLinkedCompanions;
  const adopt = deps.adoptNewCheckout ?? wrapCommandDeps.adoptNewCheckout;

  const parsed = parseWrapArgs(argv);
  if ("error" in parsed) {
    console.error(failure(`${FRAMEWORK_NAME}: ${parsed.error}`));
    process.exitCode = 1;
    return;
  }

  const repository = (await findRepository(cwd)) ?? (await adopt(cwd));
  if (!repository) {
    console.error(
      failure(
        `${FRAMEWORK_NAME}: this directory is not a working repository linked to a companion.`,
      ),
    );
    console.error(`Run \`${FRAMEWORK_NAME} companion link\` first.`);
    process.exitCode = 1;
    return;
  }

  /**
   * The gate pins only on ambiguity, so the unambiguous case still resolves
   * here — a single Linked Companion needs no answer to have been recorded.
   */
  const companionPath =
    (parsed.companion && path.resolve(parsed.companion)) ||
    process.env.MATE_ARTIFACT_PATH ||
    (await resolveLinked(cwd))[0]?.companionPath;
  if (!companionPath) {
    console.error(failure(`${FRAMEWORK_NAME}: no registered companion links ${repository.id}.`));
    console.error(`Run \`${FRAMEWORK_NAME} companion link\` first.`);
    process.exitCode = 1;
    return;
  }

  /**
   * Serialized with Session Prepare and every sync, which rewrite the same
   * manifest. In a linked worktree the Claude wrap serving it comes first, so
   * the worktree's own leaves out what that one carries (design Decision 12).
   */
  const locked = await withCompanionLock(
    companionPath,
    attendedLockOptions(companionPath),
    async () => {
      const served = await reconcileServingClaudeWrap(companionPath, repository, { create: true });
      if (served?.result.kind === "failed") return { served, result: served.result };
      return { served, result: await wrap(companionPath, repository) };
    },
  );
  const { served, result }: { served?: ServingClaudeWrap | null; result: WrapPassResult } =
    locked.acquired
      ? locked.value
      : {
          result: {
            kind: "failed",
            message: "another companion synchronization is still running.",
          },
        };
  if (served) console.log(`Serving Claude wrap: ${served.repository.path} (${served.result.kind})`);
  if (result.kind === "failed") {
    console.error(failure(`${FRAMEWORK_NAME}: ${result.message}`));
    process.exitCode = 1;
    return;
  }

  console.log(
    success(
      result.kind === "written"
        ? `Wrapped ${repository.id} at ${result.projectionRoot}`
        : `Already wrapped: ${result.projectionRoot}`,
    ),
  );
  console.log(
    facts([
      ["Companion", result.companionPath],
      ...result.documents.map((document): Fact => ["Runtime", document]),
      ...changedPathFacts(result.changed),
    ]),
  );
  const publication = result.claudePluginFolders?.publication;
  for (const message of [...result.warnings, ...(publication?.warnings ?? [])]) {
    console.error(warning(message));
  }
  const { runtimes } = result;
  const tools = WRAP_RUNTIMES.filter((runtime) => runtimes.has(runtime));
  if (tools.length === 0) return;
  const plain = tools.map((tool) => `\`${tool}\``).join(", ");
  const managed = tools.map((tool) => `\`${FRAMEWORK_NAME} ${tool}\``).join(", ");
  console.log("");
  console.log(
    `Start sessions yourself (${plain}) or through ${managed}; both work here. \`${FRAMEWORK_NAME} unwrap\` reverses this.`,
  );
  if (!runtimes.has("claude")) return;
  for (const unpublished of publication?.unpublished ?? []) {
    console.log(
      `Note: ${unpublished.capability}'s Claude plugin folder ${unpublished.path} ${unpublished.detail}, so it loads only in sessions started with \`${FRAMEWORK_NAME} claude\`.`,
    );
  }
}
