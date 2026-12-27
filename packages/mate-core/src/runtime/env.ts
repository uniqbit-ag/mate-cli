import { MATE_ENV } from "./env-names";
import { FRAMEWORK_NAME } from "./framework";
import { checkoutRootOf, isLinkedWorktreeOf } from "./git-layout";
import { isCapabilityEnabled, policyDocument, readCompanionPolicy } from "./policy";
import { projectionCheckout, resolveProjection, type ResolvedProjection } from "./projection";
import { realpathSync } from "./real-path";

export { MATE_ENV, type MateEnvVariable } from "./env-names";

export type CompanionRuntimeContext = {
  frameworkName: string;
  companionPath: string;
  repositoryPath: string;
  repositoryId: string;
  policyJson: string;
  gitAutoModeEnabled: boolean;
  reactDoctorEnabled: boolean;
};

/**
 * A non-empty `MATE_ARTIFACT_PATH` means a Mate launch configured this process,
 * so the environment is authoritative and the projection is not read. Every
 * launch writes it; other `MATE_*` names alone (e.g. a Capability variable set in
 * Agent Runtime settings) are data, not a launch.
 */
export function hasLaunchEnvironment(env: Record<string, string | undefined>): boolean {
  return Boolean(env[MATE_ENV.companionPath]);
}

function fromEnvironment(env: Record<string, string | undefined>): CompanionRuntimeContext {
  return {
    frameworkName: env[MATE_ENV.frameworkName] ?? FRAMEWORK_NAME,
    companionPath: env[MATE_ENV.companionPath] ?? "",
    repositoryPath: env[MATE_ENV.repositoryPath] ?? "",
    repositoryId: env[MATE_ENV.repositoryId] ?? "",
    policyJson: env[MATE_ENV.policyJson] ?? "{}",
    gitAutoModeEnabled: env[MATE_ENV.gitAutoMode] === "1",
    reactDoctorEnabled: env[MATE_ENV.reactDoctorEnabled] === "1",
  };
}

/**
 * The resolved context together with the projection it came from, so a reader
 * that surfaces session state can judge that projection's freshness without a
 * second upward walk. `projection` is null for a managed session.
 */
export interface CompanionRuntimeResolution {
  context: CompanionRuntimeContext;
  projection: ResolvedProjection | null;
}

/**
 * The environment always wins: the projection is consulted only when
 * `MATE_ARTIFACT_PATH` is unset, so a managed session never reads it and no stale
 * or malformed projection can degrade a session a Mate launch configured.
 * Only a session moved into a linked worktree of its repository reads that
 * worktree's projection, for its repository path alone. `borrow: false` answers
 * no projection for a linked worktree that only borrows one: plain `opencode` in
 * a worktree Mate never ran in stays out of scope.
 */
export function resolveCompanionRuntime(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
  options: { borrow?: boolean } = {},
): CompanionRuntimeResolution {
  if (hasLaunchEnvironment(env)) {
    const context = fromEnvironment(env);
    const worktree = linkedWorktreePath(context, cwd);
    return {
      context: worktree ? { ...context, repositoryPath: worktree } : context,
      projection: null,
    };
  }

  const projection = resolveProjection(cwd);
  if (!projection || (options.borrow === false && projection.borrowedFrom)) {
    return { context: fromEnvironment(env), projection: null };
  }

  const policy = readCompanionPolicy(projection.companionPath);
  return {
    projection,
    context: {
      frameworkName: FRAMEWORK_NAME,
      companionPath: projection.companionPath,
      repositoryPath: projection.repositoryPath,
      repositoryId: projection.repositoryId,
      policyJson: policyDocument(policy),
      gitAutoModeEnabled: policy.gitAutoMode,
      reactDoctorEnabled: isCapabilityEnabled(policy, "react-doctor"),
    },
  };
}

function linkedWorktreePath(context: CompanionRuntimeContext, cwd: string): string | null {
  if (!context.repositoryPath || !context.companionPath) return null;
  const realPath = realpathSync;
  try {
    const repository = realPath(context.repositoryPath);
    const checkout = checkoutRootOf(cwd);
    if (!checkout || checkout === repository) return null;
    const projection = resolveProjection(cwd);
    if (!projection) return null;
    const worktree = realPath(projectionCheckout(projection));
    if (
      worktree === repository ||
      realPath(projection.repositoryPath) !== worktree ||
      realPath(projection.companionPath) !== realPath(context.companionPath) ||
      projection.repositoryId !== context.repositoryId ||
      !isLinkedWorktreeOf(worktree, repository)
    ) {
      return null;
    }
    return projection.repositoryPath;
  } catch {
    return null;
  }
}

export function readCompanionRuntimeContext(
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): CompanionRuntimeContext {
  return resolveCompanionRuntime(env, cwd).context;
}

export function isManagedCompanionContext(context: CompanionRuntimeContext): boolean {
  return Boolean(context.companionPath);
}
