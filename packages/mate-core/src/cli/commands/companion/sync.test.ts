import { afterEach, beforeEach, describe, expect, mock, spyOn, test, type Mock } from "bun:test";

import { createStartupProgress } from "../../../lib/components/startup-progress";
import { CompanionGitSyncError } from "../../../lib/orchestrator/companion-git-sync";
import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import { emptyCompanionPolicy, type CompanionPolicy } from "../../../runtime/policy";
import { companionSyncDeps, runCompanionSyncCommand, type CompanionSyncDeps } from "./sync";
import { channels } from "../../print";

const original = { ...companionSyncDeps };

function policy(gitAutoMode: boolean): CompanionPolicy {
  return { ...emptyCompanionPolicy(), gitAutoMode };
}

function captureOutput(): { out: string[]; err: string[]; restore: () => void } {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    spyOn(channels, "out").mockImplementation((text) => void out.push(`${text}\n`)),
    spyOn(process.stdout, "write").mockImplementation((chunk) => out.push(String(chunk)) > 0),
  ];
  const originalErr = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  return {
    out,
    err,
    restore: () => {
      for (const spy of spies) spy.mockRestore();
      process.stderr.write = originalErr;
    },
  };
}
const CLAUDE: FrameworkConfig = { type: "companion", allowedAgents: ["claude"] };
let refresh: Mock<CompanionSyncDeps["refreshWorkingClaudeLinks"]>;

beforeEach(() => {
  companionSyncDeps.createProgress = (title) =>
    createStartupProgress(title, { interactive: false });
  companionSyncDeps.settleLinked = async () => ({ recorded: [], warning: null });
  companionSyncDeps.loadConfig = async () => CLAUDE;
  refresh = mock(async () => []);
  companionSyncDeps.refreshWorkingClaudeLinks = refresh;
});

function synced(changed: boolean): Partial<CompanionSyncDeps> {
  return {
    resolveCompanionPath: async () => "/tmp/acme-companion",
    resolveRepoPath: async () => "/tmp/acme",
    readCompanionPolicy: () => policy(true),
    syncCompanionGit: async () => ({
      skipped: false,
      changed,
      companionPath: "/tmp/acme-companion",
    }),
  };
}

async function run(): Promise<{ out: string; err: string }> {
  const captured = captureOutput();
  try {
    await runCompanionSyncCommand();
  } finally {
    captured.restore();
  }
  return { out: captured.out.join(""), err: captured.err.join("") };
}

describe("mate companion sync refreshes Claude links", () => {
  test("after a sync that brought changes, reporting each Checkout it wrote", async () => {
    refresh.mockImplementation(async () => [
      { repository: { id: "acme", path: "/tmp/acme" }, outcome: "written" },
      { repository: { id: "acme", path: "/tmp/acme-fix" }, outcome: "written" },
    ]);
    Object.assign(companionSyncDeps, synced(true));

    const { out } = await run();

    expect(refresh).toHaveBeenCalledWith("/tmp/acme-companion", CLAUDE);
    expect(out).toContain("✓ Refreshed Claude skill and command links in /tmp/acme\n");
    expect(out).toContain("✓ Refreshed Claude skill and command links in /tmp/acme-fix\n");
  });

  test("after a sync with nothing left to merge", async () => {
    Object.assign(companionSyncDeps, synced(false));

    await run();

    expect(refresh).toHaveBeenCalledWith("/tmp/acme-companion", CLAUDE);
  });

  test("says nothing about links that are already current", async () => {
    refresh.mockImplementation(async () => [
      { repository: { id: "acme", path: "/tmp/acme" }, outcome: "current" },
    ]);
    Object.assign(companionSyncDeps, synced(false));

    const { out, err } = await run();

    expect(`${out}${err}`).not.toContain("Claude links");
  });

  test("warns about a Checkout it could not refresh and exits zero", async () => {
    refresh.mockImplementation(async () => [
      { repository: { id: "acme", path: "/tmp/acme-fix" }, outcome: "failed", error: "EACCES" },
    ]);
    Object.assign(companionSyncDeps, synced(true));

    const { err } = await run();

    expect(err).toContain("could not refresh Claude links in /tmp/acme-fix: EACCES");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("warns and exits zero when the refresh cannot start", async () => {
    Object.assign(companionSyncDeps, synced(true));
    companionSyncDeps.loadConfig = async () => {
      throw new Error("bad framework.yaml");
    };

    const { err } = await run();

    expect(err).toContain("could not refresh Claude links: bad framework.yaml");
    expect(process.exitCode ?? 0).toBe(0);
  });
});

afterEach(() => {
  Object.assign(companionSyncDeps, original);
});

describe("mate companion sync", () => {
  test("synchronizes interactively and reports the companion and that it changed", async () => {
    const syncCompanionGit = mock(async () => ({
      skipped: false,
      changed: true,
      companionPath: "/tmp/acme-companion",
    }));
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit,
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(syncCompanionGit).toHaveBeenCalledWith("/tmp/acme-companion", "/tmp/acme", true);
    expect(captured.out.slice(0, 3)).toEqual([
      "mate · Syncing companion\n",
      "  Syncing companion Git\n",
      "  ✓ Syncing companion Git\n",
    ]);
    expect(captured.out.join("")).toContain("/tmp/acme-companion");
    expect(captured.out.join("")).toContain("updated");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("records the merges linked checkouts settle and warns when recording fails", async () => {
    const settleLinked = mock(async () => ({
      recorded: ["acme-login"],
      warning: "recording merges on mate/inbox failed",
    }));
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit: async () => ({
        skipped: false,
        changed: false,
        companionPath: "/tmp/acme-companion",
      }),
      settleLinked,
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(settleLinked).toHaveBeenCalledWith("/tmp/acme-companion", "/tmp/acme");
    expect(captured.out.join("")).toContain("✓ Recorded the merge of acme-login\n");
    expect(captured.err.join("")).toContain(
      "mate: warning: recording merges on mate/inbox failed\n",
    );
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("reports that nothing changed", async () => {
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit: async () => ({
        skipped: false,
        changed: false,
        companionPath: "/tmp/acme-companion",
      }),
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(captured.out.join("")).toContain("no changes");
    expect(process.exitCode ?? 0).toBe(0);
  });

  test("exits non-zero with the preflight's own detail when it cannot complete", async () => {
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit: async () => {
        throw new CompanionGitSyncError("/tmp/acme-companion", "The merge left conflicts.", [
          "openspec/changes/acme/proposal.md",
        ]);
      },
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(captured.out.at(-1)).toBe("  ✗ Syncing companion Git failed\n");
    expect(captured.err.join("")).toContain("The merge left conflicts.");
    expect(captured.err.join("")).toContain("openspec/changes/acme/proposal.md");
    expect(process.exitCode).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  test("reports nothing to synchronize when the companion is not a Git working tree", async () => {
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit: async () => ({
        skipped: true,
        changed: false,
        companionPath: "/tmp/acme-companion",
      }),
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(captured.out.join("")).toContain("nothing to synchronize");
    expect(process.exitCode ?? 0).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
  });

  test("refuses without fetching when the Git policy is not automatic", async () => {
    const syncCompanionGit = mock(async () => ({
      skipped: false,
      changed: false,
      companionPath: "/tmp/acme-companion",
    }));
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(false),
      syncCompanionGit,
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(syncCompanionGit).not.toHaveBeenCalled();
    expect(captured.err.join("")).toContain("Git policy disables synchronization");
    expect(process.exitCode).toBe(1);
    expect(refresh).not.toHaveBeenCalled();
  });

  test("names a missing framework.yaml instead of the Git policy", async () => {
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(false),
      loadConfig: async () => {
        throw new Error("framework.yaml is missing");
      },
    });

    const captured = captureOutput();
    try {
      await expect(runCompanionSyncCommand()).rejects.toThrow("framework.yaml is missing");
    } finally {
      captured.restore();
    }

    expect(captured.err.join("")).not.toContain("Git policy");
  });

  test("refuses with link guidance when no companion resolves", async () => {
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => undefined,
      resolveProjectedCompanionPath: () => undefined,
      resolveRepoPath: async () => "/tmp/acme",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit: async () => {
        throw new Error("must not run");
      },
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(captured.err.join("")).toContain("companion link");
    expect(process.exitCode).toBe(1);
  });

  test("passes no working-repo path when the companion is the resolved repository", async () => {
    const syncCompanionGit = mock(async () => ({
      skipped: false,
      changed: false,
      companionPath: "/tmp/acme-companion",
    }));
    Object.assign(companionSyncDeps, {
      resolveCompanionPath: async () => "/tmp/acme-companion",
      resolveRepoPath: async () => "/tmp/acme-companion",
      readCompanionPolicy: () => policy(true),
      syncCompanionGit,
    });

    const captured = captureOutput();
    try {
      await runCompanionSyncCommand();
    } finally {
      captured.restore();
    }

    expect(syncCompanionGit).toHaveBeenCalledWith("/tmp/acme-companion", undefined, true);
  });
});
