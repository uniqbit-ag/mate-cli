import path from "node:path";

import { describe, expect, test } from "bun:test";

import type { InstallContext, InstallPlanItem } from "../lib/install";
import {
  condenseNpmError,
  formatFailure,
  formatNotices,
  formatSummary,
  groupPluginFailures,
  installHeader,
  nextStepCommands,
  parseNotice,
  requirementAction,
  type SummaryInput,
} from "./install-output";

function context(overrides: Partial<InstallContext> = {}): InstallContext {
  return {
    kind: "companion",
    companionPath: "/acme/companion",
    config: { allowedAgents: ["claude"] },
    fingerprint: "context",
    ...overrides,
  };
}

function item(overrides: Partial<InstallPlanItem> = {}): InstallPlanItem {
  return {
    id: "test:tool",
    label: "Acme tool",
    group: "companion",
    source: "test",
    command: "install acme-tool",
    satisfied: false,
    detect: () => true,
    install: async () => {},
    ...overrides,
  };
}

function summary(overrides: Partial<SummaryInput> = {}): SummaryInput {
  return {
    context: context(),
    durationMs: 31_000,
    requirements: [],
    results: [],
    plugins: [],
    originalPath: "/usr/bin",
    deferred: [],
    warnings: 0,
    ...overrides,
  };
}

describe("installHeader", () => {
  test("names the companion and the selected audience", () => {
    expect(installHeader(context(), "web")).toBe(
      "mate install · companion companion · audience web",
    );
  });

  test("names the core context", () => {
    expect(installHeader(context({ kind: "core", companionPath: undefined }), null)).toBe(
      "mate install · core",
    );
  });
});

describe("groupPluginFailures", () => {
  test("one npm failure over three plugins prints once, without a registry hint", () => {
    const error = "npm error code ECONNRESET\nnpm error network aborted";
    const groups = groupPluginFailures(
      ["@acme/a", "@acme/b", "@acme/c"].map((name) => ({
        package: name,
        status: "failed" as const,
        error,
      })),
    );
    expect(groups).toEqual([{ error, packages: ["@acme/a", "@acme/b", "@acme/c"] }]);
  });

  test("a 404 for a scoped package carries that scope's registry hint", () => {
    const [group] = groupPluginFailures([
      { package: "@acme/reader", status: "failed", error: "npm error code E404\n404 Not Found" },
    ]);
    expect(group?.hint).toContain('"@acme"');
  });

  test("one 401 over two scopes carries a hint for each scope, once", () => {
    const error = "npm error code E401";
    const [group] = groupPluginFailures(
      ["@acme/a", "@acme/b", "@other/c"].map((name) => ({
        package: name,
        status: "failed" as const,
        error,
      })),
    );
    expect(group?.hint?.match(/"@acme"/g)).toHaveLength(1);
    expect(group?.hint).toContain('"@other"');
  });

  test("a refusal before npm ran carries no hint", () => {
    const [group] = groupPluginFailures([
      { package: "@acme/reader", status: "failed", error: "E404", refused: true },
    ]);
    expect(group?.hint).toBeUndefined();
  });
});

describe("formatSummary", () => {
  test("lists what changed and ends with the next command", () => {
    const installed = item({ installDir: "/acme/home/.local/bin" });
    const lines = formatSummary(
      summary({
        requirements: [installed],
        results: [{ id: installed.id, status: "installed", verified: true }],
        plugins: [{ package: "@acme/x", status: "installed", resolvedVersion: "1.4.0" }],
      }),
    );
    expect(lines[0]).toBe("Done in 31s · 0 present · 1 installed · 0 failed");
    expect(lines).toContain("  plugin   @acme/x@1.4.0 installed");
    expect(lines.join("\n")).toContain(
      "Acme tool installed to /acme/home/.local/bin (not on PATH: add it to PATH or open a new shell)",
    );
    expect(lines.at(-1)).toBe("Next: mate claude");
  });

  test("an install folder on PATH gets no warning", () => {
    const installed = item({ installDir: "/acme/bin" });
    const lines = formatSummary(
      summary({
        requirements: [installed],
        results: [{ id: installed.id, status: "installed", verified: true }],
        originalPath: ["/usr/bin", "/acme/bin"].join(path.delimiter),
      }),
    );
    expect(lines.join("\n")).toContain("Acme tool installed to /acme/bin");
    expect(lines.join("\n")).not.toContain("not on PATH");
  });

  test("a run that changed nothing ends on one line", () => {
    const lines = formatSummary(
      summary({
        results: [
          { id: "a", status: "skipped", verified: true },
          { id: "b", status: "skipped", verified: true },
        ],
        durationMs: 3_000,
      }),
    );
    expect(lines).toEqual([
      "All 2 requirements present · nothing changed · 3s · next: mate claude",
    ]);
  });

  test("a single present requirement reads in the singular", () => {
    const lines = formatSummary(
      summary({ results: [{ id: "a", status: "skipped", verified: true }], durationMs: 3_000 }),
    );
    expect(lines).toEqual(["1 requirement present · nothing changed · 3s · next: mate claude"]);
  });

  test("a run with no next command omits it", () => {
    const quiet = formatSummary(summary({ context: context({ kind: "hub" }), durationMs: 3_000 }));
    expect(quiet).toEqual(["All 0 requirements present · nothing changed · 3s"]);
    const changed = formatSummary(
      summary({
        context: context({ config: { allowedAgents: [] } }),
        plugins: [{ package: "@acme/x", status: "installed", resolvedVersion: "1.4.0" }],
      }),
    );
    expect(changed.join("\n")).not.toContain("Next:");
  });

  test("a core install points to linking a companion", () => {
    const lines = formatSummary(summary({ context: context({ kind: "core" }) }));
    expect(lines.at(-1)).toContain("next: mate companion link");
  });
});

describe("nextStepCommands", () => {
  test("lists every managed runtime the companion allows", () => {
    expect(
      nextStepCommands(context({ config: { allowedAgents: ["opencode", "claude"] } })),
    ).toEqual(["mate claude", "mate opencode"]);
  });

  test("names none when the companion allows none", () => {
    expect(nextStepCommands(context({ config: { allowedAgents: [] } }))).toEqual([]);
  });

  test("reads the legacy profiles.default.allowedAgents", () => {
    const config = { profiles: { default: { allowedAgents: ["opencode"] } } };
    expect(
      nextStepCommands(context({ config: config as unknown as InstallContext["config"] })),
    ).toEqual(["mate opencode"]);
  });

  test("names none at a hub, where companion link is refused", () => {
    expect(nextStepCommands(context({ kind: "hub" }))).toEqual([]);
  });
});

describe("failure output", () => {
  test("names each failure with its full error, its action and the completed steps", () => {
    const lines = formatFailure({
      completed: ["plugins", "checking requirements"],
      failures: [
        { label: "Acme tool", error: "exit 1\nsecond line", action: "run it yourself: install" },
      ],
    });
    expect(lines).toEqual([
      "Install incomplete · 1 failed",
      "  ✗ Acme tool",
      "      exit 1",
      "      second line",
      "    run it yourself: install",
      "  done: plugins, checking requirements",
      "Then re-run: mate install",
    ]);
  });

  test("counts every plugin of a grouped failure and prints the note on its own line", () => {
    const lines = formatFailure({
      completed: [],
      failures: [
        {
          label: "plugin @acme/a, @acme/b",
          error: "ENOENT",
          action: "fix the error above",
          count: 2,
        },
      ],
      note: "No requirement was installed.",
    });
    expect(lines).toEqual([
      "Install incomplete · 2 failed",
      "  ✗ plugin @acme/a, @acme/b",
      "      ENOENT",
      "    fix the error above",
      "  No requirement was installed.",
      "Then re-run: mate install",
    ]);
  });

  test("every line of a multi-line action is indented under its failure", () => {
    const lines = formatFailure({
      completed: [],
      failures: [{ label: "plugin @acme/a", error: "E404", action: "first\n  second" }],
    });
    expect(lines).toContain("    first");
    expect(lines).toContain("      second");
  });

  test("a failed requirement names its manual command, even with an install folder", () => {
    expect(requirementAction(item({ installDir: "/acme/home/.bun/bin" }))).toBe(
      "run it yourself: install acme-tool",
    );
  });

  test("deferred lines print before the re-run line", () => {
    const lines = formatFailure({
      completed: [],
      failures: [{ label: "Acme tool", error: "exit 1", action: "run it yourself: install" }],
      deferred: ["Recommended by this companion, not installed for you:"],
    });
    expect(lines.slice(-2)).toEqual([
      "Recommended by this companion, not installed for you:",
      "Then re-run: mate install",
    ]);
  });
});

describe("notices", () => {
  test("a headline with its detail indented below", () => {
    const notice = parseNotice("rtk 1.2.0 is installed; mate pins 1.1.0.\n  install: acme\n");
    expect(formatNotices([notice])).toEqual([
      "Notices",
      "  ! rtk 1.2.0 is installed; mate pins 1.1.0.",
      "      install: acme",
    ]);
  });
});

describe("condenseNpmError", () => {
  test("drops npm's stack trace and object dump, keeps code, reason, advice and log path", () => {
    const raw = [
      "npm error code ECONNREFUSED",
      "npm error FetchError: request to http://127.0.0.1:9/@acme%2freader failed, reason: connect ECONNREFUSED 127.0.0.1:9",
      "npm error     at ClientRequest.<anonymous> (/acme/minipass-fetch/lib/index.js:130:14)",
      "npm error     at process.processTicksAndRejections (node:internal/process/task_queues:91:21) {",
      "npm error   code: 'ECONNREFUSED',",
      "npm error   requiredBy: '.'",
      "npm error }",
      "npm error",
      "npm error If you are behind a proxy, please make sure that the 'proxy' config is set properly.",
      "npm error A complete log of this run can be found in: /acme/.npm/_logs/debug-0.log",
    ].join("\n");
    expect(condenseNpmError(raw)).toBe(
      [
        "npm error code ECONNREFUSED",
        "npm error FetchError: request to http://127.0.0.1:9/@acme%2freader failed, reason: connect ECONNREFUSED 127.0.0.1:9",
        "npm error If you are behind a proxy, please make sure that the 'proxy' config is set properly.",
        "npm error A complete log of this run can be found in: /acme/.npm/_logs/debug-0.log",
      ].join("\n"),
    );
  });

  test("leaves a short error unchanged", () => {
    expect(condenseNpmError("registry unreachable")).toBe("registry unreachable");
  });
});
