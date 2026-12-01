import { spawnSync } from "node:child_process";

import { describe, expect, test } from "bun:test";

import { describeFailure, failureRemedy, type ChainFailure } from "./apply-chain";
import type { DeltaFailure } from "./replay";

function stale(first: DeltaFailure, ...rest: DeltaFailure[]): ChainFailure {
  return { kind: "stale", change: "acme-login", parts: [first, ...rest] };
}

describe("failureRemedy", () => {
  test("quotes teammate names so the suggested command runs nothing they wrote", () => {
    const remedy = failureRemedy(
      stale({
        capability: "acme",
        requirement: "Foo $(touch pwned) `id` it's",
        versions: { base: "b", ours: "o", theirs: "t" },
      }),
    );
    const command = remedy.split("run `mate ")[1]!.split("`, then")[0]!;
    // The shell sees each name as one literal word.
    const args = command.replace("<file>", "f");
    const words = spawnSync("sh", ["-c", `printf '%s\\n' ${args}`], { encoding: "utf8" }).stdout;
    expect(words.split("\n")).toContain("Foo $(touch pwned) `id` it's");
  });

  test("offers no command for a name that does not print as it is", () => {
    const remedy = failureRemedy(
      stale({
        capability: "acme",
        requirement: "Foo\u001b[2K",
        versions: { base: "b", ours: "o", theirs: "t" },
      }),
    );
    expect(remedy).not.toContain("mate artifact resolve");
    expect(remedy).toContain("mate artifact submit");
  });

  test("resolves a stale modification beside a stale removal instead of resubmitting", () => {
    const remedy = failureRemedy(
      stale(
        {
          capability: "widget",
          requirement: "Widget sizes",
          overwrites: false,
          versions: { base: "b", ours: null, theirs: "t" },
        },
        {
          capability: "widget",
          requirement: "Widget renders",
          overwrites: true,
          versions: { base: "b", ours: "o", theirs: "t" },
        },
      ),
    );
    expect(remedy).toContain(
      "`mate artifact resolve 'acme-login' --capability 'widget' --requirement 'Widget renders' --file <file>`",
    );
    expect(remedy).toContain('also accepts what the delta does to "Widget sizes" in widget');
    expect(remedy).not.toContain("unchanged");
  });

  test("asks for a delta fix for a modification of a requirement removed on the default branch", () => {
    const removed: DeltaFailure = {
      capability: "widget",
      requirement: "Widget sizes",
      overwrites: false,
      versions: { base: "b", ours: "o", theirs: null },
    };
    const renders: DeltaFailure = {
      capability: "widget",
      requirement: "Widget renders",
      overwrites: true,
      versions: { base: "b", ours: "o", theirs: "t" },
    };
    for (const remedy of [failureRemedy(stale(removed)), failureRemedy(stale(removed, renders))]) {
      expect(remedy).toStartWith("Fix the delta spec of acme-login");
      expect(remedy).not.toContain("unchanged");
    }
  });
});

describe("describeFailure", () => {
  test("prints teammate names and details as one line without control characters", () => {
    const escape = "\u001b]0;acme\u0007\u001b[2K";
    const texts = [
      describeFailure(
        stale({ capability: `acme${escape}`, requirement: `Foo${escape}\nmate: done` }),
        "main",
      ),
      describeFailure(
        { kind: "apply", change: "acme-login", detail: `first${escape}\nsecond` },
        "main",
      ),
      describeFailure(
        { kind: "invalid", change: null, failure: { path: `a${escape}.md`, detail: `x\ny` } },
        "main",
      ),
    ];
    for (const text of texts) {
      // oxlint-disable-next-line no-control-regex -- control characters are what must be gone
      expect(text).not.toMatch(/[\u0000-\u001f\u007f]/);
    }
  });
});
