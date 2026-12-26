import { describe, expect, test } from "bun:test";

import {
  folderUrl,
  forgeOf,
  forgeRepoOf,
  parseRemote,
  pullRequestCreateUrl,
  pullRequestOf,
  pullRequestUrl,
  repositoryPath,
  type RemoteRepo,
} from "./remote";

const REPO: RemoteRepo = { host: "github.com", owner: "acme", repo: "acme-app" };

describe("parseRemote", () => {
  test("SSH, scp-style and HTTPS remotes name one repository; credentials are dropped", () => {
    expect(parseRemote("git@github.com:acme/acme-app.git")).toEqual(REPO);
    expect(parseRemote("https://github.com/acme/acme-app")).toEqual(REPO);
    expect(parseRemote("ssh://git@github.com:22/acme/acme-app.git")).toEqual(REPO);
    expect(parseRemote("https://user:pw@github.com/acme/acme-app.git")).toEqual(REPO);
    expect(parseRemote("github-work:acme/acme-app.git")).toEqual({
      ...REPO,
      host: "github-work",
    });
    expect(parseRemote("C:/acme/acme-app")).toBeNull();
    expect(parseRemote("not a url")).toBeNull();
  });

  test("a nested group keeps every segment before the repository", () => {
    const nested: RemoteRepo = { host: "gitlab.acme.dev", owner: "acme/platform", repo: "api" };
    expect(parseRemote("git@gitlab.acme.dev:acme/platform/api.git")).toEqual(nested);
    expect(parseRemote("https://gitlab.acme.dev/acme/platform/api.git")).toEqual(nested);
    expect(parseRemote("ssh://git@gitlab.acme.dev/acme/platform/api")).toEqual(nested);
    expect(parseRemote("https://user:pw@gitlab.acme.dev/acme/platform/api.git/")).toEqual(nested);
    expect(repositoryPath(nested)).toBe("acme/platform/api");
    expect(repositoryPath(REPO)).toBe("acme/acme-app");
  });

  test("forgeRepoOf splits at the last segment", () => {
    expect(forgeRepoOf("GitHub.com", "acme/acme-app")).toEqual(REPO);
    expect(forgeRepoOf("gitlab.acme.dev", "acme/platform/api")?.owner).toBe("acme/platform");
    expect(forgeRepoOf("github.com", "acme")).toBeNull();
  });
});

describe("pullRequestCreateUrl", () => {
  const BRANCH = "workset/acme-auth";

  test("the address is built for the forge on the remote's host over HTTPS; none without a forge", () => {
    const hosted = parseRemote("git@git.acme.example:acme/web.git")!;
    expect(
      pullRequestCreateUrl(parseRemote("git@github.com:acme/web.git")!, BRANCH, "github"),
    ).toBe("https://github.com/acme/web/compare/workset/acme-auth?expand=1");
    expect(pullRequestCreateUrl(hosted, BRANCH, "gitlab")).toBe(
      "https://git.acme.example/acme/web/-/merge_requests/new?merge_request%5Bsource_branch%5D=workset%2Facme-auth",
    );
    expect(pullRequestCreateUrl(hosted, BRANCH, null)).toBeNull();
  });

  test("an ssh host's address is on its web host", () => {
    const onSsh = parseRemote("ssh://git@ssh.git.acme.example:2222/acme/web.git")!;
    expect(pullRequestCreateUrl(onSsh, BRANCH, "gitlab")).toStartWith(
      "https://git.acme.example/acme/web/-/merge_requests/new",
    );
    const onAltssh = parseRemote("ssh://git@altssh.gitlab.com:443/acme/web.git")!;
    expect(pullRequestCreateUrl(onAltssh, BRANCH, "gitlab")).toStartWith(
      "https://gitlab.com/acme/web/-/merge_requests/new",
    );
  });

  test("a character that would end the address is encoded, a slash only in a query", () => {
    expect(pullRequestCreateUrl(REPO, "fix/acme#1", "github")).toBe(
      "https://github.com/acme/acme-app/compare/fix/acme%231?expand=1",
    );
    expect(pullRequestCreateUrl(REPO, "fix/acme#1", "gitlab")).toEndWith("=fix%2Facme%231");
  });
});

describe("forgeOf", () => {
  const on = (host: string): RemoteRepo => ({ ...REPO, host });
  const none = { github: false, gitlab: false };

  test("the host name decides, then the files of one forge alone", () => {
    expect(forgeOf(on("github.com"))).toBe("github");
    expect(forgeOf(on("gitlab.com"), { github: true, gitlab: false })).toBe("gitlab");
    expect(forgeOf(on("github.acme.example"), none)).toBe("github");
    expect(forgeOf(on("gitlab.acme.example"), { github: true, gitlab: false })).toBe("gitlab");
    expect(forgeOf(on("git.acme.example"), { github: false, gitlab: true })).toBe("gitlab");
    expect(forgeOf(on("git.acme.example"), { github: true, gitlab: false })).toBe("github");
  });

  test("a host name without a whole label, files of both kinds or of neither, and Azure DevOps stay unknown", () => {
    expect(forgeOf(on("mygitlab.acme.example"), none)).toBeNull();
    expect(forgeOf(on("git.acme.example"), { github: true, gitlab: true })).toBeNull();
    expect(forgeOf(on("git.acme.example"), none)).toBeNull();
    expect(forgeOf(on("git.acme.example"))).toBeNull();
    expect(forgeOf(on("dev.azure.com"), { github: true, gitlab: false })).toBeNull();
  });

  test("an SSH host alias stays unknown, whatever the checkout's files", () => {
    expect(forgeOf(on("github.com-work"), { github: true, gitlab: false })).toBeNull();
    expect(forgeOf(on("gitlab.com_acme"), { github: false, gitlab: true })).toBeNull();
    expect(forgeOf(on("acme-git"), { github: true, gitlab: false })).toBeNull();
    expect(forgeOf(on("github.company.example"), none)).toBe("github");
  });
});

describe("folderUrl", () => {
  test("GitHub and GitLab address a folder at a commit; none without a forge", () => {
    const folder = "openspec/changes/acme-fix";
    expect(folderUrl(REPO, "github", "0a1b2c3", folder)).toBe(
      "https://github.com/acme/acme-app/tree/0a1b2c3/openspec/changes/acme-fix",
    );
    expect(folderUrl({ ...REPO, host: "gitlab.com" }, "gitlab", "0a1b2c3", folder)).toBe(
      "https://gitlab.com/acme/acme-app/-/tree/0a1b2c3/openspec/changes/acme-fix",
    );
    expect(folderUrl(REPO, null, "0a1b2c3", folder)).toBeNull();
  });

  test("a leading ssh or altssh label names only the SSH host and leaves the address", () => {
    const folder = "openspec/changes/acme-fix";
    const at = (url: string) => folderUrl(parseRemote(url)!, "gitlab", "0a1b2c3", folder);
    expect(at("ssh://git@ssh.git.acme.example:2222/acme/companion.git")).toStartWith(
      "https://git.acme.example/acme/companion/-/tree/0a1b2c3",
    );
    expect(at("ssh://git@altssh.gitlab.com:443/acme/companion.git")).toStartWith(
      "https://gitlab.com/acme/companion/",
    );
    expect(at("git@git.ssh.acme.example:acme/companion.git")).toStartWith(
      "https://git.ssh.acme.example/",
    );
    expect(at("git@ssh.example:acme/companion.git")).toStartWith("https://ssh.example/");
  });
});

describe("pullRequestUrl", () => {
  test("GitHub, GitLab and Azure DevOps get a URL; any other host none", () => {
    expect(pullRequestUrl(parseRemote("git@github.com:acme/api.git")!, 42)).toBe(
      "https://github.com/acme/api/pull/42",
    );
    expect(pullRequestUrl(parseRemote("https://gitlab.com/acme/platform/api.git")!, 7)).toBe(
      "https://gitlab.com/acme/platform/api/-/merge_requests/7",
    );
    const azure = "https://dev.azure.com/acme/platform/_git/api/pullrequest/3";
    for (const url of [
      "https://dev.azure.com/acme/platform/_git/api",
      "git@ssh.dev.azure.com:v3/acme/platform/api",
      "acme@vs-ssh.visualstudio.com:v3/acme/platform/api",
      "https://acme.visualstudio.com/platform/_git/api",
      "https://acme.visualstudio.com/DefaultCollection/platform/_git/api",
    ]) {
      expect(pullRequestUrl(parseRemote(url)!, 3)).toBe(azure);
    }
    expect(pullRequestUrl(parseRemote("git@git.acme.dev:acme/api.git")!, 42)).toBeNull();
    expect(pullRequestUrl(parseRemote("git@bitbucket.org:acme/api.git")!, 42)).toBeNull();
  });

  test("a recorded URL names its PR number and ref family", () => {
    expect(pullRequestOf("https://github.com/acme/api/pull/42")).toEqual({
      number: 42,
      ref: "pull",
    });
    expect(pullRequestOf("https://gitlab.com/acme/api/-/merge_requests/7")).toEqual({
      number: 7,
      ref: "merge-requests",
    });
    expect(pullRequestOf("https://acme.dev/review/42")).toBeNull();
    expect(pullRequestOf(undefined)).toBeNull();
  });
});
