import type { CompanionSource, McpSources, RepositorySource } from "./sources";

/**
 * What one client may see of the sources the server resolved. Every tool
 * looks a source up through this view, so an id outside the scope is answered
 * exactly like an id that is not configured, whichever tool is called.
 */

export interface SourceScope {
  /** Companion ids. */
  companions: readonly string[];
  /** Canonical `org/repository` identities. */
  repositories: readonly string[];
}

export interface SourceView {
  /** The companions in scope, in config order. */
  readonly companions: readonly CompanionSource[];
  /** The repositories in scope, in config order. */
  readonly repositories: readonly RepositorySource[];
  /** The companion in scope with this id, or undefined, whether it is unknown or out of scope. */
  companion(id: string): CompanionSource | undefined;
  /** The repository in scope with this identity, case-insensitive, or undefined likewise. */
  repository(identity: string): RepositorySource | undefined;
  /**
   * The companion whose secret policy guards a repository in scope. It is
   * looked up among all sources, since its policy applies even when the
   * companion itself is out of scope; never shown to the client then.
   */
  policyOwner(source: RepositorySource): CompanionSource;
}

const identityOf = (repository: string) => repository.toLowerCase();

function view(
  all: McpSources,
  companions: readonly CompanionSource[],
  repositories: readonly RepositorySource[],
): SourceView {
  return {
    companions,
    repositories,
    companion: (id) => companions.find((entry) => entry.id === id),
    repository: (identity) =>
      repositories.find((entry) => identityOf(entry.repository) === identityOf(identity)),
    policyOwner: (source) => {
      const owner = all.companions.find((entry) => entry.id === source.companionId);
      if (!owner)
        throw new Error(`no companion "${source.companionId}" guards ${source.repository}`);
      return owner;
    },
  };
}

/** Every source in scope: what a stdio client sees. */
export function fullView(sources: McpSources): SourceView {
  return view(sources, sources.companions, sources.repositories);
}

/**
 * Only the sources `scope` names. A companion in scope does not bring the
 * repositories it owns: each repository must be named on its own.
 */
export function scopedView(sources: McpSources, scope: SourceScope): SourceView {
  const companionIds = new Set(scope.companions);
  const identities = new Set(scope.repositories.map(identityOf));
  return view(
    sources,
    sources.companions.filter((entry) => companionIds.has(entry.id)),
    sources.repositories.filter((entry) => identities.has(identityOf(entry.repository))),
  );
}
