import { describe, expect, test } from "bun:test";

import type { FrameworkConfig } from "../../../lib/orchestrator/types";
import type { SetupContext } from "../plugin";
import { collectManagedGitignoreEntries } from "./gitignore";

function makeContext(config: Partial<FrameworkConfig>): SetupContext {
  return {
    companionPath: "/companion",
    mode: "sync",
    activeProviders: [],
    config: {
      allowedAgents: [],
      ...config,
    },
  };
}

describe("collectManagedGitignoreEntries with declared plugins", () => {
  test("ignores the local override file and the shared workspace's local .npmrc, never its manifest or lockfile", () => {
    const entries = collectManagedGitignoreEntries(
      makeContext({ plugins: [{ package: "@acme/custom-plugin", version: "^1.0.0" }] }),
      [],
    );

    expect(entries).toContain(".mate/config/plugins.local.yaml");
    expect(entries).toContain(".mate/plugins/.npmrc");
    expect(entries).toContain(".mate/plugins/audiences/*/.npmrc");
    expect(entries.some((entry) => entry.includes("plugins.lock.yaml"))).toBe(false);
    expect(entries.some((entry) => entry.includes("package.json"))).toBe(false);
    expect(entries.some((entry) => entry.includes("package-lock.json"))).toBe(false);
    // The workspace's node_modules is covered by the baseline node_modules/
    // rule below, not a plugin-specific entry.
    expect(entries.some((entry) => entry.includes("dependencies/plugins"))).toBe(false);
  });

  test("a companion declaring plugins only under an audience ignores the registry files too", () => {
    const entries = collectManagedGitignoreEntries(
      makeContext({
        audiences: { ba: { plugins: [{ package: "@acme/reader", version: "^1.0.0" }] } },
      }),
      [],
    );

    expect(entries).toContain(".mate/plugins/.npmrc");
    expect(entries).toContain(".mate/plugins/audiences/*/.npmrc");
    expect(entries.some((entry) => entry.includes("package"))).toBe(false);
  });

  test("always contributes the node_modules, local distribution-workspace, companion registry and Scratchpad baseline", () => {
    expect(collectManagedGitignoreEntries(makeContext({}), [])).toEqual([
      "node_modules/",
      ".mate/plugins/.local/",
      ".mate/config/registry.yaml",
      ".mate/scratchpad/",
      ".mcp.json.bak",
      "# obsidian vault config",
      ".obsidian/",
      ".mate/config/framework.local.yaml",
      ".mate/local-plugins/",
      ".mate/config/plugins.local.yaml",
    ]);
  });

  test("ignores the companion-side registry file, which holds absolute local repo paths", () => {
    expect(collectManagedGitignoreEntries(makeContext({}), [])).toContain(
      ".mate/config/registry.yaml",
    );
  });

  test("ignores the local distribution workspace even with no declared plugins", () => {
    expect(collectManagedGitignoreEntries(makeContext({}), [])).toContain(".mate/plugins/.local/");
  });
});
