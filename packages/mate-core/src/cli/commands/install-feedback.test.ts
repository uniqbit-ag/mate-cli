import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { createMate } from "../../create-mate";
import { resetActiveDistribution } from "../../distribution";
import { inspectInstallPlan, runInstallPlan } from "../../lib/install";
import { emitWarning } from "../../lib/live-progress";
import { toolNotice } from "../../lib/tool-manifest";
import { MemberChoicesStore } from "../../lib/member-choices";
import type { CapabilityPlugin } from "../../tools/setup/plugin";
import type { InstallRequirement } from "../../tools/setup/install-contract";
import { createPlainReporter } from "../install-steps";
import { runInstallCommand } from "./install";

/** A capability whose mandatory tool lives in memory; overrides shape each test's failure. */
function acmeTool(overrides: Partial<InstallRequirement> = {}) {
  const state = { installed: false };
  const plugin: CapabilityPlugin = {
    id: "acme-tool",
    kind: "capability",
    label: "Acme Tool",
    description: "A mandatory tool.",
    defaultSelected: false,
    isEnabled: (config) => (config.capabilities ?? []).some((c) => c.name === "acme-tool"),
    getInstallRequirements: () => [
      {
        id: "capability:acme-tool",
        label: "Acme Tool CLI",
        group: "companion",
        source: "Acme capability",
        command: "install acme-tool",
        detect: () => state.installed,
        install: async () => {
          state.installed = true;
        },
        ...overrides,
      },
    ],
    async apply() {},
    async teardown() {},
  };
  return { plugin, state };
}

describe("mate install feedback", () => {
  const originalHome = process.env.HOME;
  const originalPath = process.env.PATH;
  const originalArtifactPath = process.env.MATE_ARTIFACT_PATH;
  const originalLog = console.log;
  const originalWrite = process.stderr.write;
  let home: string;
  let companion: string;
  let store: MemberChoicesStore;
  let stdout: string[];
  let stderr: string[];

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "mate-install-feedback-"));
    process.env.HOME = home;
    // Bun itself satisfies the core requirement, so nothing real is installed.
    process.env.PATH = path.dirname(process.execPath);
    companion = path.join(home, "companion");
    await fs.mkdir(path.join(companion, ".mate", "config"), { recursive: true });
    await fs.writeFile(
      path.join(companion, ".mate", "config", "framework.yaml"),
      "type: companion\nallowedAgents: [claude]\ncapabilities:\n  - name: acme-tool\n",
    );
    process.env.MATE_ARTIFACT_PATH = companion;
    store = new MemberChoicesStore(path.join(home, ".mate", "member-choices.yaml"));
    stdout = [];
    stderr = [];
    console.log = (...args: unknown[]) => {
      stdout.push(args.join(" "));
    };
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderr.push(chunk.toString());
      return true;
    }) as typeof process.stderr.write;
    process.exitCode = 0;
  });

  afterEach(async () => {
    console.log = originalLog;
    process.stderr.write = originalWrite;
    process.exitCode = 0;
    resetActiveDistribution();
    await fs.rm(home, { recursive: true, force: true });
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalArtifactPath === undefined) delete process.env.MATE_ARTIFACT_PATH;
    else process.env.MATE_ARTIFACT_PATH = originalArtifactPath;
  });

  function use(plugin: CapabilityPlugin): void {
    createMate({ config: { runtime: "bun", version: "1.0.0" }, plugins: [plugin] });
  }

  const plain = () => ({
    memberChoicesStore: store,
    isTTY: false,
    reporter: createPlainReporter((line) => stdout.push(line)),
  });

  test("plain lines: one per step and requirement, no ANSI, next command last", async () => {
    use(acmeTool().plugin);

    expect(await runInstallCommand(["--yes"], companion, plain())).toBe(true);

    const output = stdout.join("\n");
    expect(stdout[0]).toBe("mate install · companion companion");
    expect(output).toMatch(/^checking requirements: \d+ checked/m);
    expect(output).toContain("Acme Tool CLI: installed");
    expect(output).toContain("syncing companion files: synced");
    expect(output.match(/Acme Tool CLI/g)).toHaveLength(1);
    expect(output).not.toContain("\u001b[");
    expect(stdout.at(-1)).toBe("Next: mate claude");
    expect(output).toMatch(/^Done in .* · 1 installed · 0 failed/m);
  });

  test("a core install shows no plugin or sync row and points to linking", async () => {
    use(acmeTool().plugin);
    process.env.MATE_ARTIFACT_PATH = "";

    expect(await runInstallCommand(["--yes"], home, plain())).toBe(true);

    const output = stdout.join("\n");
    expect(stdout[0]).toBe("mate install · core");
    expect(output).not.toContain("plugins");
    expect(output).not.toContain("syncing companion files");
    expect(stdout.at(-1)).toContain("next: mate companion link");
  });

  test("a re-run that changed nothing ends on one line", async () => {
    const { plugin, state } = acmeTool();
    state.installed = true;
    use(plugin);

    await runInstallCommand(["--yes"], companion, plain());

    expect(stdout.at(-1)).toMatch(
      /^All 2 requirements present · nothing changed · .* · next: mate claude$/,
    );
  });

  test("a check that throws is named, not hidden", async () => {
    use(acmeTool({ detect: () => Promise.reject(new Error("permission denied")) }).plugin);

    await runInstallCommand(["--yes"], companion, {
      ...plain(),
      runPlan: async (plan) => ({
        ok: true,
        results: plan.requirements.map((item) => ({
          id: item.id,
          status: "skipped" as const,
          verified: true,
        })),
      }),
    });

    expect(stdout.join("\n")).toContain("checking requirements: warning:");
    expect(stdout).toContain("  Acme Tool CLI: check failed: permission denied");
  });

  test("a failed update of a present tool is a warning and keeps exit 0", async () => {
    const { plugin, state } = acmeTool({
      update: () => Promise.reject(new Error("registry offline")),
    });
    state.installed = true;
    use(plugin);

    expect(await runInstallCommand(["--yes"], companion, plain())).toBe(true);

    expect(stdout).toContain("Acme Tool CLI: warning: update failed: registry offline");
    expect(process.exitCode).toBe(0);
  });

  test("an installer failure ends with the full error and the manual command", async () => {
    use(
      acmeTool({
        install: () => Promise.reject(new Error("exit 1: acme not found\nsecond line")),
      }).plugin,
    );

    expect(await runInstallCommand(["--yes"], companion, plain())).toBe(false);

    expect(stdout).toContain("Acme Tool CLI: failed: exit 1: acme not found");
    const errors = stderr.join("");
    expect(errors).toContain("Install incomplete · 1 failed");
    expect(errors).toContain("      second line");
    expect(errors).toContain("run it yourself: install acme-tool");
    expect(errors).toContain("done: checking requirements, Bun runtime\n");
    expect(process.exitCode).toBe(1);
  });

  test("a failed companion sync says the requirements are installed", async () => {
    use(acmeTool().plugin);

    const ok = await runInstallCommand(["--yes"], companion, {
      ...plain(),
      reconcile: () => Promise.reject(new Error("EACCES: AGENTS.md")),
    });

    expect(ok).toBe(false);
    const errors = stderr.join("");
    expect(errors).toContain("✗ companion file sync");
    expect(errors).toContain("EACCES: AGENTS.md");
    expect(errors).toContain("the requirements are installed; only the companion file sync failed");
    expect(process.exitCode).toBe(1);
  });

  test("an unexpected error ends with the failure block, naming the running step", async () => {
    use(acmeTool().plugin);

    const ok = await runInstallCommand(["--yes"], companion, {
      ...plain(),
      inspectPlan: () => Promise.reject(new Error("acme exploded")),
    });

    expect(ok).toBe(false);
    const errors = stderr.join("");
    expect(errors).toContain("✗ checking requirements");
    expect(errors).toContain("acme exploded");
    expect(errors).toContain("Then re-run: mate install");
    expect(process.exitCode).toBe(1);
  });

  test("notices raised during the run print once, as a block after the steps", async () => {
    use(
      acmeTool({
        detect: () => {
          toolNotice("acme 2.0.0 is installed; Mate pins 1.0.0.\n  install: acme\n");
          emitWarning("Acme reminder.\n  detail line");
          return true;
        },
      }).plugin,
    );

    await runInstallCommand(["--yes"], companion, plain());

    const errors = stderr.join("");
    expect(errors).toContain("Notices\n  ! ");
    expect(errors).toContain(
      "  ! acme 2.0.0 is installed; Mate pins 1.0.0.\n      install: acme\n",
    );
    expect(errors).toContain("  ! Acme reminder.\n      detail line\n");
    expect(errors.match(/acme 2\.0\.0/g)).toHaveLength(1);
  });

  test("in a terminal the missing requirements and their commands come before the question", async () => {
    use(acmeTool().plugin);
    const asked: string[] = [];
    const confirm = mock(async (question: string) => {
      asked.push(stdout.join("\n"));
      return question.startsWith("Install the missing") ? false : true;
    });

    await runInstallCommand([], companion, {
      ...plain(),
      isTTY: true,
      confirm,
      renderExecution: (plan) => runInstallPlan(plan),
      inspectPlan: inspectInstallPlan,
    });

    expect(asked.at(-1)).toContain(
      "Companion requirements:\n  Acme Tool CLI\n    install acme-tool",
    );
  });
});
