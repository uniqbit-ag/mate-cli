import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import { addWorktree, git, initRepo } from "../../test/git-checkouts";
import {
  companionGitStatePath,
  readCompanionGitRecord,
  recordCompanionSync,
  readSubmittedFolders,
  recordForkVerdict,
  submittedFoldersPath,
  updateSubmittedFolders,
} from "./companion-git-state";

let home: string;
const companion = "/acme/companion";

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "mate-git-state-"));
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

describe("companion Git state", () => {
  test("records submitted folders alongside other fields and forgets dropped ones", () => {
    recordCompanionSync(companion, new Date("2026-11-13T10:00:00.000Z"), home);
    const at = "2026-11-14T10:00:00.000Z";
    updateSubmittedFolders(
      companion,
      {
        "openspec/changes/acme-login": { digest: "a1", submittedAt: at },
        "openspec/changes/acme-glossary": { digest: "b2", submittedAt: at },
      },
      [],
      home,
    );
    updateSubmittedFolders(companion, {}, ["openspec/changes/acme-glossary"], home);

    expect(readSubmittedFolders(companion, home)).toEqual({
      "openspec/changes/acme-login": { digest: "a1", submittedAt: at },
    });
    expect(readCompanionGitRecord(companion, home).syncedAt).toBe("2026-11-13T10:00:00.000Z");
  });

  test("keeps every field when writers update the record in turn", () => {
    recordCompanionSync(companion, new Date("2026-11-13T10:00:00.000Z"), home);
    recordForkVerdict(
      companion,
      { ahead: 1, behind: 0 },
      new Date("2026-11-13T11:00:00.000Z"),
      home,
    );

    expect(readCompanionGitRecord(companion, home)).toEqual({
      syncedAt: "2026-11-13T10:00:00.000Z",
      fork: { ahead: 1, behind: 0, checkedAt: "2026-11-13T11:00:00.000Z" },
    });
    expect(fs.readdirSync(path.dirname(companionGitStatePath(companion, home)))).toHaveLength(1);
  });

  test("takes over a lock a dead writer left behind", () => {
    const lock = `${companionGitStatePath(companion, home)}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "0");
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, stale, stale);

    expect(recordCompanionSync(companion, new Date("2026-11-13T10:00:00.000Z"), home)).toBe(true);
    expect(readCompanionGitRecord(companion, home).syncedAt).toBe("2026-11-13T10:00:00.000Z");
    expect(fs.existsSync(lock)).toBe(false);
  });

  test("a breaker that died is removed, and the stale lock is broken afterwards", () => {
    const lock = `${companionGitStatePath(companion, home)}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    const stale = new Date(Date.now() - 60_000);
    for (const file of [lock, `${lock}.break`]) {
      fs.writeFileSync(file, "0");
      fs.utimesSync(file, stale, stale);
    }

    expect(recordCompanionSync(companion, new Date("2026-11-13T10:00:00.000Z"), home)).toBe(true);
    expect(readCompanionGitRecord(companion, home).syncedAt).toBe("2026-11-13T10:00:00.000Z");
    expect(fs.existsSync(lock)).toBe(false);
    expect(fs.existsSync(`${lock}.break`)).toBe(false);
  });

  test("gives up on a lock path it cannot read instead of spinning", () => {
    const lock = `${companionGitStatePath(companion, home)}.lock`;
    fs.mkdirSync(lock, { recursive: true });
    const stale = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, stale, stale);

    expect(recordCompanionSync(companion, new Date("2026-11-13T10:00:00.000Z"), home)).toBe(true);
    expect(readCompanionGitRecord(companion, home).syncedAt).toBe("2026-11-13T10:00:00.000Z");
    expect(fs.statSync(lock).isDirectory()).toBe(true);
  });

  test("leaves a lock another writer holds", () => {
    const lock = `${companionGitStatePath(companion, home)}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, "1 live");

    expect(recordCompanionSync(companion, new Date("2026-11-13T10:00:00.000Z"), home)).toBe(true);
    expect(fs.readFileSync(lock, "utf8")).toBe("1 live");
  });
});

describe("submitted folders in the checkout's Git folder", () => {
  const login = "openspec/changes/acme-login";
  const at = "2026-11-14T10:00:00.000Z";
  const later = "2026-11-15T10:00:00.000Z";
  let root: string;
  let checkout: string;
  let otherHome: string;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mate-git-submitted-")));
    checkout = initRepo(path.join(root, "acme-companion"));
    otherHome = path.join(root, "home-acme-workset");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  test("an entry written under one HOME is read under another", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], otherHome);

    expect(readSubmittedFolders(checkout, home)).toEqual({
      [login]: { digest: "a1", submittedAt: at },
    });
  });

  test("an entry is read through another path to the same checkout", () => {
    const alias = path.join(root, "acme-alias");
    fs.symlinkSync(checkout, alias);
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], otherHome);

    expect(readSubmittedFolders(alias, home)[login]?.digest).toBe("a1");
  });

  test("a linked worktree does not see the main checkout's entry", () => {
    const linked = addWorktree(checkout, path.join(root, "acme-linked"));
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], otherHome);

    expect(readSubmittedFolders(linked, home)).toEqual({});
    expect(submittedFoldersPath(linked)).not.toBe(submittedFoldersPath(checkout));
  });

  test("the Git folder's entry wins over a differing HOME entry", () => {
    writeHomeSubmitted(checkout, home, { [login]: { digest: "old", submittedAt: at } });
    updateSubmittedFolders(
      checkout,
      { [login]: { digest: "new", submittedAt: at } },
      [],
      otherHome,
    );

    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("new");
  });

  test("a later HOME entry of an earlier Mate wins over the Git folder's entry", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "d1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {
      [login]: { digest: "d2", submittedAt: "2026-11-15T10:00:00.000Z" },
    });

    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("d2");
  });

  test("a forget under one HOME keeps the entry another HOME still holds forgotten", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], otherHome);
    updateSubmittedFolders(checkout, {}, [login], home);

    expect(readCompanionGitRecord(checkout, otherHome).submitted?.[login]).toBeDefined();
    expect(readSubmittedFolders(checkout, otherHome)).toEqual({});
  });

  test("an entry an earlier Mate forgot under this HOME is no longer read from the Git folder", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {});

    expect(readSubmittedFolders(checkout, home)).toEqual({});
    expect(readSubmittedFolders(checkout, otherHome)[login]?.digest).toBe("a1");
  });

  test("an entry stays when another container's HOME at the same path never held it", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    replaceHomeRecord(checkout, home, { submitted: {} });

    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a1");

    recordCompanionSync(checkout, new Date(at), home);
    updateSubmittedFolders(
      checkout,
      { "openspec/changes/acme-glossary": { digest: "b2", submittedAt: at } },
      [],
      home,
    );
    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a1");
  });

  test("an entry another HOME submitted later stays after an earlier Mate forgot this HOME's", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    updateSubmittedFolders(
      checkout,
      { [login]: { digest: "a2", submittedAt: "2026-11-15T10:00:00.000Z" } },
      [],
      otherHome,
    );
    writeHomeSubmitted(checkout, home, {});

    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a2");
  });

  test("an entry an earlier Mate forgot stays forgotten after other writes to the records", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {});
    recordCompanionSync(checkout, new Date(at), home);
    const glossary = "openspec/changes/acme-glossary";
    updateSubmittedFolders(checkout, { [glossary]: { digest: "b2", submittedAt: at } }, [], home);

    expect(Object.keys(readSubmittedFolders(checkout, home))).toEqual([glossary]);
  });

  test("a forget whose Git write fails still drops the entry", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    const written = withFailingGitWrite(checkout, () =>
      updateSubmittedFolders(checkout, {}, [login], home),
    );

    expect(written).toBe(false);
    expect(readSubmittedFolders(checkout, home)).toEqual({});
    recordCompanionSync(checkout, new Date(at), home);
    expect(readSubmittedFolders(checkout, home)).toEqual({});
  });

  test("a forget whose Git write fails drops an entry only another HOME submitted", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], otherHome);
    withFailingGitWrite(checkout, () => updateSubmittedFolders(checkout, {}, [login], home));

    expect(readSubmittedFolders(checkout, home)).toEqual({});
  });

  test("an earlier Mate's forget drops the older Git entry a failed submission left", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    withFailingGitWrite(checkout, () =>
      updateSubmittedFolders(checkout, { [login]: { digest: "a2", submittedAt: later } }, [], home),
    );
    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a2");

    writeHomeSubmitted(checkout, home, {});
    expect(readSubmittedFolders(checkout, home)).toEqual({});
  });

  test.each([
    ["without a marker", undefined],
    ["with the marker of an older submission", { [login]: at }],
  ])("any record write marks an entry both records hold %s", (_case, mirrored) => {
    const submitted = { [login]: { digest: "a2", submittedAt: later } };
    updateSubmittedFolders(checkout, submitted, [], home);
    replaceHomeRecord(checkout, home, { submitted, mirrored });
    recordCompanionSync(checkout, new Date(at), home);
    writeHomeSubmitted(checkout, home, {});

    expect(readSubmittedFolders(checkout, home)).toEqual({});
  });

  test("a marker goes once the Git folder no longer holds its entry", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {});
    updateSubmittedFolders(checkout, {}, [login], otherHome);
    recordCompanionSync(checkout, new Date(at), home);

    expect(readCompanionGitRecord(checkout, home).mirrored).toEqual({});
  });

  test("an entry an earlier Mate forgot leaves both records with later writes", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {});
    const glossary = "openspec/changes/acme-glossary";
    updateSubmittedFolders(checkout, { [glossary]: { digest: "b2", submittedAt: at } }, [], home);
    recordCompanionSync(checkout, new Date(at), home);

    expect(readCompanionGitRecord(checkout, home).mirrored).toEqual({ [glossary]: at });
    expect(Object.keys(readSubmittedFolders(checkout, otherHome))).toEqual([glossary]);
  });

  test("an entry an earlier Mate forgot does not return from another HOME's copy", () => {
    const submitted = { [login]: { digest: "a1", submittedAt: at } };
    updateSubmittedFolders(checkout, submitted, [], home);
    writeHomeSubmitted(checkout, otherHome, submitted);
    writeHomeSubmitted(checkout, home, {});
    const glossary = "openspec/changes/acme-glossary";
    updateSubmittedFolders(checkout, { [glossary]: { digest: "b2", submittedAt: at } }, [], home);

    expect(Object.keys(readSubmittedFolders(checkout, otherHome))).toEqual([glossary]);
  });

  test("a record write keeps the markers while the Git folder's record is unreadable", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {});
    const gitFile = submittedFoldersPath(checkout) ?? "";
    const content = fs.readFileSync(gitFile, "utf8");
    fs.writeFileSync(gitFile, "{");
    recordCompanionSync(checkout, new Date(at), home);
    fs.writeFileSync(gitFile, content);

    expect(readSubmittedFolders(checkout, home)).toEqual({});
  });

  test("a finished forget does not hide another HOME's submission with an earlier date", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: later } }, [], home);
    updateSubmittedFolders(checkout, {}, [login], home);
    updateSubmittedFolders(checkout, { [login]: { digest: "a2", submittedAt: at } }, [], otherHome);

    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a2");
    const glossary = "openspec/changes/acme-glossary";
    updateSubmittedFolders(checkout, { [glossary]: { digest: "b2", submittedAt: at } }, [], home);
    expect(readSubmittedFolders(checkout, otherHome)[login]?.digest).toBe("a2");
  });

  test("an entry an earlier Mate submitted again under this HOME is read", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    writeHomeSubmitted(checkout, home, {
      [login]: { digest: "a2", submittedAt: "2026-11-15T10:00:00.000Z" },
    });

    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a2");
  });

  test("a forget dated before the entry it forgets still keeps it forgotten", () => {
    const future = "2999-01-01T00:00:00.000Z";
    updateSubmittedFolders(
      checkout,
      { [login]: { digest: "a1", submittedAt: future } },
      [],
      otherHome,
    );
    updateSubmittedFolders(checkout, {}, [login], home, new Date(at));

    expect(readSubmittedFolders(checkout, otherHome)).toEqual({});
  });

  test("a forget expires after thirty days", () => {
    const forgotten = () =>
      JSON.parse(fs.readFileSync(submittedFoldersPath(checkout) ?? "", "utf8")).forgotten;
    updateSubmittedFolders(checkout, {}, [login], home, new Date(at));
    updateSubmittedFolders(checkout, {}, [], home, new Date("2026-12-13T10:00:00.000Z"));
    expect(forgotten()).toEqual({ [login]: at });

    updateSubmittedFolders(checkout, {}, [], home, new Date("2026-12-15T10:00:00.000Z"));
    expect(forgotten()).toEqual({});
  });

  test("a HOME entry submitted after the forget is read again", () => {
    updateSubmittedFolders(checkout, {}, [login], home);
    writeHomeSubmitted(checkout, otherHome, {
      [login]: { digest: "a2", submittedAt: "2999-01-01T00:00:00.000Z" },
    });

    expect(readSubmittedFolders(checkout, otherHome)[login]?.digest).toBe("a2");
  });

  test("a malformed entry in either record is skipped", () => {
    const gitFile = submittedFoldersPath(checkout) ?? "";
    fs.mkdirSync(path.dirname(gitFile), { recursive: true });
    fs.writeFileSync(
      gitFile,
      JSON.stringify({ submitted: { [login]: null, "openspec/changes/acme-x": { digest: 1 } } }),
    );
    writeHomeSubmitted(checkout, home, { "openspec/changes/acme-y": null });

    expect(readSubmittedFolders(checkout, home)).toEqual({});
  });

  test("a HOME-only entry is read, and a forget removes it from both records", () => {
    writeHomeSubmitted(checkout, home, { [login]: { digest: "a1", submittedAt: at } });
    expect(readSubmittedFolders(checkout, home)[login]?.digest).toBe("a1");

    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);
    updateSubmittedFolders(checkout, {}, [login], home);

    expect(readSubmittedFolders(checkout, home)).toEqual({});
    expect(readCompanionGitRecord(checkout, home).submitted).toEqual({});
  });

  test("a write leaves the HOME record holding the entry, for an earlier Mate", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);

    expect(readCompanionGitRecord(checkout, home).submitted).toEqual({
      [login]: { digest: "a1", submittedAt: at },
    });
  });

  test("Git lists no record file after a write", () => {
    updateSubmittedFolders(checkout, { [login]: { digest: "a1", submittedAt: at } }, [], home);

    expect(fs.existsSync(submittedFoldersPath(checkout) ?? "")).toBe(true);
    expect(git(checkout, "status", "--porcelain", "--ignored")).toBe("");
  });

  test("a folder without a Git folder keeps the record under HOME only", () => {
    const plain = path.join(root, "acme-plain");
    fs.mkdirSync(plain);
    updateSubmittedFolders(plain, { [login]: { digest: "a1", submittedAt: at } }, [], home);

    expect(submittedFoldersPath(plain)).toBeNull();
    expect(readSubmittedFolders(plain, home)[login]?.digest).toBe("a1");
    expect(readSubmittedFolders(plain, otherHome)).toEqual({});
  });
});

function withFailingGitWrite<T>(checkout: string, run: () => T): T {
  const gitFile = submittedFoldersPath(checkout) ?? "";
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (to === gitFile) throw new Error("ENOSPC");
    fs.copyFileSync(from, to);
    fs.rmSync(from);
  });
  try {
    return run();
  } finally {
    rename.mockRestore();
  }
}

function replaceHomeRecord(checkout: string, homeDir: string, record: object): void {
  fs.writeFileSync(companionGitStatePath(checkout, homeDir), JSON.stringify(record));
}

function writeHomeSubmitted(
  checkout: string,
  homeDir: string,
  submitted: Record<string, { digest: string; submittedAt: string } | null>,
): void {
  const file = companionGitStatePath(checkout, homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({ ...readCompanionGitRecord(checkout, homeDir), submitted }),
  );
}
