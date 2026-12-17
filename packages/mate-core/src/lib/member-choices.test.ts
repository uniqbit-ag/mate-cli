import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { isDeclinedByMember, MemberChoicesStore } from "./member-choices";

describe("isDeclinedByMember", () => {
  const read = async () => ({ rtk: "declined" as const, tokensave: "accepted" as const });

  test("is true only when every listed capability was declined", async () => {
    expect(await isDeclinedByMember("/acme", ["rtk"], read)).toBe(true);
    expect(await isDeclinedByMember("/acme", ["rtk", "tokensave"], read)).toBe(false);
    expect(await isDeclinedByMember("/acme", ["graphify"], read)).toBe(false);
  });

  test("is false for no capabilities", async () => {
    expect(await isDeclinedByMember("/acme", [], read)).toBe(false);
  });
});

describe("MemberChoicesStore machine answers", () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "member-choices-"));
    file = path.join(dir, "member-choices.yaml");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("records an answer for the machine and reads it back", async () => {
    const store = new MemberChoicesStore(file);
    expect(await store.readMachine()).toEqual({});
    await store.recordMachine({ completion: "accepted" });
    expect(await new MemberChoicesStore(file).readMachine()).toEqual({ completion: "accepted" });
  });

  test("keeps the companion answers of an existing file", async () => {
    await writeFile(file, "companions:\n  /work/acme:\n    rtk: declined\n");
    const store = new MemberChoicesStore(file);
    await store.recordMachine({ completion: "declined" });
    expect(await store.read("/work/acme")).toEqual({ rtk: "declined" });
    expect(await readFile(file, "utf8")).toContain("rtk: declined");
    await store.record("/work/acme", { tokensave: "accepted" });
    expect(await store.readMachine()).toEqual({ completion: "declined" });
  });
});
