import { describe, expect, test } from "bun:test";

import {
  AGENT_RUNTIMES,
  assertValidRegistry,
  isManagedRuntime,
  joinOr,
  managedRuntimes,
  runtimesOfTrait,
  runtimesWith,
} from "./agent-runtimes";

describe("the Agent Runtime Registry", () => {
  test("lists the known runtimes in detection order", () => {
    expect(AGENT_RUNTIMES.map((entry) => entry.id)).toEqual([
      "claude",
      "opencode",
      "codex",
      "pi",
      "agy",
    ]);
  });

  test("codex is detected, the other four are managed", () => {
    expect(managedRuntimes()).toEqual(["claude", "opencode", "pi", "agy"]);
    expect(isManagedRuntime("codex")).toBe(false);
    expect(isManagedRuntime("pi")).toBe(true);
    expect(isManagedRuntime("acme")).toBe(false);
  });

  test("claude and opencode declare every feature; pi and agy none", () => {
    for (const feature of ["studioTerminal", "triage", "sessionList", "usage"] as const) {
      expect(runtimesWith(feature)).toEqual(["claude", "opencode"]);
    }
  });

  test("the shared skill root and projection-copy families", () => {
    expect(runtimesOfTrait("sharedSkillRoot")).toEqual(["opencode", "pi", "agy"]);
    expect(runtimesOfTrait("projectionCopies")).toEqual(["opencode", "agy"]);
  });

  test("a detected runtime declares no session-id variable", () => {
    const codex = AGENT_RUNTIMES.find((entry) => entry.id === "codex")!;
    expect("sessionIdVariable" in codex).toBe(false);
  });

  test("rejects the reserved id all", () => {
    expect(() =>
      assertValidRegistry([
        { id: "all", label: "All", tier: "detected", markers: [], prefix: "/" },
      ]),
    ).toThrow('Agent Runtime id "all" is reserved');
  });

  test("rejects a duplicate id", () => {
    const acme = { id: "acme", label: "Acme", tier: "detected", markers: [], prefix: "/" } as const;
    expect(() => assertValidRegistry([acme, acme])).toThrow('"acme" is declared twice');
  });

  test("joins runtime names as the refusal texts do", () => {
    expect(joinOr(["claude", "opencode"])).toBe("claude or opencode");
    expect(joinOr(["claude", "opencode", "pi"])).toBe("claude, opencode or pi");
  });
});
