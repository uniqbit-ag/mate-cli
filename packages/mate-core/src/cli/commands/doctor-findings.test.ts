import { describe, expect, test } from "bun:test";

import { doctorFindings, type DoctorReport } from "./doctor";

const healthy: DoctorReport = {
  kind: "working",
  cwd: "/work/acme",
  companionPath: "/work/acme-companion",
  repositoryId: "acme",
  multipleCompanions: [],
  toolInstallations: [{ tool: "bun", source: "package manager", status: "ok", path: "/bin/bun" }],
  engineRequirement: { range: ">=1.0.0", ok: true, detail: "engines.mate: satisfied" },
  resolutionFailures: [],
};
const missingTool = { tool: "rtk", source: "capability", status: "missing", path: null } as const;

const warnings = (report: Partial<DoctorReport>) =>
  doctorFindings({ ...healthy, ...report }).map(({ level, text }) => `${level}: ${text}`);

describe("doctorFindings", () => {
  test("a healthy report has none", () => {
    expect(doctorFindings(healthy)).toEqual([]);
  });

  test("what makes doctor fail is a problem and comes before every warning", () => {
    expect(
      warnings({
        toolInstallations: [missingTool],
        pluginFailures: [{ package: "@acme/tools", reason: "not installed" }] as never,
        claudePluginFailures: [{ capability: "acme", reason: "no state file" }] as never,
        audienceError: "unknown audience",
      }),
    ).toEqual([
      "problem: plugin @acme/tools: not installed",
      "problem: capability acme: no state file",
      "problem: unknown audience",
      "warning: rtk is missing",
    ]);
  });

  test("names setup facts that are not healthy", () => {
    expect(
      warnings({
        agy: {
          status: "unsupported",
          version: "1.0.0",
          minimum: "2.0.0",
          hooks: { status: "missing", path: "/acme/guard.mjs" },
        },
        mcpMissingVariables: [{ server: "acme", variable: "ACME_KEY" }],
        engineRequirement: { range: ">=9.0.0", ok: false, detail: "engines.mate: >=9.0.0, runs 1" },
      }),
    ).toEqual([
      "warning: Antigravity CLI 1.0.0 is older than 2.0.0",
      "warning: the Antigravity CLI guard hook is missing",
      "warning: MCP server acme needs the variable ACME_KEY",
      "warning: engines.mate: >=9.0.0, runs 1",
    ]);
  });

  test("names only the hub members that drifted or are gone", () => {
    const member = { source: "git", path: "/hub/x", materializedCommit: null, actualCommit: null };
    const members = [
      { ...member, id: "acme", exists: true, commitStatus: "ok" },
      { ...member, id: "docs", exists: true, commitStatus: "drifted" },
      { ...member, id: "ghost", exists: false, commitStatus: "unknown" },
    ] as never;
    expect(warnings({ hub: { members } })).toEqual([
      "warning: hub member docs is drifted",
      "warning: hub member ghost is missing",
    ]);
  });

  test("gives a finding one line, and the section the rest", () => {
    const message = "TokenSave is still active.\n  silence it: remove the entry";
    expect(
      warnings({ retiredToolWarnings: [{ tool: "tokensave", agents: [], files: [], message }] }),
    ).toEqual(["warning: TokenSave is still active."]);
  });
});
