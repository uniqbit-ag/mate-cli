import path from "node:path";

import { readOptions } from "../options";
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
import { boldCommands, type Fact, facts, success } from "../output";
import { print } from "../print";
import { companionChosenAtDispatch, launchAmbiguityDeps } from "./shared/companion-selection";

export interface WrapCommandDependencies {
  findRepoLocalLinkedRepository?: typeof findRepoLocalLinkedRepository;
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

const PI_SHIM_PREFIX = ".pi/";

const COPY_FOLDERS = [".opencode/", ".agents/"] as const;

function copyFolderOf(entry: string): (typeof COPY_FOLDERS)[number] | null {
  if (entry.startsWith(PI_SHIM_PREFIX)) return null;
  return entry.startsWith(".agents/") ? ".agents/" : ".opencode/";
}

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
 * Writes the Working Repository's Projection Root and the documents the Agent
 * Runtimes discover by themselves.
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

  const companion = readOptions("wrap", argv).value("--companion");

  const repository = (await findRepository(cwd)) ?? (await adopt(cwd));
  if (!repository) {
    print.error(
      "this directory is not a working repository linked to a companion.",
      `Run \`${FRAMEWORK_NAME} companion link\` first.`,
    );
    process.exitCode = 1;
    return;
  }

  const companionPath =
    (companion && path.resolve(companion)) ||
    companionChosenAtDispatch(process.env) ||
    (await resolveLinked(cwd))[0]?.companionPath;
  if (!companionPath) {
    print.error(
      `no registered companion links ${repository.id}.`,
      `Run \`${FRAMEWORK_NAME} companion link\` first.`,
    );
    process.exitCode = 1;
    return;
  }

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
  if (served) print.info(`Serving Claude wrap: ${served.repository.path} (${served.result.kind})`);
  if (result.kind === "failed") {
    print.error(result.message);
    process.exitCode = 1;
    return;
  }

  print.info(
    success(
      result.kind === "written"
        ? `Wrapped ${repository.id} at ${result.projectionRoot}`
        : `Already wrapped: ${result.projectionRoot}`,
    ),
  );
  print.info(
    facts([
      ["Companion", result.companionPath],
      ...result.documents.map((document): Fact => ["Runtime", document]),
      ...changedPathFacts(result.changed),
    ]),
  );
  const publication = result.claudePluginFolders?.publication;
  for (const message of [...result.warnings, ...(publication?.warnings ?? [])]) {
    print.warning(message);
  }
  const { runtimes } = result;
  const tools = WRAP_RUNTIMES.filter((runtime) => runtimes.has(runtime));
  if (tools.length === 0) return;
  const plain = tools.map((tool) => `\`${tool}\``).join(", ");
  const managed = tools.map((tool) => `\`${FRAMEWORK_NAME} ${tool}\``).join(", ");
  print.info();
  print.info((style) =>
    boldCommands(
      `Start sessions yourself (${plain}) or through ${managed}; both work here. \`${FRAMEWORK_NAME} unwrap\` reverses this.`,
      style,
    ),
  );
  if (!runtimes.has("claude")) return;
  for (const unpublished of publication?.unpublished ?? []) {
    print.info((style) =>
      boldCommands(
        `Note: ${unpublished.capability}'s Claude plugin folder ${unpublished.path} ${unpublished.detail}, so it loads only in sessions started with \`${FRAMEWORK_NAME} claude\`.`,
        style,
      ),
    );
  }
}
