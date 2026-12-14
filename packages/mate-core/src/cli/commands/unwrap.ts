import { FRAMEWORK_NAME } from "../../framework";
import { otherRegisteredWraps } from "../../lib/orchestrator/checkout-adoption";
import { attendedLockOptions } from "../../lib/orchestrator/companion-git-sync";
import { findRepoLocalLinkedRepository } from "../../lib/orchestrator/repository-link";
import { unwrapWorkingRuntimeDocuments } from "../../lib/orchestrator/working-repo-projection";
import { joinOr, managedRuntimes } from "../../runtime/agent-runtimes";
import { withCompanionLock } from "../../runtime/companion-lock";
import { launchCommand } from "../../runtime/companion-sync";
import { readProjectionFile } from "../../runtime/projection";

export interface UnwrapCommandDependencies {
  findRepoLocalLinkedRepository?: typeof findRepoLocalLinkedRepository;
  unwrapWorkingRuntimeDocuments?: typeof unwrapWorkingRuntimeDocuments;
}

export const unwrapCommandDeps: Required<UnwrapCommandDependencies> = {
  findRepoLocalLinkedRepository,
  unwrapWorkingRuntimeDocuments,
};

/**
 * Withdraws the runtime documents `mate wrap` placed and nothing else: the
 * Projection Root, the Repository Link and the companion link all stay, so a
 * Managed Session resolves exactly as it did before the wrap. That is what
 * separates this from `mate working cleanup`, which removes Mate's whole local
 * integration including the link.
 *
 * Takes no companion. The manifest at the Projection Root records what was
 * placed, so unwrapping needs no answer to which companion placed it — which
 * also means it still works when the companion is gone.
 */
export async function runUnwrapCommand(
  argv: string[] = [],
  cwd: string = process.cwd(),
  deps: UnwrapCommandDependencies = {},
): Promise<void> {
  const findRepository =
    deps.findRepoLocalLinkedRepository ?? unwrapCommandDeps.findRepoLocalLinkedRepository;
  const unwrap =
    deps.unwrapWorkingRuntimeDocuments ?? unwrapCommandDeps.unwrapWorkingRuntimeDocuments;

  if (argv.length > 0) {
    console.error(`${FRAMEWORK_NAME}: usage: ${FRAMEWORK_NAME} unwrap`);
    process.exitCode = 1;
    return;
  }

  const repository = await findRepository(cwd);
  if (!repository) {
    console.error(
      `${FRAMEWORK_NAME}: this directory is not a working repository linked to a companion.`,
    );
    process.exitCode = 1;
    return;
  }

  /**
   * Under the lock of the companion the projection names, so a prepare or sync
   * for it cannot rewrite the manifest mid-withdrawal. No companion, no lock:
   * unwrapping must still work when the companion is gone.
   */
  const companionPath = readProjectionFile(repository.path)?.projection.companionPath;
  const locked = companionPath
    ? await withCompanionLock(companionPath, attendedLockOptions(companionPath), () =>
        unwrap(repository.path),
      )
    : { acquired: true as const, value: await unwrap(repository.path) };
  if (!locked.acquired) {
    console.error(`${FRAMEWORK_NAME}: another companion synchronization is still running.`);
    process.exitCode = 1;
    return;
  }

  const result = locked.value;
  if (result.kind === "failed") {
    console.error(
      `${FRAMEWORK_NAME}: failed to withdraw ${result.document} for ${repository.id}: ${result.error.message}`,
    );
    process.exitCode = 1;
    return;
  }

  for (const warning of result.warnings) {
    console.error(`${FRAMEWORK_NAME}: warning: ${warning}`);
  }
  const reportKept = () => {
    if (!result.kept) return;
    console.log(
      `  Kept: ${result.kept.lines} copy exclude lines still needed by ${result.kept.keptFor.join(", ")}`,
    );
  };
  if (result.kind === "absent") {
    console.log(`Not wrapped: ${repository.id}`);
    reportKept();
    return;
  }

  console.log(`Unwrapped ${repository.id}`);
  for (const document of result.documents) {
    console.log(`  Withdrawn: ${document}`);
  }
  const piFiles = result.copies.filter((copy) => copy.startsWith(".pi/"));
  for (const folder of [".opencode/", ".agents/"]) {
    const companionCopies = result.copies.filter(
      (copy) => !copy.startsWith(".pi/") && copy.startsWith(".agents/") === (folder === ".agents/"),
    );
    if (companionCopies.length > 0) {
      console.log(`  Withdrawn: ${companionCopies.length} companion copies under ${folder}`);
    }
  }
  for (const file of piFiles) {
    console.log(`  Withdrawn: ${file}`);
  }
  reportKept();
  const launches = managedRuntimes().map((runtime) => `\`${launchCommand(runtime)}\``);
  console.log(`The next ${joinOr(launches)} wraps this repository again.`);
  /** Adoption gives a Checkout its Registered Checkout's wraps (design Decision 8). */
  const registered = companionPath && (await otherRegisteredWraps(companionPath, repository));
  if (registered) {
    console.log(
      `So does the next \`${FRAMEWORK_NAME} session prepare\` here: ${registered.checkout}, the Registered Checkout of ${repository.id}, is wrapped for ${registered.runtimes.join(" and ")}.`,
    );
  }
}
