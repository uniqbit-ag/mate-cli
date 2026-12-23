import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { seedPending } from "../../../test/pending-inbox";
import {
  applyWarnings,
  submitWarnings,
  declaredDependencies,
  declaredTicket,
  deltaRequirementEdits,
  planningWarning,
} from "./overlap";

let companion: string;
const changes = () => path.join(companion, "openspec", "changes");

async function writeDelta(change: string, capability: string, body: string): Promise<void> {
  const dir = path.join(changes(), change, "specs", capability);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "spec.md"),
    `<!-- mate:delta\nchange: ${change}\n-->\n\n${body}`,
  );
}

async function writeArtifact(change: string, file: string, frontmatter: string): Promise<void> {
  await fs.mkdir(path.join(changes(), change), { recursive: true });
  await fs.writeFile(path.join(changes(), change, file), `---\n${frontmatter}\n---\n\n# x\n`);
}

beforeEach(async () => {
  companion = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-overlap-"));
});

afterEach(async () => {
  await fs.rm(companion, { recursive: true, force: true });
});

describe("deltaRequirementEdits", () => {
  test("collects MODIFIED and REMOVED requirement names, ignoring ADDED", async () => {
    await writeDelta(
      "a",
      "studio-dashboard",
      [
        "## ADDED Requirements",
        "### Requirement: New thing",
        "## MODIFIED Requirements",
        "### Requirement: Every prompt can be copied",
        "## REMOVED Requirements",
        "### Requirement: Old thing",
      ].join("\n"),
    );
    expect(await deltaRequirementEdits(path.join(changes(), "a"))).toEqual([
      {
        capability: "studio-dashboard",
        requirement: "Every prompt can be copied",
        operation: "MODIFIED",
      },
      { capability: "studio-dashboard", requirement: "Old thing", operation: "REMOVED" },
    ]);
  });
});

describe("declaredDependencies", () => {
  test("reads dependsOn from any artifact's frontmatter", async () => {
    await writeArtifact("b", "proposal.md", "type: change-proposal\ndependsOn: [a]");
    await writeArtifact("b", "tasks.md", "type: change-tasks\ndependsOn:\n  - c\n  - a");
    expect(await declaredDependencies(path.join(changes(), "b"))).toEqual(["a", "c"]);
  });

  test("skips an unreadable entry and names that are not one path segment", async () => {
    await writeArtifact("b", "proposal.md", "dependsOn: [a, ../escape, x/y, .hidden]");
    await fs.mkdir(path.join(changes(), "b", "notes.md"));
    expect(await declaredDependencies(path.join(changes(), "b"))).toEqual(["a"]);
  });
});

describe("declaredTicket", () => {
  const ticketOf = (change: string) => declaredTicket(path.join(changes(), change));

  test("reads the key from any root artifact, upper-cased", async () => {
    await writeArtifact("a", "proposal.md", "type: change-proposal");
    await writeArtifact("a", "brief.md", "ticket: abc-123");
    expect(await ticketOf("a")).toEqual({ key: "ABC-123", unclear: false });
  });

  test("the same key in two artifacts is one Ticket", async () => {
    await writeArtifact("a", "proposal.md", "ticket: ABC-1");
    await writeArtifact("a", "tasks.md", "ticket: abc-1");
    expect(await ticketOf("a")).toEqual({ key: "ABC-1", unclear: false });
  });

  test("names none without a key, for several keys and for a value that is no key", async () => {
    await writeArtifact("none", "proposal.md", "type: change-proposal");
    await writeArtifact("several", "proposal.md", "ticket: ABC-1");
    await writeArtifact("several", "tasks.md", "ticket: ABC-2");
    await writeArtifact("wrong", "proposal.md", "ticket: onboarding");
    await writeArtifact("mixed", "proposal.md", "ticket: ABC-1");
    await writeArtifact("mixed", "tasks.md", "ticket: 7");
    for (const change of ["none", "absent"]) {
      expect(await ticketOf(change)).toEqual({ key: null, unclear: false });
    }
    for (const change of ["several", "wrong", "mixed"]) {
      expect(await ticketOf(change)).toEqual({ key: null, unclear: true });
    }
  });
});

describe("submitWarnings", () => {
  test("warns when another active change modifies the same requirement", async () => {
    await writeDelta("a", "studio-dashboard", "## MODIFIED Requirements\n### Requirement: R1\n");
    await writeDelta("b", "studio-dashboard", "## REMOVED Requirements\n### Requirement: R1\n");
    await writeDelta("c", "studio-dashboard", "## MODIFIED Requirements\n### Requirement: R2\n");
    await writeDelta("d", "other", "## MODIFIED Requirements\n### Requirement: R1\n");
    expect(await submitWarnings(companion, "a")).toEqual([
      {
        kind: "overlap",
        change: "b",
        capability: "studio-dashboard",
        requirement: "R1",
        message:
          "b also changes studio-dashboard › R1; unless both publish in one Delivery Group, the one published second is refused as a conflict until it is resolved.",
      },
    ]);
  });

  test("compares nested capabilities by their full path", async () => {
    await writeDelta("a", "identity/user-auth", "## MODIFIED Requirements\n### Requirement: R1\n");
    await writeDelta("b", "identity/user-auth", "## MODIFIED Requirements\n### Requirement: R1\n");
    await writeDelta("c", "identity/admin-auth", "## MODIFIED Requirements\n### Requirement: R1\n");
    expect(await submitWarnings(companion, "a")).toEqual([
      {
        kind: "overlap",
        change: "b",
        capability: "identity/user-auth",
        requirement: "R1",
        message:
          "b also changes identity/user-auth › R1; unless both publish in one Delivery Group, the one published second is refused as a conflict until it is resolved.",
      },
    ]);
  });

  test("names a declared dependency neither submitted nor published", async () => {
    await writeArtifact("b", "proposal.md", "dependsOn: [a, done, sent]");
    await fs.mkdir(path.join(changes(), "a"), { recursive: true });
    await writeArtifact("sent", "proposal.md", "type: change-proposal");
    await fs.writeFile(
      path.join(changes(), "sent", "delivery.yaml"),
      "version: 1\nchange: sent\nstate: submitted\ndeliveries: []\n",
    );
    await fs.mkdir(path.join(changes(), "archive", "2026-10-01-done"), { recursive: true });
    expect(await submitWarnings(companion, "b")).toEqual([
      {
        kind: "dependency",
        change: "a",
        message:
          "b depends on a, which is neither submitted nor published; submit a with it or first.",
      },
    ]);
  });

  test("a dependency a teammate submitted, on the inbox alone, is not named", async () => {
    seedPending(companion, [{ name: "a" }]);
    await writeArtifact("b", "proposal.md", "dependsOn: [a]");
    expect(await submitWarnings(companion, "b")).toEqual([]);
  });

  test("a dropped change overlaps nothing", async () => {
    await writeDelta("a", "studio-dashboard", "## MODIFIED Requirements\n### Requirement: R1\n");
    await writeDelta("b", "studio-dashboard", "## MODIFIED Requirements\n### Requirement: R1\n");
    await fs.writeFile(
      path.join(changes(), "b", "delivery.yaml"),
      "version: 1\nchange: b\nstate: dropped\ndeliveries: []\n",
    );
    expect(await submitWarnings(companion, "a")).toEqual([]);
  });

  test("a change without deltas or dependencies has no warnings", async () => {
    await fs.mkdir(path.join(changes(), "solo"), { recursive: true });
    expect(await submitWarnings(companion, "solo")).toEqual([]);
  });
});

describe("applyWarnings", () => {
  test("warns only for dependencies neither archived nor fully implemented", async () => {
    await writeArtifact("x", "proposal.md", "dependsOn: [done, open, empty, missing, shipped]");
    await writeArtifact("done", "tasks.md", "type: change-tasks");
    await fs.appendFile(path.join(changes(), "done", "tasks.md"), "- [x] 1.1 a\n- [X] 1.2 b\n");
    await writeArtifact("open", "tasks.md", "type: change-tasks");
    await fs.appendFile(path.join(changes(), "open", "tasks.md"), "- [x] 1.1 a\n- [ ] 1.2 b\n");
    await writeArtifact("empty", "tasks.md", "type: change-tasks");
    await fs.mkdir(path.join(changes(), "archive", "2026-10-01-shipped"), { recursive: true });
    const warnings = await applyWarnings(companion, "x");
    expect(warnings.map((warning) => warning.change)).toEqual(["empty", "missing", "open"]);
    expect(warnings[0].message).toBe(
      "x depends on empty, which is not implemented yet; apply empty first.",
    );
  });

  test("a dependency submitted here or on the inbox alone is satisfied", async () => {
    seedPending(companion, [{ name: "teammate" }]);
    await writeArtifact("x", "proposal.md", "dependsOn: [sent, teammate]");
    await writeArtifact("sent", "proposal.md", "type: change-proposal");
    await fs.writeFile(
      path.join(changes(), "sent", "delivery.yaml"),
      "version: 1\nchange: sent\nstate: submitted\ndeliveries: []\n",
    );
    expect(await applyWarnings(companion, "x")).toEqual([]);
  });
});

describe("planningWarning", () => {
  const status = (...artifacts: [string, string][]) => statusFor("mate-full", ...artifacts);
  const statusFor = (schemaName: string, ...artifacts: [string, string][]) =>
    JSON.stringify({
      schemaName,
      artifacts: artifacts.map(([id, status]) => ({ id, status })),
    });

  test("names artifacts neither done nor skipped", () => {
    expect(
      planningWarning(
        "x",
        status(["proposal", "ready"], ["specs", "done"], ["design", "blocked"], ["tasks", "done"]),
      ),
    ).toEqual({
      kind: "incomplete-planning",
      change: "x",
      artifacts: ["proposal", "design"],
      message: "x is missing planning artifacts its schema requires: proposal, design.",
    });
  });

  test("a change on the legacy mate-v1 name gets the same warning", () => {
    expect(
      planningWarning("x", statusFor("mate-v1", ["specs", "done"], ["design", "ready"])),
    ).toMatchObject({ kind: "incomplete-planning", artifacts: ["design"] });
  });

  test("done and skipped artifacts complete the planning", () => {
    expect(planningWarning("x", status(["specs", "skipped"], ["tasks", "done"]))).toBeNull();
  });

  test("another schema's ready artifacts may be conditional, so they yield no warning", () => {
    const specDriven = JSON.stringify({
      schemaName: "spec-driven",
      artifacts: [
        { id: "design", status: "ready" },
        { id: "tasks", status: "done" },
      ],
    });
    expect(planningWarning("x", specDriven)).toBeNull();
  });

  test("unparsable status yields no warning", () => {
    expect(planningWarning("x", "not json")).toBeNull();
    expect(
      planningWarning("x", JSON.stringify({ schemaName: "mate-full", artifacts: "none" })),
    ).toBeNull();
    expect(planningWarning("x", "null")).toBeNull();
  });
});
