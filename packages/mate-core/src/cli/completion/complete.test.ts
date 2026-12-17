import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { git, initRepo } from "../../../test/git-checkouts";
import { inboxChangeNames } from "../../runtime/pending-records";
import { activeChanges, completeSlot, runCompleteCommand, type CompleteDeps } from "./complete";

let root: string;
let companion: string;

async function addFolder(repo: string, relative: string): Promise<void> {
  await mkdir(path.join(repo, relative), { recursive: true });
  await writeFile(path.join(repo, relative, "delivery.yaml"), "state: submitted\n");
}

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "mate-complete-"));
  companion = initRepo(path.join(root, "acme-companion"));
  git(companion, "update-ref", "refs/remotes/origin/main", "HEAD");
  await addFolder(companion, "openspec/changes/acme-login");
  await addFolder(companion, "openspec/changes/acme-logout");
  await addFolder(companion, "openspec/changes/archive/2026-01-01-acme-old");

  const inbox = initRepo(path.join(root, "acme-inbox"));
  await addFolder(inbox, "openspec/changes/acme-export");
  git(inbox, "add", ".");
  git(inbox, "commit", "-q", "-m", "submit acme-export");
  git(companion, "fetch", "-q", inbox, "HEAD:refs/remotes/origin/mate/inbox");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function deps(companionPath: string | null): CompleteDeps {
  return {
    resolveCompanion: async () => companionPath,
    activeChanges,
    submittedChanges: inboxChangeNames,
  };
}

describe("completeSlot", () => {
  test("lists the active changes, without the archive, filtered by the prefix", async () => {
    expect(await completeSlot("change", "acme-log", root, deps(companion))).toEqual([
      "acme-login",
      "acme-logout",
    ]);
  });

  test("lists the submitted changes from the local inbox ref without a remote", async () => {
    expect(git(companion, "remote").trim()).toBe("");
    expect(await completeSlot("submitted-change", "", root, deps(companion))).toEqual([
      "acme-export",
    ]);
  });

  test("offers nothing without a companion or for an unknown slot", async () => {
    expect(await completeSlot("change", "", root, deps(null))).toEqual([]);
    expect(await completeSlot("path", "", root, deps(companion))).toEqual([]);
  });

  test("offers nothing when a lookup fails", async () => {
    const failing: CompleteDeps = {
      ...deps(companion),
      activeChanges: async () => {
        throw new Error("acme failure");
      },
    };
    expect(await completeSlot("change", "", root, failing)).toEqual([]);
  });
});

describe("runCompleteCommand", () => {
  test("prints one name per line for the last word", async () => {
    const written: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await runCompleteCommand(["change", "--", "workflow", "next", "acme-logi"], deps(companion));
    } finally {
      stdout.mockRestore();
    }
    expect(written.join("")).toBe("acme-login\n");
  });

  test("prints nothing and exits zero without a companion", async () => {
    const written: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await runCompleteCommand(["change", "--", "workflow", "next", ""], deps(null));
      expect(stderr).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    expect(written).toEqual([]);
    expect(process.exitCode || 0).toBe(0);
  });
});
