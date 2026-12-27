import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createTempDir } from "../../../../test/fixtures";
import { git, initRepo } from "../../test/git-checkouts";
import { runWorkingLinkCommand } from "../cli/commands/working/link";
import { workingRepoGit } from "../lib/delivery/branches";
import { pointerIgnoreProblem } from "../lib/orchestrator/projection-openspec-store";
import { frameworkConfigPath } from "./framework";

const inherited = process.env.GIT_DIR;

let root: string;
let checkout: string;

function useGitDir(value: string | undefined): void {
  if (value === undefined) delete process.env.GIT_DIR;
  else process.env.GIT_DIR = value;
}

beforeEach(async () => {
  root = fs.realpathSync(await createTempDir("mate-inherited-git-dir-"));
  checkout = initRepo(path.join(root, "acme-web"));
  git(checkout, "checkout", "-q", "-b", "acme-login");
  git(checkout, "remote", "add", "origin", "https://git.acme.test/acme/web.git");
  const other = initRepo(path.join(root, "acme-other"));
  git(other, "remote", "add", "origin", "https://git.acme.test/acme/other.git");
  useGitDir(path.join(other, ".git"));
});

afterEach(() => {
  useGitDir(inherited);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("with a GIT_DIR inherited from another repository", () => {
  test("a delivery reads the named checkout's branch and remote", async () => {
    const repository = workingRepoGit(checkout);

    expect(await repository.currentBranch()).toBe("acme-login");
    expect(await repository.remoteUrl()).toBe("https://git.acme.test/acme/web.git");
  });

  test("the OpenSpec pointer is checked against the named checkout's ignore rules", async () => {
    fs.appendFileSync(path.join(checkout, ".git", "info", "exclude"), "openspec/\n");

    expect(await pointerIgnoreProblem(checkout)).toBeNull();
  });

  test("a rule that shows the OpenSpec pointer is named from the named checkout", async () => {
    fs.appendFileSync(
      path.join(checkout, ".git", "info", "exclude"),
      "*.yaml\n!openspec/config.yaml\n",
    );

    expect(await pointerIgnoreProblem(checkout)).toContain(
      're-included by "!openspec/config.yaml"',
    );
  });

  test("mate working link names the checkout after its own origin", async () => {
    const companion = path.join(root, "acme-companion");
    fs.mkdirSync(path.dirname(frameworkConfigPath(companion)), { recursive: true });
    fs.writeFileSync(frameworkConfigPath(companion), "type: companion\n");
    const linked: unknown[] = [];

    await runWorkingLinkCommand(["--companion", companion, "--yes"], {
      cwd: checkout,
      writeEntry: async (_repo, _companion, repository) => void linked.push(repository),
    });

    expect(linked).toEqual([{ id: "web", path: checkout }]);
  });
});
