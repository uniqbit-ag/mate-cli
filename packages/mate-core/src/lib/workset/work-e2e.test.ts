import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { git, type GitTeam, gitTeam, write, writeChange } from "../../../../../test/workset-git";
import { takeSubmitted } from "../delivery/staging/submit";
import { findEntry, ownershipFacts } from "./execution";
import { configuredOperator, workGit } from "./git-transaction";
import { readWorkInventory } from "./inventory";
import { bucketOf, type WorkFacts, workActionRefusal } from "./projection";
import { createOutcome } from "./record";
import { confirmShare, planProblems, previewShare, readTeamBacklog, refreshTeam } from "./sharing";
import { updateClaim } from "./transactions";

let team: GitTeam;
let author: string;
let teammate: string;
const members = ["acme-login-api", "acme-login-ui"];

beforeEach(async () => {
  team = await gitTeam();
  author = team.clone("author", { name: "Acme Author", email: "author@acme.test" });
  teammate = team.clone("teammate", { name: "Acme Teammate", email: "mate@acme.test" });
});

afterEach(() => team.cleanup());

async function operatorOf(companion: string) {
  const operator = await configuredOperator(workGit(companion));
  if (!operator) throw new Error("no Git identity");
  return operator;
}

async function bucketIn(companion: string, id: string) {
  await refreshTeam(companion);
  const [inventory, backlog] = await Promise.all([
    readWorkInventory(companion),
    readTeamBacklog(companion),
  ]);
  const entry = findEntry(inventory, backlog, id);
  if (!entry) throw new Error(`no ${id}`);
  const operator = await operatorOf(companion);
  const ownership = await ownershipFacts(companion, entry, backlog, operator);
  const facts = { inventory: entry, ...ownership, stage: { stage: "apply" } } as WorkFacts;
  const context = { writable: true, gitBacked: true, operator };
  return {
    bucket: bucketOf(facts),
    ownership,
    start: workActionRefusal("start-manual", facts, context),
  };
}

async function share(companion: string, id: string, transactionId: string) {
  await refreshTeam(companion);
  const entry = (await readWorkInventory(companion)).worksets.find((w) => w.id === id)!;
  const preview = await previewShare(companion, entry, await readTeamBacklog(companion));
  if ("refusal" in preview) throw new Error(preview.refusal);
  return confirmShare(
    companion,
    { hash: preview.preview.hash, transactionId },
    { inventoryEntry: async () => entry },
  );
}

describe("shared executable work end to end", () => {
  test("a taken, claimed change shared again stays takeable while unchanged", async () => {
    const change = "acme-login-api";
    writeChange(author, change);
    expect((await share(author, change, "tx-author")).status).toBe("shared");
    const claimed = await updateClaim(teammate, {
      action: "claim",
      members: [change],
      operator: await operatorOf(teammate),
      transactionId: "tx-claim",
    });
    expect(claimed).toMatchObject({ status: "accepted", needsTake: [change] });
    expect((await takeSubmitted(teammate, change)).status).toBe("taken");
    expect(fs.existsSync(path.join(teammate, "openspec/changes", change, "owner.yaml"))).toBe(true);

    write(teammate, `openspec/changes/${change}/tasks.md`, "- [ ] 1.1 Edited by the teammate\n");
    expect((await share(teammate, change, "tx-teammate")).status).toBe("shared");
    expect((await takeSubmitted(teammate, change)).status).toBe("taken");
  });

  test("propose, share, discover, race to claim, continue without the author, release", async () => {
    writeChange(author, "acme-login-api");
    writeChange(author, "acme-login-ui", { dependsOn: ["acme-login-api"] });
    const before = fs.readdirSync(path.join(author, "openspec/changes/acme-login-api")).toSorted();
    expect(before).not.toContain("owner.yaml");
    expect((await bucketIn(author, "acme-login-api")).bucket).toBe("local");

    const head = git(author, "rev-parse", "HEAD");
    await refreshTeam(author);
    const entry = (await readWorkInventory(author)).worksets.find(
      (w) => w.id === "acme-login-api",
    )!;
    expect(entry.members.map((member) => member.name)).toEqual(members);
    const preview = await previewShare(author, entry, await readTeamBacklog(author));
    if ("refusal" in preview) throw new Error(preview.refusal);
    const shared = await confirmShare(
      author,
      { hash: preview.preview.hash, transactionId: "tx-share" },
      { inventoryEntry: async () => entry },
    );
    expect(shared.status).toBe("shared");
    expect(git(author, "rev-parse", "HEAD")).toBe(head);
    expect((await bucketIn(author, "acme-login-api")).bucket).toBe("remote");
    const available = await bucketIn(teammate, "acme-login-api");
    expect(available.bucket).toBe("remote");
    expect(available.start).toBe("claim it first");

    const [mine, theirs] = await Promise.all([
      updateClaim(teammate, {
        action: "claim",
        members,
        operator: await operatorOf(teammate),
        transactionId: "tx-mate",
      }),
      updateClaim(author, {
        action: "claim",
        members,
        operator: await operatorOf(author),
        transactionId: "tx-author",
      }),
    ]);
    expect([mine.status, theirs.status].filter((status) => status === "accepted")).toHaveLength(1);
    const winner = mine.status === "accepted" ? teammate : author;
    const loser = winner === teammate ? author : teammate;
    const accepted = mine.status === "accepted" ? mine : theirs;
    expect(accepted.status === "accepted" && accepted.needsTake).toEqual(
      winner === teammate ? members : [],
    );
    if (accepted.status === "accepted") {
      for (const change of accepted.needsTake) {
        // oxlint-disable-next-line no-await-in-loop -- one change at a time
        expect((await takeSubmitted(winner, change)).status).toBe("taken");
      }
    }
    const won = await bucketIn(winner, "acme-login-api");
    expect(won.bucket).toBe("local");
    expect(won.start).toBeNull();
    expect(await planProblems(winner, members)).toEqual([]);
    const other = await bucketIn(loser, "acme-login-api");
    expect(other.bucket).toBe("remote");
    expect(other.ownership.claim.kind).toBe("other");
    expect(other.start).toContain("claimed by");

    expect(
      await updateClaim(winner, {
        action: "release",
        members,
        operator: await operatorOf(winner),
        transactionId: "tx-release",
      }),
    ).toMatchObject({ status: "accepted" });
    const released = await bucketIn(loser, "acme-login-api");
    expect(released.ownership.claim.kind).toBe("none");
  });

  test("a Scratchpad idea never reaches Git", async () => {
    await createOutcome(author, { text: "Make onboarding easier." }, ["acme/web"]);
    expect(git(author, "status", "--porcelain")).toBe("");
  });
});
