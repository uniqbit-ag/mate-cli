import { FRAMEWORK_NAME } from "../../framework";
import { checkoutCommonDir } from "../../runtime/git-layout";
import { physicalPath } from "../../runtime/physical-path";
import {
  resolveSessionContext,
  sessionContextFailure,
  type SessionContext,
  type SessionContextResult,
} from "../../runtime/session-context";
import { GlobalConfigStore } from "./global-config-store";
import { readCompanionRegistry } from "./companion-registry-read";
import { entryOfClone } from "./registry-checkouts";
import { errnoCode } from "../../runtime/errno";

export interface SessionContextQueryDeps {
  configStore?: GlobalConfigStore;
}

async function isRegistered(companionPath: string, configStore: GlobalConfigStore) {
  const registered: unknown[] = await configStore.list();
  return registered.some(
    (entry) => typeof entry === "string" && physicalPath(entry) === companionPath,
  );
}

async function linksCheckout(context: SessionContext, checkoutRoot: string): Promise<boolean> {
  const registry = await readCompanionRegistry(context.companionPath).catch((error: unknown) => {
    if (errnoCode(error) === "ENOENT") return { repos: [] };
    throw error;
  });
  const checkout = physicalPath(checkoutRoot);
  const clone = checkoutCommonDir(checkoutRoot);
  return registry.repos.some(
    (repo) =>
      repo.id === context.repositoryId &&
      (physicalPath(repo.path) === checkout || (clone !== null && entryOfClone(repo, clone))),
  );
}

/**
 * `mate session context`'s answer for `dir`: the projection's companion must be
 * registered, and its registry must link this checkout, or its clone, by ID.
 */
export async function querySessionContext(
  dir: string,
  deps: SessionContextQueryDeps = {},
): Promise<SessionContextResult> {
  const result = resolveSessionContext(dir);
  if (!result.ok) return result;
  const { context, checkoutRoot } = result;

  if (!(await isRegistered(context.companionPath, deps.configStore ?? new GlobalConfigStore()))) {
    return sessionContextFailure(
      "companion-not-registered",
      `${context.companionPath} is not a companion registered in your ${FRAMEWORK_NAME} configuration.`,
    );
  }
  if (!(await linksCheckout(context, checkoutRoot))) {
    return sessionContextFailure(
      "repository-not-linked",
      `the companion ${context.companionPath} does not link ${context.repositoryId} at ${checkoutRoot}.`,
    );
  }
  return result;
}
