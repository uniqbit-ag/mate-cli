import { repositoryPath, type RemoteRepo } from "../../runtime/forge-remote";

export {
  forgeRepoOf,
  parseRemote,
  repositoryPath,
  type RemoteRepo,
} from "../../runtime/forge-remote";

function isAzureHost(host: string): boolean {
  return (
    host === "dev.azure.com" || host === "ssh.dev.azure.com" || host.endsWith(".visualstudio.com")
  );
}

/**
 * Organization and project of an Azure DevOps remote: `<org>/<project>/_git` (HTTPS),
 * `v3/<org>/<project>` (SSH, also on `vs-ssh.visualstudio.com`), or `<project>/_git` on
 * `<org>.visualstudio.com`, optionally after `DefaultCollection`. Null otherwise.
 */
function azureProject(repo: RemoteRepo): { organization: string; project: string } | null {
  const segments = repo.owner.split("/").filter((segment) => segment && segment !== "_git");
  const ssh = repo.host === "ssh.dev.azure.com" || repo.host === "vs-ssh.visualstudio.com";
  if (ssh && segments[0] === "v3") segments.shift();
  if (repo.host.endsWith(".visualstudio.com") && !ssh) {
    if (segments[0]?.toLowerCase() === "defaultcollection") segments.shift();
    const organization = repo.host.slice(0, -".visualstudio.com".length);
    return segments.length === 1 && organization ? { organization, project: segments[0]! } : null;
  }
  return segments.length === 2 ? { organization: segments[0]!, project: segments[1]! } : null;
}

/**
 * The web URL of PR `number` on the remote's host, for `github.com`, `gitlab.com` and Azure
 * DevOps only; null for any other host. Built from a checkout's own remote, never a record.
 */
export function pullRequestUrl(repo: RemoteRepo, number: number): string | null {
  if (repo.host === "github.com") {
    return `https://github.com/${repositoryPath(repo)}/pull/${number}`;
  }
  if (repo.host === "gitlab.com") {
    return `https://gitlab.com/${repositoryPath(repo)}/-/merge_requests/${number}`;
  }
  if (isAzureHost(repo.host)) {
    const located = azureProject(repo);
    if (!located) return null;
    const [org, project, name] = [located.organization, located.project, repo.repo].map(
      encodeURIComponent,
    );
    return `https://dev.azure.com/${org}/${project}/_git/${name}/pullrequest/${number}`;
  }
  return null;
}

export type Forge = "github" | "gitlab";

/** Which forges' files a checkout holds: `.github/`, and `.gitlab-ci.yml` or `.gitlab/`. */
export interface ForgeMarkers {
  github: boolean;
  gitlab: boolean;
}

const FORGES: readonly Forge[] = ["github", "gitlab"];

const isSshAlias = (host: string): boolean =>
  !host.includes(".") || /^(?:github|gitlab)\.com[^.]+$/.test(host);

/**
 * The forge of a remote, without a network call: `github.com` and `gitlab.com`, then a whole
 * label `github` or `gitlab` of the host name, then the files of one forge alone in `markers`.
 * Null for an Azure DevOps host and for any host these do not settle.
 */
export function forgeOf(repo: RemoteRepo, markers?: ForgeMarkers): Forge | null {
  if (isAzureHost(repo.host) || isSshAlias(repo.host)) return null;
  const labels = repo.host.split(".");
  const named = FORGES.filter((forge) => labels.includes(forge));
  if (named.length === 1) return named[0]!;
  if (markers && markers.github !== markers.gitlab) return markers.github ? "github" : "gitlab";
  return null;
}

const encodedPath = (value: string): string => value.split("/").map(encodeURIComponent).join("/");

function webHost(host: string): string {
  const labels = host.split(".");
  const sshOnly = labels[0] === "ssh" || labels[0] === "altssh";
  return sshOnly && labels.length > 2 ? labels.slice(1).join(".") : host;
}

const webBase = (repo: RemoteRepo): string =>
  `https://${webHost(repo.host)}/${repositoryPath(repo)}`;

/**
 * The web URL at which a person creates the pull request for `branch`, on `https://<host>` of the
 * remote whatever protocol its URL uses; null without a `forge`.
 */
export function pullRequestCreateUrl(
  repo: RemoteRepo,
  branch: string,
  forge: Forge | null,
): string | null {
  const base = webBase(repo);
  if (forge === "github") return `${base}/compare/${encodedPath(branch)}?expand=1`;
  if (forge === "gitlab") {
    // The address GitLab prints after a push (its MergeRequests::GetUrlsService).
    return `${base}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encodeURIComponent(branch)}`;
  }
  return null;
}

/** The web URL of `folder` (repository-relative) at `commit`; null without a `forge`. */
export function folderUrl(
  repo: RemoteRepo,
  forge: Forge | null,
  commit: string,
  folder: string,
): string | null {
  if (!forge) return null;
  const tree = forge === "github" ? "tree" : "-/tree";
  return `${webBase(repo)}/${tree}/${commit}/${encodedPath(folder)}`;
}

/** The PR number a recorded PR URL names, with the ref family it lives under on the remote. */
export function pullRequestOf(
  url: string | undefined,
): { number: number; ref: "pull" | "merge-requests" } | null {
  if (!url) return null;
  const merge = /\/merge_requests\/(\d+)(?:[/?#]|$)/.exec(url);
  if (merge) return { number: Number(merge[1]), ref: "merge-requests" };
  const pull = /\/pull(?:request)?\/(\d+)(?:[/?#]|$)/.exec(url);
  return pull ? { number: Number(pull[1]), ref: "pull" } : null;
}
