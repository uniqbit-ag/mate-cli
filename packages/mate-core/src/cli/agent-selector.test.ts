import { describe, expect, test } from "bun:test";
import { agentLabel } from "./agent-selector";

describe("agentLabel", () => {
  test("shows the version number without the --version suffix", () => {
    expect(
      agentLabel({ agent: "claude", binary: "/acme/bin/claude", version: "2.1.0 (Claude Code)" }),
    ).toBe("Claude Code 2.1.0");
  });

  test("shows the name alone when the version is unknown", () => {
    expect(agentLabel({ agent: "opencode", binary: "/acme/bin/opencode", version: null })).toBe(
      "OpenCode",
    );
  });
});
