import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { parse } from "yaml";

import {
  advanceWorkset,
  createOutcome,
  createWorkset,
  findWorkset,
  outcomeTitle,
  readWorksets,
  resolveLinkedChanges,
  resolveWorksetOf,
  resolveWorksetBranch,
  setWorksetStarted,
  worksetIdFor,
  type WorksetRecord,
  removeWorkset,
  writeWorkset,
} from "./record";

let companion: string;

beforeEach(() => {
  companion = fs.mkdtempSync(path.join(os.tmpdir(), "mate-worksets-"));
});

afterEach(() => fs.rmSync(companion, { recursive: true, force: true }));

function write(id: string, body: string): void {
  fs.mkdirSync(path.join(companion, ".mate/scratchpad"), { recursive: true });
  fs.writeFileSync(path.join(companion, ".mate/scratchpad", `${id}.yaml`), body);
}

const fixed = () => new Date("2026-10-29T10:00:00.000Z");

describe("delivery Workset resolution", () => {
  const workset = (id: string, changes: string[], repository = "acme/web") =>
    write(id, `id: ${id}\nrepositories: [${repository}]\nchanges: ${JSON.stringify(changes)}\n`);
  const change = (name: string, repository = "acme/web") => {
    const dir = path.join(companion, "openspec/changes", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "proposal.md"),
      `---\nscopes:\n  - repository: ${repository}\n    area: .\n---\n`,
    );
  };

  test("standalone resolution writes nothing", async () => {
    expect(await resolveWorksetOf(companion, "acme-fix")).toEqual({
      id: "acme-fix",
      implicit: true,
      diagnostics: [],
    });
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });

  test("members and archive anchors resolve to the explicit Workset", async () => {
    workset("acme-login", ["acme-form", "2026-10-01-acme-api"]);
    for (const name of ["acme-form", "acme-api", "2026-10-01-acme-form"]) {
      expect(await resolveWorksetOf(companion, name)).toEqual({
        id: "acme-login",
        implicit: false,
        diagnostics: [],
      });
    }
  });

  test("ambiguous membership has no default", async () => {
    workset("acme-one", ["acme-fix"]);
    workset("acme-two", ["2026-10-01-acme-fix"]);
    const result = await resolveWorksetOf(companion, "acme-fix");
    expect(result.id).toBeNull();
    expect(result.diagnostics.join()).toContain("acme-one, acme-two");
  });

  test("invalid records report path and reason and suppress inference", async () => {
    write("acme-invalid", "id: wrong\n");
    const result = await resolveWorksetOf(companion, "acme-fix");
    expect(result.id).toBeNull();
    expect(result.diagnostics.join()).toContain(".mate/scratchpad/acme-invalid.yaml: id");
  });

  test("explicit and implicit identity collision blocks both owners and Factory", async () => {
    change("acme-login");
    workset("acme-login", ["acme-form"]);
    for (const result of [
      await resolveWorksetOf(companion, "acme-login", "acme/web"),
      await resolveWorksetOf(companion, "acme-form", "acme/web"),
      await resolveWorksetBranch(companion, "acme-login", "acme/web"),
    ]) {
      expect(result.id).toBeNull();
      expect(result.diagnostics.join()).toContain(
        "Workset acme-login and standalone change acme-login collide",
      );
    }
  });

  test("same-name membership is safe", async () => {
    change("acme-login");
    workset("acme-login", ["acme-login"]);
    expect((await resolveWorksetOf(companion, "acme-login", "acme/web")).id).toBe("acme-login");
  });

  test("different repositories do not collide", async () => {
    change("acme-login", "acme/api");
    workset("acme-login", ["acme-form"]);
    expect((await resolveWorksetOf(companion, "acme-login", "acme/api")).id).toBe("acme-login");
    expect((await resolveWorksetOf(companion, "acme-form", "acme/web")).id).toBe("acme-login");
  });
});

describe("the record", () => {
  test("is created with its shape, an empty change list and stage Clarify intent", async () => {
    await createWorkset(
      companion,
      {
        id: "acme-login",
        title: "Login with SSO",
        intent: "Engineers sign in with SSO.",
        repository: "acme/web",
      },
      fixed,
    );
    const document = parse(
      fs.readFileSync(path.join(companion, ".mate/scratchpad", "acme-login.yaml"), "utf8"),
    );
    expect(document).toEqual({
      id: "acme-login",
      title: "Login with SSO",
      intent: "Engineers sign in with SSO.",
      repositories: ["acme/web"],
      changes: [],
      stage: "clarify-intent",
      createdAt: "2026-10-29T10:00:00.000Z",
    });
  });

  test("a duplicate identifier is refused and nothing is written", async () => {
    write("acme-login", "id: acme-login\nrepositories: [acme/web]\ntitle: original\n");
    await expect(
      createWorkset(companion, {
        id: "acme-login",
        title: "new",
        intent: "",
        repository: "acme/web",
      }),
    ).rejects.toThrow(/acme-login already exists/);
    expect(
      fs.readFileSync(path.join(companion, ".mate/scratchpad", "acme-login.yaml"), "utf8"),
    ).toContain("original");
    expect(fs.readdirSync(path.join(companion, ".mate/scratchpad"))).toEqual(["acme-login.yaml"]);
  });

  test.each(["Acme", "acme/login", "acme login", "../acme"])(
    "identifier %j is refused",
    async (id) => {
      await expect(
        createWorkset(companion, { id, title: "", intent: "", repository: "acme/web" }),
      ).rejects.toThrow(/kebab-case/);
      expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
    },
  );

  test("a write keeps fields Mate maintains and fields it does not know", async () => {
    write(
      "acme-login",
      "id: acme-login\nrepositories: [acme/web]\nchanges: []\nexploreStartedAt: 2026-10-29T11:00:00Z\nowner: acme-team\n",
    );
    await advanceWorkset(companion, "acme-login");
    const document = parse(
      fs.readFileSync(path.join(companion, ".mate/scratchpad", "acme-login.yaml"), "utf8"),
    );
    expect(document.stage).toBe("explore");
    expect(document.exploreStartedAt).toBe("2026-10-29T11:00:00Z");
    expect(document.owner).toBe("acme-team");
  });
});

describe("invalid records", () => {
  test("a mismatched identifier is reported and the others are still read", async () => {
    write("acme-a", "id: acme-b\nrepositories: [acme/web]\n");
    write("acme-c", "id: acme-c\nrepositories: [acme/web]\n");
    const listing = await readWorksets(companion);
    expect(listing.worksets.map((workset) => workset.id)).toEqual(["acme-c"]);
    expect(listing.problems).toEqual([
      {
        path: path.join(".mate/scratchpad", "acme-a.yaml"),
        reason: 'id "acme-b" does not match the file name acme-a',
      },
    ]);
  });

  test.each([
    ["unparseable", "id: [", /cannot be read/],
    ["no repositories", "id: acme-x\nrepositories: []\n", /at least one/],
    ["bad stage", "id: acme-x\nrepositories: [acme/web]\nstage: apply\n", /stage "apply"/],
  ])("%s is reported with its reason", async (_name, body, reason) => {
    write("acme-x", body);
    const { worksets, problems } = await readWorksets(companion);
    expect(worksets).toEqual([]);
    expect(problems[0]!.reason).toMatch(reason);
  });

  test("no worksets directory is an empty listing", async () => {
    expect(await readWorksets(companion)).toEqual({ worksets: [], problems: [] });
  });
});

describe("advancing by hand", () => {
  test("goes Clarify intent → Explore change → ready, then no further", async () => {
    write("acme-login", "id: acme-login\nrepositories: [acme/web]\n");
    expect((await advanceWorkset(companion, "acme-login")).stage).toBe("explore");
    expect((await advanceWorkset(companion, "acme-login")).stage).toBe("ready");
    await expect(advanceWorkset(companion, "acme-login")).rejects.toThrow(/no further/);
  });

  test("is refused once a change is linked", async () => {
    write("acme-login", "id: acme-login\nrepositories: [acme/web]\nchanges: [acme-login-form]\n");
    await expect(advanceWorkset(companion, "acme-login")).rejects.toThrow(/linked changes/);
  });
});

describe("linked changes", () => {
  const record = (id: string, changes: string[]): WorksetRecord => ({
    id,
    title: id,
    intent: "",
    repositories: ["acme/web"],
    changes,
    stage: "clarify-intent",
    createdAt: "",
    extra: {},
  });

  test("resolve to active changes and the newest archive of a name", () => {
    const resolved = resolveLinkedChanges(
      [record("acme-a", ["acme-form", "acme-api"])],
      ["acme-api"],
      ["2026-09-01-acme-form", "2026-10-01-acme-form"],
    );
    expect(resolved.get("acme-a")).toEqual([
      { name: "acme-form", kind: "archived", anchor: "2026-10-01-acme-form" },
      { name: "acme-api", kind: "active" },
    ]);
  });

  test("an unknown change is missing", () => {
    expect(resolveLinkedChanges([record("acme-a", ["acme-gone"])], [], []).get("acme-a")).toEqual([
      { name: "acme-gone", kind: "missing" },
    ]);
  });

  test("a change claimed twice is a conflict for both Worksets", () => {
    const resolved = resolveLinkedChanges(
      [record("acme-a", ["acme-login-form"]), record("acme-b", ["acme-login-form"])],
      ["acme-login-form"],
      [],
    );
    for (const id of ["acme-a", "acme-b"]) {
      expect(resolved.get(id)).toEqual([
        { name: "acme-login-form", kind: "conflict", worksets: ["acme-a", "acme-b"] },
      ]);
    }
  });

  test("writeWorkset replaces a record atomically in a folder that ignores itself", async () => {
    await writeWorkset(companion, record("acme-a", []));
    expect(fs.readdirSync(path.join(companion, ".mate/scratchpad")).toSorted()).toEqual([
      ".gitignore",
      "acme-a.yaml",
    ]);
    expect(fs.readFileSync(path.join(companion, ".mate/scratchpad/.gitignore"), "utf8")).toBe(
      "*\n",
    );
  });
});

describe("derived Worksets for branch resolution", () => {
  const change = (name: string, front = "") => {
    const dir = path.join(companion, "openspec/changes", name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "proposal.md"), `---\n${front}---\n\n# ${name}\n`);
  };

  test("a slice resolves to its dependency's group; a lone change to itself", async () => {
    change("acme-api");
    change("acme-ui", "dependsOn: [acme-api]\n");
    change("acme-fix");
    expect(await resolveWorksetOf(companion, "acme-ui")).toMatchObject({
      id: "acme-api",
      implicit: true,
    });
    expect(await resolveWorksetOf(companion, "acme-fix")).toMatchObject({
      id: "acme-fix",
      implicit: true,
    });
  });

  test("an unlisted slice of a recorded change resolves to the record, as the inventory groups it", async () => {
    change("acme-a");
    change("acme-c", "dependsOn: [acme-a]\n");
    write("acme-login", "id: acme-login\nrepositories: [acme/web]\nchanges: [acme-a]\n");
    expect(await resolveWorksetOf(companion, "acme-a")).toMatchObject({
      id: "acme-login",
      implicit: false,
    });
    expect(await resolveWorksetOf(companion, "acme-c")).toMatchObject({
      id: "acme-login",
      implicit: false,
    });
  });

  test("a captured idea avoids the names of active changes and their Worksets", async () => {
    change("acme-login");
    const created = await createOutcome(companion, { text: "Acme login" }, ["acme/web"], fixed);
    expect(created.id).not.toBe("acme-login");
    expect(created.id).toStartWith("acme-login");
  });

  test("a captured idea avoids an id that one change's team branch holds", async () => {
    fs.mkdirSync(path.join(companion, ".mate/config"), { recursive: true });
    fs.writeFileSync(
      path.join(companion, ".mate/config/framework.yaml"),
      'type: companion\ncapabilities:\n  - name: openspec\n    branchTemplate: "feature/{ticket}-{workset}"\n',
    );
    change("acme-retry");
    fs.writeFileSync(
      path.join(companion, "openspec/changes/acme-retry/delivery.yaml"),
      "deliveries:\n  - repository: acme/web\n    branch: feature/login\n",
    );
    const created = await createOutcome(companion, { text: "Login" }, ["acme/web"], fixed);
    expect(created.id).toBe("login-2");
  });
});

describe("the legacy shared folder", () => {
  const legacy = (id: string, extra = "") =>
    fs.writeFileSync(
      path.join(companion, "worksets", `${id}.yaml`),
      `id: ${id}\nrepositories: [acme/web]\nchanges: []\n${extra}`,
    );
  beforeEach(() => fs.mkdirSync(path.join(companion, "worksets"), { recursive: true }));

  test("legacy records are read and marked; a scratchpad record of the same id wins", async () => {
    legacy("acme-old", "queuedAt: 2026-11-01T00:00:00.000Z\n");
    legacy("acme-both");
    fs.mkdirSync(path.join(companion, ".mate/scratchpad"), { recursive: true });
    fs.writeFileSync(
      path.join(companion, ".mate/scratchpad/acme-both.yaml"),
      "id: acme-both\nrepositories: [acme/web]\nchanges: []\n",
    );
    const { worksets } = await readWorksets(companion);
    expect(worksets.map((entry) => [entry.id, entry.legacy ?? false])).toEqual([
      ["acme-both", false],
      ["acme-old", true],
    ]);
    expect((await findWorkset(companion, "acme-old"))?.legacy).toBe(true);
  });

  test("a write moves a legacy record into the scratchpad", async () => {
    legacy("acme-old");
    await setWorksetStarted(companion, "acme-old", true);
    expect(fs.existsSync(path.join(companion, "worksets/acme-old.yaml"))).toBe(false);
    const moved = await findWorkset(companion, "acme-old");
    expect(moved?.legacy).toBeUndefined();
    expect(moved?.queuedAt).toBeString();
  });

  test("any other write moves a legacy record unstarted: its start may come from another machine", async () => {
    legacy("acme-old", "queuedAt: 2026-11-01T00:00:00.000Z\n");
    const record = await findWorkset(companion, "acme-old");
    await writeWorkset(companion, { ...record!, title: "Acme old" });
    const moved = await findWorkset(companion, "acme-old");
    expect(moved?.legacy).toBeUndefined();
    expect(moved?.queuedAt).toBeUndefined();
    await writeWorkset(companion, { ...record!, title: "Acme old" }, { started: true });
    expect((await findWorkset(companion, "acme-old"))?.queuedAt).toBe("2026-11-01T00:00:00.000Z");
  });

  test("an id taken in the legacy folder is not created again", async () => {
    legacy("acme-old");
    await expect(
      createWorkset(companion, { id: "acme-old", title: "x", intent: "x", repository: "acme/web" }),
    ).rejects.toThrow("already exists");
  });

  test("removeWorkset deletes one record, and a record already gone is no error", async () => {
    write("acme-a", "id: acme-a\nrepositories: [acme/web]\n");
    write("acme-b", "id: acme-b\nrepositories: [acme/web]\n");
    await removeWorkset(companion, "acme-a");
    await removeWorkset(companion, "acme-a");
    expect(fs.readdirSync(path.join(companion, ".mate/scratchpad"))).toEqual(["acme-b.yaml"]);
  });

  test("removeWorkset also deletes a legacy record", async () => {
    legacy("acme-old");
    await removeWorkset(companion, "acme-old");
    expect(fs.readdirSync(path.join(companion, "worksets"))).toEqual([]);
  });

  test("removeWorkset refuses an identifier that is no Workset name", async () => {
    await expect(removeWorkset(companion, "../acme-a")).rejects.toThrow("kebab-case");
  });
});

describe("started and Later", () => {
  test("a started record reads with its start time", async () => {
    write(
      "acme-login",
      "id: acme-login\nrepositories: [acme/web]\nqueuedAt: 2026-11-02T09:00:00.000Z\n",
    );
    const [record] = (await readWorksets(companion)).worksets;
    expect(record?.queuedAt).toBe("2026-11-02T09:00:00.000Z");
  });

  test("a YAML timestamp-tagged start time reads as its ISO text", async () => {
    write(
      "acme-login",
      "id: acme-login\nrepositories: [acme/web]\ncreatedAt: !!timestamp 2026-11-01T09:00:00Z\nqueuedAt: !!timestamp 2026-11-02T09:00:00Z\n",
    );
    const [record] = (await readWorksets(companion)).worksets;
    expect(record?.createdAt).toBe("2026-11-01T09:00:00.000Z");
    expect(record?.queuedAt).toBe("2026-11-02T09:00:00.000Z");
  });

  test("a start time that is no timestamp is reported naming queuedAt, and the others still read", async () => {
    write("acme-a", "id: acme-a\nrepositories: [acme/web]\nqueuedAt: soon\n");
    write("acme-b", "id: acme-b\nrepositories: [acme/web]\n");
    const listing = await readWorksets(companion);
    expect(listing.worksets.map((workset) => workset.id)).toEqual(["acme-b"]);
    expect(listing.problems[0]?.reason).toContain("queuedAt");
  });

  test("a record with an earlier priority reads as started and keeps the field", async () => {
    write(
      "acme-a",
      "id: acme-a\nrepositories: [acme/web]\npriority: focus\nqueuedAt: 2026-11-02T09:00:00.000Z\n",
    );
    const [record] = (await readWorksets(companion)).worksets;
    expect(record?.queuedAt).toBe("2026-11-02T09:00:00.000Z");
    await writeWorkset(companion, record!);
    const document = parse(
      fs.readFileSync(path.join(companion, ".mate/scratchpad", "acme-a.yaml"), "utf8"),
    );
    expect(document).toMatchObject({ priority: "focus", queuedAt: "2026-11-02T09:00:00.000Z" });
  });

  test("starting stamps queuedAt, starting again keeps it, Later clears it", async () => {
    write(
      "acme-login",
      "id: acme-login\nrepositories: [acme/web]\nlane: noise\npriority: background\n",
    );
    const monday = () => new Date("2026-11-02T09:00:00.000Z");
    const wednesday = () => new Date("2026-11-04T09:00:00.000Z");
    expect(await setWorksetStarted(companion, "acme-login", true, monday)).toMatchObject({
      queuedAt: "2026-11-02T09:00:00.000Z",
    });
    expect(await setWorksetStarted(companion, "acme-login", true, wednesday)).toMatchObject({
      queuedAt: "2026-11-02T09:00:00.000Z",
    });
    const read = () =>
      parse(fs.readFileSync(path.join(companion, ".mate/scratchpad", "acme-login.yaml"), "utf8"));
    expect(read().lane).toBeUndefined();
    expect(read().priority).toBeUndefined();
    await setWorksetStarted(companion, "acme-login", false);
    expect(read().queuedAt).toBeUndefined();
  });
});

describe("outcomes", () => {
  test("the identifier is the kebab-case title, suffixed while taken", () => {
    expect(worksetIdFor("Login with SSO", new Set())).toBe("login-with-sso");
    expect(worksetIdFor("Login with SSO", new Set(["login-with-sso"]))).toBe("login-with-sso-2");
    expect(worksetIdFor("Login with SSO", new Set(["login-with-sso", "login-with-sso-2"]))).toBe(
      "login-with-sso-3",
    );
    expect(worksetIdFor("Über die Größe", new Set())).toBe("uber-die-grosse");
    expect(worksetIdFor("!!!", new Set())).toBeNull();
    expect(worksetIdFor("a".repeat(80), new Set())?.length).toBe(63);
  });

  test("the title is the first sentence or line, cut at a word boundary", () => {
    expect(outcomeTitle("Make onboarding easier. Fewer steps, keep auth working.")).toBe(
      "Make onboarding easier",
    );
    expect(outcomeTitle("  Export to CSV\nwith headers")).toBe("Export to CSV");
    const long = outcomeTitle(`${"word ".repeat(30)}end`);
    expect(long.length).toBeLessThanOrEqual(72);
    expect(long.endsWith("word")).toBe(true);
  });

  test("an outcome text creates a Workset for the only linked repository", async () => {
    const text = "Make onboarding easier. Fewer steps, keep auth working.";
    const record = await createOutcome(companion, { text }, ["acme/web"], fixed);
    expect(record).toMatchObject({
      id: "make-onboarding-easier",
      title: "Make onboarding easier",
      intent: text,
      repositories: ["acme/web"],
      stage: "clarify-intent",
    });
    expect(record.queuedAt).toBeUndefined();
  });

  test("a started outcome is written with its start time", async () => {
    const record = await createOutcome(
      companion,
      { text: "Acme export", start: true },
      ["acme/web"],
      fixed,
    );
    expect(record).toMatchObject({ queuedAt: "2026-10-29T10:00:00.000Z" });
    const document = parse(
      fs.readFileSync(path.join(companion, ".mate/scratchpad", "acme-export.yaml"), "utf8"),
    );
    expect(document.queuedAt).toBe("2026-10-29T10:00:00.000Z");
  });

  test("a taken identifier gets the next suffix", async () => {
    write("login-with-sso", "id: login-with-sso\nrepositories: [acme/web]\n");
    const record = await createOutcome(companion, { text: "Login with SSO" }, ["acme/web"]);
    expect(record.id).toBe("login-with-sso-2");
  });

  test("several repositories and none chosen is refused and nothing is written", async () => {
    await expect(
      createOutcome(companion, { text: "Acme export" }, ["acme/web", "acme/api"]),
    ).rejects.toThrow("choose the Working Repository");
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });

  test("several chosen repositories are merged in order without repeats", async () => {
    const record = await createOutcome(
      companion,
      { text: "Acme export", repository: "acme/api", repositories: ["acme/web", "acme/api"] },
      ["acme/web", "acme/api"],
    );
    expect(record.repositories).toEqual(["acme/api", "acme/web"]);
    const { worksets } = await readWorksets(companion);
    expect(worksets[0]?.repositories).toEqual(["acme/api", "acme/web"]);
  });

  test("a chosen repository that is not linked is refused by name", async () => {
    await expect(
      createOutcome(companion, { text: "Acme export", repositories: ["acme/web", "acme/other"] }, [
        "acme/web",
      ]),
    ).rejects.toThrow("acme/other is not linked");
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });

  test("an empty repository means none chosen", async () => {
    const record = await createOutcome(companion, { text: "Acme export", repository: "" }, [
      "acme/web",
    ]);
    expect(record.repositories).toEqual(["acme/web"]);
  });

  test("an explicit empty list is refused", async () => {
    await expect(
      createOutcome(companion, { text: "Acme export", repositories: [] }, ["acme/web"]),
    ).rejects.toThrow("choose at least one");
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });

  test("a text without letters or digits is refused", async () => {
    await expect(createOutcome(companion, { text: "???" }, ["acme/web"])).rejects.toThrow(
      "gives no title",
    );
  });

  test("a ticket is normalised and written after the intent", async () => {
    const record = await createOutcome(
      companion,
      { text: "Acme export", ticket: " abc-123 " },
      ["acme/web"],
      fixed,
    );
    expect(record.ticket).toBe("ABC-123");
    const source = fs.readFileSync(
      path.join(companion, ".mate/scratchpad", "acme-export.yaml"),
      "utf8",
    );
    expect(source).toContain("intent: Acme export\nticket: ABC-123\nrepositories:");
    const { worksets } = await readWorksets(companion);
    expect(worksets[0]?.ticket).toBe("ABC-123");
  });

  test("an empty ticket records none", async () => {
    const record = await createOutcome(companion, { text: "Acme export", ticket: "  " }, [
      "acme/web",
    ]);
    expect(record.ticket).toBeUndefined();
    const source = fs.readFileSync(
      path.join(companion, ".mate/scratchpad", "acme-export.yaml"),
      "utf8",
    );
    expect(source).not.toContain("ticket");
  });

  test("an invalid ticket is refused and nothing is written", async () => {
    await expect(
      createOutcome(companion, { text: "Acme export", ticket: "abc123" }, ["acme/web"]),
    ).rejects.toThrow("ABC-123");
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });

  test("a record with an invalid ticket is a reported problem", async () => {
    write("acme-login", "id: acme-login\nrepositories: [acme/web]\nticket: abc123\n");
    const { worksets, problems } = await readWorksets(companion);
    expect(worksets).toEqual([]);
    expect(problems[0]?.reason).toContain("Jira key such as ABC-123");
  });

  test("a record ticket may hold an underscore, but not before the hyphen", async () => {
    write("acme-login", "id: acme-login\nrepositories: [acme/web]\nticket: ACME_X-123\n");
    write("acme-export", "id: acme-export\nrepositories: [acme/web]\nticket: ACME_-123\n");
    const { worksets, problems } = await readWorksets(companion);
    expect(worksets.map((workset) => [workset.id, workset.ticket])).toEqual([
      ["acme-login", "ACME_X-123"],
    ]);
    expect(problems.map((problem) => problem.reason)).toEqual([
      expect.stringContaining("ABC-123 or ABC_X-123"),
    ]);
  });
});

describe("the Workset's path", () => {
  beforeEach(() => {
    const config = path.join(companion, ".mate", "config");
    fs.mkdirSync(path.join(config, "workflows"), { recursive: true });
    fs.writeFileSync(path.join(config, "framework.yaml"), "capabilities:\n  - name: openspec\n");
    fs.writeFileSync(
      path.join(config, "workflows", "bugfix.yaml"),
      [
        "version: 1",
        "stages:",
        "  - id: apply",
        "    steps: [{ skill: mate-apply-change }]",
        "  - id: submit",
        "    artifact: openspec",
        "    steps: [{ skill: mate-submit-change }]",
        "  - id: publish",
        "    steps: [{ skill: mate-publish-artifact }]",
        "",
      ].join("\n"),
    );
  });

  const saved = (id: string) =>
    parse(fs.readFileSync(path.join(companion, ".mate/scratchpad", `${id}.yaml`), "utf8"));

  test("a named path is recorded, the default path is not", async () => {
    const text = "Fix the login timeout";
    await createOutcome(companion, { text, workflow: "bugfix" }, ["acme/web"], fixed);
    await createOutcome(companion, { text: "Acme export", workflow: "default" }, ["acme/web"]);
    expect(saved("fix-the-login-timeout").workflow).toBe("bugfix");
    expect(saved("acme-export")).not.toHaveProperty("workflow");
    expect((await findWorkset(companion, "fix-the-login-timeout"))?.workflow).toBe("bugfix");
  });

  test("an unknown path is refused naming the paths, and nothing is written", async () => {
    await expect(
      createOutcome(companion, { text: "Acme export", workflow: "hotfix" }, ["acme/web"]),
    ).rejects.toThrow("unknown path hotfix; the paths are default, bugfix");
    expect(fs.existsSync(path.join(companion, ".mate/scratchpad"))).toBe(false);
  });
});
