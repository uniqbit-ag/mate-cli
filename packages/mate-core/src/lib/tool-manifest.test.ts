import fs from "node:fs";
import path from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { installLiveProgress } from "./live-progress";
import semver from "semver";

import { readToolManifest, toolVersion, warnOnVersionDrift } from "./tool-manifest";

const corePackage = JSON.parse(
  fs.readFileSync(path.resolve(import.meta.dirname, "../../package.json"), "utf8"),
) as { dependencies: Record<string, string> };

describe("tool manifest", () => {
  test.each(Object.entries(readToolManifest().tools))("%s names an exact version", (_, entry) => {
    expect(semver.valid(entry.version)).toBe(entry.version);
  });

  test.each([
    ["@fission-ai/openspec", "openspec"],
    ["skills", "skills"],
    ["react-doctor", "react-doctor"],
  ])("mate-core's %s dependency equals the manifest", (dependency, tool) => {
    expect(corePackage.dependencies[dependency]).toBe(toolVersion(tool));
  });

  test("a drift warning goes to the live screen, not to stderr", () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation(() => true);
    const received: string[] = [];
    const restore = installLiveProgress({
      warn: (message) => received.push(message),
      releaseTerminal: () => {},
    });
    try {
      warnOnVersionDrift("rtk", "rtk 0.0.1", "acme install", "/acme/bin/rtk");
      expect(stderr).not.toHaveBeenCalled();
      expect(received).toHaveLength(1);
      expect(received[0]).toStartWith("rtk 0.0.1 is installed at /acme/bin/rtk;");
      expect(received[0]).toContain("\n  install the pinned version: acme install\n");
    } finally {
      restore();
      stderr.mockRestore();
    }
  });
});
