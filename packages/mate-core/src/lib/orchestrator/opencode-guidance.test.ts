import { describe, expect, test } from "bun:test";

import { buildOpenCodeGuidance } from "./opencode-guidance";

describe("buildOpenCodeGuidance", () => {
  test("includes the openspec-publish rule when the openspec capability is enabled", () => {
    const guidance = buildOpenCodeGuidance([{ name: "openspec" }]);

    expect(guidance.companionGuidance).toContain("openspec-publish");
    expect(guidance.errors).toEqual([]);
  });

  test("omits the openspec-publish rule when openspec is not enabled", () => {
    const guidance = buildOpenCodeGuidance([{ name: "rtk" }]);

    expect(guidance.companionGuidance).not.toContain("openspec-publish");
  });

  test("carries no Claude-only RTK git rule", () => {
    const guidance = buildOpenCodeGuidance([{ name: "rtk" }]);

    expect(guidance.companionGuidance).not.toContain("RTK_DISABLED");
  });

  test("leaves codebase exploration guidance empty and never embeds exploration rules", () => {
    const guidance = buildOpenCodeGuidance([
      { name: "openspec" },
      { name: "rtk" },
      { name: "react-doctor" },
    ]);

    expect(guidance.companionGuidance).not.toContain("<codebase-exploration-rules");
    expect(guidance.codebaseExplorationGuidance).toBe("");
    expect(guidance.errors).toEqual([]);
  });

  test("produces valid guidance with no capabilities enabled", () => {
    const guidance = buildOpenCodeGuidance([]);

    expect(guidance.version).toBe(1);
    expect(guidance.companionGuidance).toContain("<companion-policy ");
    expect(guidance.companionGuidance).not.toContain("openspec-publish");
    expect(guidance.codebaseExplorationGuidance).toBe("");
    expect(guidance.errors).toEqual([]);
  });
});

test("appends the friction section to the companion guidance only while recording is on", () => {
  const on = buildOpenCodeGuidance([], { friction: true });

  expect(on.companionGuidance).toMatch(/<\/companion-policy>\n\n## Friction\n/);
  expect(on.errors).toEqual([]);
  expect(buildOpenCodeGuidance([]).companionGuidance).not.toContain("## Friction");
});
